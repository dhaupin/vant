import { useState } from "react";
import { exec } from "../../api";
import { useOperatorSeat } from "../../frame/conn";
import { Help } from "../../frame/Tooltip";
import { actionErrorText, actionResult, type ActionResult } from "../../lib/action-result";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Guided C3 memory controls for the Brains page.
 *
 * All eight tools are write-class at the guest door, including these read-labeled tools:
 *   vant_memory_recall { key, workspace? }
 *   vant_memory_query  { key }
 *   vant_memory_locate { barcode }
 *   vant_memory_stats  {}
 * Writes (operator-only, review/confirm; address is also write-class at the door):
 *   vant_memory_learn   { key, content, ttl? }
 *   vant_memory_state   { key, value, ttl?, workspace? }
 *   vant_memory_address { data }   stores at a new NSC9 geometric address
 *   vant_memory_clear   {}
 */

export type MemoryAction =
  | "recall"
  | "query"
  | "address"
  | "locate"
  | "stats"
  | "learn"
  | "state"
  | "clear";

export interface MemoryActionFields {
  key?: string;
  workspace?: string;
  content?: string;
  value?: string;
  ttl?: string;
  data?: string;
  barcode?: string;
}

export const MEMORY_ACTIONS: ReadonlyArray<{
  action: MemoryAction;
  tool: string;
  label: string;
  short: string;
}> = [
  { action: "recall", tool: "vant_memory_recall", label: "Recall state by key", short: "recall" },
  { action: "query", tool: "vant_memory_query", label: "Query a learned document", short: "query" },
  { action: "address", tool: "vant_memory_address", label: "Store at a geometric address", short: "address" },
  { action: "locate", tool: "vant_memory_locate", label: "Locate by geometric address", short: "locate" },
  { action: "stats", tool: "vant_memory_stats", label: "Read memory statistics", short: "stats" },
  { action: "learn", tool: "vant_memory_learn", label: "Learn a document", short: "memory" },
  { action: "state", tool: "vant_memory_state", label: "Store memory state", short: "memory" },
  { action: "clear", tool: "vant_memory_clear", label: "Clear all memory", short: "clear" },
];

const EMPTY_TEXT: Record<MemoryAction, string> = {
  recall: "The pod returned no recalled value.",
  query: "The pod returned no learned document.",
  address: "The pod returned no barcode.",
  locate: "The pod returned no located data.",
  stats: "The pod returned no memory statistics.",
  learn: "Memory learned. The pod returned no learn details.",
  state: "Memory state stored. The pod returned no state details.",
  clear: "Memory cleared. The pod returned no clear details.",
};

const FALSE_FIELDS: Partial<Record<MemoryAction, string[]>> = {
  learn: ["learned"],
  state: ["stored"],
  clear: ["cleared"],
};

const READ_BUTTON: Partial<Record<MemoryAction, string>> = {
  recall: "Recall state",
  query: "Query document",
  locate: "Locate address",
  stats: "Read stats",
};

export type MemoryActionBuild =
  | { ok: true; action: MemoryAction; tool: string; args: Record<string, unknown> }
  | { ok: false; error: string };

function clean(value?: string): string {
  return (value ?? "").trim();
}

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const LEARN_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const WORKSPACE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function unsafeKey(key: string): boolean {
  return key.includes("..") || key.includes("\\") || key.endsWith("/");
}

function parseKey(raw: string | undefined, label: string): { ok: true; value: string } | { ok: false; error: string } {
  const key = clean(raw);
  if (!key) return { ok: false, error: `Enter a ${label}.` };
  const cap = label[0].toUpperCase() + label.slice(1);
  if (key.length > 200) return { ok: false, error: `${cap} must be 200 characters or fewer.` };
  if (unsafeKey(key) || !KEY_RE.test(key)) {
    return {
      ok: false,
      error: `${cap} must start with a letter or number and use letters, numbers, dots, dashes, underscores, colons, or slashes. No '..', backslashes, or trailing slashes.`,
    };
  }
  return { ok: true, value: key };
}

function parseLearnKey(raw?: string): { ok: true; value: string } | { ok: false; error: string } {
  const key = clean(raw);
  if (!key) return { ok: false, error: "Enter a document key." };
  if (key.length > 200) return { ok: false, error: "Document key must be 200 characters or fewer." };
  if (unsafeKey(key) || !LEARN_KEY_RE.test(key)) {
    return {
      ok: false,
      error:
        "Document keys must start with a letter or number and use safe path segments separated by /: letters, numbers, dots, dashes, or underscores. No '..', backslashes, or trailing slashes.",
    };
  }
  return { ok: true, value: key };
}

