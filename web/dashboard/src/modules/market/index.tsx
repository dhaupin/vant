import { useState } from "react";
import { ApiError, exec } from "../../api";
import { Refusal } from "../../frame/Refusal";
import {
  NotConnected,
  useDoorOpen,
  useOperatorSeat,
  useToolsQuery,
  toolsByPrefix,
} from "../../frame/conn";
import { useEvents } from "../../frame/events";
import { toolLabel } from "../../frame/ToolCall";
import { Help } from "../../frame/Tooltip";
import {
  actionErrorText,
  actionFailure,
  actionResult,
  type ActionResult,
} from "../../lib/action-result";
import { plainActionResult, plainDetail } from "../../lib/plain-display";
import { SkillMarketPanel } from "./skill-actions";
import { FieldLabel } from "../../frame/FieldLabel";

/**
 * Module: market (catalog #10, P2 depth). Wired to the door's REAL set
 * (schemas probed live 2026-10-15): market_search { query?, type?, tags? }
 * is the BROWSE (market_list is the write/listing tool — it demands
 * type+title+price and answers MCP_INPUT_INVALID without them);
 * market_get { listingId } opens one listing.
 *
 * Guided reads cover search, get, stats, getTrade, and getBids. Guided writes
 * cover list, bid, trade, and cancelTrade behind the operator seat and a
 * review/confirm step. Every write keeps the market consent flag.
 */

interface Listing {
  id?: string;
  listingId?: string;
  type?: string;
  title?: string;
  summary?: string;
  price?: string;
  tags?: unknown;
  [k: string]: unknown;
}

const MARKET_TYPES = ["knowledge", "insight", "memory", "favor"] as const;
type MarketType = (typeof MARKET_TYPES)[number];

export type MarketAction = "list" | "bid" | "trade" | "cancelTrade";

export interface MarketActionFields {
  type?: string;
  title?: string;
  summary?: string;
  price?: string;
  description?: string;
  tags?: string;
  reward?: string;
  listingId?: string;
  buyerId?: string;
  tradeId?: string;
  agentId?: string;
}

export const MARKET_WRITE_ACTIONS: ReadonlyArray<{
  action: MarketAction;
  tool: string;
  label: string;
}> = [
  { action: "list", tool: "market_list", label: "Place a listing" },
  { action: "bid", tool: "market_bid", label: "Place a bid" },
  { action: "trade", tool: "market_trade", label: "Execute a trade" },
  { action: "cancelTrade", tool: "market_cancelTrade", label: "Cancel a trade" },
];

const GUIDED_MARKET_TOOLS = new Set([
  "market_list",
  "market_search",
  "market_get",
  "market_bid",
  "market_trade",
  "market_cancelTrade",
  "market_getTrade",
  "market_getBids",
  "market_stats",
  "market_skill_list",
  "market_skill_buy",
  "market_skill_deliver",
  "market_skill_settle",
  "market_skill_status",
  "market_skill_sweep",
  "market_skill_gate",
]);

const EMPTY_TEXT: Record<MarketAction, string> = {
  list: "Listing accepted. The pod returned no listing details.",
  bid: "Bid accepted. The pod returned no bid details.",
  trade: "Trade accepted. The pod returned no trade details.",
  cancelTrade: "Trade cancelled. The pod returned no cancellation details.",
};

