//! Embedded mpv player.
//!
//! mpv is spawned as a child process rendering into its own borderless window
//! (hidden from the taskbar) that is kept directly *below* the transparent
//! WebView2 app window and glued to its client area. The React player overlays
//! its own HTML controls and loading UI on top and talks to mpv over its JSON
//! IPC pipe (play/pause, seek, volume, subtitles, audio tracks, state).

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

// ---------------------------------------------------------------------------
// Win32 child host window (kept below the WebView2 surface)
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod host {
    use std::ffi::c_void;

    pub type Hwnd = isize;

    #[repr(C)]
    struct Point {
        x: i32,
        y: i32,
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn CreateWindowExW(
            dw_ex_style: u32,
            lp_class_name: *const u16,
            lp_window_name: *const u16,
            dw_style: u32,
            x: i32,
            y: i32,
            w: i32,
            h: i32,
            hwnd_parent: Hwnd,
            h_menu: Hwnd,
            h_instance: Hwnd,
            lp_param: *mut c_void,
        ) -> Hwnd;
        fn DestroyWindow(hwnd: Hwnd) -> i32;
        fn SetWindowPos(
            hwnd: Hwnd,
            hwnd_insert_after: Hwnd,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> i32;
        fn ShowWindow(hwnd: Hwnd, cmd: i32) -> i32;
        fn ClientToScreen(hwnd: Hwnd, point: *mut Point) -> i32;
        fn IsWindow(hwnd: Hwnd) -> i32;
        fn IsWindowVisible(hwnd: Hwnd) -> i32;
        fn IsIconic(hwnd: Hwnd) -> i32;
    }

    // Borderless, focus-less tool window: it never shows in the taskbar or
    // alt-tab, and it sits directly *below* the DWM-transparent app window so
    // the transparent parts of the WebView2 (the player stage) reveal it.
    const WS_POPUP: u32 = 0x8000_0000;
    const WS_EX_TOOLWINDOW: u32 = 0x0000_0080;
    const WS_EX_NOACTIVATE: u32 = 0x0800_0000;
    // "STATIC" control style that fills its client area with black, so no
    // light brush ever flashes between the video frames.
    const SS_BLACKRECT: u32 = 0x0000_0004;
    const SW_HIDE: i32 = 0;
    const SW_SHOWNOACTIVATE: i32 = 4;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_SHOWWINDOW: u32 = 0x0040;

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn create(x: i32, y: i32, width: i32, height: i32, visible: bool) -> Hwnd {
        let class = wide("STATIC");
        let title = wide("");
        let hwnd = unsafe {
            CreateWindowExW(
                WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                class.as_ptr(),
                title.as_ptr(),
                WS_POPUP | SS_BLACKRECT,
                x,
                y,
                width.max(1),
                height.max(1),
                0,
                0,
                0,
                std::ptr::null_mut(),
            )
        };
        if hwnd != 0 && visible {
            unsafe {
                ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            }
        }
        hwnd
    }

    /// Positions the video surface in screen coordinates, directly below the
    /// app window in the Z order. Coordinates are physical pixels relative to
    /// the app window's client area.
    pub fn place(app: Hwnd, hwnd: Hwnd, x: i32, y: i32, width: i32, height: i32, visible: bool) {
        if hwnd == 0 || app == 0 {
            return;
        }
        unsafe {
            if IsWindow(hwnd) == 0 || IsWindow(app) == 0 {
                return;
            }
            if !visible
                || width <= 0
                || height <= 0
                || IsIconic(app) != 0
                || IsWindowVisible(app) == 0
            {
                if IsWindowVisible(hwnd) != 0 {
                    ShowWindow(hwnd, SW_HIDE);
                }
                return;
            }
            let mut origin = Point { x: 0, y: 0 };
            if ClientToScreen(app, &mut origin) == 0 {
                return;
            }
            // Inserting the surface right after the app window in the Z order
            // puts it immediately behind it: the DWM-transparent app window
            // then shows the video through its transparent WebView2 pixels.
            SetWindowPos(
                hwnd,
                app,
                origin.x + x,
                origin.y + y,
                width,
                height,
                SWP_NOACTIVATE | SWP_SHOWWINDOW,
            );
            if IsWindowVisible(hwnd) == 0 {
                ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            }
        }
    }

    pub fn destroy(hwnd: Hwnd) {
        if hwnd != 0 {
            unsafe {
                DestroyWindow(hwnd);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// mpv JSON IPC
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct MpvTrack {
    pub id: i64,
    pub kind: String,
    pub title: String,
    pub lang: String,
    pub codec: String,
    pub selected: bool,
    pub external: bool,
    pub channels: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MpvState {
    pub active: bool,
    pub file_loaded: bool,
    pub time_pos: f64,
    pub duration: f64,
    pub pause: bool,
    pub paused_for_cache: bool,
    pub cache_buffering_state: f64,
    pub cache_duration: f64,
    pub core_idle: bool,
    pub seeking: bool,
    pub eof_reached: bool,
    pub media_title: String,
    pub volume: f64,
    pub mute: bool,
    pub audio_tracks: Vec<MpvTrack>,
    pub error: Option<String>,
}

impl Default for MpvState {
    fn default() -> Self {
        Self {
            active: false,
            file_loaded: false,
            time_pos: 0.0,
            duration: 0.0,
            pause: false,
            paused_for_cache: false,
            cache_buffering_state: 0.0,
            cache_duration: 0.0,
            core_idle: true,
            seeking: false,
            eof_reached: false,
            media_title: String::new(),
            volume: 100.0,
            mute: false,
            audio_tracks: Vec::new(),
            error: None,
        }
    }
}

/// Maps mpv request ids to command names so failed commands can be reported
/// (and expected failures such as `sub-remove` with no subtitles ignored).
type PendingMap = Arc<Mutex<HashMap<u64, String>>>;

/// Queues JSON commands for mpv. The IPC pipe is opened in overlapped mode and
/// driven by two Tokio tasks (one writer, one reader): on Windows, a blocking
/// ReadFile and WriteFile on the same synchronous named-pipe handle can
/// deadlock each other, which used to freeze startup and closing.
#[derive(Clone, Debug)]
struct IpcWriter {
    tx: tokio::sync::mpsc::UnboundedSender<String>,
    next_id: Arc<AtomicU64>,
    pending: PendingMap,
}

impl IpcWriter {
    #[cfg(windows)]
    fn spawn(
        pipe: tokio::net::windows::named_pipe::NamedPipeClient,
        rt: &tokio::runtime::Handle,
        pending: PendingMap,
    ) -> (Self, tokio::io::ReadHalf<tokio::net::windows::named_pipe::NamedPipeClient>) {
        use tokio::io::AsyncWriteExt;
        let (read_half, mut write_half) = tokio::io::split(pipe);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        rt.spawn(async move {
            while let Some(line) = rx.recv().await {
                tracing::debug!("mpv ipc <- {}", line.trim_end());
                let sent = write_half.write_all(line.as_bytes()).await.is_ok()
                    && write_half.flush().await.is_ok();
                if !sent {
                    tracing::debug!("mpv ipc write end closed");
                    break;
                }
            }
        });
        let writer = Self {
            tx,
            next_id: Arc::new(AtomicU64::new(100)),
            pending,
        };
        (writer, read_half)
    }

    fn send(&self, command: Value) -> Result<(), String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let label = command
            .get(0)
            .and_then(Value::as_str)
            .unwrap_or("command")
            .to_string();
        if let Ok(mut pending) = self.pending.lock() {
            pending.insert(id, label);
        }
        let line = json!({ "command": command, "request_id": id }).to_string() + "\n";
        self.tx
            .send(line)
            .map_err(|_| "mpv is no longer accepting commands".to_string())
    }
}

fn observe_properties(writer: &IpcWriter) {
    let names = [
        "time-pos",
        "duration",
        "pause",
        "paused-for-cache",
        "cache-buffering-state",
        "demuxer-cache-duration",
        "core-idle",
        "seeking",
        "eof-reached",
        "media-title",
        "volume",
        "mute",
        "track-list",
        "idle-active",
    ];
    for (i, name) in names.iter().enumerate() {
        let _ = writer.send(json!(["observe_property", i + 1, name]));
    }
}

fn parse_tracks(value: &Value) -> Vec<MpvTrack> {
    let Some(list) = value.as_array() else {
        return Vec::new();
    };
    list.iter()
        .filter_map(|t| {
            let kind = t.get("type")?.as_str()?.to_string();
            if kind != "audio" && kind != "sub" {
                return None;
            }
            Some(MpvTrack {
                id: t.get("id").and_then(Value::as_i64).unwrap_or(0),
                kind,
                title: t
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                lang: t
                    .get("lang")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                codec: t
                    .get("codec")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                selected: t.get("selected").and_then(Value::as_bool).unwrap_or(false),
                external: t.get("external").and_then(Value::as_bool).unwrap_or(false),
                channels: t
                    .get("demux-channel-count")
                    .and_then(Value::as_i64)
                    .unwrap_or(0),
            })
        })
        .collect()
}

fn apply_property(state: &mut MpvState, name: &str, data: &Value) {
    let num = |v: &Value| v.as_f64().unwrap_or(0.0);
    let flag = |v: &Value| v.as_bool().unwrap_or(false);
    match name {
        "time-pos" => state.time_pos = num(data),
        "duration" => state.duration = num(data),
        "pause" => state.pause = flag(data),
        "paused-for-cache" => state.paused_for_cache = flag(data),
        "cache-buffering-state" => state.cache_buffering_state = num(data),
        "demuxer-cache-duration" => state.cache_duration = num(data),
        "core-idle" => state.core_idle = flag(data),
        "seeking" => state.seeking = flag(data),
        "eof-reached" => state.eof_reached = flag(data),
        "media-title" => {
            state.media_title = data.as_str().unwrap_or("").to_string();
        }
        "volume" => state.volume = num(data),
        "mute" => state.mute = flag(data),
        "idle-active" => state.active = !flag(data),
        "track-list" => {
            let tracks = parse_tracks(data);
            state.audio_tracks = tracks.into_iter().filter(|t| t.kind == "audio").collect();
        }
        _ => {}
    }
}

fn handle_ipc_line(line: &str, state: &Arc<Mutex<MpvState>>, pending: &PendingMap) {
    let Ok(value) = serde_json::from_str::<Value>(line) else {
        return;
    };
    if let Some(event) = value.get("event").and_then(Value::as_str) {
        match event {
            "property-change" => {
                let name = value.get("name").and_then(Value::as_str).unwrap_or("");
                let data = value.get("data").cloned().unwrap_or(Value::Null);
                if name == "track-list" {
                    if let Some(list) = data.as_array() {
                        let picked: Vec<String> = list
                            .iter()
                            .filter(|t| t.get("selected").and_then(Value::as_bool) == Some(true))
                            .map(|t| {
                                format!(
                                    "{}:{}:{}",
                                    t.get("type").and_then(Value::as_str).unwrap_or("?"),
                                    t.get("id").and_then(Value::as_i64).unwrap_or(0),
                                    t.get("lang").and_then(Value::as_str).unwrap_or("")
                                )
                            })
                            .collect();
                        tracing::debug!(?picked, "mpv selected tracks");
                    }
                }
                if let Ok(mut st) = state.lock() {
                    apply_property(&mut st, name, &data);
                }
            }
            // `file-loaded` is an mpv event (MPV_EVENT_FILE_LOADED), not an
            // observable property – the property of that name only ever
            // reports null, so the loaded state has to come from the event.
            "file-loaded" => {
                if let Ok(mut st) = state.lock() {
                    st.file_loaded = true;
                }
            }
            "start-file" => {
                if let Ok(mut st) = state.lock() {
                    st.error = None;
                    st.eof_reached = false;
                    st.file_loaded = false;
                    st.time_pos = 0.0;
                    st.duration = 0.0;
                    st.seeking = false;
                    st.paused_for_cache = false;
                    st.active = true;
                }
            }
            "end-file" => {
                let reason = value
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let detail = value
                    .get("error")
                    .and_then(Value::as_str)
                    .or_else(|| value.get("file_error").and_then(Value::as_str))
                    .unwrap_or("")
                    .to_string();
                if let Ok(mut st) = state.lock() {
                    st.file_loaded = false;
                    if reason == "eof" {
                        st.eof_reached = true;
                    } else if reason == "error" {
                        st.error = Some(if detail.is_empty() {
                            "mpv could not play this file".to_string()
                        } else {
                            detail
                        });
                    }
                }
            }
            _ => {}
        }
        return;
    }
    // Command replies: {"error":"success","request_id":N,"data":...}
    if let Some(err) = value.get("error").and_then(Value::as_str) {
        let request = value.get("request_id").and_then(Value::as_u64).unwrap_or(0);
        let label = pending
            .lock()
            .ok()
            .and_then(|mut map| map.remove(&request));
        if err != "success" && label.as_deref() != Some("sub-remove") {
            tracing::debug!("mpv IPC error: {err} (command {label:?}, request_id={request})");
        }
    }
}

#[cfg(windows)]
fn spawn_ipc_reader(
    reader: tokio::io::ReadHalf<tokio::net::windows::named_pipe::NamedPipeClient>,
    state: Arc<Mutex<MpvState>>,
    pending: PendingMap,
    rt: &tokio::runtime::Handle,
    stop: Arc<AtomicBool>,
) {
    use tokio::io::{AsyncBufReadExt, BufReader};
    rt.spawn(async move {
        let mut lines = BufReader::new(reader).lines();
        loop {
            match lines.next_line().await {
                Ok(Some(line)) => handle_ipc_line(&line, &state, &pending),
                Ok(None) => break,
                Err(_) => break,
            }
        }
        // The pipe closed. On a deliberate close `stop` is already set; otherwise
        // mpv died on its own (crash, killed) and the UI must leave the loading
        // state and offer a retry instead of freezing on the last frame.
        if !stop.load(Ordering::Relaxed) {
            if let Ok(mut st) = state.lock() {
                if st.error.is_none() && !st.eof_reached {
                    st.error = Some("the video player stopped unexpectedly".to_string());
                }
                st.file_loaded = false;
                st.paused_for_cache = false;
            }
        }
    });
}

// ---------------------------------------------------------------------------
// layout + session
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default)]
pub struct Layout {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub visible: bool,
}

struct Session {
    writer: Arc<IpcWriter>,
    state: Arc<Mutex<MpvState>>,
    child: Child,
    host: isize,
    app: isize,
    stop: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct EmbeddedCell {
    /// Serializes open/close so overlapping requests cannot kill a newer player.
    ops: Mutex<()>,
    session: Mutex<Option<Session>>,
    layout: Arc<Mutex<Layout>>,
    app: Mutex<Option<tauri::AppHandle>>,
    /// Generation counter for subtitle requests: a request waiting for mpv to
    /// finish loading the file is abandoned if a newer subtitle choice (or a
    /// close) comes in before the file is ready.
    sub_epoch: AtomicU64,
}

/// Keeps the top-level video surface glued to the app window: follows moves,
/// resizes, minimize/restore and stays directly behind the app window in the
/// Z order so the transparent player shows it through.
#[cfg(windows)]
fn spawn_surface_sync(
    host: isize,
    app: isize,
    layout: Arc<Mutex<Layout>>,
    stop: Arc<AtomicBool>,
) {
    let _ = std::thread::Builder::new()
        .name("exco-mpv-surface".into())
        .spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                let l = layout.lock().map(|l| *l).unwrap_or_default();
                host::place(app, host, l.x, l.y, l.width, l.height, l.visible);
                std::thread::sleep(Duration::from_millis(70));
            }
        });
}

fn stop_child(child: &mut Child) {
    let deadline = Instant::now() + Duration::from_millis(500);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return,
            _ if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return;
            }
            _ => std::thread::sleep(Duration::from_millis(20)),
        }
    }
}

