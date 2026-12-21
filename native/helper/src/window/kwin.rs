//! KWin: windows are read and changed by a KWin script, which answers with a D-Bus call back to the helper.
//! Any session bus client may load scripts, and the script API has what Wayland does not give clients.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use zbus::blocking::{Connection, Proxy as BusProxy};
use zbus::message::Header;

use super::{
    wait_until_applied, Backend, Change, Window, WindowError, BUS_TIMEOUT, CLOSE_LIMIT, SETTLING,
};
use crate::compositor::connect_to_kwin;

const SCRIPTING_PATH: &str = "/Scripting";
const SCRIPTING: &str = "org.kde.kwin.Scripting";
/// The interface that the scripts call back
const REPLY_INTERFACE: &str = "org.appium.LinuxHelper.Windows";
/// How long a script may take to answer for the first time; it only reads and sets a few properties
const FIRST_REPLY: Duration = Duration::from_secs(3);
/// The answers that wait for the helper; a peer that floods the helper is dropped beyond it
const QUEUE: usize = 256;
/// The scripts and their files are named like this, followed by the id of the helper and a random part
const SCRIPT_PREFIX: &str = "appium-linux-window-";
/// A helper holds a lock on this file while it lives, which tells the sweep that its scripts are in use
const LOCK_SUFFIX: &str = ".lock";

/// The script; `__REQUEST__` is replaced by a string literal that holds the request as JSON
const SCRIPT_SOURCE: &str = r#"
const request = JSON.parse(__REQUEST__);
const pick = (value, fallback) => (value == null ? fallback : value);
const round = (g) => ({x: Math.round(g.x), y: Math.round(g.y), width: Math.round(g.width), height: Math.round(g.height)});
const snapshot = (w) => ({
  id: String(w.internalId), pid: w.pid, title: String(w.caption), resourceClass: String(w.resourceClass),
  desktopFile: String(w.desktopFileName), frame: round(w.frameGeometry), client: round(w.clientGeometry),
  popup: !!w.popupWindow, minimized: !!w.minimized, fullscreen: !!w.fullScreen,
  maximized: w.maximizeMode === 3, active: w === workspace.activeWindow,
});
const answer = (body) =>
  callDBus(request.service, "/", request.interface, "Push", request.token, JSON.stringify(body));
const run = () => {
  if (request.op === "list") {
    answer({windows: workspace.windowList().filter((w) => request.pid == null || w.pid === request.pid).map(snapshot)});
    return;
  }
  const c = request.change;
  const id = request.op === "close" ? request.id : c.id;
  const w = workspace.windowList().find((x) => String(x.internalId) === id);
  if (!w) {
    answer({gone: true});
    return;
  }
  if (request.op === "close") {
    workspace.windowRemoved.connect((x) => {
      if (String(x.internalId) === id) answer({closed: true});
    });
    w.closeWindow();
    answer({closed: false});
    return;
  }
  // The client follows the compositor some time later: every change that it makes is answered, until the script ends
  for (const name of ["frameGeometryChanged", "maximizedChanged", "fullScreenChanged", "minimizedChanged", "activeChanged"]) {
    w[name].connect(() => answer({window: snapshot(w)}));
  }
  if (c.minimized === false || c.activate === true) w.minimized = false;
  if (c.fullscreen === false) w.fullScreen = false;
  if (c.maximized != null) w.setMaximize(c.maximized, c.maximized);
  if (c.fullscreen === true) w.fullScreen = true;
  if (["x", "y", "width", "height"].some((k) => c[k] != null)) {
    const g = w.frameGeometry;
    w.frameGeometry = {x: pick(c.x, g.x), y: pick(c.y, g.y), width: pick(c.width, g.width), height: pick(c.height, g.height)};
  }
  if (c.activate === true) workspace.activeWindow = w;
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
    closed: Option<bool>,
    unsupported: Option<String>,
    error: Option<String>,
}

struct Kwin {
    bus: Connection,
    /// The unique name of the KWin that was found: a restart of KWin ends it, and a program that takes the name later
    /// is not asked
    owner: String,
    replies: Receiver<String>,
    expected: Arc<Mutex<Option<Expected>>>,
    /// Where the script files go, and the id of this helper in their names
    dir: PathBuf,
    helper_id: String,
    /// Held for as long as the helper uses KWin
    _lock: HelperLock,
}

/// Connects to the scripting service of a running KWin
pub fn connect() -> Result<Box<dyn Backend>, String> {
    let dir = script_dir()?;
    let (queue, replies) = sync_channel(QUEUE);
    let expected = Arc::new(Mutex::new(None));
    let (bus, owner) = connect_to_kwin(BUS_TIMEOUT)?;
    bus.object_server()
        .at(
            "/",
            Replies {
                queue,
                expected: expected.clone(),
            },
        )
        .map_err(|e| format!("cannot serve the reply interface: {e}"))?;
    let helper_id = random_hex().map_err(|e| format!("{e:?}"))?;
    let lock = HelperLock::take(&dir, &helper_id)?;
    sweep_stale(&bus, &owner, &dir);
    Ok(Box::new(Kwin {
        bus,
        owner,
        replies,
        expected,
        dir,
        helper_id,
        _lock: lock,
    }))
}