function parseTags(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const clean = part.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

export function buildMarketAction(
  action: MarketAction,
  fields: MarketActionFields,
):
  | { ok: true; action: MarketAction; tool: string; args: Record<string, unknown> }
  | { ok: false; error: string } {
  const clean = (value?: string) => (value ?? "").trim();
  if (action === "list") {
    const type = clean(fields.type) || "knowledge";
    if (!MARKET_TYPES.includes(type as MarketType)) {
      return { ok: false, error: "Choose a listing type: knowledge, insight, memory, or favor." };
    }
    const title = clean(fields.title);
    if (!title) return { ok: false, error: "Enter a listing title." };
    return {
      ok: true,
      action,
      tool: "market_list",
      args: listingArgs(type, title, fields.summary ?? "", fields.price ?? ""),
    };
  }
  if (action === "bid") {
    const title = clean(fields.title);
    if (!title) return { ok: false, error: "Enter a bid title." };
    const args: Record<string, unknown> = { title };
    const description = clean(fields.description);
    const tags = parseTags(fields.tags ?? "");
    const reward = clean(fields.reward);
    if (description) args.description = description;
    if (tags.length > 0) args.tags = tags;
    if (reward) args.reward = reward;
    return { ok: true, action, tool: "market_bid", args: withMarketConsent("market_bid", args) };
  }
  if (action === "trade") {
    const listingId = clean(fields.listingId);
    const buyerId = clean(fields.buyerId);
    if (!listingId) return { ok: false, error: "Enter a listing ID." };
    if (!buyerId) return { ok: false, error: "Enter a buyer ID." };
    return {
      ok: true,
      action,
      tool: "market_trade",
      args: withMarketConsent("market_trade", { listingId, buyerId }),
    };
  }
  const tradeId = clean(fields.tradeId);
  const agentId = clean(fields.agentId);
  if (!tradeId) return { ok: false, error: "Enter a trade ID." };
  if (!agentId) return { ok: false, error: "Enter the agent ID that cancels the trade." };
  return {
    ok: true,
    action,
    tool: "market_cancelTrade",
    args: { tradeId, agentId },
  };
}

/** Call one guided market write and apply the shared action-result rule. */
export async function runMarketAction(
  action: MarketAction,
  fields: MarketActionFields,
): Promise<ActionResult> {
  const built = buildMarketAction(action, fields);
  if (!built.ok) return { text: built.error, bad: true };
  try {
    const raw = await exec(built.tool, built.args);
    return actionResult(raw, {
      emptyText: EMPTY_TEXT[action],
      ...(action === "cancelTrade" ? { falseFields: ["cancelled"] } : {}),
    });
  } catch (err) {
    return { text: actionErrorText(err), bad: true };
  }
}

/** Call one guided market read and apply the shared action-result rule. */
export async function runMarketRead(
  tool: string,
  args: Record<string, unknown>,
  emptyText: string,
): Promise<ActionResult> {
  try {
    return actionResult(await exec(tool, args), { emptyText });
  } catch (err) {
    return { text: actionErrorText(err), bad: true };
  }
}

function isGuestReadCap(cap: { guestClass?: string }): boolean {
  return cap.guestClass === "read";
}

function ResultView({ result }: { result: ActionResult | null }) {
  if (!result) return null;
  const text = plainActionResult(result);
  const raw = result.text.trim();
  return (
    <div>
      <pre
        role={result.bad ? "alert" : "status"}
        aria-live="polite"
        className={`mt-3 overflow-auto whitespace-pre-wrap break-words rounded border px-3 py-2 text-xs ${
          result.bad ? "border-err/40 text-err" : "border-line"
        }`}
      >
        {text}
      </pre>
      {raw && raw !== text ? (
        <details className="mt-1 text-[10px] text-ink-soft">
          <summary className="cursor-pointer">Technical details</summary>
          <pre className="mt-1 overflow-auto whitespace-pre-wrap break-words rounded border border-line bg-paper p-2 font-mono text-[10px]">
            {raw}
          </pre>
        </details>
      ) : null}
    </div>
  );
}

export default function Market() {
  const fan = useEvents();
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();
  if (!open) {
    return (
      <NotConnected why="You are not connected yet. Sign in or add a guest token in Settings to use the market." />
    );
  }
  const caps = toolsQ.isSuccess
    ? toolsByPrefix(toolsQ.data, "market_").filter((c) => c.allowed !== false)
    : [];
  const names = new Set(caps.map((c) => c.name));
  const usableRead = (name: string) => {
    const cap = caps.find((row) => row.name === name);
    return !!cap && (operatorSeat || isGuestReadCap(cap));
  };
  const canSearch = usableRead("market_search");
  const canGet = usableRead("market_get");
  const canStats = usableRead("market_stats");
  const canGetTrade = usableRead("market_getTrade");
  const canGetBids = usableRead("market_getBids");
  const canList = operatorSeat && names.has("market_list");
  const canBid = operatorSeat && names.has("market_bid");
  const canTrade = operatorSeat && names.has("market_trade");
  const canCancel = operatorSeat && names.has("market_cancelTrade");
  const guidedWrites = new Set(MARKET_WRITE_ACTIONS.map((row) => row.tool));
  const hasLockedWrite =
    !operatorSeat && caps.some((c) => !isGuestReadCap(c) || guidedWrites.has(c.name));
  const moreCaps = caps.filter(
    (c) => !GUIDED_MARKET_TOOLS.has(c.name) && (operatorSeat || isGuestReadCap(c)),
  );

  const events = fan.ring.filter((e) => e.family === "market").slice(-15).reverse();

  let body = null;
  if (toolsQ.isError) {
    const e = toolsQ.error as ApiError;
    body =
      e.kind === "network" ? (
        <NotConnected why="The dashboard cannot reach the pod, so the market cannot load." />
      ) : (
        <Refusal error={e} onRetry={() => toolsQ.refetch()} />
      );
  }

  return (
    <div>
      <Help text="Browse market listings and send market actions through the pod door. You see only the actions your seat can use, and every write asks for review and confirmation.">
        <h1 className="text-lg font-semibold">Market</h1>
      </Help>
      <p className="mt-1 text-sm text-ink-soft">
        Browse listings and offer your own. The pod checks each trade and shows
        the result here.
      </p>
      {toolsQ.isPending ? <p className="mt-4 text-sm text-ink-soft">Opening the market…</p> : null}
      {body}
      {toolsQ.isSuccess && caps.length === 0 ? (
        <NotConnected why="This account cannot use market actions on this pod." />
      ) : null}

      {canSearch ? <BrowsePanel canGet={canGet} /> : null}
      {!canSearch && canGet ? <GetListingPanel /> : null}

      {canStats || canGetTrade || canGetBids ? (
        <section className="mt-4 rounded-lg border border-line bg-surface p-4" data-testid="market-reads">
          <Help text="Read-only market calls: totals, one trade, or the bid list. They do not change the market.">
            <h2 className="text-sm font-semibold">Market lookups</h2>
          </Help>
          <p className="mt-1 text-xs text-ink-soft">
            Read market totals, one trade, or the bid list. These calls do not
            change the market.
          </p>
          {canStats ? <StatsPanel /> : null}
          {canGetTrade ? <TradeLookupPanel /> : null}
          {canGetBids ? <BidsPanel /> : null}
        </section>
      ) : null}

      {hasLockedWrite ? (
        <section
          className="mt-4 rounded-lg border border-line bg-surface p-4 text-sm"
          data-testid="market-operator-gate"
        >
          <p className="font-medium">Market actions need an operator seat</p>
          <p className="mt-1 text-ink-soft">
            Your current seat can browse the market but cannot place listings,
            bid, trade, or cancel a trade, or read market totals, trade details,
            or bids. Sign in with an admin account and bind an operator seat in
            Settings to change the market.
          </p>
        </section>
      ) : null}

      {canList ? <ListPanel /> : null}
      {canBid ? <BidPanel /> : null}
      {canTrade ? <TradePanel /> : null}
      {canCancel ? <CancelTradePanel /> : null}

      {toolsQ.isSuccess ? <SkillMarketPanel caps={caps} /> : null}

      {moreCaps.length > 0 ? (
        <section className="mt-6" data-testid="market-more-actions">
          <Help text="Advanced market actions the pod offers. Open one, enter its values as JSON, and run it. Write actions ask for confirmation first.">
            <h2 className="text-sm font-semibold">More market actions</h2>
          </Help>
          <p className="mt-1 text-xs text-ink-soft">
            These extra market actions are for advanced use. Open one to see
            what it needs, enter the values, and choose Run action. The pod
            returns the result or a refusal.
          </p>
          {moreCaps.map((cap) => {
            const label = toolLabel(cap.name, cap.description);
            return (
              <details key={cap.name} className="mt-3 rounded-lg border border-line bg-surface p-3 text-sm">
                <summary className="flex cursor-pointer flex-wrap items-baseline gap-2 text-xs font-medium">
                  <span>{label ?? cap.name}</span>
                  {label ? (
                    <span className="font-mono text-[10px] font-normal text-ink-soft">· {cap.name}</span>
                  ) : null}
                </summary>
                {cap.description ? <p className="mt-1 text-xs text-ink-soft">{cap.description}</p> : null}
                {needsConsent(cap.name) ? (
                  <p className="mt-1 text-xs text-ink-soft">
                    This action records your consent to the market rules for
                    you. To see the pod refuse it, set context.consentGiven to
                    false in the values.
                  </p>
                ) : null}
                <RawArgsPanel name={cap.name} isWrite={!isGuestReadCap(cap)} />
              </details>
            );
          })}
        </section>
      ) : null}

      <section className="mt-6" data-testid="market-activity">
        <Help text="Live market events the pod has sent to this board. An empty list stays empty until the pod sends an event.">
          <h2 className="text-sm font-semibold">Recent market activity</h2>
        </Help>
        {events.length === 0 && fan.status === "live" ? (
          <p className="mt-1 text-xs text-ink-soft">
            No market activity yet. New events will show here.
          </p>
        ) : null}
        {events.length === 0 && fan.status !== "live" ? (
          <p className="mt-1 text-xs text-ink-soft">
            Sign in or bind a pod seat in Settings to see market activity.
          </p>
        ) : null}
        <ul className="mt-2 space-y-1.5">
          {events.map((e, i) => (
            <li key={`${e.at}-${i}`} className="rounded-md border border-line bg-surface px-3 py-1.5 text-xs">
              <span className="font-mono text-accent">market</span>{" "}
              <span className="text-ink-soft">{summarizeEvent(e.raw)}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

function valueText(value: unknown): string {
  if (value === null || value === undefined || value === "") return "";
  if (Array.isArray(value)) {
    return value.length ? value.map((item) => valueText(item)).filter(Boolean).join(", ") : "none";
  }
  if (typeof value === "object") return plainDetail(value, "");
  return String(value);
}

function ListingFields({ raw }: { raw: unknown }) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const fields: Array<[string, unknown]> = [
    ["Title", r.title],
    ["Type", r.type],
    ["Price", r.price],
    ["Summary", r.summary],
    ["Tags", r.tags],
    ["Seller", r.seller],
    ["Available", r.supply],
    ["Trades", r.trades],
    ["Views", r.views],
    [
      "Created",
      typeof r.created === "number" && Number.isFinite(r.created)
        ? new Date(r.created).toLocaleString()
        : r.created,
    ],
  ];
  const rows = fields
    .map(([label, value]) => [label, valueText(value)] as const)
    .filter(([, value]) => value !== "");
  if (rows.length === 0) return null;
  return (
    <dl className="mt-2 grid gap-x-4 gap-y-2 text-xs sm:grid-cols-2">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt className="text-[10px] uppercase tracking-wide text-ink-soft">{label}</dt>
          <dd className="break-words">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function BrowsePanel({ canGet }: { canGet: boolean }) {
  const [query, setQuery] = useState("");
  const [type, setType] = useState("");
  const [rows, setRows] = useState<Listing[] | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "done" | "err">("idle");
  const [err, setErr] = useState<string>("");
  const [detail, setDetail] = useState<{ id: string; raw: unknown; text: string; bad: boolean } | null>(null);

  const search = async () => {
    setState("loading");
    setErr("");
    setDetail(null);
    const args: Record<string, unknown> = {};
    const q = query.trim();
    if (q) args.query = q;
    if (type) args.type = type;
    try {
      const r = (await exec("market_search", args)) as unknown;
      const failure = actionFailure(r);
      if (failure) {
        setErr(actionResult(r).text);
        setState("err");
        return;
      }
      const results = r && typeof r === "object" ? (r as { results?: unknown }).results : undefined;
      const arr = Array.isArray(results) ? (results as Listing[]) : [];
      setRows(arr);
      setState("done");
    } catch (e) {
      setErr(actionErrorText(e));
      setState("err");
    }
  };

  const open = async (id: string) => {
    if (detail && detail.id === id && !detail.bad) {
      setDetail(null);
      return;
    }
    setDetail({ id, raw: null, text: "Loading details…", bad: false });
    try {
      const r = await exec("market_get", { listingId: id });
      const result = actionResult(r, { emptyText: "The pod returned no listing details." });
      if (result.bad) {
        setDetail({ id, raw: null, text: result.text, bad: true });
      } else {
        setDetail({ id, raw: r, text: result.text, bad: false });
      }
    } catch (e) {
      setDetail({ id, raw: null, text: actionErrorText(e), bad: true });
    }
  };

  return (
    <div className="mt-4 rounded-lg border border-line bg-surface p-4" data-testid="market-browse">
      <Help text="Search market listings by text and type through market_search. Results are read-only; only listings your seat can see come back.">
        <h2 className="text-sm font-semibold">Browse listings</h2>
      </Help>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row">
        <Help text="Words or a topic to match in listing titles and summaries. Optional.">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void search(); }}
            placeholder="Search by word or topic (optional)"
            aria-label="Search listings"
            className="w-full rounded-md border border-line bg-paper px-2 py-1.5 text-sm outline-none focus:border-accent"
          />
        </Help>
        <Help text="Show only listings of one type, or any type.">
          <select
            value={type}
            onChange={(e) => setType(e.target.value)}
            aria-label="Listing type"
            className="shrink-0 rounded-md border border-line bg-paper px-2 py-1.5 text-sm"
          >
            <option value="">Any type</option>
            <option value="knowledge">Knowledge</option>
            <option value="insight">Insight</option>
            <option value="memory">Memory</option>
            <option value="favor">Favor</option>
          </select>
        </Help>
        <Help text="Ask the pod for listings that match the search text and type.">
          <button
            type="button"
            onClick={search}
            disabled={state === "loading"}
            className="shrink-0 rounded-md bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
          >
            {state === "loading" ? "Searching…" : "Find listings"}
          </button>
        </Help>
      </div>

      {state === "err" ? (
        <p role="alert" className="mt-3 break-words rounded-md border border-err/40 bg-err/5 px-3 py-2 text-xs text-err">
          The search could not run: {err}
        </p>
      ) : null}
      {state === "loading" ? (
        <p className="mt-3 text-xs text-ink-soft" aria-live="polite">
          Looking for listings…
        </p>
      ) : null}
      {state === "done" && rows ? (
        rows.length === 0 ? (
          <p className="mt-3 text-xs text-ink-soft">
            No listings match this search. Try a different word or type.
          </p>
        ) : (
          <ul className="mt-3 space-y-2">
            {rows.map((row, i) => {
              const id = row.id ?? row.listingId ?? `row-${i}`;
              return (
                <li key={String(id)} className="rounded border border-line bg-paper px-3 py-2 text-sm">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="font-medium">{row.title ?? "(untitled)"}</span>
                    {row.price ? <span className="text-xs text-ink-soft">{row.price}</span> : null}
                  </div>
                  {row.summary ? <p className="mt-0.5 text-xs text-ink-soft">{String(row.summary).slice(0, 160)}</p> : null}
                  {canGet ? (
                    <Help text="Read this listing's full record with market_get. Open it again to hide the details.">
                      <button type="button" onClick={() => void open(String(id))} className="mt-1 text-xs text-accent underline">
                        {detail && detail.id === String(id) && !detail.bad ? "Hide details" : "View details"}
                      </button>
                    </Help>
                  ) : null}
                  {detail && detail.id === String(id) ? (
                    <div className="mt-2">
                      <Help text="The listing record the pod returned with market_get. Only fields the pod reports are shown.">
                        <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
                          Listing details
                        </p>
                      </Help>
                      {detail.bad ? (
                        <pre
                          role="alert"
                          aria-live="polite"
                          className="mt-1 overflow-auto rounded border border-err/40 p-2 font-mono text-xs"
                        >
                          {detail.text}
                        </pre>
                      ) : detail.raw ? (
                        <>
                          <ListingFields raw={detail.raw} />
                          <details className="mt-2 text-xs text-ink-soft">
                            <Help text="The complete listing payload the pod sent, shown as received.">
                              <summary className="cursor-pointer">Show raw listing data</summary>
                            </Help>
                            <pre className="mt-1 overflow-auto rounded border border-line bg-surface p-2 font-mono text-xs">
                              {detail.text}
                            </pre>
                          </details>
                        </>
                      ) : (
                        <p role="status" aria-live="polite" className="mt-1 text-xs text-ink-soft">
                          {detail.text}
                        </p>
                      )}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )
      ) : null}
    </div>
  );
}

function GetListingPanel() {
  const [id, setId] = useState("");
  const [out, setOut] = useState<ActionResult | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const listingId = id.trim();
    if (!listingId) {
      setOut({ text: "Enter a listing ID.", bad: true });
      return;
    }
    setBusy(true);
    setOut(null);
    try {
      setOut(await runMarketRead("market_get", { listingId }, "The pod returned no listing details."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mt-4 rounded-lg border border-line bg-surface p-4" data-testid="market-get">
      <Help text="Read one market listing by its id with market_get. This does not change the listing.">
        <h2 className="text-sm font-semibold">Open a listing</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">Read one listing by its ID.</p>
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <FieldLabel
          className="min-w-0 flex-1 text-xs text-ink-soft"
          label={<><span>Listing ID</span></>}
          help="The listing id, usually starting with listing_. Required."
        >
          <input
            value={id}
            onChange={(event) => setId(event.target.value)}
            placeholder="listing_..."
            className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
          />
        </FieldLabel>
        <Help text="Ask the pod for the listing record with this id.">
          <button
            type="button"
            onClick={() => void load()}
            disabled={busy || !id.trim()}
            className="rounded border border-line px-2 py-1.5 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {busy ? "Loading…" : "Open listing"}
          </button>
        </Help>
      </div>
      <ResultView result={out} />
    </section>
  );
}

function StatsPanel() {
  const [out, setOut] = useState<ActionResult | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setBusy(true);
    setOut(null);
    try {
      setOut(await runMarketRead("market_stats", {}, "The pod returned no market statistics."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-3" data-testid="market-stats">
      <Help text="Market totals reported by market_stats, such as listing and trade counts. Read-only.">
        <h3 className="text-xs font-semibold">Market totals</h3>
      </Help>
      <Help text="Read the current market totals from the pod.">
        <button
          type="button"
          onClick={() => void load()}
          disabled={busy}
          className="mt-1 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
        >
          {busy ? "Loading…" : "Load market stats"}
        </button>
      </Help>
      <ResultView result={out} />
    </div>
  );
}

function TradeLookupPanel() {
  const [tradeId, setTradeId] = useState("");
  const [out, setOut] = useState<ActionResult | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const id = tradeId.trim();
    if (!id) {
      setOut({ text: "Enter a trade ID.", bad: true });
      return;
    }
    setBusy(true);
    setOut(null);
    try {
      setOut(await runMarketRead("market_getTrade", { tradeId: id }, "The pod returned no trade details."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-4" data-testid="market-get-trade">
      <Help text="Read one trade by its id with market_getTrade. This does not change the trade.">
        <h3 className="text-xs font-semibold">Look up a trade</h3>
      </Help>
      <div className="mt-1 flex flex-wrap items-end gap-2">
        <FieldLabel
          className="min-w-0 flex-1 text-xs text-ink-soft"
          label={<><span>Trade ID</span></>}
          help="The trade id, usually starting with trade_. Required."
        >
          <input
            value={tradeId}
            onChange={(event) => setTradeId(event.target.value)}
            placeholder="trade_..."
            className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
          />
        </FieldLabel>
        <Help text="Ask the pod for the trade record with this id.">
          <button
            type="button"
            onClick={() => void load()}
            disabled={busy || !tradeId.trim()}
            className="rounded border border-line px-2 py-1.5 text-xs hover:bg-ink/5 disabled:opacity-50"
          >
            {busy ? "Loading…" : "Open trade"}
          </button>
        </Help>
      </div>
      <ResultView result={out} />
    </div>
  );
}

function BidsPanel() {
  const [out, setOut] = useState<ActionResult | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setBusy(true);
    setOut(null);
    try {
      setOut(await runMarketRead("market_getBids", {}, "The pod returned no bids."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-4" data-testid="market-bids">
      <Help text="The open bids other agents have placed with market_getBids. Read-only.">
        <h3 className="text-xs font-semibold">Open bids</h3>
      </Help>
      <Help text="Read the current open bids from the pod.">
        <button
          type="button"
          onClick={() => void load()}
          disabled={busy}
          className="mt-1 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
        >
          {busy ? "Loading…" : "Load bids"}
        </button>
      </Help>
      <ResultView result={out} />
    </div>
  );
}

/**
 * The market WRITE verbs ask for consent. market.list/bid/trade call
 * governance with `requiresConsent: true` and read `context.consentGiven`.
 * The door now states the flag for a call that leaves it out, and an
 * explicit `false` is refused with a message that NAMES the flag
 * (`consent flag missing: market_list needs context.consentGiven: true`).
 * Every panel below states it too, so the page never depends on a default.
 * Measured 2026-12-14 on the test pod: a call with `context: { consentGiven:
 * true }` created listing_2b55f994.
 */
const MARKET_CONSENT_TOOLS = new Set(["market_list", "market_bid", "market_trade"]);

export function needsConsent(name: string): boolean {
  return MARKET_CONSENT_TOOLS.has(name);
}

/**
 * Merge `context.consentGiven: true` into the args of a market write verb.
 * An explicit `false` is kept as given: a caller who wants to see the gate
 * refuse can still ask for it.
 */
export function withMarketConsent(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (!needsConsent(name)) return args;
  const existing = args.context && typeof args.context === "object" && !Array.isArray(args.context)
    ? args.context as Record<string, unknown>
    : {};
  if (existing.consentGiven !== undefined) return { ...args, context: existing };
  return { ...args, context: { ...existing, consentGiven: true } };
}

function summarizeEvent(raw: unknown): string {
  if (raw && typeof raw === "object") {
    const r = raw as Record<string, unknown>;
    const parts = ["title", "summary", "text", "kind", "type"]
      .map((key) => (typeof r[key] === "string" ? (r[key] as string).trim() : ""))
      .filter(Boolean);
    if (parts.length > 0) return parts.join(": ").slice(0, 160);
    return "New market event";
  }
  return String(raw ?? "");
}

/**
 * The body a raw panel sends: the JSON in the box, with the consent flag
 * added for the three market write verbs. Exported so a test can pin the
 * flag without a browser.
 */
export function marketArgs(name: string, raw: string): Record<string, unknown> {
  const parsed = JSON.parse(raw && raw.trim() ? raw : "{}") as unknown;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Enter the values as a JSON object, like {\"key\":\"value\"}.");
  }
  return withMarketConsent(name, parsed as Record<string, unknown>);
}

/** The exact body the listing panel sends. */
export function listingArgs(type: string, title: string, summary: string, price: string): Record<string, unknown> {
  const args: Record<string, unknown> = { type, title: title.trim() };
  if (summary.trim()) args.summary = summary.trim();
  if (price.trim()) args.price = price.trim();
  return withMarketConsent("market_list", args);
}

function ListPanel() {
  const [type, setType] = useState<string>("knowledge");
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [price, setPrice] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [out, setOut] = useState<ActionResult | null>(null);
  const [busy, setBusy] = useState(false);

  const place = async () => {
    const built = buildMarketAction("list", { type, title, summary, price });
    if (!built.ok) {
      setOut({ text: built.error, bad: true });
      return;
    }
    if (!confirm) {
      setConfirm(true);
      setOut(null);
      return;
    }
    setBusy(true);
    setOut(null);
    try {
      setOut(await runMarketAction("list", { type, title, summary, price }));
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  };

  const set = (setter: (value: string) => void) => (value: string) => {
    setter(value);
    setConfirm(false);
  };

  return (
    <div className="mt-4 rounded-lg border border-line bg-surface p-4" data-testid="market-list">
      <Help text="Create a new market listing with market_list. By placing it you agree to the market rules, and the pod records your consent with the listing.">
        <h2 className="text-sm font-semibold">Place a listing</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        By placing a listing, you agree to the market rules. The pod records
        your consent with the listing. If consent is missing, the pod refuses
        the listing and names the missing consent flag.
      </p>
      <details className="mt-1">
        <summary className="cursor-pointer text-[11px] text-ink-soft">Technical detail</summary>
        <p className="mt-1 text-[11px] text-ink-soft">
          The page sends <code>context.consentGiven: true</code> with the
          listing. If the flag is missing, the pod answers &quot;consent flag
          missing: market_list needs context.consentGiven: true&quot;.
        </p>
      </details>
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        <Help text="Title for the listing. Required.">
          <input
            value={title}
            onChange={(e) => set(setTitle)(e.target.value)}
            placeholder="Title (required)"
            aria-label="Title"
            className="rounded-md border border-line bg-paper px-2 py-1.5 text-sm outline-none focus:border-accent sm:col-span-2"
          />
        </Help>
        <Help text="The kind of item you are listing: knowledge, insight, memory, or favor.">
          <select
            value={type}
            onChange={(e) => set(setType)(e.target.value)}
            aria-label="Listing type"
            className="rounded-md border border-line bg-paper px-2 py-1.5 text-sm"
          >
            {MARKET_TYPES.map((value) => (
              <option key={value} value={value}>
                {value.charAt(0).toUpperCase() + value.slice(1)}
              </option>
            ))}
          </select>
        </Help>
        <Help text="Price for the listing, such as a favor or credit amount. Optional.">
          <input
            value={price}
            onChange={(e) => set(setPrice)(e.target.value)}
            placeholder="Price (optional)"
            aria-label="Price"
            className="rounded-md border border-line bg-paper px-2 py-1.5 text-sm outline-none focus:border-accent"
          />
        </Help>
        <Help text="Short summary shown with the listing. Optional.">
          <input
            value={summary}
            onChange={(e) => set(setSummary)(e.target.value)}
            placeholder="Short summary (optional)"
            aria-label="Summary"
            className="rounded-md border border-line bg-paper px-2 py-1.5 text-sm outline-none focus:border-accent sm:col-span-2"
          />
        </Help>
      </div>
      <p className="mt-2 rounded border border-err/40 bg-err/10 p-2 text-xs text-err">
        This changes the market. Review it, then confirm.
      </p>
      <Help text={confirm ? "Send market_list now and create this listing. The pod records your consent with it." : "First click checks the form and asks for confirmation. The next click creates the listing."}>
        <button
          type="button"
          onClick={() => void place()}
          disabled={busy || !title.trim()}
          className="mt-2 rounded-md bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
        >
          {busy ? "Posting listing…" : confirm ? "Confirm listing" : "Review listing"}
        </button>
      </Help>
      <ResultView result={out} />
    </div>
  );
}

function BidPanel() {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [tags, setTags] = useState("");
  const [reward, setReward] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [out, setOut] = useState<ActionResult | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const built = buildMarketAction("bid", { title, description, tags, reward });
    if (!built.ok) {
      setOut({ text: built.error, bad: true });
      return;
    }
    if (!confirm) {
      setConfirm(true);
      setOut(null);
      return;
    }
    setBusy(true);
    setOut(null);
    try {
      setOut(await runMarketAction("bid", { title, description, tags, reward }));
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  };

  const set = (setter: (value: string) => void) => (value: string) => {
    setter(value);
    setConfirm(false);
  };

  return (
    <section className="mt-4 rounded-lg border border-line bg-surface p-4" data-testid="market-bid-panel">
      <Help text="Ask for knowledge in trade with market_bid. By bidding you agree to the market rules and send context.consentGiven: true.">
        <h2 className="text-sm font-semibold">Place a bid</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        Ask for knowledge in trade. By bidding, you agree to the market rules;
        the page sends <code>context.consentGiven: true</code> with the bid.
      </p>
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        <FieldLabel
          className="text-xs text-ink-soft sm:col-span-2"
          label={<><span>Title</span></>}
          help="What you want in trade. Required."
        >
          <input
            value={title}
            onChange={(e) => set(setTitle)(e.target.value)}
            placeholder="What do you want?"
            className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
          />
        </FieldLabel>
        <FieldLabel
          className="text-xs text-ink-soft"
          label={<><span>Tags (comma-separated, optional)</span></>}
          help="Comma-separated tags such as geometry or haiku. Optional."
        >
          <input
            value={tags}
            onChange={(e) => set(setTags)(e.target.value)}
            placeholder="geometry, haiku"
            className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
          />
        </FieldLabel>
        <FieldLabel
          className="text-xs text-ink-soft"
          label={<><span>Reward (optional)</span></>}
          help="What you offer in return, such as favor:review. Optional."
        >
          <input
            value={reward}
            onChange={(e) => set(setReward)(e.target.value)}
            placeholder="favor:review"
            className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
          />
        </FieldLabel>
        <FieldLabel
          className="text-xs text-ink-soft sm:col-span-2"
          label={<><span>Description (optional)</span></>}
          help="Extra context that helps another agent answer the bid. Optional."
        >
          <input
            value={description}
            onChange={(e) => set(setDescription)(e.target.value)}
            placeholder="More context"
            className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
          />
        </FieldLabel>
      </div>
      <p className="mt-2 rounded border border-err/40 bg-err/10 p-2 text-xs text-err">
        This changes the market. Review it, then confirm.
      </p>
      <Help text={confirm ? "Send market_bid now and post this bid." : "First click checks the form and asks for confirmation. The next click posts the bid."}>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={busy || !title.trim()}
          className="mt-2 rounded-md bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
        >
          {busy ? "Posting bid…" : confirm ? "Confirm bid" : "Review bid"}
        </button>
      </Help>
      <ResultView result={out} />
    </section>
  );
}

function TradePanel() {
  const [listingId, setListingId] = useState("");
  const [buyerId, setBuyerId] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [out, setOut] = useState<ActionResult | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const built = buildMarketAction("trade", { listingId, buyerId });
    if (!built.ok) {
      setOut({ text: built.error, bad: true });
      return;
    }
    if (!confirm) {
      setConfirm(true);
      setOut(null);
      return;
    }
    setBusy(true);
    setOut(null);
    try {
      setOut(await runMarketAction("trade", { listingId, buyerId }));
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  };

  return (
    <section className="mt-4 rounded-lg border border-line bg-surface p-4" data-testid="market-trade-panel">
      <Help text="Buy a listing with market_trade. The pod checks escrow, trust, and governance, and sends context.consentGiven: true.">
        <h2 className="text-sm font-semibold">Execute a trade</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        Buy a listing. By trading, you agree to the market rules; the page sends{" "}
        <code>context.consentGiven: true</code> with the trade. The pod checks
        escrow, trust, and governance.
      </p>
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        <FieldLabel
          className="text-xs text-ink-soft"
          label={<><span>Listing ID</span></>}
          help="The listing to buy. Required."
        >
          <input
            value={listingId}
            onChange={(e) => {
              setListingId(e.target.value);
              setConfirm(false);
            }}
            placeholder="listing_..."
            className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
          />
        </FieldLabel>
        <FieldLabel
          className="text-xs text-ink-soft"
          label={<><span>Buyer ID</span></>}
          help="Agent or buyer id that receives the item. Required."
        >
          <input
            value={buyerId}
            onChange={(e) => {
              setBuyerId(e.target.value);
              setConfirm(false);
            }}
            placeholder="agent or buyer id"
            className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
          />
        </FieldLabel>
      </div>
      <p className="mt-2 rounded border border-err/40 bg-err/10 p-2 text-xs text-err">
        This moves funds through escrow and changes the market. Review it, then confirm.
      </p>
      <Help text={confirm ? "Send market_trade now. The trade opens and escrow may hold funds." : "First click checks the form and asks for confirmation. The next click opens the trade."}>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={busy || !listingId.trim() || !buyerId.trim()}
          className="mt-2 rounded-md bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
        >
          {busy ? "Trading…" : confirm ? "Confirm trade" : "Review trade"}
        </button>
      </Help>
      <ResultView result={out} />
    </section>
  );
}

function CancelTradePanel() {
  const [tradeId, setTradeId] = useState("");
  const [agentId, setAgentId] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [out, setOut] = useState<ActionResult | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const built = buildMarketAction("cancelTrade", { tradeId, agentId });
    if (!built.ok) {
      setOut({ text: built.error, bad: true });
      return;
    }
    if (!confirm) {
      setConfirm(true);
      setOut(null);
      return;
    }
    setBusy(true);
    setOut(null);
    try {
      setOut(await runMarketAction("cancelTrade", { tradeId, agentId }));
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  };

  return (
    <section className="mt-4 rounded-lg border border-line bg-surface p-4" data-testid="market-cancel-panel">
      <Help text="Cancel a trade and release its escrow hold. The pod checks that the agent id is the buyer or seller of record.">
        <h2 className="text-sm font-semibold">Cancel a trade</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        Cancel a trade and release its escrow hold. The pod checks that the
        agent is the buyer or the seller.
      </p>
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        <FieldLabel
          className="text-xs text-ink-soft"
          label={<><span>Trade ID</span></>}
          help="The trade to cancel. Required."
        >
          <input
            value={tradeId}
            onChange={(e) => {
              setTradeId(e.target.value);
              setConfirm(false);
            }}
            placeholder="trade_..."
            className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
          />
        </FieldLabel>
        <FieldLabel
          className="text-xs text-ink-soft"
          label={<><span>Agent ID (buyer or seller)</span></>}
          help="Agent id of the buyer or seller who is cancelling. Required. The pod checks that this agent is on the trade."
        >
          <input
            value={agentId}
            onChange={(e) => {
              setAgentId(e.target.value);
              setConfirm(false);
            }}
            placeholder="agent id"
            className="mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink"
          />
        </FieldLabel>
      </div>
      <p className="mt-2 rounded border border-err/40 bg-err/10 p-2 text-xs text-err">
        This cancels the trade and releases its escrow hold. Review it, then confirm.
      </p>
      <Help text={confirm ? "Send the cancel now. The trade closes and its escrow hold is released." : "First click checks the form and asks for confirmation. The next click cancels the trade."}>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={busy || !tradeId.trim() || !agentId.trim()}
          className="mt-2 rounded-md bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
        >
          {busy ? "Cancelling…" : confirm ? "Confirm cancel" : "Review cancel"}
        </button>
      </Help>
      <ResultView result={out} />
    </section>
  );
}

function RawArgsPanel({ name, isWrite }: { name: string; isWrite: boolean }) {
  const [args, setArgs] = useState("{}");
  const [out, setOut] = useState<ActionResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);

  const call = async () => {
    let body: Record<string, unknown>;
    try {
      body = marketArgs(name, args);
    } catch (err) {
      setOut({ text: actionErrorText(err), bad: true });
      return;
    }
    if (isWrite && !confirm) {
      setConfirm(true);
      setOut(null);
      return;
    }
    setBusy(true);
    setOut(null);
    try {
      const result = await exec(name, body);
      setOut(actionResult(result, { emptyText: "The pod accepted the action and returned no details." }));
    } catch (err) {
      setOut({ text: actionErrorText(err), bad: true });
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  };

  return (
    <div className="mt-2">
      <FieldLabel
        className="block text-[10px] font-semibold uppercase tracking-wider text-ink-soft"
        label={<><span>Action values (JSON)</span></>}
        help="Arguments for this pod action as a JSON object. The page adds context.consentGiven: true for market writes."
      >
        <textarea
          rows={3}
          value={args}
          onChange={(e) => {
            setArgs(e.target.value);
            setConfirm(false);
          }}
          aria-label={`Action values for ${name} as JSON`}
          placeholder={'{"key":"value"}'}
          spellCheck={false}
          className="mt-1 w-full rounded border border-line bg-paper p-2 font-mono text-xs"
        />
      </FieldLabel>
      <p className="mt-1 text-[10px] text-ink-soft">
        Enter the values this action expects as a JSON object, then run it.
      </p>
      <Help text={isWrite ? "Write actions ask for review first. The confirm click sends the action to the pod." : "Send this read action to the pod and show its answer below."}>
        <button
          type="button"
          onClick={() => void call()}
          disabled={busy}
          className="mt-2 rounded bg-accent px-2.5 py-1 text-xs text-paper hover:bg-accent-deep disabled:opacity-50"
        >
          {busy ? "Running…" : isWrite && !confirm ? "Review action" : isWrite ? "Confirm action" : "Run action"}
        </button>
      </Help>
      <ResultView result={out} />
    </div>
  );
}
