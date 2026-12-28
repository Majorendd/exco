import { useMemo, useState } from "react";
import { fmtBytes } from "../lib/format";
import { matchesQuality } from "../lib/quality";
import type { ResultRow, SeasonPlan } from "../types";
import { BackIcon, ClapperIcon, PlayIcon, WarningIcon } from "../components/icons";

interface Props {
  plan: SeasonPlan;
  preferredQuality: string;
  onBack: () => void;
  onPlayRow: (row: ResultRow) => void;
}

function epLabel(key: string): string {
  const n = Number.parseInt(key, 10);
  if (!Number.isFinite(n)) return key;
  return `Episode ${String(n).padStart(2, "0")}`;
}

export function Season({ plan, preferredQuality, onBack, onPlayRow }: Props) {
  const [hideLowSeed, setHideLowSeed] = useState(false);

  const episodes = useMemo(() => {
    const entries = Object.entries(plan.episodes).sort(
      (a, b) => Number(a[0]) - Number(b[0]) || a[0].localeCompare(b[0]),
    );
    return entries.map(([key, rows]) => ({
      key,
      rows: [...rows].sort(
        (a, b) =>
          Number(matchesQuality(b.title, preferredQuality)) -
            Number(matchesQuality(a.title, preferredQuality)) ||
          b.seeders - a.seeders ||
          b.size_bytes - a.size_bytes,
      ),
    }));
  }, [plan, preferredQuality]);

  const packs = useMemo(
    () => [...plan.packs].sort((a, b) => b.seeders - a.seeders || b.size_bytes - a.size_bytes),
    [plan.packs],
  );

  function renderRow(row: ResultRow) {
    return (
      <div className="result-row compact" key={`${row.id}-${row.title}`}>
        <div className="result-main">
          <div className="result-title">
            <span>{row.title}</span>
            {matchesQuality(row.title, preferredQuality) && (
              <span className="badge good">{preferredQuality}</span>
            )}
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
          </div>
        </div>
        <div className="result-actions">
          <button className="btn primary" onClick={() => onPlayRow(row)}>
            <PlayIcon size={14} /> Stream
          </button>
        </div>
      </div>
    );
  }

  const visibleEpisodes = episodes
    .map((ep) => ({
      ...ep,
      shown: hideLowSeed ? ep.rows.filter((r) => r.seeders > 0) : ep.rows,
    }))
    .filter((ep) => ep.shown.length > 0);

  return (
    <div className="season-view">
      <div className="season-head">
        <button className="btn ghost" onClick={onBack}>
          <BackIcon size={16} /> Back
        </button>
        <div className="season-title">
          <div className="page-kicker">
            <ClapperIcon size={14} /> Season browser
          </div>
          <h2>
            {plan.title || plan.query}
            {plan.season > 0 ? ` — Season ${plan.season}` : ""}
          </h2>
          <p className="muted small">
            {visibleEpisodes.length} episode{visibleEpisodes.length === 1 ? "" : "s"} ·{" "}
            {packs.length} season pack{packs.length === 1 ? "" : "s"}
            {plan.show_url ? " · source: ext.to" : ""}
          </p>
        </div>
        <label className="check muted small">
          <input
            type="checkbox"
            checked={hideLowSeed}
            onChange={(e) => setHideLowSeed(e.target.checked)}
          />
          Hide zero-seeders
        </label>
      </div>

      {packs.length > 0 && (
        <section className="season-section">
          <h3>Season packs</h3>
          <p className="muted small">
            The whole season in one torrent — handy if you want to stream several episodes in a row.
          </p>
          <div className="result-list">{packs.map(renderRow)}</div>
        </section>
      )}

      {visibleEpisodes.length > 0 && (
        <section className="season-section">
          <h3>Episodes</h3>
          <div className="episode-list">
            {visibleEpisodes.map((ep, i) => (
              <details className="episode" key={ep.key} open={visibleEpisodes.length <= 3 || i === 0}>
                <summary>
                  <span className="episode-name">{epLabel(ep.key)}</span>
                  <span className="muted small">
                    {ep.shown.length} release{ep.shown.length === 1 ? "" : "s"}
                  </span>
                </summary>
                <div className="result-list">{ep.shown.map(renderRow)}</div>
              </details>
            ))}
          </div>
        </section>
      )}

      {visibleEpisodes.length === 0 && packs.length === 0 && (
        <div className="empty-card">
          <div className="empty-icon">
            <WarningIcon size={26} />
          </div>
          <p>No episodes or season packs were found. Try searching for the show title again.</p>
        </div>
      )}
    </div>
  );
}
