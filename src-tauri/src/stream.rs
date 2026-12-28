use crate::config::{ConfigStore, ExcoPaths, HistoryItem, HistoryStore};
use anyhow::{anyhow, bail, Context, Result};
use axum::{
    body::Body,
    extract::{Path as AxumPath, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use bytes::Bytes;
use librqbit::api::TorrentIdOrHash;
use librqbit::{AddTorrent, AddTorrentOptions, AddTorrentResponse, Session};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::net::TcpListener;
use tokio::sync::{Mutex, RwLock};
use tokio_util::io::ReaderStream;
use uuid::Uuid;

const VIDEO_EXTS: &[&str] = &[
    "mkv", "mp4", "m4v", "mov", "avi", "ts", "webm", "wmv", "flv", "mpg", "mpeg", "m2ts",
];
const WEBVIEW_EXTS: &[&str] = &["mp4", "m4v", "webm", "mov"];

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FileEntry {
    pub index: usize,
    pub name: String,
    pub path: String,
    pub len: u64,
    pub ext: String,
    pub is_video: bool,
    pub playable_in_webview: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ResolvedTorrent {
    pub key: String,
    pub name: String,
    pub info_hash: String,
    pub files: Vec<FileEntry>,
}

struct ResolvedInner {
    info: ResolvedTorrent,
    torrent_bytes: Bytes,
}

#[derive(Clone, Debug, Serialize)]
pub struct StreamInfo {
    pub stream_id: usize,
    pub url: String,
    pub name: String,
    pub file_name: String,
    pub file_index: usize,
    pub file_len: u64,
    pub key: String,
    pub infohash: String,
    pub torrent_name: String,
    pub ext: String,
    pub playable_in_webview: bool,
}

#[derive(Clone, Debug, Serialize, Default)]
pub struct StreamStats {
    pub stream_id: usize,
    pub state: String,
    /// Sant när buffertkontrollen själv har pausat torrenten.
    pub paused: bool,
    pub finished: bool,
    pub file_progress: u64,
    pub file_len: u64,
    pub torrent_progress: u64,
    pub torrent_total: u64,
    pub download_bps: u64,
    pub upload_bps: u64,
    pub error: Option<String>,
}

#[derive(Clone)]
struct ActiveStream {
    info: StreamInfo,
    history_id: String,
    buffer_seconds: f64,
}

#[derive(Default)]
struct PlaybackCtl {
    auto_paused: bool,
    last_history_save: Option<Instant>,
}

pub struct StreamManager {
    session: Arc<Session>,
    token: String,
    base_url: String,
    resolved: RwLock<HashMap<String, ResolvedInner>>,
    streams: RwLock<HashMap<usize, ActiveStream>>,
    control: Mutex<HashMap<usize, PlaybackCtl>>,
    paths: ExcoPaths,
    history: Arc<HistoryStore>,
    config: Arc<ConfigStore>,
    http: reqwest::Client,
}

struct HttpCtx {
    token: String,
    session: Arc<Session>,
}

impl StreamManager {
    pub async fn new(
        paths: ExcoPaths,
        history: Arc<HistoryStore>,
        config: Arc<ConfigStore>,
    ) -> Result<Arc<Self>> {
        let session = Session::new(paths.cache.clone())
            .await
            .context("could not start the librqbit session")?;
        let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());

        let ctx = Arc::new(HttpCtx {
            token: token.clone(),
            session: session.clone(),
        });
        let app = Router::new()
            .route("/s/{token}/{id}/{file_id}", get(h_stream))
            .with_state(ctx);
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .context("could not bind the local streaming server")?;
        let addr = listener.local_addr()?;
        tokio::spawn(async move {
            if let Err(err) = axum::serve(listener, app).await {
                tracing::error!("the streaming server stopped: {err:#}");
            }
        });
        let base_url = format!("http://127.0.0.1:{}", addr.port());

        let http = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(120))
            .build()
            .context("could not create the HTTP client")?;

        Ok(Arc::new(Self {
            session,
            token,
            base_url,
            resolved: RwLock::new(HashMap::new()),
            streams: RwLock::new(HashMap::new()),
            control: Mutex::new(HashMap::new()),
            paths,
            history,
            config,
            http,
        }))
    }

    pub fn paths(&self) -> &ExcoPaths {
        &self.paths
    }

    pub fn http_client(&self) -> &reqwest::Client {
        &self.http
    }

    pub async fn active_stream(&self, stream_id: usize) -> Option<StreamInfo> {
        self.streams
            .read()
            .await
            .get(&stream_id)
            .map(|a| a.info.clone())
    }

    /// Top-level cache entry names that belong to streams currently playing.
    /// Both the torrent folder name and the file name are included so active
    /// downloads are never deleted by cache cleanup (single- and multi-file
    /// torrents store their payload differently).
    pub async fn active_cache_names(&self) -> HashSet<String> {
        let mut names = HashSet::new();
        for active in self.streams.read().await.values() {
            if !active.info.torrent_name.is_empty() {
                names.insert(active.info.torrent_name.clone());
            }
            if !active.info.file_name.is_empty() {
                names.insert(active.info.file_name.clone());
            }
        }
        names
    }

    pub async fn active_subtitle_path(&self, stream_id: usize, lang: &str) -> Option<PathBuf> {
        let info = self.active_stream(stream_id).await?;
        let path = self
            .paths
            .subs
            .join(&info.infohash)
            .join(format!("{lang}.srt"));
        if path.exists() {
            Some(path)
        } else {
            None
        }
    }

    /// Resolve a magnet's metadata without downloading anything.
    pub async fn resolve_torrent(&self, magnet: &str) -> Result<ResolvedTorrent> {
        let magnet = magnet.trim();
        if magnet.is_empty() {
            bail!("empty magnet link");
        }
        let resp = self
            .session
            .add_torrent(
                AddTorrent::from_url(magnet),
                Some(AddTorrentOptions {
                    list_only: true,
                    ..Default::default()
                }),
            )
            .await
            .context("could not fetch the torrent metadata (no peers answered?)")?;

        let list = match resp {
            AddTorrentResponse::ListOnly(list) => list,
            _ => bail!("unexpected response while listing the torrent"),
        };

        let name = list
            .info
            .name()
            .map(|n| n.to_string())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| "torrent".to_string());
        let key = list.info_hash.as_string();

        let mut files = Vec::new();
        for (index, fd) in list.info.iter_file_details().enumerate() {
            let pathbuf = fd.filename.to_pathbuf();
            let path = pathbuf.to_string_lossy().replace('\\', "/");
            let file_name = pathbuf
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| path.clone());
            let ext = extension_lower(&file_name);
            let is_video = VIDEO_EXTS.contains(&ext.as_str());
            files.push(FileEntry {
                index,
                name: file_name,
                path,
                len: fd.len,
                playable_in_webview: is_video && WEBVIEW_EXTS.contains(&ext.as_str()),
                is_video,
                ext,
            });
        }
        if files.is_empty() {
            bail!("the torrent contains no files");
        }

        let info = ResolvedTorrent {
            key: key.clone(),
            name: name.clone(),
            info_hash: key.clone(),
            files,
        };
        self.resolved.write().await.insert(
            key,
            ResolvedInner {
                info: info.clone(),
                torrent_bytes: list.torrent_bytes,
            },
        );
        Ok(info)
    }

    /// Add the torrent (restricted to one file) and start a local stream URL for it.
    pub async fn start_stream(
        &self,
        key: &str,
        file_index: usize,
        magnet: &str,
        release_title: &str,
    ) -> Result<StreamInfo> {
        let (torrent_bytes, torrent_name, file) = {
            let map = self.resolved.read().await;
            let inner = map
                .get(key)
                .ok_or_else(|| anyhow!("the torrent is no longer resolved – search and pick the release again"))?;
            let file = inner
                .info
                .files
                .iter()
                .find(|f| f.index == file_index)
                .cloned()
                .ok_or_else(|| anyhow!("file {file_index} does not exist in the torrent"))?;
            (inner.torrent_bytes.clone(), inner.info.name.clone(), file)
        };

        let opts = || AddTorrentOptions {
            only_files: Some(vec![file.index]),
            overwrite: true,
            paused: false,
            ..Default::default()
        };
        let mut add = self
            .session
            .add_torrent(AddTorrent::from_bytes(torrent_bytes.clone()), Some(opts()))
            .await
            .context("could not add the torrent to the session")?;

        // Om samma torrent redan finns för en annan fil: starta om den för den valda filen.
        let mut restart_id: Option<usize> = None;
        if let AddTorrentResponse::AlreadyManaged(id, _) = &add {
            let other_file = self
                .streams
                .read()
                .await
                .get(id)
                .map(|a| a.info.file_index != file.index)
                .unwrap_or(false);
            if other_file {
                restart_id = Some(*id);
            }
        }
        if let Some(id) = restart_id {
            drop(add);
            let _ = self.session.delete(TorrentIdOrHash::Id(id), false).await;
            self.streams.write().await.remove(&id);
            self.control.lock().await.remove(&id);
            add = self
                .session
                .add_torrent(AddTorrent::from_bytes(torrent_bytes), Some(opts()))
                .await
                .context("could not add the torrent again")?;
        }

        let (torrent_id, handle) = match add {
            AddTorrentResponse::Added(id, handle) => (id, handle),
            AddTorrentResponse::AlreadyManaged(id, handle) => (id, handle),
            AddTorrentResponse::ListOnly(_) => bail!("unexpected response while adding the torrent"),
        };

        handle
            .wait_until_initialized()
            .await
            .context("the torrent could not be initialized (no peers?)")?;
        let state = handle.stats().state.to_string();
        if state == "paused" {
            let current = handle.only_files();
            if current.as_deref() != Some(std::slice::from_ref(&file.index)) {
                self.session
                    .update_only_files(&handle, &HashSet::from([file.index]))
                    .await
                    .context("could not select which file to download")?;
            }
            self.session
                .unpause(&handle)
                .await
                .context("could not start the torrent")?;
        }

        let url = format!(
            "{}/s/{}/{}/{}",
            self.base_url, self.token, torrent_id, file.index
        );
        let info = StreamInfo {
            stream_id: torrent_id,
            url,
            name: file.name.clone(),
            file_name: file.name.clone(),
            file_index: file.index,
            file_len: file.len,
            key: key.to_string(),
            infohash: key.to_string(),
            torrent_name: torrent_name.clone(),
            playable_in_webview: file.playable_in_webview,
            ext: file.ext.clone(),
        };

        let history_id = format!("{key}:{}", file.index);
        self.history.upsert(HistoryItem {
            id: history_id.clone(),
            magnet: magnet.to_string(),
            key: key.to_string(),
            torrent_name,
            file_index: file.index,
            file_name: file.name.clone(),
            file_len: file.len,
            release_title: release_title.to_string(),
            updated_at: 0,
            position: 0.0,
            duration: 0.0,
        });

        let buffer_seconds = self.config.get().buffer_seconds;
        self.streams.write().await.insert(
            torrent_id,
            ActiveStream {
                info: info.clone(),
                history_id,
                buffer_seconds,
            },
        );
        self.control.lock().await.insert(torrent_id, PlaybackCtl::default());
        Ok(info)
    }

    pub async fn stream_stats(&self, stream_id: usize) -> Result<StreamStats> {
        let active = self
            .streams
            .read()
            .await
            .get(&stream_id)
            .cloned()
            .ok_or_else(|| anyhow!("no active stream with id {stream_id}"))?;
        let handle = self
            .session
            .get(TorrentIdOrHash::Id(stream_id))
            .ok_or_else(|| anyhow!("the torrent is no longer active"))?;
        let stats = handle.stats();
        let file_progress = stats
            .file_progress
            .get(active.info.file_index)
            .copied()
            .unwrap_or(0);
        let (download_bps, upload_bps) = match &stats.live {
            Some(live) => (
                live.download_speed.as_bytes(),
                live.upload_speed.as_bytes(),
            ),
            None => (0, 0),
        };
        let auto_paused = self
            .control
            .lock()
            .await
            .get(&stream_id)
            .map(|c| c.auto_paused)
            .unwrap_or(false);
        Ok(StreamStats {
            stream_id,
            state: stats.state.to_string(),
            paused: auto_paused,
            finished: stats.finished,
            file_progress,
            file_len: active.info.file_len,
            torrent_progress: stats.progress_bytes,
            torrent_total: stats.total_bytes,
            download_bps,
            upload_bps,
            error: stats.error,
        })
    }

    /// Called by the player a few times per second. Controls buffering so the
    /// torrent does not race ahead and download the whole file while watching.
    pub async fn report_playback(
        &self,
        stream_id: usize,
        current_time: f64,
        buffered_ahead: f64,
        waiting: bool,
        duration: f64,
    ) -> Result<StreamStats> {
        let active = self
            .streams
            .read()
            .await
            .get(&stream_id)
            .cloned()
            .ok_or_else(|| anyhow!("no active stream with id {stream_id}"))?;
        let current_time = if current_time.is_finite() {
            current_time.max(0.0)
        } else {
            0.0
        };
        let buffered_ahead = if buffered_ahead.is_finite() {
            buffered_ahead.max(0.0)
        } else {
            0.0
        };
        let duration = if duration.is_finite() {
            duration.max(0.0)
        } else {
            0.0
        };

        let handle = self.session.get(TorrentIdOrHash::Id(stream_id));

        let (do_pause, do_unpause, save_history) = {
            let mut map = self.control.lock().await;
            let ctl = map.entry(stream_id).or_default();
            let limit = active.buffer_seconds.max(5.0);
            // Hur många sekunder video som redan laddats ner *framför* spelpositionen.
            // Vi mäter mot torrentens faktiska nedladdning (inte bara <video>.buffered,
            // som Chromium kan hålla långt mindre än vad torrenten laddat ner).
            let ahead = match &handle {
                Some(h) if duration > 0.5 && active.info.file_len > 0 => {
                    let progress = h
                        .stats()
                        .file_progress
                        .get(active.info.file_index)
                        .copied()
                        .unwrap_or(0);
                    if progress > 0 {
                        let bytes_per_sec = active.info.file_len as f64 / duration;
                        ((progress as f64 - current_time * bytes_per_sec) / bytes_per_sec).max(0.0)
                    } else {
                        buffered_ahead
                    }
                }
                _ => buffered_ahead,
            };
            let mut pause = false;
            let mut unpause = false;
            if ctl.auto_paused {
                if waiting || ahead < limit * 0.5 {
                    unpause = true;
                }
            } else if !waiting && ahead > limit {
                pause = true;
            }
            let should_save = ctl
                .last_history_save
                .map(|t| t.elapsed() >= Duration::from_secs(5))
                .unwrap_or(true);
            if should_save {
                ctl.last_history_save = Some(Instant::now());
            }
            (pause, unpause, should_save)
        };

        if do_pause || do_unpause {
            if let Some(handle) = &handle {
                let result = if do_pause {
                    self.session.pause(&handle).await
                } else {
                    self.session.unpause(&handle).await
                };
                match result {
                    Ok(()) => {
                        let mut map = self.control.lock().await;
                        if let Some(ctl) = map.get_mut(&stream_id) {
                            ctl.auto_paused = do_pause;
                        }
                    }
                    Err(err) => {
                        tracing::debug!("buffer control: could not change the pause state: {err:#}");
                    }
                }
            }
        }

        if save_history {
            self.history
                .set_position(&active.history_id, current_time, duration);
        }
        self.stream_stats(stream_id).await
    }

    pub async fn stop_stream(&self, stream_id: usize) -> Result<()> {
        self.streams.write().await.remove(&stream_id);
        self.control.lock().await.remove(&stream_id);
        if let Err(err) = self
            .session
            .delete(TorrentIdOrHash::Id(stream_id), false)
            .await
        {
            tracing::warn!("stop_stream({stream_id}): {err:#}");
        }
        self.cleanup_cache_if_needed().await;
        Ok(())
    }

    pub async fn cleanup_cache_if_needed(&self) {
        let max_gb = self.config.get().max_cache_gb;
        if max_gb <= 0.0 {
            return;
        }
        let active_names = self.active_cache_names().await;
        let cache = self.paths.cache.clone();
        let max_bytes = (max_gb * 1024.0 * 1024.0 * 1024.0) as u64;
        let _ = tokio::task::spawn_blocking(move || {
            cleanup_cache_dir(&cache, max_bytes, &active_names)
        })
        .await;
    }

    pub async fn shutdown(&self) {
        let _ = self.session.stop().await;
    }
}