impl EmbeddedCell {
    pub fn new() -> Self {
        Self::default()
    }

    /// Remember the Tauri handle so native window work can be scheduled on the
    /// GUI thread (child windows must be created and destroyed there).
    pub fn attach(&self, app: tauri::AppHandle) {
        if let Ok(mut slot) = self.app.lock() {
            *slot = Some(app);
        }
    }

    fn app_handle(&self) -> Result<tauri::AppHandle, String> {
        self.app
            .lock()
            .ok()
            .and_then(|slot| slot.clone())
            .ok_or_else(|| "the app handle is not ready yet".to_string())
    }

    fn create_host(&self, parent: isize, layout: Layout) -> Result<isize, String> {
        let app = self.app_handle()?;
        let (tx, rx) = mpsc::channel::<isize>();
        app.run_on_main_thread(move || {
            #[cfg(windows)]
            let hwnd = {
                let hwnd = host::create(
                    layout.x,
                    layout.y,
                    layout.width,
                    layout.height,
                    layout.visible,
                );
                if hwnd != 0 {
                    host::place(
                        parent,
                        hwnd,
                        layout.x,
                        layout.y,
                        layout.width,
                        layout.height,
                        layout.visible,
                    );
                }
                hwnd
            };
            #[cfg(not(windows))]
            let hwnd = {
                let _ = (parent, layout);
                0isize
            };
            let _ = tx.send(hwnd);
        })
        .map_err(|e| format!("could not schedule the video surface: {e}"))?;
        let hwnd = rx
            .recv_timeout(Duration::from_secs(6))
            .map_err(|_| "the video surface was not created in time".to_string())?;
        if hwnd == 0 {
            return Err("could not create the video surface (CreateWindowExW failed)".into());
        }
        Ok(hwnd)
    }

