import { matchesQuality } from "./quality";
import type { CatalogMeta, FileEntry, HistoryItem, ResultRow } from "../types";

/** Number of ranked releases tried before giving up. */
export const AUTO_ATTEMPTS = 3;

export interface AutoPlaySpec {
  kind: "movie" | "series";
  title: string;
  year?: string;
  season?: number;
  episode?: number;
}

export interface SearchPlan {
  query: string;
  cat: string | null;
  /** How many result pages to walk while the strict filter leaves no rows. */
  maxPages?: number;
  /** Strict filter (episode number and show-title match for series). */
  narrow?: (row: ResultRow) => boolean;
  /** Soft preference applied only when it leaves at least one row. */
  prefer?: (row: ResultRow) => boolean;
  /** Relevance score (lower is better) used before quality/seeders when ranking. */
  relevance?: (row: ResultRow) => number;
}

const YEAR_TOKEN_RX = /^(?:19|20)\d{2}$/;
const YEAR_ANY_RX = /(?:19|20)\d{2}/g;
// S01E01, S01, or "Season 1" – marks where the show title ends in a release name.
const SHOW_MARK_RX = /\b(?:S\d{1,2}E\d{1,3}|S\d{1,2}\b|season[ ._-]?\d{1,2}\b)/i;

export function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function normalizeYear(year?: string): string {
  const m = /(?:19|20)\d{2}/.exec(year ?? "");
  return m ? m[0] : "";
}

export function episodeToken(season: number, episode: number): string {
  return `S${pad2(season)}E${pad2(episode)}`;
}

export function episodeRegex(season: number, episode: number): RegExp {
  return new RegExp(
    `(?:\\bS0?${season}[ ._-]?E0?${episode}\\b|\\bseason[ ._-]?${season}[ ._-]*(?:episode|ep\\.?)[ ._-]?0?${episode}\\b|\\b${season}x0?${episode}\\b)`,
    "i",
  );
}

