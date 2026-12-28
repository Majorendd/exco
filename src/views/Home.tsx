import { useEffect, useRef, useState, type CSSProperties } from "react";
import { api, errText } from "../lib/api";
import {
  episodeHistory,
  historyEpisode,
  isFinishedHistory,
  isUnfinishedHistory,
  latestShowHistory,
  nextEpisodeFromMeta,
  type AutoPlaySpec,
} from "../lib/autoPick";
import { fmtBytes, fmtDate, fmtDuration } from "../lib/format";
import type { AppInfo, CatalogItem, HistoryItem, SeasonPlan } from "../types";
import { CatalogDetail } from "../components/CatalogDetail";
import {
  CloseIcon,
  InfoIcon,
  PlayIcon,
  RefreshIcon,
  SearchIcon,
  StarIcon,
} from "../components/icons";

interface Props {
  onSearch: (query: string) => void;
  onOpenSettings: () => void;
  onOpenSeason: (plan: SeasonPlan) => void;
  onAutoPlay: (spec: AutoPlaySpec) => void;
  onResumeHistory: (item: HistoryItem) => void;
  refreshKey: number;
}

type Kind = "movie" | "series";
type ListKind = "top" | "imdbRating" | "year";

const GENRES: Record<Kind, string[]> = {
  movie: [
    "Action",
    "Adventure",
    "Animation",
    "Biography",
    "Comedy",
    "Crime",
    "Documentary",
    "Drama",
    "Family",
    "Fantasy",
    "History",
    "Horror",
    "Mystery",
    "Romance",
    "Sci-Fi",
    "Sport",
    "Thriller",
    "War",
    "Western",
  ],
  series: [
    "Action",
    "Adventure",
    "Animation",
    "Biography",
    "Comedy",
    "Crime",
    "Documentary",
    "Drama",
    "Family",
    "Fantasy",
    "History",
    "Horror",
    "Mystery",
    "Romance",
    "Sci-Fi",
    "Sport",
    "Thriller",
    "War",
    "Western",
    "Reality-TV",
    "Talk-Show",
    "Game-Show",
  ],
};

const YEARS = Array.from({ length: 12 }, (_, i) => String(new Date().getFullYear() - i));

function hashHue(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) % 360;
  return h;
}

function historyStyle(id: string): CSSProperties {
  const hue = hashHue(id);
  const hue2 = (hue + 55) % 360;
  return {
    background: `radial-gradient(120% 130% at 16% 10%, hsl(${hue} 72% 44% / 0.85), transparent 56%), linear-gradient(135deg, hsl(${hue} 52% 24%), hsl(${hue2} 60% 10%))`,
  };
}

