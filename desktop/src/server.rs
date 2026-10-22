// The Sheet server as a Node child running app/node-server.mjs. Commands go to its stdin and
// answers come back on its stdout as JSON lines; its logs pass through on stderr. Closing stdin
// (this process dying) makes the server save and exit, so it never outlives the app.
use serde_json::{json, Value};
use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::Duration;

#[derive(Clone, Debug)]
pub struct Paths {
    pub root: PathBuf,
    pub exports: PathBuf,
    pub system: PathBuf,
}

impl Paths {
    // Same layout as sheetPaths() in src/server/paths.mjs.
    pub fn from_root(root: PathBuf) -> Self {
        Paths { exports: root.join("Exports"), system: root.join(".sheet"), root }
    }
    fn from_json(value: &Value) -> Option<Self> {
        let get = |key: &str| value.get(key)?.as_str().map(PathBuf::from);
        Some(Paths { root: get("root")?, exports: get("exports")?, system: get("system")? })
    }
}

#[derive(Debug)]
pub struct StartError {
    pub message: String,
    pub code: Option<String>,
}

enum CallError {
    Failed(String),
    Gone,
}

type Reply = Sender<Result<(), String>>;

pub struct Server {
    pub paths: Paths,
    stdin: Mutex<ChildStdin>,
    child: Arc<Mutex<Child>>,
    calls: Arc<Mutex<HashMap<u64, Reply>>>,
    next: AtomicU64,
    stopping: Arc<AtomicBool>,
    exited: Arc<(Mutex<bool>, Condvar)>,
}

impl Server {
    // `on_quit` runs when the server asks the app to quit (after it has staged an update).
    pub fn start(
        project: &Path,
        node: &Path,
        port: u16,
        env: &[(&str, String)],
        on_crash: impl FnOnce(Option<i32>) + Send + 'static,
        on_quit: impl Fn() + Send + 'static,
    ) -> Result<Arc<Server>, StartError> {
        let mut child = crate::platform::no_console(&mut Command::new(node))
            .arg(project.join("app").join("node-server.mjs"))
            .current_dir(project)
            .env("SHEET_PORT", port.to_string())
            .env("PATH", search_path(node))
            .envs(env.iter().map(|(k, v)| (*k, v.as_str())))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|e| StartError { message: format!("Node could not be started from {}: {e}", node.display()), code: None })?;
        let stdout = child.stdout.take().expect("piped stdout");
        let stdin = child.stdin.take().expect("piped stdin");
        let child = Arc::new(Mutex::new(child));
        let calls: Arc<Mutex<HashMap<u64, Reply>>> = Default::default();
        let stopping = Arc::new(AtomicBool::new(false));
        let exited = Arc::new((Mutex::new(false), Condvar::new()));
        let (ready_tx, ready_rx) = mpsc::channel::<Result<Paths, StartError>>();

        {
            let (child, calls, stopping, exited) = (child.clone(), calls.clone(), stopping.clone(), exited.clone());
            thread::spawn(move || {
                let mut started = false;
                for line in BufReader::new(stdout).lines() {
                    let Ok(line) = line else { break };
                    let Ok(m) = serde_json::from_str::<Value>(&line) else { continue };
                    match m["type"].as_str() {
                        Some("ready") => {
                            started = true;
                            let paths = Paths::from_json(&m["paths"]).ok_or_else(|| StartError { message: "The Sheet server sent no data folder.".into(), code: None });
                            let _ = ready_tx.send(paths);
                        }
                        Some("failed") => {
                            let _ = ready_tx.send(Err(StartError {
                                message: m["message"].as_str().unwrap_or("The Sheet server failed to start.").into(),
                                code: m["code"].as_str().map(String::from),
                            }));
                        }
                        Some("quit") => on_quit(),
                        Some("result") => {
                            let pending = m["id"].as_u64().and_then(|id| calls.lock().unwrap().remove(&id));
                            let answer = match m["error"].as_str() { Some(error) => Err(error.to_string()), None => Ok(()) };
                            if let Some(pending) = pending { let _ = pending.send(answer); }
                        }
                        _ => {}
                    }
                }
                // stdout closes when the process ends. Pending calls fail by dropping their senders.
                let code = child.lock().unwrap().wait().ok().and_then(|status| status.code());
                calls.lock().unwrap().clear();
                let (done, signal) = &*exited;
                *done.lock().unwrap() = true;
                signal.notify_all();
                if !started {
                    let _ = ready_tx.send(Err(StartError { message: format!("The Sheet server exited while starting (code {code:?})."), code: None }));
                } else if !stopping.load(SeqCst) {
                    on_crash(code);
                }
            });
        }

