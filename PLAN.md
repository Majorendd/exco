# exco – plan (Tauri v2 + Rust)

Mål: en Netflix-lik desktopapp som söker på ext.to, streamar torrents via
`librqbit` och visar undertexter (svenska, vid behov maskinöversatta).
Teknikval: **Tauri v2 + Rust-backend**, frontend TypeScript + Vite (React eller
Svelte), WebView2 på Windows.

## Status 2026-12-27: Fas 0, 1 och 2 är byggda och live-testade (MVP igång)

### Status 2026-12-28: Inställningar & stabilitet (live-verifierat)

- **Settings (fyra sektioner: Subtitles, Playback, Storage, About exco):** undertextspråk,
  auto-undertexter, maskinöversättning, spelarläge (`auto` = inbäddad mpv, `webview`, `mpv` =
  externt fönster), föredragen kvalitet, buffert (sekunder), mpv-sökväg, max cache (GB),
  OpenSubtitles-nycklar och cachehantering på ett ställe; sparas med Save till `config.json`.
- **OpenSubtitles i UI:** `ExcoConfig` har `os_api_key`, `os_user`, `os_password` (nyckel och
  användare trimmas, lösenordet behålls rå). Fälten är maskerade; "Show keys" avmaskerar alla
  tre. Statusraden skiljer på sparat/ospatat, ofullständigt och tomt: "OpenSubtitles lookups
  enabled." / "… — save to apply." / "Fill in the API key, username and password (all three
  are needed to download subtitles)." / "OpenSubtitles will be turned off when you save." /
  "Using extgrab's own OpenSubtitles configuration." (inget sparat i exco men
  `app_info.opensubtitles_configured` sant via `EXTGRAB_OPENSUBTITLES_*` eller extgrabs
  `config.json`) / "Not configured — subtitlecat and machine translation are used."
  `find_subtitles` skickar fälten till sidecaren; `exco_bridge.py::cmd_subtitles` lägger dem
  med `dataclasses.replace` på en kopia av cfg (muteras ej i `get_cfg()`; tomma fält faller
  tillbaka på extgrab:s config/env).
