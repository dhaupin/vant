import { useState } from "react";
import { exec } from "../../api";
import { useOperatorSeat } from "../../frame/conn";
import { Help } from "../../frame/Tooltip";
import { actionErrorText, actionResult, type ActionResult } from "../../lib/action-result";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Guided C3 note controls for the existing Brains page.
 *
 * Read-class at the guest door:
 *   brain_read   { name }
 *   brain_list   {}
 *   brain_load   { brains: note name string | string[], type?: 'private' | 'public' }
 * Write-class (operator-only, review/confirm):
 *   brain_corpus {}                          reads all notes but is write-class at the guest door
 *   brain_save   { name, content }           markdown only
 *   brain_remove { name }                    removes a brain from the active stack (files stay on disk)
 */

export type NoteAction = "read" | "list" | "corpus" | "load" | "save" | "remove";

export interface NoteActionFields {
  name?: string;
  content?: string;
  brains?: string;
}

export const NOTE_ACTIONS: ReadonlyArray<{
  action: NoteAction;
  tool: string;
  label: string;
  short: string;
}> = [
  { action: "read", tool: "brain_read", label: "Read a note", short: "read" },
  { action: "list", tool: "brain_list", label: "List brains", short: "list" },
  { action: "corpus", tool: "brain_corpus", label: "Read the brain corpus", short: "corpus" },
  { action: "load", tool: "brain_load", label: "Load note content", short: "load" },
  { action: "save", tool: "brain_save", label: "Save a markdown note", short: "note" },
  { action: "remove", tool: "brain_remove", label: "Remove a brain from the stack", short: "remove" },
];

const NOTE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]*$/;
const SAVE_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const BRAIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const EMPTY_TEXT: Record<NoteAction, string> = {
  read: "The pod returned no note content.",
  list: "The pod returned no brains.",
  corpus: "The pod returned no corpus rows.",
  load: "The pod returned no loaded note content.",
  save: "Note saved. The pod returned no save details.",
  remove: "Brain removed from the active stack. The pod returned no stack details.",
};

const FALSE_FIELDS: Partial<Record<NoteAction, string[]>> = {
  save: ["saved"],
};

const READ_BUTTON: Partial<Record<NoteAction, string>> = {
  read: "Read note",
  list: "List brains",
  corpus: "Read corpus",
  load: "Load notes",
};

export type NoteActionBuild =
  | { ok: true; action: NoteAction; tool: string; args: Record<string, unknown> }
  | { ok: false; error: string };

function clean(value?: string): string {
  return (value ?? "").trim();
}

function unsafePath(name: string): boolean {
  return name.includes("..") || /[\\/]/.test(name);
}

function parseNoteReadName(raw?: string): { ok: true; value: string } | { ok: false; error: string } {
  const name = clean(raw).replace(/\.(md|json)$/i, "");
  if (!name) return { ok: false, error: "Enter a note name." };
  if (name.length > 100) {
    return { ok: false, error: "Note name must be 100 characters or fewer." };
  }
  if (unsafePath(name) || !NOTE_SEGMENT_RE.test(name)) {
    return {
      ok: false,
      error:
        "Note names must be one safe segment: start with a letter or number, then letters, numbers, spaces, dots, dashes, or underscores. No slashes or '..'.",
    };
  }
  return { ok: true, value: name };
}