impl Backend for Kwin {
    fn name(&self) -> &'static str {
        "kwin"
    }

    fn list(&mut self, pid: Option<u32>) -> Result<Vec<Window>, WindowError> {
        let (_script, answer) = self.start(json!({ "op": "list", "pid": pid }))?;
        answer
            .windows
            .ok_or_else(|| WindowError::Failed("KWin did not return the windows".into()))
    }

    fn update(&mut self, change: &Change) -> Result<Window, WindowError> {
        let (script, answer) = self.start(json!({ "op": "update", "change": change }))?;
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
        drop(script);
        settled
    }

    fn close(&mut self, id: &str) -> Result<bool, WindowError> {
        let (_script, mut answer) = self.start(json!({ "op": "close", "id": id }))?;
        if answer.gone == Some(true) {
            return Err(WindowError::NotFound(format!(
                "window {id} no longer exists"
            )));
        }
        let deadline = Instant::now() + CLOSE_LIMIT;
        loop {
            match answer.closed {
                Some(true) => return Ok(true),
                Some(false) => {}
                None => return Err(WindowError::Failed("KWin did not close the window".into())),
            }
            match self
                .replies
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            {
                Ok(body) => answer = read_answer(&body)?,
                Err(RecvTimeoutError::Timeout) => return Ok(false),
                Err(RecvTimeoutError::Disconnected) => {
                    return Err(WindowError::Failed("the reply channel closed".into()))
                }
            }
        }
    }
}

impl Kwin {
    /// Loads the script with the request, starts it and returns it with its first answer; the script stays loaded
    /// while the result is held, so that it can go on answering.
    ///
    /// The script is started with `Scripting.start`, not with `run` on its object: KWin numbers a script by the count
    /// of the scripts that are loaded, so after another script was unloaded a new one can get the number of one that
    /// is still loaded, and `run` on that path then does nothing.
    fn start(&mut self, mut request: Value) -> Result<(LoadedScript, Answer), WindowError> {
        let service = self
            .bus
            .unique_name()
            .map(|name| name.to_string())
            .ok_or_else(|| WindowError::Failed("the bus gave no name".into()))?;
        let token = random_hex()?;
        request["service"] = json!(service);
        request["interface"] = json!(REPLY_INTERFACE);
        request["token"] = json!(token);
        *self.expected.lock().expect("the lock is not poisoned") = Some(Expected {
            token,
            sender: self.owner.clone(),
        });
        // Answers to an earlier request are of no use
        while self.replies.try_recv().is_ok() {}

        let script =
            LoadedScript::load(&self.bus, &self.owner, &self.dir, &self.helper_id, &request)?;
        script.start()?;
        let body = self.replies.recv_timeout(FIRST_REPLY).map_err(|_| {
            WindowError::Failed(
                "KWin did not answer; the script may have failed (see the KWin log)".into(),
            )
        })?;
        Ok((script, read_answer(&body)?))
    }
}

/// Reads the answer of a script; a script that failed is an error
fn read_answer(body: &str) -> Result<Answer, WindowError> {
    let answer: Answer = serde_json::from_str(body).map_err(|e| {
        // The body can hold the titles of all windows, which belong in a log at most
        let shown: String = body.chars().take(200).collect();
        eprintln!("cannot read the answer of KWin ({e}): {shown}");
        WindowError::Failed("KWin answered with something that is not a window answer".into())
    })?;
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
    owner: String,
    name: String,
    path: PathBuf,
}

impl LoadedScript {
    fn load(
        bus: &Connection,
        owner: &str,
        dir: &Path,
        helper_id: &str,
        request: &Value,
    ) -> Result<Self, WindowError> {
        // The script can only be loaded from a file
        let name = format!("{SCRIPT_PREFIX}{helper_id}-{}", random_hex()?);
        let path = dir.join(format!("{name}.js"));
        let literal = serde_json::to_string(&request.to_string())
            .expect("a string is serializable")
            .replace('\u{2028}', "\\u2028")
            .replace('\u{2029}', "\\u2029");
        write_private(&path, &SCRIPT_SOURCE.replace("__REQUEST__", &literal))?;
        let id: Result<i32, String> = BusProxy::new(bus, owner, SCRIPTING_PATH, SCRIPTING)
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
                owner: owner.to_string(),
                name,
                path,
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

    /// Starts the loaded scripts that are not running yet, which is this one
    fn start(&self) -> Result<(), WindowError> {
        BusProxy::new(&self.bus, self.owner.as_str(), SCRIPTING_PATH, SCRIPTING)
            .and_then(|scripting| scripting.call::<_, _, ()>("start", &()))
            .map_err(|e| WindowError::Failed(format!("KWin did not start the script: {e}")))
    }
}

impl Drop for LoadedScript {
    fn drop(&mut self) {
        unload(&self.bus, &self.owner, &self.name);
        let _ = fs::remove_file(&self.path);
    }
}

fn unload(bus: &Connection, owner: &str, name: &str) {
    let _ = BusProxy::new(bus, owner, SCRIPTING_PATH, SCRIPTING)
        .and_then(|s| s.call::<_, _, bool>("unloadScript", &(name,)));
}

/// The directory of the script files: the runtime directory of the user, which only the user can enter
fn script_dir() -> Result<PathBuf, String> {
    std::env::var_os("XDG_RUNTIME_DIR")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| {
            "XDG_RUNTIME_DIR is not set, so there is no private directory for the scripts".into()
        })
}

