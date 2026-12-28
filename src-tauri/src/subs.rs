use crate::sidecar::Sidecar;
use crate::stream::StreamManager;
use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SubtitleMatch {
    pub lang: String,
    pub srt: String,
    pub vtt: String,
    pub source: String,
    pub release: String,
    pub sync: Option<String>,
    /// Sant om undertexten kom från exco-cachen (ingen ny sökning).
    pub cached: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct SubtitleResult {
    pub stream_id: usize,
    pub matches: HashMap<String, SubtitleMatch>,
    pub missing: Vec<String>,
    pub duration: Option<f64>,
    pub oshash: Option<String>,
}

/// Human-readable subtitle language name for the built-in player.
pub fn lang_label(code: &str) -> String {
    match code.trim().to_ascii_lowercase().as_str() {
        "sv" | "swe" | "swedish" => "Swedish".to_string(),
        "en" | "eng" | "english" => "English".to_string(),
        "no" | "nb" | "norwegian" => "Norwegian".to_string(),
        "da" | "dan" | "danish" => "Danish".to_string(),
        "fi" | "fin" | "finnish" => "Finnish".to_string(),
        "de" | "ger" | "german" => "German".to_string(),
        "fr" | "fre" | "french" => "French".to_string(),
        "es" | "spa" | "spanish" => "Spanish".to_string(),
        "it" | "ita" | "italian" => "Italian".to_string(),
        "nl" | "dut" | "dutch" => "Dutch".to_string(),
        "pl" | "pol" | "polish" => "Polish".to_string(),
        "pt" | "por" | "portuguese" => "Portuguese".to_string(),
        "ru" | "rus" | "russian" => "Russian".to_string(),
        other => other.to_ascii_uppercase(),
    }
}

/// Convert SRT text to WebVTT (timestamps use '.' instead of ',').
pub fn srt_to_vtt(srt: &str) -> String {
    let clean = srt
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let mut out = String::from("WEBVTT\n\n");
    for block in clean.split("\n\n") {
        let trimmed = block.trim_matches('\n');
        if trimmed.trim().is_empty() {
            continue;
        }
        for line in trimmed.lines() {
            if line.contains("-->") {
                out.push_str(&line.replace(',', "."));
            } else {
                out.push_str(line);
            }
            out.push('\n');
        }
        out.push('\n');
    }
    out
}

async fn fetch_range(
    client: &reqwest::Client,
    url: &str,
    start: u64,
    end: u64,
    total: u64,
) -> Result<Vec<u8>> {
    let expected = (end - start + 1) as usize;
    let resp = client
        .get(url)
        .header(reqwest::header::RANGE, format!("bytes={start}-{end}"))
        .send()
        .await
        .with_context(|| format!("Range request {start}-{end} failed"))?;
    let status = resp.status();
    if !(status.is_success()) {
        bail!("Range request {start}-{end} returned HTTP {status}");
    }
    let bytes = resp.bytes().await.context("could not read the Range response")?;
    if bytes.len() != expected {
        bail!(
            "the Range response had {} bytes, expected {} (file size {})",
            bytes.len(),
            expected,
            total
        );
    }
    Ok(bytes.to_vec())
}

/// OpenSubtitles OSHash v2: file size + sum(first 64 KiB) + sum(last 64 KiB)
/// as little-endian u64 words, modulo 2^64. Only two Range requests are read.
pub async fn compute_oshash(client: &reqwest::Client, url: &str, total: u64) -> Result<String> {
    const CHUNK: u64 = 65536;
    if total < 2 * CHUNK {
        bail!("the file is too small for OSHash ({total} bytes)");
    }
    let first = fetch_range(client, url, 0, CHUNK - 1, total).await?;
    let last = fetch_range(client, url, total - CHUNK, total - 1, total).await?;
    let mut hash = total;
    for chunk in [&first, &last] {
        for word in chunk.chunks_exact(8) {
            let mut buf = [0u8; 8];
            buf.copy_from_slice(word);
            hash = hash.wrapping_add(u64::from_le_bytes(buf));
        }
    }
    Ok(format!("{hash:016x}"))
}

pub fn find_ffprobe() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("EXCO_FFPROBE") {
        let path = PathBuf::from(p);
        if path.exists() {
            return Some(path);
        }
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("bin").join("ffprobe.exe"));
            candidates.push(dir.join("ffprobe.exe"));
            candidates.push(
                dir.join("..")
                    .join("..")
                    .join("..")
                    .join("bin")
                    .join("ffprobe.exe"),
            );
        }
    }
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    candidates.push(manifest.join("..").join("bin").join("ffprobe.exe"));
    candidates.push(
        manifest
            .join("..")
            .join("..")
            .join("extgrab")
            .join("bin")
            .join("ffprobe.exe"),
    );
    candidates.push(PathBuf::from(r"E:\Projekt\extgrab\bin\ffprobe.exe"));
    if let Some(found) = candidates.into_iter().find(|p| p.exists()) {
        return Some(found);
    }
    which("ffprobe.exe").or_else(|| which("ffprobe"))
}

