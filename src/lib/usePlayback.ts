import { useCallback, useRef, useState } from "react";
import { api, errText } from "./api";
import {
  AUTO_ATTEMPTS,
  autoLabel,
  buildSearchPlans,
  pickVideoFile,
  rankCandidates,
  type AutoPlaySpec,
} from "./autoPick";
import type { HistoryItem, ResolvedTorrent, ResultRow, StreamInfo } from "../types";

export interface PickerState {
  row: ResultRow;
  magnet: string;
  resolved: ResolvedTorrent;
}

/**
 * One playback attempt. The player view opens the moment a poster or episode
 * is clicked, with `stream === null` while the release is being located, and
 * `stream` is filled in as soon as the torrent stream is ready.
 */
export interface PlaySession {
  id: number;
  /** Human readable title, e.g. "Dune (2021)" or "The Bear S01E02". */
  title: string;
  stream: StreamInfo | null;
  startTime: number;
  busy: boolean;
  step: string;
  error: string | null;
  /** Query to pre-fill when the user chooses to search ext.to manually. */
  manualQuery: string | null;
  picker: PickerState | null;
}

export interface PlaybackController {
  session: PlaySession | null;
  close: () => void;
  pickFile: (fileIndex: number) => void;
  autoPlay: (spec: AutoPlaySpec) => void;
  playRow: (row: ResultRow) => void;
  resumeHistory: (item: HistoryItem) => void;
}

/** How long to wait for a single candidate's torrent metadata before trying the next. */
const AUTO_METADATA_TIMEOUT_SECS = 25;

interface Options {
  preferredQuality: string;
  /** Called whenever a playback session ends (refresh history lists). */
  onClosed?: () => void;
}

