use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, Mutex};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

struct Proc {
    child: Child,
    stdin: ChildStdin,
    lines: mpsc::Receiver<String>,
    next_id: u64,
}

impl Drop for Proc {
    fn drop(&mut self) {
        // kill_on_drop(true) sköter själva dödandet; detta är bara en sista utväg.
        let _ = self.child.start_kill();
    }
}

pub struct Sidecar {
    script: PathBuf,
    python: String,
    extgrab_dir: Option<PathBuf>,
    proc: Mutex<Option<Proc>>,
    stderr_tail: Arc<StdMutex<VecDeque<String>>>,
}

pub struct SidecarInfo {
    pub script: PathBuf,
    pub script_exists: bool,
    pub python: String,
    pub extgrab_dir: Option<PathBuf>,
}

impl Sidecar {
    pub fn new() -> Arc<Self> {
        let script = resolve_script();
        let python = std::env::var("EXCO_PYTHON")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "python".to_string());
        let extgrab_dir = resolve_extgrab_dir();
        Arc::new(Self {
            script,
            python,
            extgrab_dir,
            proc: Mutex::new(None),
            stderr_tail: Arc::new(StdMutex::new(VecDeque::new())),
        })
    }

    pub fn info(&self) -> SidecarInfo {
        SidecarInfo {
            script_exists: self.script.exists(),
            script: self.script.clone(),
            python: self.python.clone(),
            extgrab_dir: self.extgrab_dir.clone(),
        }
    }

    fn tail(&self) -> String {
        let tail = self.stderr_tail.lock().unwrap();
        let joined: Vec<String> = tail
            .iter()
            .rev()
            .take(8)
            .rev()
            .map(|line| {
                let mut s: String = line.chars().take(240).collect();
                if line.chars().count() > 240 {
                    s.push('…');
                }
                s
            })
            .collect();
        if joined.is_empty() {
            String::new()
        } else {
            format!(" | sidecar: {}", joined.join(" / "))
        }
    }

    async fn spawn_proc(&self) -> Result<Proc> {
        if !self.script.exists() {
            bail!(
                "sidecar script {} was not found (set EXCO_SIDECAR_SCRIPT)",
                self.script.display()
            );
        }
        let mut cmd = Command::new(&self.python);
        cmd.arg("-u")
            .arg(&self.script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("PYTHONIOENCODING", "utf-8")
            .env("PYTHONUTF8", "1")
            .env("PYTHONUNBUFFERED", "1")
            .kill_on_drop(true);
        if let Some(dir) = &self.extgrab_dir {
            cmd.env("EXCO_EXTGRAB_DIR", dir);
        }
        if let Ok(headless) = std::env::var("EXCO_HEADLESS") {
            cmd.env("EXCO_HEADLESS", headless);
        }
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = cmd.spawn().with_context(|| {
            format!(
                "could not start the Python sidecar ({} {}) – make sure Python is on PATH or set EXCO_PYTHON",
                self.python,
                self.script.display()
            )
        })?;
        let stdin = child.stdin.take().ok_or_else(|| anyhow!("sidecar has no stdin"))?;
        let stdout = child.stdout.take().ok_or_else(|| anyhow!("sidecar has no stdout"))?;
        let stderr = child.stderr.take().ok_or_else(|| anyhow!("sidecar has no stderr"))?;

        let (tx, rx) = mpsc::channel::<String>(128);
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            loop {
                match lines.next_line().await {
                    Ok(Some(line)) => {
                        if tx.send(line).await.is_err() {
                            break;
                        }
                    }
                    _ => break,
                }
            }
        });

        let tail = self.stderr_tail.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                tracing::debug!(target: "exco::sidecar", "{line}");
                let mut t = tail.lock().unwrap();
                if t.len() >= 80 {
                    t.pop_front();
                }
                t.push_back(line);
            }
        });

        Ok(Proc {
            child,
            stdin,
            lines: rx,
            next_id: 1,
        })
    }

    /// Send one request and wait for its matching response line.
    pub async fn request(&self, cmd: &str, args: Value, timeout: Duration) -> Result<Value> {
        let mut guard = self.proc.lock().await;
        if guard.is_none() {
            *guard = Some(self.spawn_proc().await?);
        }
        let proc = guard.as_mut().expect("sidecar just spawned");
        let id = proc.next_id;
        proc.next_id += 1;

        let mut obj = match args {
            Value::Object(map) => map,
            _ => serde_json::Map::new(),
        };
        obj.insert("id".into(), json!(id));
        obj.insert("cmd".into(), json!(cmd));
        let line = serde_json::to_string(&Value::Object(obj))? + "\n";

        let write_res = async {
            proc.stdin.write_all(line.as_bytes()).await?;
            proc.stdin.flush().await
        }
        .await;
        if let Err(err) = write_res {
            let tail = self.tail();
            *guard = None;
            bail!("could not write to the sidecar: {err}{tail}");
        }

        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                let tail = self.tail();
                *guard = None;
                bail!(
                    "sidecar timeout after {} s on '{cmd}'{tail}",
                    timeout.as_secs()
                );
            }
            match tokio::time::timeout(remaining, proc.lines.recv()).await {
                Ok(Some(text)) => {
                    let value: Value = match serde_json::from_str(&text) {
                        Ok(v) => v,
                        Err(_) => continue,
                    };
                    if value.get("id").and_then(|v| v.as_u64()) != Some(id) {
                        // t.ex. {"event":"ready"} eller en försenad respons
                        continue;
                    }
                    if value.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                        return Ok(value.get("result").cloned().unwrap_or(Value::Null));
                    }
                    let msg = value
                        .get("error")
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown sidecar error")
                        .to_string();
                    bail!("{msg}");
                }
                Ok(None) => {
                    let tail = self.tail();
                    *guard = None;
                    bail!("the sidecar exited unexpectedly{tail}");
                }
                Err(_) => {
                    let tail = self.tail();
                    *guard = None;
                    bail!(
                        "sidecar timeout after {} s on '{cmd}' (Chrome may have stalled){tail}",
                        timeout.as_secs()
                    );
                }
            }
        }
    }

    /// Best-effort graceful shutdown: ask the bridge to close Chrome, then kill.
    pub async fn shutdown(&self) {
        let mut guard = self.proc.lock().await;
        let Some(mut proc) = guard.take() else {
            return;
        };
        let id = proc.next_id;
        let line = json!({"id": id, "cmd": "close"}).to_string() + "\n";
        let _ = proc.stdin.write_all(line.as_bytes()).await;
        let _ = proc.stdin.flush().await;
        let wait_close = async {
            while let Some(text) = proc.lines.recv().await {
                if let Ok(v) = serde_json::from_str::<Value>(&text) {
                    if v.get("id").and_then(|x| x.as_u64()) == Some(id) {
                        return true;
                    }
                }
            }
            false
        };
        let _ = tokio::time::timeout(Duration::from_secs(8), wait_close).await;
        let _ = proc.child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(2), proc.child.wait()).await;
    }
}

