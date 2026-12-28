#!/usr/bin/env python3
"""exco sidecar bridge.

Speaks newline-delimited JSON on stdin/stdout with the Rust backend and reuses
the `extgrab` package for everything that needs a real Chrome against ext.to:

    {"id": 1, "cmd": "ping"}
    {"id": 2, "cmd": "search", "query": "The Bear S03", "cat": "tv", "page": 1}
    {"id": 3, "cmd": "magnets", "items": [{"id": "123456", ...}]}
    {"id": 4, "cmd": "discover_season", "query": "The Bear S03", "season": 3}
    {"id": 5, "cmd": "subtitles", "name": "release.mkv", "duration": 2712.5,
     "oshash": "hex or null", "langs": ["sv", "en"], "title": null}
    {"id": 6, "cmd": "close"}

Every request gets exactly one response line:
    {"id": 1, "ok": true, "result": {...}}
    {"id": 1, "ok": false, "error": "..."}

stdout is reserved for protocol lines; all logs and stray prints go to stderr.
"""
from __future__ import annotations

import dataclasses
import json
import os
import sys
import traceback
from pathlib import Path

# Keep the real stdout for protocol frames and redirect anything that prints
# (extgrab defaults to print) to stderr.
_PROTO_OUT = sys.stdout
sys.stdout = sys.stderr


def log(msg: str) -> None:
    print(f"[exco-bridge] {msg}", file=sys.stderr, flush=True)


def emit(obj: dict) -> None:
    _PROTO_OUT.write(json.dumps(obj, ensure_ascii=False) + "\n")
    _PROTO_OUT.flush()


def _bootstrap_extgrab() -> Path:
    here = Path(__file__).resolve()
    candidates: list[Path] = []
    env = os.environ.get("EXCO_EXTGRAB_DIR")
    if env:
        candidates.append(Path(env))
    candidates += [
        here.parent.parent.parent / "extgrab",   # E:\Projekt\exco\sidecar -> E:\Projekt\extgrab
        here.parent.parent / "extgrab",
        Path(r"E:\Projekt\extgrab"),
    ]
    for cand in candidates:
        if (cand / "extgrab" / "__init__.py").exists():
            sys.path.insert(0, str(cand))
            return cand
    raise SystemExit(
        "exco-bridge: hittade inte extgrab-paketet (sätt EXCO_EXTGRAB_DIR till extgrab-roten)"
    )


EXTGRAB_ROOT = _bootstrap_extgrab()

import extgrab  # noqa: E402

from extgrab.cli import infer_cat  # noqa: E402
from extgrab.config import load_config  # noqa: E402
from extgrab.ext_to import ExtTo, Result  # noqa: E402
from extgrab.season import discover_season  # noqa: E402
from extgrab.srt import decode_subtitle, subtitle_problem  # noqa: E402
from extgrab.subs import (  # noqa: E402
    Match,
    SubtitleFinder,
    _clean_text,
    _subtitle_problem,
    parse_release,
)
from extgrab.subtitlecat import SubtitleCat  # noqa: E402
from extgrab.translate import translate_srt  # noqa: E402

# ---------------------------------------------------------------------------
# session state (one Chrome/ExtTo kept alive for the whole app session)
# ---------------------------------------------------------------------------

_state: dict = {
    "ext": None,
    "cfg": None,
    "results": {},      # id -> Result (from search/season)
}


def get_cfg():
    if _state["cfg"] is None:
        cfg = load_config()
        if os.environ.get("EXCO_HEADLESS", "").strip().lower() in ("1", "true", "yes", "on"):
            cfg.headless = True
        _state["cfg"] = cfg
    return _state["cfg"]


def get_ext() -> ExtTo:
    ext = _state["ext"]
    if ext is None:
        cfg = get_cfg()
        # Cloudflare kräver en riktig (headed) Chrome, men fönstret ska inte synas.
        # extgrab parkerar då fönstret utanför skärmen (EXTGRAB_HIDE_WINDOW=1).
        if os.environ.get("EXCO_SHOW_BROWSER", "").strip().lower() not in ("1", "true", "yes", "on"):
            os.environ.setdefault("EXTGRAB_HIDE_WINDOW", "1")
        log(f"startar Chrome-session mot {cfg.ext_base} (headless={cfg.headless}, "
            f"gömd={os.environ.get('EXTGRAB_HIDE_WINDOW') == '1'})")
        ext = ExtTo(cfg, log=log)
        ext.__enter__()
        _state["ext"] = ext
    return ext


def close_ext() -> None:
    ext = _state.get("ext")
    _state["ext"] = None
    if ext is not None:
        try:
            ext.close()
        except Exception as exc:  # pragma: no cover - best effort
            log(f"close fel: {exc}")


