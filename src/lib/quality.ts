/** True when a release title matches the user's preferred quality (regex or plain text). */
export function matchesQuality(title: string, quality: string): boolean {
  const q = quality.trim();
  if (!q) return false;
  try {
    return new RegExp(q, "i").test(title);
  } catch {
    return title.toLowerCase().includes(q.toLowerCase());
  }
}