fn extension_lower(name: &str) -> String {
    Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase()
}

fn mime_for_name(name: &str) -> &'static str {
    match extension_lower(name).as_str() {
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "mov" => "video/quicktime",
        "avi" => "video/x-msvideo",
        "ts" | "m2ts" => "video/mp2t",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "ogg" | "opus" => "audio/ogg",
        "wav" => "audio/wav",
        "srt" => "application/x-subrip",
        "vtt" => "text/vtt",
        _ => "application/octet-stream",
    }
}

enum RangeParse {
    Full,
    Partial(u64, u64),
    Unsatisfiable,
}

fn parse_range(value: &str, total: u64) -> RangeParse {
    let Some(spec) = value.trim().strip_prefix("bytes=") else {
        return RangeParse::Full;
    };
    let first = spec.split(',').next().unwrap_or("").trim();
    let Some((a, b)) = first.split_once('-') else {
        return RangeParse::Full;
    };
    let (start, end) = if a.is_empty() {
        let Ok(suffix) = b.trim().parse::<u64>() else {
            return RangeParse::Full;
        };
        if suffix == 0 || total == 0 {
            return RangeParse::Unsatisfiable;
        }
        (total.saturating_sub(suffix), total - 1)
    } else {
        let Ok(start) = a.trim().parse::<u64>() else {
            return RangeParse::Full;
        };
        let end = if b.trim().is_empty() {
            total.saturating_sub(1)
        } else {
            match b.trim().parse::<u64>() {
                Ok(end) => end.min(total.saturating_sub(1)),
                Err(_) => return RangeParse::Full,
            }
        };
        (start, end)
    };
    if total == 0 || start >= total || start > end {
        return RangeParse::Unsatisfiable;
    }
    RangeParse::Partial(start, end)
}

