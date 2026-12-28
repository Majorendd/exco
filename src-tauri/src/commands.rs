use crate::catalog::{Catalog, CatalogMeta, CatalogPage};
use crate::config::{ExcoConfig, HistoryItem};
use crate::embedded::{EmbeddedCell, MpvState};
use crate::sidecar::Sidecar;
use crate::stream::{ResolvedTorrent, StreamInfo, StreamManager, StreamStats};
use crate::subs::{self, SubtitleResult};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Manager, State};

pub struct AppState {
    pub paths: crate::config::ExcoPaths,
    pub config: Arc<crate::config::ConfigStore>,
    pub history: Arc<crate::config::HistoryStore>,
    pub sidecar: Arc<Sidecar>,
    pub catalog: Arc<Catalog>,
    pub streams_cell: tokio::sync::OnceCell<Arc<StreamManager>>,
    pub embedded: Arc<EmbeddedCell>,
    /// Serializes embedded-player open/close requests in arrival order.
    pub player_gate: tokio::sync::Mutex<()>,
}

impl AppState {
    pub fn new() -> Self {
        let paths = crate::config::ExcoPaths::detect();
        let config = Arc::new(crate::config::ConfigStore::load(paths.config_file()));
        let history = Arc::new(crate::config::HistoryStore::load(paths.history_file()));
        let sidecar = Sidecar::new();
        let catalog = Arc::new(Catalog::new(&paths.home));
        Self {
            paths,
            config,
            history,
            sidecar,
            catalog,
            streams_cell: tokio::sync::OnceCell::new(),
            embedded: Arc::new(EmbeddedCell::new()),
            player_gate: tokio::sync::Mutex::new(()),
        }
    }

    pub async fn streams(&self) -> Result<Arc<StreamManager>, String> {
        self.streams_cell
            .get_or_try_init(|| async {
                StreamManager::new(self.paths.clone(), self.history.clone(), self.config.clone())
                    .await
                    .map_err(fmt_err)
            })
            .await
            .cloned()
    }
}

fn fmt_err(err: anyhow::Error) -> String {
    format!("{err:#}")
}

fn sidecar_err(err: anyhow::Error) -> String {
    format!("{err:#}")
}

#[tauri::command]
pub async fn search(
    state: State<'_, AppState>,
    query: String,
    cat: Option<String>,
    page: Option<u32>,
) -> Result<Value, String> {
    let args = json!({
        "query": query,
        "cat": cat,
        "page": page.unwrap_or(1),
    });
    state
        .sidecar
        .request("search", args, Duration::from_secs(300))
        .await
        .map_err(sidecar_err)
}

#[tauri::command]
pub async fn resolve_magnets(state: State<'_, AppState>, items: Vec<Value>) -> Result<Value, String> {
    state
        .sidecar
        .request("magnets", json!({ "items": items }), Duration::from_secs(300))
        .await
        .map_err(sidecar_err)
}

#[tauri::command]
pub async fn discover_season(
    state: State<'_, AppState>,
    query: String,
    season: Option<u32>,
    refresh: Option<bool>,
) -> Result<Value, String> {
    let args = json!({
        "query": query,
        "season": season,
        "refresh": refresh.unwrap_or(false),
    });
    state
        .sidecar
        .request("discover_season", args, Duration::from_secs(420))
        .await
        .map_err(sidecar_err)
}

#[tauri::command]
pub async fn resolve_torrent(
    state: State<'_, AppState>,
    magnet: String,
    timeout_secs: Option<u64>,
) -> Result<ResolvedTorrent, String> {
    let secs = timeout_secs.unwrap_or(180).clamp(5, 600);
    let streams = state.streams().await?;
    match tokio::time::timeout(Duration::from_secs(secs), streams.resolve_torrent(&magnet)).await {
        Ok(Ok(info)) => Ok(info),
        Ok(Err(err)) => Err(sidecar_err(err)),
        Err(_) => Err(format!(
            "timeout: torrent metadata could not be fetched within {} seconds (no peers answered)",
            secs
        )),
    }
}

