import { useEffect, useState } from "react";
import { api, errText } from "../lib/api";
import type { CatalogItem, CatalogMeta, SeasonPlan } from "../types";
import {
  CloseIcon,
  PlayIcon,
  SearchIcon,
  StarIcon,
  WarningIcon,
} from "./icons";

interface Props {
  item: CatalogItem;
  onClose: () => void;
  onSearch: (query: string) => void;
  onOpenSeason: (plan: SeasonPlan) => void;
  /** Play the movie automatically (the best release is picked for you). */
  onPlayMovie: (name: string, year?: string) => void;
  /** Play the episode automatically (the best release is picked for you). */
  onPlayEpisode: (name: string, year: string | undefined, season: number, episode: number) => void;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

function pick(...values: (string | undefined)[]): string {
  for (const v of values) {
    if (v && v.trim() && v.trim() !== "undefined" && v.trim() !== "null") return v.trim();
  }
  return "";
}

export function CatalogDetail({
  item,
  onClose,
  onSearch,
  onOpenSeason,
  onPlayMovie,
  onPlayEpisode,
}: Props) {
  const [meta, setMeta] = useState<CatalogMeta | null>(null);
  const [metaBusy, setMetaBusy] = useState(true);
  const [season, setSeason] = useState<number | null>(null);
  const [seasonBusy, setSeasonBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Fetch full metadata for both movies and series: catalog search hits often
  // lack descriptions, ratings and cast.
  useEffect(() => {
    let cancelled = false;
    setMeta(null);
    setMetaBusy(true);
    setError(null);
    setSeason(null);
    api
      .getCatalogMeta(item.kind, item.id)
      .then((m) => {
        if (cancelled) return;
        setMeta(m);
        if (m.seasons.length > 0) setSeason(m.seasons[m.seasons.length - 1].season);
      })
      .catch((e) => {
        if (!cancelled) setError(errText(e));
      })
      .finally(() => {
        if (!cancelled) setMetaBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [item.kind, item.id]);

  const m = meta?.item;
  const name = pick(m?.name, item.name);
  const poster = pick(m?.poster, item.poster);
  const background = pick(m?.background, item.background);
  const year = pick(m?.year, item.year);
  const runtime = pick(m?.runtime, item.runtime);
  const rating = pick(m?.rating, item.rating);
  const description = pick(m?.description, item.description);
  const genres = m?.genres && m.genres.length > 0 ? m.genres : item.genres;
  const backdrop = background ? background.replace("/background/medium/", "/background/large/") : "";
  const yearShort = year.replace(/[–-].*$/, "").trim();
  const movieQuery = `${name} ${yearShort}`.trim();
  const seasons = meta?.seasons ?? [];
  const activeSeason = seasons.find((s) => s.season === season) ?? seasons[0];
  const cast = meta?.cast ?? [];

  async function discoverSeason() {
    if (!activeSeason) return;
    setError(null);
    setSeasonBusy(true);
    try {
      const plan = await api.discoverSeason(name, activeSeason.season, false);
      if (Object.keys(plan.episodes).length === 0 && plan.packs.length === 0) {
        throw new Error(
          `No episodes or season packs were found for season ${activeSeason.season} on ext.to.`,
        );
      }
      onOpenSeason(plan);
    } catch (e) {
      setError(errText(e));
    } finally {
      setSeasonBusy(false);
    }
  }

  return (
    <div className="modal-backdrop cat-backdrop" onClick={onClose}>
      <div
        className="cat-modal"
        role="dialog"
        aria-modal="true"
        aria-label={name}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="cat-hero"
          style={
            backdrop
              ? {
                  backgroundImage: `linear-gradient(180deg, rgba(8, 8, 13, 0.15) 0%, rgba(12, 12, 18, 0.86) 70%, #0c0c12 100%), url("${backdrop}")`,
                }
              : undefined
          }
        >
          <button className="cat-close icon-btn" onClick={onClose} aria-label="Close" title="Close (Esc)">
            <CloseIcon size={20} />
          </button>
          <div className="cat-hero-body">
            {poster && (
              <img
                className="cat-poster"
                src={poster}
                alt=""
                onError={(e) => {
                  e.currentTarget.style.display = "none";
                }}
              />
            )}
            <div className="cat-info">
              <div className="cat-kicker">
                <span className="cat-kind">{item.kind === "movie" ? "Movie" : "TV Show"}</span>
                {year && <span>{year}</span>}
                {runtime && <span>{runtime}</span>}
              </div>
              <h2>{name}</h2>
              <div className="cat-meta">
                {rating && (
                  <span className="cat-rating">
                    <StarIcon size={13} /> {rating}
                  </span>
                )}
                {genres.map((g) => (
                  <span className="pill subtle" key={g}>
                    {g}
                  </span>
                ))}
                {metaBusy && <span className="spinner small" aria-label="Loading details" />}
              </div>
              {description && <p className="cat-desc">{description}</p>}
              {cast.length > 0 && (
                <p className="muted small cat-cast">Starring: {cast.slice(0, 6).join(", ")}</p>
              )}
              {item.kind === "movie" ? (
                <div className="cat-actions">
                  <button
                    className="btn primary large"
                    onClick={() => onPlayMovie(name, yearShort || undefined)}
                    title="Searches ext.to, picks the best release and starts playing automatically"
                  >
                    <PlayIcon size={17} /> Play now
                  </button>
                  <button className="btn ghost" onClick={() => onSearch(movieQuery)}>
                    <SearchIcon size={15} /> Browse releases
                  </button>
                  <span className="muted small">
                    Picks the best release for “{movieQuery}” automatically
                  </span>
                </div>
              ) : (
                <div className="cat-actions">
                  <button
                    className="btn primary large"
                    disabled={!activeSeason || seasonBusy || metaBusy}
                    onClick={() => void discoverSeason()}
                  >
                    {seasonBusy ? (
                      <>
                        <span className="spinner small" /> Mapping season…
                      </>
                    ) : (
                      <>
                        <SearchIcon size={16} /> Find Season {activeSeason?.season ?? ""} releases
                      </>
                    )}
                  </button>
                  <button className="btn ghost" onClick={() => onSearch(name)}>
                    <SearchIcon size={15} /> Browse the show
                  </button>
                  <span className="muted small">
                    Click an episode below to play it right away
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>

        {item.kind === "series" && (
          <div className="cat-episodes">
            {metaBusy && (
              <div className="busy-line">
                <span className="spinner small" /> Loading seasons…
              </div>
            )}
            {!metaBusy && seasons.length > 0 && (
              <>
                <div className="cat-seasons">
                  {seasons.map((s) => (
                    <button
                      key={s.season}
                      className={`season-pill ${s.season === activeSeason?.season ? "active" : ""}`}
                      onClick={() => setSeason(s.season)}
                    >
                      Season {s.season}
                    </button>
                  ))}
                </div>
                {seasonBusy && (
                  <div className="busy-line">
                    <span className="spinner small" /> Scanning ext.to for episodes — this can take
                    a moment…
                  </div>
                )}
                <div className="cat-episode-list">
                  {activeSeason?.episodes.map((ep) => (
                    <button
                      className="cat-episode"
                      key={ep.number}
                      onClick={() =>
                        onPlayEpisode(
                          name,
                          yearShort || undefined,
                          activeSeason.season,
                          ep.number,
                        )
                      }
                      title="Plays the episode automatically — the best release is picked for you"
                    >
                      <span className="cat-ep-num">
                        S{pad2(activeSeason.season)}E{pad2(ep.number)}
                      </span>
                      <span className="cat-ep-name">{ep.name || `Episode ${ep.number}`}</span>
                      <span className="muted small cat-ep-date">{ep.released}</span>
                      <span className="cat-ep-go">
                        <PlayIcon size={14} /> Play
                      </span>
                    </button>
                  ))}
                </div>
              </>
            )}
            {!metaBusy && seasons.length === 0 && !error && (
              <p className="muted small">
                No episode list was found. Use “Browse the show” to look up the season on ext.to.
              </p>
            )}
            {error && (
              <div className="error-box" role="alert">
                <WarningIcon size={18} />
                <span>{error}</span>
              </div>
            )}
          </div>
        )}
        {item.kind === "movie" && error && (
          <div className="cat-episodes">
            <p className="muted small">Could not load details: {error}</p>
          </div>
        )}
      </div>
    </div>
  );
}