function parseWorkspace(raw?: string): { ok: true; value?: string } | { ok: false; error: string } {
  const workspace = clean(raw);
  if (!workspace) return { ok: true };
  if (!WORKSPACE_RE.test(workspace)) {
    return {
      ok: false,
      error:
        "Workspace must start with a letter or number and use letters, numbers, dots, dashes, or underscores. No slashes or '..'.",
    };
  }
  return { ok: true, value: workspace };
}

function parseTtl(raw?: string): { ok: true; value?: number } | { ok: false; error: string } {
  const value = clean(raw);
  if (!value) return { ok: true };
  const ttl = Number(value);
  if (!Number.isFinite(ttl)) return { ok: false, error: "TTL must be a number." };
  if (ttl <= 0) return { ok: false, error: "TTL must be greater than zero." };
  return { ok: true, value: ttl };
}

/** True when the chosen action changes memory state and needs an operator review. */
export function isMemoryWrite(action: MemoryAction): boolean {
  return action === "learn" || action === "state" || action === "address" || action === "clear";
}

/** Build exact arguments for one of the eight memory tools. */
export function buildMemoryAction(action: MemoryAction, fields: MemoryActionFields): MemoryActionBuild {
  const tool = MEMORY_ACTIONS.find((item) => item.action === action)?.tool;
  if (!tool) return { ok: false, error: "Choose a memory action." };

  if (action === "recall") {
    const key = parseKey(fields.key, "state key");
    if (!key.ok) return key;
    const workspace = parseWorkspace(fields.workspace);
    if (!workspace.ok) return workspace;
    return {
      ok: true,
      action,
      tool,
      args: { key: key.value, ...(workspace.value ? { workspace: workspace.value } : {}) },
    };
  }

  if (action === "query") {
    const key = parseKey(fields.key, "document key");
    if (!key.ok) return key;
    return { ok: true, action, tool, args: { key: key.value } };
  }

  if (action === "address") {
    const data = fields.data ?? "";
    if (!data.trim()) return { ok: false, error: "Enter the data to address." };
    return { ok: true, action, tool, args: { data } };
  }

  if (action === "locate") {
    const barcode = clean(fields.barcode);
    if (!barcode) return { ok: false, error: "Enter a barcode." };
    return { ok: true, action, tool, args: { barcode } };
  }

  if (action === "stats") {
    return { ok: true, action, tool, args: {} };
  }

  if (action === "learn") {
    const key = parseLearnKey(fields.key);
    if (!key.ok) return key;
    const content = fields.content ?? "";
    if (!content.trim()) return { ok: false, error: "Enter the document content." };
    const ttl = parseTtl(fields.ttl);
    if (!ttl.ok) return ttl;
    return {
      ok: true,
      action,
      tool,
      args: { key: key.value, content, ...(ttl.value !== undefined ? { ttl: ttl.value } : {}) },
    };
  }

  if (action === "state") {
    const key = parseKey(fields.key, "state key");
    if (!key.ok) return key;
    const value = fields.value ?? "";
    if (!value.trim()) return { ok: false, error: "Enter a state value." };
    const workspace = parseWorkspace(fields.workspace);
    if (!workspace.ok) return workspace;
    const ttl = parseTtl(fields.ttl);
    if (!ttl.ok) return ttl;
    return {
      ok: true,
      action,
      tool,
      args: {
        key: key.value,
        value,
        ...(ttl.value !== undefined ? { ttl: ttl.value } : {}),
        ...(workspace.value ? { workspace: workspace.value } : {}),
      },
    };
  }

  return { ok: true, action, tool, args: {} };
}