#[tauri::command]
pub async fn start_stream(
    state: State<'_, AppState>,
    key: String,
    file_index: usize,
    magnet: String,
    release_title: Option<String>,
) -> Result<StreamInfo, String> {
    let streams = state.streams().await?;
    let title = release_title.unwrap_or_default();
    match tokio::time::timeout(
        Duration::from_secs(180),
        streams.start_stream(&key, file_index, &magnet, &title),
    )
    .await
    {
        Ok(Ok(info)) => Ok(info),
        Ok(Err(err)) => Err(sidecar_err(err)),
        Err(_) => Err("timeout: the stream could not be started within 3 minutes".into()),
    }
}

#[tauri::command]
pub async fn stream_stats(state: State<'_, AppState>, stream_id: usize) -> Result<StreamStats, String> {
    let streams = state.streams().await?;
    streams.stream_stats(stream_id).await.map_err(fmt_err)
}

#[tauri::command]
pub async fn report_playback(
    state: State<'_, AppState>,
    stream_id: usize,
    current_time: f64,
    buffered_ahead: f64,
    waiting: bool,
    duration: f64,
) -> Result<StreamStats, String> {
    let streams = state.streams().await?;
    streams
        .report_playback(stream_id, current_time, buffered_ahead, waiting, duration)
        .await
        .map_err(fmt_err)
}

#[tauri::command]
pub async fn stop_stream(state: State<'_, AppState>, stream_id: usize) -> Result<(), String> {
    let streams = state.streams().await?;
    streams.stop_stream(stream_id).await.map_err(fmt_err)
}

#[tauri::command]
pub async fn find_subtitles(
    state: State<'_, AppState>,
    stream_id: usize,
    refresh: Option<bool>,
) -> Result<SubtitleResult, String> {
    let cfg = state.config.get();
    let streams = state.streams().await?;
    subs::find_subtitles(
        &streams,
        &state.sidecar,
        stream_id,
        refresh.unwrap_or(false),
        &cfg,
    )
    .await
    .map_err(sidecar_err)
}

/// Start mpv in its own window but under the same IPC control as the embedded
/// player, so pause/seek/volume/track commands and state polling keep working.
#[tauri::command]
pub async fn open_in_mpv(
    state: State<'_, AppState>,
    stream_id: usize,
    subtitle_lang: Option<String>,
    start_time: Option<f64>,
) -> Result<Value, String> {
    let _gate = state.player_gate.lock().await;
    let streams = state.streams().await?;
    let info = streams
        .active_stream(stream_id)
        .await
        .ok_or_else(|| "there is no active stream".to_string())?;
    let sub_path = match subtitle_lang.as_deref() {
        Some(lang) if !lang.trim().is_empty() => streams.active_subtitle_path(stream_id, lang).await,
        _ => None,
    };
    let cfg = state.config.get();
    let mpv = crate::player::find_mpv(&cfg).ok_or_else(|| {
        "mpv was not found – place mpv.exe in exco\\bin or set its path in Settings".to_string()
    })?;
    let title = if info.torrent_name.trim().is_empty() {
        info.file_name.clone()
    } else {
        info.torrent_name.clone()
    };
    let mpv_display = mpv.to_string_lossy().to_string();
    let sub_display = sub_path.as_ref().map(|p| p.to_string_lossy().to_string());
    let cell = state.embedded.clone();
    let url = info.url.clone();
    tauri::async_runtime::spawn_blocking(move || {
        cell.open_external(&mpv, &url, &title, sub_path.as_deref(), start_time.unwrap_or(0.0))
            .map_err(fmt_err)
    })
    .await
    .map_err(|e| format!("could not start the player: {e}"))??;
    Ok(json!({
        "mpv": mpv_display,
        "subtitle": sub_display,
    }))
}

fn main_window_hwnd(window: &tauri::WebviewWindow) -> Result<isize, String> {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    let handle = window
        .window_handle()
        .map_err(|e| format!("could not read the window handle: {e}"))?;
    match handle.as_raw() {
        RawWindowHandle::Win32(h) => Ok(h.hwnd.get() as isize),
        _ => Err("embedded video is only supported on Windows".into()),
    }
}