    fn destroy_host(&self, hwnd: isize) {
        if hwnd == 0 {
            return;
        }
        if let Ok(app) = self.app_handle() {
            let _ = app.run_on_main_thread(move || {
                #[cfg(windows)]
                host::destroy(hwnd);
                #[cfg(not(windows))]
                let _ = hwnd;
            });
            return;
        }
        #[cfg(windows)]
        host::destroy(hwnd);
        #[cfg(not(windows))]
        let _ = hwnd;
    }

    fn surface(&self) -> Option<(isize, isize)> {
        self.session
            .lock()
            .ok()
            .and_then(|s| s.as_ref().map(|sess| (sess.app, sess.host)))
    }

    /// Position the native video surface under the WebView. Coordinates are
    /// physical pixels relative to the app window's client area.
    pub fn layout(&self, x: i32, y: i32, width: i32, height: i32, visible: bool) {
        if let Ok(mut layout) = self.layout.lock() {
            *layout = Layout {
                x,
                y,
                width,
                height,
                visible,
            };
        }
        if let Some((app, host)) = self.surface() {
            #[cfg(windows)]
            host::place(app, host, x, y, width, height, visible);
            #[cfg(not(windows))]
            let _ = (app, host, x, y, width, height, visible);
        }
    }

    pub fn state(&self) -> Option<MpvState> {
        let state = {
            let guard = self.session.lock().ok()?;
            guard.as_ref().map(|s| s.state.clone())?
        };
        state.lock().ok().map(|s| s.clone())
    }

