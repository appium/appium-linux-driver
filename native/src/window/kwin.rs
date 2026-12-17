//! KWin: windows are read and changed by a KWin script, which answers with a D-Bus call back to the helper.
//! Any session bus client may load scripts, and the script API has what Wayland does not give clients.

use std::fs;
use std::path::PathBuf;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use zbus::blocking::connection::Builder as BusBuilder;
use zbus::blocking::{Connection, Proxy as BusProxy};

use super::{wait_until_applied, Backend, Change, Settling, Window, WindowError};

const KWIN: &str = "org.kde.KWin";
const SCRIPTING_PATH: &str = "/Scripting";
const SCRIPTING: &str = "org.kde.kwin.Scripting";
const SCRIPT: &str = "org.kde.kwin.Script";
/// The interface that the scripts call back
const REPLY_INTERFACE: &str = "org.appium.LinuxHelper.Windows";
/// How long a call to the bus or a script's answer may take
const TIMEOUT: Duration = Duration::from_secs(5);

/// How long to wait for the clients to follow a change
const SETTLING: Settling = Settling {
    poll: Duration::from_millis(25),
    quiet: Duration::from_millis(250),
    idle: Duration::from_millis(750),
};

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
const find = (id) => workspace.windowList().find((w) => String(w.internalId) === id);
const answer = (body) =>
  callDBus(request.service, "/", request.interface, "Push", request.token, JSON.stringify(body));
try {
  if (request.op === "list") {
    answer({windows: workspace.windowList().filter((w) => request.pid == null || w.pid === request.pid).map(snapshot)});
  } else {
    const c = request.change || {id: request.id};
    const w = find(c.id);
    if (!w) {
      answer({gone: true});
    } else if (request.op === "get") {
      answer({window: snapshot(w)});
    } else {
      // The compositor applies these in turn and the client answers later, so what is read back may be old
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
    }
  }
} catch (e) {
  answer({error: String(e)});
}
"#;

/// Receives the answers of the scripts
struct Replies {
    sender: Sender<(String, String)>,
}

#[zbus::interface(name = "org.appium.LinuxHelper.Windows")]
impl Replies {
    fn push(&self, token: String, body: String) {
        let _ = self.sender.send((token, body));
    }
}

/// What a script answers with
#[derive(Deserialize)]
struct Answer {
    windows: Option<Vec<Window>>,
    window: Option<Window>,
    gone: Option<bool>,
    error: Option<String>,
}

struct Kwin {
    bus: Connection,
    replies: Receiver<(String, String)>,
    requests: u64,
}

/// Connects to the scripting service of a running KWin
pub fn connect() -> Result<Box<dyn Backend>, String> {
    let (sender, replies) = channel();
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
        .at("/", Replies { sender })
        .map_err(|e| format!("cannot serve the reply interface: {e}"))?;
    Ok(Box::new(Kwin {
        bus,
        replies,
        requests: 0,
    }))
}

impl Backend for Kwin {
    fn name(&self) -> &'static str {
        "kwin"
    }

    fn list(&mut self, pid: Option<u32>) -> Result<Vec<Window>, WindowError> {
        let answer = self.run(json!({ "op": "list", "pid": pid }))?;
        answer
            .windows
            .ok_or_else(|| WindowError::Failed("KWin did not return the windows".into()))
    }

    fn update(&mut self, change: &Change) -> Result<Window, WindowError> {
        let first = self.run_for_window(json!({ "op": "update", "change": change }), &change.id)?;
        let id = change.id.clone();
        wait_until_applied(change, first, &SETTLING, || {
            self.run_for_window(json!({ "op": "get", "id": id }), &id)
        })
    }
}

impl Kwin {
    /// Runs a script that answers with a window
    fn run_for_window(&mut self, request: Value, id: &str) -> Result<Window, WindowError> {
        let answer = self.run(request)?;
        if answer.gone == Some(true) {
            return Err(WindowError::NotFound(format!(
                "window {id} no longer exists"
            )));
        }
        answer
            .window
            .ok_or_else(|| WindowError::Failed("KWin did not return the window".into()))
    }

    /// Runs the script with the request and waits for its answer
    fn run(&mut self, mut request: Value) -> Result<Answer, WindowError> {
        self.requests += 1;
        let token = format!("{}-{}", std::process::id(), self.requests);
        let service = self
            .bus
            .unique_name()
            .map(|name| name.to_string())
            .ok_or_else(|| WindowError::Failed("the bus gave no name".into()))?;
        request["service"] = json!(service);
        request["interface"] = json!(REPLY_INTERFACE);
        request["token"] = json!(token);
        let script = LoadedScript::load(&self.bus, &request, &token)?;
        script.run()?;
        let body = self.wait_for(&token)?;
        drop(script);
        let answer: Answer = serde_json::from_str(&body)
            .map_err(|e| WindowError::Failed(format!("KWin answered with {body}: {e}")))?;
        match answer.error {
            Some(message) => Err(WindowError::Failed(format!(
                "KWin script failed: {message}"
            ))),
            None => Ok(answer),
        }
    }

    /// Takes the answer with the token; answers of earlier, timed out requests are dropped
    fn wait_for(&self, token: &str) -> Result<String, WindowError> {
        let deadline = Instant::now() + TIMEOUT;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match self.replies.recv_timeout(left) {
                Ok((got, body)) if got == token => return Ok(body),
                Ok(_) => continue,
                Err(_) => {
                    return Err(WindowError::Failed(
                        "KWin did not answer; the script may have failed (see the KWin log)".into(),
                    ))
                }
            }
        }
    }
}

/// A script that is loaded into KWin; it is unloaded and its file deleted when this is dropped
struct LoadedScript<'a> {
    bus: &'a Connection,
    name: String,
    path: PathBuf,
    id: i32,
}

impl<'a> LoadedScript<'a> {
    fn load(bus: &'a Connection, request: &Value, token: &str) -> Result<Self, WindowError> {
        // The script can only be loaded from a file
        let name = format!("appium-linux-window-{token}");
        let path = std::env::temp_dir().join(format!("{name}.js"));
        let literal = serde_json::to_string(&request.to_string())
            .expect("a string is serializable")
            .replace('\u{2028}', "\\u2028")
            .replace('\u{2029}', "\\u2029");
        write_private(&path, &SCRIPT_SOURCE.replace("__REQUEST__", &literal))?;
        let scripting = BusProxy::new(bus, KWIN, SCRIPTING_PATH, SCRIPTING);
        let id: Result<i32, String> = scripting
            .and_then(|s| {
                s.call(
                    "loadScript",
                    &(path.to_string_lossy().as_ref(), name.as_str()),
                )
            })
            .map_err(|e| e.to_string());
        match id {
            Ok(id) if id >= 0 => Ok(Self {
                bus,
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
            self.bus,
            KWIN,
            format!("{SCRIPTING_PATH}/Script{}", self.id),
            SCRIPT,
        )
        .and_then(|script| script.call::<_, _, ()>("run", &()))
        .map_err(|e| WindowError::Failed(format!("KWin did not run the script: {e}")))
    }
}

impl Drop for LoadedScript<'_> {
    fn drop(&mut self) {
        let _ = BusProxy::new(self.bus, KWIN, SCRIPTING_PATH, SCRIPTING)
            .and_then(|s| s.call::<_, _, bool>("unloadScript", &(self.name.as_str(),)));
        let _ = fs::remove_file(&self.path);
    }
}

/// Writes the file for the owner only and refuses to follow or replace an existing one
fn write_private(path: &PathBuf, content: &str) -> Result<(), WindowError> {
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
}