- **Cachehantering:** `cache_info` listar poster i `paths.cache` (namn, storlek, filer, mtime,
  `active`), totalstorlek samt undertextcachen (`subs_bytes`/`subs_files`/`subs_entries`),
  senast ändrad först. `clear_cache(scope)` ("video" standard, "subs", "all") hoppar över
  aktiva strömmar och returnerar `{removed_bytes, removed_entries, kept_active, failed}`;
  `remove_cache_entry(name)` tar bort en post (vägrar aktiv med "This item is being streamed
  right now and cannot be removed."). `StreamManager::active_cache_names()` matchar både
  torrent- och filnamn. `set_config` är async och kör `cleanup_cache_if_needed()` direkt när
  strömmar finns. I UI: Remove per post, "Clear video cache"/"Clear subtitle cache" med
  två-klicks-bekräftelse ("Click again…"); aktiv post markeras och kan inte tas bort.
- **Undertextcache:** `subs.rs::find_subtitles(refresh=false)` läser `<subs>/<infohash>/<lang>.srt`
  först → `source: "cache"`, `cached: true` (UI-etikett "Cached"); `refresh=true` går förbi
  cachen men raderar inte filerna. `active_subtitle_path(stream_id, lang)` ger sökvägen för
  `--sub-file`. Nya nedladdade undertexter skrivs som `{lang}.srt`.
- **Externt mpv-läge med IPC-styrning:** `EmbeddedCell::open_external` startar mpv i eget
  fönster (`--force-window=yes --osc=yes --no-config --title=exco – {title}`,
  `--input-ipc-server=\\.\pipe\exco-mpv-<uuid>`, `--sub-file=<srt>` om aktiv undertext finns,
  `--start=<position>` för resume; logg `<EXCO_HOME>/mpv-external.log`, fallback
  `~/.exco/mpv-external.log`). Panelen i spelaren styr pause/play, ±10 s, volym, mute,
  ljudspår och undertext via IPC (`set_property pause/volume/mute/sid`, `seek … absolute`,
  `sub-remove` + `set_property sid no`, `sub-remove` + `sub-add path select <språk> <lang>`)
  och visar tid, statistik och undertextkälla ("Cached"). Stängs mpv-fönstret av användaren
  visas "The mpv window was closed." och "Launch mpv again" startar en ny mpv-PID på senaste
  positionen. "Stop & back" stänger mpv och behåller cachen.
- **Återuppta efter fel/motorbyte:** `resumePosRef` i `Player.tsx` sparar senaste positionen
  före "Try again", "Use built-in player"/"Use embedded player" och "Launch mpv again"
  (sparas även när state-pollningen ser `mpvState.error` med `time_pos > 1`). Webview-`<video>`
  sätter `currentTime` i `onLoadedMetadata`; mpv-start skickar `--start=<sekunder>` på
  kommandoraden (`start` är ingen skrivbar runtime-property i mpv – `set_property start`
  fungerar inte). Embedded mpv-krasch → feloverlay "Playback error / the video player stopped
  unexpectedly" med "Try again"; webview-läget förlitar sig på native `onError` + 30 s
  `loadTimeout` (förhandsspärren `playable_in_webview` är borttagen ur `Player.tsx`; MKV/HEVC
  kan spela i WebView2). I externt läge sätts `appliedSubRef` vid launch så undertexten inte
  kopplas två gånger.
- **Ren laddningsskärm:** både "förbereder"-läget (innan strömmen finns) och "öppnar
  strömmen"-läget delar nu en enda lugn overlay i `Player.tsx` (`.player-overlay.opaque
  .loading-overlay`): bara play-orb, titel, en obestämd slim progresslinje och "Cancel".
  All teknik- och nedladdningstext är borttagen (steg som "Preparing…/Starting…",
  filnamn/storlek/format, "% cached", nedladdningshastighet, "Finding the best release…",
  "Waiting for enough of the file…"). Oanvända delar är borttagna ur `Player.tsx` (`opening`-
  state, `mpvHasFile`-beräkningen, `cachePct`/`webBufferPct`/`loadingPct`/`loadingStep`) och
  ur `App.css` (`.loading-step`, `.loading-meta`, `.loading-sub`).
- **Live-verifiering 2026-12-28** (CDP-skript `E:\temp\opencode\vcheck9..14.py`, skärmdumpar
  i `v9..v14`): vcheck9 godkänd (Settings-fält, maskning, OS-status, cachelista, Remove,
  Clear video/subtitle cache, max_cache_gb-rensning, rensade OS-fält → persisterat); vcheck10
  51/51 (externt mpv: IPC-transport, cache-skydd under spelning, OS-override når sidecaren –
  HTTP 403 med testnycklarna, undertextcache → `--sub-file`, Off/On-IPC, relaunch-resume
  23,80 → 25,24 s utan dubbel `sub-add`); vcheck11 17/17 (inbäddad mpv: döda processen →
  feloverlay → Try again → ny mpv med `--start` 26,16 s → stäng); vcheck12 18/18 (MP4:
  inbäddad → webview efter fel: `<video>` återupptar 25,19 → 27,26 s; blockerat nätverk →
  "Use embedded player" → `--start=68.891`); vcheck13 19/19 (externt mpv dödas → "The mpv
  window was closed." → "Launch mpv again" → ny PID med `--start=26.08`, position 25,28 →
  26,08). vcheck14 14/14 (ren laddningsskärm: auto-play visar bara titel + orb + bar +
  Cancel medan den förbereder, Cancel stänger; strömmens laddningsskärm visar samma sak utan
  filnamn/%/hastighet/nedladdningstext; spelaren börjar spela och overlayn försvinner;
  cachen rensad, startsidan återställd). `npx tsc --noEmit`, `npx vite build`, `cargo check`
  gröna.
- **GitHub:** publikt repo `Majorendd/exco` med MIT-licens (ändrat från privat till publikt
  2026-12-28). `docs/banner.png` (1280×640,
  renderad ur `E:\temp\opencode\banner\banner.html` med riktiga app-skärmdumpar – hero +
  Dune-detaljmodal, mörk filmisk stil med gradientaccent) ligger som README-toppbild och
  kandidat till Social preview. Release **v0.1.0 — Developer Preview** (pre-release, tagg
  `v0.1.0` = commit `acd966c`) med release-notes (highlights, krav, kända begränsningar,
  verifiering) och asset `exco-banner.png`; källkodspreview utan installer (GitHub-skript
  `ghpublish.py`/`ghrelease.py` i `E:\temp\opencode`). `bin/` (mpv.exe ~123 MB m.fl.) och
  byggartefakter ignoreras i git; `extgrab` ingår inte utan är syskonprojekt (se README).

### Status 2026-12-27 (kväll): inbäddad mpv-spelare, helengelsk UI, Chrome helt dold

Sedan MVP-statusen nedan är följande byggt och live-verifierat (CDP + skärmdumpar):
- **Inbäddad spelare (standard, `stream_mode: "auto"`):** `embedded.rs` ritar mpv i en egen
  top-level popup (`WS_POPUP | SS_BLACKRECT`, `WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`) direkt
  bakom det transparenta Tauri-fönstret i Z-order, synkad med `player-stage` var 70 ms, och
  styr mpv över dess IPC-socket (paus, seek, volym, mute, ljudspår, undertext
  `sub-add`/`sub-remove`/`sid`). En sammanhållen spelare – ingen extern mpv-ruta, ingen
  taskbar-ikon för popupen. Verifierat: video/UI/auto-hide, fullscreen (`f`), paus/play
  (knapp, space, klick på bilden), seek (klick + pilar), volym/mute, undertext- och
  ljudpaneler, ended-overlay + Replay, mpv-krasch → feloverlay med "Try again" (~0,2 s),
  tillbaka till biblioteket stänger popupen och mpv-processen.
- **`file-loaded`-fix:** mpv-händelsen `file-loaded` (inte en observerbar property) sätter nu
  `mpv_state.file_loaded = true`; buffertkontrollens `waiting`-flagga fungerar därmed.
  `--sub-use-margins=no` gör att undertexter hamnar innanför bilden (ovanför kontrollerna).
- **Buffertkontroll i praktiken (mätt):** från tom cache pausar torrenten efter ~1,5 s
  (≈54 s video / 14,7 MB nedladdat av 1,98 GB); under paus ökar inte `file_progress`;
  seek till 70 % återupptar torrenten och spelet fortsätter, pausar igen vid position + ~45 s.
- **mpv-krasch:** dör IPC-pipen utan avsiktlig stängning sätts
  `"the video player stopped unexpectedly"` (feloverlay inom ~0,2 s).
- **Tangentbord:** fokuserad seek-/volym-slider släpper igenom pilar/Home/End men blur:as
  efter pekarinteraktion så `f`, `space`, `m`, `c` m.fl. fungerar direkt.
- **Streamlägen:** `auto` = inbäddad mpv (standard); `webview` = HTML5 `<video>` i WebView2
  (MP4/WebM/MOV; live-testat med YTS MP4: spelar, sök/CC/seek/fullscreen, nativa WebVTT-cues
  via `<track>`; videoelementet anpassas till bildytan så cues hamnar i bilden; MKV/HEVC-
  releasen BONE spelade också i WebView2 på denna maskin). `<video>`-fel (t.ex. XviD AVI,
  error 4) eller 30 s utan metadata → feloverlay med "Use embedded player" → mpv tar över
  samma stream (live: AVI gav fel direkt, mpv spelade efter 7,8 s). `mpv` = externt mpv-fönster
  + panel i appen med statistik (live: mpv-fönstret spelar, panelen visar hastighet/mängd,
  stängning + Stop & back städar). Sedan 2026-12-28 har externa mpv-läget full IPC-styrning
  och resume – se "Status 2026-12-28" ovan.
- **Chrome helt osynligt:** `ext_to.py` startar headed Chrome med `SW_HIDE` och en
  cloak-tråd flyttar fönstret off-screen (`-32000,-32000`, `WS_EX_TOOLWINDOW`, ingen
  taskbar-ikon/alt-tab); verifierat med skärmdump av taskbaren. Vid appstängning avslutas
  exco på ~1,9 s och alla Chrome-processer + sidecaren försvinner.
- **UI/design:** hela programmet på engelska, Popcorn Time-lik mörk filmisk stil med
  gradientaccent `#ff3d5a → #ff8a1e`.
- **`tauri.conf.json`:** resurser är nu `../sidecar/` + `../bin/` (mpv m.m.);
  release-paketering (PyInstaller-sidecar, MSI/NSIS) är fortfarande inte byggd/testad.
- Kontroller: `npx tsc --noEmit`, `npx vite build`, `cargo check` gröna.

Appen körs med `npx tauri dev` (kräver Rust-env: `RUSTUP_HOME=E:\tools\rustup`,
`CARGO_HOME=E:\tools\cargo`, `PATH=E:\tools\cargo\bin;...`). Verifierat end-to-end via
CDP mot WebView2: sökning på ext.to → magnet → `resolve_torrent` (librqbit list_only) →
`start_stream` → MP4/H.264 i WebView2 `<video>` med Range/seek (hopp till 300 s) och
`<track>` WebVTT (sv maskinöversatt från SubtitleCat-en), MKV i mpv (`E:\Projekt\exco\bin\mpv.exe`
0.42.0, startad med `--sub-file=<srt>`), undertexter hittade och cachade i
`~/.exco/subs/<infohash>/<lang>.srt`, säsongskartläggning (`discover_season`, The Bear S03:
10 avsnitt + 8 paket), historik/"Fortsätt titta" med position, inställningar sparade i
`~/.exco/config.json`, och buffertkontroll (torrenten pausar vid ~45 s nedladdat framför
spelpositionen och återupptar vid < hälften eller när videon väntar – mätt mot
torrentens `file_progress`, inte bara `<video>.buffered`).

Bibliotek (klart och live-testat 2026-12-27): Cinemeta-katalog (filmer/serier, Populärt/Toppbetyg/Nyast + genre, "Visa fler",
filtrering på titel) som poster-grid med "Fortsätt titta" överst, detaljmodal med full
metadata (beskrivning, betyg, genrer, skådespelare, säsonger/avsnitt), film → sök på
ext.to, serie → "Hitta säsong N" (`discover_season`) eller avsnitt → `SxxEyy`-sökning,
toppfältets sökfält. Hela biblioteket och alla sökvägar är CDP-testade live, och
Chrome-fönstret är helt osynligt under sökning (parkerat på -32000,-32000 utan
översättnings- eller återställningsbubblor).
One-click-autoplay (klart och live-testat 2026-12-27): ett klick på en poster – eller
"▶ Spela" i detaljmodalen / på ett avsnitt – söker ext.to, rankar och startar bästa
release helt automatiskt utan mellansteg:
- Sökplaner (`src/lib/autoPick.ts` `buildSearchPlans`): film `Namn År` (cat movie) →
  `Namn` (movie, föredrar år ±1) → `Namn` (auto). Serie `Namn SxxEyy` (cat tv, upp till
  4 sidor) → auto → `Namn` (tv); rader filtreras på titelprefix + avsnittsmatchning så
  att t.ex. "I Kill the Bear S01E01" inte tas för "The Bear" (samma titeltier som
  granskningen visade behövs; ext.to matchar lösa tokens).
- Rankning: relevans (titeltier) → `preferred_quality` (regex, om någon träff matchar)
  → seeders → storlek; endast seeders ≥ 1 om sådana finns; topp 3 (`AUTO_ATTEMPTS = 3`)
  får magneter i ett `resolve_magnets`-anrop.
- Kandidatloop (`useStreamStarter.autoPlay`): `resolve_torrent` (kortare timeout 25 s per
  försök via ny valfri `timeoutSecs`/`timeout_secs`-parameter i kommandot, default 180 s)
  → `pickVideoFile` (rätt SxxEyy-fil om torrenten har flera videor, hoppar över
  sample/trailer/extras, största video; hoppar hellre över paket utan avsnittsmärkning
  eller med bara andra avsnitt) → `start_stream` → spelaren; nästa kandidat vid fel.
  Senaste jobbet vinner (token), "Avbryt" i bannern, felruta med "Sök manuellt".
- UI: poster-kortet har hover-play ▶ + liten ⓘ-knapp (öppnar CatalogDetail utan att
  starta); modalens filmknapp "▶ Spela" ("Sök release manuellt" kvar), avsnittsklick
  spelar avsnittet direkt, "Hitta säsong N" kvar → Season-vyn. Serier: pågående avsnitt
  återupptas, avslutat avsnitt → nästa avsnitt via Cinemeta, annars S01E01.
  `App.tsx` skickar `preferred_quality` till Home och går tillbaka till vyn man kom från
  när spelaren stängs. Sökvyn oförändrad (manuell sökning, "Strömma ▶", FilePicker).
- Live-testat via CDP (`E:\temp\opencode\exco_onclick_test.py`): Dune-poster → auto-play
  20 s (första sökningen gav 0 träffar den gången, fallback "Dune" tog över) → spelare;
  The Bear-poster → S01E01 efter 5,9 s (valde 143-seedars paketet "S01e01-08" och rätt
  565 MiB-fil ur paketet) → spelare; ⓘ → modal utan autoplay; avsnitt S05E02 → 3,5 s →
  spelare med rätt release; filmmodalens "▶ Spela" → 26 s → spelare; "Avbryt" → ingen
  spelare; sökvyn gav 50 träffar; Chrome-fönstret offscreen hela tiden; manuell
  "Strömma ▶" i sökvyn (resolve_torrent utan timeout) fungerar fortfarande. Enhetslogik
  i `E:\temp\opencode\autoPick.test.mjs` (35 kontroller, alla gröna) + `npx tsc --noEmit`,
  `npx vite build`, `cargo check` gröna.
Faktisk implementation (avviker från planen nedan på några punkter):
- Streamserver: egen axum-server på `127.0.0.1:0`, route `/s/{token}/{torrent_id}/{file_id}`
  (token = 2×uuid4 per appkörning), portad Range/seek-handler från librqbits
  `http_api/handlers/streaming.rs`; CORS `*`, `Accept-Ranges`, 416 vid ogiltig range.
- Metadata: `add_torrent(magnet, list_only=true)` → `ListOnlyResponse.torrent_bytes` cachas
  i `StreamManager.resolved[key]`, sedan `AddTorrent::from_bytes` med `only_files:[idx]`
  + `overwrite:true`. Filnamn/index kommer från `info.iter_file_details()`.
- Stream-slut: `session.delete(id, false)` behåller nedladdade filer i `~/.exco/cache/`
  (= återuppta/fortsätt titta); `max_cache_gb` rensar äldsta icke-aktiva filer/mappar.
- Katalog/bibliotek (Cinemeta, ingen API-nyckel): `catalog.rs` – `catalog(kind, list, genre,
  year, search, skip, refresh)` och `meta(kind, id, refresh)` mot `https://v3-cinemeta.strem.io`
  (`/catalog/{kind}/{top|imdbRating|year}[/genre=&skip=].json`, sökning via
  `/catalog/{kind}/top/search=<q>.json`, detaljer via `/meta/{kind}/{id}.json` med
  `videos` → säsonger/avsnitt, säsong 0 bortfiltrerad). 50 titlar/sida, `hasMore`.
  Poster/bakgrund från `images.metahub.space` (small→medium, background medium/large).
  Cache i `~/.exco/catalog/` (katalog 6 h, meta 24 h; gammal cache används om nätet
  saknas – `stale`-flagga), utanför `cache/` så cache-rensningen inte rör den.
  Begränsning: vissa titlar saknar bilder på metahub (404) – griden visar då en initial
  och modalen bara gradienten.
- Tauri-commands (faktiska): `search`, `resolve_magnets`, `discover_season`,
  `resolve_torrent`, `start_stream`, `stream_stats`, `report_playback`, `stop_stream`,
  `find_subtitles`, `open_in_mpv`, `get_config`, `set_config`, `get_history`,
  `remove_history`, `clear_history`, `get_catalog`, `get_catalog_meta`, `app_info`,
  `cache_info`, `clear_cache`, `remove_cache_entry` samt mpv: `mpv_open`, `mpv_layout`,
  `mpv_state`, `mpv_close`, `mpv_set_pause`, `mpv_seek`, `mpv_set_volume`, `mpv_set_mute`,
  `mpv_set_audio`, `mpv_set_subtitle`.
- Frontend: `src/App.tsx` (vyer + toppfältets sökfält), `src/views/{Home,Search,Season,Player,Settings}.tsx`
  (Home = biblioteksgrid + Fortsätt titta), `src/components/{FilePicker,CatalogDetail}.tsx`,
  `src/lib/{api,autoPick,format,quality,useStreamStarter}.ts`, `src/types.ts`, mörkt tema i `src/App.css`.
- Sidecar: `sidecar/exco_bridge.py` (extgrab från `E:\Projekt\extgrab`, Chrome via
  patchright, JSON-rader på stdout, allt annat på stderr); `subtitles` accepterar
  `langs`/`translate_fallback` per anrop. `get_ext()` sätter `EXTGRAB_HIDE_WINDOW=1`
  (opt-out `EXCO_SHOW_BROWSER=1`): extgrab startar en riktig headed Chrome på
  `--window-position=-32000,-32000` med anti-throttling-flaggor. Headless fungerar inte
  mot Cloudflare (ingen träff på 110 s) – headed offscreen är lösningen. I den profilen
  (`extgrab-data/browser/Default/Preferences`) slås `translate.enabled=false` av inför
  start (`_silence_translate_prompt`) så att Chromes "Vill du översätta sidan?"-bubbla
  (eget toppfönster!) inte syns; `--hide-crash-restore-bubble` och
  `--disable-session-crashed-bubble` döljer "Återställ sidorna?". Testat live: enda
  Chrome-fönstret ligger på -32000,-32000 under hela sökningen.
- Undertexter: `subs.rs` läser OSHash via två Range-anrop (64 KiB första/sista), duration
  via `ffprobe` mot stream-URL:en, SRT→VTT-konvertering i Rust; sökning i sidecaren
  (cache → hash → namn → subtitlecat → maskinöversättning). OpenSubtitles-nycklar kan anges
  i Settings (`os_api_key`/`os_user`/`os_password`, skickas som overrides till sidecaren)
  eller ärvas från extgrab (`EXTGRAB_OPENSUBTITLES_*` eller extgrabs `config.json`). Utan
  nycklar används subtitlecat + översättning.
- mpv: shinchiro-build 0.42.0 nedladdad till `E:\Projekt\exco\bin\{mpv.exe,mpv.com,d3dcompiler_43.dll}`;
  `player.rs` hittar den (även via `mpv_path`/PATH). Inbäddad mpv loggar till
  `~/.exco/mpv-embedded.log`; externt mpv-läge loggar till `<EXCO_HOME>/mpv-external.log` och
  styrs över IPC (`--input-ipc-server`). I externt läge startas mpv automatiskt när
  undertexterna (om `auto_subtitles`) laddats klart; "Launch mpv again" startar om den från
  senaste positionen.
- Kända begränsningar (uppdaterat 2026-12-28): inbäddad mpv (standard) har full
  IPC-styrning och buffertkontroll; externt mpv-läge har IPC-styrning via panelen och
  återupptar vid senaste position; webview-läget klarar det WebView2 kan avkoda (fel →
  "Use embedded player"); externt mpv startas först när undertextsökningen är klar; inga
  ffsubsync/offset-kontroller och inga fler undertextkällor än OpenSubtitles/subtitlecat/
  maskinöversättning; release-paketering (PyInstaller-sidecar, MSI/NSIS) är inte byggd/testad
  – endast `tauri dev`.

## Arkitektur

```
┌──────────────────────────────────────────────────────────────┐
│ WebView2 (Tauri-fönster)                                     │
│  Katalog / sök / säsonger / spelare (<video> + <track>)      │
└───────────────▲──────────────────────────┬───────────────────┘
                │ invoke() / events        │ HTTP Range (video)
┌───────────────┴──────────────────────────▼───────────────────┐
│ Rust-backend (src-tauri)                                     │
│  catalog.rs   Cinemeta-katalog (filmer/serier + meta)        │
│  sidecar.rs   sidecar-klient (JSON över stdio)               │
│  stream.rs    librqbit-session + HTTP-streamserver           │
│  subs.rs      SRT/VTT, cache                                  │
│  player.rs    WebView2-<video> eller mpv (IPC)               │
│  config.rs    ~/.exco/config.json, history.json               │
└───────┬───────────────────────────────┬──────────────────────┘
        │ stdio (JSON-rader)            │ torrent + Range
┌───────▼───────────────────┐   ┌───────▼──────────────────────┐
│ Python-sidecar            │   │ librqbit (inbäddad crate)    │
│  extgrab.ext_to           │   │  DHT/trackers, sekventiell   │
│  extgrab.season           │   │  streaming med seeking       │
│  OpenSubtitles/subtitlecat│   │  cache ~/.exco/cache/        │
│  translate (Google)       │   └──────────────────────────────┘
│  Chrome + patchright/CDP  │
└───────────────────────────┘
```

## Komponenter

### 1. Streamning – librqbit
- `librqbit` (biblioteket bakom `rqbit`) har inbyggd streaming med seeking:
  `GET /torrents/{id_or_infohash}/stream/{file_idx}` stödjer Range och
  prioriterar strömmade bitar; servern blockerar tills bitarna finns.
  rqbits egen desktopapp är byggd med Tauri, så kombinationen är bevisad.
- Bädda in `librqbit` som crate i backend. Starta dess HTTP-API på
  `127.0.0.1` med slumpad port + Basic auth (eller lägg vår egen axum-server
  med per-session-token framför). Aldrig exponera mot nätet.
- Lägg till torrent med `deselect`-motsvarighet: välj bara videofilen
  (filnamnsfilter), cache i `~/.exco/cache/<infohash>/`.
- **Buffertkontroll:** librqbit är sekventiell och laddar hela valda filen i
  bakgrunden. För att inte dra ner hela filmen:
  - pausa torrenten när buffrad data > inställbar gräns (t.ex. 60 s framåt)
    och återuppta när bufferten sjunker (kräver spelarens `currentTime` via
    WebView/event eller mpv IPC + `haves`-bitfield), eller
  - per-torrent hastighetsgräns ≈ 1,5× filmens bitrate (filstorlek/längd).
- Metadata (namn, filer, storlek, längd) från librqbit → ligg till grund för
  filval, undertextsökning och kvalitetsdetektering.

### 2. Spelare
- **Fas 1 (MVP):** WebView2 `<video>` för H.264/AAC i MP4/WebM. Filtret i
  UI:t markerar/föredrar kompatibla releaser (x264/H.264, AAC). Övriga
  (MKV, HEVC, AC3/DTS) öppnas med **mpv** (medföljande binär) mot samma
  stream-URL – `mpv <url> --sub-file=<srt>` – styrd via `--input-ipc-server`
  för paus/seek/position.
- **Fas 3:** bädda in **libmpv** i Tauri-fönstret (child-HWND via `--wid`
  eller render-API) så MKV/HEVC/inbäddade undertexter spelas i appen.
- Undertexter i WebView: WebVTT via `<track kind="subtitles">`, en track per
  språk. mpv: SRT direkt.

### 3. Sökning/katalog – Python-sidecar
- Cloudflare på ext.to kräver riktig Chrome + patchright/CDP (som i extgrab).
  Ingen mogen Rust-motsvarighet → återanvänd `extgrab` som sidecar:
  `python -m exco_bridge` (tunn skript i `sidecar/`), JSON-rader på
  stdin/stdout: `search`, `discover_season`, `magnets`, `subtitles`.
- Håll `ExtTo` (Chrome) vid liv under app-sessionen så sökningar går snabbt;
  serialisera kommandon i en arbetstråd. Magnet-signeringen kräver sidans
  kontext – hämta magneter för upp till N kandidater medan webbläsaren är
  öppen (samma fallback som extgrab).
- Packning: PyInstaller eller inbäddad Python i appens resurser (Fas 3).
  Under utveckling räcker `python` + `E:\Projekt\extgrab` på sys.path.
- Långsiktigt (valfritt): porta katalogdelen till Rust om sidecaren blir
  besvärlig; Cloudflare-delen lär ändå behöva Chrome.

### 4. Undertexter
- Undertextsökning parallellt med videobuffringen, via sidecaren:
  1. OpenSubtitles **hash** – OSHash v2 = storlek + första 64 KiB + sista
     64 KiB. Rust läser de två intervallen via Range (bara några MB) och
     skickar med till sidecaren → exakt release-träff innan filmen laddats ner.
  2. OpenSubtitles titel/år/SxxEyy.
  3. subtitlecat.com (original/lagrad engelska).
  4. Maskinöversättning engelska → svenska (Google-endpointen).
- Längdkontroll: duration via `ffprobe` mot stream-URL (Range, bara headers)
  eller ur filheadern; fall tillbaka till nästa kandidat vid avvikelse.
- Cache: `~/.exco/subs/<infohash>/<lang>.srt`; WebVTT konverteras på begäran
  och serveras via Tauri-command (eller lokal endpoint).
- ffsubsync körs inte under streaming (kräver hela ljudet); manuell offset i
  spelaren i stället, ev. bakgrundssync när hela filen finns cachad.

### 5. Frontend
- TypeScript + Vite, React eller Svelte.
- Vyer: Hem (fortsätt titta/historik, ev. TMDB-posters), Sök (resultatlista
  med seeders/kvalitet/storlek), Serie/säsong (avsnitt), Spelare
  (video + undertextmeny + progress/peers/buffert), Inställningar (cache,
  kvalitet, språk, spelarläge, buffertgräns).
- Tauri-commands: `search`, `discover_season`, `resolve_magnet`,
  `start_stream`, `stream_stats`, `stop_stream`, `find_subtitles`,
  `get_subtitle_vtt`, `open_in_mpv`, `set_subtitle_offset`.
- Events: `stream://progress`, `stream://ready`, `subtitles://ready`.

## Mappstruktur

```
exco/
├─ package.json, vite.config.ts, index.html
├─ src/                       # frontend (TS)
│  ├─ views/{Home,Search,Season,Player,Settings}.tsx
│  ├─ components/... , lib/api.ts
├─ src-tauri/
│  ├─ Cargo.toml, tauri.conf.json, capabilities/
│  └─ src/{main.rs,lib.rs,commands.rs,stream.rs,sidecar.rs,subs.rs,player.rs,config.rs}
├─ sidecar/
│  ├─ exco_bridge.py          # JSON-stdio, importerar extgrab
│  └─ requirements.txt
├─ bin/                       # ffprobe/ffmpeg, ev. mpv (buntas)
└─ PLAN.md
```

Data: `~/.exco/` (eller `EXCO_HOME`): `config.json`, `history.json`,
`cache/<fil eller mapp>/`, `subs/<infohash>/<lang>.srt`, `catalog/` (Cinemeta-svar),
`mpv-embedded.log`, `mpv-external.log`.

## Faser

- **Fas 0 – spike:** Tauri-app + librqbit; lägg till magnet, strömma via
  Range-endpointen, spela H.264-MP4 i WebView2 och MKV i mpv; verifiera
  seeking, starttid, minne. Verifiera sidecar-spawn + ext.to-sökning.
  Kolla CSP/mixed content: `<video>` mot `http://127.0.0.1:<port>` från
  Tauri-origin.
- **Fas 1 – MVP:** sök → välj → streama; WebView2-spelare + "Öppna i mpv";
  svenska undertexter (hash/namn/subtitlecat/översättning) som VTT/SRT;
  progress, peers, stopp; config; historik.
- **Fas 2 – serier/katalog:** `discover_season` via sidecaren, avsnittslista,
  fortsätt titta, sökcache, ev. TMDB-posters.
- **Fas 3 – finish:** libmpv inbäddad, buffertstyrning/hastighetsgräns,
  seeding-inställningar, tray/globala hotkeys, uppdaterare, paketering med
  PyInstaller-sidecar + ffprobe/mpv.

## Risker / att verifiera tidigt

- **WebView2 + lokal HTTP-stream + Range/CSP** – måste funka för `<video>`;
  annars proxy via Tauri-protokoll eller kör mpv som primär spelare.
- **Codecs** – WebView2 saknar MKV/HEVC/AC3; mpv/libmpv löser det.
- **Cloudflare/ext.to** – Chrome-fönster kan krävas (Turnstile); sidecaren
  måste kunna visa Chrome vid behov.
- **Buffert** – librqbit saknar piece-nivå-deselect; paus/återuppta eller
  hastighetsgräns krävs för att inte ladda hela filmen.
- **librqbit-API** – kontrollera exakta metoder för add/stream/stats mot
  vald version i Fas 0.
- **Juridik** – streaming av upphovsrättsskyddat material utan tillstånd är
  olagligt i Sverige; verktyget är tekniken, källorna ansvarar användaren för.
