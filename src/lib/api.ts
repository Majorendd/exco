import { invoke } from "@tauri-apps/api/core";
import type {
  AppInfo,
  CacheClearResult,
  CacheInfo,
  CacheRemoveResult,
  CatalogMeta,
  CatalogPage,
  ExcoConfig,
  HistoryItem,
  MagnetResponse,
  MpvState,
  ResolvedTorrent,
  ResultRow,
  SearchResponse,
  SeasonPlan,
  StreamInfo,
  StreamStats,
  SubtitleResult,
} from "../types";

export function errText(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

export const api = {
  search: (query: string, cat?: string | null, page = 1) =>
    invoke<SearchResponse>("search", { query, cat: cat ?? null, page }),

  resolveMagnets: (items: ResultRow[]) =>
    invoke<MagnetResponse>("resolve_magnets", {
      items: items.map((row) => ({
        id: row.id,
        title: row.title,
        url: row.url,
        size: row.size,
        size_bytes: row.size_bytes,
        files: row.files,
        age: row.age,
        seeders: row.seeders,
        leechers: row.leechers,
        category: row.category,
      })),
    }),

  discoverSeason: (query: string, season?: number | null, refresh = false) =>
    invoke<SeasonPlan>("discover_season", {
      query,
      season: season ?? null,
      refresh,
    }),

  resolveTorrent: (magnet: string, timeoutSecs?: number) =>
    invoke<ResolvedTorrent>("resolve_torrent", { magnet, timeoutSecs: timeoutSecs ?? null }),

  startStream: (key: string, fileIndex: number, magnet: string, releaseTitle: string) =>
    invoke<StreamInfo>("start_stream", {
      key,
      fileIndex,
      magnet,
      releaseTitle,
    }),

  streamStats: (streamId: number) => invoke<StreamStats>("stream_stats", { streamId }),

  reportPlayback: (
    streamId: number,
    currentTime: number,
    bufferedAhead: number,
    waiting: boolean,
    duration: number,
  ) =>
    invoke<StreamStats>("report_playback", {
      streamId,
      currentTime,
      bufferedAhead,
      waiting,
      duration,
    }),

  stopStream: (streamId: number) => invoke<void>("stop_stream", { streamId }),

  findSubtitles: (streamId: number, refresh = false) =>
    invoke<SubtitleResult>("find_subtitles", { streamId, refresh }),

  openInMpv: (streamId: number, subtitleLang?: string | null, startTime?: number | null) =>
    invoke<{ mpv: string; subtitle: string | null }>("open_in_mpv", {
      streamId,
      subtitleLang: subtitleLang ?? null,
      startTime: startTime ?? null,
    }),

  mpvOpen: (streamId: number, startTime = 0) =>
    invoke<void>("mpv_open", { streamId, startTime }),
  mpvLayout: (x: number, y: number, width: number, height: number, visible: boolean) =>
    invoke<void>("mpv_layout", { x, y, width, height, visible }),
  mpvState: () => invoke<MpvState | null>("mpv_state"),
  mpvClose: () => invoke<void>("mpv_close"),
  mpvSetPause: (paused: boolean) => invoke<void>("mpv_set_pause", { paused }),
  mpvSeek: (seconds: number) => invoke<void>("mpv_seek", { seconds }),
  mpvSetVolume: (volume: number) => invoke<void>("mpv_set_volume", { volume }),
  mpvSetMute: (muted: boolean) => invoke<void>("mpv_set_mute", { muted }),
  mpvSetAudio: (trackId: number | null) => invoke<void>("mpv_set_audio", { trackId }),
  mpvSetSubtitle: (streamId: number, lang: string | null) =>
    invoke<void>("mpv_set_subtitle", { streamId, lang }),

  getConfig: () => invoke<ExcoConfig>("get_config"),
  setConfig: (patch: Partial<ExcoConfig>) => invoke<ExcoConfig>("set_config", { patch }),

  getHistory: () => invoke<HistoryItem[]>("get_history"),
  removeHistory: (id: string) => invoke<void>("remove_history", { id }),
  clearHistory: () => invoke<void>("clear_history"),

  appInfo: () => invoke<AppInfo>("app_info"),

  cacheInfo: () => invoke<CacheInfo>("cache_info"),
  clearCache: (scope: "video" | "subs" | "all" = "video") =>
    invoke<CacheClearResult>("clear_cache", { scope }),
  removeCacheEntry: (name: string) =>
    invoke<CacheRemoveResult>("remove_cache_entry", { name }),

  getCatalog: (opts: {
    kind: "movie" | "series";
    list?: string;
    genre?: string;
    year?: string;
    search?: string;
    skip?: number;
    refresh?: boolean;
  }) =>
    invoke<CatalogPage>("get_catalog", {
      kind: opts.kind,
      list: opts.list ?? null,
      genre: opts.genre ?? null,
      year: opts.year ?? null,
      search: opts.search ?? null,
      skip: opts.skip ?? null,
      refresh: opts.refresh ?? false,
    }),

  getCatalogMeta: (kind: string, id: string, refresh = false) =>
    invoke<CatalogMeta>("get_catalog_meta", { kind, id, refresh }),
};
