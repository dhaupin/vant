import { useEffect, useRef, useState } from "react";
import { exec, ApiError } from "../../api";
import { Refusal } from "../../frame/Refusal";
import { NotConnected, useDoorOpen, useOperatorSeat, useToolsQuery, toolsByPrefix, ToolCap } from "../../frame/conn";
import { ToolCall } from "../../frame/ToolCall";
import { Help } from "../../frame/Tooltip";
import { mapProjection } from "./projection";
import { NOTE_ACTIONS, NoteFilesPanel } from "./note-actions";
import { BRAIN_ADMIN_ACTIONS, BrainAdminPanel } from "./brain-admin-actions";
import { BRAIN_STACK_ACTIONS, BrainStackPanel } from "./brain-stack-actions";
import { MEMORY_ACTIONS, MemoryPanel } from "./memory-actions";
import { SEARCH_ACTIONS, SearchDepthPanel } from "./search-actions";

/**
 * Module: brains (catalog #18 at /brain). Seven views:
 *   notes/   the notes list the pod returns
 *   search/  real search calls plus guided search-depth tools; the map stays fail-closed
 *   ids/     NSC9 address keys and the address actions the pod offers
 *   files/   guided note tools with operator-only save and stack removal
 *   admin/   guided brain backup, dropbox, stash, and handler tools
 *   stack/   guided brain stack, geometry, and evolution tools
 *   memory/  guided memory read, learn, state, address, and clear tools
 * Nothing is invented while disconnected.
 */

export type Tab = "corpus" | "search" | "ids" | "files" | "admin" | "stack" | "memory";

interface Row {
  key: string;
  text: string;
  score?: number;
  sub?: string;
  format?: string;
  /** Full note text when the pod sends it separately from the title. */
  content?: string;
}

/** Notes are markdown/text brain files; JSON state files and stream notes stay out. */
export function isNoteRow(row: Row): boolean {
  if (row.format === "json") return false;
  if (row.key.startsWith("stream/") || row.text.startsWith("stream/")) return false;
  return true;
}

/** Keep search hits and map points aligned after the note filter removes state rows. */
export function filterNoteResults(
  rows: Row[],
  projection: unknown,
): { rows: Row[]; projection: unknown } {
  const keep = rows.map(isNoteRow);
  const visible = rows.filter((_, i) => keep[i]);
  if (visible.length === rows.length) return { rows: visible, projection };
  if (!projection || typeof projection !== "object") return { rows: visible, projection };
  const p = projection as Record<string, unknown>;
  const sourcePoints = Array.isArray(p.points) ? p.points : null;
  if (!sourcePoints || sourcePoints.length !== rows.length + 1) {
    return { rows: visible, projection };
  }
  const points = [sourcePoints[0], ...sourcePoints.slice(1).filter((_, i) => keep[i])];
  return { rows: visible, projection: { ...p, points } };
}

/** Some door search tools return { error } inside a 200; the page shows it as a refusal. */
export function searchError(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const error = (result as Record<string, unknown>).error;
  return typeof error === "string" ? error.trim() : "";
}

/** One gate for the search panel's async answers. `begin(query)` refuses a
 *  repeat of the SAME query while one is in flight, and hands a changed
 *  query a fresh ticket that supersedes the older answer. Only the newest
 *  ticket may paint, so a slow answer for alpha never overwrites the rows
 *  under the box's beta. `cancel()` (unmount) makes pending answers stale. */
export function searchGate() {
  let latest = 0;
  let inFlight = "";
  return {
    begin(query: string): number | null {
      const clean = query.trim();
      if (!clean || inFlight === clean) return null;
      inFlight = clean;
      latest += 1;
      return latest;
    },
    settle(ticket: number): void {
      if (ticket === latest) inFlight = "";
    },
    current(ticket: number): boolean {
      return ticket === latest;
    },
    busy(query: string): boolean {
      return inFlight === query.trim();
    },
    cancel(): void {
      latest += 1;
      inFlight = "";
    },
  };
}

