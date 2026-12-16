import { useState } from "react";
import { exec } from "../../api";
import { useOperatorSeat } from "../../frame/conn";
import { actionErrorText, actionResult, type ActionResult } from "../../lib/action-result";

/**
 * Guided C3 brain files and backups controls (all 18 vant_brain_* tools).
 *
 * Read-class at the guest door (the only tools non-operator guests see):
 *   vant_brain_my_get { name }, vant_brain_my_list {}
 * Write-class read-labeled tools (operator-only at the guest door):
 *   vant_brain_backups {}, vant_brain_my_stuff {}, vant_brain_your_stuff {},
 *   vant_brain_handlers {}, vant_brain_get_file { name }, vant_brain_list_files {}
 * Writes (operator-only, review/confirm):
 *   vant_brain_backup { path, password? }, vant_brain_restore { path, password? },
 *   vant_brain_stash { data: object }, vant_brain_clear {},
 *   vant_brain_clear_handlers {}, vant_brain_my_drop { name, content },
 *   vant_brain_drop_file { name, content }, vant_brain_delete_file { name },
 *   vant_brain_clear_dropbox {}, vant_brain_update_my_stuff { key, content }
 */

export type BrainAdminAction =
  | "backups"
  | "myStuff"
  | "yourStuff"
  | "handlers"
  | "myGet"
  | "myList"
  | "getFile"
  | "listFiles"
  | "backup"
  | "restore"
  | "stash"
  | "clear"
  | "clearHandlers"
  | "myDrop"
  | "dropFile"
  | "deleteFile"
  | "clearDropbox"
  | "updateMyStuff";

export interface BrainAdminFields {
  path?: string;
  password?: string;
  data?: string;
  key?: string;
  content?: string;
  name?: string;
}

export const BRAIN_ADMIN_ACTIONS: ReadonlyArray<{
  action: BrainAdminAction;
  tool: string;
  label: string;
  short: string;
  write: boolean;
}> = [
  { action: "backups", tool: "vant_brain_backups", label: "List brain backups", short: "backups", write: false },
  { action: "myStuff", tool: "vant_brain_my_stuff", label: "Read my stuff", short: "my stuff", write: false },
  { action: "yourStuff", tool: "vant_brain_your_stuff", label: "Read temp stash", short: "stash", write: false },
  { action: "handlers", tool: "vant_brain_handlers", label: "Read registered handlers", short: "handlers", write: false },
  { action: "myGet", tool: "vant_brain_my_get", label: "Read a private file", short: "private file", write: false },
  { action: "myList", tool: "vant_brain_my_list", label: "List private files", short: "private files", write: false },
  { action: "getFile", tool: "vant_brain_get_file", label: "Read a dropbox file", short: "dropbox file", write: false },
  { action: "listFiles", tool: "vant_brain_list_files", label: "List dropbox files", short: "dropbox files", write: false },
  { action: "backup", tool: "vant_brain_backup", label: "Back up the brain", short: "backup", write: true },
  { action: "restore", tool: "vant_brain_restore", label: "Restore from a backup", short: "restore", write: true },
  { action: "stash", tool: "vant_brain_stash", label: "Stash temp work", short: "stash", write: true },
  { action: "clear", tool: "vant_brain_clear", label: "Clear temp stash", short: "clear stash", write: true },
  { action: "clearHandlers", tool: "vant_brain_clear_handlers", label: "Clear handlers", short: "clear handlers", write: true },
  { action: "myDrop", tool: "vant_brain_my_drop", label: "Save a private file", short: "private save", write: true },
  { action: "dropFile", tool: "vant_brain_drop_file", label: "Save a dropbox file", short: "dropbox save", write: true },
  { action: "deleteFile", tool: "vant_brain_delete_file", label: "Delete a dropbox file", short: "delete", write: true },
  { action: "clearDropbox", tool: "vant_brain_clear_dropbox", label: "Clear the dropbox", short: "clear dropbox", write: true },
  { action: "updateMyStuff", tool: "vant_brain_update_my_stuff", label: "Update my stuff file", short: "my stuff save", write: true },
];