#[tauri::command]
pub async fn mpv_open(
    app: AppHandle,
    state: State<'_, AppState>,
    stream_id: usize,
    start_time: Option<f64>,
) -> Result<(), String> {
    let _gate = state.player_gate.lock().await;
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "the main window was not found".to_string())?;
    let parent = main_window_hwnd(&window)?;
    let streams = state.streams().await?;
    let info = streams
        .active_stream(stream_id)
        .await
        .ok_or_else(|| "there is no active stream".to_string())?;
    let cfg = state.config.get();
    let mpv = crate::player::find_mpv(&cfg).ok_or_else(|| {
        "mpv was not found – place mpv.exe in exco\\bin or set its path in Settings".to_string()
    })?;
    let title = if info.torrent_name.trim().is_empty() {
        info.file_name.clone()
    } else {
        info.torrent_name.clone()
    };
    let cell = state.embedded.clone();
    tauri::async_runtime::spawn_blocking(move || {
        cell.open(parent, &mpv, &info.url, start_time.unwrap_or(0.0), &title)
            .map_err(fmt_err)
    })
    .await
    .map_err(|e| format!("could not start the player: {e}"))?
}

#[tauri::command]
pub fn mpv_layout(
    state: State<'_, AppState>,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    visible: bool,
) {
    state.embedded.layout(x, y, width, height, visible);
}

#[tauri::command]
pub fn mpv_state(state: State<'_, AppState>) -> Option<MpvState> {
    state.embedded.state()
}

#[tauri::command]
pub async fn mpv_close(state: State<'_, AppState>) -> Result<(), String> {
    let _gate = state.player_gate.lock().await;
    let cell = state.embedded.clone();
    tauri::async_runtime::spawn_blocking(move || cell.close())
        .await
        .map_err(|e| format!("could not stop the player: {e}"))
}

#[tauri::command]
pub fn mpv_set_pause(state: State<'_, AppState>, paused: bool) -> Result<(), String> {
    state
        .embedded
        .send(json!(["set_property", "pause", paused]))
}

#[tauri::command]
pub fn mpv_seek(state: State<'_, AppState>, seconds: f64) -> Result<(), String> {
    let seconds = if seconds.is_finite() { seconds.max(0.0) } else { 0.0 };
    state
        .embedded
        .send(json!(["seek", seconds, "absolute"]))
}

#[tauri::command]
pub fn mpv_set_volume(state: State<'_, AppState>, volume: f64) -> Result<(), String> {
    let volume = if volume.is_finite() { volume.clamp(0.0, 130.0) } else { 100.0 };
    state
        .embedded
        .send(json!(["set_property", "volume", volume]))
}

#[tauri::command]
pub fn mpv_set_mute(state: State<'_, AppState>, muted: bool) -> Result<(), String> {
    state.embedded.send(json!(["set_property", "mute", muted]))
}

#[tauri::command]
pub fn mpv_set_audio(state: State<'_, AppState>, track_id: Option<i64>) -> Result<(), String> {
    let value = match track_id {
        Some(id) => json!(id),
        None => json!("no"),
    };
    state.embedded.send(json!(["set_property", "aid", value]))
}

#[tauri::command]
pub async fn mpv_set_subtitle(
    state: State<'_, AppState>,
    stream_id: usize,
    lang: Option<String>,
) -> Result<(), String> {
    let lang = lang.unwrap_or_default().trim().to_string();
    let epoch = state.embedded.begin_subtitle_request();
    if lang.is_empty() {
        let _ = state.embedded.send(json!(["sub-remove"]));
        return state.embedded.send(json!(["set_property", "sid", "no"]));
    }
    // `sub-add` fails while mpv is still opening the stream (the load command
    // is asynchronous), so wait until the file has produced a duration or
    // actually started playing before attaching the subtitle. A newer subtitle
    // choice or closing the player bumps the epoch and cancels this wait.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let Some(st) = state.embedded.state() else {
            return Ok(());
        };
        // A duration, a running clock or mpv's own file-loaded flag all mean
        // the file is open and external subtitles can be attached.
        if st.file_loaded || st.duration > 0.0 || st.time_pos > 0.05 {
            break;
        }
        if st.error.is_some() || tokio::time::Instant::now() >= deadline {
            break;
        }
        if !state.embedded.is_current_subtitle_request(epoch) {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
    if !state.embedded.is_current_subtitle_request(epoch) {
        return Ok(());
    }
    let streams = state.streams().await?;
    let path = streams
        .active_subtitle_path(stream_id, &lang)
        .await
        .ok_or_else(|| format!("the {lang} subtitle file was not found"))?;
    if !state.embedded.is_current_subtitle_request(epoch) {
        return Ok(());
    }
    let label = crate::subs::lang_label(&lang);
    // Drop previously attached external subtitle tracks so switching language
    // (or turning subtitles off) never piles up stale tracks in mpv.
    let _ = state.embedded.send(json!(["sub-remove"]));
    state.embedded.send(json!([
        "sub-add",
        path.to_string_lossy(),
        "select",
        label,
        lang
    ]))
}