/** The notes list tool: corpus returns real note rows; brain_list names brains. */
export function pickCorpusTool(caps: ToolCap[]): ToolCap | undefined {
  return (
    caps.find((c) => c.name === "brain_corpus") ??
    caps.find((c) => c.name === "brain_list") ??
    caps.find((c) => c.name.toLowerCase().includes("list") && c.name !== "brain_list") ??
    caps.find((c) => c.name.toLowerCase().includes("list"))
  );
}

/** True when the only usable notes tool is brain_list, which names brains, not notes. */
export function corpusNamesOnly(caps: ToolCap[]): boolean {
  return pickCorpusTool(caps)?.name === "brain_list";
}

/** Note search tools only: market_search is not a notes search. */
export function isNoteSearchTool(name: string): boolean {
  return /search/i.test(name) && !/^market_|^compute_|^carrier_/.test(name);
}

/** Read-only address tools shown on the Addresses tab. */
const ADDRESS_READ_TOOLS = new Set([
  "vant_geometry_recall",
  "vant_geometry_knows",
  "vant_memory_locate",
]);
export function isAddressReadTool(name: string): boolean {
  if (ADDRESS_READ_TOOLS.has(name)) return true;
  if (!/geometr|address|nsc9|store_key|memory_store/i.test(name)) return false;
  return !/init|remember|store|write|create|set|delete|clear|memory_address/i.test(name);
}

