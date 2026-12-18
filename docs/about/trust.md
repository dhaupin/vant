---
version: 0.8.6
permalink: /about/trust
layout: default
title: Trust
nav_order: 153
description: Every security claim here carries the command that proves it on your checkout, or the issue that names the gap.
---

# Trust

> Check us, do not trust us.

A small project says "trust us". Infrastructure says "check us". This page is the second kind: each claim below names the mechanism that makes it true and the command that proves it on a checkout of this repository.

The commands are ordinary gates the project already runs. They need no token, no network and no service. A pass is exit code 0 plus the summary line named in the row, so a reader who runs one learns the same thing a maintainer learns.

## The rule

Two verdicts, and no third one.

- **PROVEN**: the proof cell is a command you can run, or a file that exists at this commit. If the proof is a file, it is a workflow or a document that a gate reads.
- **GAP**: no proof exists yet. The row carries an issue number, which is the only promise this page makes about it.

A row is never "should be fine". If a claim cannot be measured, it is a gap.

## The claims

| Claim | Mechanism | Proof | Verdict |
|-------|-----------|-------|---------|
| A tool call with a field its schema does not declare is refused, not ignored | `lib/tool-payload.js` validates the argument document before a handler reads it and answers `E_TOOL_ARGUMENT_UNKNOWN` | `node tests/tool-payload.test.js` | PROVEN |
| A capability refusal cannot be swallowed by an inner catch | `lib/gate.js` `checkCapability` is the one gate, and every door dispatches through it | `node tests/audit-round10.test.js` | PROVEN |
| A state write is crash-safe: temp file, fsync, rename | `lib/primitives.js` `atomicWriteFile`, with the mode the caller asks for | `node tests/atomic-writes.test.js` | PROVEN |
| A removed or reordered audit row is detected | `lib/audit.js` links rows with `seq` and `prev`, and `.audit-head.json` anchors the head | `node tests/audit-chain-truncation.test.js` | PROVEN |
| No module-level collection grows with traffic without a named cap | `scripts/scan-bounds.js` censuses every collection and prints a reviewed-gap table | `node scripts/scan-bounds.js` | PROVEN |
| No credential is committed | `scripts/scan-leaks.js` scans the tree for token shapes | `npm run lint:leaks` | PROVEN |
| Every workflow declares its token scope | the `permissions:` block is required in `.github/workflows/*.yml`; a write scope must be on the allowance list | `npm run lint:workflow-permissions` | PROVEN |
| Third-party actions are pinned to a commit, never a movable tag | `scripts/action-pin-audit.js` | `npm run lint:action-pins` | PROVEN |
| A new dependency cannot be added silently | the depstruct ledger: 17 declared dependencies, each with a reason and a lock resolution | `npm run lint:deps` | PROVEN |
| The licence policy is enforced over the SBOM | `scripts/license-policy.js` grades the inventory against `labs/licenses.json` | `node scripts/license-policy.js` | PROVEN |
| The attack harness can still catch a failure | `packs/control` drives the real harness: one row must be caught, one must pass | `node tests/harness-control.test.js` | PROVEN |
| The image starts under the hardened flags | the `verify` job boots the built image read-only, checks `/health`, a refused root write and `ReadonlyRootfs` | `.github/workflows/docker.yml` | PROVEN |
| A documentation promise resolves to the tree | `scripts/check-docs-truthfulness.js` resolves every `require('./lib/...')` and every `vant` verb a page names | `node scripts/check-docs-truthfulness.js` | PROVEN |
| A release carries a signature and provenance | `release.yml` runs `npm publish --provenance`, mints SLSA and cosign bundles, attaches them with the SBOM, and fails a lane cut without them; `vant verify` checks the artifact | `node tests/release-provenance.test.js` | PROVEN |
| Branch protection is verified, not assumed | the check exists, but it needs an owner token and nothing schedules it | tracked in #677 | GAP |
| Private vulnerability reporting is open and measured | an owner-side GitHub setting; no gate reads it, and the disclosure clock measures what the API answers | tracked in #696 | GAP |
| An independent party has reviewed this tree | no external review has run | tracked in #576 | GAP |

## What this page does not claim

- **Not an audit.** No external party has reviewed this tree (#576). The rows prove that a mechanism exists and is pinned, not that it is free of bugs.
- **Not a hosted service.** Each proof grades the commit you have. A running install adds configuration, data and other processes that no local suite can see.
- **Not completeness.** A green suite is evidence for the cases it pins. The gap rows are the honest edge of this census, and there are controls outside it that have no row yet.

## Keeping it true

`tests/trust-claims.test.js` reads this page and fails when a row stops being checkable:

- a PROVEN command must name a file that exists, and an `npm run` script must be a real script in `package.json`;
- a GAP row must carry an issue number;
- every `/vant/...` link must resolve to a real page permalink;
- the claim and proof columns must both be non-empty.

When a mechanism lands, add its row in the same change. A claim without a proof is the one thing this page is not allowed to contain.

See also: [trust boundaries](/vant/security/boundaries), [the model-output law](/vant/security/model-output-law), [known gaps](/vant/security/known-gaps) and [abuse cases](/vant/security/abuse-cases).