fn which(exe: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let candidate = dir.join(exe);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Ask ffprobe for the duration of the streamed file (reads headers via Range).
pub async fn probe_duration(url: &str) -> Option<f64> {
    let ffprobe = find_ffprobe()?;
    let mut cmd = Command::new(&ffprobe);
    cmd.args([
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        "-i",
        url,
    ])
    .stdin(std::process::Stdio::null())
    .stdout(std::process::Stdio::piped())
    .stderr(std::process::Stdio::piped())
    .env_remove("HTTP_PROXY")
    .env_remove("HTTPS_PROXY")
    .env_remove("ALL_PROXY")
    .env("NO_PROXY", "127.0.0.1,localhost")
    .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let output = match tokio::time::timeout(Duration::from_secs(45), cmd.output()).await {
        Ok(Ok(output)) => output,
        Ok(Err(err)) => {
            tracing::debug!("ffprobe could not start: {err}");
            return None;
        }
        Err(_) => {
            tracing::debug!("ffprobe timeout");
            return None;
        }
    };
    if !output.status.success() {
        tracing::debug!(
            "ffprobe failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    text.trim()
        .lines()
        .next()
        .and_then(|line| line.trim().parse::<f64>().ok())
        .filter(|d| d.is_finite() && *d > 0.0)
}

fn read_cached_sub(path: &Path, lang: &str) -> Option<SubtitleMatch> {
    let srt = std::fs::read_to_string(path).ok()?;
    if srt.trim().is_empty() {
        return None;
    }
    Some(SubtitleMatch {
        lang: lang.to_string(),
        vtt: srt_to_vtt(&srt),
        srt,
        source: "cache".into(),
        release: String::new(),
        sync: None,
        cached: true,
    })
}

/// Find subtitles for an active stream: cache first, then the Python sidecar
/// (OpenSubtitles hash/name, subtitlecat, machine translation).
pub async fn find_subtitles(
    streams: &Arc<StreamManager>,
    sidecar: &Arc<Sidecar>,
    stream_id: usize,
    refresh: bool,
    cfg: &crate::config::ExcoConfig,
) -> Result<SubtitleResult> {
    let info = streams
        .active_stream(stream_id)
        .await
        .ok_or_else(|| anyhow!("no active stream with id {stream_id}"))?;

    let mut cleaned: Vec<String> = Vec::new();
    for lang in cfg.langs.iter() {
        let code = lang.trim().to_lowercase();
        if !code.is_empty()
            && code.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            && !cleaned.contains(&code)
        {
            cleaned.push(code);
        }
    }
    let langs = if cleaned.is_empty() {
        vec!["sv".to_string(), "en".to_string()]
    } else {
        cleaned
    };

    let sub_dir = streams.paths().subs.join(&info.infohash);
    let _ = tokio::fs::create_dir_all(&sub_dir).await;

    let mut matches: HashMap<String, SubtitleMatch> = HashMap::new();
    if !refresh {
        for lang in &langs {
            if let Some(hit) = read_cached_sub(&sub_dir.join(format!("{lang}.srt")), lang) {
                matches.insert(lang.clone(), hit);
            }
        }
    }

    let to_fetch: Vec<String> = langs
        .iter()
        .filter(|lang| !matches.contains_key(*lang))
        .cloned()
        .collect();

    let mut duration: Option<f64> = None;
    let mut oshash: Option<String> = None;

    if !to_fetch.is_empty() {
        duration = probe_duration(&info.url).await;
        match compute_oshash(streams.http_client(), &info.url, info.file_len).await {
            Ok(hash) => oshash = Some(hash),
            Err(err) => tracing::debug!("OSHash skipped: {err:#}"),
        }
        tracing::info!(
            "searching subtitles {:?} for {} (duration={:?}, oshash={:?})",
            to_fetch,
            info.file_name,
            duration,
            oshash
        );

        let args = json!({
            "name": info.file_name,
            "duration": duration,
            "oshash": oshash,
            "langs": to_fetch,
            "translate_fallback": cfg.translate_fallback,
            "os_api_key": cfg.os_api_key,
            "os_user": cfg.os_user,
            "os_password": cfg.os_password,
        });
        let result: Value = sidecar
            .request("subtitles", args, Duration::from_secs(360))
            .await
            .context("the subtitle search failed")?;

        // The sidecar returns the final SRTs; keep the raw response for the cap.
        if let Some(obj) = result.get("matches").and_then(|v| v.as_object()) {
            for (lang, raw) in obj {
                if !to_fetch.contains(lang) {
                    continue;
                }
                let srt = raw
                    .get("text")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if srt.trim().is_empty() {
                    continue;
                }
                let vtt = srt_to_vtt(&srt);
                let entry = SubtitleMatch {
                    lang: lang.clone(),
                    srt,
                    vtt,
                    source: raw
                        .get("source")
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown")
                        .to_string(),
                    release: raw
                        .get("release")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    sync: raw
                        .get("sync")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                    cached: false,
                };
                if let Err(err) =
                    tokio::fs::write(sub_dir.join(format!("{lang}.srt")), &entry.srt).await
                {
                    tracing::warn!("could not cache subtitle {lang}: {err}");
                }
                matches.insert(lang.clone(), entry);
            }
        }
    }

    let missing: Vec<String> = langs
        .iter()
        .filter(|lang| !matches.contains_key(*lang))
        .cloned()
        .collect();

    Ok(SubtitleResult {
        stream_id,
        matches,
        missing,
        duration,
        oshash,
    })
}