export default function Brains({ initialTab = "corpus" }: { initialTab?: Tab } = {}) {
  const open = useDoorOpen();
  const operatorSeat = useOperatorSeat();
  const toolsQ = useToolsQuery();
  const [tab, setTab] = useState<Tab>(initialTab);

  if (!open) {
    return <NotConnected why="You are not connected yet. Sign in or connect a seat to read the notes." />;
  }
  if (toolsQ.isError) {
    const e = toolsQ.error as ApiError;
    if (e.kind === "network") return <NotConnected why="The pod cannot be reached right now, so notes cannot load." />;
    return <Refusal error={e} onRetry={() => toolsQ.refetch()} />;
  }
  if (toolsQ.isPending) {
    return <p className="text-sm text-ink-soft">Checking what this pod offers for notes…</p>;
  }

  const usable = (cap: ToolCap): boolean =>
    cap.allowed !== false && (operatorSeat || cap.guestClass === "read");
  const corpusCaps = [...toolsByPrefix(toolsQ.data, "brain_"), ...toolsByPrefix(toolsQ.data, "corpus_")].filter(usable);
  const corpusNames = corpusNamesOnly(corpusCaps);
  // (P4) The search tab detects REAL search tools by name - the door's
  // semantic searcher is `vant_search_semantic`, and a `brain_search`
  // prefix alone would have missed it. A semantic-named tool is preferred
  // because it can answer the REAL embedding projection (withProjection).
  const searchCaps = (toolsQ.data?.tools ?? []).filter(
    (t) => typeof t.name === "string" && isNoteSearchTool(t.name) && usable(t),
  );
  // Addressing side: read-only geometry/memory-store/addressing metadata
  // tools the door registers (nsc9-spec, docs/advanced/nsc9-spec.md).
  const idCaps: ToolCap[] = (toolsQ.data?.tools ?? []).filter(
    (t) => typeof t.name === "string" && isAddressReadTool(t.name) && usable(t),
  );
  const allTools: ToolCap[] = toolsQ.data?.tools ?? [];
  const fileCaps = toolsByPrefix(toolsQ.data, "brain_");
  const pickCaps = (rows: ReadonlyArray<{ tool: string }>): ToolCap[] =>
    allTools.filter((tool) => rows.some((row) => row.tool === tool.name));
  const hasAllowed = (rows: ReadonlyArray<{ tool: string }>): boolean =>
    rows.some((row) => allTools.some((tool) => tool.name === row.tool && tool.allowed !== false));
  const adminCaps = pickCaps(BRAIN_ADMIN_ACTIONS);
  const stackCaps = pickCaps(BRAIN_STACK_ACTIONS);
  const memoryCaps = pickCaps(MEMORY_ACTIONS);
  const searchDepthCaps = pickCaps(SEARCH_ACTIONS);

  const tabs: Array<{ id: Tab; label: string; ok: boolean }> = [
    { id: "corpus", label: "Notes", ok: corpusCaps.length > 0 },
    { id: "search", label: "Search and map", ok: searchCaps.length > 0 || hasAllowed(SEARCH_ACTIONS) },
    { id: "ids", label: "Addresses", ok: idCaps.length > 0 },
    { id: "files", label: "Note files", ok: hasAllowed(NOTE_ACTIONS) },
    { id: "admin", label: "Brain admin", ok: hasAllowed(BRAIN_ADMIN_ACTIONS) },
    { id: "stack", label: "Stack and evolution", ok: hasAllowed(BRAIN_STACK_ACTIONS) },
    { id: "memory", label: "Memory", ok: hasAllowed(MEMORY_ACTIONS) },
  ];
  const tabHelp: Record<Tab, string> = {
    corpus: "List the notes as this pod last read them. Open a note row to read the pod's copy. JSON state files are left out.",
    search: "Search notes and see results on a map. The Search depth panel below runs the pod's other search tools.",
    ids: "Address actions and NSC9 keys. An NSC9 key is a pointer for data stored through vant_memory_address; the address comes from the storage key, not the content.",
    files: "Read, list, and load notes as this pod last read them, and save or remove them with an operator seat. A note written by another process does not appear until the pod restarts or writes that note itself.",
    admin: "Backup, restore, and handler actions for brain files. Most need an operator seat.",
    stack: "Read the brain stack and run stack, geometry, link, share, and evolution actions.",
    memory: "Recall and store memory, locate geometric addresses, and clear the memory store. Most need an operator seat.",
  };

  return (
    <div>
      <Help text="Read and search the notes as this pod last read them. Every result comes from the pod's own copy; a change written by another process does not appear until the pod restarts or writes that note itself. Saving notes, reading the full corpus, or changing the brain stack needs an operator seat.">
        <h1 className="text-lg font-semibold">Brains</h1>
      </Help>
      <p className="mt-1 text-sm text-ink-soft">
        Read and search the notes as this pod last read them. Every result comes
        from the pod&apos;s own copy; a change written by another process does not
        appear until the pod restarts or writes that note itself. Saving notes,
        reading the full corpus, or changing the brain stack needs an operator seat.
      </p>
      <div className="mt-4 flex flex-wrap gap-2">
        {tabs.map((t) => (
          <Help key={t.id} text={tabHelp[t.id]}>
            <button
              type="button"
              onClick={() => setTab(t.id)}
              aria-pressed={tab === t.id}
              className={`rounded-md border px-3 py-1 text-xs ${
                tab === t.id ? "border-accent bg-accent/10 font-medium" : "border-line hover:bg-ink/5"
              }`}
            >
              {t.label}
              {!t.ok ? <span className="text-ink-soft">{" "}(not available)</span> : null}
            </button>
          </Help>
        ))}
      </div>
      <div className="mt-6">
        {tab === "corpus" ? (
          <>
            {corpusNames ? (
              <p className="mb-3 text-xs text-ink-soft">
                This seat can see the names of brains on this pod, but not the
                note files. Open Note files to read a note by name, or bind an
                operator seat to list every note.
              </p>
            ) : (
              <p className="mb-3 text-xs text-ink-soft">
                Notes are markdown or text files in this pod&apos;s brain. Open
                one to read the pod&apos;s copy. A change written by another
                process appears after the pod restarts or writes the note
                itself. JSON state files are left out.
              </p>
            )}
            <Corpus caps={corpusCaps} />
          </>
        ) : null}
        {tab === "search" ? (
          <>
            <Search caps={searchCaps} />
            <div className="mt-6 border-t border-line pt-5">
              <SearchDepthPanel caps={searchDepthCaps} />
            </div>
          </>
        ) : null}
        {tab === "ids" ? <Ids caps={idCaps} /> : null}
        {tab === "files" ? <NoteFilesPanel caps={fileCaps} /> : null}
        {tab === "admin" ? <BrainAdminPanel caps={adminCaps} /> : null}
        {tab === "stack" ? <BrainStackPanel caps={stackCaps} /> : null}
        {tab === "memory" ? <MemoryPanel caps={memoryCaps} /> : null}
      </div>
    </div>
  );
}

