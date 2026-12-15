import type { StructFeed } from "../../frame/StructAudit";
import { StructAuditBoard, StructAuditRefuse, MOCK_STRUCT_FEEDS } from "../../frame/StructAudit";
import liveCrashFeed from "../../generated/struct-feed.json";
import livePackstructFeed from "../../generated/struct-feed-packstruct.json";
import liveEyestructFeed from "../../generated/struct-feed-eyestruct.json";
import livePoststructFeed from "../../generated/struct-feed-poststruct.json";
import liveDepsFeed from "../../generated/struct-feed-deps.json";
import { Help } from "../../frame/Tooltip";

/**
 * Module: struct-audit (vant issue #264). One page, the five STRUCT
 * families side by side: packstruct (pack conformance), crashtest
 * (the packs floor), eyestruct (the vision battery), poststruct (the
 * shipped audit, npm-live since 2026-11-02), and depstruct (the
 * dependency ledger census, wave 19·31). The data contract,
 * the verdict derivation, and the poststruct/depstruct adapters live in the kit
 * (web/kit/components/struct-audit.tsx) and ride vendored + hash-pinned.
 *
 * FEED SOURCES (steps b + c + d landed, + the poststruct landing):
 * the crashtest verdict ledger, the packstruct dual-emit row (lint
 * --deep --json + the audit gate's own verdict line), the eyestruct
 * gate row, and the poststruct baked-dist audit row all read their
 * stamped feeds (src/generated/struct-feed*.json, written
 * byte-identically by scripts/struct-feed-stamp.js with .sha256 pins;
 * regenerate with `npm run struct:stamp` per row after a wave). No
 * inline mock row renders anywhere: the skeleton epoch closed when
 * poststruct's npm package landed.
 */

// The live stamps replace their mock twins at position; the shapes are
// identical by construction (the stamps derive them - kit contract).
const LIVE: Record<string, StructFeed> = {
  crashtest: liveCrashFeed as StructFeed,
  packstruct: livePackstructFeed as StructFeed,
  eyestruct: liveEyestructFeed as StructFeed,
  poststruct: livePoststructFeed as StructFeed,
  depstruct: liveDepsFeed as StructFeed,
};
const FEEDS: StructFeed[] = MOCK_STRUCT_FEEDS.map((f) => LIVE[f.source] ?? f);

export default function StructAudit() {
  return (
    <div>
      <h1 className="text-lg font-semibold">Struct audit</h1>
      <p className="mt-1 text-sm text-ink-soft">
        Findings from the five STRUCT checks: crashtest, packstruct,
        eyestruct, poststruct, and depstruct. Each card reads a saved report.
        This page does not run checks or change results.
      </p>

      <Help text="A saved report has the shape { source, ok, version?, generatedAt?, counts?, findings?, mock?, error? }. Each report gets one verdict: PASS, FINDINGS, or ABSENT. An unknown source is refused with E_STRUCT_SOURCE. The poststruct report reads { schema: 1, counts: { fail, warn }, findings: [{ page, id, level, message }] } and refuses other shapes.">
        <p className="mb-3 mt-4 text-xs font-semibold uppercase tracking-wider text-ink-soft">
          STRUCT checks
        </p>
      </Help>

      <StructAuditBoard feeds={FEEDS} />

      <div className="mt-6 rounded-lg border border-line bg-surface p-4 text-sm text-ink-soft">
        <p className="font-medium text-ink">What this page promises</p>
        <p className="mt-1">
          1. Each card shows the date and source of its saved report. All five
          checks have live reports.
        </p>
        <p className="mt-1">
          2. The poststruct card shows what the built-site audit measured.
          Warnings appear as warnings. A FAIL verdict shows FINDINGS and fails
          the CI audit gate.
        </p>
        <p className="mt-2">
          If a card shows a verdict without a report behind it, that is a bug in
          this page. Report it against the STRUCT page.
        </p>
      </div>
      {/* the typed refusal stays exported + reachable so callers of the
          kit shape (home flavor, future embeds) keep one refusal text */}
      <span className="hidden">
        <StructAuditRefuse reason="E_STRUCT_SOURCE: unreachable by design — kept for type surface" />
      </span>
    </div>
  );
}
