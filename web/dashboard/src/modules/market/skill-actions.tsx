import { useState } from "react";
import { exec } from "../../api";
import { useOperatorSeat } from "../../frame/conn";
import { Help } from "../../frame/Tooltip";
import { actionErrorText, actionResult, type ActionResult } from "../../lib/action-result";
import { plainActionResult } from "../../lib/plain-display";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Guided C2 skill market controls (all 7 market_skill_* door verbs).
 *
 * Reads:
 *   market_skill_status { listingId }
 *   market_skill_gate   {}                    (read current gate)
 * Writes (operator-only, review/confirm):
 *   market_skill_list   { title, description?, payloadKind?, price?, capabilityTag?, context:{agentId?, consentGiven:true} }
 *   market_skill_buy    { listingId, buyerId, workspace? }
 *   market_skill_deliver{ tradeId, payload, agentId? }
 *   market_skill_settle { tradeId, decision, agentId }   (agentId is the buyer)
 *   market_skill_sweep  {}
 *   market_skill_gate   { value:true|false }
 */

export type SkillAction = "status" | "list" | "buy" | "deliver" | "settle" | "sweep" | "gate";

export interface SkillActionFields {
  listingId?: string;
  title?: string;
  description?: string;
  payloadKind?: string;
  price?: string;
  capabilityTag?: string;
  sellerId?: string;
  buyerId?: string;
  workspace?: string;
  tradeId?: string;
  payload?: string;
  agentId?: string;
  decision?: string;
  gateMode?: string;
}

export const SKILL_ACTIONS: ReadonlyArray<{
  action: SkillAction;
  tool: string;
  label: string;
  short: string;
}> = [
  { action: "status", tool: "market_skill_status", label: "Read skill status", short: "skill status" },
  { action: "list", tool: "market_skill_list", label: "List a skill", short: "listing" },
  { action: "buy", tool: "market_skill_buy", label: "Buy a skill", short: "buy" },
  { action: "deliver", tool: "market_skill_deliver", label: "Deliver a skill payload", short: "delivery" },
  { action: "settle", tool: "market_skill_settle", label: "Settle a skill trade", short: "settlement" },
  { action: "sweep", tool: "market_skill_sweep", label: "Sweep stale skill trades", short: "sweep" },
  { action: "gate", tool: "market_skill_gate", label: "Read or change the skills gate", short: "gate" },
];

const EMPTY_TEXT: Record<SkillAction, string> = {
  status: "The pod returned no skill status.",
  list: "Skill listing accepted. The pod returned no listing details.",
  buy: "Skill trade opened. The pod returned no trade details.",
  deliver: "Skill payload delivered. The pod returned no delivery details.",
  settle: "Skill trade settled. The pod returned no settlement details.",
  sweep: "Skill sweep ran. The pod returned no sweep details.",
  gate: "The pod returned the skills gate state.",
};

const FALSE_FIELDS: Partial<Record<SkillAction, string[]>> = {
  list: ["listed"],
  buy: ["bought"],
  deliver: ["delivered"],
  settle: ["settled"],
  sweep: ["swept"],
};

export type SkillActionBuild =
  | { ok: true; action: SkillAction; tool: string; args: Record<string, unknown> }
  | { ok: false; error: string };

function clean(value?: string): string {
  return (value ?? "").trim();
}

function numberField(
  raw: string | undefined,
  label: string,
): { ok: true; value?: number } | { ok: false; error: string } {
  const value = clean(raw);
  if (!value) return { ok: true };
  const number = Number(value);
  if (!Number.isFinite(number)) return { ok: false, error: `${label} must be a number.` };
  if (number < 0) {
    return { ok: false, error: `${label} cannot be negative.` };
  }
  return { ok: true, value: number };
}

/** True when the chosen action changes state and needs review/confirm. */
export function isSkillWrite(action: SkillAction, fields: SkillActionFields): boolean {
  if (action === "status") return false;
  if (action === "gate") return (clean(fields.gateMode) || "read") !== "read";
  return true;
}

