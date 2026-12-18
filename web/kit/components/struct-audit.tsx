import * as React from "react";

/**
 * StructAudit — the combined STRUCT audit data contract + adapter stubs
 * (vant issue #264). Kit holds the SHAPES and the pure verdict/redaction
 * logic; the two flavors (web/home /audit, web/dashboard /struct-audit)
 * render their own presentations. One page, four STRUCT families:
 *
 *   packstruct  — pack conformance (the audit-conformance gate)
 *   crashtest   — the packs floor (rows, contract, native suites)
 *   eyestruct   — the vision battery's findings npm feed
 *   poststruct  — the baked-HTML audit's findings feed (npm-live)
 *   depstruct   — the dependency ledger census (the never-add-deps law, wave 19·31)
 *
 * EPOCH LAW (honest by construction): every inline feed here carries
 * `mock: true` and renders a MOCK identity chip; nothing reads a
 * network, nothing fabricates a green. LIVE feeds replace their mock
 * twins in the SAME shape — all five now do (steps b + c + d landed,
 * poststruct's npm landed 2026-11-02, and depstruct's census row landed wave
 * 19·31): the crashtest verdict ledger,
 * the packstruct dual emit (lint --deep --json + the audit gate's own
 * verdict line), the eyestruct gate row, the poststruct baked-dist
 * audit row — all written byte-identically by scripts/struct-feed-stamp.js
 * (.sha256-pinned) and consumed per flavor: web/dashboard substitutes
 * them in modules/struct-audit over the vendored pinned frame copy,
 * web/home reads them in its pure-data struct-feeds.mjs. The MOCK arrays
 * below stay as the kit's skeleton baseline and shape preview: with all
 * four rows LIVE in the flavors, the mocks render nowhere — they pin the
 * contract shapes so a shape drift is caught by the mocks' own reviewers,
 * never rendered as data.
 *
 * The poststruct adapter: parsePoststructFeed below, built against
 * poststruct@0.9.0's REAL --json emit (the staging PRD predicted a
 * top-level version string; the landed package carries `schema: 1` —
 * the adapter states the contract the tool actually ships). The
 * depstruct adapter: parseDepsFeed below, built against the census's
 * own --json emit (scripts/audit-deps.js — the ledger is the law).
 */

export type StructSource = "packstruct" | "crashtest" | "eyestruct" | "poststruct" | "depstruct";

/** The only sources the board renders; unknown is a typed refusal, never a guess. */
export const STRUCT_SOURCES: StructSource[] = ["packstruct", "crashtest", "eyestruct", "poststruct", "depstruct"];

export interface StructFinding {
  /** the finding's own id in the emitting tool's namespace */
  id: string;
  /** page / route / pack the finding names, when the tool carries one */
  page?: string;
  level: "fail" | "warn" | "info";
  message: string;
}

export interface StructFeed {
  source: StructSource;
  /** the feed resolved cleanly (a typed absence is ok:false + reason) */
  ok: boolean;
  /** the emitting tool's feed/schema version */
  version?: string;
  /** ISO stamp from the tool or its run */
  generatedAt?: string;
  /** the tool's own counts block, verbatim */
  counts?: Record<string, number | undefined>;
  findings?: StructFinding[];
  /** skeleton epoch: data is the inline mock, never tool output */
  mock?: boolean;
  /** typed absence reason (feed not wired yet, npm unpublished, ...) */
  error?: string;
  /** where the real feed will come from (stated, never silently blank) */
  sourceHref?: string;
}

/** The verdict families the board renders (issue's three bands). */
export type StructVerdict = "PASS" | "FINDINGS" | "DRIFT" | "ABSENT";

/** Pure verdict derivation: exported so tests pin it word-for-word. */
export function verdictOf(feed: StructFeed): StructVerdict {
  if (!feed.ok) return "ABSENT";
  if ((feed.counts?.fail ?? 0) > 0 || (feed.findings ?? []).some((f) => f.level === "fail")) {
    return "FINDINGS";
  }
  return "PASS";
}

/**
 * The poststruct adapter. Input contract per poststruct@0.9.0's --json
 * emit (the published schema-1 contract, verified against the tool):
 *   { schema: 1, counts: { fail, warn }, findings: [{ level, page, id,
 *     message, count?, snippet? }] }
 * Typed refusals only, never a shape guess: E_POSTSTRUCT_SHAPE states the
 * field that failed. `ok:false` feeds stay ABSENT on the board honestly.
 */