async fn h_stream(
    State(ctx): State<Arc<HttpCtx>>,
    AxumPath((token, id, file_id)): AxumPath<(String, usize, usize)>,
    headers: HeaderMap,
) -> Response {
    if token != ctx.token {
        return (StatusCode::FORBIDDEN, "forbidden").into_response();
    }
    let Some(handle) = ctx.session.get(TorrentIdOrHash::Id(id)) else {
        return (StatusCode::NOT_FOUND, "torrent not found").into_response();
    };
    let mut stream = match handle.clone().stream(file_id).await {
        Ok(stream) => stream,
        Err(err) => {
            tracing::warn!("stream({id}/{file_id}): {err:#}");
            return (StatusCode::SERVICE_UNAVAILABLE, format!("stream error: {err:#}"))
                .into_response();
        }
    };
    let total = stream.len();
    let file_name = handle
        .with_metadata(|meta| {
            meta.file_infos
                .get(file_id)
                .map(|fi| fi.relative_filename.to_string_lossy().to_string())
        })
        .ok()
        .flatten()
        .unwrap_or_default();

    let range_header = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    let parsed = match range_header.as_deref() {
        Some(value) => parse_range(value, total),
        None => RangeParse::Full,
    };

    let (start, end, partial) = match parsed {
        RangeParse::Full => (0u64, total.saturating_sub(1), false),
        RangeParse::Partial(start, end) => (start, end, true),
        RangeParse::Unsatisfiable => {
            let mut resp = Response::new(Body::empty());
            *resp.status_mut() = StatusCode::RANGE_NOT_SATISFIABLE;
            resp.headers_mut().insert(
                header::CONTENT_RANGE,
                HeaderValue::from_str(&format!("bytes */{total}")).unwrap(),
            );
            resp.headers_mut()
                .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            return resp;
        }
    };
    if total == 0 {
        return (StatusCode::OK, "").into_response();
    }
    let length = end - start + 1;

    if start > 0 {
        if let Err(err) = stream.seek(std::io::SeekFrom::Start(start)).await {
            tracing::warn!("stream seek({id}/{file_id}, {start}): {err:#}");
            return (StatusCode::SERVICE_UNAVAILABLE, "seek error").into_response();
        }
    }

    let body = Body::from_stream(ReaderStream::new(stream.take(length)));
    let mut resp = Response::new(body);
    *resp.status_mut() = if partial {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };
    let h = resp.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(mime_for_name(&file_name)),
    );
    h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(length));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    if partial {
        if let Ok(value) = HeaderValue::from_str(&format!("bytes {start}-{end}/{total}")) {
            h.insert(header::CONTENT_RANGE, value);
        }
    }
    resp
}

