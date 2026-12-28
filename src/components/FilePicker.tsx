import { fmtBytes } from "../lib/format";
import type { PickerState } from "../lib/usePlayback";
import { CloseIcon, PlayIcon } from "./icons";

interface Props {
  picker: PickerState | null;
  onPick: (fileIndex: number) => void;
  onClose: () => void;
  busy?: boolean | null;
}

export function FilePicker({ picker, onPick, onClose, busy }: Props) {
  if (!picker) return null;
  const videos = picker.resolved.files
    .filter((f) => f.is_video)
    .sort((a, b) => b.len - a.len);
  const others = picker.resolved.files.filter((f) => !f.is_video);

  return (
    <div className="modal-backdrop picker-backdrop" onClick={onClose}>
      <div
        className="modal picker-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Choose a file to play"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <div>
            <h3>Choose a file to play</h3>
            <p className="modal-sub">
              {picker.resolved.name} · {videos.length} video file{videos.length === 1 ? "" : "s"}
            </p>
          </div>
          <button
            className="icon-btn"
            onClick={onClose}
            disabled={!!busy}
            aria-label="Close"
            title="Close"
          >
            <CloseIcon size={18} />
          </button>
        </div>

        <div className="file-list">
          {videos.map((f) => (
            <button
              key={f.index}
              className="file-row"
              disabled={!!busy}
              onClick={() => onPick(f.index)}
            >
              <span className="file-ext">{(f.ext || "vid").toUpperCase()}</span>
              <span className="file-main">
                <span className="file-name">{f.path || f.name}</span>
                <span className="file-meta">
                  {fmtBytes(f.len)} · {f.ext.toUpperCase()}
                  {f.playable_in_webview ? " · plays in built-in player" : " · needs mpv"}
                </span>
              </span>
              <span className="file-play">
                <PlayIcon size={13} /> Play
              </span>
            </button>
          ))}
          {videos.length === 0 && (
            <p className="modal-empty">No video files were found in this torrent.</p>
          )}
        </div>

        {others.length > 0 && (
          <details className="others">
            <summary>Other files ({others.length})</summary>
            <ul>
              {others.slice(0, 40).map((f) => (
                <li key={f.index}>
                  <span>{f.path || f.name}</span>
                  <span className="muted">{fmtBytes(f.len)}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
        {busy && (
          <div className="busy-line">
            <span className="spinner small" /> Starting the stream…
          </div>
        )}
      </div>
    </div>
  );
}