export function parsePoststructFeed(raw: unknown): { feed?: StructFeed; error?: string } {
  if (typeof raw !== "object" || raw === null) {
    return { error: "E_POSTSTRUCT_SHAPE: the report is not an object" };
  }
  const r = raw as Record<string, unknown>;
  if (r.schema !== 1) {
    return { error: `E_POSTSTRUCT_SHAPE: the report uses schema ${String(r.schema)}; this page requires schema 1` };
  }
  const counts = r.counts;
  if (typeof counts !== "object" || counts === null) {
    return { error: "E_POSTSTRUCT_SHAPE: the report has no counts block" };
  }
  if (!Array.isArray(r.findings)) {
    return { error: "E_POSTSTRUCT_SHAPE: the report has no findings list" };
  }
  const findings: StructFinding[] = [];
  for (const f of r.findings) {
    if (typeof f !== "object" || f === null) {
      return { error: "E_POSTSTRUCT_SHAPE: a finding entry is not an object" };
    }
    const fr = f as Record<string, unknown>;
    if (typeof fr.id !== "string" || typeof fr.level !== "string") {
      return { error: "E_POSTSTRUCT_SHAPE: a finding entry needs an id and a level" };
    }
    const level = fr.level;
    if (level !== "fail" && level !== "warn" && level !== "info") {
      return { error: `E_POSTSTRUCT_SHAPE: finding ${String(fr.id)} has an unknown level (${level})` };
    }
    findings.push({
      id: fr.id,
      page: typeof fr.page === "string" ? fr.page : undefined,
      level,
      message: typeof fr.message === "string" ? fr.message : "",
    });
  }
  const c = counts as Record<string, unknown>;
  return {
    feed: {
      source: "poststruct",
      ok: true,
      version: "poststruct-audit/1",
      generatedAt: typeof r.generatedAt === "string" ? r.generatedAt : undefined,
      counts: {
        fail: typeof c.fail === "number" ? c.fail : undefined,
        warn: typeof c.warn === "number" ? c.warn : undefined,
      },
      findings,
    },
  };
}

/**
 * The depstruct adapter. Input contract per the census's --json emit
 * (scripts/audit-deps.js — the never-add-deps law's own emit):
 *   { schema: 1, source: 'depstruct', version: 'depstruct-census/1',
 *     generatedAt, counts: { fail, warn, info, deps, ledger },
 *     findings: [{ id, page?, level, message }] }
 * The verdict-fail/count arithmetic is the census's own; deps + ledger
 * ride verbatim (the census's declared/ledger-row arithmetic). Typed
 * refusals only, never a shape guess: E_DEPSTRUCT_SHAPE states the
 * field that failed.
 */
export function parseDepsFeed(raw: unknown): { feed?: StructFeed; error?: string } {
  if (typeof raw !== "object" || raw === null) {
    return { error: "E_DEPSTRUCT_SHAPE: the report is not an object" };
  }
  const r = raw as Record<string, unknown>;
  if (r.schema !== 1) {
    return { error: `E_DEPSTRUCT_SHAPE: the report uses schema ${String(r.schema)}; this page requires schema 1` };
  }
  const counts = r.counts;
  if (typeof counts !== "object" || counts === null) {
    return { error: "E_DEPSTRUCT_SHAPE: the report has no counts block" };
  }
  if (!Array.isArray(r.findings)) {
    return { error: "E_DEPSTRUCT_SHAPE: the report has no findings list" };
  }
  const findings: StructFinding[] = [];
  for (const f of r.findings) {
    if (typeof f !== "object" || f === null) {
      return { error: "E_DEPSTRUCT_SHAPE: a finding entry is not an object" };
    }
    const fr = f as Record<string, unknown>;
    if (typeof fr.id !== "string" || typeof fr.level !== "string") {
      return { error: "E_DEPSTRUCT_SHAPE: a finding entry needs an id and a level" };
    }
    const level = fr.level;
    if (level !== "fail" && level !== "warn" && level !== "info") {
      return { error: `E_DEPSTRUCT_SHAPE: finding ${String(fr.id)} has an unknown level (${level})` };
    }
    findings.push({
      id: fr.id,
      page: typeof fr.page === "string" ? fr.page : undefined,
      level,
      message: typeof fr.message === "string" ? fr.message : "",
    });
  }
  const c = counts as Record<string, unknown>;
  return {
    feed: {
      source: "depstruct",
      ok: true,
      version: "depstruct-census/1",
      generatedAt: typeof r.generatedAt === "string" ? r.generatedAt : undefined,
      counts: {
        fail: typeof c.fail === "number" ? c.fail : undefined,
        warn: typeof c.warn === "number" ? c.warn : undefined,
        deps: typeof c.deps === "number" ? c.deps : undefined,
        ledger: typeof c.ledger === "number" ? c.ledger : undefined,
      },
      findings,
    },
  };
}

