import { unwrapResult } from "../../lib/action-result";

/**
 * Pure helpers for the operator-only /files page (prd-web.md §14).
 *
 * Storage tools resolve from the pod process cwd, so page paths stay relative
 * to `models/` and the page sends `models/<path>` to the door. Nothing here
 * invents rows: a malformed pod answer returns null and becomes a shape error.
 */

export const TMP_SPACES = ["workspace", "shared"] as const;
export type TmpSpace = (typeof TMP_SPACES)[number];
export const FILE_PREVIEW_LIMIT = 4000;
export const PRIVATE_MODELS_HIDDEN_REASON =
  "Private models are hidden by the dashboard setting. Turn on Show private models in Settings.";

export interface StorageDirQuery {
  dir: string;
  listArg: string;
}

export type StorageDirResult =
  | ({ ok: true } & StorageDirQuery)
  | { ok: false; reason: string };

export type StorageFileResult =
  | { ok: true; path: string; arg: string }
  | { ok: false; reason: string };

export interface FilePreview {
  text: string;
  totalLength: number;
  truncated: boolean;
  missing?: boolean;
}

export interface TmpFilePreview {
  name: string;
  space: string;
  content: FilePreview;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function stripModelsPrefix(raw: string): { value: string } | { reason: string } {
  const text = raw.trim();
  if (!text) return { value: "" };
  if (text.includes("\0") || text.includes("\\")) {
    return { reason: "Use a relative path under models with / separators." };
  }
  if (text.startsWith("/")) {
    if (text === "/models") return { value: "" };
    if (text.startsWith("/models/")) return { value: text.slice("/models/".length) };
    return { reason: "Use a relative path under models, not an absolute path." };
  }
  if (text === "models") return { value: "" };
  if (text.startsWith("models/")) return { value: text.slice("models/".length) };
  return { value: text };
}

function isPrivateModelPath(value: string): boolean {
  return value === "private" || value.startsWith("private/");
}

export function normalizeStorageDir(input: string, showPrivateModels = true): StorageDirResult {
  const stripped = stripModelsPrefix(input);
  if ("reason" in stripped) return { ok: false, reason: stripped.reason };
  const trimmed = stripped.value.replace(/\/+$/, "");
  if (trimmed === "" || trimmed === ".") {
    return { ok: true, dir: "", listArg: "models/*" };
  }
  const parts = trimmed.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    return { ok: false, reason: "Directory must stay inside models and cannot contain .. or empty segments." };
  }
  const dir = parts.join("/");
  if (!showPrivateModels && isPrivateModelPath(dir)) {
    return { ok: false, reason: PRIVATE_MODELS_HIDDEN_REASON };
  }
  return { ok: true, dir, listArg: `models/${dir}/*` };
}

export function normalizeStorageFile(input: string, showPrivateModels = true): StorageFileResult {
  const stripped = stripModelsPrefix(input);
  if ("reason" in stripped) return { ok: false, reason: stripped.reason };
  if (stripped.value.endsWith("/")) {
    return { ok: false, reason: "Enter a file path under models, not a directory." };
  }
  const trimmed = stripped.value.replace(/\/+$/, "");
  if (trimmed === "" || trimmed === ".") {
    return { ok: false, reason: "Enter a file path under models." };
  }
  const parts = trimmed.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    return { ok: false, reason: "File path must stay inside models and cannot contain .. or empty segments." };
  }
  const path = parts.join("/");
  if (!showPrivateModels && isPrivateModelPath(path)) {
    return { ok: false, reason: PRIVATE_MODELS_HIDDEN_REASON };
  }
  return { ok: true, path, arg: `models/${path}` };
}

export function visibleStorageEntries(
  entries: string[],
  dir: string,
  showPrivateModels: boolean,
): string[] {
  if (showPrivateModels) return entries;
  if (dir === "" || dir === ".") return entries.filter((name) => name !== "private");
  return entries;
}

function entryName(value: unknown): string | null {
  const raw =
    typeof value === "string"
      ? value.trim()
      : isRecord(value) && typeof value.path === "string"
        ? value.path.trim()
        : "";
  if (!raw) return null;
  const parts = raw.replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean);
  if (parts.length === 0) return null;
  const name = parts[parts.length - 1];
  return name === "." || name === ".." ? null : name;
}