/** Call one memory tool through the shared action-result rule. */
export async function runMemoryAction(
  action: MemoryAction,
  fields: MemoryActionFields,
): Promise<ActionResult> {
  const built = buildMemoryAction(action, fields);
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

function warningFor(action: MemoryAction): string | null {
  if (action === "learn") {
    return "This stores a learned markdown document under this key in the active brain. Review it, then confirm.";
  }
  if (action === "state") {
    return "This stores a state value for this key with an optional TTL and workspace scope. Review it, then confirm.";
  }
  if (action === "address") {
    return "This stores the data at a new NSC9 geometric address and returns its barcode. Review it, then confirm.";
  }
  if (action === "clear") {
    return "This clears the memory store for this brain: semantic experiences and cached state are cleared and the cleared store is saved. This cannot be undone from the dashboard. Review it, then confirm.";
  }
  return null;
}

const FIELD_LABEL = "mt-3 block text-xs font-medium text-ink-soft";
const FIELD_INPUT =
  "mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink outline-none focus:border-accent";

export function MemoryPanel({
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
  const lockedForGuest = (item: (typeof MEMORY_ACTIONS)[number]) =>
    isMemoryWrite(item.action) || !guestReads.has(item.tool);
  const hasLockedWrite = !operatorSeat && MEMORY_ACTIONS.some(
    (item) => allowed.has(item.tool) && lockedForGuest(item),
  );
  const available = MEMORY_ACTIONS.filter((item) => {
    if (!allowed.has(item.tool)) return false;
    if (!operatorSeat && lockedForGuest(item)) return false;
    return true;
  });
  const initial =
    available.find((item) => item.action === "recall")?.action ?? available[0]?.action ?? "recall";
  const [action, setAction] = useState<MemoryAction>(initial);
  const [fields, setFields] = useState<MemoryActionFields>({});
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<ActionResult | null>(null);

  if (available.length === 0 && !hasLockedWrite) return null;
  const active = available.find((item) => item.action === action) ?? (available[0] ?? null);
  const needsConfirm = active ? isMemoryWrite(active.action) : false;

  const setField = (key: keyof MemoryActionFields, value: string) => {
    setFields((previous) => ({ ...previous, [key]: value }));
    setConfirm(false);
    setOut(null);
  };

  const run = async () => {
    if (!active) return;
    if (!operatorSeat && lockedForGuest(active)) {
      setOut({ text: "Memory tools need an operator seat.", bad: true });
      setConfirm(false);
      return;
    }
    const built = buildMemoryAction(active.action, fields);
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
      setOut(await runMemoryAction(active.action, fields));
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  };

  const warning = active ? warningFor(active.action) : null;
  const buttonText = busy
    ? "Running…"
    : needsConfirm
      ? `${confirm ? "Confirm" : "Review"} ${active?.short ?? "memory"}`
      : active
        ? (READ_BUTTON[active.action] ?? "Run memory action")
        : "Run memory action";

  return (
    <section
      className="mt-2 rounded-lg border border-line bg-surface p-4"
      data-testid="memory-panel"
    >
      <Help text="Recall learned documents and state, locate geometric addresses, and read memory stats. Memory writes need review and an operator seat. A state value written by another process stays invisible until the pod restarts or writes that key itself.">
        <h2 className="text-sm font-semibold">Memory</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        Recall learned documents and state, locate geometric addresses, and read memory
        stats. A state value written by another process stays invisible until the pod
        restarts or writes that key itself. Memory writes need review; every memory
        tool is write-class at the guest door, so non-operator guests need an
        operator seat.
      </p>

      {hasLockedWrite ? (
        <div
          className="mt-3 rounded border border-line bg-paper p-3 text-xs text-ink-soft"
          data-testid="memory-operator-gate"
        >
          <p className="font-medium text-ink">Memory tools need an operator seat</p>
          <p className="mt-1">
            Every memory tool is write-class at the guest door. Sign in with an admin
            account and bind an operator seat in Settings to recall, query, locate,
            inspect stats, learn, store state, store a geometric address, or clear memory.
          </p>
        </div>
      ) : null}

      {active ? (
        <>
          <FieldLabel
            className={FIELD_LABEL}
            label={<><span>Action</span></>}
            help="Choose the memory action. Write actions ask for review and confirmation."
          >
            <select
              value={active.action}
              onChange={(event) => {
                setAction(event.target.value as MemoryAction);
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

          {active.action === "recall" || active.action === "query" || active.action === "learn" ? (
            <FieldLabel
              className={FIELD_LABEL}
              label={<><span>{active.action === "learn"
                  ? "Document key (category/key)"
                  : active.action === "query"
                    ? "Document key"
                    : "State key"}</span></>}
              help={active.action === "learn" ? "Document key as safe path segments, such as learnings/notes. Required." : active.action === "query" ? "Key of the learned document to query. Required." : "Key of the state value to recall. Required."}
            >
              <input
                value={fields.key ?? ""}
                onChange={(event) => setField("key", event.target.value)}
                placeholder={active.action === "learn" ? "learnings/notes" : "session-id"}
                className={FIELD_INPUT}
              />
            </FieldLabel>
          ) : null}

          {active.action === "state" ? (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <FieldLabel
                  className={FIELD_LABEL}
                  label={<><span>State key</span></>}
                  help="Key for this state value. Required."
                >
                  <input
                    value={fields.key ?? ""}
                    onChange={(event) => setField("key", event.target.value)}
                    placeholder="session-id"
                    className={FIELD_INPUT}
                  />
                </FieldLabel>
                <FieldLabel
                  className={FIELD_LABEL}
                  label={<><span>Workspace (optional)</span></>}
                  help="Workspace that scopes this state value. Optional; blank uses the current workspace identity."
                >
                  <input
                    value={fields.workspace ?? ""}
                    onChange={(event) => setField("workspace", event.target.value)}
                    placeholder="team-a"
                    className={FIELD_INPUT}
                  />
                </FieldLabel>
              </div>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>Value</span></>}
                help="Value to store for this key. Required."
              >
                <textarea
                  rows={3}
                  value={fields.value ?? ""}
                  onChange={(event) => setField("value", event.target.value)}
                  placeholder="Value to store"
                  className={FIELD_INPUT}
                />
              </FieldLabel>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>TTL in milliseconds (optional)</span></>}
                help="Optional time to live in milliseconds. Leave blank to use the pod default. Must be greater than zero."
              >
                <input
                  value={fields.ttl ?? ""}
                  onChange={(event) => setField("ttl", event.target.value)}
                  inputMode="numeric"
                  placeholder="3600000"
                  className={FIELD_INPUT}
                />
              </FieldLabel>
              <p className="mt-2 text-xs text-ink-soft">
                Leave workspace blank to use the current workspace identity. A blank TTL
                uses the pod default.
              </p>
            </>
          ) : null}

          {active.action === "recall" ? (
            <>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>Workspace (optional)</span></>}
                help="Workspace that scopes this recall. Optional; blank uses the current workspace identity."
              >
                <input
                  value={fields.workspace ?? ""}
                  onChange={(event) => setField("workspace", event.target.value)}
                  placeholder="team-a"
                  className={FIELD_INPUT}
                />
              </FieldLabel>
              <p className="mt-2 text-xs text-ink-soft">
                Leave workspace blank to use the current workspace identity.
              </p>
            </>
          ) : null}

          {active.action === "learn" ? (
            <>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>Content (stored as markdown)</span></>}
                help="Document content stored as markdown under the document key. Required."
              >
                <textarea
                  rows={7}
                  value={fields.content ?? ""}
                  onChange={(event) => setField("content", event.target.value)}
                  placeholder="Document text"
                  spellCheck={false}
                  className={`${FIELD_INPUT} font-mono text-xs`}
                />
              </FieldLabel>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>TTL in milliseconds (optional)</span></>}
                help="Optional time to live in milliseconds. Leave blank to use the pod default. Must be greater than zero."
              >
                <input
                  value={fields.ttl ?? ""}
                  onChange={(event) => setField("ttl", event.target.value)}
                  inputMode="numeric"
                  placeholder="3600000"
                  className={FIELD_INPUT}
                />
              </FieldLabel>
            </>
          ) : null}

          {active.action === "address" ? (
            <>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>Data (JSON or text)</span></>}
                help="Data to store at a new geometric address. JSON is parsed first; other text is stored as a string. Required."
              >
                <textarea
                  rows={5}
                  value={fields.data ?? ""}
                  onChange={(event) => setField("data", event.target.value)}
                  placeholder={'{"answer": 42}'}
                  spellCheck={false}
                  className={`${FIELD_INPUT} font-mono text-xs`}
                />
              </FieldLabel>
              <p className="mt-2 text-xs text-ink-soft">
                JSON is parsed before addressing; any other text is stored as a string.
                This writes a new geometric entry and returns its barcode.
              </p>
            </>
          ) : null}

          {active.action === "locate" ? (
            <FieldLabel
              className={FIELD_LABEL}
              label={<><span>Barcode</span></>}
              help="Geometric address barcode to locate, shaped like 9-NNNNN-NNNNN-N. Required."
            >
              <input
                value={fields.barcode ?? ""}
                onChange={(event) => setField("barcode", event.target.value)}
                placeholder="9-00000-00000-0"
                className={FIELD_INPUT}
              />
            </FieldLabel>
          ) : null}

          {active.action === "stats" ? (
            <Help text="Reads semantic totals, learned document count, state cache size, and load error state from the pod.">
              <p className="mt-3 rounded border border-line bg-paper p-3 text-xs text-ink-soft">
                Reads semantic totals, learned document count, state cache size, and load
                error state from the pod.
              </p>
            </Help>
          ) : null}

          {active.action === "clear" ? (
            <Help text="Clears the pod's memory store for this brain: semantic experiences and cached state are cleared, then the cleared store is saved. Learned markdown documents stay on disk. This cannot be undone from the dashboard.">
              <p className="mt-3 rounded border border-line bg-paper p-3 text-xs text-ink-soft">
                Clears the pod&apos;s memory store for this brain: semantic experiences and
                cached state are cleared, then the cleared store is saved. Learned markdown
                documents stay on disk.
              </p>
            </Help>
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
              data-testid="memory-action-result"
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