export function usePlayback(options: Options): PlaybackController {
  const [session, setSession] = useState<PlaySession | null>(null);
  const currentRef = useRef<PlaySession | null>(null);
  const optsRef = useRef(options);
  optsRef.current = options;
  const tokenRef = useRef(0);

  const commit = useCallback((next: PlaySession | null) => {
    currentRef.current = next;
    setSession(next);
  }, []);

  const open = useCallback(
    (init: { title: string; step: string; manualQuery: string | null }) => {
      const id = ++tokenRef.current;
      commit({
        id,
        title: init.title,
        stream: null,
        startTime: 0,
        busy: true,
        step: init.step,
        error: null,
        manualQuery: init.manualQuery,
        picker: null,
      });
      return id;
    },
    [commit],
  );

  const isCurrent = useCallback((id: number) => currentRef.current?.id === id, []);

  const patch = useCallback(
    (id: number, changes: Partial<PlaySession>) => {
      const cur = currentRef.current;
      if (!cur || cur.id !== id) return false;
      commit({ ...cur, ...changes });
      return true;
    },
    [commit],
  );

  const fail = useCallback(
    (id: number, err: unknown) => {
      patch(id, { busy: false, step: "", error: errText(err), picker: null });
    },
    [patch],
  );

  const finishStream = useCallback(
    (id: number, stream: StreamInfo, startTime: number) => {
      const cur = currentRef.current;
      if (!cur || cur.id !== id) {
        api.stopStream(stream.stream_id).catch(() => {});
        return;
      }
      commit({
        ...cur,
        stream,
        startTime,
        busy: false,
        step: "",
        error: null,
        picker: null,
      });
    },
    [commit],
  );

  /** Starts the stream unless the session was cancelled while waiting. */
  const startStreamChecked = useCallback(
    async (
      id: number,
      key: string,
      fileIndex: number,
      magnet: string,
      releaseTitle: string,
    ): Promise<StreamInfo | null> => {
      const stream = await api.startStream(key, fileIndex, magnet, releaseTitle);
      if (currentRef.current?.id !== id) {
        api.stopStream(stream.stream_id).catch(() => {});
        return null;
      }
      return stream;
    },
    [],
  );

  const close = useCallback(() => {
    tokenRef.current += 1;
    const cur = currentRef.current;
    commit(null);
    if (cur?.stream) {
      api.stopStream(cur.stream.stream_id).catch(() => {});
    }
    optsRef.current.onClosed?.();
  }, [commit]);

  const autoPlay = useCallback(
    async (spec: AutoPlaySpec) => {
      const plans = buildSearchPlans(spec);
      const label = autoLabel(spec);
      const firstQuery = plans[0]?.query ?? label;
      const id = open({
        title: label,
        step: `Searching ext.to for “${firstQuery}”…`,
        manualQuery: firstQuery,
      });
      if (!spec.title.trim() || plans.length === 0) {
        fail(id, "This title has no name to search for.");
        return;
      }
      const quality = optsRef.current.preferredQuality;
      try {
        let rows: ResultRow[] = [];
        let relevance: ((row: ResultRow) => number) | undefined;
        for (const plan of plans) {
          const maxPages = plan.maxPages ?? 1;
          for (let page = 1; page <= maxPages; page++) {
            if (!isCurrent(id)) return;
            patch(id, {
              step:
                page > 1
                  ? `Searching ext.to for “${plan.query}” (page ${page})…`
                  : `Searching ext.to for “${plan.query}”…`,
              manualQuery: plan.query,
            });
            const res = await api.search(plan.query, plan.cat, page);
            if (!isCurrent(id)) return;
            let cand = res.results ?? [];
            if (plan.narrow) cand = cand.filter(plan.narrow);
            if (plan.prefer) {
              const preferred = cand.filter(plan.prefer);
              if (preferred.length > 0) cand = preferred;
            }
            if (cand.length > 0) {
              rows = cand;
              relevance = plan.relevance;
              break;
            }
            if (res.results.length === 0) break;
          }
          if (rows.length > 0) break;
        }
        if (!isCurrent(id)) return;
        if (rows.length === 0) {
          throw new Error(`No results on ext.to for “${label}”.`);
        }

        const ranked = rankCandidates(rows, quality, relevance);
        const candidates = ranked.slice(0, AUTO_ATTEMPTS);
        patch(id, {
          step: `Found ${ranked.length} release${ranked.length === 1 ? "" : "s"} — fetching magnet links…`,
        });
        const mag = await api.resolveMagnets(candidates);
        if (!isCurrent(id)) return;
        const usable = mag.items
          .map((item, i) => ({ row: candidates[i], magnet: item.magnet }))
          .filter((x): x is { row: ResultRow; magnet: string } => Boolean(x.row && x.magnet));
        if (usable.length === 0) {
          throw new Error("Could not get a magnet link from ext.to for the results.");
        }

        const season = spec.kind === "series" ? (spec.season ?? 1) : undefined;
        const episode = spec.kind === "series" ? (spec.episode ?? 1) : undefined;
        let lastErr = "";
        for (let i = 0; i < usable.length; i++) {
          if (!isCurrent(id)) return;
          const { row, magnet } = usable[i];
          const attempt = usable.length > 1 ? ` (attempt ${i + 1}/${usable.length})` : "";
          patch(id, {
            step: `Fetching torrent metadata${attempt}: ${row.title}…`,
            manualQuery: row.title,
          });
          let resolved: ResolvedTorrent;
          try {
            resolved = await api.resolveTorrent(magnet, AUTO_METADATA_TIMEOUT_SECS);
          } catch (e) {
            lastErr = errText(e);
            continue;
          }
          if (!isCurrent(id)) return;
          const file = pickVideoFile(
            resolved.files,
            season,
            episode,
            resolved.name || row.title,
          );
          if (!file) {
            lastErr = `The torrent “${resolved.name}” contains no matching video file.`;
            continue;
          }
          patch(id, { step: `Starting stream${attempt}: ${row.title}…`, busy: true });
          try {
            const stream = await startStreamChecked(
              id,
              resolved.key,
              file.index,
              magnet,
              row.title,
            );
            if (!stream) return;
            finishStream(id, stream, 0);
            return;
          } catch (e) {
            lastErr = errText(e);
          }
        }
        if (!isCurrent(id)) return;
        throw new Error(
          `Could not start any of the ${usable.length} releases.${lastErr ? ` ${lastErr}` : ""}`,
        );
      } catch (e) {
        if (!isCurrent(id)) return;
        fail(id, e);
      }
    },
    [open, isCurrent, patch, fail, startStreamChecked, finishStream],
  );

  const playRow = useCallback(
    async (row: ResultRow) => {
      const id = open({
        title: row.title,
        step: "Fetching signed magnet link…",
        manualQuery: row.title,
      });
      try {
        const mag = await api.resolveMagnets([row]);
        if (!isCurrent(id)) return;
        const item = mag.items[0];
        if (!item || !item.magnet) {
          throw new Error(item?.error || "ext.to did not return a magnet link.");
        }
        patch(id, { step: "Fetching torrent metadata (peer lookup)…" });
        const resolved = await api.resolveTorrent(item.magnet);
        if (!isCurrent(id)) return;
        const videos = resolved.files
          .filter((f) => f.is_video)
          .sort((a, b) => b.len - a.len);
        if (videos.length === 0) {
          throw new Error("The torrent contains no video file (only other file types were found).");
        }
        if (videos.length > 1) {
          patch(id, {
            busy: false,
            step: "Choose a file to play.",
            picker: { row, magnet: item.magnet, resolved },
          });
          return;
        }
        patch(id, { step: `Starting stream: ${row.title}…` });
        const stream = await startStreamChecked(
          id,
          resolved.key,
          videos[0].index,
          item.magnet,
          row.title,
        );
        if (!stream) return;
        finishStream(id, stream, 0);
      } catch (e) {
        if (!isCurrent(id)) return;
        fail(id, e);
      }
    },
    [open, isCurrent, patch, fail, startStreamChecked, finishStream],
  );

  const pickFile = useCallback(
    async (fileIndex: number) => {
      const cur = currentRef.current;
      const picker = cur?.picker;
      if (!cur || !picker) return;
      const id = cur.id;
      patch(id, {
        busy: true,
        picker: null,
        error: null,
        step: `Starting stream: ${picker.row.title}…`,
      });
      try {
        const stream = await startStreamChecked(
          id,
          picker.resolved.key,
          fileIndex,
          picker.magnet,
          picker.row.title,
        );
        if (!stream) return;
        finishStream(id, stream, 0);
      } catch (e) {
        if (!isCurrent(id)) return;
        fail(id, e);
      }
    },
    [patch, fail, startStreamChecked, finishStream, isCurrent],
  );

  const resumeHistory = useCallback(
    async (item: HistoryItem) => {
      const title = item.release_title || item.torrent_name || item.file_name;
      const id = open({
        title,
        step: "Fetching torrent metadata (peer lookup)…",
        manualQuery: item.release_title || item.torrent_name || null,
      });
      try {
        const resolved = await api.resolveTorrent(item.magnet);
        if (!isCurrent(id)) return;
        const video =
          resolved.files.find((f) => f.index === item.file_index) ??
          resolved.files.find((f) => f.name === item.file_name) ??
          resolved.files.filter((f) => f.is_video).sort((a, b) => b.len - a.len)[0];
        if (!video) throw new Error("The video file could not be found in this torrent anymore.");
        const resumeAt =
          item.position > 10 && (!item.duration || item.position < item.duration - 20)
            ? item.position
            : 0;
        patch(id, { step: `Starting stream: ${title}…` });
        const stream = await startStreamChecked(
          id,
          resolved.key,
          video.index,
          item.magnet,
          item.release_title || item.torrent_name,
        );
        if (!stream) return;
        finishStream(id, stream, resumeAt);
      } catch (e) {
        if (!isCurrent(id)) return;
        fail(id, e);
      }
    },
    [open, isCurrent, patch, fail, startStreamChecked, finishStream],
  );

  return { session, close, pickFile, autoPlay, playRow, resumeHistory };
}
