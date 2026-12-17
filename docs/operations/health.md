---
version: 0.8.6
permalink: /operations/health
layout: default
title: Health
nav_order: 58
description: What `vant health` checks, the --json contract, strict mode, the capability-posture line, and the REST deep door.
---

# Health

> `vant health` is the one command to run when anything looks off. It reports the brain and why that brain is active, config and `.env`, directories, the capability posture, locks, brain integrity, backup staleness, log archives, and stranded write temps.

## The checks

| Check | What it answers |
|-------|-----------------|
| Model / Brain | Does the active brain exist, and where did its path come from (`VANT_BRAIN`, `models/state.json`, or the default)? |
| Config / Environment | Is `config.ini` present? Is `.env` present (secrets live there)? |
| Directories | Are `models/`, the active brain, and the install root (`lib/`, `bin/`) reachable? |
| Capabilities | Is the sandbox enforcing or allow-by-default? Names the capabilities when configured. |
| Lock | Which lease holds the brain, if any? A lease that exists but cannot be read is a WARN naming its state, never "the brain is free". |
| Brain integrity | Does the brain content still match its last anchor (`.brain-anchor.jsonl`)? |
| Backup staleness | When did each brain in the stack last get a backup receipt? |
| Audit archives | Are the archives under `models/audit-rotate/` inside the file and byte ceilings? See [Log Bounds](/vant/operations/logs). |
| Write debris | Are there stranded `<file>.<uuid>` temps left by a crash? |
| State writes | Has any module state write been refused in this process, and why (`locked`, `read-denied`, `disk-corrupt`, `merge-failed`, `write-failed`, `unavailable`, `capability-denied`, or a hydrate refusal)? A refusal protects the file, so this is a WARN, not a break, but it means that module's state is not being saved. |

## State write refusals

A refused state write protects the file, so health reports it as a `warn` and names the reason: `2 state write(s) refused - last: state/market.json (disk-corrupt)`. The reasons come from `lib/state-store.js`, which refuses rather than overwrite a file it could not read or parse. `clear()` is the deliberate way out of a torn one.

The list is per process. A refusal is an event, not a fact about the disk, and recording it on disk would mean writing on a path that just refused to write. A fresh `vant health` therefore starts with none. The row becomes meaningful where the writes happen, such as a long-lived server whose `GET /health?deep=1` carries the same rows.

## Flags and exit codes

| Flag | Effect |
|------|--------|
| `--json` | Print one JSON object on stdout and nothing else |
| `--strict` | Treat `warn` rows as fatal too, so only a fully green tree exits 0 |
| `--sweep` | Remove age-guarded stranded write temps instead of only reporting them |
| `-q`, `--quiet` | Minimal output |
| `-h`, `--help` | Show usage |

There are four check statuses: `ok`, `warn`, `unknown`, and `fail`. Ranking is `fail` over `unknown` over `warn` over `ok`.

- `ok` exits 0.
- `warn` exits 0 by default because a fresh tree has no `.env` and has never been backed up. With `--strict`, `warn` exits 1.
- `unknown` exits 1 in both modes. A probe that timed out, threw, or returned an unclassifiable row is not a pass.
- `fail` exits 1.

Unknown flags are refused with exit 2, so a typo cannot silently fall back to the human report.

## `--json`

```bash
vant health --json
```

Prints ONE JSON object on stdout and nothing else, so a container healthcheck or a dashboard can name the failing check:

```json
{
  "ok": true,
  "version": "0.8.6",
  "generatedAt": "2026-12-04T04:00:00.000Z",
  "brainPath": "models/private/vant",
  "brainSource": "models/state.json",
  "checks": [
    { "id": "brain", "status": "ok", "detail": "Brain has 112 content file(s) at models/private/vant" },
    { "id": "brain-integrity", "status": "fail", "detail": "DIVERGED from the last anchor: ..." }
  ]
}
```

The exit code follows the status ranking above. Advisory lines, such as the sandbox posture notice, go to stderr so stdout stays parseable.

## Capabilities: which posture am I in?

The capability chain is safe-by-default: an untouched sandbox allows with a one-time advisory. That is deliberate, but it means a silently allow-by-default install used to look the same as an enforcing one. Health now says which posture is active:

```text
Capabilities:
  ALLOW-BY-DEFAULT - capabilities are NOT enforcing (nothing configured, no durable grants)
  Configure it: vant org grant --capabilities canWrite   (durable: add --persist)
```

Once capabilities are configured, granted, and persisted, the line reads `ENFORCING (configured)` and names what is allowed. Health never changes enforcement. It reports it.

## The brain path, and why it is that one

Six inputs used to compete. The important ones are:

- `VANT_BRAIN` or `--brain` pins the brain for this process. The libraries consult it first.
- `models/state.json` `currentBrain` decides otherwise.
- `MODEL_PATH`, `VANT_BRAIN_PATH`, and `VANT_STORAGE_PATH` are legacy escapes that only a few bins read. When one is set and disagrees with the resolved brain, health prints a `CONFLICT:` line naming both values instead of silently measuring a different tree than the libraries write to.

## The REST deep door

`GET /health` on the REST sidecar is cheap liveness: `{ face, version, status, uptime }`. It stays cheap because a deep check on every probe is a load and DoS concern. The `face` names which door answered (`api`, `mcp`, or `server`), because all three HTTP faces serve `/health`.

`GET /health?deep=1` returns the same verdicts as `vant health --json` through `lib/health-report.js`. It is auth-gated by the server's existing chain: when `authRequired` is on and no valid key arrives, the door answers `401` instead of a report. The deep path uses a short internal budget (3 seconds) and answers `{ ok: false, error: "timeout", budgetMs }` rather than hanging.

## Sweeping debris

```bash
vant health            # REPORT stranded write temps (never mutates)
vant health --sweep    # REMOVE them (age-guarded; fresh temps are untouched)
```
