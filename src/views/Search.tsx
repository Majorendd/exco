import { useEffect, useMemo, useState } from "react";
import { api, errText } from "../lib/api";
import { fmtBytes } from "../lib/format";
import { matchesQuality } from "../lib/quality";
import type { ResultRow, SeasonPlan } from "../types";
import { ClapperIcon, PlayIcon, SearchIcon, WarningIcon } from "../components/icons";

interface Props {
  initialQuery: string;
  preferredQuality: string;
  onOpenSeason: (plan: SeasonPlan) => void;
  onPlayRow: (row: ResultRow) => void;
}

type Cat = "auto" | "movie" | "tv";

const CATS: { value: Cat; label: string }[] = [
  { value: "auto", label: "All" },
  { value: "movie", label: "Movies" },
  { value: "tv", label: "TV Shows" },
];

export function Search({ initialQuery, preferredQuality, onOpenSeason, onPlayRow }: Props) {
  const [queryInput, setQueryInput] = useState(initialQuery);
  const [cat, setCat] = useState<Cat>("auto");
  const [seasonInput, setSeasonInput] = useState("");
  const [searching, setSearching] = useState(false);
  const [seasonBusy, setSeasonBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState<ResultRow[] | null>(null);
  const [searchedFor, setSearchedFor] = useState("");

  async function runSearch(q: string, searchCat: Cat) {
    const trimmed = q.trim();
    if (!trimmed) return;
    setError(null);
    setSearching(true);
    setRows(null);
    try {
      const res = await api.search(trimmed, searchCat === "auto" ? null : searchCat, 1);
      setRows(res.results);
      setSearchedFor(trimmed);
    } catch (e) {
      setError(errText(e));
    } finally {
      setSearching(false);
    }
  }

  useEffect(() => {
    if (initialQuery) void runSearch(initialQuery, "auto");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function runSeason(q: string, seasonOverride?: string) {
    const trimmed = q.trim();
    if (!trimmed) return;
    const seasonText = (seasonOverride ?? seasonInput).trim();
    let season: number | null = null;
    if (seasonText && seasonText !== "__none__") {
      const parsed = Number.parseInt(seasonText.replace(/[^\d]/g, ""), 10);
      if (Number.isFinite(parsed) && parsed > 0) season = parsed;
    }
    setError(null);
    setSeasonBusy(true);
    try {
      const plan = await api.discoverSeason(trimmed, season, false);
      if (Object.keys(plan.episodes).length === 0 && plan.packs.length === 0) {
        throw new Error("No episodes or season packs were found for that search.");
      }
      onOpenSeason(plan);
    } catch (e) {
      setError(errText(e));
    } finally {
      setSeasonBusy(false);
    }
  }

  const sortedRows = useMemo(() => {
    if (!rows) return [];
    return [...rows].sort((a, b) => b.seeders - a.seeders || b.size_bytes - a.size_bytes);
  }, [rows]);

  const busy = searching || seasonBusy;

  return (
    <div className="search-view">
      <div className="page-head">
        <div className="page-kicker">
          <SearchIcon size={14} /> Search ext.to
        </div>
        <h1 className="page-title">Find a release</h1>
        <p className="page-sub">
          Search ext.to directly, or let one-click playback on the Library page pick the best
          release for you.
        </p>
      </div>

      <div className="search-controls">
        <form
          className="search-row"
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
            void runSearch(queryInput, cat);
          }}
        >
          <div className="search-field">
            <SearchIcon size={18} />
            <input
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
              placeholder="Search for a movie or TV show…"
              aria-label="Search query"
            />
          </div>
          <div className="segmented" role="group" aria-label="Category">
            {CATS.map((c) => (
              <button
                key={c.value}
                type="button"
                className={cat === c.value ? "active" : ""}
                onClick={() => setCat(c.value)}
              >
                {c.label}
              </button>
            ))}
          </div>
          <button className="btn primary" type="submit" disabled={busy || !queryInput.trim()}>
            {searching ? (
              <>
                <span className="spinner small" /> Searching…
              </>
            ) : (
              "Search"
            )}
          </button>
        </form>

        <div className="season-row">
          <span className="season-row-label">
            <ClapperIcon size={16} /> TV show? Map a whole season:
          </span>
          <input
            className="season-input"
            value={seasonInput}
            onChange={(e) => setSeasonInput(e.target.value)}
            placeholder="Season no. (e.g. 2)"
            inputMode="numeric"
            aria-label="Season number"
          />
          <button
            className="btn ghost"
            disabled={busy || !queryInput.trim()}
            onClick={() => void runSeason(queryInput)}
          >
            {seasonBusy ? "Mapping season…" : "Find season"}
          </button>
          {seasonBusy && (
            <span className="muted small">
              Searching ext.to and scanning episodes — this can take a moment…
            </span>
          )}
        </div>
      </div>

      {error && (
        <div className="error-box" role="alert">
          <WarningIcon size={18} />
          <span>{error}</span>
          <button className="btn small ghost" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {searching && (
        <div className="results">
          <div className="result-list">
            {Array.from({ length: 5 }).map((_, i) => (
              <div className="result-skeleton" key={i}>
                <div className="skel-line" />
                <div className="skel-line short" />
              </div>
            ))}
          </div>
        </div>
      )}

      {rows !== null && !searching && (
        <div className="results">
          <div className="results-head">
            <h2>
              Results for <span className="accent">“{searchedFor}”</span>
            </h2>
            <span className="muted small">
              {sortedRows.length} release{sortedRows.length === 1 ? "" : "s"}
            </span>
          </div>
          {sortedRows.length === 0 && (
            <div className="empty-card">
              <div className="empty-icon">
                <SearchIcon size={26} />
              </div>
              <p>No results on ext.to. Try a different spelling, or search for the show title plus season.</p>
            </div>
          )}
          <div className="result-list">
            {sortedRows.map((row) => {
              const good = matchesQuality(row.title, preferredQuality);
              return (
                <div className="result-row" key={`${row.id}-${row.title}`}>
                  <div className="result-main">
                    <div className="result-title">
                      <span>{row.title}</span>
                      {good && <span className="badge good">{preferredQuality}</span>}
                    </div>
                    <div className="result-meta">
                      <span className="seed" title="Seeders">
                        ▲ {row.seeders}
                      </span>
                      <span className="leech" title="Leechers">
                        ▼ {row.leechers}
                      </span>
                      <span>{row.size || (row.size_bytes ? fmtBytes(row.size_bytes) : "?")}</span>
                      <span>
                        {row.files} file{row.files === 1 ? "" : "s"}
                      </span>
                      {row.age && <span>{row.age}</span>}
                      {row.category && <span className="pill subtle">{row.category}</span>}
                    </div>
                  </div>
                  <div className="result-actions">
                    <button
                      className="btn primary"
                      disabled={busy}
                      onClick={() => {
                        setQueryInput(row.title);
                        onPlayRow(row);
                      }}
                    >
                      <PlayIcon size={14} /> Stream
                    </button>
                    <button
                      className="btn ghost"
                      disabled={busy}
                      onClick={() => {
                        setQueryInput(row.title);
                        void runSeason(row.title, seasonInput.trim() || "__none__");
                      }}
                      title="Find every episode of the show/season"
                    >
                      Season
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {rows === null && !searching && !error && (
        <div className="empty-card subtle">
          <div className="empty-icon">
            <ClapperIcon size={26} />
          </div>
          <p>
            Search for a movie or TV show above, or enter a season number to map every episode.
          </p>
        </div>
      )}
    </div>
  );
}