fn resolve_extgrab_dir() -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("EXCO_EXTGRAB_DIR") {
        let path = PathBuf::from(dir);
        if path.exists() {
            return Some(path);
        }
    }
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let candidates = [
        manifest.parent().map(|p| p.parent().map(|pp| pp.join("extgrab"))).flatten(),
        manifest.parent().map(|p| p.join("extgrab")),
        Some(PathBuf::from(r"E:\Projekt\extgrab")),
    ];
    candidates
        .into_iter()
        .flatten()
        .find(|p| p.join("extgrab").join("__init__.py").exists())
}

fn resolve_script() -> PathBuf {
    if let Ok(p) = std::env::var("EXCO_SIDECAR_SCRIPT") {
        return PathBuf::from(p);
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("sidecar").join("exco_bridge.py"));
            candidates.push(dir.join("resources").join("sidecar").join("exco_bridge.py"));
            candidates.push(dir.join("..").join("sidecar").join("exco_bridge.py"));
            candidates.push(
                dir.join("..")
                    .join("..")
                    .join("..")
                    .join("sidecar")
                    .join("exco_bridge.py"),
            );
        }
    }
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    candidates.push(manifest.join("..").join("sidecar").join("exco_bridge.py"));
    if let Some(found) = candidates.iter().find(|p| p.exists()) {
        return found.clone();
    }
    manifest.join("..").join("sidecar").join("exco_bridge.py")
}

#[allow(dead_code)]
fn _assert_path(_p: &Path) {}