const EMPTY_TEXT: Record<BrainAdminAction, string> = {
  backups: "The pod returned no brain backups.",
  myStuff: "The pod returned no personal brain data.",
  yourStuff: "The pod returned no temp stash.",
  handlers: "The pod returned no registered handlers.",
  myGet: "The pod returned no private file details.",
  myList: "The pod returned no private files.",
  getFile: "The pod returned no dropbox file details.",
  listFiles: "The pod returned no dropbox files.",
  backup: "Backup finished. The pod returned no backup details.",
  restore: "Restore finished. The pod returned no restore details.",
  stash: "Stash saved. The pod returned no stash details.",
  clear: "Temp stash clear requested. The pod returned no details.",
  clearHandlers: "Handler clear requested. The pod returned no details.",
  myDrop: "Private file saved. The pod returned no save details.",
  dropFile: "Dropbox file saved. The pod returned no save details.",
  deleteFile: "Dropbox file deleted. The pod returned no delete details.",
  clearDropbox: "Dropbox clear requested. The pod returned no details.",
  updateMyStuff: "Personal brain file updated. The pod returned no update details.",
};

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]*$/;
const REPO_PATH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

export type BrainAdminBuild =
  | { ok: true; action: BrainAdminAction; tool: string; args: Record<string, unknown> }
  | { ok: false; error: string };

function clean(value?: string): string {
  return (value ?? "").trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseSafeName(
  raw: string | undefined,
  missing: string,
): { ok: true; value: string } | { ok: false; error: string } {
  const name = clean(raw);
  if (!name) return { ok: false, error: missing };
  if (name.length > 100) {
    return { ok: false, error: "Name must be 100 characters or fewer." };
  }
  if (name.includes("..") || /[\\/]/.test(name) || !SAFE_SEGMENT_RE.test(name)) {
    return {
      ok: false,
      error:
        "Names must be one safe segment: start with a letter or number, then letters, numbers, spaces, dots, dashes, or underscores. No slashes or '..'.",
    };
  }
  return { ok: true, value: name };
}

function parseRepoPath(raw: string | undefined): { ok: true; value: string } | { ok: false; error: string } {
  const value = clean(raw);
  if (!value) return { ok: false, error: "Enter a backup image path." };
  if (value.length > 260) {
    return { ok: false, error: "Backup path must be 260 characters or fewer." };
  }
  if (
    value.startsWith("/") ||
    /^[A-Za-z]:/.test(value) ||
    value.includes("\\") ||
    value.includes("..") ||
    !REPO_PATH_RE.test(value) ||
    value.split("/").some((segment) => !segment || segment === ".")
  ) {
    return {
      ok: false,
      error:
        "Backup paths must be repo-relative: use letters, numbers, dots, dashes, underscores, and / between folders. No absolute paths, spaces, backslashes, or '..'.",
    };
  }
  return { ok: true, value };
}

function parseStashData(raw: string | undefined): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const value = clean(raw);
  if (!value) return { ok: false, error: "Enter stash data as a JSON object." };
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isRecord(parsed)) return { ok: false, error: "Stash data must be a JSON object." };
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, error: "Stash data is not valid JSON." };
  }
}

/** True when the chosen action changes state and needs an operator review. */
export function isBrainAdminWrite(action: BrainAdminAction): boolean {
  return BRAIN_ADMIN_ACTIONS.find((item) => item.action === action)?.write === true;
}