#[tauri::command]
pub fn get_config(state: State<'_, AppState>) -> ExcoConfig {
    state.config.get()
}

#[tauri::command]
pub async fn set_config(state: State<'_, AppState>, patch: Value) -> Result<ExcoConfig, String> {
    let cfg = state.config.patch(&patch)?;
    // A lowered cache limit takes effect immediately instead of waiting for
    // the next stream to stop.
    if let Some(streams) = state.streams_cell.get() {
        streams.cleanup_cache_if_needed().await;
    }
    Ok(cfg)
}

#[tauri::command]
pub fn get_history(state: State<'_, AppState>) -> Vec<HistoryItem> {
    state.history.list()
}

#[tauri::command]
pub fn remove_history(state: State<'_, AppState>, id: String) {
    state.history.remove(&id);
}

#[tauri::command]
pub fn clear_history(state: State<'_, AppState>) {
    state.history.clear();
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn get_catalog(
    state: State<'_, AppState>,
    kind: String,
    list: Option<String>,
    genre: Option<String>,
    year: Option<String>,
    search: Option<String>,
    skip: Option<u32>,
    refresh: Option<bool>,
) -> Result<CatalogPage, String> {
    state
        .catalog
        .catalog(
            &kind,
            list.as_deref().unwrap_or("top"),
            genre.as_deref().unwrap_or(""),
            year.as_deref().unwrap_or(""),
            search.as_deref().unwrap_or(""),
            skip.unwrap_or(0),
            refresh.unwrap_or(false),
        )
        .await
        .map_err(fmt_err)
}

#[tauri::command]
pub async fn get_catalog_meta(
    state: State<'_, AppState>,
    kind: String,
    id: String,
    refresh: Option<bool>,
) -> Result<CatalogMeta, String> {
    state
        .catalog
        .meta(&kind, &id, refresh.unwrap_or(false))
        .await
        .map_err(fmt_err)
}

#[tauri::command]
pub fn app_info(state: State<'_, AppState>) -> Value {
    let cfg = state.config.get();
    let sidecar = state.sidecar.info();
    let mpv = crate::player::find_mpv(&cfg);
    let ffprobe = subs::find_ffprobe();
    let cache_bytes = dir_size_best_effort(&state.paths.cache);
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "home": state.paths.home.to_string_lossy(),
        "cache_dir": state.paths.cache.to_string_lossy(),
        "subs_dir": state.paths.subs.to_string_lossy(),
        "cache_bytes": cache_bytes,
        "python": sidecar.python,
        "sidecar_script": sidecar.script.to_string_lossy(),
        "sidecar_script_exists": sidecar.script_exists,
        "extgrab_dir": sidecar.extgrab_dir.map(|p| p.to_string_lossy().to_string()),
        "mpv_found": mpv.is_some(),
        "mpv": mpv.map(|p| p.to_string_lossy().to_string()),
        "ffprobe_found": ffprobe.is_some(),
        "ffprobe": ffprobe.map(|p| p.to_string_lossy().to_string()),
        "opensubtitles_configured": opensubtitles_configured(&cfg),
    })
}

