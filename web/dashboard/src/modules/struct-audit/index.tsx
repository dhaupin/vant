import type { StructFeed } from "../../frame/StructAudit";
import { StructAuditBoard, StructAuditRefuse, MOCK_STRUCT_FEEDS } from "../../frame/StructAudit";
import liveCrashFeed from "../../generated/struct-feed.json";
import livePackstructFeed from "../../generated/struct-feed-packstruct.json";
import liveEyestructFeed from "../../generated/struct-feed-eyestruct.json";
import livePoststructFeed from "../../generated/struct-feed-poststruct.json";
import liveDepsFeed from "../../generated/struct-feed-deps.json";
import { Help } from "../../frame/Tooltip";
import { EmptyState } from "../../frame/ui";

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
      <Help text="Five saved checks show build and structure results: packstruct, crashtest, eyestruct, poststruct, and depstruct. This page reads saved reports and never runs a check.">
        <h1 className="text-lg font-semibold">Struct audit</h1>
      </Help>
      <p className="mt-1 text-sm text-ink-soft">
        Saved reports from five checks: packstruct, crashtest, eyestruct,
        poststruct, and depstruct. Each card shows what its check found. This
        page only reads saved results. It does not run checks.
      </p>

      <Help text="Each card shows one saved report and one result: PASS, FINDINGS, or ABSENT. A missing or invalid report shows an error instead of a pass, and an unknown check name is rejected.">
        <p className="mb-3 mt-4 text-xs font-semibold uppercase tracking-wider text-ink-soft">
          Saved check reports
        </p>
      </Help>

      <div className="min-w-0 [overflow-wrap:anywhere]">
        {FEEDS.length === 0 ? (
          <EmptyState
            title="No saved reports yet"
            detail="No saved check reports are available. Run the checks and stamp the feeds, then reload this page."
          />
        ) : (
          <StructAuditBoard feeds={FEEDS} />
        )}
      </div>

      <div className="mt-6 rounded-lg border border-line bg-surface p-4 text-sm text-ink-soft">
        <Help text="Each card names its check, the report date, and one result: PASS, FINDINGS, or ABSENT. An invalid or missing report shows an error instead of a pass.">
          <p className="font-medium text-ink">How to read these reports</p>
        </Help>
        <p className="mt-1">
          Each card shows the date and source of its saved report. All five
          checks have live reports.
        </p>
        <p className="mt-1">
          The poststruct card shows what the site check measured. Warnings stay
          warnings. A failed result shows FINDINGS and fails the build check.
        </p>
        <p className="mt-2">
          If a card shows a result without a report behind it, that is a bug on
          this page. Report it on the{" "}
          <a
            href="https://github.com/dhaupin/vant/issues"
            rel="noopener"
            className="text-accent underline hover:no-underline"
          >
            project issue tracker
          </a>
          .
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