def _remember(rows: list[Result]) -> None:
    for row in rows:
        if row.id:
            _state["results"][str(row.id)] = row


def _as_int(value, default=None):
    if value is None or value == "":
        return default
    return int(value)


def _as_float(value, default=None):
    if value is None or value == "":
        return default
    return float(value)


# ---------------------------------------------------------------------------
# commands: catalog
# ---------------------------------------------------------------------------

def cmd_ping(req: dict) -> dict:
    return {
        "pong": True,
        "python": sys.version.split()[0],
        "extgrab": str(EXTGRAB_ROOT),
        "extgrab_version": getattr(extgrab, "__version__", "?"),
    }


def cmd_search(req: dict) -> dict:
    query = str(req.get("query") or "").strip()
    if not query:
        raise ValueError("query saknas")
    raw_cat = req.get("cat")
    cat = None if raw_cat in (None, "", "auto", "all") else str(raw_cat).lower()
    if cat is None:
        cat = infer_cat(query, None)
    page = max(1, int(req.get("page") or 1))
    ext = get_ext()
    rows = ext.search(query, cat, page)
    _remember(rows)
    return {
        "query": query,
        "cat": cat,
        "page": page,
        "results": [dataclasses.asdict(row) for row in rows],
    }


def cmd_magnets(req: dict) -> dict:
    ext = get_ext()
    items = req.get("items") or []
    out = []
    for item in items:
        result = None
        rid = item.get("id")
        if rid not in (None, "") and str(rid) in _state["results"]:
            result = _state["results"][str(rid)]
        elif all(k in item for k in ("id", "title", "url")):
            result = Result(
                id=str(item.get("id") or ""),
                title=str(item.get("title") or ""),
                url=str(item.get("url") or ""),
                size=str(item.get("size") or ""),
                size_bytes=int(item.get("size_bytes") or 0),
                files=int(item.get("files") or 0),
                age=str(item.get("age") or ""),
                seeders=int(item.get("seeders") or 0),
                leechers=int(item.get("leechers") or 0),
                category=str(item.get("category") or ""),
            )
        entry = {"id": str(rid or ""), "title": item.get("title") or "", "magnet": None, "error": None}
        try:
            if result is None:
                raise ValueError("okänd träff (sök igen)")
            entry["magnet"] = ext.magnet(result)
            entry["title"] = result.title
        except Exception as exc:
            entry["error"] = str(exc)
            log(f"magnet misslyckades för {entry['title']!r}: {exc}")
        out.append(entry)
    return {"items": out}


def cmd_discover_season(req: dict) -> dict:
    query = str(req.get("query") or "").strip()
    if not query:
        raise ValueError("query saknas")
    season = _as_int(req.get("season"))
    refresh = bool(req.get("refresh"))
    cfg = get_cfg()
    ext = get_ext()
    plan = discover_season(ext, query, season, log=log, refresh=refresh,
                           cache_ttl=cfg.season_cache_ttl)
    for rows in plan.episodes.values():
        _remember(rows)
    _remember(plan.packs)
    return {
        "query": plan.query,
        "title": plan.title,
        "season": plan.season,
        "show_url": plan.show_url,
        "episodes": {
            str(ep): [dataclasses.asdict(row) for row in rows]
            for ep, rows in sorted(plan.episodes.items())
        },
        "packs": [dataclasses.asdict(row) for row in plan.packs],
    }


# ---------------------------------------------------------------------------
# commands: subtitles (adapted SubtitleFinder.find for a streamed release)
# ---------------------------------------------------------------------------

def _get_finder(cfg=None) -> SubtitleFinder:
    if cfg is None:
        cfg = get_cfg()
    return SubtitleFinder(cfg, log=log)


def _match_dict(match: Match) -> dict:
    return {
        "lang": match.lang,
        "text": match.text,
        "source": match.source,
        "release": match.release or "",
        "sync": getattr(match, "sync", None),
    }


def _os_hash_lookup(finder: SubtitleFinder, oshash: str, want: list[str],
                    duration: float | None, found: dict[str, Match]) -> None:
    try:
        cands = finder.os.search_hash(oshash, want)
    except Exception as exc:
        log(f"OpenSubtitles hash-sökning misslyckades: {exc}")
        return
    for lang, cand in cands.items():
        if lang in found:
            continue
        try:
            text = finder.os.download(cand["file_id"])
        except Exception as exc:
            log(f"OpenSubtitles nedladdning misslyckades [{lang}]: {exc}")
            continue
        problem = _subtitle_problem(text, duration)
        if problem:
            log(f"opensubtitles [{lang}] hash-träff avvisad: {problem}")
            continue
        release = cand.get("release") or cand.get("file_name") or ""
        found[lang] = Match(lang, _clean_text(text), "opensubtitles:hash", release)
        log(f"* [{lang}] OpenSubtitles hash-träff: {release or cand.get('file_id')}")