/// True when all three OpenSubtitles values are available, either from exco's
/// own settings or from extgrab's config file / EXTGRAB_OPENSUBTITLES_* env.
fn opensubtitles_configured(cfg: &ExcoConfig) -> bool {
    let has = |v: &str| !v.trim().is_empty();
    if has(&cfg.os_api_key) && has(&cfg.os_user) && has(&cfg.os_password) {
        return true;
    }
    let env_has = |name: &str| {
        std::env::var(name)
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false)
    };
    if env_has("EXTGRAB_OPENSUBTITLES_API_KEY")
        && env_has("EXTGRAB_OPENSUBTITLES_USER")
        && env_has("EXTGRAB_OPENSUBTITLES_PASSWORD")
    {
        return true;
    }
    let dir = std::env::var("EXTGRAB_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| dirs::home_dir().map(|h| h.join(".extgrab")));
    let Some(file) = dir.map(|d| d.join("config.json")) else {
        return false;
    };
    let Ok(text) = std::fs::read_to_string(file) else {
        return false;
    };
    let Ok(value) = serde_json::from_str::<Value>(&text) else {
        return false;
    };
    let field = |k: &str| value.get(k).and_then(Value::as_str).map(has).unwrap_or(false);
    field("os_api_key") && field("os_user") && field("os_password")
}

// ---------------------------------------------------------------------------
// cache management
// ---------------------------------------------------------------------------

async fn active_cache_names(state: &AppState) -> std::collections::HashSet<String> {
    match state.streams_cell.get() {
        Some(streams) => streams.active_cache_names().await,
        None => Default::default(),
    }
}

/// Recursively sum (bytes, files) under `path`.
fn dir_stats(path: &std::path::Path) -> (u64, u64) {
    let mut bytes = 0u64;
    let mut files = 0u64;
    let Ok(entries) = std::fs::read_dir(path) else {
        return (0, 0);
    };
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            let (b, f) = dir_stats(&entry.path());
            bytes = bytes.saturating_add(b);
            files = files.saturating_add(f);
        } else if meta.is_file() {
            bytes = bytes.saturating_add(meta.len());
            files = files.saturating_add(1);
        }
    }
    (bytes, files)
}

fn modified_unix(meta: &std::fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn cache_snapshot(
    cache: &std::path::Path,
    subs: &std::path::Path,
    active: &std::collections::HashSet<String>,
) -> Value {
    let mut entries: Vec<Value> = Vec::new();
    let mut total = 0u64;
    if let Ok(rd) = std::fs::read_dir(cache) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let path = entry.path();
            let Ok(meta) = entry.metadata() else { continue };
            let (size, files) = if meta.is_dir() {
                dir_stats(&path)
            } else if meta.is_file() {
                (meta.len(), 1)
            } else {
                continue;
            };
            total = total.saturating_add(size);
            entries.push(json!({
                "name": name,
                "size_bytes": size,
                "files": files,
                "modified": modified_unix(&meta),
                "is_dir": meta.is_dir(),
                "active": active.contains(&name),
            }));
        }
    }
    entries.sort_by(|a, b| {
        let am = a["modified"].as_u64().unwrap_or(0);
        let bm = b["modified"].as_u64().unwrap_or(0);
        bm.cmp(&am).then_with(|| {
            a["name"]
                .as_str()
                .unwrap_or("")
                .to_lowercase()
                .cmp(&b["name"].as_str().unwrap_or("").to_lowercase())
        })
    });
    let (subs_bytes, subs_files) = dir_stats(subs);
    let subs_entries = std::fs::read_dir(subs).map(|rd| rd.count()).unwrap_or(0);
    json!({
        "cache_dir": cache.to_string_lossy(),
        "total_bytes": total,
        "entries": entries,
        "subs_bytes": subs_bytes,
        "subs_files": subs_files,
        "subs_entries": subs_entries,
    })
}

#[tauri::command]
pub async fn cache_info(state: State<'_, AppState>) -> Result<Value, String> {
    let cache = state.paths.cache.clone();
    let subs = state.paths.subs.clone();
    let active = active_cache_names(&state).await;
    tauri::async_runtime::spawn_blocking(move || cache_snapshot(&cache, &subs, &active))
        .await
        .map_err(|e| format!("could not read the cache: {e}"))
}