/// A lock on a file of the runtime directory that a helper holds while it lives. A lock belongs to the open file, so
/// it tells a live helper from a dead one across process id namespaces, and a reused process id does not fool it.
struct HelperLock {
    _file: fs::File,
    path: PathBuf,
}

impl HelperLock {
    fn take(dir: &Path, helper_id: &str) -> Result<Self, String> {
        let path = dir.join(format!("{SCRIPT_PREFIX}{helper_id}{LOCK_SUFFIX}"));
        let file =
            open_private(&path).map_err(|e| format!("cannot create {}: {e}", path.display()))?;
        try_lock(&file).map_err(|e| format!("cannot lock {}: {e}", path.display()))?;
        Ok(Self { _file: file, path })
    }
}

impl Drop for HelperLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn try_lock(file: &fs::File) -> std::io::Result<()> {
    rustix::fs::flock(file, rustix::fs::FlockOperation::NonBlockingLockExclusive)
        .map_err(std::io::Error::from)
}

/// Whether the helper with this id is gone: its lock file is missing or nobody holds the lock
fn is_helper_gone(dir: &Path, helper_id: &str) -> bool {
    let path = dir.join(format!("{SCRIPT_PREFIX}{helper_id}{LOCK_SUFFIX}"));
    match fs::File::open(&path) {
        Ok(file) => try_lock(&file).is_ok(),
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    }
}

/// Unloads the scripts and deletes the files that a helper left behind when it was killed in the middle of a request
fn sweep_stale(bus: &Connection, owner: &str, dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let file = entry.file_name();
        let Some(file) = file.to_str() else { continue };
        let Some(rest) = file.strip_prefix(SCRIPT_PREFIX) else {
            continue;
        };
        if let Some(helper_id) = rest.strip_suffix(LOCK_SUFFIX) {
            if is_hex(helper_id) && is_helper_gone(dir, helper_id) {
                let _ = fs::remove_file(entry.path());
            }
        } else if let Some((helper_id, random)) =
            rest.strip_suffix(".js").and_then(|r| r.split_once('-'))
        {
            if is_hex(helper_id) && is_hex(random) && is_helper_gone(dir, helper_id) {
                unload(bus, owner, &file[..file.len() - ".js".len()]);
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

fn is_hex(text: &str) -> bool {
    !text.is_empty() && text.chars().all(|c| c.is_ascii_hexdigit())
}

/// Random hex digits, for the names of scripts and the tokens of requests
fn random_hex() -> Result<String, WindowError> {
    let mut bytes = [0u8; 12];
    fs::File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut bytes))
        .map_err(|e| WindowError::Failed(format!("cannot get random bytes: {e}")))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Creates the file for the owner only and refuses to follow or replace an existing one
fn open_private(path: &Path) -> std::io::Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}

fn write_private(path: &Path, content: &str) -> Result<(), WindowError> {
    use std::io::Write;
    open_private(path)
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
    fn tells_a_live_helper_from_a_dead_one_by_its_lock() {
        let dir = std::env::temp_dir().join(format!("kwin-lock-test-{}", random_hex().unwrap()));
        fs::create_dir(&dir).unwrap();
        assert!(is_helper_gone(&dir, "abc"), "no lock file");
        let lock = HelperLock::take(&dir, "abc").unwrap();
        assert!(!is_helper_gone(&dir, "abc"), "locked");
        drop(lock);
        assert!(is_helper_gone(&dir, "abc"), "released");
        // A lock file that nobody holds is left by a killed helper
        fs::write(dir.join(format!("{SCRIPT_PREFIX}def{LOCK_SUFFIX}")), "").unwrap();
        assert!(is_helper_gone(&dir, "def"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn does_not_put_the_body_in_the_error_of_an_unreadable_answer() {
        let error = read_answer("<window titles>").err().unwrap();
        assert!(matches!(error, WindowError::Failed(m) if !m.contains("titles")));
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