/** Build exact arguments for one of the seven skill market tools. */
export function buildSkillAction(action: SkillAction, fields: SkillActionFields): SkillActionBuild {
  const tool = SKILL_ACTIONS.find((item) => item.action === action)?.tool;
  if (!tool) return { ok: false, error: "Choose a skill market action." };

  if (action === "status") {
    const listingId = clean(fields.listingId);
    if (!listingId) return { ok: false, error: "Enter a listing ID." };
    return { ok: true, action, tool, args: { listingId } };
  }

  if (action === "list") {
    const title = clean(fields.title);
    if (!title) return { ok: false, error: "Enter a skill title." };
    const payloadKind = clean(fields.payloadKind) || "text";
    if (payloadKind !== "text" && payloadKind !== "code") {
      return { ok: false, error: "Choose a payload kind: text or code." };
    }
    const price = numberField(fields.price, "Price");
    if (!price.ok) return price;
    const args: Record<string, unknown> = {
      title,
      payloadKind,
      context: {
        consentGiven: true,
        ...(clean(fields.sellerId) ? { agentId: clean(fields.sellerId) } : {}),
      },
    };
    const description = clean(fields.description);
    if (description) args.description = description;
    const capabilityTag = clean(fields.capabilityTag);
    if (capabilityTag) args.capabilityTag = capabilityTag;
    if (price.value !== undefined) args.price = price.value;
    return { ok: true, action, tool, args };
  }

  if (action === "buy") {
    const listingId = clean(fields.listingId);
    if (!listingId) return { ok: false, error: "Enter a listing ID." };
    const buyerId = clean(fields.buyerId);
    if (!buyerId) return { ok: false, error: "Enter a buyer ID." };
    const workspace = clean(fields.workspace);
    return {
      ok: true,
      action,
      tool,
      args: { listingId, buyerId, ...(workspace ? { workspace } : {}) },
    };
  }

  if (action === "deliver") {
    const tradeId = clean(fields.tradeId);
    if (!tradeId) return { ok: false, error: "Enter a trade ID." };
    const payload = fields.payload ?? "";
    if (!payload.trim()) return { ok: false, error: "Enter the payload to deliver." };
    if (payload.length > 65536) return { ok: false, error: "Payload must be 65536 characters or fewer." };
    const agentId = clean(fields.agentId);
    return {
      ok: true,
      action,
      tool,
      args: { tradeId, payload, ...(agentId ? { agentId } : {}) },
    };
  }

  if (action === "settle") {
    const tradeId = clean(fields.tradeId);
    if (!tradeId) return { ok: false, error: "Enter a trade ID." };
    const decision = clean(fields.decision);
    if (decision !== "confirm" && decision !== "refute") {
      return { ok: false, error: "Choose a settle decision: confirm or refute." };
    }
    const agentId = clean(fields.agentId);
    if (!agentId) return { ok: false, error: "Enter the buyer agent ID." };
    return { ok: true, action, tool, args: { tradeId, decision, agentId } };
  }

  if (action === "sweep") {
    return { ok: true, action, tool, args: {} };
  }

  const gateMode = clean(fields.gateMode) || "read";
  if (gateMode !== "read" && gateMode !== "on" && gateMode !== "off") {
    return { ok: false, error: "Choose gate mode: read, on, or off." };
  }
  return {
    ok: true,
    action,
    tool,
    args: gateMode === "read" ? {} : { value: gateMode === "on" },
  };
}

