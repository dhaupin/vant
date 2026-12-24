---
version: 0.8.6
permalink: /security/structural-scans
layout: default
title: Structural Scans
description: Three gates that answer code-shape questions no unit test can - raw network and process calls, dispatch that skips pipeline.run, and a catch that eats a security verdict.
nav_order: 84
---

# Structural Scans

> A unit test asks what a function returns. These scripts ask what the source
> *is allowed to do*. Each one reads the tree, prints what it found, and fails
> on a shape nobody has reviewed.

They follow one shape, the same one `scripts/scan-bounds.js` uses:

```bash
node scripts/audit-runtime.js          # human output, exit 1 on a finding
node scripts/audit-runtime.js --json   # machine output
node scripts/audit-runtime.js --target <dir>   # scan another tree
node scripts/audit-runtime.js --stamp-fs       # lower the fs ceiling, in the commit that earned it
```

A ledger row is a decision, not a silence. A row that matches nothing fails (a stale blessing). A known gap is printed on **every** run, never folded into a green line. Strings and comments are blanked by a character walk before any pattern runs, so a mention in a comment is not a violation - the tree has two comments that quote `tool.handler(args)` while explaining this very bug.

## Runtime: raw network and process calls

`scripts/audit-runtime.js` (vant#548) fails when a file under `lib/` requires `http`, `https`, `net`, `dns`, `child_process` or `vm` without a ledger row. Those six are the modules that turn a string into a request or a process, and the tree's walls - the SSRF check, the DNS pin, the argv-only shell, the vm contexts with code generation off - are properties of a few files.

Ledger, in three classes:

| class | example | reason |
| --- | --- | --- |
| the wall itself | `lib/network.js` | SSRF refusal, DNS pin, redirect cap; every other module reaches the network through it |
| a door | `lib/server.js`, `lib/mcp.js` | the listener and TLS termination are this file's job |
| a fixed argv or a fixed string | `lib/shell.js`, `lib/connectors/*` | execFile with an argv array, or `git remote get-url origin` with no caller data |

One measured bypass is printed every run: `lib/context.js` runs `execSync('git diff --stat HEAD 2>/dev/null || echo ""')`. The command is fixed and carries no caller data, but it is a shell string that hides its own failure; `execFile` is the fix.

### What is a ratchet, not a gate

`fs`. At this cut **97 files** under `lib/` call the `fs` built-in directly, at **675 call sites**. A gate that is red on every run for 97 files is a gate that gets disabled in a week, and routing state IO through `lib/storage/*` is its own piece of work. So the census is a ceiling, not a verdict on today's tree:

- `scripts/runtime-fs-baseline.json` records `files` and `calls`.
- A tree above either number fails with `E_FS_CENSUS_GROWTH`. This is the issue's own example made mechanical: the present 97 files pass, a 98th `require('fs')` does not, and the finding names the file and line.
- A tree at or below the ceiling passes and prints the headroom.
- `--stamp-fs` lowers the ceiling, and only in the commit that earned it: it refuses to raise it, so growth can never be stamped away.
- A missing or unreadable baseline fails the repo run (`E_FS_BASELINE_MISSING`), so deleting the file cannot disarm the check.

## Dispatch: a handler reached without pipeline.run

`scripts/dispatch-scan.js` (vant#549) flags `<expr>.handler(` outside `pipeline.run`. The chain - recursion guard, sandbox capability gate, VAF, QoS, escrow - lives inside `pipeline.run`, so a direct call is a door without it.

Round 3 found exactly that: the MCP door called `tool.handler(args)` directly after a rewrite orphaned the old executor, so every registered tool bypassed the fail-closed gate and the tests still passed.

Two reviewed dispatchers, each with a pinned call count:

| file | calls | why it is not a bypass |
| --- | --- | --- |
| `lib/server.js` | 1 | the router invokes its own registered route; the door applied auth and the rate limiter first |
| `lib/cron.js` | 3 | the scheduler fires its own registered job handlers; a job is not a pipeline operation and the fire is recorded |

`lib/mcp.js` holds the one call **inside** `pipeline.run` - it is pinned by name, so it cannot drift out of the chain silently. A changed count on any row fails the scan: a new direct call is a review, not a diff.

Bare `handler(` is not matched. A local function named `handler` is how a caller passes one *in*, and flagging every parameter buries the real hits.

## Swallow: a catch that eats a security verdict

`scripts/audit-swallow.js` (vant#550) reports a `try` that raises a verdict - a `throw` plus a `sandbox.`, `gate.`, `escrow.`, `sudo.`, `vaf.` or `pipeline.` reference - followed by a `catch` that neither rethrows nor carries the refusal. Three shapes, because the fix differs:

| shape | example | why it is invisible |
| --- | --- | --- |
| `empty` | `catch (e) {}` | nothing at all |
| `comment-only` | `catch (e) { /* cannot happen */ }` | looks reviewed |
| `silent` | `catch (e) { log('failed'); }` | never names the error, so nobody sees it |

Round 10 found ten modules of the first shape and round 10b two of the second. The code reads like it denies, the tests pass, and a configured deny blocks nothing.

A catch passes when it rethrows, returns a refusal (`{ ok: false }`, `{ error }`, `{ code }`, `{ allowed: false }`, `false`), or **carries the caught error** into the result (`e.message`, `e.code`, `httpStatusFor(e)`, `errors.push({ ... e.message })`). The round-10 bug was the catch that never named the error at all. At 0.8.6 this tree has 9 verdict-raising try blocks and 0 findings, and the ledger is empty.

## Running them

They are cheap: three file walks, no network, no child process. Wire all three into the structural-scans step next to `scan-bounds`:

```bash
node scripts/audit-runtime.js
node scripts/dispatch-scan.js
node scripts/audit-swallow.js
```

## What these scans do not see

- **A verdict that never gets raised.** A capability check missing entirely is not a swallow; `scripts/scan-zero-defaults.js` and the census tests cover that class.
- **A handler registered but never reachable.** The dispatch scan proves the call shape, not that a tool is wired.
- **Each `fs` import in `lib/`.** The per-file import is not individually led; only the aggregate file and call-site ceiling is gated (see above).
- **A dynamic `require(variable)`.** The scan reads literal specifiers only; a computed one is a review question.