        let paths = match ready_rx.recv_timeout(Duration::from_secs(90)) {
            Ok(result) => result?,
            Err(_) => {
                let _ = child.lock().unwrap().kill();
                return Err(StartError { message: "The Sheet server took too long to start.".into(), code: None });
            }
        };
        Ok(Arc::new(Server { paths, stdin: Mutex::new(stdin), child, calls, next: AtomicU64::new(0), stopping, exited }))
    }

    fn send(&self, message: Value) -> Result<(), CallError> {
        let mut stdin = self.stdin.lock().unwrap();
        writeln!(stdin, "{message}").and_then(|_| stdin.flush()).map_err(|_| CallError::Gone)
    }

    fn call(&self, kind: &str, args: Value, timeout: Duration) -> Result<(), CallError> {
        let id = self.next.fetch_add(1, SeqCst) + 1;
        let (tx, rx) = mpsc::channel();
        self.calls.lock().unwrap().insert(id, tx);
        self.send(json!({ "type": kind, "id": id, "args": args }))?;
        match rx.recv_timeout(timeout) {
            Ok(answer) => answer.map_err(CallError::Failed),
            Err(RecvTimeoutError::Timeout) => {
                self.calls.lock().unwrap().remove(&id);
                Err(CallError::Failed("The Sheet server did not answer in time.".into()))
            }
            Err(RecvTimeoutError::Disconnected) => Err(CallError::Gone),
        }
    }

    pub fn prepare_reload(&self) -> Result<(), String> {
        match self.call("prepareReload", Value::Null, Duration::from_secs(30)) {
            Ok(()) => Ok(()),
            Err(CallError::Failed(error)) => Err(error),
            Err(CallError::Gone) => Err("The Sheet server stopped.".into()),
        }
    }

    pub fn cancel_reload(&self) {
        let _ = self.send(json!({ "type": "cancelReload" }));
    }

    // Saves everything, then ends the process. A failed final save leaves the server running and usable.
    pub fn stop(&self) -> Result<(), String> {
        self.stopping.store(true, SeqCst);
        if let Err(CallError::Failed(error)) = self.call("stop", Value::Null, Duration::from_secs(120)) {
            self.stopping.store(false, SeqCst);
            return Err(error);
        }
        let _ = self.child.lock().unwrap().kill();
        let (done, signal) = &*self.exited;
        let _guard = signal.wait_timeout_while(done.lock().unwrap(), Duration::from_secs(10), |done| !*done);
        Ok(())
    }
}

// Apps opened from Finder get a minimal PATH; the server and its tools still need Node's folder.
fn search_path(node: &Path) -> OsString {
    let inherited = std::env::var_os("PATH").unwrap_or_default();
    let mut dirs: Vec<PathBuf> = node.parent().filter(|dir| !dir.as_os_str().is_empty()).map(Path::to_path_buf).into_iter().collect();
    dirs.extend(std::env::split_paths(&inherited).filter(|dir| !dir.as_os_str().is_empty()));
    for dir in crate::platform::NODE_DIRS.iter().map(PathBuf::from) {
        if !dirs.contains(&dir) { dirs.push(dir); }
    }
    std::env::join_paths(dirs).unwrap_or(inherited)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_folder_comes_first_on_the_search_path() {
        let node = std::env::temp_dir().join("sheet-node").join(if cfg!(windows) { "node.exe" } else { "node" });
        let dirs: Vec<PathBuf> = std::env::split_paths(&search_path(&node)).collect();
        assert_eq!(dirs[0], node.parent().unwrap());
        for dir in crate::platform::NODE_DIRS { assert!(dirs.contains(&PathBuf::from(dir))); }
        let bare: Vec<PathBuf> = std::env::split_paths(&search_path(Path::new("node"))).collect();
        assert!(bare.iter().all(|dir| !dir.as_os_str().is_empty()));
    }
}