/// Remove cached files. `scope`: "video" (default, never touches active
/// streams), "subs", or "all".
#[tauri::command]
pub async fn clear_cache(
    state: State<'_, AppState>,
    scope: Option<String>,
) -> Result<Value, String> {
    let cache = state.paths.cache.clone();
    let subs = state.paths.subs.clone();
    let active = active_cache_names(&state).await;
    let scope = scope.unwrap_or_else(|| "video".to_string());
    tauri::async_runtime::spawn_blocking(move || {
        let mut removed_bytes = 0u64;
        let mut removed_entries = 0usize;
        let mut kept_active = 0usize;
        let mut failed = 0usize;
        let remove_entry = |path: &std::path::Path, meta: &std::fs::Metadata| -> (bool, u64) {
            let size = if meta.is_dir() {
                dir_stats(path).0
            } else {
                meta.len()
            };
            let ok = if meta.is_dir() {
                std::fs::remove_dir_all(path).is_ok()
            } else {
                std::fs::remove_file(path).is_ok()
            };
            if ok {
                tracing::info!("cache: removed {}", path.display());
            }
            (ok, size)
        };
        if scope == "video" || scope == "all" {
            if let Ok(rd) = std::fs::read_dir(&cache) {
                for entry in rd.flatten() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    if active.contains(&name) {
                        kept_active += 1;
                        continue;
                    }
                    let path = entry.path();
                    let Ok(meta) = entry.metadata() else { continue };
                    let (ok, size) = remove_entry(&path, &meta);
                    if ok {
                        removed_entries += 1;
                        removed_bytes = removed_bytes.saturating_add(size);
                    } else {
                        failed += 1;
                    }
                }
            }
        }
        if scope == "subs" || scope == "all" {
            if let Ok(rd) = std::fs::read_dir(&subs) {
                for entry in rd.flatten() {
                    let path = entry.path();
                    let Ok(meta) = entry.metadata() else { continue };
                    let (ok, size) = remove_entry(&path, &meta);
                    if ok {
                        removed_entries += 1;
                        removed_bytes = removed_bytes.saturating_add(size);
                    } else {
                        failed += 1;
                    }
                }
            }
        }
        json!({
            "removed_bytes": removed_bytes,
            "removed_entries": removed_entries,
            "kept_active": kept_active,
            "failed": failed,
        })
    })
    .await
    .map_err(|e| format!("could not clear the cache: {e}"))
}

#[tauri::command]
pub async fn remove_cache_entry(
    state: State<'_, AppState>,
    name: String,
) -> Result<Value, String> {
    let name = name.trim().to_string();
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains(':')
    {
        return Err("invalid cache entry name".into());
    }
    let active = active_cache_names(&state).await;
    if active.contains(&name) {
        return Err("This item is being streamed right now and cannot be removed.".into());
    }
    let cache = state.paths.cache.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let path = cache.join(&name);
        if path.parent() != Some(cache.as_path()) {
            return Err("invalid cache entry path".into());
        }
        let meta = std::fs::symlink_metadata(&path)
            .map_err(|_| "The cache item no longer exists.".to_string())?;
        let size = if meta.is_dir() {
            dir_stats(&path).0
        } else {
            meta.len()
        };
        let result = if meta.is_dir() {
            std::fs::remove_dir_all(&path)
        } else {
            std::fs::remove_file(&path)
        };
        result.map_err(|e| format!("could not remove {}: {e}", path.display()))?;
        tracing::info!("cache: removed {}", path.display());
        Ok(json!({ "name": name, "removed_bytes": size }))
    })
    .await
    .map_err(|e| format!("could not remove the cache item: {e}"))?
}

fn dir_size_best_effort(path: &std::path::Path) -> u64 {
    fn walk(path: &std::path::Path) -> u64 {
        let mut total = 0u64;
        let Ok(entries) = std::fs::read_dir(path) else {
            return 0;
        };
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                total = total.saturating_add(walk(&entry.path()));
            } else if meta.is_file() {
                total = total.saturating_add(meta.len());
            }
        }
        total
    }
    walk(path)
}
