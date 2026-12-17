/**
 * Plain display helpers for dashboard detail values.
 *
 * The pod's machine fields stay true to their values, while the page reads
 * them as words instead of raw JSON snippets or type codes.
 */

import type { ActionResult } from "./action-result";

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

/** Make a field name readable without changing its meaning. */
export function plainLabel(value: string): string {
  const words = value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\bid\b/gi, "ID");
  if (!words) return "";
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Turn machine underscores into spaces for display. */
export function plainValueText(value: string): string {
  return value.replace(/_/g, " ").replace(/\s+/g, " ").trim();
}

function valueText(value: unknown, humanizeStrings = false): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return humanizeStrings ? plainValueText(value) : value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "";
    if (value.every((item) => item === null || isScalar(item))) {
      return value
        .map((item) => {
          if (item === null) return "none";
          const text = String(item);
          return humanizeStrings ? plainValueText(text) : text.trim();
        })
        .filter(Boolean)
        .join(", ");
    }
    return `${value.length} items`;
  }
  if (isRecord(value)) {
    return Object.entries(value)
      .filter(([, item]) => item !== null && item !== undefined && item !== "")
      .map(([key, item]) => {
        const shown = valueText(item, humanizeStrings);
        return shown ? `${plainLabel(key)}: ${shown}` : "";
      })
      .filter(Boolean)
      .join(" · ");
  }
  return "";
}

/** One readable line for a detail object or value; never raw JSON. */
export function plainDetail(
  detail: unknown,
  emptyText = "No extra details.",
  humanizeStrings = false,
): string {
  if (isRecord(detail)) {
    const parts = Object.entries(detail)
      .filter(([, value]) => value !== null && value !== undefined && value !== "")
      .map(([key, value]) => {
        const shown = valueText(value, humanizeStrings);
        return shown ? `${plainLabel(key)}: ${shown}` : "";
      })
      .filter(Boolean);
    return parts.length > 0 ? parts.join(" · ") : emptyText;
  }
  return valueText(detail, humanizeStrings) || emptyText;
}

/** Readable workspace address from a geometry string or object. */
export function plainGeometryAddress(geometry: unknown): string | null {
  if (typeof geometry === "string") return plainValueText(geometry) || null;
  if (!isRecord(geometry)) return null;
  const address = typeof geometry.address === "string" ? geometry.address.trim() : "";
  if (address) return address;
  return plainDetail(geometry, "") || null;
}

/** Readable island label from the pod's island roster rows. */
export function plainIslandLabel(raw: unknown): string | null {
  if (typeof raw === "string") return raw.trim() || null;
  if (!isRecord(raw)) return null;
  const name =
    (typeof raw.name === "string" && raw.name.trim()) ||
    (typeof raw.key === "string" && raw.key.trim()) ||
    (typeof raw.id === "string" && raw.id.trim()) ||
    "";
  if (!name) return plainDetail(raw, "Unnamed island");
  const meta: string[] = [];
  if (typeof raw.type === "string" && raw.type.trim()) meta.push(plainValueText(raw.type));
  if (typeof raw.source === "string" && raw.source.trim()) {
    meta.push(`from ${plainValueText(raw.source)}`);
  }
  const base = meta.length > 0 ? `${name} (${meta.join(", ")})` : name;
  const triggers = Array.isArray(raw.triggers)
    ? raw.triggers
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim())
    : [];
  return triggers.length > 0 ? `${base} · triggers: ${triggers.join(", ")}` : base;
}

/**
 * Show an action result as plain words. Refusals drop the typed code prefix
 * and raw JSON blob; successful object answers become readable key/value text.
 * Callers can map known refusal codes to a clearer sentence.
 */
export function plainActionResult(
  result: ActionResult,
  codeText: Record<string, string> = {},
): string {
  if (!result.bad) {
    try {
      const parsed = JSON.parse(result.text) as unknown;
      if (parsed && typeof parsed === "object") return plainDetail(parsed, result.text);
    } catch {
      /* not JSON: show the plain text as returned */
    }
    return result.text;
  }
  const line = result.text.split("\n")[0]?.trim() ?? "";
  const code = /^refused — ([A-Z][A-Z0-9_]+): /.exec(line)?.[1];
  if (code && codeText[code]) return codeText[code];
  return line
    .replace(/^refused — [A-Z][A-Z0-9_]+: /, "The pod refused this action: ")
    .replace(/^refused — /, "The pod refused this action: ");
}
