use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone, Debug)]
pub struct ExcoPaths {
    pub home: PathBuf,
    pub cache: PathBuf,
    pub subs: PathBuf,
}

impl ExcoPaths {
    pub fn detect() -> Self {
        let home = std::env::var("EXCO_HOME")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                dirs::home_dir()
                    .unwrap_or_else(|| PathBuf::from("."))
                    .join(".exco")
            });
        let cache = home.join("cache");
        let subs = home.join("subs");
        let _ = fs::create_dir_all(&cache);
        let _ = fs::create_dir_all(&subs);
        Self { home, cache, subs }
    }

    pub fn config_file(&self) -> PathBuf {
        self.home.join("config.json")
    }

    pub fn history_file(&self) -> PathBuf {
        self.home.join("history.json")
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct ExcoConfig {
    /// Språk i prioritetsordning för undertexter, t.ex. ["sv", "en"].
    pub langs: Vec<String>,
    /// Maskinöversätt engelska → svenska när svensk undertext saknas.
    pub translate_fallback: bool,
    /// Hämta undertexter automatiskt när en ström startar.
    pub auto_subtitles: bool,
    /// Pausa torrenten när bufferten framför spelaren överstiger detta (sekunder).
    pub buffer_seconds: f64,
    /// "auto" | "webview" | "mpv"
    pub stream_mode: String,
    /// Tom = leta automatiskt (PATH, exco\bin\mpv.exe, standardplatser).
    pub mpv_path: String,
    /// Föredra releases med denna kvalitetstoken, t.ex. "1080p" (tom = alla).
    pub preferred_quality: String,
    /// Rensa cache när den överstiger detta antal GB (0 = inaktiverat).
    pub max_cache_gb: f64,
    /// OpenSubtitles.com API-nyckel (tom = använd extgrab:s egen konfiguration).
    pub os_api_key: String,
    /// OpenSubtitles-användarnamn.
    pub os_user: String,
    /// OpenSubtitles-lösenord.
    pub os_password: String,
}

impl Default for ExcoConfig {
    fn default() -> Self {
        Self {
            langs: vec!["sv".into(), "en".into()],
            translate_fallback: true,
            auto_subtitles: true,
            buffer_seconds: 45.0,
            stream_mode: "auto".into(),
            mpv_path: String::new(),
            preferred_quality: String::new(),
            max_cache_gb: 0.0,
            os_api_key: String::new(),
            os_user: String::new(),
            os_password: String::new(),
        }
    }
}

impl ExcoConfig {
    pub fn sanitize(mut self) -> Self {
        let mut langs: Vec<String> = Vec::new();
        for lang in self.langs.drain(..) {
            let code = lang.trim().to_lowercase();
            if !code.is_empty() && !langs.contains(&code) {
                langs.push(code);
            }
        }
        if langs.is_empty() {
            langs = vec!["sv".into(), "en".into()];
        }
        self.langs = langs;
        self.buffer_seconds = self.buffer_seconds.clamp(5.0, 900.0);
        if !matches!(self.stream_mode.as_str(), "auto" | "webview" | "mpv") {
            self.stream_mode = "auto".into();
        }
        if !self.max_cache_gb.is_finite() || self.max_cache_gb < 0.0 {
            self.max_cache_gb = 0.0;
        }
        self.mpv_path = self.mpv_path.trim().to_string();
        self.preferred_quality = self.preferred_quality.trim().to_string();
        self.os_api_key = self.os_api_key.trim().to_string();
        self.os_user = self.os_user.trim().to_string();
        self
    }
}

pub struct ConfigStore {
    path: PathBuf,
    cfg: RwLock<ExcoConfig>,
}

impl ConfigStore {
    pub fn load(path: PathBuf) -> Self {
        let cfg = fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str::<ExcoConfig>(&text).ok())
            .unwrap_or_default()
            .sanitize();
        Self {
            path,
            cfg: RwLock::new(cfg),
        }
    }

    pub fn get(&self) -> ExcoConfig {
        self.cfg.read().unwrap().clone()
    }

    pub fn set(&self, cfg: ExcoConfig) -> ExcoConfig {
        let cfg = cfg.sanitize();
        {
            let mut guard = self.cfg.write().unwrap();
            *guard = cfg.clone();
        }
        self.save(&cfg);
        cfg
    }

    /// Merge a JSON patch (only known keys) into the current config.
    pub fn patch(&self, patch: &Value) -> Result<ExcoConfig, String> {
        let mut current = serde_json::to_value(self.get()).map_err(|e| e.to_string())?;
        if let (Some(dst), Some(src)) = (current.as_object_mut(), patch.as_object()) {
            for (key, value) in src {
                if dst.contains_key(key) {
                    dst.insert(key.clone(), value.clone());
                }
            }
        } else {
            return Err("expected a JSON object".into());
        }
        let parsed: ExcoConfig = serde_json::from_value(current)
            .map_err(|e| format!("invalid setting: {e}"))?;
        Ok(self.set(parsed))
    }

    fn save(&self, cfg: &ExcoConfig) {
        if let Some(parent) = self.path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(text) = serde_json::to_string_pretty(cfg) {
            let _ = fs::write(&self.path, text + "\n");
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HistoryItem {
    /// "<infohash>:<file_index>"
    pub id: String,
    pub magnet: String,
    pub key: String,
    pub torrent_name: String,
    pub file_index: usize,
    pub file_name: String,
    pub file_len: u64,
    pub release_title: String,
    /// Unix-tid i sekunder.
    pub updated_at: u64,
    /// Senast kända position i sekunder.
    pub position: f64,
    /// Filens längd i sekunder (0 = okänd).
    pub duration: f64,
}

pub fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub struct HistoryStore {
    path: PathBuf,
    items: Mutex<Vec<HistoryItem>>,
}

impl HistoryStore {
    pub fn load(path: PathBuf) -> Self {
        let items = fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str::<Vec<HistoryItem>>(&text).ok())
            .unwrap_or_default();
        Self {
            path,
            items: Mutex::new(items),
        }
    }

    pub fn list(&self) -> Vec<HistoryItem> {
        let mut items = self.items.lock().unwrap().clone();
        items.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        items
    }

    pub fn upsert(&self, mut item: HistoryItem) {
        item.updated_at = now_unix();
        {
            let mut items = self.items.lock().unwrap();
            if let Some(existing) = items.iter_mut().find(|it| it.id == item.id) {
                // Behåll känd position om den nya inte har någon.
                if item.position <= 0.0 {
                    item.position = existing.position;
                }
                if item.duration <= 0.0 {
                    item.duration = existing.duration;
                }
                *existing = item;
            } else {
                items.push(item);
            }
            if items.len() > 200 {
                items.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
                items.truncate(200);
            }
        }
        self.save();
    }

    pub fn set_position(&self, id: &str, position: f64, duration: f64) {
        {
            let mut items = self.items.lock().unwrap();
            match items.iter_mut().find(|it| it.id == id) {
                Some(item) => {
                    item.position = position.max(0.0);
                    if duration > 0.0 {
                        item.duration = duration;
                    }
                    item.updated_at = now_unix();
                }
                None => return,
            }
        }
        self.save();
    }

    pub fn remove(&self, id: &str) {
        {
            let mut items = self.items.lock().unwrap();
            items.retain(|it| it.id != id);
        }
        self.save();
    }

    pub fn clear(&self) {
        self.items.lock().unwrap().clear();
        self.save();
    }

    fn save(&self) {
        let items = self.items.lock().unwrap().clone();
        if let Ok(text) = serde_json::to_string_pretty(&items) {
            let _ = fs::write(&self.path, text + "\n");
        }
    }
}
