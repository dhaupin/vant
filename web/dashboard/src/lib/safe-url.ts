/**
 * Return an absolute http(s) URL, or null for anything else. Used before a
 * value becomes an anchor href so javascript:, data:, and protocol-relative
 * strings never reach the browser as links.
 */
export function safeExternalUrl(value: string | null | undefined): string | null {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}
