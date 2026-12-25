import { useState } from "react";
import { exec } from "../../api";
import { useOperatorSeat } from "../../frame/conn";
import { Help } from "../../frame/Tooltip";
import { actionErrorText, actionResult, type ActionResult } from "../../lib/action-result";
import { CheckboxLabel, FieldLabel } from "../../frame/FieldLabel";

/**
 * Guided C3 brain stack, geometry, and evolution controls.
 *
 * Read-class at the guest door (the only tools non-operator guests see):
 *   brain_state, brain_migration_status, brain_geo_list, brain_geo_load,
 *   brain_evolution_status
 * Write-class read-labeled tools (operator-only at the guest door):
 *   brain_stack, brain_current, brain_geo_brains, brain_evolution_history,
 *   brain_discover, brain_synapses, brain_connections
 * Writes (operator-only, review/confirm):
 *   brain_switch, brain_push, brain_attend, brain_link, brain_share,
 *   brain_geo_store, brain_evolution_start, brain_evolution_insight,
 *   brain_evolution_end
 */

export type BrainStackAction =
  | "stack"
  | "state"
  | "current"
  | "migrationStatus"
  | "geoBrains"
  | "geoList"
  | "geoLoad"
  | "evolutionStatus"
  | "evolutionHistory"
  | "discover"
  | "synapses"
  | "connections"
  | "switch"
  | "push"
  | "attend"
  | "link"
  | "share"
  | "geoStore"
  | "evolutionStart"
  | "evolutionInsight"
  | "evolutionEnd";

export interface BrainStackActionFields {
  name?: string;
  type?: string;
  score?: string;
  from?: string;
  to?: string;
  insight?: string;
  source?: string;
  tags?: string;
  key?: string;
  data?: string;
  brain?: string;
  barcode?: string;
  query?: string;
  depth?: string;
  wait?: string;
  sessionId?: string;
}

export const BRAIN_STACK_ACTIONS: ReadonlyArray<{
  action: BrainStackAction;
  tool: string;
  label: string;
  short: string;
}> = [
  { action: "stack", tool: "brain_stack", label: "Read the brain stack", short: "stack read" },
  { action: "state", tool: "brain_state", label: "Read neuron state", short: "state read" },
  { action: "current", tool: "brain_current", label: "Read current brain", short: "current read" },
  {
    action: "migrationStatus",
    tool: "brain_migration_status",
    label: "Check brain migration status",
    short: "migration check",
  },
  {
    action: "geoBrains",
    tool: "brain_geo_brains",
    label: "List brains with geometry storage",
    short: "geometry brains",
  },
  {
    action: "geoList",
    tool: "brain_geo_list",
    label: "List geometry storage for a brain",
    short: "geometry list",
  },
  {
    action: "geoLoad",
    tool: "brain_geo_load",
    label: "Load geometry data by barcode",
    short: "geometry load",
  },
  {
    action: "evolutionStatus",
    tool: "brain_evolution_status",
    label: "Read evolution session status",
    short: "evolution status",
  },
  {
    action: "evolutionHistory",
    tool: "brain_evolution_history",
    label: "Read evolution history",
    short: "evolution history",
  },
  {
    action: "discover",
    tool: "brain_discover",
    label: "Discover who knows a topic",
    short: "discover",
  },
  {
    action: "synapses",
    tool: "brain_synapses",
    label: "Read synapse connections",
    short: "synapses",
  },
  {
    action: "connections",
    tool: "brain_connections",
    label: "Read connected concepts",
    short: "connections",
  },
  { action: "switch", tool: "brain_switch", label: "Switch the current brain", short: "switch" },
  { action: "push", tool: "brain_push", label: "Push a brain onto the stack", short: "push" },
  { action: "attend", tool: "brain_attend", label: "Set attention score", short: "attend" },
  { action: "link", tool: "brain_link", label: "Link two brains or concepts", short: "link" },
  { action: "share", tool: "brain_share", label: "Share an insight", short: "share" },
  {
    action: "geoStore",
    tool: "brain_geo_store",
    label: "Store geometry data",
    short: "geometry store",
  },
  {
    action: "evolutionStart",
    tool: "brain_evolution_start",
    label: "Start an evolution session",
    short: "evolution start",
  },
  {
    action: "evolutionInsight",
    tool: "brain_evolution_insight",
    label: "Record an evolution insight",
    short: "evolution insight",
  },
  {
    action: "evolutionEnd",
    tool: "brain_evolution_end",
    label: "End the evolution session",
    short: "evolution end",
  },
];