function parseSaveName(raw?: string): { ok: true; value: string } | { ok: false; error: string } {
  const name = clean(raw).replace(/^brain\//, "").replace(/\.md$/i, "");
  if (!name) return { ok: false, error: "Enter a note name." };
  if (/\.json$/i.test(name)) {
    return {
      ok: false,
      error: "Save writes markdown only. JSON files can be read here, but not saved.",
    };
  }
  if (name.length > 100) {
    return { ok: false, error: "Note name must be 100 characters or fewer." };
  }
  if (unsafePath(name) || !SAVE_SEGMENT_RE.test(name)) {
    return {
      ok: false,
      error:
        "Note names must be one safe markdown segment: start with a letter or number, then letters, numbers, dots, dashes, or underscores. No slashes or '..'.",
    };
  }
  return { ok: true, value: name };
}

function parseBrainName(raw?: string): { ok: true; value: string } | { ok: false; error: string } {
  const name = clean(raw);
  if (!name) return { ok: false, error: "Enter a brain name." };
  if (unsafePath(name) || !BRAIN_NAME_RE.test(name)) {
    return {
      ok: false,
      error:
        "Brain names must start with a letter or number, then use letters, numbers, dots, dashes, or underscores (64 characters max). No slashes or '..'.",
    };
  }
  return { ok: true, value: name };
}

function parseLoadName(raw?: string): { ok: true; value: string } | { ok: false; error: string } {
  const name = clean(raw).replace(/\.md$/i, "");
  if (!name) return { ok: false, error: "Enter a note name." };
  if (name.length > 100) {
    return { ok: false, error: "Note name must be 100 characters or fewer." };
  }
  if (name.includes("..") || /\\/.test(name) || name.startsWith("/") || name.endsWith("/")) {
    return {
      ok: false,
      error:
        "Note names must be safe paths: use letters, numbers, dots, dashes, or underscores; use / between folders; no '..', backslashes, or leading/trailing slashes.",
    };
  }
  const segments = name.split("/");
  if (segments.some((segment) => !SAVE_SEGMENT_RE.test(segment))) {
    return {
      ok: false,
      error:
        "Note names must be safe paths: use letters, numbers, dots, dashes, or underscores; use / between folders; no '..', backslashes, or leading/trailing slashes.",
    };
  }
  return { ok: true, value: name };
}

function parseLoadNames(raw?: string): { ok: true; names: string[] } | { ok: false; error: string } {
  const text = clean(raw);
  if (!text) return { ok: false, error: "Enter at least one note name." };
  const names: string[] = [];
  for (const part of text.split(/[\n,]+/)) {
    const value = part.trim();
    if (!value) continue;
    const checked = parseLoadName(value);
    if (!checked.ok) return checked;
    if (!names.includes(checked.value)) names.push(checked.value);
  }
  if (names.length === 0) return { ok: false, error: "Enter at least one note name." };
  return { ok: true, names };
}

/** True when the chosen action changes state and needs an operator review. */
export function isNoteWrite(action: NoteAction): boolean {
  return action === "save" || action === "remove";
}

/** Corpus reads are operator-only at the door (write-class), so keep them operator-only here too. */
function requiresOperator(action: NoteAction): boolean {
  return isNoteWrite(action) || action === "corpus";
}

/** Build exact arguments for one of the six brain note tools. */
export function buildNoteAction(action: NoteAction, fields: NoteActionFields): NoteActionBuild {
  const tool = NOTE_ACTIONS.find((item) => item.action === action)?.tool;
  if (!tool) return { ok: false, error: "Choose a note action." };

  if (action === "read") {
    const name = parseNoteReadName(fields.name);
    if (!name.ok) return name;
    return { ok: true, action, tool, args: { name: name.value } };
  }

  if (action === "list" || action === "corpus") {
    return { ok: true, action, tool, args: {} };
  }

  if (action === "save") {
    const name = parseSaveName(fields.name);
    if (!name.ok) return name;
    const content = fields.content ?? "";
    if (!content.trim()) return { ok: false, error: "Enter note content." };
    return { ok: true, action, tool, args: { name: name.value, content } };
  }

  if (action === "load") {
    const parsed = parseLoadNames(fields.brains);
    if (!parsed.ok) return parsed;
    return {
      ok: true,
      action,
      tool,
      args: { brains: parsed.names.length === 1 ? parsed.names[0] : parsed.names },
    };
  }

  const name = parseBrainName(fields.name);
  if (!name.ok) return name;
  return { ok: true, action, tool, args: { name: name.value } };
}

/** Call one brain note tool through the shared action-result rule. */
export async function runNoteAction(
  action: NoteAction,
  fields: NoteActionFields,
): Promise<ActionResult> {
  const built = buildNoteAction(action, fields);
  if (!built.ok) return { text: built.error, bad: true };
  try {
    const raw = await exec(built.tool, built.args);
    return actionResult(raw, {
      emptyText: EMPTY_TEXT[action],
      ...(FALSE_FIELDS[action] ? { falseFields: FALSE_FIELDS[action] } : {}),
    });
  } catch (err) {
    return { text: actionErrorText(err), bad: true };
  }
}

function warningFor(action: NoteAction): string | null {
  if (action === "save") {
    return "This saves a markdown note in the active brain. If a note with this name exists, it is replaced. Review it, then confirm.";
  }
  if (action === "remove") {
    return "This removes the brain from the active stack. Brain files stay on disk. Review it, then confirm.";
  }
  return null;
}

const FIELD_LABEL = "mt-3 block text-xs font-medium text-ink-soft";
const FIELD_INPUT =
  "mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink outline-none focus:border-accent";

export function NoteFilesPanel({
  caps,
}: {
  caps: Array<{ name: string; allowed?: boolean; guestClass?: string }>;
}) {
  const operatorSeat = useOperatorSeat();
  const allowed = new Set(
    caps.filter((cap) => cap.allowed !== false).map((cap) => cap.name),
  );
  const guestReads = new Set(
    caps.filter((cap) => cap.allowed !== false && cap.guestClass === "read").map((cap) => cap.name),
  );
  const lockedForGuest = (item: (typeof NOTE_ACTIONS)[number]) =>
    requiresOperator(item.action) || !guestReads.has(item.tool);
  const hasLockedWrite = !operatorSeat && NOTE_ACTIONS.some(
    (item) => allowed.has(item.tool) && lockedForGuest(item),
  );
  const available = NOTE_ACTIONS.filter((item) => {
    if (!allowed.has(item.tool)) return false;
    if (!operatorSeat && lockedForGuest(item)) return false;
    return true;
  });
  const initial =
    available.find((item) => item.action === "read")?.action ?? available[0]?.action ?? "read";
  const [action, setAction] = useState<NoteAction>(initial);
  const [fields, setFields] = useState<NoteActionFields>({});
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<ActionResult | null>(null);

  if (available.length === 0 && !hasLockedWrite) return null;
  const active = available.find((item) => item.action === action) ?? available[0] ?? null;
  const needsConfirm = active ? isNoteWrite(active.action) : false;

  const setField = (key: keyof NoteActionFields, value: string) => {
    setFields((previous) => ({ ...previous, [key]: value }));
    setConfirm(false);
    setOut(null);
  };

  const run = async () => {
    if (!active) return;
    if (!operatorSeat && lockedForGuest(active)) {
      setOut({ text: "Note changes and the full corpus need an operator seat.", bad: true });
      setConfirm(false);
      return;
    }
    const built = buildNoteAction(active.action, fields);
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
      setOut(await runNoteAction(active.action, fields));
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
            ? (READ_BUTTON[active.action] ?? "Read note")
            : "Read note";

  return (
    <section
      className="mt-2 rounded-lg border border-line bg-surface p-4"
      data-testid="note-files-panel"
    >
      <Help text="Read, list, and load notes from this pod's brain, as this pod last read them. A note written by another process does not appear here until the pod restarts or writes that note itself. Saving notes, reading the full corpus, and removing a brain from the stack need an operator seat.">
        <h2 className="text-sm font-semibold">Note files</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        Read, list, and load notes from this pod&apos;s brain, as this pod last read
        them. A note written by another process does not appear here until the pod
        restarts or writes that note itself. Saved notes are markdown files; JSON
        files can be read here, and the pod redacts secrets when it returns them.
        Saving notes, reading the full corpus, or removing a brain from the stack
        needs an operator seat.
      </p>

      {hasLockedWrite ? (
        <div
          className="mt-3 rounded border border-line bg-paper p-3 text-xs text-ink-soft"
          data-testid="note-operator-gate"
        >
          <p className="font-medium text-ink">Note changes and the full corpus need an operator seat</p>
          <p className="mt-1">
            You can read notes, list brains, and load note content here. Sign in with an
            admin account and bind an operator seat in Settings to save notes, read the
            full corpus, or remove a brain from the stack.
          </p>
        </div>
      ) : null}

      {active ? (
        <>
          <FieldLabel
            className={FIELD_LABEL}
            label={<><span>Action</span></>}
            help="Choose the note action. Some actions need an operator seat and ask for review."
          >
            <select
              value={active.action}
              onChange={(event) => {
                setAction(event.target.value as NoteAction);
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

          {active.action === "read" || active.action === "save" ? (
            <FieldLabel
              className={FIELD_LABEL}
              label={<><span>{active.action === "save" ? "Note name (markdown)" : "Note name"}</span></>}
              help={active.action === "save" ? "Name of the markdown note to save. Required. An existing note with this name is replaced." : "Name of the note to read. Required; the extension is optional."}
            >
              <input
                value={fields.name ?? ""}
                onChange={(event) => setField("name", event.target.value)}
                placeholder={active.action === "save" ? "note-one" : "note-one (extension optional)"}
                className={FIELD_INPUT}
              />
            </FieldLabel>
          ) : null}

          {active.action === "read" ? (
            <p className="mt-2 text-xs text-ink-soft">
              JSON files are read here by name without an extension. The pod redacts
              configured secrets before returning them.
            </p>
          ) : null}

          {active.action === "save" ? (
            <>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>Content (markdown)</span></>}
                help="Markdown body for the note. Required. Save writes markdown only."
              >
                <textarea
                  rows={8}
                  value={fields.content ?? ""}
                  onChange={(event) => setField("content", event.target.value)}
                  placeholder="# Note title&#10;&#10;Write the note body."
                  spellCheck={false}
                  className={`${FIELD_INPUT} font-mono text-xs`}
                />
              </FieldLabel>
              <p className="mt-1 text-xs text-ink-soft">
                Save writes a markdown file in the active brain. JSON files can be read
                here, but save writes markdown only.
              </p>
            </>
          ) : null}

          {active.action === "load" ? (
            <>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>Note names (comma or newline separated)</span></>}
                help="One or more note names, separated by commas or new lines. Required."
              >
                <textarea
                  rows={2}
                  value={fields.brains ?? ""}
                  onChange={(event) => setField("brains", event.target.value)}
                  placeholder="learnings/python"
                  spellCheck={false}
                  className={`${FIELD_INPUT} font-mono text-xs`}
                />
              </FieldLabel>
              <p className="mt-2 text-xs text-ink-soft">
                Load reads one or more markdown notes from the active brain. One name
                returns one result; multiple names return one slot per name.
              </p>
            </>
          ) : null}

          {active.action === "remove" ? (
            <>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>Brain name</span></>}
                help="Name of the brain to remove from the active stack. Required. Brain files stay on disk."
              >
                <input
                  value={fields.name ?? ""}
                  onChange={(event) => setField("name", event.target.value)}
                  placeholder="brain-name"
                  className={FIELD_INPUT}
                />
              </FieldLabel>
              <p className="mt-2 text-xs text-ink-soft">
                This removes the brain from the active stack only. Brain files stay on
                disk.
              </p>
            </>
          ) : null}

          {active.action === "list" ? (
            <p className="mt-3 rounded border border-line bg-paper p-3 text-xs text-ink-soft">
              Lists the brain names on this pod. It does not switch or load a brain.
            </p>
          ) : null}

          {active.action === "corpus" ? (
            <p className="mt-3 rounded border border-line bg-paper p-3 text-xs text-ink-soft">
              Loads all brains as corpus rows. The pod&apos;s real corpus answer is shown
              as returned.
            </p>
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
              data-testid="note-action-result"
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
