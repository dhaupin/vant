import { useState } from "react";
import { exec } from "../../api";
import { useOperatorSeat } from "../../frame/conn";
import { Help } from "../../frame/Tooltip";
import { actionErrorText, actionResult, type ActionResult } from "../../lib/action-result";
import { CheckboxLabel, FieldLabel } from "../../frame/FieldLabel";

/**
 * Guided C3 search-depth controls for the Brains page.
 *
 * All eight tools are read-named; only vant_search is read-class at the guest door,
 * while the other seven are write-class and operator-only for non-operator guests:
 *   vant_search             { query, limit? }
 *   vant_search_hybrid      { query, topK? }
 *   vant_search_hyde        { query, topK? }
 *   vant_search_multiquery  { query, topK? }
 *   vant_search_semantic    { query, limit?, withProjection? }
 *   vant_embed              { text }
 *   vant_embed_similarity   { textA, textB }
 *   vant_rerank             { query, docs }
 *
 * This panel shows the pod's real typed results. The existing Search and map
 * chart stays fail-closed and only plots validated projections.
 */

export type SearchAction =
  | "search"
  | "hybrid"
  | "hyde"
  | "multiquery"
  | "semantic"
  | "embed"
  | "similarity"
  | "rerank";

export interface SearchActionFields {
  query?: string;
  limit?: string;
  topK?: string;
  withProjection?: boolean;
  text?: string;
  textA?: string;
  textB?: string;
  docs?: string;
}

export const SEARCH_ACTIONS: ReadonlyArray<{
  action: SearchAction;
  tool: string;
  label: string;
  short: string;
}> = [
  { action: "search", tool: "vant_search", label: "Search brain", short: "search" },
  { action: "hybrid", tool: "vant_search_hybrid", label: "Hybrid search", short: "hybrid" },
  { action: "hyde", tool: "vant_search_hyde", label: "HyDE search", short: "hyde" },
  { action: "multiquery", tool: "vant_search_multiquery", label: "Multi-query search", short: "multiquery" },
  { action: "semantic", tool: "vant_search_semantic", label: "Semantic search", short: "semantic" },
  { action: "embed", tool: "vant_embed", label: "Embed text", short: "embed" },
  { action: "similarity", tool: "vant_embed_similarity", label: "Compare text similarity", short: "similarity" },
  { action: "rerank", tool: "vant_rerank", label: "Rerank documents", short: "rerank" },
];

const EMPTY_TEXT: Record<SearchAction, string> = {
  search: "The pod returned no search results.",
  hybrid: "The pod returned no hybrid search results.",
  hyde: "The pod returned no HyDE search results.",
  multiquery: "The pod returned no multi-query results.",
  semantic: "The pod returned no semantic search results.",
  embed: "The pod returned no embedding.",
  similarity: "The pod returned no similarity score.",
  rerank: "The pod returned no reranked documents.",
};

const BUTTON_TEXT: Record<SearchAction, string> = {
  search: "Run search",
  hybrid: "Run hybrid search",
  hyde: "Run HyDE search",
  multiquery: "Run multi-query search",
  semantic: "Run semantic search",
  embed: "Embed text",
  similarity: "Compare similarity",
  rerank: "Rerank documents",
};

export type SearchActionBuild =
  | { ok: true; action: SearchAction; tool: string; args: Record<string, unknown> }
  | { ok: false; error: string };

function clean(value?: string): string {
  return (value ?? "").trim();
}

function positiveIntField(
  raw: string | undefined,
  label: string,
): { ok: true; value?: number } | { ok: false; error: string } {
  const value = clean(raw);
  if (!value) return { ok: true };
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) {
    return { ok: false, error: `${label} must be a positive whole number.` };
  }
  return { ok: true, value: number };
}

function requiredText(raw: string | undefined, error: string): { ok: true; value: string } | { ok: false; error: string } {
  const value = clean(raw);
  if (!value) return { ok: false, error };
  return { ok: true, value };
}