    pub fn send(&self, command: Value) -> Result<(), String> {
        let writer = {
            let guard = self
                .session
                .lock()
                .map_err(|_| "the player lock is poisoned".to_string())?;
            guard
                .as_ref()
                .map(|s| s.writer.clone())
                .ok_or_else(|| "the player has not been started".to_string())?
        };
        writer.send(command)
    }

    /// Starts a new subtitle selection request and returns its generation.
    pub fn begin_subtitle_request(&self) -> u64 {
        self.sub_epoch.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// True while `epoch` is still the most recent subtitle request.
    pub fn is_current_subtitle_request(&self, epoch: u64) -> bool {
        self.sub_epoch.load(Ordering::Relaxed) == epoch
    }

    fn close_locked(&self) {
        // Invalidate any subtitle request still waiting for the old file.
        self.sub_epoch.fetch_add(1, Ordering::Relaxed);
        let session = self.session.lock().ok().and_then(|mut s| s.take());
        if let Some(mut sess) = session {
            sess.stop.store(true, Ordering::Relaxed);
            let _ = sess.writer.send(json!(["quit"]));
            stop_child(&mut sess.child);
            self.destroy_host(sess.host);
        }
    }

    pub fn close(&self) {
        let _guard = self.ops.lock();
        self.close_locked();
    }

    #[cfg(windows)]
    pub fn open(
        &self,
        parent: isize,
        mpv: &PathBuf,
        url: &str,
        start_time: f64,
        fallback_title: &str,
    ) -> Result<()> {
        let _guard = self.ops.lock();
        self.close_locked();
        let layout = self.layout.lock().map(|l| *l).unwrap_or_default();
        let host_hwnd = self
            .create_host(parent, layout)
            .map_err(|e| anyhow!(e))?;

        let pipe_name = format!(r"\\.\pipe\exco-mpv-{}", uuid::Uuid::new_v4().simple());
        let log_path = dirs::home_dir()
            .map(|h| h.join(".exco").join("mpv-embedded.log"))
            .unwrap_or_else(|| std::env::temp_dir().join("exco-mpv-embedded.log"));
        if let Some(dir) = log_path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }

        let mut cmd = Command::new(mpv);
        cmd.arg("--no-config")
            .arg("--msg-level=all=info")
            .arg("--idle=yes")
            .arg("--force-window=yes")
            .arg("--keep-open=yes")
            .arg("--pause=no")
            .arg("--osc=no")
            .arg("--osd-level=0")
            .arg("--osd-font-size=46")
            .arg("--osd-color=#FFFFFFFF")
            .arg("--osd-border-color=#FF000000")
            .arg("--osd-border-size=3")
            .arg("--osd-shadow-offset=2")
            .arg("--sub-ass=yes")
            .arg("--sub-font-size=48")
            .arg("--sub-border-size=2.5")
            .arg("--sub-shadow-offset=1")
            .arg("--sub-color=#FFFFFFFF")
            .arg("--sub-border-color=#FF000000")
            .arg("--sub-back-color=#99000000")
            .arg("--sub-auto=no")
            .arg("--sid=no")
            // Keep subtitles inside the picture (just above the control bar)
            // instead of in the bottom letterbox bar, where the player's own
            // seek bar and buttons would overlap them.
            .arg("--sub-use-margins=no")
            .arg("--hwdec=auto-safe")
            .arg("--cache=yes")
            .arg("--cache-secs=30")
            .arg("--cache-pause-wait=1.5")
            .arg("--demuxer-max-bytes=64MiB")
            .arg("--demuxer-max-back-bytes=16MiB")
            .arg("--demuxer-readahead-secs=20")
            .arg("--network-timeout=30")
            .arg("--user-agent=exco")
            .arg("--no-input-default-bindings")
            .arg("--input-vo-keyboard=no")
            .arg("--input-default-bindings=no")
            .arg(format!("--force-media-title={fallback_title}"))
            .arg(format!("--log-file={}", log_path.display()))
            .arg(format!("--input-ipc-server={pipe_name}"))
            .arg(format!("--wid={host_hwnd}"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .env_remove("HTTP_PROXY")
            .env_remove("HTTPS_PROXY")
            .env_remove("ALL_PROXY")
            .env("NO_PROXY", "127.0.0.1,localhost");
        // `start` is not a writable runtime property in mpv, so resuming at a
        // position has to be passed as a command-line option for this process.
        if start_time.is_finite() && start_time > 0.5 {
            cmd.arg(format!("--start={start_time:.3}"));
        }
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                self.destroy_host(host_hwnd);
                return Err(anyhow!("could not start mpv ({}): {err}", mpv.display()));
            }
        };

        // Connect to mpv's IPC pipe (mpv creates it right after startup). The
        // pipe is opened in overlapped mode so the reader and writer tasks
        // never block each other.
        let rt = tokio::runtime::Handle::try_current()
            .map_err(|e| anyhow!("no async runtime available for the mpv IPC pipe: {e}"))?;
        let deadline = Instant::now() + Duration::from_secs(10);
        let pipe = loop {
            match tokio::net::windows::named_pipe::ClientOptions::new().open(&pipe_name) {
                Ok(pipe) => break pipe,
                Err(err) => {
                    if let Ok(Some(_)) = child.try_wait() {
                        self.destroy_host(host_hwnd);
                        return Err(anyhow!(
                            "mpv exited before the player was ready – see {} ({err})",
                            log_path.display()
                        ));
                    }
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        self.destroy_host(host_hwnd);
                        return Err(anyhow!("the mpv IPC pipe never appeared: {err}"));
                    }
                    std::thread::sleep(Duration::from_millis(40));
                }
            }
        };
        let state = Arc::new(Mutex::new(MpvState::default()));
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let (writer, read_half) = IpcWriter::spawn(pipe, &rt, pending.clone());
        spawn_ipc_reader(read_half, state.clone(), pending, &rt, stop.clone());
        observe_properties(&writer);
        if let Err(err) = writer.send(json!(["loadfile", url, "replace"])) {
            let _ = writer.send(json!(["quit"]));
            stop_child(&mut child);
            self.destroy_host(host_hwnd);
            return Err(anyhow!("could not load the video in mpv: {err}"));
        }

