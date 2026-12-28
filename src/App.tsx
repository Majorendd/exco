import { useCallback, useEffect, useState } from "react";
import "./App.css";
import { api, errText } from "./lib/api";
import { usePlayback } from "./lib/usePlayback";
import type { AutoPlaySpec } from "./lib/autoPick";
import type { ExcoConfig, HistoryItem, ResultRow, SeasonPlan } from "./types";
import { Home } from "./views/Home";
import { Search } from "./views/Search";
import { Season } from "./views/Season";
import { Player } from "./views/Player";
import { Settings } from "./views/Settings";
import { PopcornIcon, SearchIcon } from "./components/icons";

type View = "home" | "search" | "season" | "settings";

const FALLBACK_CONFIG: ExcoConfig = {
  langs: ["sv", "en"],
  translate_fallback: true,
  auto_subtitles: true,
  buffer_seconds: 45,
  stream_mode: "auto",
  mpv_path: "",
  preferred_quality: "",
  max_cache_gb: 0,
  os_api_key: "",
  os_user: "",
  os_password: "",
};

export default function App() {
  const [view, setView] = useState<View>("home");
  const [config, setConfig] = useState<ExcoConfig | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchNonce, setSearchNonce] = useState(0);
  const [seasonPlan, setSeasonPlan] = useState<SeasonPlan | null>(null);
  const [seasonReturn, setSeasonReturn] = useState<"home" | "search">("search");
  const [historyKey, setHistoryKey] = useState(0);
  const [topQuery, setTopQuery] = useState("");

  const bumpHistory = useCallback(() => setHistoryKey((k) => k + 1), []);
  const playback = usePlayback({
    preferredQuality: config?.preferred_quality ?? "",
    onClosed: bumpHistory,
  });
  const session = playback.session;

  useEffect(() => {
    api
      .getConfig()
      .then(setConfig)
      .catch((e) => {
        setLoadError(errText(e));
        setConfig(FALLBACK_CONFIG);
      });
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("player-active", !!session);
    return () => root.classList.remove("player-active");
  }, [session]);

  const goHome = useCallback(() => {
    setView("home");
    bumpHistory();
  }, [bumpHistory]);

  const goSearch = useCallback(
    (query?: string) => {
      if (query !== undefined) {
        setSearchQuery(query);
        setSearchNonce((n) => n + 1);
      } else if (view !== "search") {
        setSearchQuery("");
        setSearchNonce((n) => n + 1);
      }
      setView("search");
    },
    [view],
  );

  const goSettings = useCallback(() => {
    setView("settings");
  }, []);

  const openSeason = useCallback((plan: SeasonPlan, from: "home" | "search" = "search") => {
    setSeasonPlan(plan);
    setSeasonReturn(from);
    setView("season");
  }, []);

  const onAutoPlay = useCallback(
    (spec: AutoPlaySpec) => {
      void playback.autoPlay(spec);
    },
    [playback],
  );

  const onPlayRow = useCallback(
    (row: ResultRow) => {
      void playback.playRow(row);
    },
    [playback],
  );

  const onResumeHistory = useCallback(
    (item: HistoryItem) => {
      void playback.resumeHistory(item);
    },
    [playback],
  );

  if (!config) {
    return (
      <div className="app-loading">
        <div className="app-loading-brand">
          <span className="brand-mark big">
            <PopcornIcon size={30} />
          </span>
          <span className="brand-word big">
            exco<span className="dot">.</span>
          </span>
        </div>
        <span className="spinner" />
        <p className="app-loading-text">Loading your library…</p>
      </div>
    );
  }

  return (
    <>
      <div className={`app${session ? " app-hidden" : ""}`} aria-hidden={session ? true : undefined}>
        <header className="topbar">
          <button className="brand" onClick={goHome} title="Library">
            <span className="brand-mark">
              <PopcornIcon size={20} />
            </span>
            <span className="brand-word">
              exco<span className="dot">.</span>
            </span>
          </button>

          <nav className="nav" aria-label="Main navigation">
            <button className={view === "home" ? "active" : ""} onClick={goHome}>
              Library
            </button>
            <button
              className={view === "search" || view === "season" ? "active" : ""}
              onClick={() => goSearch()}
            >
              Search
            </button>
            <button
              className={view === "settings" ? "active" : ""}
              onClick={goSettings}
            >
              Settings
            </button>
          </nav>

          <form
            className="top-search"
            onSubmit={(e) => {
              e.preventDefault();
              const q = topQuery.trim();
              if (!q) return;
              setTopQuery("");
              goSearch(q);
            }}
            role="search"
          >
            <SearchIcon size={17} className="top-search-icon" />
            <input
              value={topQuery}
              onChange={(e) => setTopQuery(e.target.value)}
              placeholder="Search movies & TV shows on ext.to…"
              aria-label="Search ext.to"
            />
            <button className="top-search-btn" type="submit">
              Search
            </button>
          </form>
        </header>

        <main className="main">
          {loadError && (
            <div className="error-box">
              <span>Could not load settings: {loadError}</span>
            </div>
          )}

          {view === "home" && (
            <Home
              onSearch={(q) => goSearch(q)}
              onOpenSettings={goSettings}
              onOpenSeason={(plan) => openSeason(plan, "home")}
              onAutoPlay={onAutoPlay}
              onResumeHistory={onResumeHistory}
              refreshKey={historyKey}
            />
          )}

          {view === "search" && (
            <Search
              key={searchNonce}
              initialQuery={searchQuery}
              preferredQuality={config.preferred_quality}
              onOpenSeason={(plan) => openSeason(plan, "search")}
              onPlayRow={onPlayRow}
            />
          )}

          {view === "season" && seasonPlan && (
            <Season
              plan={seasonPlan}
              preferredQuality={config.preferred_quality}
              onBack={() => {
                if (seasonReturn === "home") {
                  bumpHistory();
                  setView("home");
                } else {
                  setView("search");
                }
              }}
              onPlayRow={onPlayRow}
            />
          )}

          {view === "settings" && <Settings config={config} onSaved={setConfig} />}
        </main>
      </div>

      {session && (
        <Player
          key={session.id}
          session={session}
          config={config}
          onClose={playback.close}
          onPick={playback.pickFile}
          onCancelPicker={playback.close}
          onSearchManual={(query) => {
            playback.close();
            goSearch(query);
          }}
          onOpenSettings={() => {
            playback.close();
            goSettings();
          }}
        />
      )}
    </>
  );
}