/** Build exact arguments for one of the eight search-depth tools. */
export function buildSearchAction(action: SearchAction, fields: SearchActionFields): SearchActionBuild {
  const tool = SEARCH_ACTIONS.find((item) => item.action === action)?.tool;
  if (!tool) return { ok: false, error: "Choose a search action." };

  if (action === "search") {
    const query = requiredText(fields.query, "Enter a search query.");
    if (!query.ok) return query;
    const limit = positiveIntField(fields.limit, "Limit");
    if (!limit.ok) return limit;
    return {
      ok: true,
      action,
      tool,
      args: { query: query.value, ...(limit.value !== undefined ? { limit: limit.value } : {}) },
    };
  }

  if (action === "hybrid" || action === "hyde" || action === "multiquery") {
    const query = requiredText(fields.query, "Enter a search query.");
    if (!query.ok) return query;
    const topK = positiveIntField(fields.topK, "Top K");
    if (!topK.ok) return topK;
    return {
      ok: true,
      action,
      tool,
      args: { query: query.value, ...(topK.value !== undefined ? { topK: topK.value } : {}) },
    };
  }

  if (action === "semantic") {
    const query = requiredText(fields.query, "Enter a search query.");
    if (!query.ok) return query;
    const limit = positiveIntField(fields.limit, "Limit");
    if (!limit.ok) return limit;
    return {
      ok: true,
      action,
      tool,
      args: {
        query: query.value,
        ...(limit.value !== undefined ? { limit: limit.value } : {}),
        ...(fields.withProjection === true ? { withProjection: true } : {}),
      },
    };
  }

  if (action === "embed") {
    const text = requiredText(fields.text, "Enter text to embed.");
    if (!text.ok) return text;
    return { ok: true, action, tool, args: { text: text.value } };
  }

  if (action === "similarity") {
    const textA = requiredText(fields.textA, "Enter the first text.");
    if (!textA.ok) return textA;
    const textB = requiredText(fields.textB, "Enter the second text.");
    if (!textB.ok) return textB;
    return { ok: true, action, tool, args: { textA: textA.value, textB: textB.value } };
  }

  const query = requiredText(fields.query, "Enter a search query.");
  if (!query.ok) return query;
  const docs = (fields.docs ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (docs.length === 0) return { ok: false, error: "Enter at least one document (one per line)." };
  return { ok: true, action, tool, args: { query: query.value, docs } };
}

/** Call one search-depth tool through the shared action-result rule. */
export async function runSearchAction(
  action: SearchAction,
  fields: SearchActionFields,
): Promise<ActionResult> {
  const built = buildSearchAction(action, fields);
  if (!built.ok) return { text: built.error, bad: true };
  try {
    const raw = await exec(built.tool, built.args);
    return actionResult(raw, { emptyText: EMPTY_TEXT[action] });
  } catch (err) {
    return { text: actionErrorText(err), bad: true };
  }
}

const FIELD_LABEL = "mt-3 block text-xs font-medium text-ink-soft";
const FIELD_INPUT =
  "mt-1 w-full rounded border border-line bg-paper px-2 py-1.5 text-sm text-ink outline-none focus:border-accent";

function queryPlaceholder(action: SearchAction): string {
  if (action === "hybrid") return "Hybrid search terms";
  if (action === "hyde") return "HyDE search terms";
  if (action === "multiquery") return "Expanded multi-query terms";
  if (action === "semantic") return "Semantic search terms";
  if (action === "rerank") return "Query to rank the documents against";
  return "Search terms";
}

export function SearchDepthPanel({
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
  const hasLockedDepth = !operatorSeat && SEARCH_ACTIONS.some(
    (item) => allowed.has(item.tool) && !guestReads.has(item.tool),
  );
  const available = SEARCH_ACTIONS.filter((item) => {
    if (!allowed.has(item.tool)) return false;
    return operatorSeat || guestReads.has(item.tool);
  });
  const initial = available.find((item) => item.action === "search")?.action ?? available[0]?.action ?? "search";
  const [action, setAction] = useState<SearchAction>(initial);
  const [fields, setFields] = useState<SearchActionFields>({});
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<ActionResult | null>(null);

  if (available.length === 0 && !hasLockedDepth) return null;
  const active = available.find((item) => item.action === action) ?? (available[0] ?? null);

  const setField = (key: keyof SearchActionFields, value: string | boolean) => {
    setFields((previous) => ({ ...previous, [key]: value }));
    setOut(null);
  };

  const run = async () => {
    if (!active) return;
    const built = buildSearchAction(active.action, fields);
    if (!built.ok) {
      setOut({ text: built.error, bad: true });
      return;
    }
    setBusy(true);
    setOut(null);
    try {
      setOut(await runSearchAction(active.action, fields));
    } finally {
      setBusy(false);
    }
  };

  const usesQuery = active
    ? active.action === "search" ||
      active.action === "hybrid" ||
      active.action === "hyde" ||
      active.action === "multiquery" ||
      active.action === "semantic" ||
      active.action === "rerank"
    : false;
  const usesLimit = active
    ? active.action === "search" || active.action === "semantic"
    : false;
  const usesTopK = active
    ? active.action === "hybrid" || active.action === "hyde" || active.action === "multiquery"
    : false;

  return (
    <section
      className="mt-2 rounded-lg border border-line bg-surface p-4"
      data-testid="search-depth-panel"
    >
      <Help text="Run the pod's real search tools and see typed results. Semantic search can request the real embedding projection; refusals stay visible.">
        <h2 className="text-sm font-semibold">Search depth</h2>
      </Help>
      <p className="mt-1 text-xs text-ink-soft">
        Run the pod&apos;s real search tools and see typed results. Semantic search can
        request the real embedding projection; the existing Search and map chart stays
        fail-closed and only plots validated projections. Refusals stay visible.
      </p>

      {hasLockedDepth ? (
        <div
          className="mt-3 rounded border border-line bg-paper p-3 text-xs text-ink-soft"
          data-testid="search-depth-operator-gate"
        >
          <p className="font-medium text-ink">Search depth tools need an operator seat</p>
          <p className="mt-1">
            Basic brain search stays available when the door marks it read-safe. Hybrid,
            HyDE, multi-query, semantic, embed, similarity, and rerank tools are
            write-class at the guest door. Sign in with an admin account and bind an
            operator seat in Settings to use them.
          </p>
        </div>
      ) : null}

      {active ? (
        <>
      <FieldLabel
        className={FIELD_LABEL}
        label={<><span>Action</span></>}
        help="Choose the search or ranking tool to run. The fields below change to match it."
      >
        <select
          value={active.action}
          onChange={(event) => {
            setAction(event.target.value as SearchAction);
            setFields({});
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

      {usesQuery ? (
        <FieldLabel
          className={FIELD_LABEL}
          label={<><span>Query</span></>}
          help={queryPlaceholder(active.action) + ". Required."}
        >
          <input
            value={fields.query ?? ""}
            onChange={(event) => setField("query", event.target.value)}
            placeholder={queryPlaceholder(active.action)}
            className={FIELD_INPUT}
          />
        </FieldLabel>
      ) : null}

      {usesLimit ? (
        <FieldLabel
          className={FIELD_LABEL}
          label={<><span>Limit (optional; pod default when blank)</span></>}
          help="Maximum number of results to return. Optional; leave blank to use the pod default."
        >
          <input
            value={fields.limit ?? ""}
            onChange={(event) => setField("limit", event.target.value)}
            inputMode="numeric"
            placeholder="10"
            className={FIELD_INPUT}
          />
        </FieldLabel>
      ) : null}

      {usesTopK ? (
        <FieldLabel
          className={FIELD_LABEL}
          label={<><span>Top K (optional; pod default when blank)</span></>}
          help="Number of top results to return or combine. Optional; leave blank to use the pod default."
        >
          <input
            value={fields.topK ?? ""}
            onChange={(event) => setField("topK", event.target.value)}
            inputMode="numeric"
            placeholder={active.action === "multiquery" ? "5" : "10"}
            className={FIELD_INPUT}
          />
        </FieldLabel>
      ) : null}

      {active.action === "semantic" ? (
        <CheckboxLabel
          className="mt-3 flex items-center gap-2 text-xs text-ink-soft"
          label={<><span>Return the real 2D embedding projection (withProjection)</span></>}
          help="When checked, ask the pod for its real 2D embedding projection with the search. The map stays fail-closed if the projection is not valid."
        >
          <input
            type="checkbox"
            checked={fields.withProjection === true}
            onChange={(event) => setField("withProjection", event.target.checked)}
          />
        </CheckboxLabel>
      ) : null}

      {active.action === "embed" ? (
        <FieldLabel
          className={FIELD_LABEL}
          label={<><span>Text</span></>}
          help="Text to turn into an embedding vector. Required."
        >
          <textarea
            rows={4}
            value={fields.text ?? ""}
            onChange={(event) => setField("text", event.target.value)}
            placeholder="Text to embed as a vector"
            spellCheck={false}
            className={`${FIELD_INPUT} font-mono text-xs`}
          />
        </FieldLabel>
      ) : null}

      {active.action === "similarity" ? (
        <>
          <FieldLabel
            className={FIELD_LABEL}
            label={<><span>Text A</span></>}
            help="First text to compare. Required."
          >
            <textarea
              rows={3}
              value={fields.textA ?? ""}
              onChange={(event) => setField("textA", event.target.value)}
              placeholder="First text"
              spellCheck={false}
              className={`${FIELD_INPUT} font-mono text-xs`}
            />
          </FieldLabel>
          <FieldLabel
            className={FIELD_LABEL}
            label={<><span>Text B</span></>}
            help="Second text to compare with the first. Required."
          >
            <textarea
              rows={3}
              value={fields.textB ?? ""}
              onChange={(event) => setField("textB", event.target.value)}
              placeholder="Second text"
              spellCheck={false}
              className={`${FIELD_INPUT} font-mono text-xs`}
            />
          </FieldLabel>
        </>
      ) : null}

      {active.action === "rerank" ? (
        <FieldLabel
          className={FIELD_LABEL}
          label={<><span>Documents (one per line)</span></>}
          help="One document per line to rank against the query. Required."
        >
          <textarea
            rows={5}
            value={fields.docs ?? ""}
            onChange={(event) => setField("docs", event.target.value)}
            placeholder={"First document&#10;Second document"}
            spellCheck={false}
            className={`${FIELD_INPUT} font-mono text-xs`}
          />
        </FieldLabel>
      ) : null}

      <Help text="Send this search action to the pod. The answer below shows the result or the pod's refusal.">
        <button
          type="button"
          onClick={() => void run()}
          disabled={busy}
          className="mt-3 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-paper hover:bg-accent-deep disabled:opacity-50"
        >
          {busy ? "Running…" : BUTTON_TEXT[active.action]}
        </button>
      </Help>
      {out ? (
        <pre
          role={out.bad ? "alert" : "status"}
          aria-live="polite"
          data-testid="search-depth-result"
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
