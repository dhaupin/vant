# T1274-VANT-TMK4F - one transport auth posture keys every door (vant#902)

**Lane:** security / release 0.8.6 · **Base:** `origin/axolotl` (`32a85931`) · **Branch:** `axolotl`

## The finding (vant#902)

With `VANT_MCP_REQUIRE_KEY=true VANT_AUTH_KEY=…`, a credential-less `POST /call`
carrying `vant_memory_state` answered `200 {"stored":true}`. The MCP door
(`/mcp/exec`) on the same process answered `401`. Same tool surface, two
postures: the REST door's auth step was gated only on its own `authRequired`
flag (`vant server --auth`), so `mcp.requireKey` was invisible to it.

## Measured before the fix

| Probe | Before | After |
|---|---|---|
| `POST /call` `vant_memory_state`, no credential | `200 {"stored":true}` | `401 AUTH_DENIED` |
| `POST /call`, wrong credential | `200` | `401` |
| `POST /call`, `Authorization: Bearer <key>` | `200` | `200` |
| `POST /mcp/exec`, no credential | `401` | `401` |
| `GET /health`, no credential (keyed pod) | `200` | `401` |
| `DELETE /call`, no credential | `405` (surface oracle) | `401` (auth first) |
| 8 anonymous probes, then the operator's key | — | `200` (not blocked) |
| 12 wrong keys | — | `403 BLOCKED_IP` + `Retry-After: 300` |

Measured on the merged tree with `bin/vant.js headless`, ports 3481/3482, a
throwaway brain; the live receipt is in the session log.

## What changed

- **`lib/config.js`** - `config.transportAuthPosture()` is the single fail-closed
  answer (flag → `VANT_MCP_REQUIRE_KEY` → `VANT_SERVER_AUTH_REQUIRED`, plus
  `vant server --auth`). `authPosture()` derives `{required, sources, keyed,
  source, unreadable}` from it; an unreadable posture reads as REQUIRED.
- **`lib/door-auth.js`** (new) - one seam both doors ask: `presentedKey()`,
  `isPublicPath()`, `refusalFor()`. `PUBLIC_PATHS` is an explicit allowlist, and
  when the posture requires a credential it is empty: a keyed pod has no
  unauthenticated path, `/health` included.
- **`lib/server.js`** - the credential check runs BEFORE routing, so no route,
  later-registered tool or mounted handler is reachable without the credential
  the posture requires; a door may tighten the process posture, never loosen it.
  The WebSocket upgrade door shares the same order.
- **`lib/mcp.js`**, **`lib/api.js`** - both faces read the same posture; the
  REST `/mcp/exec` route no longer carries its own reading.
- **`lib/auth.js`** - `validateAttempt` compares FIRST: a valid credential lifts
  an address block and zeroes its counter, a missing credential or an identity
  token is never "blocked" (neither is a guess), and a blocked address that
  presents a WRONG key still answers `403 BLOCKED_IP` with `Retry-After`.
- **`lib/vaf.js`** - `clearBlocked` also drops the address's failure count, so
  three failures + a success + three more do not reach the threshold.
- **`lib/vant.js`**, **`bin/vant.js`**, **`bin/help.js`** - one posture line on
  the banner and in help, naming what is enforced.
- Docs: `docs/reference/rest-api.md`, `docs/runtime/mcp.md`,
  `docs/operations/doctor-security.md`, `docs/dashboard/hobbyist.md`,
  `docs/dashboard/runbook-connect.md`.

## Pins

`tests/transport-auth-posture.test.js` (25) - the posture derivation, the
public-path allowlist, the door order, and the lockout order. Discriminating
pins fail against the pre-fix tree; `E1`, `A3`, `A4`, `H1`, `F3` are controls.

`tests/brute-force-lockout.test.js` (12), `tests/known-gap-lockout.test.js` (4),
`tests/mcp-api-auth.test.js`, `tests/audit-lib-net.test.js`,
`tests/audit-round20-mcp.test.js`, `tests/audit-round4.test.js` - the four
suites that asserted the OLD lockout order ("a blocked address is refused even
with the correct key") now assert the honest property (wrong key still 403, the
correct key lifts the block). A pin can assert a defect; these did, and the
defect was a self-DoS of the pod's own host on a loopback install.

`tests/audit-round39-searchtruth.test.js` S5 invalidates the corpus memo before
measuring - the pin read a module-level cache and went red only under the wall
(A=1 B=11 against an expected difference of 2), green on every standalone run.

## Gates

`lint`, `lint:deps`, `lint:docs`, `lint:surface`, `lint:claims`, `lint:changelog`,
`lint:home`, `lint:task-ids`, `ledger:gate`, `struct:check`, `lint:issue-refs`
(205 verified), `capability-matrix` (24), `status-census-gate` (7),
`returned-refusal-census` (5), `adversarial-row-gate` (0 findings),
`timeout-budget` (16), `deadlines` (10), `bounds` (21), `hash-canon` (29).

Wall: see the CHANGELOG entry for the measured suite count.

## Residual, stated

- The posture is a process fact: a door cannot be configured to require a
  credential that the process posture does not, only the reverse.
- `VANT_AUTH_KEY` remains a shared secret; the lockout throttles guessing but a
  correct key always authenticates (by design - see the AGENTS law).
