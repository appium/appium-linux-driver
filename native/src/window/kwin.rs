//! KWin: windows are read and changed by a KWin script, which answers with a D-Bus call back to the helper.
//! Any session bus client may load scripts, and the script API has what Wayland does not give clients.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};
use zbus::blocking::connection::Builder as BusBuilder;
use zbus::blocking::{Connection, Proxy as BusProxy};
use zbus::message::Header;

use super::{wait_until_applied, Backend, Change, Settling, Window, WindowError};

const KWIN: &str = "org.kde.KWin";
const SCRIPTING_PATH: &str = "/Scripting";
const SCRIPTING: &str = "org.kde.kwin.Scripting";
const SCRIPT: &str = "org.kde.kwin.Script";
/// The interface that the scripts call back
const REPLY_INTERFACE: &str = "org.appium.LinuxHelper.Windows";
/// How long a call to the bus may take
const TIMEOUT: Duration = Duration::from_secs(5);
/// How long a script may take to answer for the first time; it only reads and sets a few properties
const FIRST_REPLY: Duration = Duration::from_millis(1500);
/// How often a script is loaded again when it does not answer, see `Kwin::start`
const ATTEMPTS: usize = 3;
/// The answers that wait for the helper; a peer that floods the helper is dropped beyond it
const QUEUE: usize = 256;
/// How long to wait for the clients to follow a change
const SETTLING: Settling = Settling {
    quiet: Duration::from_millis(250),
    idle: Duration::from_millis(750),
    limit: Duration::from_secs(3),
};
/// The scripts and their files are named like this, followed by the process id and a random part
const SCRIPT_PREFIX: &str = "appium-linux-window-";

/// The script; `__REQUEST__` is replaced by a string literal that holds the request as JSON
const SCRIPT_SOURCE: &str = r#"
const request = JSON.parse(__REQUEST__);
const pick = (value, fallback) => (value == null ? fallback : value);
const round = (g) => ({x: Math.round(g.x), y: Math.round(g.y), width: Math.round(g.width), height: Math.round(g.height)});
const snapshot = (w) => ({
  id: String(w.internalId), pid: w.pid, title: String(w.caption), resourceClass: String(w.resourceClass),
  desktopFile: String(w.desktopFileName), frame: round(w.frameGeometry), client: round(w.clientGeometry),
  popup: !!w.popupWindow, minimized: !!w.minimized, fullscreen: !!w.fullScreen,
  maximized: w.maximizeMode === 3,
});
const answer = (body) =>
  callDBus(request.service, "/", request.interface, "Push", request.token, JSON.stringify(body));
const run = () => {
  if (request.op === "list") {
    answer({windows: workspace.windowList().filter((w) => request.pid == null || w.pid === request.pid).map(snapshot)});
    return;
  }
  const c = request.change;
  const w = workspace.windowList().find((x) => String(x.internalId) === c.id);
  if (!w) {
    answer({gone: true});
    return;
  }
  // The client follows the compositor some time later: every change that it makes is answered, until the script ends
  for (const name of ["frameGeometryChanged", "maximizedChanged", "fullScreenChanged", "minimizedChanged"]) {
    w[name].connect(() => answer({window: snapshot(w)}));
  }
  if (c.minimized === false) w.minimized = false;
  if (c.fullscreen === false) w.fullScreen = false;
  if (c.maximized != null) w.setMaximize(c.maximized, c.maximized);
  if (c.fullscreen === true) w.fullScreen = true;
  if (["x", "y", "width", "height"].some((k) => c[k] != null)) {
    const g = w.frameGeometry;
    w.frameGeometry = {x: pick(c.x, g.x), y: pick(c.y, g.y), width: pick(c.width, g.width), height: pick(c.height, g.height)};
  }
  if (c.minimized === true) w.minimized = true;
  answer({window: snapshot(w)});
};
try {
  if (typeof workspace.windowList !== "function") {
    answer({unsupported: "the script API of KWin 6 (Plasma 6) is needed"});
  } else {
    run();
  }
} catch (e) {
  answer({error: String(e)});
}
"#;

/// The answers that the helper waits for: those with this token from KWin
struct Expected {
    token: String,
    sender: String,
}

/// Receives the answers of the scripts
struct Replies {
    queue: SyncSender<String>,
    expected: Arc<Mutex<Option<Expected>>>,
}

#[zbus::interface(name = "org.appium.LinuxHelper.Windows")]
impl Replies {
    /// Any peer of the session bus may call this, so only an answer of KWin with the token of the request is kept
    fn push(&self, token: String, body: String, #[zbus(header)] header: Header<'_>) {
        let wanted = self.expected.lock().is_ok_and(|expected| {
            expected.as_ref().is_some_and(|e| {
                e.token == token && header.sender().is_some_and(|s| s.as_str() == e.sender)
            })
        });
        if wanted {
            let _ = self.queue.try_send(body);
        }
    }
}

/// What a script answers with
#[derive(Deserialize)]
struct Answer {
    windows: Option<Vec<Window>>,
    window: Option<Window>,
    gone: Option<bool>,
    unsupported: Option<String>,
    error: Option<String>,
}