export function Home({
  onSearch,
  onOpenSettings,
  onOpenSeason,
  onAutoPlay,
  onResumeHistory,
  refreshKey,
}: Props) {
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const [kind, setKind] = useState<Kind>("movie");
  const [list, setList] = useState<ListKind>("top");
  const [genre, setGenre] = useState("");
  const [year, setYear] = useState(YEARS[0]);
  const [filter, setFilter] = useState("");
  const [appliedFilter, setAppliedFilter] = useState("");
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [stale, setStale] = useState(false);
  const [catError, setCatError] = useState<string | null>(null);
  const [reload, setReload] = useState({ n: 0, refresh: false });
  const [detail, setDetail] = useState<CatalogItem | null>(null);
  const reqSeq = useRef(0);

  useEffect(() => {
    api.getHistory().then(setHistory).catch(() => {});
    api.appInfo().then(setInfo).catch(() => {});
  }, [refreshKey]);

  // Debounce the in-library title filter.
  useEffect(() => {
    const t = window.setTimeout(() => setAppliedFilter(filter.trim()), 450);
    return () => window.clearTimeout(t);
  }, [filter]);

  // Fetch the first page whenever tab, list, genre, year or filter changes.
  useEffect(() => {
    const seq = ++reqSeq.current;
    const isSearch = appliedFilter.length > 0;
    setLoading(true);
    setCatError(null);
    setStale(false);
    setHasMore(false);
    api
      .getCatalog({
        kind,
        list: isSearch ? "top" : list,
        genre: isSearch || list === "year" ? "" : genre,
        year: list === "year" ? year : "",
        search: isSearch ? appliedFilter : "",
        skip: 0,
        refresh: reload.refresh,
      })
      .then((res) => {
        if (seq !== reqSeq.current) return;
        setItems(res.items);
        setHasMore(res.has_more && !isSearch);
        setStale(res.stale);
      })
      .catch((e) => {
        if (seq !== reqSeq.current) return;
        setItems([]);
        setCatError(errText(e));
      })
      .finally(() => {
        if (seq === reqSeq.current) setLoading(false);
      });
  }, [kind, list, genre, year, appliedFilter, reload]);

  async function loadMore() {
    if (loadingMore || loading) return;
    const seq = reqSeq.current;
    const isSearch = appliedFilter.length > 0;
    setLoadingMore(true);
    try {
      const res = await api.getCatalog({
        kind,
        list: isSearch ? "top" : list,
        genre: isSearch || list === "year" ? "" : genre,
        year: list === "year" ? year : "",
        search: isSearch ? appliedFilter : "",
        skip: items.length,
        refresh: false,
      });
      if (seq !== reqSeq.current) return;
      setItems((prev) => {
        const seen = new Set(prev.map((it) => it.id));
        return [...prev, ...res.items.filter((it) => !seen.has(it.id))];
      });
      setHasMore(res.has_more && !isSearch);
    } catch (e) {
      if (seq === reqSeq.current) setCatError(errText(e));
    } finally {
      if (seq === reqSeq.current) setLoadingMore(false);
    }
  }

  function changeKind(next: Kind) {
    if (next === kind) return;
    setKind(next);
    setGenre("");
    setFilter("");
    setAppliedFilter("");
  }

  async function removeItem(id: string) {
    setHistoryError(null);
    try {
      await api.removeHistory(id);
      setHistory((prev) => prev.filter((h) => h.id !== id));
    } catch (e) {
      setHistoryError(errText(e));
    }
  }

  // --- One-click play -------------------------------------------------------

  function startMovie(name: string, yearText?: string) {
    onAutoPlay({ kind: "movie", title: name, year: yearText });
  }

  function startEpisode(
    name: string,
    yearText: string | undefined,
    season: number,
    episode: number,
  ) {
    onAutoPlay({ kind: "series", title: name, year: yearText, season, episode });
  }

  /** Explicit episode choice: resume that episode if unfinished, otherwise auto-play it. */
  function playEpisode(
    name: string,
    yearText: string | undefined,
    season: number,
    episode: number,
  ) {
    const seen = episodeHistory(history, name, season, episode);
    if (seen && isUnfinishedHistory(seen)) {
      onResumeHistory(seen);
      return;
    }
    startEpisode(name, yearText, season, episode);
  }

  /** Series poster click: resume/continue from history, otherwise start with S01E01. */
  async function playSeries(item: CatalogItem) {
    const latest = latestShowHistory(history, item.name);
    if (latest) {
      if (isUnfinishedHistory(latest)) {
        onResumeHistory(latest);
        return;
      }
      if (isFinishedHistory(latest)) {
        const ep = historyEpisode(latest);
        if (ep) {
          let next: { season: number; episode: number } | null = {
            season: ep.season,
            episode: ep.episode + 1,
          };
          try {
            const meta = await api.getCatalogMeta(item.kind, item.id);
            next = nextEpisodeFromMeta(meta, ep.season, ep.episode);
          } catch {
            // Keep the guessed next episode when the catalog is unreachable.
          }
          if (next) startEpisode(item.name, item.year, next.season, next.episode);
          else startEpisode(item.name, item.year, 1, 1);
          return;
        }
      }
    }
    startEpisode(item.name, item.year, 1, 1);
  }

  function playItem(item: CatalogItem) {
    if (item.kind === "series") void playSeries(item);
    else startMovie(item.name, item.year);
  }

  const isSearch = appliedFilter.length > 0;
  const hasFilters = genre !== "" || list === "year";
  const hero = !isSearch ? items[0] ?? null : null;
  const heroBackground = hero?.background
    ? hero.background.replace("/background/medium/", "/background/large/")
    : "";

  return (
    <div className="home">
      {historyError && (
        <div className="error-box" role="alert">
          <span>{historyError}</span>
          <button className="btn small ghost" onClick={() => setHistoryError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {info && !info.mpv_found && (
        <div className="notice">
          mpv was not found. The built-in player handles MP4/WebM, while MKV/HEVC and most HD
          releases need mpv —{" "}
          <button className="link" onClick={onOpenSettings}>
            set the mpv.exe path in Settings
          </button>
          .
        </div>
      )}

      {/* Featured hero ------------------------------------------------------- */}
      {hero && !loading && !catError && (
        <section
          className={`hero${heroBackground ? " has-bg" : ""}`}
          style={
            heroBackground
              ? {
                  backgroundImage: `linear-gradient(90deg, rgba(8, 8, 13, 0.97) 0%, rgba(8, 8, 13, 0.82) 34%, rgba(8, 8, 13, 0.22) 66%, rgba(8, 8, 13, 0.4) 100%), linear-gradient(0deg, #0b0b11 1%, rgba(11, 11, 17, 0) 42%), url("${heroBackground}")`,
                }
              : undefined
          }
        >
          <div className="hero-content">
            <div className="hero-kicker">
              <span className="hero-kind">{hero.kind === "series" ? "Series" : "Movie"}</span>
              {hero.rating && (
                <span className="hero-rating">
                  <StarIcon size={13} /> {hero.rating}
                </span>
              )}
              {hero.year && <span>{hero.year}</span>}
              {hero.runtime && <span>{hero.runtime}</span>}
            </div>
            <h1 className="hero-title">{hero.name}</h1>
            {hero.genres.length > 0 && (
              <div className="hero-genres">
                {hero.genres.slice(0, 4).map((g) => (
                  <span className="genre-pill" key={g}>
                    {g}
                  </span>
                ))}
              </div>
            )}
            {hero.description && <p className="hero-desc">{hero.description}</p>}
            <div className="hero-actions">
              <button className="btn primary large" onClick={() => playItem(hero)}>
                <PlayIcon size={18} /> Play
              </button>
              <button className="btn glass large" onClick={() => setDetail(hero)}>
                <InfoIcon size={18} /> Details
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Continue watching ---------------------------------------------------- */}
      {history.length > 0 && (
        <section className="section continue-section">
          <div className="section-head">
            <h2>Continue watching</h2>
            <span className="section-count">{history.length} in history</span>
          </div>
          <div className="history-row">
            {history.map((item) => {
              const pct =
                item.duration > 0 ? Math.min(100, (item.position / item.duration) * 100) : 0;
              const title = item.release_title || item.torrent_name || item.file_name;
              const ext = item.file_name.split(".").pop()?.toUpperCase() || "";
              return (
                <article className="history-card" key={item.id}>
                  <button
                    className="history-thumb"
                    style={historyStyle(item.id)}
                    onClick={() => onResumeHistory(item)}
                    title={`Resume ${title}`}
                  >
                    <span className="history-thumb-ext">{ext}</span>
                    <span className="history-thumb-title">{title}</span>
                    <span className="history-play" aria-hidden="true">
                      <PlayIcon size={20} />
                    </span>
                    {pct > 0 && (
                      <span className="history-bar">
                        <span style={{ width: `${pct}%` }} />
                      </span>
                    )}
                  </button>
                  <div className="history-body">
                    <div className="history-title" title={title}>
                      {title}
                    </div>
                    <div className="history-meta">
                      <span>
                        {item.position > 10
                          ? `${fmtDuration(item.position)}${
                              item.duration > 0 ? ` / ${fmtDuration(item.duration)}` : ""
                            }`
                          : "New"}
                      </span>
                      <span>
                        {fmtBytes(item.file_len)} · {fmtDate(item.updated_at)}
                      </span>
                    </div>
                  </div>
                  <button
                    className="history-remove"
                    onClick={() => void removeItem(item.id)}
                    title="Remove from history"
                    aria-label={`Remove ${title} from history`}
                  >
                    <CloseIcon size={14} />
                  </button>
                </article>
              );
            })}
          </div>
        </section>
      )}

      {/* Library -------------------------------------------------------------- */}
      <section className="section library-section">
        <div className="library-head">
          <div className="lib-tabs" role="tablist" aria-label="Type">
            <button
              role="tab"
              aria-selected={kind === "movie"}
              className={kind === "movie" ? "active" : ""}
              onClick={() => changeKind("movie")}
            >
              Movies
            </button>
            <button
              role="tab"
              aria-selected={kind === "series"}
              className={kind === "series" ? "active" : ""}
              onClick={() => changeKind("series")}
            >
              TV Shows
            </button>
          </div>
          <div className="lib-filters">
            {!isSearch && (
              <label className="lib-select">
                <span>Show</span>
                <select
                  value={list}
                  onChange={(e) => setList(e.target.value as ListKind)}
                  aria-label="List"
                >
                  <option value="top">Popular now</option>
                  <option value="imdbRating">Top rated</option>
                  <option value="year">Newest {year}</option>
                </select>
              </label>
            )}
            {!isSearch && list !== "year" && (
              <label className="lib-select">
                <span>Genre</span>
                <select
                  value={genre}
                  onChange={(e) => setGenre(e.target.value)}
                  aria-label="Genre"
                >
                  <option value="">All genres</option>
                  {GENRES[kind].map((g) => (
                    <option key={g} value={g}>
                      {g}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {!isSearch && list === "year" && (
              <label className="lib-select">
                <span>Year</span>
                <select value={year} onChange={(e) => setYear(e.target.value)} aria-label="Year">
                  {YEARS.map((y) => (
                    <option key={y} value={y}>
                      {y}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="lib-search">
              <SearchIcon size={15} />
              <input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder={kind === "movie" ? "Filter movies…" : "Filter TV shows…"}
                aria-label="Filter titles"
              />
              {filter && (
                <button
                  className="lib-clear"
                  onClick={() => setFilter("")}
                  title="Clear filter"
                  aria-label="Clear filter"
                >
                  <CloseIcon size={14} />
                </button>
              )}
            </div>
            <button
              className="btn ghost small"
              onClick={() => setReload((r) => ({ n: r.n + 1, refresh: true }))}
              disabled={loading}
              title="Fetch a fresh list from the catalog service"
            >
              <RefreshIcon size={15} /> Refresh
            </button>
          </div>
        </div>

        <p className="lib-note">
          {isSearch
            ? `Library results for “${appliedFilter}” — click a poster to play instantly, or the info button for details and episodes.`
            : "Click a poster to play instantly — the best release is picked for you. Use the info button for details and episodes."}
        </p>

        {stale && !catError && (
          <div className="notice small">
            Couldn't reach the catalog service — showing a saved list.
          </div>
        )}
        {catError && (
          <div className="error-box" role="alert">
            <span>{catError}</span>
            <button
              className="btn small ghost"
              onClick={() => setReload((r) => ({ n: r.n + 1, refresh: false }))}
            >
              Try again
            </button>
          </div>
        )}

        {loading ? (
          <div className="poster-grid" aria-busy="true">
            {Array.from({ length: 12 }).map((_, i) => (
              <div className="poster-skeleton" key={i}>
                <div className="poster-img-skel" />
                <div className="skel-line" />
                <div className="skel-line short" />
              </div>
            ))}
          </div>
        ) : items.length === 0 && !catError ? (
          <div className="empty-card">
            <p>No titles found. Try another genre or search.</p>
            {hasFilters && (
              <button
                className="btn small"
                onClick={() => {
                  setGenre("");
                  setList("top");
                }}
              >
                Show popular again
              </button>
            )}
          </div>
        ) : (
          <>
            <div className="poster-grid">
              {items.map((item) => (
                <div className="poster-card-wrap" key={item.id}>
                  <button
                    className="poster-card"
                    onClick={() => playItem(item)}
                    title={`${item.name}${item.year ? ` (${item.year})` : ""} — play instantly`}
                  >
                    <div className="poster-img">
                      <span className="poster-fallback">{(item.name || "?").slice(0, 1)}</span>
                      {item.poster && (
                        <img
                          src={item.poster}
                          alt=""
                          loading="lazy"
                          onError={(e) => {
                            e.currentTarget.style.visibility = "hidden";
                          }}
                        />
                      )}
                      <div className="poster-overlay">
                        <span className="poster-play" aria-hidden="true">
                          <PlayIcon size={24} />
                        </span>
                        <span className="poster-play-label">Play now</span>
                      </div>
                      {item.rating && (
                        <span className="poster-rating">
                          <StarIcon size={11} /> {item.rating}
                        </span>
                      )}
                    </div>
                    <div className="poster-title" title={item.name}>
                      {item.name}
                    </div>
                    <div className="poster-sub">
                      {[item.year, item.genres[0]].filter(Boolean).join(" · ")}
                    </div>
                  </button>
                  <button
                    className="poster-info"
                    onClick={() => setDetail(item)}
                    title="Show details and episodes"
                    aria-label={`Show details for ${item.name}`}
                  >
                    <InfoIcon size={15} />
                  </button>
                </div>
              ))}
            </div>
            {hasMore && (
              <div className="load-more">
                <button className="btn" onClick={() => void loadMore()} disabled={loadingMore}>
                  {loadingMore ? "Loading…" : "Show more"}
                </button>
              </div>
            )}
          </>
        )}
      </section>

      {detail && (
        <CatalogDetail
          item={detail}
          onClose={() => setDetail(null)}
          onSearch={(q) => {
            setDetail(null);
            onSearch(q);
          }}
          onOpenSeason={(plan) => {
            setDetail(null);
            onOpenSeason(plan);
          }}
          onPlayMovie={(name, yearText) => {
            setDetail(null);
            startMovie(name, yearText);
          }}
          onPlayEpisode={(name, yearText, season, episode) => {
            setDetail(null);
            playEpisode(name, yearText, season, episode);
          }}
        />
      )}
    </div>
  );
}
