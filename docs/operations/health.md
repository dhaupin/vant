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

| Check id | What it answers |
|----------|-----------------|
| `brain` | Does the active brain exist and have content, and where did its path come from (`VANT_BRAIN`, `models/state.json`, the default, or a legacy escape)? |
| `brain-size` | Does the brain fit its soft and hard byte ceilings? Over soft warns; over hard fails and writes refuse. Names `vant brain compact`. |
| `brain-integrity` | Does the brain content still match its last anchor (`.brain-anchor.jsonl`)? |
| `backup` | When did each brain in the stack last get a backup receipt? |
| `config` | Is `config.ini` present? |
| `env` | Is `.env` present (secrets live there)? |
| `dirs` | Are `models/`, the active brain, and the install root (`lib/`, `bin/`) reachable? |
| `sandbox` | Is the sandbox enforcing or allow-by-default? Names the capabilities when configured. |
| `lock` | Which lease holds the brain, if any? A lease that exists but cannot be read is a WARN naming its state, never "the brain is free". |
| `install-lock` | Does an install-level lock exist over the models root, and who holds it? A stale or unreadable lock is a WARN. |
| `debris` | Are there stranded `<file>.<uuid>` temps left by a crash? |
| `migration` | Is the brain layout current, or is a migration pending? A corrupt marker or a newer layout is a fail. |
| `state` | Has any module state write been refused in this process, and why (`locked`, `read-denied`, `disk-corrupt`, `merge-failed`, `write-failed`, `unavailable`, `capability-denied`, or a hydrate refusal)? A refusal protects the file, so this is a WARN, not a break, but it means that module's state is not being saved. Health also deep-checks up to 2000 live state rows: a corrupt row is a fail with `vant health --sweep` as the repair, and an unreadable or encrypted row fails with the key or permission hint. |
| `audit-ledger` | Is the audit ledger file readable JSON with an entries array, and is there evidence of a prior salvage? Unreadable or torn trails fail, and `.audit.json.corrupt-*` evidence warns. It does not recompute row digests or check truncation; `vant doctor --security` (`audit-chain`) and `audit.verify()` do. |
| `memory-integrity` | Is the semantic memory store (`memory/experiences.md`) readable and valid JSON? A corrupt or unreadable store fails and names the repair. `vant health --sweep` moves the bad bytes to `experiences.md.corrupt-<ts>`; the next remember starts a clean store. Evidence left by a repair is a WARN. A large sealed store skips the deep parse. |
| `audit-archives` | Are the archives under `models/audit-rotate/` inside the file and byte ceilings? See [Log Bounds](/vant/operations/logs). |
| `escrow-budget` | Is the escrow ledger readable, and are its budget rows well-formed and within their limits? |
| `chain-witness` | Did every settled MCP tool call in this process ride the security chain? |
| `keys` | Are purpose keys separated, so one secret is not serving more than one purpose? |
| `vaf-blocks` | Is any address locked out by the brute-force guard right now? A live block is a `warn` naming the address, the wait and the reason, because a deliberate lockout is not a broken install; lift it with `vant vaf unblock <ip>` (list them with `vant vaf blocked`). An unreadable block store is `unknown`, never `ok`. |

## State write refusals

A refused state write protects the file, so health reports it as a `warn` and names the reason: `2 state write(s) refused - last: state/market.json (disk-corrupt)`. The reasons come from `lib/state-store.js`, which refuses rather than overwrite a file it could not read or parse. `clear()` is the deliberate way out of a torn one.

The refusal list is per process. A refusal is an event, not a fact about the disk, and recording it on disk would mean writing on a path that just refused to write. A fresh `vant health` therefore starts with none. The row becomes meaningful where the writes happen, such as a long-lived server whose `GET /health?deep=1` carries the same rows.

The same check deep-checks up to 2000 live state rows in `state/` on disk. A corrupt row is a `fail` with `vant health --sweep` as the repair. `--sweep` renames the bad row to `<row>.corrupt-<ts>` byte for byte. An unreadable or encrypted row is a `fail` that names the key or permission fix.