struct Kwin {
    bus: Connection,
    replies: Receiver<String>,
    expected: Arc<Mutex<Option<Expected>>>,
}

/// Connects to the scripting service of a running KWin
pub fn connect() -> Result<Box<dyn Backend>, String> {
    let (queue, replies) = sync_channel(QUEUE);
    let expected = Arc::new(Mutex::new(None));
    let bus = BusBuilder::session()
        .and_then(|builder| builder.method_timeout(TIMEOUT).build())
        .map_err(|e| format!("cannot connect to the session bus: {e}"))?;
    let running: bool = BusProxy::new(
        &bus,
        "org.freedesktop.DBus",
        "/org/freedesktop/DBus",
        "org.freedesktop.DBus",
    )
    .and_then(|dbus| dbus.call("NameHasOwner", &(KWIN,)))
    .map_err(|e| format!("cannot ask the session bus: {e}"))?;
    if !running {
        return Err("KWin is not running".into());
    }
    bus.object_server()
        .at(
            "/",
            Replies {
                queue,
                expected: expected.clone(),
            },
        )
        .map_err(|e| format!("cannot serve the reply interface: {e}"))?;
    sweep_stale(&bus);
    Ok(Box::new(Kwin {
        bus,
        replies,
        expected,
    }))
}

impl Backend for Kwin {
    fn name(&self) -> &'static str {
        "kwin"
    }

    fn list(&mut self, pid: Option<u32>) -> Result<Vec<Window>, WindowError> {
        let (_scripts, answer) = self.start(json!({ "op": "list", "pid": pid }))?;
        answer
            .windows
            .ok_or_else(|| WindowError::Failed("KWin did not return the windows".into()))
    }

    fn update(&mut self, change: &Change) -> Result<Window, WindowError> {
        let (scripts, answer) = self.start(json!({ "op": "update", "change": change }))?;
        if answer.gone == Some(true) {
            return Err(WindowError::NotFound(format!(
                "window {} no longer exists",
                change.id
            )));
        }
        let first = answer
            .window
            .ok_or_else(|| WindowError::Failed("KWin did not return the window".into()))?;
        let replies = &self.replies;
        let settled = wait_until_applied(change, first, &SETTLING, |timeout| {
            match replies.recv_timeout(timeout) {
                Ok(body) => read_answer(&body)?
                    .window
                    .map(Some)
                    .ok_or_else(|| WindowError::Failed("KWin did not return the window".into())),
                Err(RecvTimeoutError::Timeout) => Ok(None),
                Err(RecvTimeoutError::Disconnected) => {
                    Err(WindowError::Failed("the reply channel closed".into()))
                }
            }
        });
        drop(scripts);
        settled
    }
}

impl Kwin {
    /// Loads the script with the request, runs it and returns it with its first answer; the script stays loaded
    /// while the result is held, so that it can go on answering.
    ///
    /// KWin numbers a script by the count of the scripts that are loaded. After another script was unloaded, a new
    /// one can get the number of one that is still loaded, and `run` then lands on the old one and does nothing.
    /// The next load has a free number, so a script that does not answer is loaded again.
    fn start(&mut self, mut request: Value) -> Result<(Vec<LoadedScript>, Answer), WindowError> {
        let service = self
            .bus
            .unique_name()
            .map(|name| name.to_string())
            .ok_or_else(|| WindowError::Failed("the bus gave no name".into()))?;
        let owner: String = BusProxy::new(
            &self.bus,
            "org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
        )
        .and_then(|dbus| dbus.call("GetNameOwner", &(KWIN,)))
        .map_err(|e| WindowError::Failed(format!("cannot find KWin on the bus: {e}")))?;
        let token = random_hex()?;
        request["service"] = json!(service);
        request["interface"] = json!(REPLY_INTERFACE);
        request["token"] = json!(token);
        *self.expected.lock().expect("the lock is not poisoned") = Some(Expected {
            token,
            sender: owner,
        });
        // Answers to an earlier request are of no use
        while self.replies.try_recv().is_ok() {}

        let mut scripts = Vec::new();
        for _ in 0..ATTEMPTS {
            let script = LoadedScript::load(&self.bus, &request)?;
            let ran = script.run();
            scripts.push(script);
            ran?;
            if let Ok(body) = self.replies.recv_timeout(FIRST_REPLY) {
                return Ok((scripts, read_answer(&body)?));
            }
        }
        Err(WindowError::Failed(
            "KWin did not answer; the script may have failed (see the KWin log)".into(),
        ))
    }
}

/// Reads the answer of a script; a script that failed is an error
fn read_answer(body: &str) -> Result<Answer, WindowError> {
    let answer: Answer = serde_json::from_str(body)
        .map_err(|e| WindowError::Failed(format!("KWin answered with {body}: {e}")))?;
    if let Some(reason) = &answer.unsupported {
        return Err(WindowError::Unavailable(format!(
            "KWin cannot read windows: {reason}"
        )));
    }
    match answer.error {
        Some(message) => Err(WindowError::Failed(format!(
            "KWin script failed: {message}"
        ))),
        None => Ok(answer),
    }
}

