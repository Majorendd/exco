import { useCallback, useEffect, useRef, useState } from "react";
import { api, errText } from "../lib/api";
import { fmtBytes } from "../lib/format";
import type { AppInfo, CacheInfo, ExcoConfig } from "../types";
import { CheckIcon, RefreshIcon, WarningIcon } from "../components/icons";

interface Props {
  config: ExcoConfig;
  onSaved: (cfg: ExcoConfig) => void;
}

const DEFAULT_LANGS = "sv, en";

function fmtWhen(unix: number): string {
  if (!unix) return "unknown";
  try {
    return new Date(unix * 1000).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    });
  } catch {
    return new Date(unix * 1000).toLocaleString();
  }
}

export function Settings({ config, onSaved }: Props) {
  const [langs, setLangs] = useState(config.langs.join(", "));
  const [translateFallback, setTranslateFallback] = useState(config.translate_fallback);
  const [autoSubtitles, setAutoSubtitles] = useState(config.auto_subtitles);
  const [bufferSeconds, setBufferSeconds] = useState(String(config.buffer_seconds));
  const [streamMode, setStreamMode] = useState(config.stream_mode);
  const [mpvPath, setMpvPath] = useState(config.mpv_path);
  const [preferredQuality, setPreferredQuality] = useState(config.preferred_quality);
  const [maxCacheGb, setMaxCacheGb] = useState(String(config.max_cache_gb));
  const [osApiKey, setOsApiKey] = useState(config.os_api_key);
  const [osUser, setOsUser] = useState(config.os_user);
  const [osPassword, setOsPassword] = useState(config.os_password);
  const [showSecrets, setShowSecrets] = useState(false);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // ---- Cache management -----------------------------------------------------
  const [cache, setCache] = useState<CacheInfo | null>(null);
  const [cacheBusy, setCacheBusy] = useState(false);
  const [cacheError, setCacheError] = useState<string | null>(null);
  const [cacheNote, setCacheNote] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"video" | "subs" | null>(null);
  const confirmTimer = useRef<number | null>(null);

  function loadInto(cfg: ExcoConfig) {
    setLangs(cfg.langs.join(", "));
    setTranslateFallback(cfg.translate_fallback);
    setAutoSubtitles(cfg.auto_subtitles);
    setBufferSeconds(String(cfg.buffer_seconds));
    setStreamMode(cfg.stream_mode);
    setMpvPath(cfg.mpv_path);
    setPreferredQuality(cfg.preferred_quality);
    setMaxCacheGb(String(cfg.max_cache_gb));
    setOsApiKey(cfg.os_api_key);
    setOsUser(cfg.os_user);
    setOsPassword(cfg.os_password);
  }

  const refreshCache = useCallback(async () => {
    try {
      const snapshot = await api.cacheInfo();
      setCache(snapshot);
      setCacheError(null);
    } catch (e) {
      setCacheError(errText(e));
    }
  }, []);

  const refreshInfo = useCallback(() => {
    api.appInfo().then(setInfo).catch(() => {});
  }, []);

  useEffect(() => {
    refreshInfo();
    void refreshCache();
  }, [refreshInfo, refreshCache]);

  useEffect(() => {
    return () => {
      if (confirmTimer.current !== null) window.clearTimeout(confirmTimer.current);
    };
  }, []);

  async function save() {
    setError(null);
    setSaved(false);
    const parsedBuffer = Number.parseFloat(bufferSeconds.replace(",", "."));
    const parsedCache = Number.parseFloat(maxCacheGb.replace(",", "."));
    if (!Number.isFinite(parsedBuffer)) {
      setError("Buffer size must be a number (seconds).");
      return;
    }
    if (!Number.isFinite(parsedCache) || parsedCache < 0) {
      setError("Max cache size must be 0 or greater (GB).");
      return;
    }
    const langList = langs
      .split(/[,\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    setSaving(true);
    try {
      const cfg = await api.setConfig({
        langs: langList.length > 0 ? langList : ["sv", "en"],
        translate_fallback: translateFallback,
        auto_subtitles: autoSubtitles,
        buffer_seconds: parsedBuffer,
        stream_mode: streamMode,
        mpv_path: mpvPath.trim(),
        preferred_quality: preferredQuality.trim(),
        max_cache_gb: parsedCache,
        os_api_key: osApiKey.trim(),
        os_user: osUser.trim(),
        os_password: osPassword,
      });
      onSaved(cfg);
      loadInto(cfg);
      setSaved(true);
      window.setTimeout(() => setSaved(false), 2500);
      refreshInfo();
      void refreshCache();
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  }

  async function reload() {
    setError(null);
    try {
      const cfg = await api.getConfig();
      onSaved(cfg);
      loadInto(cfg);
      setSaved(false);
    } catch (e) {
      setError(errText(e));
    }
  }

  function armConfirm(kind: "video" | "subs") {
    if (confirmTimer.current !== null) window.clearTimeout(confirmTimer.current);
    setConfirm(kind);
    confirmTimer.current = window.setTimeout(() => {
      confirmTimer.current = null;
      setConfirm(null);
    }, 5000);
  }

  async function clearCache(kind: "video" | "subs") {
    if (confirm !== kind) {
      armConfirm(kind);
      return;
    }
    if (confirmTimer.current !== null) window.clearTimeout(confirmTimer.current);
    confirmTimer.current = null;
    setConfirm(null);
    setCacheBusy(true);
    setCacheError(null);
    setCacheNote(null);
    try {
      const res = await api.clearCache(kind);
      const parts = [
        `Removed ${res.removed_entries} item${res.removed_entries === 1 ? "" : "s"} (${fmtBytes(res.removed_bytes)})`,
      ];
      if (res.kept_active > 0) parts.push(`${res.kept_active} active stream kept`);
      if (res.failed > 0) parts.push(`${res.failed} could not be removed (in use)`);
      setCacheNote(parts.join(" · ") + ".");
      await refreshCache();
      refreshInfo();
    } catch (e) {
      setCacheError(errText(e));
    } finally {
      setCacheBusy(false);
    }
  }

  async function removeEntry(name: string) {
    setCacheBusy(true);
    setCacheError(null);
    setCacheNote(null);
    try {
      const res = await api.removeCacheEntry(name);
      setCacheNote(`Removed ${res.name} (${fmtBytes(res.removed_bytes)}).`);
      await refreshCache();
      refreshInfo();
    } catch (e) {
      setCacheError(errText(e));
    } finally {
      setCacheBusy(false);
    }
  }

  const removable = cache?.entries.filter((e) => !e.active) ?? [];
  const removableBytes = removable.reduce((sum, e) => sum + e.size_bytes, 0);
  const hasSubs = (cache?.subs_bytes ?? 0) > 0 || (cache?.subs_entries ?? 0) > 0;

  const osAny = !!(osApiKey.trim() || osUser.trim() || osPassword);
  const osFormReady = !!(osApiKey.trim() && osUser.trim() && osPassword);
  const osPartial = osAny && !osFormReady;
  const osSaved =
    !!config.os_api_key.trim() && !!config.os_user.trim() && config.os_password !== "";
  const osFormMatchesSaved =
    osApiKey.trim() === config.os_api_key &&
    osUser.trim() === config.os_user &&
    osPassword === config.os_password;
  const osExternal = !osAny && !osSaved && !!info?.opensubtitles_configured;

  return (
    <div className="settings-view">
      <div className="page-head">
        <div className="page-kicker">Preferences</div>
        <h1 className="page-title">Settings</h1>
        <p className="page-sub">
          Saved to <code>~/.exco/config.json</code> — the same file extgrab reads for subtitles.
        </p>
      </div>

      <section className="settings-card">
        <h3>Subtitles</h3>
        <label className="field">
          <span>Languages in order of priority</span>
          <input
            value={langs}
            onChange={(e) => setLangs(e.target.value)}
            placeholder={DEFAULT_LANGS}
          />
          <span className="muted small">
            ISO codes separated by commas, e.g. <code>sv, en</code>. The first language that is
            found is selected automatically.
          </span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={autoSubtitles}
            onChange={(e) => setAutoSubtitles(e.target.checked)}
          />
          <span>Fetch subtitles automatically when a stream starts</span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={translateFallback}
            onChange={(e) => setTranslateFallback(e.target.checked)}
          />
          <span>
            Machine-translate English subtitles when the preferred language is missing
          </span>
        </label>

        <div className="subsection">
          <div className="subsection-head">
            <div>
              <h4>OpenSubtitles</h4>
              <p className="muted small">
                Optional. Adds hash-exact and title-based subtitle matches before subtitlecat and
                machine translation. A free API key and account are available at
                opensubtitles.com — leave empty to use extgrab&apos;s own configuration.
              </p>
            </div>
            <label className="check inline">
              <input
                type="checkbox"
                checked={showSecrets}
                onChange={(e) => setShowSecrets(e.target.checked)}
              />
              <span>Show keys</span>
            </label>
          </div>
          <div className="field-row">
            <label className="field">
              <span>API key</span>
              <input
                type={showSecrets ? "text" : "password"}
                value={osApiKey}
                onChange={(e) => setOsApiKey(e.target.value)}
                placeholder="Consumer API key"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <label className="field">
              <span>Username</span>
              <input
                type="text"
                value={osUser}
                onChange={(e) => setOsUser(e.target.value)}
                placeholder="OpenSubtitles username"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <label className="field">
              <span>Password</span>
              <input
                type={showSecrets ? "text" : "password"}
                value={osPassword}
                onChange={(e) => setOsPassword(e.target.value)}
                placeholder="OpenSubtitles password"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
          </div>
          {osFormReady ? (
            <div className="os-status ok">
              <CheckIcon size={14} />{" "}
              {osFormMatchesSaved
                ? "OpenSubtitles lookups enabled."
                : "OpenSubtitles lookups enabled — save to apply."}
            </div>
          ) : osPartial ? (
            <div className="os-status warn">
              <WarningIcon size={14} /> Fill in the API key, username and password (all three are
              needed to download subtitles).
            </div>
          ) : osSaved ? (
            <div className="os-status warn">
              <WarningIcon size={14} /> OpenSubtitles will be turned off when you save.
            </div>
          ) : osExternal ? (
            <div className="os-status ok">
              <CheckIcon size={14} /> Using extgrab&apos;s own OpenSubtitles configuration.
            </div>
          ) : (
            <div className="os-status">
              Not configured — subtitlecat and machine translation are used.
            </div>
          )}
        </div>
      </section>

      <section className="settings-card">
        <h3>Playback</h3>
        <label className="field">
          <span>Player</span>
          <select value={streamMode} onChange={(e) => setStreamMode(e.target.value)}>
            <option value="auto">Automatic — built-in player (embedded mpv, all formats)</option>
            <option value="webview">
              Built-in HTML5 video (limited formats — falls back to the embedded player on errors)
            </option>
            <option value="mpv">External mpv window (still controlled from exco)</option>
          </select>
          <span className="muted small">
            The built-in player streams inside the app window and is overlaid with playback
            controls, subtitles and audio track selection. The external mpv window is playable on
            its own but remains connected to exco for status, pause, seek and subtitles.
          </span>
        </label>
        <label className="field">
          <span>Buffer before download pauses (seconds)</span>
          <input
            type="number"
            min={5}
            max={900}
            step={5}
            value={bufferSeconds}
            onChange={(e) => setBufferSeconds(e.target.value)}
          />
          <span className="muted small">
            The torrent pauses when the buffer ahead of playback exceeds this and resumes when it
            drops below half, or when the player is waiting. That way the whole file is never
            downloaded unnecessarily.
          </span>
        </label>
        <label className="field">
          <span>Preferred quality (highlighted in search results)</span>
          <input
            value={preferredQuality}
            onChange={(e) => setPreferredQuality(e.target.value)}
            placeholder="e.g. 1080p"
          />
        </label>
        <label className="field">
          <span>Path to mpv.exe (optional)</span>
          <input
            value={mpvPath}
            onChange={(e) => setMpvPath(e.target.value)}
            placeholder="Empty = search automatically (PATH, exco\bin\mpv.exe)"
          />
          <span className="muted small">
            Required for MKV/HEVC/AC3 content. Download mpv for Windows and place{" "}
            <code>mpv.exe</code> in <code>exco\bin</code> or enter the path here.
            {info && (
              <>
                {" "}
                Status: {info.mpv_found ? `found (${info.mpv})` : "not found"}.
              </>
            )}
          </span>
        </label>
      </section>

      <section className="settings-card">
        <h3>Storage</h3>
        <label className="field">
          <span>Max cache size in GB (0 = never clean up automatically)</span>
          <input
            type="number"
            min={0}
            step={1}
            value={maxCacheGb}
            onChange={(e) => setMaxCacheGb(e.target.value)}
          />
          <span className="muted small">
            When a stream is stopped (or immediately when you save a lower limit), the oldest
            torrent folders in the cache are removed if the limit is exceeded. Active streams are
            never touched.
            {info && (
              <>
                {" "}
                The cache is {fmtBytes(info.cache_bytes)} in <code>{info.cache_dir}</code>.
              </>
            )}
          </span>
        </label>

        <div className="cache-panel">
          <div className="cache-head">
            <div>
              <div className="cache-title">Cache on disk</div>
              <div className="cache-summary">
                {cache
                  ? `${fmtBytes(cache.total_bytes)} in ${cache.entries.length} video item${
                      cache.entries.length === 1 ? "" : "s"
                    } · ${fmtBytes(cache.subs_bytes)} subtitles (${cache.subs_files} file${
                      cache.subs_files === 1 ? "" : "s"
                    })`
                  : "Reading cache…"}
              </div>
            </div>
            <div className="cache-head-actions">
              <button
                className="btn ghost small"
                onClick={() => void refreshCache()}
                disabled={cacheBusy}
                aria-label="Refresh cache listing"
              >
                <RefreshIcon size={14} /> Refresh
              </button>
              <button
                className={`btn ${confirm === "video" ? "danger" : "ghost"} small`}
                onClick={() => void clearCache("video")}
                disabled={cacheBusy || removable.length === 0}
                aria-label="Clear video cache"
              >
                {confirm === "video"
                  ? `Click again to remove ${fmtBytes(removableBytes)}`
                  : "Clear video cache"}
              </button>
              <button
                className={`btn ${confirm === "subs" ? "danger" : "ghost"} small`}
                onClick={() => void clearCache("subs")}
                disabled={cacheBusy || !hasSubs}
                aria-label="Clear subtitle cache"
              >
                {confirm === "subs"
                  ? `Click again to clear ${fmtBytes(cache?.subs_bytes ?? 0)}`
                  : "Clear subtitle cache"}
              </button>
            </div>
          </div>
          {cacheNote && (
            <div className="cache-note">
              <CheckIcon size={14} /> {cacheNote}
            </div>
          )}
          {cacheError && <div className="panel-error">{cacheError}</div>}
          {cache && cache.entries.length > 0 ? (
            <ul className="cache-list">
              {cache.entries.map((e) => (
                <li key={e.name} className={e.active ? "is-active" : ""}>
                  <div className="cache-item-main">
                    <span className="cache-name" title={e.name}>
                      {e.name}
                    </span>
                    <span className="cache-meta">
                      {fmtBytes(e.size_bytes)} · {e.files} file{e.files === 1 ? "" : "s"} ·{" "}
                      {fmtWhen(e.modified)}
                    </span>
                  </div>
                  {e.active ? (
                    <span className="badge live">Streaming</span>
                  ) : (
                    <button
                      className="btn ghost small danger-text"
                      onClick={() => void removeEntry(e.name)}
                      disabled={cacheBusy}
                      aria-label={`Remove ${e.name}`}
                    >
                      Remove
                    </button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small cache-empty">
              No cached videos. While a stream plays its pieces are stored in{" "}
              <code>{cache?.cache_dir ?? "~/.exco/cache"}</code> and stay here until you remove
              them.
            </p>
          )}
        </div>
      </section>

      {error && (
        <div className="error-box" role="alert">
          <WarningIcon size={18} />
          <span>{error}</span>
        </div>
      )}

      <div className="settings-actions">
        <button className="btn primary" onClick={() => void save()} disabled={saving}>
          {saving ? "Saving…" : "Save settings"}
        </button>
        <button className="btn ghost" onClick={() => void reload()} disabled={saving}>
          Discard changes
        </button>
        {saved && (
          <span className="saved-note">
            <CheckIcon size={15} /> Saved
          </span>
        )}
      </div>

      {info && (
        <section className="settings-card info-card">
          <h3>About exco</h3>
          <dl className="info-grid">
            <dt>Version</dt>
            <dd>{info.version}</dd>
            <dt>Home folder</dt>
            <dd>
              <code>{info.home}</code>
            </dd>
            <dt>Subtitle cache</dt>
            <dd>
              <code>{info.subs_dir}</code>
            </dd>
            <dt>Python</dt>
            <dd>
              <code>{info.python}</code>
              {!info.sidecar_script_exists && (
                <span className="warn"> — sidecar script missing: {info.sidecar_script}</span>
              )}
            </dd>
            <dt>extgrab</dt>
            <dd>
              {info.extgrab_dir ? (
                <code>{info.extgrab_dir}</code>
              ) : (
                <span className="warn">not found</span>
              )}
            </dd>
            <dt>ffprobe</dt>
            <dd>
              {info.ffprobe ? (
                <code>{info.ffprobe}</code>
              ) : (
                <span className="warn">not found — duration/OSHash are skipped</span>
              )}
            </dd>
            <dt>OpenSubtitles</dt>
            <dd>
              {info.opensubtitles_configured ? (
                "configured"
              ) : (
                <span className="warn">not configured — optional</span>
              )}
            </dd>
          </dl>
          <p className="muted small">
            exco is a technical experiment. Streaming copyrighted material without permission is
            illegal in most countries.
          </p>
        </section>
      )}
    </div>
  );
}