export function storageRows(raw: unknown): string[] | null {
  const value = unwrapResult(raw);
  if (!Array.isArray(value)) return null;
  const rows: string[] = [];
  for (const item of value) {
    const name = entryName(item);
    if (!name) return null;
    rows.push(name);
  }
  return rows;
}

export function makePreview(text: string, max = FILE_PREVIEW_LIMIT): FilePreview {
  const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : FILE_PREVIEW_LIMIT;
  return {
    text: text.slice(0, limit),
    totalLength: text.length,
    truncated: text.length > limit,
  };
}

export function parseStorageContent(raw: unknown): FilePreview | null {
  const value = unwrapResult(raw);
  if (value === null) {
    return { text: "", totalLength: 0, truncated: false, missing: true };
  }
  if (typeof value !== "string") return null;
  return makePreview(value);
}

export function tmpListFrom(raw: unknown): string[] | null {
  const value = unwrapResult(raw);
  if (!isRecord(value) || !Array.isArray(value.files)) return null;
  const names: string[] = [];
  for (const item of value.files) {
    const name =
      typeof item === "string"
        ? item.trim()
        : isRecord(item) && typeof item.name === "string"
          ? item.name.trim()
          : "";
    if (!name) return null;
    names.push(name);
  }
  return names;
}

export function tmpFileFrom(raw: unknown): TmpFilePreview | null {
  const value = unwrapResult(raw);
  if (!isRecord(value)) return null;
  if (typeof value.name !== "string" || !value.name.trim()) return null;
  if (typeof value.space !== "string" || !value.space.trim()) return null;
  if (typeof value.content !== "string") return null;
  return {
    name: value.name.trim(),
    space: value.space.trim(),
    content: makePreview(value.content),
  };
}

export const TMP_NAME_MAX = 255;
export const TMP_CONTENT_MAX = 1024 * 1024;

export type TmpNameResult =
  | { ok: true; name: string }
  | { ok: false; reason: string };

export type TmpActionBuild =
  | { ok: true; tool: string; args: Record<string, unknown> }
  | { ok: false; error: string };

/** Keep tmp names flat and inside the chosen space, matching lib/tmp.js. */
export function normalizeTmpName(input: string): TmpNameResult {
  const name = input.trim();
  if (!name) return { ok: false, reason: "Enter a file name for the tmp space." };
  if (name.length > TMP_NAME_MAX) {
    return { ok: false, reason: `Tmp file names must be ${TMP_NAME_MAX} characters or fewer.` };
  }
  if (name.includes("\0") || name.includes("/") || name.includes("\\") || name.includes("..")) {
    return {
      ok: false,
      reason: "Tmp file names stay flat inside the space: no slashes, backslashes, or '..'.",
    };
  }
  if (name === ".") return { ok: false, reason: "Enter a file name, not a folder." };
  return { ok: true, name };
}

function validTmpSpace(space: string): space is TmpSpace {
  return (TMP_SPACES as readonly string[]).includes(space);
}

export function buildTmpPut(space: string, nameInput: string, content: string): TmpActionBuild {
  if (!validTmpSpace(space)) return { ok: false, error: "Choose workspace or shared." };
  const name = normalizeTmpName(nameInput);
  if (!name.ok) return { ok: false, error: name.reason };
  if (content.length > TMP_CONTENT_MAX) {
    return {
      ok: false,
      error: `Tmp file content must be ${TMP_CONTENT_MAX} characters or fewer.`,
    };
  }
  return {
    ok: true,
    tool: "vant_tmp_put",
    args: { space, name: name.name, content },
  };
}

export function buildTmpDelete(space: string, nameInput: string): TmpActionBuild {
  if (!validTmpSpace(space)) return { ok: false, error: "Choose workspace or shared." };
  const name = normalizeTmpName(nameInput);
  if (!name.ok) return { ok: false, error: name.reason };
  return {
    ok: true,
    tool: "vant_tmp_delete",
    args: { space, name: name.name },
  };
}

export function buildTmpClear(space: string): TmpActionBuild {
  if (!validTmpSpace(space)) return { ok: false, error: "Choose workspace or shared." };
  return { ok: true, tool: "vant_tmp_clear", args: { space } };
}
