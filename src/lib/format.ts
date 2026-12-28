export function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = n;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value >= 100 || i === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[i]}`;
}

export function fmtSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return "0 B/s";
  return `${fmtBytes(bps)}/s`;
}

export function fmtDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "0:00";
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function fmtDate(unixSec: number): string {
  if (!unixSec) return "";
  const d = new Date(unixSec * 1000);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

const LANG_LABELS: Record<string, string> = {
  sv: "Swedish",
  swe: "Swedish",
  en: "English",
  eng: "English",
  no: "Norwegian",
  nb: "Norwegian",
  da: "Danish",
  dan: "Danish",
  fi: "Finnish",
  fin: "Finnish",
  de: "German",
  ger: "German",
  fr: "French",
  fre: "French",
  es: "Spanish",
  spa: "Spanish",
  it: "Italian",
  ita: "Italian",
  nl: "Dutch",
  dut: "Dutch",
  pl: "Polish",
  pol: "Polish",
  pt: "Portuguese",
  por: "Portuguese",
  ru: "Russian",
  rus: "Russian",
  ar: "Arabic",
  ara: "Arabic",
  tr: "Turkish",
  tur: "Turkish",
  zh: "Chinese",
  chi: "Chinese",
  ja: "Japanese",
  jpn: "Japanese",
  ko: "Korean",
  kor: "Korean",
};

export function langLabel(code: string): string {
  const c = (code || "").toLowerCase();
  if (LANG_LABELS[c]) return LANG_LABELS[c];
  if (c.length === 2) return c.toUpperCase();
  return c ? c.charAt(0).toUpperCase() + c.slice(1) : "";
}

export function sourceLabel(source: string): string {
  if (source === "cache") return "Cached";
  if (source.startsWith("opensubtitles:hash")) return "OpenSubtitles · hash";
  if (source.startsWith("opensubtitles:name")) return "OpenSubtitles · name";
  if (source.startsWith("subtitlecat")) return "SubtitleCat";
  if (source.startsWith("translate:")) {
    const rest = source.slice("translate:".length);
    const m = /:([a-zA-Z-]+)->([a-zA-Z-]+)$/.exec(rest);
    if (m) {
      const origin = rest.slice(0, m.index);
      const from = langLabel(m[1]);
      const to = langLabel(m[2]);
      return origin ? `Translated · ${from} → ${to} (${sourceLabel(origin)})` : `Translated · ${from} → ${to}`;
    }
    return "Machine translated";
  }
  return source;
}
