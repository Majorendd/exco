import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, errText } from "../lib/api";
import { fmtBytes, fmtDuration, fmtSpeed, langLabel, sourceLabel } from "../lib/format";
import type { PlaySession } from "../lib/usePlayback";
import type { ExcoConfig, MpvState, MpvTrack, StreamStats, SubtitleMatch } from "../types";
import { FilePicker } from "../components/FilePicker";
import {
  AudioIcon,
  CheckIcon,
  ChevronLeftIcon,
  ExternalIcon,
  FullscreenExitIcon,
  FullscreenIcon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
  SeekBackIcon,
  SeekForwardIcon,
  SubtitlesIcon,
  VolumeIcon,
  VolumeMuteIcon,
  WarningIcon,
} from "../components/icons";

type Engine = "embedded" | "webview" | "external";

interface Props {
  session: PlaySession;
  config: ExcoConfig;
  onClose: () => void;
  onPick: (fileIndex: number) => void;
  onCancelPicker: () => void;
  onSearchManual: (query: string) => void;
  onOpenSettings: () => void;
}

function pickLang(matches: Record<string, SubtitleMatch>, preferred: string[]): string | null {
  for (const lang of preferred) {
    if (matches[lang]) return lang;
  }
  const keys = Object.keys(matches);
  return keys.length > 0 ? keys[0] : null;
}

function bufferedAheadOf(v: HTMLVideoElement): number {
  const t = v.currentTime;
  const buffered = v.buffered;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= t + 0.5 && buffered.end(i) >= t) {
      return Math.max(0, buffered.end(i) - t);
    }
  }
  return 0;
}

function trackLabel(t: MpvTrack): string {
  const parts: string[] = [];
  if (t.title) parts.push(t.title);
  else if (t.lang) parts.push(langLabel(t.lang));
  if (t.codec) parts.push(t.codec.toUpperCase());
  if (t.channels === 1) parts.push("Mono");
  else if (t.channels === 2) parts.push("Stereo");
  else if (t.channels >= 6) parts.push(`${t.channels} channels`);
  if (t.external) parts.push("External");
  return parts.join(" · ") || `Track ${t.id}`;
}

function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