/// A script that is loaded into KWin; it is unloaded and its file deleted when this is dropped
struct LoadedScript {
    bus: Connection,
    name: String,
    path: PathBuf,
    id: i32,
}

impl LoadedScript {
    fn load(bus: &Connection, request: &Value) -> Result<Self, WindowError> {
        // The script can only be loaded from a file
        let name = format!("{SCRIPT_PREFIX}{}-{}", std::process::id(), random_hex()?);
        let path = script_dir().join(format!("{name}.js"));
        let literal = serde_json::to_string(&request.to_string())
            .expect("a string is serializable")
            .replace('\u{2028}', "\\u2028")
            .replace('\u{2029}', "\\u2029");
        write_private(&path, &SCRIPT_SOURCE.replace("__REQUEST__", &literal))?;
        let id: Result<i32, String> = BusProxy::new(bus, KWIN, SCRIPTING_PATH, SCRIPTING)
            .and_then(|s| {
                s.call(
                    "loadScript",
                    &(path.to_string_lossy().as_ref(), name.as_str()),
                )
            })
            .map_err(|e| e.to_string());
        match id {
            Ok(id) if id >= 0 => Ok(Self {
                bus: bus.clone(),
                name,
                path,
                id,
            }),
            other => {
                let _ = fs::remove_file(&path);
                Err(WindowError::Failed(format!(
                    "KWin did not load the script: {}",
                    other.err().unwrap_or_else(|| "it refused".into())
                )))
            }
        }
    }

    fn run(&self) -> Result<(), WindowError> {
        BusProxy::new(
            &self.bus,
            KWIN,
            format!("{SCRIPTING_PATH}/Script{}", self.id),
            SCRIPT,
        )
        .and_then(|script| script.call::<_, _, ()>("run", &()))
        .map_err(|e| WindowError::Failed(format!("KWin did not run the script: {e}")))
    }
}

impl Drop for LoadedScript {
    fn drop(&mut self) {
        unload(&self.bus, &self.name);
        let _ = fs::remove_file(&self.path);
    }
}

fn unload(bus: &Connection, name: &str) {
    let _ = BusProxy::new(bus, KWIN, SCRIPTING_PATH, SCRIPTING)
        .and_then(|s| s.call::<_, _, bool>("unloadScript", &(name,)));
}

/// The directory of the script files: the runtime directory of the user, which only the user can enter
fn script_dir() -> PathBuf {
    std::env::var_os("XDG_RUNTIME_DIR")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
}

/// Unloads the scripts and deletes the files that a helper left behind when it was killed in the middle of a request
fn sweep_stale(bus: &Connection) {
    let Ok(entries) = fs::read_dir(script_dir()) else {
        return;
    };
    for entry in entries.flatten() {
        let file = entry.file_name();
        let Some(name) = file
            .to_str()
            .and_then(|f| f.strip_suffix(".js"))
            .filter(|f| f.starts_with(SCRIPT_PREFIX))
        else {
            continue;
        };
        let pid = name[SCRIPT_PREFIX.len()..]
            .split('-')
            .next()
            .and_then(|p| p.parse::<u32>().ok());
        if pid.is_some_and(|pid| !Path::new(&format!("/proc/{pid}")).exists()) {
            unload(bus, name);
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Random hex digits, for the names of scripts and the tokens of requests
fn random_hex() -> Result<String, WindowError> {
    let mut bytes = [0u8; 12];
    fs::File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut bytes))
        .map_err(|e| WindowError::Failed(format!("cannot get random bytes: {e}")))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Writes the file for the owner only and refuses to follow or replace an existing one
fn write_private(path: &Path, content: &str) -> Result<(), WindowError> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .and_then(|mut file| file.write_all(content.as_bytes()))
        .map_err(|e| WindowError::Failed(format!("cannot write {}: {e}", path.display())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn script_has_one_placeholder() {
        assert_eq!(SCRIPT_SOURCE.matches("__REQUEST__").count(), 1);
    }

    #[test]
    fn changes_reach_the_script_with_null_for_unset_fields() {
        let change = Change {
            id: "{a}".into(),
            width: Some(400),
            fullscreen: Some(false),
            ..Change::default()
        };
        let value = serde_json::to_value(&change).unwrap();
        // The script tests for `!= null`, so null and absent mean the same
        assert_eq!(value["x"], Value::Null);
        assert_eq!(value["width"], 400);
    }

    #[test]
    fn tokens_and_names_are_random() {
        let (a, b) = (random_hex().unwrap(), random_hex().unwrap());
        assert_eq!(a.len(), 24);
        assert_ne!(a, b);
    }

    #[test]
    fn reads_a_failed_script_as_an_error() {
        assert!(matches!(
            read_answer(r#"{"error":"boom"}"#),
            Err(WindowError::Failed(m)) if m.contains("boom")
        ));
        assert!(matches!(
            read_answer(r#"{"unsupported":"old"}"#),
            Err(WindowError::Unavailable(_))
        ));
        assert!(read_answer(r#"{"gone":true}"#).is_ok());
        assert!(read_answer("not json").is_err());
    }
}