/**
 * The skeleton epoch's inline mocks — one per family, shaped EXACTLY as
 * the real feeds will land (the adapter contract above is poststruct's;
 * the others mirror the tools' stamped README surfaces as of 2026-10-28).
 * Nothing here is fetched; the mock chip rides every card until a real
 * feed replaces it.
 */
export const MOCK_STRUCT_FEEDS: StructFeed[] = [
  {
    source: "packstruct",
    ok: true,
    mock: true,
    generatedAt: "2026-10-28",
    counts: { packs: 21, ids: 291, honored: 7, pinned: 1 },
    findings: [
      {
        id: "audit-conformance",
        page: "vant-spine",
        level: "info",
        message: "7 of 8 conformance checks pass. One known finding stays tracked in packs/README.md.",
      },
    ],
    sourceHref: "https://www.npmjs.com/package/packstruct",
  },
  {
    source: "crashtest",
    ok: true,
    mock: true,
    generatedAt: "2026-10-28",
    counts: { packRows: 261, refused: 261, exploited: 0, skips: 6, contract: 372, nativeSuites: 220 },
    findings: [
      {
        id: "restamp-8",
        level: "info",
        message:
          "All 261 pack rows were refused as expected twice, with 0 exploited or bounded. Contract 372/0 and 220 native suites pass. A live report replaces this sample card.",
      },
    ],
    sourceHref: "https://www.npmjs.com/package/crashtest",
  },
  {
    source: "eyestruct",
    ok: true,
    mock: true,
    generatedAt: "2026-10-28",
    counts: { fail: 0, warn: 0 },
    findings: [
      {
        id: "npm-landing",
        level: "info",
        message: "The eyestruct package is live on npm. This sample card claims no visual findings.",
      },
    ],
    sourceHref: "https://www.npmjs.com/package/eyestruct",
  },
  {
    source: "poststruct",
    ok: false,
    mock: true,
    error: "Sample only: this card shows the report shape. Nothing is graded. The live report loads from the site's saved feed file.",
    sourceHref: "https://www.npmjs.com/package/poststruct",
  },
  {
    source: "depstruct",
    ok: false,
    mock: true,
    error: "Sample only: this card shows the report shape. Nothing is graded. The live report loads from the site's saved feed file.",
  },
];

/** Evidence slice: the first N findings, capped so a page stays a slice. */
export function evidenceSlice(feed: StructFeed, n = 3): StructFinding[] {
  return (feed.findings ?? []).slice(0, n);
}

/* --------------------- the board's rendering bits --------------------- */

const VERDICT_CLASS: Record<StructVerdict, string> = {
  PASS: "border-moss/40 bg-moss/10 text-moss",
  FINDINGS: "border-warn/40 bg-warn/10 text-warn",
  DRIFT: "border-err/40 bg-err/10 text-err",
  ABSENT: "border-line bg-surface text-ink-soft",
};

const SOURCE_LABEL: Record<StructSource, string> = {
  packstruct: "Pack conformance (packstruct)",
  crashtest: "Packs safety tests (crashtest)",
  eyestruct: "Visual checks (eyestruct)",
  poststruct: "Built page audit (poststruct)",
  depstruct: "Dependency ledger (depstruct)",
};

function VerdictChip({ verdict }: { verdict: StructVerdict }) {
  return (
    <span className={"rounded-full border px-2 py-0.5 text-[11px] font-medium " + VERDICT_CLASS[verdict]}>
      {verdict}
    </span>
  );
}