export function Player({
  session,
  config,
  onClose,
  onPick,
  onCancelPicker,
  onSearchManual,
  onOpenSettings,
}: Props) {
  const stream = session.stream;
  const streamId = stream?.stream_id ?? null;
  const startTime = session.startTime;

  const preferredEngine: Engine =
    config.stream_mode === "webview"
      ? "webview"
      : config.stream_mode === "mpv"
        ? "external"
        : "embedded";
  const [engine, setEngine] = useState<Engine>(preferredEngine);

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  /**
   * Playback position to resume from after an engine error ("Try again" /
   * switching engine). Reset whenever a new stream or start position arrives.
   */
  const resumePosRef = useRef(0);

  // ---- Engine state -------------------------------------------------------
  const [mpvState, setMpvState] = useState<MpvState | null>(null);
  const mpvStateRef = useRef<MpvState | null>(null);
  mpvStateRef.current = mpvState;
  const [mpvStarted, setMpvStarted] = useState(false);
  const [mpvError, setMpvError] = useState<string | null>(null);
  const [embeddedLive, setEmbeddedLive] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const [webReady, setWebReady] = useState(false);
  const [webError, setWebError] = useState<string | null>(null);
  const [, setWebTick] = useState(0);
  const [stageBox, setStageBox] = useState({ w: 0, h: 0 });
  const [videoDim, setVideoDim] = useState({ w: 0, h: 0 });
  const [stats, setStats] = useState<StreamStats | null>(null);

  // ---- Subtitles ----------------------------------------------------------
  const [matches, setMatches] = useState<Record<string, SubtitleMatch>>({});
  const [missing, setMissing] = useState<string[]>([]);
  const [subsBusy, setSubsBusy] = useState(false);
  const [subsDone, setSubsDone] = useState(false);
  const [subsRev, setSubsRev] = useState(0);
  const [subError, setSubError] = useState<string | null>(null);
  const [subNotice, setSubNotice] = useState<string | null>(null);
  const [activeLang, setActiveLang] = useState<string | null>(null);
  const appliedSubRef = useRef("");

  // ---- External mpv -------------------------------------------------------
  const [extNote, setExtNote] = useState<string | null>(null);
  const [extBusy, setExtBusy] = useState(false);
  const [extError, setExtError] = useState<string | null>(null);
  const extLaunched = useRef(false);

  // ---- Chrome / UI --------------------------------------------------------
  const [uiVisible, setUiVisible] = useState(true);
  const hideTimer = useRef<number | null>(null);
  const [panel, setPanel] = useState<"subs" | "audio" | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [dragTime, setDragTime] = useState<number | null>(null);
  const draggingRef = useRef(false);
  const clickTimer = useRef<number | null>(null);
  const [audioError, setAudioError] = useState<string | null>(null);

  // ---- Subtitles loading --------------------------------------------------
  const loadSubs = useCallback(
    async (refresh: boolean) => {
      if (streamId === null) return;
      setSubsBusy(true);
      setSubError(null);
      try {
        const res = await api.findSubtitles(streamId, refresh);
        setMatches(res.matches);
        setMissing(res.missing);
        setSubsRev((n) => n + 1);
        setActiveLang((prev) => {
          if (prev && res.matches[prev]) return prev;
          return pickLang(res.matches, config.langs);
        });
      } catch (e) {
        setSubError(errText(e));
      } finally {
        setSubsBusy(false);
        setSubsDone(true);
      }
    },
    [streamId, config.langs],
  );

  useEffect(() => {
    if (streamId === null) return;
    setSubsDone(false);
    setMatches({});
    setMissing([]);
    setSubsRev(0);
    setActiveLang(null);
    setSubError(null);
    setSubNotice(null);
    if (config.auto_subtitles) {
      void loadSubs(false);
    } else {
      setSubsDone(true);
      setMissing(config.langs);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [streamId]);

  const activeMatch = activeLang ? matches[activeLang] ?? null : null;

  const orderedLangs = useMemo(() => {
    const list = [...config.langs];
    for (const k of Object.keys(matches)) {
      if (!list.includes(k)) list.push(k);
    }
    return list;
  }, [config.langs, matches]);

  // WebVTT blob URL for the HTML5 <video> engine.
  const vttUrl = useMemo(() => {
    if (engine !== "webview" || !activeMatch) return null;
    return URL.createObjectURL(new Blob([activeMatch.vtt], { type: "text/vtt" }));
  }, [engine, activeMatch]);

  useEffect(() => {
    return () => {
      if (vttUrl) URL.revokeObjectURL(vttUrl);
    };
  }, [vttUrl]);

  useEffect(() => {
    if (engine !== "webview") return;
    const v = videoRef.current;
    if (!v || !vttUrl) return;
    const t = window.setTimeout(() => {
      for (let i = 0; i < v.textTracks.length; i++) {
        v.textTracks[i].mode = "showing";
      }
    }, 80);
    return () => window.clearTimeout(t);
  }, [vttUrl, engine]);

  // A new stream or start position begins at its own resume point. Retrying
  // after an error bumps `retryKey` only, so `resumePosRef` survives that.
  useEffect(() => {
    resumePosRef.current = 0;
  }, [streamId, startTime]);

  // ---- Embedded mpv layout -------------------------------------------------
  const sendLayout = useCallback((visible: boolean) => {
    const el = stageRef.current;
    if (!el) return Promise.resolve();
    const rect = el.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    return api
      .mpvLayout(
        Math.round(rect.left * dpr),
        Math.round(rect.top * dpr),
        Math.round(rect.width * dpr),
        Math.round(rect.height * dpr),
        visible,
      )
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (engine !== "embedded" || !stream) return;
    let last = "";
    const push = () => {
      const el = stageRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const key = `${Math.round(rect.width * dpr)}x${Math.round(rect.height * dpr)}@${rect.left},${rect.top},${dpr}`;
      if (key === last) return;
      last = key;
      void sendLayout(true);
    };
    push();
    const ro = new ResizeObserver(push);
    if (stageRef.current) ro.observe(stageRef.current);
    window.addEventListener("resize", push);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", push);
    };
  }, [engine, stream, sendLayout, retryKey]);

  // ---- Embedded mpv open + poll --------------------------------------------
  useEffect(() => {
    if (engine !== "embedded" || !stream) return;
    let cancelled = false;
    let opened = false;
    let lastReport = 0;
    setMpvError(null);
    setMpvState(null);
    setMpvStarted(false);
    setStats(null);
    setSubNotice(null);
    appliedSubRef.current = "";

    const report = (st: MpvState) => {
      const now = performance.now();
      if (now - lastReport < 1500) return;
      lastReport = now;
      const waiting = st.paused_for_cache || (!st.file_loaded && st.active);
      api
        .reportPlayback(stream.stream_id, st.time_pos, st.cache_duration, waiting, st.duration)
        .then((s) => {
          if (!cancelled) setStats(s);
        })
        .catch(() => {});
    };

    (async () => {
      try {
        await sendLayout(true);
        if (cancelled) return;
        const openAt = resumePosRef.current > 0 ? resumePosRef.current : startTime;
        await api.mpvOpen(stream.stream_id, openAt);
        if (cancelled) return;
        opened = true;
        setEmbeddedLive(true);
      } catch (e) {
        if (cancelled) return;
        setMpvError(errText(e));
      }
    })();

    const timer = window.setInterval(async () => {
      if (cancelled || !opened) return;
      try {
        const st = await api.mpvState();
        if (cancelled || !st) return;
        setMpvState(st);
        if (st.error) setMpvError(st.error);
        // Playback has really begun once the clock advances (or the file has
        // already reached its end). Keep the overlay hidden from then on, even
        // if mpv reports `file-loaded=false` again at EOF or while re-buffering.
        if (st.time_pos > 0.05 || st.eof_reached) setMpvStarted(true);
        report(st);
      } catch {
        // Transient IPC hiccup; the next tick retries.
      }
    }, 280);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      setEmbeddedLive(false);
      appliedSubRef.current = "";
      void sendLayout(false);
      api.mpvClose().catch(() => {});
    };
  }, [engine, stream, startTime, sendLayout, retryKey]);

  // ---- Apply subtitle selection to mpv (embedded or external window) -------
  // The external mpv window is controlled over the same IPC pipe, so switching
  // language works there too (the initial subtitle is passed on launch).
  const extMpvReady =
    engine === "external" &&
    !!mpvState &&
    (mpvState.file_loaded || mpvState.time_pos > 0.05 || mpvState.eof_reached);
  const mpvLive =
    engine === "embedded" ? embeddedLive : extMpvReady && !mpvState?.error;
  useEffect(() => {
    if ((engine !== "embedded" && engine !== "external") || !stream || !mpvLive || !subsDone) return;
    const key = `${activeLang ?? "off"}|${subsRev}`;
    if (appliedSubRef.current === key) return;
    appliedSubRef.current = key;
    setSubNotice(null);
    api.mpvSetSubtitle(stream.stream_id, activeLang).catch((e) => setSubNotice(errText(e)));
  }, [engine, stream, mpvLive, subsDone, activeLang, subsRev]);

  // ---- WebView engine: ticker + playback reports ---------------------------
  useEffect(() => {
    if (engine !== "webview" || !stream) return;
    setWebReady(false);
    setWebError(null);
    setVideoDim({ w: 0, h: 0 });
    const measure = () => {
      const el = stageRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const w = Math.round(r.width);
      const h = Math.round(r.height);
      setStageBox((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    if (stageRef.current) ro.observe(stageRef.current);
    window.addEventListener("resize", measure);
    const t = window.setInterval(() => setWebTick((n) => (n + 1) % 100000), 250);
    // Some containers or codecs cannot be decoded by WebView2; in that case
    // the <video> element may never load metadata and may not fire `error`
    // either. Fail after a grace period so the user can switch to the embedded
    // player instead of waiting on the loading screen forever.
    const loadTimeout = window.setTimeout(() => {
      const v = videoRef.current;
      if (!v || v.readyState >= 1) return;
      setWebError(
        (prev) =>
          prev ??
          "The built-in player could not start this file (unsupported format or codec). Use the embedded player instead.",
      );
    }, 30000);
    return () => {
      window.clearInterval(t);
      window.clearTimeout(loadTimeout);
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [engine, stream, retryKey]);

  // Fit the <video> element to the actual picture instead of letterboxing
  // inside a full-stage element: WebView2 draws native WebVTT cues at the
  // bottom of the *element*, so this keeps subtitles inside the picture
  // (above the letterbox bars) just like the embedded player.
  const webVideoBox = useMemo(() => {
    if (engine !== "webview" || videoDim.w <= 0 || videoDim.h <= 0 || stageBox.w <= 0 || stageBox.h <= 0) {
      return null;
    }
    const scale = Math.min(stageBox.w / videoDim.w, stageBox.h / videoDim.h);
    const width = Math.max(1, Math.min(stageBox.w, Math.round(videoDim.w * scale)));
    const height = Math.max(1, Math.min(stageBox.h, Math.round(videoDim.h * scale)));
    return {
      left: Math.round((stageBox.w - width) / 2),
      top: Math.round((stageBox.h - height) / 2),
      right: "auto" as const,
      bottom: "auto" as const,
      width,
      height,
    };
  }, [engine, videoDim, stageBox]);

  useEffect(() => {
    if (engine !== "webview" || !stream) return;
    let cancelled = false;
    const tick = async () => {
      const v = videoRef.current;
      if (!v || cancelled) return;
      const dur = Number.isFinite(v.duration) ? v.duration : 0;
      const waiting = !v.paused && !v.ended && v.readyState < 3;
      try {
        const s = await api.reportPlayback(
          stream.stream_id,
          v.currentTime || 0,
          bufferedAheadOf(v),
          waiting,
          dur,
        );
        if (!cancelled) setStats(s);
      } catch {
        // Ignore transient errors; the next tick retries.
      }
    };
    const timer = window.setInterval(() => void tick(), 1500);
    void tick();
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [engine, stream]);

  // ---- External mpv engine: stats + IPC state / buffer control -------------
  useEffect(() => {
    if (engine !== "external" || !stream) return;
    let cancelled = false;
    let lastReport = 0;
    const tickStats = async () => {
      try {
        const s = await api.streamStats(stream.stream_id);
        if (!cancelled) setStats(s);
      } catch {
        // Ignore transient errors.
      }
    };
    const timer = window.setInterval(() => void tickStats(), 2000);
    void tickStats();
    const report = (st: MpvState) => {
      const now = performance.now();
      if (now - lastReport < 1200) return;
      lastReport = now;
      const waiting = st.paused_for_cache || (!st.file_loaded && st.active);
      api
        .reportPlayback(stream.stream_id, st.time_pos, st.cache_duration, waiting, st.duration)
        .then((s) => {
          if (!cancelled) setStats(s);
        })
        .catch(() => {});
    };
    const stateTimer = window.setInterval(async () => {
      if (cancelled) return;
      try {
        const st = await api.mpvState();
        if (cancelled) return;
        setMpvState(st);
        if (st && st.active && !st.error) report(st);
        // Remember where a crashed/closed mpv window was so relaunching can
        // resume from that spot instead of the beginning.
        if (st && st.error && st.time_pos > 1) resumePosRef.current = st.time_pos;
      } catch {
        // The player may be starting or closing; the next tick retries.
      }
    }, 600);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.clearInterval(stateTimer);
    };
  }, [engine, stream]);

  // Closing the external player from the app (back, settings, unmount) also
  // closes the mpv window that is now attached over IPC.
  useEffect(() => {
    if (engine !== "external" || !stream) return;
    return () => {
      api.mpvClose().catch(() => {});
    };
  }, [engine, stream]);

  const launchExternal = useCallback(async () => {
    if (!stream) return;
    setExtBusy(true);
    setExtError(null);
    // Relaunching resumes from where the current mpv window is (or where a
    // previous crash/close left off) instead of jumping back to the start.
    const live = mpvStateRef.current;
    const livePos = live && !live.error && live.time_pos > 0.5 ? live.time_pos : 0;
    const at = livePos > 0 ? livePos : resumePosRef.current > 0 ? resumePosRef.current : startTime;
    resumePosRef.current = at;
    try {
      const res = await api.openInMpv(stream.stream_id, activeLang, at);
      // The initial subtitle is already passed to mpv on launch, so the
      // auto-apply effect does not need to attach it a second time.
      appliedSubRef.current = `${activeLang ?? "off"}|${subsRev}`;
      setExtNote(`mpv launched${res.subtitle ? " with subtitles" : ""}`);
    } catch (e) {
      setExtError(errText(e));
    } finally {
      setExtBusy(false);
    }
  }, [stream, activeLang, startTime, subsRev]);

  useEffect(() => {
    if (engine !== "external" || !stream || !subsDone || extLaunched.current) return;
    extLaunched.current = true;
    void launchExternal();
  }, [engine, stream, subsDone, launchExternal]);

  // ---- Unified player view model -------------------------------------------
  const webVideo = engine === "webview" ? videoRef.current : null;
  let webBufferedEnd = 0;
  if (webVideo) {
    const t = webVideo.currentTime;
    const buffered = webVideo.buffered;
    for (let i = 0; i < buffered.length; i++) {
      if (buffered.start(i) <= t + 0.5 && buffered.end(i) >= t) {
        webBufferedEnd = buffered.end(i);
        break;
      }
    }
  }

  const mpvReady = engine === "embedded" && mpvStarted;
  const mpvViewLoaded = engine === "embedded" ? mpvReady : engine === "external" ? extMpvReady : false;

  const view =
    engine === "embedded" || engine === "external"
      ? {
          time: mpvState?.time_pos ?? 0,
          duration: mpvState?.duration ?? 0,
          paused: mpvState?.pause ?? false,
          buffering: !!mpvState && mpvState.paused_for_cache,
          loaded: mpvViewLoaded,
          volume: Math.round(mpvState?.volume ?? 100),
          muted: mpvState?.mute ?? false,
          ended: !!mpvState?.eof_reached,
          seeking: mpvState?.seeking ?? false,
          bufferEnd: (mpvState?.time_pos ?? 0) + Math.max(0, mpvState?.cache_duration ?? 0),
        }
      : engine === "webview" && webVideo
        ? {
            time: webVideo.currentTime || 0,
            duration: Number.isFinite(webVideo.duration) ? webVideo.duration : 0,
            paused: webVideo.paused,
            buffering: !webVideo.paused && !webVideo.ended && webVideo.readyState < 3,
            loaded: webReady,
            volume: Math.round((webVideo.muted ? 0 : webVideo.volume) * 100),
            muted: webVideo.muted,
            ended: webVideo.ended,
            seeking: webVideo.seeking,
            bufferEnd: webBufferedEnd,
          }
        : {
            time: 0,
            duration: 0,
            paused: true,
            buffering: false,
            loaded: mpvViewLoaded,
            volume: 100,
            muted: false,
            ended: false,
            seeking: false,
            bufferEnd: 0,
          };

  const viewRef = useRef(view);
  viewRef.current = view;

  const engineError = engine === "embedded" ? mpvError : engine === "webview" ? webError : null;
  const anyError = stream ? engineError : session.error;
  const loading =
    !!stream &&
    (engine === "embedded"
      ? !mpvReady && !mpvError
      : engine === "webview"
        ? !webReady && !webError
        : false);
  const showPicker = !!session.picker;
  const playing = !!stream && view.loaded && !view.paused && !view.ended && !loading;
  const lockUi =
    !stream ||
    loading ||
    !!anyError ||
    showPicker ||
    panel !== null ||
    dragTime !== null ||
    !playing ||
    view.ended;
  // The transparent click layer toggles playback / fullscreen on the video
  // area. It stays active while paused as well (as long as no overlay/menu is
  // up) so a click on the picture resumes playback.
  const clickable =
    !!stream &&
    (engine === "embedded" || engine === "webview") &&
    !loading &&
    !anyError &&
    !showPicker &&
    panel === null &&
    dragTime === null &&
    !view.ended;

  // ---- UI auto-hide ---------------------------------------------------------
  const clearHide = useCallback(() => {
    if (hideTimer.current !== null) {
      window.clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  }, []);
  const holdUi = useCallback(() => {
    clearHide();
    setUiVisible(true);
  }, [clearHide]);
  const wake = useCallback(() => {
    setUiVisible(true);
    clearHide();
    hideTimer.current = window.setTimeout(() => {
      hideTimer.current = null;
      setUiVisible(false);
    }, 3200);
  }, [clearHide]);

  useEffect(() => {
    if (lockUi) {
      holdUi();
      return;
    }
    wake();
    return clearHide;
  }, [lockUi, wake, holdUi, clearHide]);

  // ---- Transport actions ----------------------------------------------------
  const togglePlay = useCallback(() => {
    if (!stream) return;
    const v = viewRef.current;
    if (engine === "webview") {
      const el = videoRef.current;
      if (!el) return;
      if (el.paused) void el.play().catch(() => {});
      else el.pause();
      return;
    }
    if (engine === "embedded" || engine === "external") {
      if (v.ended) {
        api
          .mpvSeek(0)
          .then(() => api.mpvSetPause(false))
          .catch(() => {});
        return;
      }
      void api.mpvSetPause(!v.paused).catch(() => {});
    }
  }, [engine, stream]);

  const seekTo = useCallback(
    (target: number) => {
      if (!stream) return;
      const v = viewRef.current;
      const max = v.duration > 0 ? Math.max(0, v.duration - 0.5) : target;
      const t = Math.max(0, Math.min(max, target));
      if (engine === "webview") {
        const el = videoRef.current;
        if (el) el.currentTime = t;
      } else if (engine === "embedded" || engine === "external") {
        void api.mpvSeek(t).catch(() => {});
      }
    },
    [engine, stream],
  );

  const seekBy = useCallback(
    (delta: number) => {
      seekTo(viewRef.current.time + delta);
    },
    [seekTo],
  );

  const setVolume = useCallback(
    (vol: number) => {
      const value = Math.max(0, Math.min(100, Math.round(vol)));
      if (engine === "webview") {
        const el = videoRef.current;
        if (!el) return;
        el.volume = value / 100;
        if (value > 0 && el.muted) el.muted = false;
      } else if (engine === "embedded" || engine === "external") {
        if (viewRef.current.muted && value > 0) void api.mpvSetMute(false).catch(() => {});
        void api.mpvSetVolume(value).catch(() => {});
      }
    },
    [engine],
  );

  const toggleMute = useCallback(() => {
    const muted = viewRef.current.muted;
    if (engine === "webview") {
      const el = videoRef.current;
      if (el) el.muted = !el.muted;
    } else if (engine === "embedded" || engine === "external") {
      void api.mpvSetMute(!muted).catch(() => {});
    }
  }, [engine]);

  const replay = useCallback(() => {
    if (engine === "webview") {
      const el = videoRef.current;
      if (!el) return;
      el.currentTime = 0;
      void el.play().catch(() => {});
    } else if (engine === "embedded" || engine === "external") {
      api
        .mpvSeek(0)
        .then(() => api.mpvSetPause(false))
        .catch(() => {});
    }
  }, [engine]);

  const toggleFullscreen = useCallback(() => {
    const win = getCurrentWindow();
    void win
      .isFullscreen()
      .then((fs) => win.setFullscreen(!fs).then(() => setIsFullscreen(!fs)))
      .catch(() => {});
  }, []);

  useEffect(() => {
    const win = getCurrentWindow();
    const sync = () => {
      void win
        .isFullscreen()
        .then(setIsFullscreen)
        .catch(() => {});
    };
    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, []);

  useEffect(() => {
    return () => {
      const win = getCurrentWindow();
      void win
        .isFullscreen()
        .then((fs) => {
          if (fs) return win.setFullscreen(false);
          return undefined;
        })
        .catch(() => {});
    };
  }, []);

  const handleBack = useCallback(() => {
    const v = viewRef.current;
    if (stream && engine !== "external" && v.time > 0) {
      void api
        .reportPlayback(
          stream.stream_id,
          v.time,
          Math.max(0, v.bufferEnd - v.time),
          false,
          v.duration,
        )
        .catch(() => {});
    }
    onClose();
  }, [stream, engine, onClose]);

  const selectSubtitle = useCallback((lang: string | null) => {
    setActiveLang(lang);
    setSubNotice(null);
  }, []);

  const selectAudio = useCallback((trackId: number) => {
    setAudioError(null);
    void api.mpvSetAudio(trackId).catch((e) => setAudioError(errText(e)));
  }, []);

  const handleStageClick = useCallback(() => {
    if (clickTimer.current !== null) return;
    clickTimer.current = window.setTimeout(() => {
      clickTimer.current = null;
      togglePlay();
    }, 180);
  }, [togglePlay]);

  const handleStageDoubleClick = useCallback(() => {
    if (clickTimer.current !== null) {
      window.clearTimeout(clickTimer.current);
      clickTimer.current = null;
    }
    toggleFullscreen();
  }, [toggleFullscreen]);

  useEffect(() => {
    return () => {
      if (clickTimer.current !== null) window.clearTimeout(clickTimer.current);
    };
  }, []);

  // ---- Keyboard shortcuts ---------------------------------------------------
  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyHandlerRef.current = (e: KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    const tag = target?.tagName ?? "";
    if (target && (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable)) {
      const isRange = tag === "INPUT" && (target as HTMLInputElement).type === "range";
      const sliderKey =
        isRange &&
        (e.key.startsWith("Arrow") ||
          e.key === "Home" ||
          e.key === "End" ||
          e.key === "PageUp" ||
          e.key === "PageDown");
      // Arrow keys on a focused slider keep their native meaning (the seek
      // slider commits on keyup, the volume slider applies on change). Any
      // other shortcut should still work: drop focus from the slider first.
      if (sliderKey) return;
      if (e.key !== "Escape") {
        if (!isRange) return;
        target.blur();
      }
    }
    if (showPicker) {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancelPicker();
      }
      return;
    }
    if (tag === "BUTTON" && (e.key === " " || e.key === "Enter")) return;
    if (!stream) {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      if (engine === "external") onClose();
      else if (panel) setPanel(null);
      else if (!uiVisible) holdUi();
      else if (isFullscreen) toggleFullscreen();
      else onClose();
      return;
    }
    if (anyError) return;
    if (e.key === " " || e.key === "k" || e.key === "K") {
      if (loading || !view.loaded) return;
      e.preventDefault();
      togglePlay();
      wake();
      return;
    }
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      if (loading || !view.loaded) return;
      e.preventDefault();
      const step = e.shiftKey ? 30 : 10;
      seekBy(e.key === "ArrowLeft" ? -step : step);
      wake();
      return;
    }
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      setVolume(viewRef.current.volume + (e.key === "ArrowUp" ? 5 : -5));
      wake();
      return;
    }
    if (e.key === "m" || e.key === "M") {
      toggleMute();
      wake();
      return;
    }
    if (e.key === "f" || e.key === "F") {
      if (engine === "external") return;
      e.preventDefault();
      toggleFullscreen();
      wake();
      return;
    }
    if (e.key === "c" || e.key === "C") {
      if (engine === "external" || !subsDone) return;
      setPanel((p) => (p === "subs" ? null : "subs"));
      wake();
      return;
    }
    if (e.key === "a" || e.key === "A") {
      if (engine !== "embedded" || (mpvState?.audio_tracks.length ?? 0) === 0) return;
      setPanel((p) => (p === "audio" ? null : "audio"));
      wake();
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyHandlerRef.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ---- Derived values -------------------------------------------------------
  const title = session.title || stream?.torrent_name || stream?.file_name || "Playback";
  const fileLine = stream
    ? `${stream.file_name} · ${fmtBytes(stream.file_len)} · ${(stream.ext || "").toUpperCase()}`
    : "";
  const duration = view.duration;
  const playedTime = dragTime ?? view.time;
  const playedPct = duration > 0 ? clampPct((playedTime / duration) * 100) : 0;
  const bufferedPct = duration > 0 ? clampPct((view.bufferEnd / duration) * 100) : 0;
  const activePanel = panel;

  function commitDrag(value: number) {
    draggingRef.current = false;
    setDragTime(null);
    if (Number.isFinite(value)) seekTo(value);
    wake();
  }

  // Remember the playback position before an engine error/switch so the next
  // engine attempt resumes there instead of jumping back to the beginning.
  function captureResumePosition() {
    const t =
      engine === "webview"
        ? videoRef.current?.currentTime ?? 0
        : mpvStateRef.current?.time_pos ?? viewRef.current.time;
    if (Number.isFinite(t) && t > 1) resumePosRef.current = t;
  }

  function retryEngine() {
    captureResumePosition();
    if (engine === "embedded") {
      setMpvError(null);
      setRetryKey((k) => k + 1);
    } else {
      setWebError(null);
      setWebReady(false);
      setRetryKey((k) => k + 1);
    }
  }

  function switchEngine(next: Engine) {
    captureResumePosition();
    setMpvError(null);
    setWebError(null);
    setWebReady(false);
    setEngine(next);
  }

  const endedOverlay =
    !!stream && !loading && !anyError && engine !== "external" && view.ended;

  // For the external window, a vanished mpv process usually means the user
  // closed the window; the embedded surface can only stop like this on a crash.
  const extLiveError =
    engine === "external" && mpvState?.error
      ? mpvState.error === "the video player stopped unexpectedly"
        ? "The mpv window was closed."
        : mpvState.error
      : null;

  return (
    <div
      ref={rootRef}
      className={`player-root ${
        stream ? "has-stream" : "is-preparing"
      } engine-${stream ? engine : "none"} ${uiVisible || lockUi ? "ui-visible" : "ui-hidden"}`}
      onMouseMove={() => {
        if (lockUi) holdUi();
        else wake();
      }}
      onPointerDown={() => {
        if (lockUi) holdUi();
        else wake();
      }}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {/* The native mpv child window is positioned behind this stage. */}
      <div className="player-stage" ref={stageRef} aria-hidden="true" />

      {stream && engine === "webview" && (
        <video
          key={retryKey}
          ref={videoRef}
          className="player-video"
          style={webVideoBox ?? undefined}
          src={stream.url}
          autoPlay
          playsInline
          preload="auto"
          onClick={handleStageClick}
          onDoubleClick={handleStageDoubleClick}
          onLoadedMetadata={(e) => {
            const el = e.currentTarget;
            const resumeAt = resumePosRef.current > 0 ? resumePosRef.current : startTime;
            if (resumeAt > 1 && Number.isFinite(el.duration) && resumeAt < el.duration - 5) {
              el.currentTime = resumeAt;
            }
            setVideoDim({ w: el.videoWidth, h: el.videoHeight });
            setWebTick((n) => n + 1);
          }}
          onResize={(e) => {
            const el = e.currentTarget;
            if (el.videoWidth > 0 && el.videoHeight > 0) {
              setVideoDim({ w: el.videoWidth, h: el.videoHeight });
            }
          }}
          onCanPlay={() => setWebReady(true)}
          onPlaying={() => {
            setWebReady(true);
            setWebError(null);
            setWebTick((n) => n + 1);
          }}
          onPause={() => setWebTick((n) => n + 1)}
          onWaiting={() => setWebTick((n) => n + 1)}
          onEnded={() => setWebTick((n) => n + 1)}
          onError={(e) => {
            const el = e.currentTarget;
            const code = el.error?.code;
            const msg = el.error?.message;
            setWebError(
              `The built-in player could not play this file (error ${code ?? "?"}${msg ? `: ${msg}` : ""}).`,
            );
          }}
        >
          {vttUrl && activeLang && (
            <track
              key={`${activeLang}-${vttUrl}`}
              kind="subtitles"
              label={langLabel(activeLang)}
              srcLang={activeLang}
              src={vttUrl}
              default
            />
          )}
        </video>
      )}

      {clickable && (
        <div
          className="player-click-layer"
          onClick={handleStageClick}
          onDoubleClick={handleStageDoubleClick}
          aria-hidden="true"
        />
      )}

      {/* Top bar ------------------------------------------------------------- */}
      {stream && !anyError && engine !== "external" && (
        <header className="player-top">
          <button
            className="icon-btn glass"
            onClick={handleBack}
            title="Back (Esc)"
            aria-label="Back to library"
          >
            <ChevronLeftIcon size={22} />
          </button>
          <div className="player-title-block">
            <div className="player-title" title={stream.torrent_name || title}>
              {title}
            </div>
            <div className="player-subtitle" title={fileLine}>
              {fileLine}
            </div>
          </div>
          <div className="player-top-right">
            {stats && !stats.finished && !stats.paused && stats.file_len > 0 && stats.download_bps > 0 && (
              <span className="player-badge" title="Current download speed">
                ↓ {fmtSpeed(stats.download_bps)}
              </span>
            )}
            {stats?.paused && !stats.finished && <span className="player-badge subtle">Buffered · paused</span>}
            {stats?.finished && <span className="player-badge subtle">Downloaded</span>}
          </div>
        </header>
      )}

      {/* Buffering / seeking indicator ---------------------------------------- */}
      {stream &&
        engine !== "external" &&
        !loading &&
        !anyError &&
        !view.ended &&
        (view.buffering || (engine === "embedded" && view.seeking)) && (
          <div className="buffering-chip" role="status" aria-live="polite">
            <span className="spinner small" />
            <span>{view.buffering ? "Buffering…" : "Seeking…"}</span>
            {engine === "embedded" && view.buffering && mpvState && mpvState.cache_buffering_state > 0 && (
              <span className="buffering-pct">{Math.round(mpvState.cache_buffering_state)}%</span>
            )}
          </div>
        )}

      {/* Bottom controls ------------------------------------------------------- */}
      {stream && !anyError && engine !== "external" && (
        <footer className="player-bottom">
          <div className="player-controls">
            {activePanel === "subs" && (
              <div className="player-panel" role="dialog" aria-label="Subtitles">
                <div className="panel-head">
                  <h4>Subtitles</h4>
                  <div className="panel-head-actions">
                    {missing.length > 0 && !subsBusy && (
                      <span className="panel-note">Missing: {missing.map(langLabel).join(", ")}</span>
                    )}
                    <button
                      className="btn tiny"
                      disabled={subsBusy}
                      onClick={() => void loadSubs(true)}
                      title="Search again (ignores the cache)"
                    >
                      <RefreshIcon size={14} /> {subsBusy ? "Searching…" : "Search again"}
                    </button>
                  </div>
                </div>
                {subsBusy && (
                  <div className="panel-status">
                    <span className="spinner small" /> Searching subtitles (OpenSubtitles, SubtitleCat
                    and machine translation) — this can take a moment…
                  </div>
                )}
                {(subError || subNotice) && <div className="panel-error">{subError || subNotice}</div>}
                <div className="sub-chips">
                  <button
                    className={`sub-chip ${activeLang === null ? "active" : ""}`}
                    onClick={() => selectSubtitle(null)}
                  >
                    <span className="sub-chip-name">Off</span>
                    <span className="sub-chip-sub">No subtitles</span>
                    {activeLang === null && (
                      <span className="sub-chip-check">
                        <CheckIcon size={14} />
                      </span>
                    )}
                  </button>
                  {orderedLangs.map((lang) => {
                    const m = matches[lang];
                    return (
                      <button
                        key={lang}
                        className={`sub-chip ${activeLang === lang ? "active" : ""} ${
                          m ? "" : "missing"
                        }`}
                        disabled={!m}
                        onClick={() => selectSubtitle(lang)}
                        title={
                          m
                            ? `${langLabel(lang)} · ${sourceLabel(m.source)}${
                                m.sync ? ` · sync: ${m.sync}` : ""
                              }`
                            : `${langLabel(lang)} is not available`
                        }
                      >
                        <span className="sub-chip-name">{langLabel(lang)}</span>
                        <span className="sub-chip-sub">
                          {m ? sourceLabel(m.source) : subsBusy ? "Searching…" : "Not found"}
                        </span>
                        {activeLang === lang && m && (
                          <span className="sub-chip-check">
                            <CheckIcon size={14} />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
                {activeMatch && (
                  <p className="panel-detail">
                    Selected: {langLabel(activeMatch.lang)} · {sourceLabel(activeMatch.source)}
                    {activeMatch.release ? ` · ${activeMatch.release}` : ""}
                    {activeMatch.sync ? ` · sync: ${activeMatch.sync}` : ""}
                    {activeMatch.cached ? " · cached" : ""}
                  </p>
                )}
                {subsDone && orderedLangs.length === 0 && Object.keys(matches).length === 0 && !subsBusy && (
                  <p className="panel-detail">
                    No subtitles were found. Try again or change the subtitle languages in Settings.
                  </p>
                )}
              </div>
            )}

            {activePanel === "audio" && (
              <div className="player-panel" role="dialog" aria-label="Audio tracks">
                <div className="panel-head">
                  <h4>Audio</h4>
                </div>
                {audioError && <div className="panel-error">{audioError}</div>}
                <div className="audio-list">
                  {(mpvState?.audio_tracks ?? []).length === 0 && (
                    <p className="panel-detail">No audio tracks reported yet.</p>
                  )}
                  {(mpvState?.audio_tracks ?? []).map((t) => (
                    <button
                      key={t.id}
                      className={`audio-option ${t.selected ? "active" : ""}`}
                      onClick={() => selectAudio(t.id)}
                    >
                      <span className="audio-name">{trackLabel(t)}</span>
                      {t.selected && <CheckIcon size={16} />}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="seek-row">
              <div className="seek">
                <div className="seek-track">
                  <div className="seek-buffered" style={{ width: `${bufferedPct}%` }} />
                  <div className="seek-played" style={{ width: `${playedPct}%` }} />
                </div>
                <input
                  className="seek-input"
                  type="range"
                  min={0}
                  max={duration > 0 ? duration : 1}
                  step={0.1}
                  value={Math.min(duration > 0 ? duration : 1, playedTime)}
                  disabled={!view.loaded || duration <= 0}
                  aria-label="Seek"
                  onChange={(e) => {
                    setDragTime(Number(e.target.value));
                    holdUi();
                  }}
                  onPointerDown={() => {
                    draggingRef.current = true;
                    holdUi();
                  }}
                  onPointerUp={(e) => {
                    if (draggingRef.current) commitDrag(Number(e.currentTarget.value));
                    // Hand keyboard shortcuts back to the player instead of
                    // leaving focus parked on the slider after a mouse seek.
                    e.currentTarget.blur();
                  }}
                  onPointerCancel={() => {
                    draggingRef.current = false;
                    setDragTime(null);
                  }}
                  onKeyUp={(e) => {
                    if (
                      e.key.startsWith("Arrow") ||
                      e.key === "Home" ||
                      e.key === "End" ||
                      e.key === "PageUp" ||
                      e.key === "PageDown"
                    ) {
                      commitDrag(Number(e.currentTarget.value));
                    }
                  }}
                  onBlur={() => {
                    if (draggingRef.current) {
                      draggingRef.current = false;
                      setDragTime(null);
                    }
                  }}
                />
                {dragTime !== null && duration > 0 && (
                  <div
                    className="seek-tip"
                    style={{ left: `${clampPct((dragTime / duration) * 100)}%` }}
                  >
                    {fmtDuration(dragTime)}
                  </div>
                )}
              </div>
            </div>

            <div className="controls-row">
              <div className="controls-left">
                <button
                  className="icon-btn primary"
                  onClick={togglePlay}
                  disabled={!view.loaded}
                  title={view.paused || view.ended ? "Play (Space)" : "Pause (Space)"}
                  aria-label={view.paused || view.ended ? "Play" : "Pause"}
                >
                  {view.paused || view.ended ? <PlayIcon size={22} /> : <PauseIcon size={22} />}
                </button>
                <button
                  className="icon-btn"
                  onClick={() => seekBy(-10)}
                  disabled={!view.loaded}
                  title="Back 10 seconds (←)"
                  aria-label="Back 10 seconds"
                >
                  <span className="skip-glyph">
                    <SeekBackIcon size={22} />
                    <span>10</span>
                  </span>
                </button>
                <button
                  className="icon-btn"
                  onClick={() => seekBy(10)}
                  disabled={!view.loaded}
                  title="Forward 10 seconds (→)"
                  aria-label="Forward 10 seconds"
                >
                  <span className="skip-glyph">
                    <SeekForwardIcon size={22} />
                    <span>10</span>
                  </span>
                </button>
                <div className="time-readout">
                  <span>{fmtDuration(playedTime)}</span>
                  <span className="time-sep">/</span>
                  <span className="time-total">{fmtDuration(duration)}</span>
                </div>
              </div>

              <div className="controls-right">
                <button
                  className={`icon-btn ${activePanel === "subs" ? "active" : ""} ${
                    activeLang && activePanel !== "subs" ? "has-dot" : ""
                  }`}
                  onClick={() => setPanel((p) => (p === "subs" ? null : "subs"))}
                  title="Subtitles (C)"
                  aria-label="Subtitles"
                >
                  <SubtitlesIcon size={22} />
                </button>
                {engine === "embedded" && (mpvState?.audio_tracks.length ?? 0) > 0 && (
                  <button
                    className={`icon-btn ${activePanel === "audio" ? "active" : ""}`}
                    onClick={() => setPanel((p) => (p === "audio" ? null : "audio"))}
                    title="Audio tracks (A)"
                    aria-label="Audio tracks"
                  >
                    <AudioIcon size={22} />
                  </button>
                )}
                <div className="volume-group">
                  <button
                    className="icon-btn"
                    onClick={toggleMute}
                    title={view.muted ? "Unmute (M)" : "Mute (M)"}
                    aria-label={view.muted ? "Unmute" : "Mute"}
                  >
                    {view.muted || view.volume === 0 ? (
                      <VolumeMuteIcon size={22} />
                    ) : (
                      <VolumeIcon size={22} />
                    )}
                  </button>
                  <input
                    className="volume-input"
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={view.muted ? 0 : view.volume}
                    aria-label="Volume"
                    style={{ "--vol": `${view.muted ? 0 : view.volume}%` } as CSSProperties}
                    onChange={(e) => setVolume(Number(e.target.value))}
                    onPointerUp={(e) => e.currentTarget.blur()}
                  />
                </div>
                <button
                  className="icon-btn"
                  onClick={toggleFullscreen}
                  title={isFullscreen ? "Exit fullscreen (F)" : "Fullscreen (F)"}
                  aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
                >
                  {isFullscreen ? <FullscreenExitIcon size={22} /> : <FullscreenIcon size={22} />}
                </button>
              </div>
            </div>
          </div>
        </footer>
      )}

      {/* External mpv panel ---------------------------------------------------- */}
      {stream && engine === "external" && (
        <div className="external-panel">
          <div className="external-card">
            <div className="external-icon">
              <ExternalIcon size={28} />
            </div>
            <h3>Playing in external mpv</h3>
            <p className="external-title">{title}</p>
            <p className="external-file">{fileLine}</p>
            {extError || extLiveError ? (
              <div className="panel-error">{extError ?? extLiveError}</div>
            ) : extBusy ? (
              <div className="notice small">Launching mpv…</div>
            ) : extNote ? (
              <div className="notice small">{extNote}</div>
            ) : null}
            {!subsDone && (
              <div className="panel-status">
                <span className="spinner small" /> Looking for subtitles before launching mpv…
              </div>
            )}
            {mpvState?.active && !mpvState.error && (
              <>
                <div className="external-transport">
                  <button
                    className="icon-btn primary"
                    onClick={togglePlay}
                    disabled={!view.loaded}
                    title={view.paused || view.ended ? "Play (Space)" : "Pause (Space)"}
                    aria-label={view.paused || view.ended ? "Play" : "Pause"}
                  >
                    {view.paused || view.ended ? <PlayIcon size={20} /> : <PauseIcon size={20} />}
                  </button>
                  <button
                    className="icon-btn"
                    onClick={() => seekBy(-10)}
                    disabled={!view.loaded}
                    title="Back 10 seconds (←)"
                    aria-label="Back 10 seconds"
                  >
                    <span className="skip-glyph">
                      <SeekBackIcon size={20} />
                      <span>10</span>
                    </span>
                  </button>
                  <button
                    className="icon-btn"
                    onClick={() => seekBy(10)}
                    disabled={!view.loaded}
                    title="Forward 10 seconds (→)"
                    aria-label="Forward 10 seconds"
                  >
                    <span className="skip-glyph">
                      <SeekForwardIcon size={20} />
                      <span>10</span>
                    </span>
                  </button>
                  <span className="external-time">
                    {fmtDuration(view.time)} / {fmtDuration(view.duration)}
                  </span>
                  <button
                    className="icon-btn"
                    onClick={toggleMute}
                    title={view.muted ? "Unmute (M)" : "Mute (M)"}
                    aria-label={view.muted ? "Unmute" : "Mute"}
                  >
                    {view.muted || view.volume === 0 ? (
                      <VolumeMuteIcon size={20} />
                    ) : (
                      <VolumeIcon size={20} />
                    )}
                  </button>
                  <input
                    className="volume-input"
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={view.muted ? 0 : view.volume}
                    aria-label="Volume"
                    style={{ "--vol": `${view.muted ? 0 : view.volume}%` } as CSSProperties}
                    onChange={(e) => setVolume(Number(e.target.value))}
                    onPointerUp={(e) => e.currentTarget.blur()}
                  />
                </div>
                <div className="external-extras">
                  <label className="external-select">
                    <span>Subtitles</span>
                    <select
                      value={activeLang ?? ""}
                      disabled={!subsDone}
                      onChange={(e) => selectSubtitle(e.target.value || null)}
                    >
                      <option value="">Off</option>
                      {orderedLangs.map((lang) => {
                        const m = matches[lang];
                        return (
                          <option key={lang} value={lang} disabled={!m}>
                            {langLabel(lang)}
                            {m ? ` · ${sourceLabel(m.source)}` : " · not found"}
                          </option>
                        );
                      })}
                    </select>
                  </label>
                  {(mpvState.audio_tracks.length ?? 0) > 0 && (
                    <label className="external-select">
                      <span>Audio</span>
                      <select
                        value={String(mpvState.audio_tracks.find((t) => t.selected)?.id ?? "")}
                        onChange={(e) => selectAudio(Number(e.target.value))}
                      >
                        {mpvState.audio_tracks.map((t) => (
                          <option key={t.id} value={t.id}>
                            {trackLabel(t)}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {view.buffering && (
                    <span className="external-buffering">
                      <span className="spinner small" /> Buffering…
                    </span>
                  )}
                </div>
              </>
            )}
            {stats && (
              <div className="external-stats">
                <span>
                  {stats.paused
                    ? "Buffered — download paused"
                    : stats.finished
                      ? "Download complete"
                      : "Streaming over BitTorrent"}
                </span>
                <span>↓ {fmtSpeed(stats.download_bps)}</span>
                <span>
                  {fmtBytes(stats.file_progress)} / {fmtBytes(stats.file_len)}
                </span>
              </div>
            )}
            <div className="external-actions">
              <button
                className="btn primary"
                onClick={() => void launchExternal()}
                disabled={extBusy || !subsDone}
              >
                <ExternalIcon size={16} />{" "}
                {extNote || extError || extLiveError ? "Launch mpv again" : "Launch mpv"}
              </button>
              <button className="btn ghost" onClick={onClose}>
                Stop &amp; back
              </button>
              <button className="btn ghost" onClick={onOpenSettings}>
                Settings
              </button>
            </div>
            <p className="external-hint">
              Pause, seek, volume, audio and subtitles stay in sync with the mpv window while it
              is open. Prefer the built-in player? Switch the player mode in Settings.
            </p>
          </div>
        </div>
      )}

      {/* Loading overlay — just the title and a slim progress line ------------- */}
      {((!stream && !session.error) || (stream && loading)) && (
        <div
          className="player-overlay opaque loading-overlay"
          role="status"
          aria-live="polite"
          aria-label="Loading"
        >
          <div className="loading-inner">
            <div className="loader-orb">
              <PlayIcon size={28} />
            </div>
            <div className="loading-title">{title}</div>
            <div className="load-bar indeterminate">
              <div className="load-bar-fill" />
            </div>
            <button
              className="btn ghost loading-cancel"
              onClick={stream ? handleBack : onClose}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Error overlay --------------------------------------------------------- */}
      {anyError && (
        <div className="player-overlay opaque error-overlay">
          <div className="player-error-card" role="alert">
            <div className="error-icon">
              <WarningIcon size={26} />
            </div>
            <div className="error-body">
              <h3>{stream ? "Playback error" : "Couldn't start playback"}</h3>
              <p className="error-title">{title}</p>
              <p className="error-msg">{anyError}</p>
            </div>
            <div className="error-actions">
              {stream && engine === "embedded" && (
                <button className="btn primary" onClick={retryEngine}>
                  <RefreshIcon size={16} /> Try again
                </button>
              )}
              {stream && engine === "webview" && (
                <>
                  <button className="btn primary" onClick={retryEngine}>
                    <RefreshIcon size={16} /> Try again
                  </button>
                  <button className="btn" onClick={() => switchEngine("embedded")}>
                    Use embedded player
                  </button>
                </>
              )}
              {stream && engine === "embedded" && stream.playable_in_webview && (
                <button className="btn" onClick={() => switchEngine("webview")}>
                  Use built-in player
                </button>
              )}
              {session.manualQuery && (
                <button className="btn" onClick={() => onSearchManual(session.manualQuery as string)}>
                  Search manually
                </button>
              )}
              <button className="btn ghost" onClick={onClose}>
                Back
              </button>
              <button className="btn ghost" onClick={onOpenSettings}>
                Settings
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Playback finished ----------------------------------------------------- */}
      {endedOverlay && (
        <div className="player-overlay ended-overlay">
          <div className="ended-card">
            <div className="ended-kicker">Playback finished</div>
            <h3>{title}</h3>
            <div className="ended-actions">
              <button className="btn primary" onClick={replay}>
                <PlayIcon size={16} /> Replay
              </button>
              <button className="btn ghost" onClick={onClose}>
                Back
              </button>
            </div>
          </div>
        </div>
      )}

      {/* File picker (multi-file torrents) ------------------------------------ */}
      {session.picker && (
        <FilePicker
          picker={session.picker}
          busy={session.busy}
          onPick={onPick}
          onClose={onCancelPicker}
        />
      )}
    </div>
  );
}