/** Build exact arguments for one of the eighteen vant_brain_* tools. */
export function buildBrainAdminAction(
  action: BrainAdminAction,
  fields: BrainAdminFields,
): BrainAdminBuild {
  const tool = BRAIN_ADMIN_ACTIONS.find((item) => item.action === action)?.tool;
  if (!tool) return { ok: false, error: "Choose a brain files action." };

  if (action === "backups" || action === "myStuff" || action === "yourStuff" || action === "handlers" || action === "myList" || action === "listFiles") {
    return { ok: true, action, tool, args: {} };
  }

  if (action === "myGet" || action === "getFile" || action === "deleteFile") {
    const name = parseSafeName(fields.name, "Enter a file name.");
    if (!name.ok) return name;
    return { ok: true, action, tool, args: { name: name.value } };
  }

  if (action === "myDrop" || action === "dropFile") {
    const name = parseSafeName(fields.name, "Enter a file name.");
    if (!name.ok) return name;
    const content = fields.content ?? "";
    if (!content.trim()) return { ok: false, error: "Enter file content." };
    return { ok: true, action, tool, args: { name: name.value, content } };
  }

  if (action === "updateMyStuff") {
    const key = parseSafeName(fields.key, "Enter a file key.");
    if (!key.ok) return key;
    const content = fields.content ?? "";
    if (!content.trim()) return { ok: false, error: "Enter file content." };
    return { ok: true, action, tool, args: { key: key.value, content } };
  }

  if (action === "backup" || action === "restore") {
    const path = parseRepoPath(fields.path);
    if (!path.ok) return path;
    const args: Record<string, unknown> = { path: path.value };
    const password = fields.password ?? "";
    if (password) args.password = password;
    return { ok: true, action, tool, args };
  }

  if (action === "stash") {
    const data = parseStashData(fields.data);
    if (!data.ok) return data;
    return { ok: true, action, tool, args: { data: data.value } };
  }

  if (action === "clear" || action === "clearHandlers" || action === "clearDropbox") {
    return { ok: true, action, tool, args: {} };
  }

  return { ok: false, error: "Choose a brain files action." };
}

/** Call one vant_brain_* tool through the shared action-result rule. */
export async function runBrainAdminAction(
  action: BrainAdminAction,
  fields: BrainAdminFields,
): Promise<ActionResult> {
  const built = buildBrainAdminAction(action, fields);
  if (!built.ok) return { text: built.error, bad: true };
  try {
    const raw = await exec(built.tool, built.args);
    return actionResult(raw, { emptyText: EMPTY_TEXT[action] });
  } catch (err) {
    return { text: actionErrorText(err), bad: true };
  }
}

function warningFor(action: BrainAdminAction): string | null {
  switch (action) {
    case "backup":
      return "This writes an encrypted brain backup image to disk. Review it, then confirm.";
    case "restore":
      return "This validates the backup image and restores brain state from it. It can overwrite current brain files. Review it, then confirm.";
    case "stash":
      return "This replaces the temp stash with the JSON data below. Review it, then confirm.";
    case "clear":
      return "This clears the temp stash. Review it, then confirm.";
    case "clearHandlers":
      return "This clears all registered brain handlers. Review it, then confirm.";
    case "myDrop":
      return "This saves a private file in myStuff. If a file with this name exists, it is replaced. Review it, then confirm.";
    case "dropFile":
      return "This saves a shared dropbox file. If a file with this name exists, it is replaced. Review it, then confirm.";
    case "deleteFile":
      return "This deletes the dropbox file with this name. Review it, then confirm.";
    case "clearDropbox":
      return "This deletes all files in the shared dropbox. Review it, then confirm.";
    case "updateMyStuff":
      return "This updates a personal brain file in my stuff. If a file with this key exists, it is replaced. Review it, then confirm.";
    default:
      return null;
  }
}

const READ_BUTTON: Partial<Record<BrainAdminAction, string>> = {
  backups: "List backups",
  myStuff: "Read my stuff",
  yourStuff: "Read temp stash",
  handlers: "Read handlers",
  myGet: "Read private file",
  myList: "List private files",
  getFile: "Read dropbox file",
  listFiles: "List dropbox files",
};

const FIELD_LABEL = "mt-3 block text-xs font-medium text-ink-soft";
const FIELD_INPUT =
  "mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink outline-none focus:border-accent";

function fileFieldLabel(action: BrainAdminAction): string {
  if (action === "getFile" || action === "deleteFile") return "Dropbox file name";
  if (action === "dropFile") return "Dropbox file name";
  if (action === "myGet" || action === "myDrop") return "Private file name";
  return "File name";
}