const WRITE_ACTIONS = new Set<BrainStackAction>([
  "switch",
  "push",
  "attend",
  "link",
  "share",
  "geoStore",
  "evolutionStart",
  "evolutionInsight",
  "evolutionEnd",
]);

const EMPTY_TEXT: Record<BrainStackAction, string> = {
  stack: "The pod returned no brain stack.",
  state: "The pod returned no neuron state.",
  current: "The pod returned no current brain.",
  migrationStatus: "The pod returned no migration status.",
  geoBrains: "The pod returned no geometry brains.",
  geoList: "The pod returned no geometry directories.",
  geoLoad: "The pod returned no geometry data.",
  evolutionStatus: "The pod returned no evolution status.",
  evolutionHistory: "The pod returned no evolution history.",
  discover: "The pod returned no discovery rows.",
  synapses: "The pod returned no synapses.",
  connections: "The pod returned no connections.",
  switch: "Brain switched. The pod returned no current brain.",
  push: "Brain pushed. The pod returned no stack.",
  attend: "Attention updated. The pod returned no score.",
  link: "Link recorded. The pod returned no link details.",
  share: "Insight shared. The pod returned no share details.",
  geoStore: "Geometry data stored. The pod returned no storage details.",
  evolutionStart: "Evolution session started. The pod returned no session.",
  evolutionInsight: "Evolution insight recorded. The pod returned no confirmation.",
  evolutionEnd: "Evolution session ended. The pod returned no summary.",
};

const READ_BUTTON: Partial<Record<BrainStackAction, string>> = {
  stack: "Read stack",
  state: "Read neuron state",
  current: "Read current brain",
  migrationStatus: "Check migration status",
  geoBrains: "List geometry brains",
  geoList: "List geometry storage",
  geoLoad: "Load geometry data",
  evolutionStatus: "Read evolution status",
  evolutionHistory: "Read evolution history",
  discover: "Discover",
  synapses: "Read synapses",
  connections: "Read connections",
};

const LINK_TYPES = ["relates", "depends", "builds", "alternatives"] as const;
const DISCOVER_TYPES = ["all", "agents", "skills"] as const;
const BRAIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type BrainStackActionBuild =
  | { ok: true; action: BrainStackAction; tool: string; args: Record<string, unknown> }
  | { ok: false; error: string };

function clean(value?: string): string {
  return (value ?? "").trim();
}

function parseBrainName(raw?: string, missing = "Enter a brain name."): { ok: true; value: string } | { ok: false; error: string } {
  const name = clean(raw);
  if (!name) return { ok: false, error: missing };
  if (name.includes("..") || /[\\/]/.test(name) || !BRAIN_NAME_RE.test(name)) {
    return {
      ok: false,
      error:
        "Brain names must start with a letter or number, then use letters, numbers, dots, dashes, or underscores (64 characters max). No slashes or '..'.",
    };
  }
  return { ok: true, value: name };
}

function parseRequiredText(raw: string | undefined, missing: string, label: string): { ok: true; value: string } | { ok: false; error: string } {
  const value = clean(raw);
  if (!value) return { ok: false, error: missing };
  if (value.length > 200) return { ok: false, error: `${label} must be 200 characters or fewer.` };
  return { ok: true, value };
}