/** Call one skill market tool through the shared action-result rule. */
export async function runSkillAction(
  action: SkillAction,
  fields: SkillActionFields,
): Promise<ActionResult> {
  const built = buildSkillAction(action, fields);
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

const FIELD_LABEL = "mt-3 block text-xs font-medium text-ink-soft";
const FIELD_INPUT =
  "mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink outline-none focus:border-accent";

const GATE_COPY =
  "The skills gate is off by default. While it is off, list, buy, deliver, settle, status, and sweep are refused. Turn the gate on before you use them.";

/** Show a skill result as plain words, never as a typed code or raw JSON blob. */
export function plainSkillResult(result: ActionResult): string {
  return plainActionResult(result, {
    E_SKILLS_DISABLED: "The skills gate is off. Ask an operator to turn it on, then try again.",
  });
}

function warningFor(action: SkillAction, fields: SkillActionFields): string | null {
  if (!isSkillWrite(action, fields)) return null;
  switch (action) {
    case "list":
      return "This creates a paid skill listing. The price is in credits. Review it, then confirm.";
    case "buy":
      return "This opens a skill trade and holds escrow credit. No debit happens until the buyer confirms settlement. Review it, then confirm.";
    case "deliver":
      return "This stores the delivered payload and hash on the trade. The buyer decides confirm or refute. Review it, then confirm.";
    case "settle":
      return "Confirm debits escrow and records positive seller trust; refute releases the hold with no debit and records a negative trust record. Review it, then confirm.";
    case "sweep":
      return "This releases stale pending-delivery escrow holds with no debit and no trust penalty. Review it, then confirm.";
    case "gate":
      return `This changes whether the skill market is on for this brain. ${GATE_COPY} Review it, then confirm.`;
    default:
      return null;
  }
}

export function SkillMarketPanel({
  caps,
}: {
  caps: Array<{ name: string; allowed?: boolean; description?: string; guestClass?: string }>;
}) {
  const operatorSeat = useOperatorSeat();
  const allowedCaps = caps.filter((cap) => cap.allowed !== false);
  const isUsable = (name: string) => {
    const cap = allowedCaps.find((row) => row.name === name);
    return !!cap && (operatorSeat || cap.guestClass === "read");
  };
  const hasLockedWrite =
    !operatorSeat &&
    allowedCaps.some(
      (cap) => SKILL_ACTIONS.some((item) => item.tool === cap.name) && cap.guestClass !== "read",
    );
  const actionLabel = (item: (typeof SKILL_ACTIONS)[number]) =>
    item.action === "gate" && !operatorSeat ? "Read the skills gate" : item.label;
  const available = SKILL_ACTIONS.filter((item) => isUsable(item.tool));
  const canReadStatus = isUsable("market_skill_status");
  const canReadGate = isUsable("market_skill_gate");
  const initial = available.find((item) => item.action === "status")?.action ?? available[0]?.action ?? "status";
  const [action, setAction] = useState<SkillAction>(initial);
  const [fields, setFields] = useState<SkillActionFields>({ gateMode: "read", payloadKind: "text", decision: "confirm" });
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<ActionResult | null>(null);

  if (available.length === 0 && !hasLockedWrite) return null;
  const active = available.find((item) => item.action === action) ?? (available[0] ?? null);
  const needsConfirm = active ? isSkillWrite(active.action, fields) : false;
  const gateMode = clean(fields.gateMode) || "read";

  const setField = (key: keyof SkillActionFields, value: string) => {
    setFields((previous) => ({ ...previous, [key]: value }));
    setConfirm(false);
    setOut(null);
  };

  const run = async () => {
    if (!active) return;
    const activeCap = allowedCaps.find((cap) => cap.name === active.tool);
    if (!operatorSeat && activeCap?.guestClass !== "read") {
      setOut({ text: "Skill market actions need an operator seat.", bad: true });
      setConfirm(false);
      return;
    }
    if (!operatorSeat && active.action === "gate" && gateMode !== "read") {
      setOut({ text: "Changing the skills gate needs an operator seat.", bad: true });
      setConfirm(false);
      return;
    }
    const built = buildSkillAction(active.action, fields);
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
      setOut(await runSkillAction(active.action, fields));
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  };

  const warning = active ? warningFor(active.action, fields) : null;
  const buttonText = busy
    ? "Running…"
    : needsConfirm
      ? `${confirm ? "Confirm" : "Review"} ${active?.short ?? "action"}`
      : active?.action === "gate"
        ? "Read gate"
        : "Read skill status";

  return (
    <section
      className="mt-6 rounded-lg border border-line bg-surface p-4"
      data-testid="market-skill-panel"
    >
      <Help text="List, buy, deliver, and settle paid skills through escrow. The skills gate is off by default, so these actions are refused until an operator turns it on.">
        <h2 className="text-sm font-semibold">Skill market</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        List, buy, deliver, and settle paid skills through escrow. The skills gate
        is off by default. While it is off, these actions are refused until an
        operator turns the gate on.
      </p>

      {hasLockedWrite ? (
        <div
          className="mt-3 rounded border border-line bg-paper p-3 text-xs text-ink-soft"
          data-testid="skill-operator-gate"
        >
          <p className="font-medium text-ink">Skill market actions need an operator seat</p>
          <p className="mt-1">
            {canReadStatus || canReadGate
              ? `You can read ${
                  canReadStatus && canReadGate
                    ? "skill status and the gate"
                    : canReadStatus
                      ? "skill status"
                      : "the skills gate"
                } here. `
              : ""}
            Sign in with an admin account and bind an operator seat in Settings to
            list, buy, deliver, settle, sweep, or change the market.skillsEnabled gate.
          </p>
        </div>
      ) : null}

      {active ? (
        <>
          <FieldLabel
            className={FIELD_LABEL}
            label={<><span>Action</span></>}
            help="Choose a skill market action. The fields below change to match it. Write actions ask for review and confirmation."
          >
            <select
              value={active.action}
              onChange={(event) => {
                setAction(event.target.value as SkillAction);
                setFields({ gateMode: "read", payloadKind: "text", decision: "confirm" });
                setConfirm(false);
                setOut(null);
              }}
              className={FIELD_INPUT}
            >
              {available.map((item) => (
                <option key={item.action} value={item.action}>
                  {actionLabel(item)}
                </option>
              ))}
            </select>
          </FieldLabel>

          {active.action === "status" ? (
            <FieldLabel
              className={FIELD_LABEL}
              label={<><span>Listing ID</span></>}
              help="The skill listing id to read the status of. Required."
            >
              <input
                value={fields.listingId ?? ""}
                onChange={(event) => setField("listingId", event.target.value)}
                placeholder="listing_..."
                className={FIELD_INPUT}
              />
            </FieldLabel>
          ) : null}

          {active.action === "list" ? (
            <>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>Title</span></>}
                help="Title for the skill listing. Required."
              >
                <input
                  value={fields.title ?? ""}
                  onChange={(event) => setField("title", event.target.value)}
                  placeholder="What the skill does"
                  className={FIELD_INPUT}
                />
              </FieldLabel>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>Description (optional)</span></>}
                help="Short description of the skill. Optional."
              >
                <input
                  value={fields.description ?? ""}
                  onChange={(event) => setField("description", event.target.value)}
                  placeholder="Short summary"
                  className={FIELD_INPUT}
                />
              </FieldLabel>
              <div className="grid gap-3 sm:grid-cols-2">
                <FieldLabel
                  className={FIELD_LABEL}
                  label={<><span>Payload kind</span></>}
                  help="Whether the delivered skill payload is text or code."
                >
                  <select
                    value={fields.payloadKind ?? "text"}
                    onChange={(event) => setField("payloadKind", event.target.value)}
                    className={FIELD_INPUT}
                  >
                    <option value="text">text</option>
                    <option value="code">code</option>
                  </select>
                </FieldLabel>
                <FieldLabel
                  className={FIELD_LABEL}
                  label={<><span>Price in credits (optional, default 1)</span></>}
                  help="Price in credits. Optional; the default is 1. Must be zero or more."
                >
                  <input
                    value={fields.price ?? ""}
                    onChange={(event) => setField("price", event.target.value)}
                    inputMode="decimal"
                    placeholder="1"
                    className={FIELD_INPUT}
                  />
                </FieldLabel>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <FieldLabel
                  className={FIELD_LABEL}
                  label={<><span>Capability tag (optional)</span></>}
                  help="Optional capability tag buyers can search for, such as review."
                >
                  <input
                    value={fields.capabilityTag ?? ""}
                    onChange={(event) => setField("capabilityTag", event.target.value)}
                    placeholder="e.g. review"
                    className={FIELD_INPUT}
                  />
                </FieldLabel>
                <FieldLabel
                  className={FIELD_LABEL}
                  label={<><span>Seller agent ID (optional)</span></>}
                  help="Seller agent id. Optional; sent as context.agentId and used for escrow and trust."
                >
                  <input
                    value={fields.sellerId ?? ""}
                    onChange={(event) => setField("sellerId", event.target.value)}
                    placeholder="Sent as context.agentId"
                    className={FIELD_INPUT}
                  />
                </FieldLabel>
              </div>
              <p className="mt-2 text-xs text-ink-soft">
                The form sends <code>context.consentGiven: true</code> with the listing.
              </p>
            </>
          ) : null}

          {active.action === "buy" ? (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <FieldLabel
                  className={FIELD_LABEL}
                  label={<><span>Listing ID</span></>}
                  help="The skill listing to buy. Required."
                >
                  <input
                    value={fields.listingId ?? ""}
                    onChange={(event) => setField("listingId", event.target.value)}
                    placeholder="listing_..."
                    className={FIELD_INPUT}
                  />
                </FieldLabel>
                <FieldLabel
                  className={FIELD_LABEL}
                  label={<><span>Buyer ID</span></>}
                  help="Agent that buys the skill. Required."
                >
                  <input
                    value={fields.buyerId ?? ""}
                    onChange={(event) => setField("buyerId", event.target.value)}
                    placeholder="buyer agent id"
                    className={FIELD_INPUT}
                  />
                </FieldLabel>
              </div>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>Workspace (optional org-pool scope)</span></>}
                help="Workspace that scopes an org-pool purchase. Optional."
              >
                <input
                  value={fields.workspace ?? ""}
                  onChange={(event) => setField("workspace", event.target.value)}
                  placeholder="team-a"
                  className={FIELD_INPUT}
                />
              </FieldLabel>
            </>
          ) : null}

          {active.action === "deliver" ? (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <FieldLabel
                  className={FIELD_LABEL}
                  label={<><span>Trade ID</span></>}
                  help="The skill trade to deliver against. Required."
                >
                  <input
                    value={fields.tradeId ?? ""}
                    onChange={(event) => setField("tradeId", event.target.value)}
                    placeholder="trade_..."
                    className={FIELD_INPUT}
                  />
                </FieldLabel>
                <FieldLabel
                  className={FIELD_LABEL}
                  label={<><span>Seller agent ID (optional)</span></>}
                  help="Seller agent id. Optional; the pod uses it to check the trade party."
                >
                  <input
                    value={fields.agentId ?? ""}
                    onChange={(event) => setField("agentId", event.target.value)}
                    placeholder="seller agent id"
                    className={FIELD_INPUT}
                  />
                </FieldLabel>
              </div>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>Payload (required, 64KB max)</span></>}
                help="The deliverable text or code. Required, up to 65536 characters."
              >
                <textarea
                  rows={5}
                  value={fields.payload ?? ""}
                  onChange={(event) => setField("payload", event.target.value)}
                  placeholder="The deliverable text or code"
                  spellCheck={false}
                  className={`${FIELD_INPUT} font-mono text-xs`}
                />
              </FieldLabel>
              <p className="mt-1 text-[10px] text-ink-soft">
                {(fields.payload ?? "").length} / 65536 characters
              </p>
            </>
          ) : null}

          {active.action === "settle" ? (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <FieldLabel
                  className={FIELD_LABEL}
                  label={<><span>Trade ID</span></>}
                  help="The skill trade to settle. Required."
                >
                  <input
                    value={fields.tradeId ?? ""}
                    onChange={(event) => setField("tradeId", event.target.value)}
                    placeholder="trade_..."
                    className={FIELD_INPUT}
                  />
                </FieldLabel>
                <FieldLabel
                  className={FIELD_LABEL}
                  label={<><span>Decision</span></>}
                  help="Confirm debits escrow and records positive seller trust. Refute releases the hold with no debit and records a negative trust record."
                >
                  <select
                    value={fields.decision ?? "confirm"}
                    onChange={(event) => setField("decision", event.target.value)}
                    className={FIELD_INPUT}
                  >
                    <option value="confirm">confirm</option>
                    <option value="refute">refute</option>
                  </select>
                </FieldLabel>
              </div>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>Buyer agent ID (must match the buyer of record)</span></>}
                help="Buyer agent id. Required, and must match the buyer of record on the trade."
              >
                <input
                  value={fields.agentId ?? ""}
                  onChange={(event) => setField("agentId", event.target.value)}
                  placeholder="buyer agent id"
                  className={FIELD_INPUT}
                />
              </FieldLabel>
            </>
          ) : null}

          {active.action === "sweep" ? (
            <Help text="Sweep releases stale pending_delivery escrow holds with no debit, restores supply, and adds no trust penalty. Delivered trades stay for the buyer to settle.">
              <p className="mt-3 rounded border border-line bg-paper p-3 text-xs text-ink-soft">
                The sweep releases stale <span className="font-mono">pending_delivery</span>{" "}
                escrow holds with no debit, restores supply, and adds no trust penalty.
                Delivered trades stay for the buyer to settle.
              </p>
            </Help>
          ) : null}

          {active.action === "gate" ? (
            <>
              <FieldLabel
                className={FIELD_LABEL}
                label={<><span>Gate action</span></>}
                help="Read the current skills gate, or turn it on or off. Changing the gate needs an operator seat and confirmation."
              >
                <select
                  value={gateMode}
                  onChange={(event) => setField("gateMode", event.target.value)}
                  className={FIELD_INPUT}
                >
                  <option value="read">read current gate</option>
                  {operatorSeat ? <option value="on">turn the skills gate on</option> : null}
                  {operatorSeat ? <option value="off">turn the skills gate off</option> : null}
                </select>
              </FieldLabel>
              <Help text={GATE_COPY}>
                <p className="mt-2 rounded border border-line bg-paper p-3 text-xs text-ink-soft">
                  {GATE_COPY}
                </p>
              </Help>
            </>
          ) : null}

          {warning ? (
            <p className="mt-3 rounded border border-err/40 bg-err/10 p-2 text-xs text-err">
              {warning}
            </p>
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
              data-testid="skill-action-result"
              className={`mt-3 overflow-auto whitespace-pre-wrap break-words rounded border px-3 py-2 font-mono text-xs ${
                out.bad ? "border-err/40 text-err" : "border-line"
              }`}
            >
              {plainSkillResult(out)}
            </pre>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