fn dir_size(path: &Path) -> u64 {
    let mut total = 0u64;
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            total = total.saturating_add(dir_size(&entry.path()));
        } else if meta.is_file() {
            total = total.saturating_add(meta.len());
        }
    }
    total
}

fn cleanup_cache_dir(cache: &Path, max_bytes: u64, active_names: &HashSet<String>) {
    let Ok(entries) = std::fs::read_dir(cache) else {
        return;
    };
    let mut dirs: Vec<(std::time::SystemTime, PathBuf, u64)> = Vec::new();
    let mut total = 0u64;
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if active_names.contains(&name) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        let modified = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        let size = if meta.is_dir() {
            dir_size(&path)
        } else if meta.is_file() {
            meta.len()
        } else {
            continue;
        };
        total = total.saturating_add(size);
        dirs.push((modified, path, size));
    }
    if total <= max_bytes {
        return;
    }
    dirs.sort_by_key(|(modified, _, _)| *modified);
    for (_modified, path, size) in dirs {
        if total <= max_bytes {
            break;
        }
        let removed = if path.is_dir() {
            std::fs::remove_dir_all(&path).is_ok()
        } else {
            std::fs::remove_file(&path).is_ok()
        };
        if removed {
            total = total.saturating_sub(size);
            tracing::info!("cache: removed {}", path.display());
        }
    }
}