def _os_name_lookup(finder: SubtitleFinder, info, want: list[str],
                    duration: float | None, found: dict[str, Match]) -> None:
    if not want or not info.title:
        return
    try:
        cands = finder.os.search_name(
            info.title, want, year=info.year,
            season=info.season, episode=info.episode,
        )
    except Exception as exc:
        log(f"OpenSubtitles namn-sökning misslyckades: {exc}")
        return
    for lang, cand in cands.items():
        if lang in found:
            continue
        try:
            text = finder.os.download(cand["file_id"])
        except Exception as exc:
            log(f"OpenSubtitles nedladdning misslyckades [{lang}]: {exc}")
            continue
        problem = _subtitle_problem(text, duration)
        if problem:
            log(f"opensubtitles [{lang}] namn-träff avvisad: {problem}")
            continue
        release = cand.get("release") or cand.get("file_name") or ""
        found[lang] = Match(lang, _clean_text(text), "opensubtitles:name", release)
        log(f"* [{lang}] OpenSubtitles namn-träff: {release or cand.get('file_id')}")


def _cat_lookup(finder: SubtitleFinder, name_stem: str, want: list[str],
                duration: float | None, found: dict[str, Match]) -> None:
    for lang in want:
        if lang in found:
            continue
        try:
            for cand in finder.cat.candidates(name_stem, lang):
                problem = _subtitle_problem(cand["text"], duration)
                if problem:
                    log(f"  subtitlecat [{lang}] avvisad ({problem}): {cand['title']}")
                    continue
                found[lang] = Match(lang, _clean_text(cand["text"]),
                                    f"subtitlecat:{cand['source']}", cand["title"])
                log(f"* [{lang}] subtitlecat-träff: {cand['title']}")
                break
        except Exception as exc:
            log(f"  subtitlecat [{lang}] misslyckades: {exc}")


def _translation_sources(finder: SubtitleFinder, name_stem: str, target: str,
                         found: dict[str, Match], info, duration: float | None):
    """Adapted SubtitleFinder._translation_sources: stream has no local file."""
    ordered = sorted(found.items(), key=lambda item: (item[0] != "en", item[0]))
    for lang, match in ordered:
        if lang == target:
            continue
        if _subtitle_problem(match.text, duration):
            continue
        yield match.text, lang, match.source, match.release

    # No embedded streams are available while streaming (the file is in pieces).

    if target != "en" and finder.os.can_download and info.title:
        try:
            cands = finder.os.search_name(
                info.title, ["en"], year=info.year,
                season=info.season, episode=info.episode,
            )
            for cand in cands.values():
                try:
                    text = finder.os.download(cand["file_id"])
                except Exception as exc:
                    log(f"  opensubtitles engelsk källa misslyckades: {exc}")
                    continue
                if not _subtitle_problem(text, duration):
                    yield (text, "en", "opensubtitles:name",
                           cand.get("release") or cand.get("file_name") or "")
                    break
        except Exception as exc:
            log(f"  opensubtitles engelsk käll-sökning misslyckades: {exc}")

    try:
        for cand in finder.cat.fallback_candidates(name_stem, target):
            src = cand.get("src_lang") or "auto"
            if src == target:
                continue
            problem = _subtitle_problem(cand["text"], duration)
            if problem:
                log(f"  subtitlecat [{target}] fallback avvisad ({problem}): {cand['title']}")
                continue
            yield cand["text"], src, f"subtitlecat:{cand['source']}", cand["title"]
    except Exception as exc:
        log(f"  subtitlecat fallback-sökning misslyckades [{target}]: {exc}")


def _translation_fallback(finder: SubtitleFinder, name_stem: str, target: str,
                          found: dict[str, Match], info, duration: float | None) -> Match | None:
    for text, src_lang, origin, title in _translation_sources(
            finder, name_stem, target, found, info, duration):
        log(f"* [{target}] ingen lagrad undertext; översätter från {src_lang} ({origin})")
        try:
            translated = translate_srt(text, target, source=src_lang or "auto", log=log)
        except Exception as exc:
            log(f"  översättning misslyckades [{target}] från {origin}: {exc}")
            continue
        problem = _subtitle_problem(translated, duration)
        if problem:
            log(f"  översatt undertext avvisad [{target}] från {origin}: {problem}")
            continue
        log(f"* [{target}] maskinöversatt från {src_lang} ({origin})")
        return Match(target, _clean_text(translated),
                     f"translate:{origin}:{src_lang}->{target}", title or "")
    return None