export function BrainAdminPanel({
  caps,
}: {
  caps: Array<{ name: string; allowed?: boolean; description?: string; guestClass?: string }>;
}) {
  const operatorSeat = useOperatorSeat();
  const allowed = new Set(
    caps.filter((cap) => cap.allowed !== false).map((cap) => cap.name),
  );
  const guestReads = new Set(
    caps.filter((cap) => cap.allowed !== false && cap.guestClass === "read").map((cap) => cap.name),
  );
  const lockedForGuest = (item: (typeof BRAIN_ADMIN_ACTIONS)[number]) =>
    item.write || !guestReads.has(item.tool);
  const hasLockedWrite = !operatorSeat && BRAIN_ADMIN_ACTIONS.some(
    (item) => allowed.has(item.tool) && lockedForGuest(item),
  );
  const available = BRAIN_ADMIN_ACTIONS.filter((item) => {
    if (!allowed.has(item.tool)) return false;
    if (!operatorSeat && lockedForGuest(item)) return false;
    return true;
  });
  const initial = available[0]?.action ?? "backups";
  const [action, setAction] = useState<BrainAdminAction>(initial);
  const [fields, setFields] = useState<BrainAdminFields>({});
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<ActionResult | null>(null);

  if (available.length === 0 && !hasLockedWrite) return null;
  const active = available.find((item) => item.action === action) ?? (available[0] ?? null);
  const needsConfirm = active ? isBrainAdminWrite(active.action) : false;

  const setField = (key: keyof BrainAdminFields, value: string) => {
    setFields((previous) => ({ ...previous, [key]: value }));
    setConfirm(false);
    setOut(null);
  };

  const run = async () => {
    if (!active) return;
    if (!operatorSeat && lockedForGuest(active)) {
      setOut({ text: "Brain files and backups need an operator seat.", bad: true });
      setConfirm(false);
      return;
    }
    const built = buildBrainAdminAction(active.action, fields);
    if (!built.ok) {
      setOut({ text: built.error, bad: true });
      setConfirm(false);
      return;
    }
    if (needsConfirm && !confirm) {
      setConfirm(true);
      setOut(null);
      return;
    }
    setBusy(true);
    setOut(null);
    try {
      setOut(await runBrainAdminAction(active.action, fields));
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  };

  const warning = active ? warningFor(active.action) : null;
  const buttonText = busy
    ? "Running…"
    : needsConfirm
      ? `${confirm ? "Confirm" : "Review"} ${active?.short ?? "action"}`
      : active
        ? (READ_BUTTON[active.action] ?? "Run action")
        : "Run action";

  const needsFilePath = active?.action === "backup" || active?.action === "restore";
  const needsName =
    active?.action === "myGet" ||
    active?.action === "getFile" ||
    active?.action === "deleteFile" ||
    active?.action === "myDrop" ||
    active?.action === "dropFile";
  const needsContent =
    active?.action === "myDrop" ||
    active?.action === "dropFile" ||
    active?.action === "updateMyStuff";

  return (
    <section
      className="mt-2 rounded-lg border border-line bg-surface p-4"
      data-testid="brain-admin-panel"
    >
      <h2 className="text-sm font-semibold">Brain files and backups</h2>
      <p className="mt-1 text-xs text-ink-soft">
        Read-safe private file tools stay open. Other brain admin reads, plus backup,
        restore, drop, delete, clear, and update actions, need an operator seat and review.
      </p>

      {hasLockedWrite ? (
        <div
          className="mt-3 rounded border border-line bg-paper p-3 text-xs text-ink-soft"
          data-testid="brain-admin-operator-gate"
        >
          <p className="font-medium text-ink">Brain files and backups need an operator seat</p>
          <p className="mt-1">
            Read-safe private file tools stay available here. Backups, personal files,
            temp stash, handlers, and dropbox reads are write-class at the guest door.
            Sign in with an admin account and bind an operator seat in Settings to use
            them and to run backup, restore, drop, delete, clear, and update actions.
          </p>
        </div>
      ) : null}

      {active ? (
        <>
          <label className={FIELD_LABEL}>
            Action
            <select
              value={active.action}
              onChange={(event) => {
                setAction(event.target.value as BrainAdminAction);
                setFields({});
                setConfirm(false);
                setOut(null);
              }}
              className={FIELD_INPUT}
            >
              {available.map((item) => (
                <option key={item.action} value={item.action}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>

          {needsFilePath ? (
            <>
              <label className={FIELD_LABEL}>
                {active.action === "backup" ? "Backup image path (repo-relative)" : "Backup image path"}
                <input
                  value={fields.path ?? ""}
                  onChange={(event) => setField("path", event.target.value)}
                  placeholder="backups/brain.img"
                  className={FIELD_INPUT}
                />
              </label>
              <label className={FIELD_LABEL}>
                Password (optional; defaults to VANT_BRAIN_PASSWORD)
                <input
                  type="password"
                  value={fields.password ?? ""}
                  onChange={(event) => setField("password", event.target.value)}
                  placeholder="Leave blank for the env password"
                  autoComplete="off"
                  className={FIELD_INPUT}
                />
              </label>
            </>
          ) : null}

          {needsName ? (
            <label className={FIELD_LABEL}>
              {fileFieldLabel(active.action)}
              <input
                value={fields.name ?? ""}
                onChange={(event) => setField("name", event.target.value)}
                placeholder={active.action === "myGet" ? "note.md" : "shared.txt"}
                className={FIELD_INPUT}
              />
            </label>
          ) : null}

          {active.action === "updateMyStuff" ? (
            <label className={FIELD_LABEL}>
              File key
              <input
                value={fields.key ?? ""}
                onChange={(event) => setField("key", event.target.value)}
                placeholder="identity"
                className={FIELD_INPUT}
              />
            </label>
          ) : null}

          {needsContent ? (
            <label className={FIELD_LABEL}>
              File content
              <textarea
                rows={6}
                value={fields.content ?? ""}
                onChange={(event) => setField("content", event.target.value)}
                placeholder="Write the file content."
                spellCheck={false}
                className={`${FIELD_INPUT} font-mono text-xs`}
              />
            </label>
          ) : null}

          {active.action === "stash" ? (
            <label className={FIELD_LABEL}>
              Stash data (JSON object)
              <textarea
                rows={5}
                value={fields.data ?? ""}
                onChange={(event) => setField("data", event.target.value)}
                placeholder='{"task":"notes"}'
                spellCheck={false}
                className={`${FIELD_INPUT} font-mono text-xs`}
              />
            </label>
          ) : null}

          {active.action === "deleteFile" ? (
            <p className="mt-2 rounded border border-line bg-paper p-3 text-xs text-ink-soft">
              Deletes one file from the shared dropbox (models/tmp-space/dropbox).
            </p>
          ) : null}

          {active.action === "myDrop" || active.action === "dropFile" ? (
            <p className="mt-2 text-xs text-ink-soft">
              {active.action === "myDrop"
                ? "Saves a private file in myStuff. Names are one safe segment with no slashes or '..'."
                : "Saves a shared dropbox file. Names are one safe segment with no slashes or '..'."}
            </p>
          ) : null}

          {active.action === "updateMyStuff" ? (
            <p className="mt-2 text-xs text-ink-soft">
              Updates a personal brain file such as identity, goals, or lessons in the
              active brain.
            </p>
          ) : null}

          {active.write ? null : (
            <p className="mt-2 text-xs text-ink-soft">
              Reads come from the pod. File names are one safe segment with no slashes
              or &apos;..&apos;.
            </p>
          )}

          {warning ? (
            <p className="mt-3 rounded border border-err/40 bg-err/10 p-2 text-xs text-err">
              {warning}
            </p>
          ) : null}

          <button
            type="button"
            onClick={() => void run()}
            disabled={busy}
            className="mt-3 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
          >
            {buttonText}
          </button>
          {out ? (
            <pre
              role={out.bad ? "alert" : "status"}
              aria-live="polite"
              data-testid="brain-admin-result"
              className={`mt-3 overflow-auto whitespace-pre-wrap break-words rounded border px-3 py-2 font-mono text-xs ${
                out.bad ? "border-err/40 text-err" : "border-line"
              }`}
            >
              {out.text}
            </pre>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
