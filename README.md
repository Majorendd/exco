<p align="center">
  <img src="docs/banner.png" alt="exco – stream movies & shows from ext.to" width="100%" />
</p>

# exco

A dark, Popcorn Time–style desktop app that streams movies and TV episodes from
[ext.to](https://ext.to), with a Cinemeta-powered library, one-click playback and
automatic subtitles. Built with **Tauri v2**, **Rust** and **React + TypeScript**.

> Windows only. Streaming relies on the Python sidecar from a local
> [extgrab](../extgrab) checkout (not included in this repository) and on a local
> `mpv` build.

## Features

- **Library & search** – movies and series from Cinemeta (popular / top rated / new,
  genre rows, search, "Continue watching", details modal with cast, seasons and episodes).
- **One-click playback** – clicking a poster picks the best release, resolves the torrent
  metadata and starts the stream. Only the pieces needed for playback are downloaded;
  buffer control pauses and resumes fetching ahead of the play position.
- **Three player modes** – embedded mpv (default, drawn behind the transparent Tauri
  window), HTML5 `<video>` in WebView2, or an external mpv window controlled from the
  in-app panel (pause, seek, volume, mute, audio and subtitle tracks over mpv IPC).
- **Subtitles** – Swedish first, English fallback, machine translation when needed;
  OpenSubtitles (API key/username/password in Settings), subtitlecat, embedded and local
  tracks. Subtitles are cached per torrent; SRT is sent to mpv, WebVTT to the WebView.
- **Resilient playback** – resume after errors, player crashes, engine switches and
  "Launch mpv again" (`--start=<seconds>` on the mpv command line).
- **Settings** – subtitle languages, auto subtitles, machine translation, player mode,
  preferred quality, buffer seconds, mpv path, cache limit, OpenSubtitles credentials and a
  cache manager with active-stream protection.
- **Hidden browser automation** – ext.to searches run in a headed Chrome parked off-screen
  (Cloudflare rejects headless browsers); no browser window or taskbar entry appears.

## Requirements

- Windows 10/11 with the WebView2 Runtime
- Node.js 20+ and npm
- Rust (stable) with Cargo
- Python 3.11+ with pip
- Google Chrome
- **extgrab** – the sidecar (`sidecar/exco_bridge.py`) imports the `extgrab` Python package.
  It is not part of this repository; keep an `extgrab` checkout next to this repo
  (`..\extgrab`) or point `EXCO_EXTGRAB_DIR` at it. Install its dependencies
  (`pip install -r <extgrab>\requirements.txt`) and its torrent worker
  (`npm install` in `<extgrab>\torrent-client`).
- **mpv** (Windows build, tested with 0.42.0) in `bin/`: `bin/mpv.exe`, optionally
  `bin/mpv.com` and `bin/d3dcompiler_43.dll`. `bin/` is git-ignored and bundled as a
  Tauri resource.
- Optional: `ffprobe.exe` in `bin/` or on `PATH` (or `EXCO_FFPROBE`) for duration and
  subtitle probing.

## Getting started

```powershell
# 1. JavaScript dependencies
npm install

# 2. Put mpv.exe (+ d3dcompiler_43.dll / mpv.com) in .\bin\

# 3. Python dependencies for the sidecar and extgrab
python -m pip install -r sidecar\requirements.txt
python -m pip install -r ..\extgrab\requirements.txt

# 4. Run in development
npx tauri dev
```

Production bundling (`npx tauri build`) is not finished yet: the Python sidecar still runs
from source, so the MSI/NSIS installers are not built or tested.

## Configuration

Settings are edited in the app (**Settings**) and saved to `config.json` in the app data
directory: `%USERPROFILE%\.exco` by default, or `EXCO_HOME` when set. That directory also
holds `cache/` (torrent data), `subs/` (subtitle cache) and `catalog/` (Cinemeta cache).

| Variable | Purpose |
| --- | --- |
| `EXCO_HOME` | Data directory (default `%USERPROFILE%\.exco`) |
| `EXCO_EXTGRAB_DIR` | Path to the `extgrab` root |
| `EXCO_PYTHON` | Python interpreter used for the sidecar (default `python`) |
| `EXCO_SIDECAR_SCRIPT` | Override the path to `exco_bridge.py` |
| `EXCO_FFPROBE` | Path to `ffprobe.exe` |
| `EXCO_HEADLESS` | Forwarded to the sidecar (headed, hidden Chrome is the default) |

Playback mode is one of `auto` (embedded mpv), `webview` or `mpv` (external window).
OpenSubtitles credentials saved in Settings override extgrab's own configuration; empty
fields fall back to extgrab's config or `EXTGRAB_OPENSUBTITLES_*`.

## Project layout

```text
src/                  React UI (Home, Search, Season, Player, Settings; components; lib)
src-tauri/            Rust backend (commands, streaming, subtitles, mpv, sidecar, catalog, config)
sidecar/              Python bridge (newline-delimited JSON) reusing extgrab
bin/                  local mpv/ffprobe binaries (git-ignored)
docs/                 GitHub banner / social preview image (1280x640)
PLAN.md               architecture notes and verification log (Swedish)
```

## Notes

- Playback streams torrent data with `librqbit`; a single file is selected from the torrent
  and played from the first pieces onward.
- Streaming and subtitle lookups go to third-party services (ext.to, Cinemeta, OpenSubtitles,
  subtitlecat, Google Translate). Use the app responsibly and in line with local law.

## License

MIT – see [LICENSE](LICENSE).