function parseTags(raw?: string): string[] {
  const out: string[] = [];
  for (const part of clean(raw).split(",")) {
    const tag = part.trim();
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

function parseObject(raw?: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const value = clean(raw);
  if (!value) return { ok: false, error: "Enter JSON data." };
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Data must be a JSON object." };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, error: "Data is not valid JSON." };
  }
}

/** True when the chosen action changes state and needs an operator review. */
export function isBrainStackWrite(action: BrainStackAction): boolean {
  return WRITE_ACTIONS.has(action);
}

/** Build exact arguments for one of the twenty-one brain stack/evolution tools. */
export function buildBrainStackAction(
  action: BrainStackAction,
  fields: BrainStackActionFields,
): BrainStackActionBuild {
  const tool = BRAIN_STACK_ACTIONS.find((item) => item.action === action)?.tool;
  if (!tool) return { ok: false, error: "Choose a brain stack action." };

  if (action === "stack") {
    return {
      ok: true,
      action,
      tool,
      args: fields.wait === "true" ? { wait: true } : {},
    };
  }
  if (
    action === "state" ||
    action === "current" ||
    action === "migrationStatus" ||
    action === "geoBrains" ||
    action === "evolutionStatus" ||
    action === "evolutionHistory" ||
    action === "synapses" ||
    action === "evolutionEnd"
  ) {
    return { ok: true, action, tool, args: {} };
  }

  if (action === "geoList" || action === "geoStore") {
    const args: Record<string, unknown> = {};
    const brain = clean(fields.brain);
    if (brain) {
      const checked = parseBrainName(brain, "Enter a brain name.");
      if (!checked.ok) return checked;
      args.brain = checked.value;
    }
    if (action === "geoList") return { ok: true, action, tool, args };

    const key = parseRequiredText(fields.key, "Enter a data key.", "Data key");
    if (!key.ok) return key;
    const data = parseObject(fields.data);
    if (!data.ok) return data;
    return {
      ok: true,
      action,
      tool,
      args: { key: key.value, data: data.value, ...args },
    };
  }

  if (action === "geoLoad") {
    const barcode = parseRequiredText(fields.barcode, "Enter a barcode.", "Barcode");
    if (!barcode.ok) return barcode;
    const args: Record<string, unknown> = { barcode: barcode.value };
    const brain = clean(fields.brain);
    if (brain) {
      const checked = parseBrainName(brain, "Enter a brain name.");
      if (!checked.ok) return checked;
      args.brain = checked.value;
    }
    return { ok: true, action, tool, args };
  }

  if (action === "discover") {
    const query = parseRequiredText(fields.query, "Enter a topic to discover.", "Query");
    if (!query.ok) return query;
    const type = clean(fields.type) || "all";
    if (!DISCOVER_TYPES.includes(type as (typeof DISCOVER_TYPES)[number])) {
      return { ok: false, error: "Choose a discover type: all, agents, or skills." };
    }
    return { ok: true, action, tool, args: { query: query.value, type } };
  }

  if (action === "connections") {
    const brain = parseBrainName(fields.brain);
    if (!brain.ok) return brain;
    const rawDepth = clean(fields.depth);
    const depth = rawDepth ? Number(rawDepth) : 2;
    if (!Number.isInteger(depth) || depth < 1 || depth > 10) {
      return { ok: false, error: "Depth must be a whole number from 1 to 10." };
    }
    return { ok: true, action, tool, args: { brain: brain.value, depth } };
  }

  if (action === "switch") {
    const name = parseBrainName(fields.name);
    if (!name.ok) return name;
    return { ok: true, action, tool, args: { name: name.value } };
  }

  if (action === "push") {
    const name = parseBrainName(fields.name);
    if (!name.ok) return name;
    const type = clean(fields.type) || "private";
    if (type !== "private" && type !== "public") {
      return { ok: false, error: "Choose a brain type: private or public." };
    }
    return { ok: true, action, tool, args: { name: name.value, type } };
  }

  if (action === "attend") {
    const name = parseBrainName(fields.name);
    if (!name.ok) return name;
    const rawScore = clean(fields.score);
    if (!rawScore) return { ok: false, error: "Enter an attention score." };
    const score = Number(rawScore);
    if (!Number.isFinite(score)) return { ok: false, error: "Attention score must be a number." };
    if (score < 0 || score > 1) {
      return { ok: false, error: "Attention score must be between 0 and 1." };
    }
    return { ok: true, action, tool, args: { name: name.value, score } };
  }

  if (action === "link") {
    const from = parseRequiredText(fields.from, "Enter a source brain or concept.", "Source");
    if (!from.ok) return from;
    const to = parseRequiredText(fields.to, "Enter a target brain or concept.", "Target");
    if (!to.ok) return to;
    const type = clean(fields.type) || "relates";
    if (!LINK_TYPES.includes(type as (typeof LINK_TYPES)[number])) {
      return { ok: false, error: "Choose a link type: relates, depends, builds, or alternatives." };
    }
    return { ok: true, action, tool, args: { from: from.value, to: to.value, type } };
  }

  if (action === "share") {
    const insight = parseRequiredText(fields.insight, "Enter an insight to share.", "Insight");
    if (!insight.ok) return insight;
    const args: Record<string, unknown> = { insight: insight.value };
    const source = clean(fields.source);
    if (source) {
      if (source.length > 200) return { ok: false, error: "Source must be 200 characters or fewer." };
      args.source = source;
    }
    const tags = parseTags(fields.tags);
    if (tags.length > 0) args.tags = tags;
    return { ok: true, action, tool, args };
  }

  if (action === "evolutionStart") {
    const sessionId = clean(fields.sessionId);
    if (!sessionId) return { ok: true, action, tool, args: {} };
    if (sessionId.length > 200) {
      return { ok: false, error: "Session ID must be 200 characters or fewer." };
    }
    return { ok: true, action, tool, args: { sessionId } };
  }

  if (action === "evolutionInsight") {
    const insight = parseRequiredText(fields.insight, "Enter an evolution insight.", "Insight");
    if (!insight.ok) return insight;
    return { ok: true, action, tool, args: { insight: insight.value } };
  }

  return { ok: false, error: "Choose a brain stack action." };
}

/** Call one brain stack/evolution tool through the shared action-result rule. */
export async function runBrainStackAction(
  action: BrainStackAction,
  fields: BrainStackActionFields,
): Promise<ActionResult> {
  const built = buildBrainStackAction(action, fields);
  if (!built.ok) return { text: built.error, bad: true };
  try {
    const raw = await exec(built.tool, built.args);
    return actionResult(raw, { emptyText: EMPTY_TEXT[action] });
  } catch (err) {
    return { text: actionErrorText(err), bad: true };
  }
}

function warningFor(action: BrainStackAction): string | null {
  switch (action) {
    case "switch":
      return "This changes the current brain for this pod. Review it, then confirm.";
    case "push":
      return "This changes the active brain stack. Review it, then confirm.";
    case "attend":
      return "This updates the attention score for this brain. Review it, then confirm.";
    case "link":
      return "This records a link in the knowledge graph. Review it, then confirm.";
    case "share":
      return "This shares an insight with matching agents. Review it, then confirm.";
    case "geoStore":
      return "This stores geometry data in the selected brain. Review it, then confirm.";
    case "evolutionStart":
      return "This starts a new evolution session and tracks changes. Review it, then confirm.";
    case "evolutionInsight":
      return "This records an insight in the current evolution session. Review it, then confirm.";
    case "evolutionEnd":
      return "This ends the current evolution session and returns its summary. Review it, then confirm.";
    default:
      return null;
  }
}

const FIELD_LABEL = "mt-3 block text-xs font-medium text-ink-soft";
const FIELD_INPUT =
  "mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink outline-none focus:border-accent";

export function BrainStackPanel({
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
  const lockedForGuest = (item: (typeof BRAIN_STACK_ACTIONS)[number]) =>
    isBrainStackWrite(item.action) || !guestReads.has(item.tool);
  const hasLockedWrite = !operatorSeat && BRAIN_STACK_ACTIONS.some(
    (item) => allowed.has(item.tool) && lockedForGuest(item),
  );
  const available = BRAIN_STACK_ACTIONS.filter((item) => {
    if (!allowed.has(item.tool)) return false;
    if (!operatorSeat && lockedForGuest(item)) return false;
    return true;
  });
  const initial =
    available.find((item) => item.action === "stack")?.action ?? available[0]?.action ?? "stack";
  const [action, setAction] = useState<BrainStackAction>(initial);
  const [fields, setFields] = useState<BrainStackActionFields>({});
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<ActionResult | null>(null);

  if (available.length === 0 && !hasLockedWrite) return null;
  const active = available.find((item) => item.action === action) ?? (available[0] ?? null);
  const needsConfirm = active ? isBrainStackWrite(active.action) : false;

  const setField = (key: keyof BrainStackActionFields, value: string) => {
    setFields((previous) => ({ ...previous, [key]: value }));
    setConfirm(false);
    setOut(null);
  };

  const run = async () => {
    if (!active) return;
    if (!operatorSeat && lockedForGuest(active)) {
      setOut({ text: "Brain stack and evolution actions need an operator seat.", bad: true });
      setConfirm(false);
      return;
    }
    const built = buildBrainStackAction(active.action, fields);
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
      setOut(await runBrainStackAction(active.action, fields));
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

  return (
    <section
      className="mt-2 rounded-lg border border-line bg-surface p-4"
      data-testid="brain-stack-panel"
    >
      <Help text="Stack and evolution tools for this brain. Read-safe state, migration, geometry load and list, and evolution status stay open. Other actions need an operator seat and review.">
        <h2 className="text-sm font-semibold">Brain stack and evolution</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        Read-safe state, migration, geometry load/list, and evolution status views stay
        open. Other stack views and switch, push, attention, link, share, geometry store,
        and evolution actions need an operator seat and review.
      </p>

      {hasLockedWrite ? (
        <div
          className="mt-3 rounded border border-line bg-paper p-3 text-xs text-ink-soft"
          data-testid="brain-stack-operator-gate"
        >
          <p className="font-medium text-ink">
            Brain stack and evolution actions need an operator seat
          </p>
          <p className="mt-1">
            Read-safe state, migration, geometry load/list, and evolution status views stay
            available here. Other stack, geometry, evolution, discovery, synapse, and
            connection views are write-class at the guest door. Sign in with an admin
            account and bind an operator seat in Settings to use them and to switch or push
            brains, change attention, link or share, store geometry data, or change an
            evolution session.
          </p>
        </div>
      ) : null}

      {active ? (
        <>
          <FieldLabel
            className={FIELD_LABEL}
            label={<><span>Action</span></>}
            help="Choose a brain stack or evolution action. Write actions ask for review and confirmation."
          >
            <select
              value={active.action}
              onChange={(event) => {
                setAction(event.target.value as BrainStackAction);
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

          {active.action === "stack" ? (
            <CheckboxLabel
              className="mt-3 flex items-center gap-2 text-xs text-ink-soft"
              label={<><span>Wait for state load before returning</span></>}
              help="When checked, waits for the brain state to load before answering."
            >
              <input
                type="checkbox"
                checked={fields.wait === "true"}
                onChange={(event) => setField("wait", event.target.checked ? "true" : "")}
              />
            </CheckboxLabel>
          ) : null}

          {active.action === "switch" ||
          active.action === "push" ||
          active.action === "attend" ||
          active.action === "connections" ? (
            <>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>Brain name</span></>}
                help="Name of the brain for this action. Required."
              >
                <input
                  value={fields.name ?? fields.brain ?? ""}
                  onChange={(event) =>
                    setField(active.action === "connections" ? "brain" : "name", event.target.value)
                  }
                  placeholder="brain-name"
                  className={FIELD_INPUT}
                />
              </FieldLabel>
              {active.action === "push" ? (
                <FieldLabel
                  className={FIELD_LABEL}
                  label={<><span>Brain type</span></>}
                  help="Whether the target brain is private or public."
                >
                  <select
                    value={fields.type ?? "private"}
                    onChange={(event) => setField("type", event.target.value)}
                    className={FIELD_INPUT}
                  >
                    <option value="private">private</option>
                    <option value="public">public</option>
                  </select>
                </FieldLabel>
              ) : null}
              {active.action === "attend" ? (
                <FieldLabel
                  className={FIELD_LABEL}
                  label={<><span>Attention score (0 to 1)</span></>}
                  help="Attention score from 0 to 1. Required."
                >
                  <input
                    value={fields.score ?? ""}
                    onChange={(event) => setField("score", event.target.value)}
                    inputMode="decimal"
                    placeholder="0.5"
                    className={FIELD_INPUT}
                  />
                </FieldLabel>
              ) : null}
              {active.action === "connections" ? (
                <FieldLabel
                  className={FIELD_LABEL}
                  label={<><span>Depth (1 to 10, default 2)</span></>}
                  help="How deep to walk connections, from 1 to 10. Optional; defaults to 2."
                >
                  <input
                    value={fields.depth ?? ""}
                    onChange={(event) => setField("depth", event.target.value)}
                    inputMode="numeric"
                    placeholder="2"
                    className={FIELD_INPUT}
                  />
                </FieldLabel>
              ) : null}
            </>
          ) : null}

          {active.action === "geoList" ||
          active.action === "geoLoad" ||
          active.action === "geoStore" ? (
            <>
              {active.action !== "geoStore" && active.action !== "geoList" ? (
                <FieldLabel
                  className={FIELD_LABEL}
                  label={<><span>Barcode</span></>}
                  help="Geometry barcode to load, shaped like 9-NNNNN-NNNNN-N. Required."
                >
                  <input
                    value={fields.barcode ?? ""}
                    onChange={(event) => setField("barcode", event.target.value)}
                    placeholder="9-NNNNN-NNNNN-N"
                    className={FIELD_INPUT}
                  />
                </FieldLabel>
              ) : null}
              {active.action === "geoStore" ? (
                <>
                  <FieldLabel
                    className={FIELD_LABEL}
                    label={<><span>Data key</span></>}
                    help="Key for the geometry data entry. Required."
                  >
                    <input
                      value={fields.key ?? ""}
                      onChange={(event) => setField("key", event.target.value)}
                      placeholder="key"
                      className={FIELD_INPUT}
                    />
                  </FieldLabel>
                  <FieldLabel
                    className={FIELD_LABEL}
                    label={<><span>Data (JSON object)</span></>}
                    help="JSON object to store at a geometric address. Required."
                  >
                    <textarea
                      rows={5}
                      value={fields.data ?? ""}
                      onChange={(event) => setField("data", event.target.value)}
                      placeholder='{"example": true}'
                      spellCheck={false}
                      className={`${FIELD_INPUT} font-mono text-xs`}
                    />
                  </FieldLabel>
                </>
              ) : null}
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>Brain name (optional, uses current)</span></>}
                help="Brain to use. Optional; leave blank to use the current brain."
              >
                <input
                  value={fields.brain ?? ""}
                  onChange={(event) => setField("brain", event.target.value)}
                  placeholder="brain-name"
                  className={FIELD_INPUT}
                />
              </FieldLabel>
            </>
          ) : null}

          {active.action === "discover" ? (
            <>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>Topic or query</span></>}
                help="Topic or question to discover agents or skills about. Required."
              >
                <input
                  value={fields.query ?? ""}
                  onChange={(event) => setField("query", event.target.value)}
                  placeholder="What do you want to know about?"
                  className={FIELD_INPUT}
                />
              </FieldLabel>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>Discover type</span></>}
                help="What to discover: agents, skills, or all."
              >
                <select
                  value={fields.type ?? "all"}
                  onChange={(event) => setField("type", event.target.value)}
                  className={FIELD_INPUT}
                >
                  <option value="all">all</option>
                  <option value="agents">agents</option>
                  <option value="skills">skills</option>
                </select>
              </FieldLabel>
            </>
          ) : null}

          {active.action === "link" ? (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <FieldLabel
                  className={FIELD_LABEL}
                  label={<><span>From</span></>}
                  help="Source brain or concept for the link. Required."
                >
                  <input
                    value={fields.from ?? ""}
                    onChange={(event) => setField("from", event.target.value)}
                    placeholder="Source brain or concept"
                    className={FIELD_INPUT}
                  />
                </FieldLabel>
                <FieldLabel
                  className={FIELD_LABEL}
                  label={<><span>To</span></>}
                  help="Target brain or concept for the link. Required."
                >
                  <input
                    value={fields.to ?? ""}
                    onChange={(event) => setField("to", event.target.value)}
                    placeholder="Target brain or concept"
                    className={FIELD_INPUT}
                  />
                </FieldLabel>
              </div>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>Link type</span></>}
                help="Kind of link to record between the two items."
              >
                <select
                  value={fields.type ?? "relates"}
                  onChange={(event) => setField("type", event.target.value)}
                  className={FIELD_INPUT}
                >
                  <option value="relates">relates</option>
                  <option value="depends">depends</option>
                  <option value="builds">builds</option>
                  <option value="alternatives">alternatives</option>
                </select>
              </FieldLabel>
            </>
          ) : null}

          {active.action === "share" || active.action === "evolutionInsight" ? (
            <>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>{active.action === "share" ? "Insight to share" : "Evolution insight"}</span></>}
                help={active.action === "share" ? "Insight text to share with the brain. Required." : "Evolution insight text to record. Required."}
              >
                <textarea
                  rows={4}
                  value={fields.insight ?? ""}
                  onChange={(event) => setField("insight", event.target.value)}
                  placeholder="Write the insight"
                  className={FIELD_INPUT}
                />
              </FieldLabel>
              {active.action === "share" ? (
                <>
                  <FieldLabel
                    className={FIELD_LABEL}
                    label={<><span>Source agent (optional)</span></>}
                    help="Agent that shared the insight. Optional; detected from the seat when blank."
                  >
                    <input
                      value={fields.source ?? ""}
                      onChange={(event) => setField("source", event.target.value)}
                      placeholder="auto-detected when blank"
                      className={FIELD_INPUT}
                    />
                  </FieldLabel>
                  <FieldLabel
                    className={FIELD_LABEL}
                    label={<><span>Tags (optional, comma separated)</span></>}
                    help="Comma-separated tags for the shared insight. Optional."
                  >
                    <input
                      value={fields.tags ?? ""}
                      onChange={(event) => setField("tags", event.target.value)}
                      placeholder="review, memory"
                      className={FIELD_INPUT}
                    />
                  </FieldLabel>
                </>
              ) : null}
            </>
          ) : null}

          {active.action === "evolutionStart" ? (
            <FieldLabel
              className={FIELD_LABEL}
              label={<><span>Session ID (optional)</span></>}
              help="Id for the new evolution session. Optional; the pod generates one when blank."
            >
              <input
                value={fields.sessionId ?? ""}
                onChange={(event) => setField("sessionId", event.target.value)}
                placeholder="auto-generated when blank"
                className={FIELD_INPUT}
              />
            </FieldLabel>
          ) : null}

          {active.action === "evolutionEnd" ? (
            <Help text="Ends the current evolution session and returns its summary. Brain changes stay recorded in the session history.">
              <p className="mt-3 rounded border border-line bg-paper p-3 text-xs text-ink-soft">
                Ends the current evolution session and returns its summary. Brain changes stay
                recorded in the session history.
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
              data-testid="brain-stack-result"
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
