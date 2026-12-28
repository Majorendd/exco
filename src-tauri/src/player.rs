use crate::config::ExcoConfig;
use std::path::PathBuf;

pub fn which(exe: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let candidate = dir.join(exe);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Locate mpv: configured path → next to the exe / in exco\bin → PATH.
pub fn find_mpv(cfg: &ExcoConfig) -> Option<PathBuf> {
    let configured = cfg.mpv_path.trim();
    if !configured.is_empty() {
        let path = PathBuf::from(configured);
        if path.is_file() {
            return Some(path);
        }
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("mpv.exe"));
            candidates.push(dir.join("bin").join("mpv.exe"));
            candidates.push(dir.join("resources").join("bin").join("mpv.exe"));
            candidates.push(dir.join("..").join("bin").join("mpv.exe"));
        }
    }
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    candidates.push(manifest.join("..").join("bin").join("mpv.exe"));
    candidates.push(PathBuf::from(r"E:\Projekt\exco\bin\mpv.exe"));
    candidates.push(PathBuf::from(r"C:\Program Files\mpv\mpv.exe"));
    if let Some(found) = candidates.into_iter().find(|p| p.is_file()) {
        return Some(found);
    }
    which("mpv.exe").or_else(|| which("mpv"))
}

#[allow(dead_code)]
pub fn mpv_exists(cfg: &ExcoConfig) -> bool {
    find_mpv(cfg).is_some()
}
