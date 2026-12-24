import { useState } from "react";
import { exec } from "../../api";
import { useOperatorSeat } from "../../frame/conn";
import { Help } from "../../frame/Tooltip";
import { actionErrorText, actionResult, type ActionResult } from "../../lib/action-result";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Guided C3 brain files and backups controls (the five remaining vant_brain_*
 * tools). Shared handoff files use the unified vant_tmp_* tools on /files and
 * /tools; the duplicate brain tmp-space tools were removed in Round 177.
 *
 * All five are write-class at the guest door (operator-only):
 *   reads:  vant_brain_backups {}, vant_brain_handlers {}
 *   writes: vant_brain_backup { path, password? },
 *           vant_brain_restore { path, password? },
 *           vant_brain_clear_handlers {}
 */

export type BrainAdminAction = "backups" | "handlers" | "backup" | "restore" | "clearHandlers";

export interface BrainAdminFields {
  path?: string;
  password?: string;
}

export const BRAIN_ADMIN_ACTIONS: ReadonlyArray<{
  action: BrainAdminAction;
  tool: string;
  label: string;
  short: string;
  write: boolean;
}> = [
  { action: "backups", tool: "vant_brain_backups", label: "List brain backups", short: "backups", write: false },
  { action: "handlers", tool: "vant_brain_handlers", label: "Read registered handlers", short: "handlers", write: false },
  { action: "backup", tool: "vant_brain_backup", label: "Back up the brain", short: "backup", write: true },
  { action: "restore", tool: "vant_brain_restore", label: "Restore from a backup", short: "restore", write: true },
  { action: "clearHandlers", tool: "vant_brain_clear_handlers", label: "Clear handlers", short: "clear handlers", write: true },
];

const EMPTY_TEXT: Record<BrainAdminAction, string> = {
  backups: "The pod returned no brain backups.",
  handlers: "The pod returned no registered handlers.",
  backup: "Backup finished. The pod returned no backup details.",
  restore: "Restore finished. The pod returned no restore details.",
  clearHandlers: "Handler clear requested. The pod returned no details.",
};

const REPO_PATH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

export type BrainAdminBuild =
  | { ok: true; action: BrainAdminAction; tool: string; args: Record<string, unknown> }
  | { ok: false; error: string };

function clean(value?: string): string {
  return (value ?? "").trim();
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

/** True when the chosen action changes state and needs an operator review. */
export function isBrainAdminWrite(action: BrainAdminAction): boolean {
  return BRAIN_ADMIN_ACTIONS.find((item) => item.action === action)?.write === true;
}

/** Build exact arguments for one of the five vant_brain_* tools. */
export function buildBrainAdminAction(
  action: BrainAdminAction,
  fields: BrainAdminFields,
): BrainAdminBuild {
  const tool = BRAIN_ADMIN_ACTIONS.find((item) => item.action === action)?.tool;
  if (!tool) return { ok: false, error: "Choose a brain files action." };

  if (action === "backups" || action === "handlers" || action === "clearHandlers") {
    return { ok: true, action, tool, args: {} };
  }

  if (action === "backup" || action === "restore") {
    const path = parseRepoPath(fields.path);
    if (!path.ok) return path;
    const args: Record<string, unknown> = { path: path.value };
    const password = fields.password ?? "";
    if (password) args.password = password;
    return { ok: true, action, tool, args };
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
    case "clearHandlers":
      return "This clears all registered brain handlers. Review it, then confirm.";
    default:
      return null;
  }
}

const READ_BUTTON: Partial<Record<BrainAdminAction, string>> = {
  backups: "List backups",
  handlers: "Read handlers",
};

const FIELD_LABEL = "mt-3 block text-xs font-medium text-ink-soft";
const FIELD_INPUT =
  "mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink outline-none focus:border-accent";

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

  return (
    <section
      className="mt-2 rounded-lg border border-line bg-surface p-4"
      data-testid="brain-admin-panel"
    >
      <Help text="Backup, restore, and handler actions for brain files. Writes need an operator seat and review.">
        <h2 className="text-sm font-semibold">Brain files and backups</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        Backup, restore, and handler actions need an operator seat and review. Shared handoff
        files use the unified tmp tools on the Files page and Tools explorer.
      </p>

      {hasLockedWrite ? (
        <div
          className="mt-3 rounded border border-line bg-paper p-3 text-xs text-ink-soft"
          data-testid="brain-admin-operator-gate"
        >
          <p className="font-medium text-ink">Brain files and backups need an operator seat</p>
          <p className="mt-1">
            Backups, restore, and handler actions are write-class at the guest door. Sign in with
            an admin account and bind an operator seat in Settings to use them.
          </p>
        </div>
      ) : null}

      {active ? (
        <>
          <FieldLabel
            className={FIELD_LABEL}
            label={<><span>Action</span></>}
            help="Choose the brain admin action. The fields below change to match it."
          >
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
          </FieldLabel>

          {needsFilePath ? (
            <>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>{active.action === "backup" ? "Backup image path (repo-relative)" : "Backup image path"}</span></>}
                help={active.action === "backup" ? "Repo-relative path for the backup image file. Required." : "Path to the backup image to restore from. Required."}
              >
                <input
                  value={fields.path ?? ""}
                  onChange={(event) => setField("path", event.target.value)}
                  placeholder="backups/brain.img"
                  className={FIELD_INPUT}
                />
              </FieldLabel>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>Password (optional; defaults to VANT_BRAIN_PASSWORD)</span></>}
                help="Optional password for the backup image. Leave blank to use VANT_BRAIN_PASSWORD from the pod environment."
              >
                <input
                  type="password"
                  value={fields.password ?? ""}
                  onChange={(event) => setField("password", event.target.value)}
                  placeholder="Leave blank for the env password"
                  autoComplete="off"
                  className={FIELD_INPUT}
                />
              </FieldLabel>
            </>
          ) : null}

          {warning ? (
            <Help text={warning}>
              <p className="mt-3 rounded border border-err/40 bg-err/10 p-2 text-xs text-err">
                {warning}
              </p>
            </Help>
          ) : null}

          <Help text={needsConfirm ? "Write actions ask for review first. The confirm click sends the action to the pod." : "Send this read action to the pod and show its answer below."}>
            <button
              type="button"
              onClick={() => void run()}
              disabled={busy}
              className="mt-3 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
            >
              {buttonText}
            </button>
          </Help>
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
