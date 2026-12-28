//! Library catalog backed by Cinemeta (the open metadata service Stremio uses).
//!
//! No API key is required. Responses are cached in `~/.exco/catalog/` for a few
//! hours (and served stale when the network is unavailable), so the library grid
//! opens instantly after the first visit.

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const BASE: &str = "https://v3-cinemeta.strem.io";
const CATALOG_TTL_SECS: u64 = 6 * 3600;
const META_TTL_SECS: u64 = 24 * 3600;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CatalogItem {
    pub id: String,
    /// "movie" | "series"
    pub kind: String,
    pub name: String,
    pub year: String,
    pub poster: String,
    pub background: String,
    pub description: String,
    pub genres: Vec<String>,
    /// IMDb-betyg som sträng, t.ex. "7.5" (tom om okänt).
    pub rating: String,
    pub runtime: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct CatalogPage {
    pub items: Vec<CatalogItem>,
    pub has_more: bool,
    pub cached: bool,
    pub stale: bool,
    pub fetched_at: u64,
}

impl Default for CatalogPage {
    fn default() -> Self {
        Self {
            items: Vec::new(),
            has_more: false,
            cached: false,
            stale: false,
            fetched_at: 0,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MetaEpisode {
    pub number: u32,
    pub name: String,
    pub released: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MetaSeason {
    pub season: u32,
    pub episodes: Vec<MetaEpisode>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CatalogMeta {
    pub item: CatalogItem,
    pub cast: Vec<String>,
    pub seasons: Vec<MetaSeason>,
    pub stale: bool,
}

#[derive(Serialize, Deserialize)]
struct CacheEntry {
    fetched_at: u64,
    body: Value,
}

pub struct Catalog {
    http: reqwest::Client,
    dir: PathBuf,
}

impl Catalog {
    pub fn new(home: &Path) -> Self {
        let dir = home.join("catalog");
        let _ = std::fs::create_dir_all(&dir);
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(25))
            .connect_timeout(Duration::from_secs(8))
            .user_agent("exco/0.1 (+https://ext.to library)")
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self { http, dir }
    }

    /// Fetch a catalog page.
    ///
    /// `kind`: "movie" | "series"; `list`: "top" (populärt), "imdbRating"
    /// (toppbetyg) eller "year" (nya filmer/serier för ett visst år); `genre`
    /// styr genre för top/imdbRating; `search` filtrerar på titel (Cinemeta-sök).
    pub async fn catalog(
        &self,
        kind: &str,
        list: &str,
        genre: &str,
        year: &str,
        search: &str,
        skip: u32,
        refresh: bool,
    ) -> Result<CatalogPage> {
        let kind = normalize_kind(kind)?;
        let search = search.trim();
        let genre = genre.trim();
        let mut list = match list.trim() {
            "" => "top",
            other => other,
        };
        if !matches!(list, "top" | "imdbRating" | "year") {
            list = "top";
        }
        let year = if year.trim().is_empty() {
            current_year().to_string()
        } else {
            year.chars().filter(|c| c.is_ascii_digit()).take(4).collect::<String>()
        };

        let path = if !search.is_empty() {
            format!("/catalog/{kind}/top/search={}.json", url_encode(search))
        } else if list == "year" {
            let y = if year.len() == 4 { year.as_str() } else { "2026" };
            format!("/catalog/{kind}/year/genre={y}.json")
        } else {
            let mut extras: Vec<String> = Vec::new();
            if !genre.is_empty() {
                extras.push(format!("genre={}", url_encode(genre)));
            }
            if skip > 0 {
                extras.push(format!("skip={skip}"));
            }
            if extras.is_empty() {
                format!("/catalog/{kind}/{list}.json")
            } else {
                format!("/catalog/{kind}/{list}/{}.json", extras.join("&"))
            }
        };

        let cache_name = format!(
            "catalog_{}_{:016x}.json",
            kind,
            fnv1a_64(&format!("{path}|skip={skip}"))
        );
        let (body, cached, stale, fetched_at) =
            self.get_json(&path, &cache_name, CATALOG_TTL_SECS, refresh).await?;
        let mut page = parse_catalog_page(&body, &kind);
        page.cached = cached;
        page.stale = stale;
        page.fetched_at = fetched_at;
        Ok(page)
    }

    /// Fetch details for one title, including seasons/episodes for series.
    pub async fn meta(&self, kind: &str, id: &str, refresh: bool) -> Result<CatalogMeta> {
        let kind = normalize_kind(kind)?;
        let id = id.trim();
        if id.is_empty()
            || !id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(anyhow!("invalid title id"));
        }
        let path = format!("/meta/{kind}/{id}.json");
        let cache_name = format!("meta_{kind}_{id}.json");
        let (body, _cached, stale, _fetched_at) =
            self.get_json(&path, &cache_name, META_TTL_SECS, refresh).await?;
        let meta = body
            .get("meta")
            .and_then(|v| v.as_object())
            .ok_or_else(|| anyhow!("unexpected response from the catalog service (no metadata)"))?;
        let meta_value = Value::Object(meta.clone());
        let item = parse_item(&meta_value, &kind, id);
        let cast = string_list(meta.get("cast"), 12);
        let mut by_season: BTreeMap<u32, Vec<MetaEpisode>> = BTreeMap::new();
        if let Some(videos) = meta.get("videos").and_then(|v| v.as_array()) {
            for video in videos {
                let Some(season) = video.get("season").and_then(|v| v.as_u64()) else { continue };
                let Some(number) = video.get("number").and_then(|v| v.as_u64()) else { continue };
                if season == 0 || number == 0 {
                    continue;
                }
                let season = season as u32;
                let number = number as u32;
                let eps = by_season.entry(season).or_default();
                if eps.iter().any(|e| e.number == number) {
                    continue;
                }
                let name = video
                    .get("name")
                    .or_else(|| video.get("title"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let released = video
                    .get("released")
                    .or_else(|| video.get("firstAired"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .chars()
                    .take(10)
                    .collect::<String>();
                eps.push(MetaEpisode { number, name, released });
            }
        }
        let seasons = by_season
            .into_iter()
            .map(|(season, mut episodes)| {
                episodes.sort_by_key(|e| e.number);
                MetaSeason { season, episodes }
            })
            .collect();
        Ok(CatalogMeta { item, cast, seasons, stale })
    }

    async fn get_json(
        &self,
        path: &str,
        cache_name: &str,
        ttl: u64,
        refresh: bool,
    ) -> Result<(Value, bool, bool, u64)> {
        let cache_path = self.dir.join(cache_name);
        let now = unix_now();
        let cached: Option<CacheEntry> = std::fs::read_to_string(&cache_path)
            .ok()
            .and_then(|text| serde_json::from_str::<CacheEntry>(&text).ok());
        if let Some(entry) = &cached {
            if !refresh && now.saturating_sub(entry.fetched_at) < ttl {
                return Ok((entry.body.clone(), true, false, entry.fetched_at));
            }
        }
        let url = format!("{BASE}{path}");
        match self.fetch_json(&url).await {
            Ok(body) => {
                let entry = CacheEntry { fetched_at: now, body: body.clone() };
                if let Ok(text) = serde_json::to_string(&entry) {
                    let _ = std::fs::write(&cache_path, text);
                }
                Ok((body, false, false, now))
            }
            Err(err) => {
                if let Some(entry) = cached {
                    tracing::warn!("catalog: could not fetch {path} ({err:#}) – using cache");
                    Ok((entry.body, true, true, entry.fetched_at))
                } else {
                    Err(err.context("could not load the catalog (no internet?)"))
                }
            }
        }
    }

    async fn fetch_json(&self, url: &str) -> Result<Value> {
        let resp = self
            .http
            .get(url)
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
            .with_context(|| format!("network error reaching {BASE}"))?;
        let status = resp.status();
        if !status.is_success() {
            return Err(anyhow!("the catalog service returned {status}"));
        }
        let bytes = resp.bytes().await.context("could not read the catalog response")?;
        serde_json::from_slice::<Value>(&bytes).context("invalid JSON from the catalog service")
    }
}

fn normalize_kind(kind: &str) -> Result<String> {
    match kind.trim().to_lowercase().as_str() {
        "movie" | "movies" | "film" => Ok("movie".into()),
        "series" | "tv" | "show" => Ok("series".into()),
        other => Err(anyhow!("unknown type: {other}")),
    }
}

fn parse_catalog_page(body: &Value, kind: &str) -> CatalogPage {
    let mut items = Vec::new();
    if let Some(metas) = body.get("metas").and_then(|v| v.as_array()) {
        for meta in metas {
            let id = meta
                .get("imdb_id")
                .or_else(|| meta.get("id"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let name = meta.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if id.is_empty() || name.is_empty() {
                continue;
            }
            items.push(parse_item(meta, kind, &id));
        }
    }
    let has_more = body.get("hasMore").and_then(|v| v.as_bool()).unwrap_or(false);
    CatalogPage {
        items,
        has_more,
        cached: false,
        stale: false,
        fetched_at: 0,
    }
}

fn parse_item(meta: &Value, kind: &str, id: &str) -> CatalogItem {
    let name = meta.get("name").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let raw_poster = meta.get("poster").and_then(|v| v.as_str()).unwrap_or("");
    let poster = raw_poster.replace("/poster/small/", "/poster/medium/");
    let raw_background = meta.get("background").and_then(|v| v.as_str()).unwrap_or("");
    let background = raw_background.replace("/background/small/", "/background/medium/");
    let mut genres = string_list(meta.get("genres"), 8);
    if genres.is_empty() {
        genres = string_list(meta.get("genre"), 8);
    }
    let year = meta
        .get("year")
        .and_then(value_as_string)
        .or_else(|| meta.get("releaseInfo").and_then(value_as_string))
        .unwrap_or_default();
    let rating = meta
        .get("imdbRating")
        .and_then(value_as_string)
        .unwrap_or_default();
    let runtime = meta
        .get("runtime")
        .and_then(value_as_string)
        .unwrap_or_default();
    let description = meta
        .get("description")
        .and_then(value_as_string)
        .unwrap_or_default();
    CatalogItem {
        id: id.to_string(),
        kind: kind.to_string(),
        name,
        year,
        poster,
        background,
        description,
        genres,
        rating,
        runtime,
    }
}

fn value_as_string(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.trim().to_string()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn string_list(value: Option<&Value>, limit: usize) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(arr) = value.and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(s) = item.as_str() {
                let s = s.trim();
                if !s.is_empty() && !out.iter().any(|x: &String| x == s) {
                    out.push(s.to_string());
                }
                if out.len() >= limit {
                    break;
                }
            }
        }
    }
    out
}

fn url_encode(input: &str) -> String {
    let mut out = String::new();
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            b' ' => out.push_str("%20"),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

fn fnv1a_64(input: &str) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in input.bytes() {
        hash ^= byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn current_year() -> u64 {
    1970 + unix_now() / 31_557_600
}
