import { useState } from "react";
import { exec, ApiError } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useToolsQuery, toolsByPrefix } from "../../frame/conn";
import { useEvents } from "../../frame/events";
import { toolLabel } from "../../frame/ToolCall";

/**
 * Module: market (catalog #10, P2 depth). Wired to the door's REAL set
 * (schemas probed live 2026-10-15): market_search { query?, type?, tags? }
 * is the BROWSE (market_list is the write/listing tool — it demands
 * type+title+price and answers MCP_INPUT_INVALID without them);
 * market_get { listingId } opens one listing. Results render verbatim
 * below the search form; typed refusals surface as-is.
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

export default function Market() {
  const fan = useEvents();
  const open = useDoorOpen();
  const toolsQ = useToolsQuery();
  if (!open) {
    return (
      <NotConnected why="You are not connected yet. Sign in or add a guest token in Settings to use the market." />
    );
  }
  const caps = toolsQ.isSuccess ? toolsByPrefix(toolsQ.data, "market_") : [];
  const hasBrowse = caps.some((c) => c.name === "market_search");
  const moreCaps = caps.filter((c) => !["market_search", "market_get", "market_list"].includes(c.name));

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
      <h1 className="text-lg font-semibold">Market</h1>
      <p className="mt-1 text-sm text-ink-soft">
        Browse listings and offer your own. The pod checks each trade and shows
        the result here.
      </p>
      {toolsQ.isPending ? <p className="mt-4 text-sm text-ink-soft">Opening the market…</p> : null}
      {body}
      {toolsQ.isSuccess && caps.length === 0 ? (
        <NotConnected why="This account cannot use market actions on this pod." />
      ) : null}
      {hasBrowse ? <BrowsePanel canGet={caps.some((c) => c.name === "market_get")} /> : null}
      {caps.some((c) => c.name === "market_list") ? <ListPanel /> : null}
      {moreCaps.length > 0 ? (
        <section className="mt-6" data-testid="market-more-actions">
          <h2 className="text-sm font-semibold">More market actions</h2>
          <p className="mt-1 text-xs text-ink-soft">
            These actions are for advanced use. Open one to see what it needs,
            enter the values, and choose Run action. The pod returns the result
            or a refusal.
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
                <RawArgsPanel name={cap.name} />
              </details>
            );
          })}
        </section>
      ) : null}
      <section className="mt-6" data-testid="market-activity">
        <h2 className="text-sm font-semibold">Recent market activity</h2>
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
  if (typeof value === "object") return JSON.stringify(value);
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
      const r = (await exec("market_search", args)) as { results?: unknown };
      const arr = Array.isArray(r?.results) ? r.results as Listing[] : [];
      setRows(arr);
      setState("done");
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "The search did not reach the pod.");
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
      setDetail({ id, raw: r, text: JSON.stringify(r, null, 2), bad: false });
    } catch (e) {
      setDetail({
        id,
        raw: null,
        text: e instanceof ApiError ? e.message : "Could not load this listing.",
        bad: true,
      });
    }
  };

  return (
    <div className="mt-4 rounded-lg border border-line bg-surface p-4">
      <h2 className="text-sm font-semibold">Browse listings</h2>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") void search(); }}
          placeholder="Search by word or topic (optional)"
          aria-label="Search listings"
          className="w-full rounded-md border border-line bg-paper px-2 py-1.5 text-sm outline-none focus:border-accent"
        />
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
        <button
          type="button"
          onClick={search}
          disabled={state === "loading"}
          className="shrink-0 rounded-md bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
        >
          {state === "loading" ? "Searching…" : "Find listings"}
        </button>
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
                    <button type="button" onClick={() => void open(String(id))} className="mt-1 text-xs text-accent underline">
                      {detail && detail.id === String(id) && !detail.bad ? "Hide details" : "View details"}
                    </button>
                  ) : null}
                  {detail && detail.id === String(id) ? (
                    <div className="mt-2">
                      <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
                        Listing details
                      </p>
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
                            <summary className="cursor-pointer">Show raw listing data</summary>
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
  const [type, setType] = useState("knowledge");
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [price, setPrice] = useState("");
  const [out, setOut] = useState<string | null>(null);
  const [bad, setBad] = useState(false);
  const [busy, setBusy] = useState(false);

  const place = async () => {
    setBusy(true);
    setOut(null);
    const args = listingArgs(type, title, summary, price);
    try {
      const r = (await exec("market_list", args)) as { id?: string; error?: string };
      if (r && typeof r.error === "string" && r.error) {
        setOut("The pod did not allow this listing: " + r.error);
        setBad(true);
      } else {
        setOut("Listing posted. ID: " + String(r?.id ?? "not reported"));
        setBad(false);
      }
    } catch (e) {
      setOut(e instanceof ApiError ? e.message : "The listing did not reach the pod.");
      setBad(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-4 rounded-lg border border-line bg-surface p-4">
      <h2 className="text-sm font-semibold">Place a listing</h2>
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
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Title (required)"
          aria-label="Title"
          className="rounded-md border border-line bg-paper px-2 py-1.5 text-sm outline-none focus:border-accent sm:col-span-2"
        />
        <select
          value={type}
          onChange={(e) => setType(e.target.value)}
          aria-label="Listing type"
          className="rounded-md border border-line bg-paper px-2 py-1.5 text-sm"
        >
          <option value="knowledge">Knowledge</option>
          <option value="insight">Insight</option>
          <option value="memory">Memory</option>
          <option value="favor">Favor</option>
        </select>
        <input
          value={price}
          onChange={(e) => setPrice(e.target.value)}
          placeholder="Price (optional)"
          aria-label="Price"
          className="rounded-md border border-line bg-paper px-2 py-1.5 text-sm outline-none focus:border-accent"
        />
        <input
          value={summary}
          onChange={(e) => setSummary(e.target.value)}
          placeholder="Short summary (optional)"
          aria-label="Summary"
          className="rounded-md border border-line bg-paper px-2 py-1.5 text-sm outline-none focus:border-accent sm:col-span-2"
        />
      </div>
      <button
        type="button"
        onClick={() => void place()}
        disabled={busy || !title.trim()}
        className="mt-2 rounded-md bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50"
      >
        {busy ? "Posting listing…" : "Place listing"}
      </button>
      {out ? (
        <p
          role={bad ? "alert" : "status"}
          aria-live="polite"
          className={`mt-3 break-words rounded-md border px-3 py-2 text-xs ${bad ? "border-err/40 bg-err/5 text-err" : "border-line bg-paper text-ink-soft"}`}
        >
          {out}
        </p>
      ) : null}
    </div>
  );
}

function RawArgsPanel({ name }: { name: string }) {
  const [args, setArgs] = useState("{}");
  const [out, setOut] = useState<string | null>(null);
  const [bad, setBad] = useState(false);
  const [busy, setBusy] = useState(false);
  const call = async () => {
    setBusy(true);
    try {
      const result = await exec(name, marketArgs(name, args));
      setOut(JSON.stringify(result, null, 2));
      setBad(false);
    } catch (err) {
      setOut(err instanceof ApiError ? err.message : String(err));
      setBad(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-2">
      <label className="block text-[10px] font-semibold uppercase tracking-wider text-ink-soft">
        Action values (JSON)
        <textarea
          rows={3}
          value={args}
          onChange={(e) => setArgs(e.target.value)}
          aria-label={`Action values for ${name} as JSON`}
          placeholder={'{"key":"value"}'}
          spellCheck={false}
          className="mt-1 w-full rounded border border-line bg-paper p-2 font-mono text-xs"
        />
      </label>
      <p className="mt-1 text-[10px] text-ink-soft">
        Enter the values this action expects as a JSON object, then run it.
      </p>
      <button
        type="button"
        onClick={call}
        disabled={busy}
        className="mt-2 rounded bg-accent px-2.5 py-1 text-xs text-paper hover:bg-accent-deep disabled:opacity-50"
      >
        {busy ? "Running…" : "Run action"}
      </button>
      {out ? (
        <pre
          role={bad ? "alert" : "status"}
          aria-live="polite"
          className={`mt-2 overflow-auto rounded border p-3 font-mono text-xs ${bad ? "border-err/40" : "border-line"}`}
        >
          {out}
        </pre>
      ) : null}
    </div>
  );
}