def cmd_subtitles(req: dict) -> dict:
    cfg = get_cfg()
    # OpenSubtitles-uppgifter från excos inställningar går före extgrabs egen
    # konfiguration; tomma fält lämnar extgrabs config/EXTGRAB_OPENSUBTITLES_*
    # orörda. Vi ändrar en kopia så att cachade get_cfg() aldrig muteras.
    overrides = {}
    for key in ("os_api_key", "os_user", "os_password"):
        value = req.get(key)
        if value is not None and str(value).strip():
            overrides[key] = str(value) if key == "os_password" else str(value).strip()
    if overrides:
        cfg = dataclasses.replace(cfg, **overrides)
    finder = _get_finder(cfg)
    name = str(req.get("name") or "").strip()
    if not name:
        raise ValueError("name saknas")
    name_stem = Path(name).stem
    info = parse_release(name_stem)
    if req.get("title"):
        info.title = str(req["title"]).strip()
    for key in ("year", "season", "episode"):
        val = _as_int(req.get(key))
        if val is not None:
            setattr(info, key, val)
    duration = _as_float(req.get("duration"))
    oshash = str(req.get("oshash") or "").strip() or None
    raw_langs = req.get("langs") or cfg.lang or ["sv", "en"]
    translate_fallback = cfg.translate_fallback
    if req.get("translate_fallback") is not None:
        translate_fallback = bool(req.get("translate_fallback"))
    langs: list[str] = []
    for lang in raw_langs:
        code = str(lang).strip().lower()
        if code and code not in langs:
            langs.append(code)

    log(f"undertexter för {name_stem!r}: språk={langs} duration={duration} "
        f"oshash={oshash or '-'} år={info.year} säsong={info.season} avsnitt={info.episode}")

    found: dict[str, Match] = {}

    # 1-2: OpenSubtitles (hash, then name)
    if finder.os.can_download:
        if oshash:
            _os_hash_lookup(finder, oshash, [l for l in langs if l not in found], duration, found)
        else:
            log("* ingen oshash angiven – hoppar över hash-sökning")
        remaining = [l for l in langs if l not in found]
        if remaining:
            _os_name_lookup(finder, info, remaining, duration, found)
    else:
        log("* OpenSubtitles är inte konfigurerat (fyll i API-nyckel/användare/lösenord i "
            "excos inställningar eller sätt EXTGRAB_OPENSUBTITLES_*) – hash/namn hoppas över, "
            "använder subtitlecat")

    # 3: subtitlecat
    _cat_lookup(finder, name_stem, [l for l in langs if l not in found], duration, found)

    # 4: machine translation fallback
    if translate_fallback:
        for lang in [l for l in langs if l not in found]:
            try:
                match = _translation_fallback(finder, name_stem, lang, found, info, duration)
            except Exception as exc:
                log(f"  översättnings-fallback misslyckades [{lang}]: {exc}")
                continue
            if match is not None:
                found[lang] = match

    return {
        "matches": {lang: _match_dict(found[lang]) for lang in langs if lang in found},
        "missing": [lang for lang in langs if lang not in found],
        "duration": duration,
        "oshash": oshash,
        "open_subtitles": bool(finder.os.can_download),
        "translate_fallback": bool(translate_fallback),
    }


def cmd_close(req: dict) -> dict:
    close_ext()
    return {"closed": True}


HANDLERS = {
    "ping": cmd_ping,
    "search": cmd_search,
    "magnets": cmd_magnets,
    "discover_season": cmd_discover_season,
    "subtitles": cmd_subtitles,
    "close": cmd_close,
}


def main() -> int:
    emit({"event": "ready", "extgrab": str(EXTGRAB_ROOT)})
    try:
        for raw in sys.stdin:
            line = raw.strip()
            if not line:
                continue
            req_id = None
            try:
                req = json.loads(line)
                if not isinstance(req, dict):
                    raise ValueError("förväntade ett JSON-objekt")
                req_id = req.get("id")
                cmd = str(req.get("cmd") or "")
                handler = HANDLERS.get(cmd)
                if handler is None:
                    raise ValueError(f"okänt kommando: {cmd!r}")
                result = handler(req)
                emit({"id": req_id, "ok": True, "result": result})
            except Exception as exc:
                log(traceback.format_exc())
                emit({"id": req_id, "ok": False, "error": f"{type(exc).__name__}: {exc}"})
    finally:
        close_ext()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
