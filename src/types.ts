export interface ResultRow {
  id: string;
  title: string;
  url: string;
  size: string;
  size_bytes: number;
  files: number;
  age: string;
  seeders: number;
  leechers: number;
  category: string;
}

export interface SearchResponse {
  query: string;
  cat: string | null;
  page: number;
  results: ResultRow[];
}

export interface MagnetItem {
  id: string;
  title: string;
  magnet: string | null;
  error: string | null;
}

export interface MagnetResponse {
  items: MagnetItem[];
}

export interface SeasonPlan {
  query: string;
  title: string;
  season: number;
  show_url: string | null;
  episodes: Record<string, ResultRow[]>;
  packs: ResultRow[];
}

export interface FileEntry {
  index: number;
  name: string;
  path: string;
  len: number;
  ext: string;
  is_video: boolean;
  playable_in_webview: boolean;
}

export interface ResolvedTorrent {
  key: string;
  name: string;
  info_hash: string;
  files: FileEntry[];
}

export interface StreamInfo {
  stream_id: number;
  url: string;
  name: string;
  file_name: string;
  file_index: number;
  file_len: number;
  key: string;
  infohash: string;
  torrent_name: string;
  ext: string;
  playable_in_webview: boolean;
}

export interface StreamStats {
  stream_id: number;
  state: string;
  paused: boolean;
  finished: boolean;
  file_progress: number;
  file_len: number;
  torrent_progress: number;
  torrent_total: number;
  download_bps: number;
  upload_bps: number;
  error: string | null;
}

export interface SubtitleMatch {
  lang: string;
  srt: string;
  vtt: string;
  source: string;
  release: string;
  sync: string | null;
  cached: boolean;
}

export interface SubtitleResult {
  stream_id: number;
  matches: Record<string, SubtitleMatch>;
  missing: string[];
  duration: number | null;
  oshash: string | null;
}

export interface ExcoConfig {
  langs: string[];
  translate_fallback: boolean;
  auto_subtitles: boolean;
  buffer_seconds: number;
  stream_mode: string;
  mpv_path: string;
  preferred_quality: string;
  max_cache_gb: number;
  os_api_key: string;
  os_user: string;
  os_password: string;
}

export interface CacheEntry {
  name: string;
  size_bytes: number;
  files: number;
  modified: number;
  is_dir: boolean;
  active: boolean;
}

export interface CacheInfo {
  cache_dir: string;
  total_bytes: number;
  entries: CacheEntry[];
  subs_bytes: number;
  subs_files: number;
  subs_entries: number;
}

export interface CacheClearResult {
  removed_bytes: number;
  removed_entries: number;
  kept_active: number;
  failed: number;
}

export interface CacheRemoveResult {
  name: string;
  removed_bytes: number;
}

export interface HistoryItem {
  id: string;
  magnet: string;
  key: string;
  torrent_name: string;
  file_index: number;
  file_name: string;
  file_len: number;
  release_title: string;
  updated_at: number;
  position: number;
  duration: number;
}

export interface CatalogItem {
  id: string;
  kind: "movie" | "series" | string;
  name: string;
  year: string;
  poster: string;
  background: string;
  description: string;
  genres: string[];
  rating: string;
  runtime: string;
}

export interface CatalogPage {
  items: CatalogItem[];
  has_more: boolean;
  cached: boolean;
  stale: boolean;
  fetched_at: number;
}

export interface MetaEpisode {
  number: number;
  name: string;
  released: string;
}

export interface MetaSeason {
  season: number;
  episodes: MetaEpisode[];
}

export interface CatalogMeta {
  item: CatalogItem;
  cast: string[];
  seasons: MetaSeason[];
  stale: boolean;
}

export interface MpvTrack {
  id: number;
  kind: string;
  title: string;
  lang: string;
  codec: string;
  selected: boolean;
  external: boolean;
  channels: number;
}

export interface MpvState {
  active: boolean;
  file_loaded: boolean;
  time_pos: number;
  duration: number;
  pause: boolean;
  paused_for_cache: boolean;
  cache_buffering_state: number;
  cache_duration: number;
  core_idle: boolean;
  seeking: boolean;
  eof_reached: boolean;
  media_title: string;
  volume: number;
  mute: boolean;
  audio_tracks: MpvTrack[];
  error: string | null;
}

export interface AppInfo {
  version: string;
  home: string;
  cache_dir: string;
  subs_dir: string;
  cache_bytes: number;
  python: string;
  sidecar_script: string;
  sidecar_script_exists: boolean;
  extgrab_dir: string | null;
  mpv_found: boolean;
  mpv: string | null;
  ffprobe_found: boolean;
  ffprobe: string | null;
  opensubtitles_configured: boolean;
}