## Flags and exit codes

| Flag | Effect |
|------|--------|
| `--json` | Print one JSON object on stdout and nothing else |
| `--strict` | Treat `warn` rows as fatal too, so only a fully green tree exits 0 |
| `--sweep` | Quarantine a corrupt memory store or state row (bytes kept as `.corrupt-<ts>`) and remove age-guarded stranded write temps |
| `-q`, `--quiet` | Print only the verdict line |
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
  "ok": false,
  "status": "fail",
  "exitCode": 1,
  "strict": false,
  "unknowns": [],
  "version": "0.8.6",
  "generatedAt": "2026-12-04T04:00:00.000Z",
  "brainPath": "models/private/vant",
  "brainSource": "models/state.json",
  "brainDetail": "currentBrain=vant",
  "brainPinned": false,
  "brainConflicts": [],
  "checks": [
    { "id": "brain", "status": "ok", "detail": "Brain exists at models/private/vant" },
    { "id": "brain-integrity", "status": "fail", "detail": "DIVERGED from the last anchor: ..." }
  ]
}
```

The exit code follows the status ranking above. Advisory lines, such as the sandbox posture notice, go to stderr so stdout stays parseable.

## Capabilities: which posture am I in?

The capability chain is safe-by-default: an untouched or absent standalone library sandbox is denied by default, while Vant's operator CLI entrypoints keep the one-time advisory until configured unless `VANT_GATE_STRICT=1`. Health still reports which capability posture is active:

```text
Capabilities:
  ALLOW-BY-DEFAULT - capabilities are NOT enforcing (nothing configured, no durable grants)
  Configure it: vant org grant --capabilities canWrite   (durable: add --persist)
```

Once capabilities are configured, granted, and persisted, the line reads `ENFORCING (configured)` and names what is allowed. Health never changes enforcement. It reports it.

## The brain path, and why it is that one

Six inputs used to compete. The resolver order is:

- `VANT_BRAIN` (or the dispatcher's `--brain` pin) decides first.
- `models/state.json` `currentBrain` decides otherwise.
- The default brain (`vant`) applies when neither is set.
- `MODEL_PATH`, `VANT_BRAIN_PATH`, and `VANT_STORAGE_PATH` are legacy escapes that only a few bins read; the resolver obeys one only when `VANT_BRAIN` is unset.

When a legacy value is set and disagrees with the resolved brain, health prints a `CONFLICT:` line naming both values (and puts them in `brainConflicts` in JSON) instead of silently measuring a different tree than the libraries write to.

## The REST deep door

`GET /health` on the REST sidecar is cheap liveness: `{ face, version, status, uptime }`. It stays cheap because a deep check on every probe is a load and DoS concern. The `face` names which door answered (`api`, `mcp`, or `server`), because all three HTTP faces serve `/health`.

`GET /health?deep=1` returns the same verdicts as `vant health --json` through `lib/health-report.js`. It is auth-gated by the server's existing chain: when `authRequired` is on and no valid key arrives, the door answers `401` instead of a report. The deep path uses a short internal budget (3 seconds) and answers a failed verdict with `status: "fail"`, `exitCode: 1`, `error: "timeout"`, and `budgetMs` rather than hanging.

## Repair with `--sweep`

`vant health --sweep` is the repair path for crash and disk damage:

```bash
vant health            # REPORT damage; it does not change the store
vant health --sweep    # quarantine corrupt state or memory bytes, remove old temps
```

`--sweep` renames a corrupt semantic memory store to `experiences.md.corrupt-<ts>` and a corrupt live state row to `<row>.corrupt-<ts>`. The bytes stay on disk as evidence. `--sweep` also removes stranded write temps whose age passes the guard, so a fresh in-flight temp is untouched.

Without `--sweep`, `vant health` reports debris and bad rows and changes neither. The human run can still write one thing: a first `.brain-anchor.jsonl` baseline when the tree has no failing check and no anchor yet. `--json` alone and the deep door never write. `vant health --json --sweep` writes, because `--sweep` runs in both output modes.