interface Parsed {
  rows: Row[];
  /** true when the result was structured but none of it parsed */
  opaque: boolean;
}

/** Parse the door's REAL result shape variants; unknown shapes stay opaque. */
export function parseResults(result: unknown): Parsed {
  if (!result || typeof result !== "object") {
    return Array.isArray(result) ? parseArray(result as unknown[]) : { rows: [], opaque: true };
  }
  const r = result as Record<string, unknown>;
  if (Array.isArray(r)) return parseArray(r as unknown[]);
  for (const field of ["results", "hits", "corpus", "brains", "files", "entries", "items"]) {
    if (Array.isArray(r[field])) return parseArray(r[field] as unknown[]);
  }
  return { rows: [], opaque: true };
}

function parseArray(arr: unknown[]): Parsed {
  const rows: Row[] = [];
  for (const item of arr) {
    // Some door lists are plain name arrays (e.g. { brains: ["devstage"] }):
    // render them as rows instead of falling back to raw JSON.
    if (typeof item === "string") {
      const text = item.trim();
      if (!text) continue;
      rows.push({ key: "", text: text.slice(0, 160) });
      if (rows.length >= 200) break;
      continue;
    }
    if (typeof item === "number" && Number.isFinite(item)) {
      rows.push({ key: "", text: String(item) });
      if (rows.length >= 200) break;
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const it = item as Record<string, unknown>;
    const key = it.id ?? it.path ?? it.key ?? it.source ?? it.barcode ?? "";
    const text = it.name ?? it.title ?? it.path ?? it.content ?? it.text ?? it.id ?? "";
    if (!key && !text) continue;
    const raw = it.score ?? it.similarity ?? it.rank;
    const score =
      typeof raw === "number" ? raw : typeof raw === "string" && raw !== "" && !isNaN(Number(raw)) ? Number(raw) : undefined;
    const sub = typeof it.source === "string" && it.source ? it.source : undefined;
    const format = typeof it.format === "string" ? it.format : undefined;
    const rawContent = it.content ?? it.text;
    const content =
      typeof rawContent === "string" && rawContent.trim() && rawContent !== String(text)
        ? rawContent.slice(0, 20000)
        : undefined;
    rows.push({
      key: String(key),
      text: String(text).slice(0, 160),
      score,
      ...(sub ? { sub } : {}),
      ...(format ? { format } : {}),
      ...(content ? { content } : {}),
    });
    if (rows.length >= 200) break;
  }
  return { rows, opaque: arr.length > 0 && rows.length === 0 };
}

export function nscLike(key: string): boolean {
  return /^9-\d{5}-\d{5}-\d$/.test(key.trim());
}

function Corpus({ caps }: { caps: ToolCap[] }) {
  const listTool = pickCorpusTool(caps);
  const namesOnly = listTool?.name === "brain_list";
  const [type, setType] =
    useState<"idle" | "loading" | "ok" | "refused">("idle");
  const [rows, setRows] = useState<Row[]>([]);
  const [opaque, setOpaque] = useState<string>("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!listTool || !listTool.name) return;
    let alive = true;
    setType("loading");
    exec(listTool.name, {})
      .then((result) => {
        if (!alive) return;
        const parsed = parseResults(result);
        const notes = parsed.rows.filter(isNoteRow);
        setRows(notes);
        setOpaque(notes.length === 0 && parsed.opaque ? JSON.stringify(result, null, 2).slice(0, 4000) : "");
        setType("ok");
      })
      .catch((err: ApiError) => {
        if (!alive) return;
        // the typed refusal IS the view for this identity
        setOpaque(err.message);
        setType("refused");
      });
    return () => {
      alive = false;
    };
  }, [listTool?.name, attempt]);

  if (!listTool || !listTool.name) {
    return (
      <NotConnected why="This account cannot list notes on this pod. Ask the pod owner for access." />
    );
  }
  return (
    <div>
      {type === "loading" ? <p className="text-sm text-ink-soft">Loading notes…</p> : null}
      {type === "ok" && namesOnly && rows.length > 0 ? (
        <p className="mb-2 text-xs text-ink-soft">
          Brain names from this pod, not note files.
        </p>
      ) : null}
      {type === "ok" && rows.length > 0 ? (
        <ul className="space-y-1.5">
          {rows.map((row, i) => {
            const side = row.key !== row.text ? row.key : row.sub ?? "";
            return (
              <li key={`${row.key}-${i}`} className="rounded-md border border-line bg-surface px-3 py-1.5 text-xs">
                {row.content ? (
                  <details>
                    <summary className="flex cursor-pointer items-center gap-2">
                      <span className="min-w-0 flex-1 truncate font-medium">{row.text}</span>
                      <span className="font-mono text-[10px] text-ink-soft">{side ? `· ${side}` : ""}</span>
                    </summary>
                    <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded border border-line bg-paper p-2 font-mono text-[11px] text-ink-soft">
                      {row.content}
                    </pre>
                  </details>
                ) : (
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate">{row.text}</span>
                    <span className="font-mono text-[10px] text-ink-soft">{side ? `· ${side}` : ""}</span>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {type === "ok" && rows.length === 0 ? (
        <p className="text-sm text-ink-soft">
          {opaque
            ? "The pod sent an answer, but this page could not read any notes. The pod's answer is below."
            : namesOnly
              ? "The pod returned no brain names."
              : "The pod returned no notes yet."}
        </p>
      ) : null}
      {type === "ok" && opaque && rows.length === 0 ? (
        <details className="mt-2">
          <summary className="cursor-pointer text-xs text-ink-soft">Show the pod's answer</summary>
          <pre className="mt-2 overflow-auto rounded border border-line bg-surface p-3 font-mono text-xs">{opaque}</pre>
        </details>
      ) : null}
      {type === "refused" ? (
        <p role="alert" className="break-words rounded border border-err/40 bg-err/5 p-3 text-xs text-err">{opaque}</p>
      ) : null}
      <Help text="Ask the pod for its note list again. The pod answers from its own copy until it restarts or writes a note itself.">
        <button
          type="button"
          onClick={() => setAttempt((a) => a + 1)}
          className="mt-3 rounded border border-line px-2 py-1 text-xs hover:bg-ink/5 disabled:opacity-50"
          disabled={type === "loading"}
        >
          Refresh notes
        </button>
      </Help>
    </div>
  );
}

function Search({ caps }: { caps: ToolCap[] }) {
  // prefer the semantic searcher: it can answer the REAL embedding
  // projection (withProjection) on top of the hits
  const searchTool = caps.find((c) => /semantic/i.test(c.name)) ?? caps[0];
  const [query, setQuery] = useState("");
  const [type, setType] = useState<"idle" | "loading" | "ok" | "refused">("idle");
  const [activeQuery, setActiveQuery] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [proj, setProj] = useState<unknown>(null);
  const [msg, setMsg] = useState("");
  const gate = useRef<ReturnType<typeof searchGate> | null>(null);
  const gateNow = (gate.current ??= searchGate());
  useEffect(() => () => gateNow.cancel(), [gateNow]);

  const run = async () => {
    if (!searchTool || !searchTool.name || !query.trim()) return;
    const ticket = gateNow.begin(query);
    if (ticket === null) return;
    const asked = query.trim();
    setActiveQuery(asked);
    setType("loading");
    try {
      const args: Record<string, unknown> = { query: asked };
      if (/semantic/i.test(searchTool.name)) args.withProjection = true;
      const result = await exec(searchTool.name, args);
      if (!gateNow.current(ticket)) return;
      const failure = searchError(result);
      if (failure) {
        setRows([]);
        setProj(null);
        setMsg(failure);
        setType("refused");
        return;
      }
      const parsed = parseResults(result);
      const filtered = filterNoteResults(
        parsed.rows,
        (result as { projection?: unknown } | null)?.projection ?? null,
      );
      setRows(filtered.rows);
      setProj(filtered.projection);
      setMsg(filtered.rows.length === 0 ? "No notes match that search." : "");
      setType("ok");
    } catch (err) {
      if (!gateNow.current(ticket)) return;
      setRows([]);
      setProj(null);
      setMsg(err instanceof ApiError ? err.message : String(err));
      setType("refused");
    } finally {
      gateNow.settle(ticket);
      if (gateNow.current(ticket)) setActiveQuery("");
    }
  };
  const searching = type === "loading" && activeQuery === query.trim();

  if (!searchTool || !searchTool.name) {
    return (
      <NotConnected why="This account cannot search notes on this pod. Ask the pod owner for access." />
    );
  }

  return (
    <div>
      <div className="flex gap-2">
        <Help text="Words or a phrase to search for in this pod's notes. Press Enter or choose Search.">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void run();
              }
            }}
            placeholder="Search your notes"
            aria-label="Search your notes"
            className="flex-1 rounded border border-line bg-surface px-3 py-1.5 text-sm outline-none focus:border-accent"
          />
        </Help>
        <Help text="Send the search to the pod and show the matching notes and map below.">
          <button type="button" onClick={() => void run()} disabled={searching || !query.trim()} className="rounded bg-accent px-3 py-1.5 text-sm text-paper hover:bg-accent-deep disabled:opacity-50">
            {searching ? "Searching…" : "Search"}
          </button>
        </Help>
      </div>
      {!query.trim() ? (
        <p className="mt-1 text-xs text-ink-soft">Enter a word or phrase to search your notes.</p>
      ) : null}
      {type === "refused" ? (
        <p role="alert" className="mt-3 break-words rounded border border-err/40 bg-err/5 p-3 text-xs text-err">{msg}</p>
      ) : null}
      {type === "ok" && msg ? <p className="mt-3 text-sm text-ink-soft">{msg}</p> : null}
      {type === "ok" && rows.length > 0 ? <MapAndList rows={rows} projection={proj} /> : null}
    </div>
  );
}

// The REAL embedding-space scatter when the pod's projection contract
// checks out (mapProjection is fail-closed); otherwise the honest
// rank-vs-score fallback, identical to before P4 vector plumbing.
function MapAndList({ rows, projection }: { rows: Row[]; projection: unknown }) {
  const mapped = mapProjection(projection, rows.map((r) => r.key));
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const canvasCtx = canvas.getContext("2d");
    if (!canvasCtx) return;
    const ctx = canvasCtx;
    const W = canvas.width;
    const H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    if (mapped) {
      // REAL projection: x/y ARE the pod's embedding coordinates (JL
      // projection, seed 9), scaled to the plot box. The ring is the
      // query anchor; thin spokes connect anchor -> hit to show geometry.
      const box = Math.min(W, H) / 2 - 20;
      const cx = W / 2;
      const cy = H / 2;
      const px = (v: number) => cx + Math.max(-1, Math.min(1, v)) * box;
      const py = (v: number) => cy - Math.max(-1, Math.min(1, v)) * box;
      if (mapped.anchor) {
        for (const pt of mapped.pts) {
          ctx.strokeStyle = "rgba(109, 97, 82, 0.25)";
          ctx.beginPath();
          ctx.moveTo(px(mapped.anchor.x), py(mapped.anchor.y));
          ctx.lineTo(px(pt.x), py(pt.y));
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(px(mapped.anchor.x), py(mapped.anchor.y), 5, 0, Math.PI * 2);
        ctx.strokeStyle = "#3f6fb5";
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.lineWidth = 1;
      }
      for (const pt of mapped.pts) {
        ctx.beginPath();
        ctx.arc(px(pt.x), py(pt.y), 4, 0, Math.PI * 2);
        ctx.fillStyle = pt.amber ? "#a9701e" : "#6d6152";
        ctx.fill();
      }
      ctx.font = "10px monospace";
      ctx.fillStyle = "#6d6152";
      ctx.fillText("Meaning map from the pod", 24, 10);
    } else {
      const n = rows.length;
      for (let i = 0; i < n; i++) {
        const row = rows[i];
        const x = 24 + ((i + 1) / (n + 1)) * (W - 48);
        // unscored results sit in the middle band and say so in the legend
        const sc = typeof row.score === "number" ? row.score : 0.5;
        const y = 12 + (1 - Math.max(0, Math.min(1, sc))) * (H - 24);
        ctx.beginPath();
        ctx.arc(x, y, 4, 0, Math.PI * 2);
        ctx.fillStyle = nscLike(row.key) ? "#a9701e" : "#6d6152";
        ctx.fill();
      }
      ctx.font = "10px monospace";
      ctx.fillStyle = "#6d6152";
      ctx.fillText("Order from the pod", 24, H - 2);
      ctx.fillText("Score: higher is nearer, from the pod", 24, 10);
    }
  }, [rows, mapped]);

  const anyNsc = rows.some((r) => nscLike(r.key));
  return (
    <div>
      <Help
        text={mapped
          ? "Each dot is a real search hit from the pod's map. The ring marks your query. Lines join your query to each hit. Dots that sit close together are close in meaning."
          : "Each dot is a real search hit. Its left-to-right position is the order the pod returned. Its height is the score the pod gave. This pod did not return a map for this call."
        }
      >
        <p className="text-xs text-ink-soft">
          {mapped
            ? "Meaning map from the pod"
            : "Search order and score (no map from the pod)"}
        </p>
      </Help>
      <canvas ref={canvasRef} width={640} height={220} className="mt-2 w-full max-w-2xl rounded-lg border border-line bg-surface" />
      <p className="mt-1 text-[11px] text-ink-soft">
        Amber dot: address key
        {anyNsc ? "" : " (none in these results)"}
        {" · "}If a result has no score, the pod did not give one.
      </p>
      <ul className="mt-3 space-y-1.5">
        {rows.map((r, i) => (
          <li key={`${r.key}-${i}`} className="rounded-md border border-line bg-surface px-2 py-1.5 text-xs">
            <div className="flex items-center gap-2">
              <span className="font-mono text-[10px] text-ink-soft">#{i + 1}</span>
              <span className="min-w-0 flex-1 truncate">{r.text}</span>
              {r.score !== undefined ? (
                <span className="font-mono text-accent">{scoreToText(r.score)}</span>
              ) : (
                <span className="text-ink-soft">no score</span>
              )}
            </div>
            {r.content ? (
              <details className="mt-1 pl-7 text-[11px] text-ink-soft">
                <summary className="cursor-pointer">Read note text</summary>
                <pre className="mt-1 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded border border-line bg-paper p-2 font-mono text-[11px]">
                  {r.content}
                </pre>
              </details>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function scoreToText(score: number): string {
  return score.toFixed(3);
}

function Ids({ caps }: { caps: ToolCap[] }) {
  return (
    <div>
      <Help
        text="An NSC9 address is a pointer for data stored through vant_memory_address. The address comes from the storage key, not the content, and the data stays in the pod's geometry store. Amber keys in the map use this shape. This tab lists the address actions you can use."
      >
        <p className="text-xs text-ink-soft">Address actions and NSC9 keys.</p>
      </Help>
      {caps.length === 0 ? (
        <p className="mt-3 text-sm text-ink-soft">
          This account cannot use address actions on this pod. Nothing is shown
          unless the pod offers it.
        </p>
      ) : (
        caps.map((cap) => <ToolCall key={cap.name} name={cap.name} description={cap.description} />)
      )}
      <p className="mt-4 text-xs text-ink-soft">
        Keys shaped like 9-NNNNN-NNNNN-N appear in amber in the map. The map
        only draws values from the pod. Address details appear here when the pod
        offers them.
      </p>
    </div>
  );
}