function MockChip() {
  return (
    <span className="rounded-full border border-warn/40 bg-warn/10 px-2 py-0.5 text-[11px] text-warn">
      Sample data
    </span>
  );
}

/** The typed refusal for an unknown source: the card names the shape law. */
/**
 * A feed's sourceHref is remote data, so it becomes an href only when it
 * parses as http(s); anything else (javascript:, data:, protocol-relative)
 * renders as plain text. Inlined rather than imported: this file is the
 * vendored kit SOURCE, copied into the dashboard and home frames, so it
 * stands alone.
 */
function safeExternalUrl(value: string | null | undefined): string | null {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

export function StructAuditRefuse({ reason }: { reason: string }) {
  return (
    <div className="rounded-lg border border-err/40 bg-err/5 p-3 text-sm">
      <p className="font-medium text-err">{reason}</p>
      <p className="mt-1 text-xs text-ink-soft">
        This board shows only five checks: packstruct, crashtest, eyestruct,
        poststruct, and depstruct. It shows a refusal for any other name.
      </p>
    </div>
  );
}

export interface StructAuditBoardProps {
  feeds: unknown[];
  /** evidence slice size (default 3) */
  cap?: number;
}

/**
 * The pure board (KIT LAW, same shape as CarrierShare): no fetches, no
 * state, no runtime APIs. Unknown/absent-source cards render the typed
 * refusal; ABSENT feeds state their absence verbatim (“nothing is graded”).
 * Counts render verbatim as the tool stated them.
 */
export function StructAuditBoard({ feeds, cap = 3 }: StructAuditBoardProps): React.ReactElement {
  return (
    <div className="space-y-4">
      {feeds.map((f, i) => {
        if (typeof f !== "object" || f === null) {
          return <StructAuditRefuse key={`refuse-${i}`} reason="E_STRUCT_SOURCE: the feed row is not an object" />;
        }
        const feed = f as StructFeed;
        if (!STRUCT_SOURCES.includes(feed.source)) {
          return (
            <StructAuditRefuse key={`refuse-${i}`} reason={`E_STRUCT_SOURCE: unknown STRUCT source "${String(feed.source)}"`} />
          );
        }
        const verdict = verdictOf(feed);
        return (
          <div key={feed.source} className="rounded-lg border border-line bg-surface p-4">
            <div className="flex flex-wrap items-center gap-2">
              <VerdictChip verdict={verdict} />
              {feed.mock ? <MockChip /> : null}
              <h3 className="text-sm font-semibold">{SOURCE_LABEL[feed.source]}</h3>
            </div>
            <p className="mt-1 text-xs text-ink-soft">
              {feed.ok
                ? [
                    feed.version ? `Report ${feed.version}` : null,
                    feed.generatedAt ? `Saved ${feed.generatedAt}` : null,
                    feed.counts
                      ? Object.entries(feed.counts)
                          .filter(([, v]) => v !== undefined)
                          .map(([k, v]) => `${k}: ${v}`)
                          .join(", ")
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : feed.error || "Not available (no reason given)"}
            </p>
            <div className="mt-3 space-y-2">
              {verdict === "ABSENT" ? (
                <p className="text-xs text-ink-soft">
                  {feed.error
                    ? feed.error.split(";")[0]
                    : "There is no report, so this page does not grade it."}
                </p>
              ) : (
                evidenceSlice(feed, cap).map((fd) => (
                  <p key={fd.id} className="text-xs text-ink">
                    <span className={"font-mono uppercase " + (fd.level === "fail" ? "text-err" : fd.level === "warn" ? "text-warn" : "text-ink-soft")}>
                      {fd.level}
                    </span>{" "}
                    {fd.page ? <span className="font-mono">[{fd.page}]</span> : null} {fd.message}
                  </p>
                ))
              )}
            </div>
            {feed.sourceHref ? (
              <p className="mt-2 text-[11px] text-ink-soft">
                {safeExternalUrl(feed.sourceHref) ? (
                  <a
                    className="underline decoration-line hover:decoration-ink-soft"
                    href={safeExternalUrl(feed.sourceHref) as string}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {feed.sourceHref}
                  </a>
                ) : (
                  <span>{feed.sourceHref}</span>
                )}
              </p>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