        let sess = Session {
            writer: Arc::new(writer),
            state,
            child,
            host: host_hwnd,
            app: parent,
            stop: stop.clone(),
        };
        if let Ok(mut slot) = self.session.lock() {
            *slot = Some(sess);
        }
        #[cfg(windows)]
        spawn_surface_sync(host_hwnd, parent, self.layout.clone(), stop);
        // The surface was created with the latest known layout; place it again
        // in case the layout changed while mpv was starting.
        let latest = self.layout.lock().map(|l| *l).unwrap_or(layout);
        if latest.x != layout.x
            || latest.y != layout.y
            || latest.width != layout.width
            || latest.height != layout.height
            || latest.visible != layout.visible
        {
            #[cfg(windows)]
            host::place(
                parent,
                host_hwnd,
                latest.x,
                latest.y,
                latest.width,
                latest.height,
                latest.visible,
            );
        }
        Ok(())
    }

    /// Launch mpv in its own normal window (not embedded in the app surface)
    /// while keeping the IPC pipe attached. Playback state and transport
    /// commands (pause, seek, volume, tracks, subtitles) keep working exactly
    /// like in the embedded player.
    #[cfg(windows)]
    #[allow(clippy::too_many_arguments)]
    pub fn open_external(
        &self,
        mpv: &PathBuf,
        url: &str,
        title: &str,
        sub_file: Option<&std::path::Path>,
        start_time: f64,
    ) -> Result<()> {
        let _guard = self.ops.lock();
        self.close_locked();

        let pipe_name = format!(r"\\.\pipe\exco-mpv-{}", uuid::Uuid::new_v4().simple());
        let log_dir = std::env::var("EXCO_HOME")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(std::path::PathBuf::from)
            .or_else(|| dirs::home_dir().map(|h| h.join(".exco")))
            .unwrap_or_else(std::env::temp_dir);
        let log_path = log_dir.join("mpv-external.log");
        if let Some(dir) = log_path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }

        let mut cmd = Command::new(mpv);
        cmd.arg("--no-config")
            .arg("--msg-level=all=info")
            .arg("--idle=yes")
            .arg("--force-window=yes")
            .arg("--keep-open=no")
            .arg("--pause=no")
            .arg("--osc=yes")
            .arg("--sub-auto=no")
            .arg("--hwdec=auto-safe")
            .arg("--cache=yes")
            .arg("--cache-secs=30")
            .arg("--cache-pause-wait=1.5")
            .arg("--demuxer-max-bytes=64MiB")
            .arg("--demuxer-max-back-bytes=16MiB")
            .arg("--demuxer-readahead-secs=20")
            .arg("--network-timeout=30")
            .arg("--user-agent=exco")
            .arg(format!("--title=exco – {title}"))
            .arg(format!("--force-media-title={title}"))
            .arg(format!("--log-file={}", log_path.display()))
            .arg(format!("--input-ipc-server={pipe_name}"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .env_remove("HTTP_PROXY")
            .env_remove("HTTPS_PROXY")
            .env_remove("ALL_PROXY")
            .env("NO_PROXY", "127.0.0.1,localhost");
        // `start` is not a writable runtime property in mpv, so resuming at a
        // position has to be passed as a command-line option for this process.
        if start_time.is_finite() && start_time > 0.5 {
            cmd.arg(format!("--start={start_time:.3}"));
        }
        if let Some(sub) = sub_file {
            cmd.arg(format!("--sub-file={}", sub.display()));
        }
        cmd.creation_flags(CREATE_NO_WINDOW);
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                return Err(anyhow!("could not start mpv ({}): {err}", mpv.display()));
            }
        };

        let rt = tokio::runtime::Handle::try_current()
            .map_err(|e| anyhow!("no async runtime available for the mpv IPC pipe: {e}"))?;
        let deadline = Instant::now() + Duration::from_secs(10);
        let pipe = loop {
            match tokio::net::windows::named_pipe::ClientOptions::new().open(&pipe_name) {
                Ok(pipe) => break pipe,
                Err(err) => {
                    if let Ok(Some(_)) = child.try_wait() {
                        return Err(anyhow!(
                            "mpv exited before the player was ready – see {} ({err})",
                            log_path.display()
                        ));
                    }
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err(anyhow!("the mpv IPC pipe never appeared: {err}"));
                    }
                    std::thread::sleep(Duration::from_millis(40));
                }
            }
        };
        let state = Arc::new(Mutex::new(MpvState::default()));
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let (writer, read_half) = IpcWriter::spawn(pipe, &rt, pending.clone());
        spawn_ipc_reader(read_half, state.clone(), pending, &rt, stop.clone());
        observe_properties(&writer);
        if let Err(err) = writer.send(json!(["loadfile", url, "replace"])) {
            let _ = writer.send(json!(["quit"]));
            stop_child(&mut child);
            return Err(anyhow!("could not load the video in mpv: {err}"));
        }

        let sess = Session {
            writer: Arc::new(writer),
            state,
            child,
            host: 0,
            app: 0,
            stop,
        };
        if let Ok(mut slot) = self.session.lock() {
            *slot = Some(sess);
        }
        Ok(())
    }

    #[cfg(not(windows))]
    pub fn open_external(
        &self,
        _mpv: &PathBuf,
        _url: &str,
        _title: &str,
        _sub_file: Option<&std::path::Path>,
        _start_time: f64,
    ) -> Result<()> {
        Err(anyhow!("the external player is only supported on Windows"))
    }

    #[cfg(not(windows))]
    pub fn open(
        &self,
        _parent: isize,
        _mpv: &PathBuf,
        _url: &str,
        _start_time: f64,
        _fallback_title: &str,
    ) -> Result<()> {
        Err(anyhow!("the embedded player is only supported on Windows"))
    }
}
