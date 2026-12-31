---
version: 0.8.6
permalink: /advanced/audit
layout: default
title: Audit & Compliance
description: Audit and compliance - the JSON ledger, rotation, and the AUDIT.md report the CLI renders.
nav_order: 101

---
# Audit & Compliance

> **NEW in v0.8.6**: See [Audit Ledger](#audit-ledger-v086) below for new append-only ledger.

Logging and compliance for Vant.

## Audit Logging
Audit logging for compliance - two real surfaces, both always on.

### Enable Audit

Nothing to flip: logging is on by default (verified against `lib/audit.js`).

- **Logger** (`lib/audit.js`) writes `[LEVEL] message {details}` lines to stderr and mirrors them into the event system as `audit:info`, `audit:warn`, and `audit:error`. Diagnostics go to stderr so stdout stays clean for JSON and the MCP stdio wire. Want a file? Route it yourself:

```javascript
const fs = require('fs');
const audit = require('./lib/audit');
audit.setOutput(fs.createWriteStream('.log/my-audit.log'));
```

- **Audit ledger** - the append-only, hash-chained `.audit.json` under the models path (see [Audit Ledger](#audit-ledger-v086) below). Service actions that write to the ledger call `audit.log()`.

## Events Logged

What you can actually hook (verified signatures on both surfaces):

| Event | Where |
|-------|-------|
| `audit:info` / `audit:warn` / `audit:error` | event system, every logger line |
| `island:hydrated` | event system when an island hydrates; hydration by itself does not write the `island:hydrate` ledger action |
| `island:hydrate`, `stego:snapshot`, `raid:sync` | ledger actions you can write with `logHydrate`, `logStego`, and `logSync`; those helpers are explicit calls, not automatic hooks |
| `webhook:registered` / `webhook:<eventType>` | inbound webhook intake (`lib/webhooks.js`) |

## Compliance
Meet compliance requirements with audit logs.

### Data Retention

| Data | Retention | Location |
|------|-----------|----------|
| Audit ledger | Kept to the newest 10,000 rows on each write. At 20,000 rows and above, the overflow is archived to `models/audit-rotate/` first; if the archive cannot be written, the rows stay and `audit:ledger-full` names why. | `.audit.json` under the models path |
| Brain history | Indefinite | GitHub |
| Rate limits | Reset per window | In-memory counters |

### Access Control

Who may approve what is governed by sandbox capabilities, row-level security, and the succession trust levels (`high` / `medium` / `low` / `none` - see [Trust & Succession](/vant/multi-agent/succession)). Agent autonomy scales with trust; `none` waits for instructions before anything acts.

### Audit Trail

All changes tracked via Git:

```bash
# View history
git log

# View specific file
git log models/private/vant/identity.md
```

## Reporting
Generate a codebase audit report from a repository census. This report is separate from the append-only audit ledger below: `vant audit` counts modules, executables, dependencies, and try/catch blocks, and renders a fixed template of engineering, security, and external-audit rows.

### Generate Report
Create audit reports.

```bash
# Generate markdown report to stdout
vant audit

# Write to a file inside the repo root
vant audit --out AUDIT.md

# JSON output for tooling
vant audit --json
```

`--out` resolves relative paths against the Vant package root, not the current folder, and refuses paths outside that root. Run the command from the repo root or pass a repo-relative path.

### Report Contents

- Architectural census (core modules, executables, external dependencies)
- Engineering summary (test CI, CI/CD, Node row, and pass/fail counters)
- Security control summary (VAF pattern count, path and command injection, rate limiting)
- Quality control (try/catch block count)
- External scanner links and commands (npm audit, OSV Scanner, Semgrep, Trivy)

The pass/fail counters and the Node version label in the generated report are static template values in `lib/audit-report.js`, not a live test run.

## SIEM Integration

Vant does not ship a Splunk, Datadog, or Elastic app. Forward the audit ledger or the report through your existing collector.

### Export Logs
Export audit data for analysis:

```bash
# JSON format for the codebase audit report
vant audit --json

# Markdown codebase audit report for people
vant audit
```

The live audit ledger is `models/private/<brain>/.audit.json`. Vant has no separate SIEM export command for the ledger: forward that JSON file (or read it with `audit.getLedger()`), and use `vant audit --json` for the codebase report. Your collector owns forwarding, retention, and SIEM field mapping.

## Compliance Checklist

- [ ] Audit logging enabled
- [ ] Logs retention policy
- [ ] Access controls in place
- [ ] Git audit trail verified
- [ ] Rate limits monitored

---

## Audit Ledger (v0.8.6+)

> Append-only, tamper-proof ledger for system actions

### What It Logs

| Action | Description |
|--------|-------------|
| `island:hydrate` | Island hydrated |
| `stego:snapshot` | Stego image captured |
| `raid:sync` | Sync to provider |

### Usage

```javascript
const vant = require('./lib/vant');
const audit = vant.audit;

// Log action
audit.log('island:hydrate', { island: 'github' });

// Log specific types
audit.logHydrate('github');
audit.logStego('manifest.png');
audit.logSync('github');

// Get ledger (an unrecoverable ledger throws E_AUDIT_LEDGER_CORRUPT: it is
// never answered as an empty one, and the bytes are left untouched; a torn
// prefix with intact leading rows is salvaged and recorded as tamper)
const ledger = audit.getLedger();   // { version, entries: [...] }
const entries = ledger.entries;

// Health check
const health = audit.healthCheck();
// { healthy: true, issues: [], status: 'ok', entries: 50, hashed: 50, unverified: 0 }
```

### CLI

```bash
vant validate --ledger    # Show the last 10 entries
vant validate --check     # Full check (schema + audit + circuits)
vant validate --schema    # Schema verdict only
vant validate --circuits  # Circuit breakers as JSON
```

Exit status is `0` on success, `1` on refusal, and `2` on a usage error. For `--check`, the exit code follows the schema check only: audit or circuit problems print in the report but leave a schema-valid run at `0`. `--ledger` exits `1` when the ledger is unreadable.

### Recovery: a torn ledger

An unrecoverable ledger with no salvageable prefix is a refusal, not an empty trail: reads throw `E_AUDIT_LEDGER_CORRUPT` and the bytes are kept as `.audit.json.corrupt-<timestamp>` evidence next to the ledger. `vant validate --ledger` names that and exits 1. A torn ledger with intact leading rows is salvaged by `getLedger()`; the tear goes to the tamper journal and degrades health until acknowledged.

The way out is explicit:

```javascript
const r = audit.recoverLedger();
// { recovered: true, reason: '...', quarantinedBytes: 2080, evidence: '.audit.json.corrupt-…', entries: 1 }
```

`recoverLedger()` copies the torn bytes to their `.corrupt-*` evidence file first, then reopens a writable trail whose first entry is `audit:ledger-quarantined` (carrying the evidence name, byte count and reason). It refuses to act on a readable ledger (`reason: 'readable'`) or on one whose tail the next `log()` can still salvage (`reason: 'salvageable'`); pass `{ force: true }` to override. A killed process is also survivable: the ledger write is an atomic replace, so the file is the previous complete ledger or the new one - and the ledger lock's wait (12s) outlives its own stale window (5s plus 2s grace), so the next `log()` reclaims a dead holder's lock instead of timing out.

### Batching and on-disk size (v0.8.6)

Successful `memory_state` and `memory_remember` receipts queue per process and flush through `audit.batch()` every 5 seconds, at 128 rows, or when the process exits. Every row keeps its `seq` and `prev` link. Refused writes (`memory_state_persist_failed`, `memory_persist_failed`, `memory_forget_persist_failed`) are written at once so an operator sees them without waiting for the flush.

The live ledger is written as compact JSON. When storage is encrypted, the ledger and head are gzipped before sealing (`compressAbove: 4096`, `compressWhenEncrypted`): a 10,000-row ledger takes about 100-250 KB on disk instead of about 3 MB. Plaintext stores stay raw JSON. [Log Bounds](/vant/operations/logs) covers the archive ceiling.

### Hash Chain

A row's digest covers its content, its position, and its predecessor:

- `SHA256(JSON.stringify({timestamp, action, data, seq, prev, hash: ''}))` -> first 16 hex chars

`seq` counts from 1 and `prev` is the previous row's hash, so the trail is a chain, not a list. Deleting a row breaks the link that follows it; swapping two rows breaks both links.

A per-row digest alone cannot notice a row that is *gone*, so the head is anchored too. `.audit-head.json` sits next to the ledger and records where the trail ended (`seq`, `hash`, `count`, `at`). Cutting rows off the end leaves the anchor higher than the ledger, which `verify()` reports as `truncated` with the missing count.

`vant validate --check` prints either shape under `[Audit]` as an issue. Its exit code still follows only the schema check, so read that section rather than trusting exit 0:

| verdict | what it means |
|---|---|
| `chain.brokenTotal > 0` | a row does not follow its predecessor (removed, reordered, spliced) |
| `truncated: true` | the ledger is shorter than its recorded head (`missing` names the gap) |
| `anchorMissing: true` | the ledger is chained but the anchor is gone |
| `anchorForged: true` | the anchor was edited after signing |

Set `VANT_TOKEN_SECRET` (at least 16 characters) and the anchor is HMAC-signed, so editing it is detectable; without a usable secret the anchor still catches a ledger-only cut, and `verify()` reports `anchor.verified: null` rather than pretending otherwise.

An append after a cut heals the trail forward, and the alarm stays in the tamper journal (`.audit-tamper.json`) until an operator acknowledges it with `audit.acknowledgeTamper()`. A later write must not launder a cut.

`verify()` reads the ledger, head and offsite comparison under the ledger lock as one snapshot, so a concurrent append cannot split them. On a read-only tree it falls back to an unlocked read.

Ledgers written before the chain existed (rows with no `seq`/`prev`, no anchor) still verify: the next append chains onto them and writes the anchor.

### Integration

The ledger helpers are explicit calls. They do not run automatically on hydration, stego capture, or sync, so call them where you want a durable row:

```javascript
const vant = require('./lib/vant');
const audit = vant.audit;

// After hydration, if you want a ledger row
audit.logHydrate('github');

// After sync, if you want a ledger row
audit.logSync('github');
```

## Related

- [Security](/vant/security/vaf) - VAF validation
- [Citations](/vant/memory/citations) - Git-backed citations
- [CLI](/vant/reference/cli) - CLI commands