function tokenize(text: string): string[] {
  return (text || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function parseEpisode(text: string): { season: number; episode: number } | null {
  const sxx = /\bS(\d{1,2})[ ._-]?E(\d{1,3})\b/i.exec(text || "");
  if (sxx) return { season: Number(sxx[1]), episode: Number(sxx[2]) };
  const word =
    /\bseason[ ._-]?(\d{1,2})[ ._-]*(?:episode|ep\.?)[ ._-]?(\d{1,3})\b/i.exec(text || "");
  if (word) return { season: Number(word[1]), episode: Number(word[2]) };
  const nxm = /\b(\d{1,2})x(\d{1,3})\b/i.exec(text || "");
  if (nxm) return { season: Number(nxm[1]), episode: Number(nxm[2]) };
  return null;
}

function titleWords(title: string): { want: string[]; hasNonYearWord: boolean } {
  const raw = tokenize(title);
  const core = raw.filter((w) => !YEAR_TOKEN_RX.test(w));
  return { want: core.length > 0 ? core : raw, hasNonYearWord: core.length > 0 };
}

function headTokens(text: string): string[] {
  const raw = text || "";
  const m = SHOW_MARK_RX.exec(raw);
  return tokenize(m ? raw.slice(0, m.index) : raw);
}

function trimTrailingYears(tokens: string[], keepAtLeast: number): string[] {
  const out = [...tokens];
  while (out.length > keepAtLeast && YEAR_TOKEN_RX.test(out[out.length - 1])) out.pop();
  return out;
}

/**
 * How well a release's show-name prefix matches `showTitle`:
 * 0 = exact, 1 = release prefix starts with the show title,
 * 2 = all show words appear somewhere in the prefix (ext.to's loose token search),
 * 3 = no match.
 */
export function showTitleTier(releaseTitle: string, showTitle: string): number {
  const { want, hasNonYearWord } = titleWords(showTitle);
  if (want.length === 0) return 3;
  let have = headTokens(releaseTitle);
  if (hasNonYearWord) have = trimTrailingYears(have, want.length);
  if (have.length === 0) return 3;
  if (have.length === want.length && have.every((w, i) => w === want[i])) return 0;
  if (have.length > want.length && want.every((w, i) => have[i] === w)) return 1;
  if (want.every((w) => have.includes(w))) return 2;
  return 3;
}

function seriesRowFilter(
  title: string,
  season: number,
  episode: number,
): (row: ResultRow) => boolean {
  const epRx = episodeRegex(season, episode);
  return (row) => epRx.test(row.title) && showTitleTier(row.title, title) <= 1;
}

/**
 * Search queries to try in order until one returns usable rows.
 * Movies search "Title Year" and fall back to the bare title (preferring a
 * release year within ±1); series search "Title SxxEyy" and verify both the
 * episode and the show-title prefix, because ext.to matches loose tokens
 * (e.g. "The Bear S01E01" also returns "I Kill The Bear S01E01").
 */
export function buildSearchPlans(spec: AutoPlaySpec): SearchPlan[] {
  const title = spec.title.trim();
  if (!title) return [];
  if (spec.kind === "series") {
    const season = spec.season ?? 1;
    const episode = spec.episode ?? 1;
    const token = episodeToken(season, episode);
    const narrow = seriesRowFilter(title, season, episode);
    const relevance = (row: ResultRow) => showTitleTier(row.title, title);
    return [
      { query: `${title} ${token}`, cat: "tv", maxPages: 4, narrow, relevance },
      { query: `${title} ${token}`, cat: null, maxPages: 2, narrow, relevance },
      { query: title, cat: "tv", maxPages: 2, narrow, relevance },
    ];
  }
  const year = normalizeYear(spec.year);
  if (!year) {
    return [
      { query: title, cat: "movie" },
      { query: title, cat: null },
    ];
  }
  const wantYear = Number(year);
  const near = (row: ResultRow) => {
    const years = (row.title.match(YEAR_ANY_RX) ?? []).map(Number);
    return years.some((y) => Math.abs(y - wantYear) <= 1);
  };
  return [
    { query: `${title} ${year}`, cat: "movie" },
    { query: title, cat: "movie", prefer: near },
    { query: title, cat: null, prefer: near },
  ];
}

/** Relevance (if any) first, then quality, most seeders and largest release. */
export function rankCandidates(
  rows: ResultRow[],
  preferredQuality: string,
  relevance?: (row: ResultRow) => number,
): ResultRow[] {
  const seen = new Set<string>();
  const unique: ResultRow[] = [];
  for (const row of rows) {
    const key = row.id || `${row.title}|${row.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(row);
  }
  const seeded = unique.filter((r) => r.seeders > 0);
  const pool = seeded.length > 0 ? seeded : unique;
  let ranked = pool;
  if (preferredQuality.trim()) {
    const good = pool.filter((r) => matchesQuality(r.title, preferredQuality));
    if (good.length > 0) ranked = good;
  }
  const relevanceOf = relevance ?? (() => 0);
  return [...ranked].sort(
    (a, b) =>
      relevanceOf(a) - relevanceOf(b) ||
      b.seeders - a.seeders ||
      b.size_bytes - a.size_bytes,
  );
}

const JUNK_RX = /(^|[^a-z0-9])(sample|trailer|teaser|extra|extras|featurette|featurettes)([^a-z0-9]|$)/i;

/** Best video file without asking the user: the right episode, never a sample, largest first. */
export function pickVideoFile(
  files: FileEntry[],
  season?: number,
  episode?: number,
  releaseName = "",
): FileEntry | null {
  let videos = files.filter((f) => f.is_video && f.len > 0);
  if (videos.length === 0) return null;
  if (season !== undefined && episode !== undefined) {
    const rx = episodeRegex(season, episode);
    const matching = videos.filter((f) => rx.test(f.name) || rx.test(f.path));
    if (matching.length > 0) {
      videos = matching;
    } else {
      // Never fall back to a different episode: skip season packs whose files
      // carry no episode marker, and torrents that only list other episodes.
      const rangeRx = new RegExp(
        `\\bS0?${season}[ ._-]?E0?${episode}\\s*[-–—]\\s*(?:E)?0?\\d{1,3}\\b`,
        "i",
      );
      if (rangeRx.test(releaseName)) return null;
      const known = videos
        .map((f) => parseEpisode(f.name) ?? parseEpisode(f.path))
        .filter((ep): ep is { season: number; episode: number } => ep !== null);
      if (
        known.length > 0 &&
        known.every((ep) => ep.season !== season || ep.episode !== episode)
      ) {
        return null;
      }
    }
  }
  const clean = videos.filter((f) => !JUNK_RX.test(f.path) && !JUNK_RX.test(f.name));
  if (clean.length > 0) videos = clean;
  return [...videos].sort((a, b) => b.len - a.len)[0] ?? null;
}

export function autoLabel(spec: AutoPlaySpec): string {
  const title = spec.title.trim();
  if (spec.kind === "series") {
    return `${title} ${episodeToken(spec.season ?? 1, spec.episode ?? 1)}`;
  }
  const year = normalizeYear(spec.year);
  return year ? `${title} (${year})` : title;
}

// ---------------------------------------------------------------------------
// "Fortsätt titta" matching: link library titles to history entries
// ---------------------------------------------------------------------------

export function isUnfinishedHistory(item: HistoryItem): boolean {
  if (item.position <= 10) return false;
  if (item.duration > 0 && item.position >= item.duration - 20) return false;
  return true;
}

export function isFinishedHistory(item: HistoryItem): boolean {
  return item.position > 10 && item.duration > 0 && item.position >= item.duration - 20;
}

export function historyEpisode(item: HistoryItem): { season: number; episode: number } | null {
  for (const text of [item.release_title, item.torrent_name, item.file_name]) {
    const ep = parseEpisode(text || "");
    if (ep) return ep;
  }
  return null;
}

/** True when the history entry's release name starts with the library show title. */
export function historyMatchesShow(item: HistoryItem, showTitle: string): boolean {
  const { want, hasNonYearWord } = titleWords(showTitle);
  if (want.length === 0) return false;
  for (const text of [item.release_title, item.torrent_name]) {
    if (!text) continue;
    let have = headTokens(text);
    if (hasNonYearWord) have = trimTrailingYears(have, want.length);
    if (have.length === want.length && have.every((w, i) => w === want[i])) return true;
  }
  return false;
}

function newest(items: HistoryItem[]): HistoryItem | null {
  if (items.length === 0) return null;
  return items.reduce((best, item) => (item.updated_at > best.updated_at ? item : best), items[0]);
}

export function latestShowHistory(history: HistoryItem[], showTitle: string): HistoryItem | null {
  return newest(history.filter((item) => historyMatchesShow(item, showTitle)));
}

export function episodeHistory(
  history: HistoryItem[],
  showTitle: string,
  season: number,
  episode: number,
): HistoryItem | null {
  return newest(
    history.filter((item) => {
      if (!historyMatchesShow(item, showTitle)) return false;
      const ep = historyEpisode(item);
      return ep?.season === season && ep?.episode === episode;
    }),
  );
}

/** Next episode after the given one according to Cinemeta's season/episode list. */
export function nextEpisodeFromMeta(
  meta: CatalogMeta,
  season: number,
  episode: number,
): { season: number; episode: number } | null {
  const seasons = meta.seasons ?? [];
  const current = seasons.find((s) => s.season === season);
  if (current) {
    const next = current.episodes
      .map((e) => e.number)
      .filter((n) => n > episode)
      .sort((a, b) => a - b)[0];
    if (next !== undefined) return { season, episode: next };
  }
  const later = seasons.filter((s) => s.season > season).sort((a, b) => a.season - b.season);
  for (const s of later) {
    const first = s.episodes
      .map((e) => e.number)
      .sort((a, b) => a - b)[0];
    if (first !== undefined) return { season: s.season, episode: first };
  }
  return null;
}
