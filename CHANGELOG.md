# Changelog

All notable changes to Vant will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.8.6] - product links everywhere and typed relay edge errors

### Round 366: home XSS/status and CI gate truth (T1087-VANT-K1EFX)

A ten-agent barrage found gaps outside the relay surfaces:
- Home `/changelog` `esc()` escaped angle brackets but not quotes, and its markdown-link regex accepted quotes and non-http(s) schemes inside `href`. The renderer now escapes both quotes and allowlists only absolute `http`/`https` URLs, including an entity-aware link pass. Home `/audit` now renders non-http(s) `sourceHref` values as plain text, matching the kit gate.
- Public status `maybeSweep` used a read-then-run check, so concurrent cold requests could run duplicate sweeps. It now takes an atomic D1 claim in `status_meta` (stale-claim takeover after 120 s), re-checks `last_sweep`, releases the claim in `finally`, and coalesces concurrent callers. Probe timeout timers clear in `finally`.
- CI's `web-relay` job now runs `npm --prefix web/relay run test`; the `crashtest-base` grader overlays the PR's `web/` tree so Functions/pack boundaries are graded against PR code. `check-issue-refs` now scans `web/`, `packs/`, `.github/` and living root docs (baseline refreshed to 204 refs), and `check-claims-tests` skips nested `node_modules` trees. The stale `AGENTS.md` claim that CI does not build relay/dashboard is fixed.

Pins: `web/home/test/security-gaps.test.mjs`, `tests/repo-gates-hardening.test.js`, `tests/crashtest-shard-plan.test.js`, `tests/issue-refs.test.js`, `tests/claims-tests.test.js`, workflow posture suites.

### Round 365: pod core, service, and identity ledger barrage fixes (T1086-VANT-8WPRH)

- Critical guest escalation closed: `vant_boot_init`/`vant_boot_reset` (which could grant `admin`/`exec`), `compute_invoke`/`compute_eval` and their aliases, brain backup/restore, `vant_sync_pushAll`/`vant_sync_pullAny`/`vant_sync_rebase`, remote provider add/remove, and `escrow_create`/`escrow_hold`/`escrow_release`/workspace spend recording are now operator-only in both `GUEST_AUTHORITY_TOOLS` and their `lib/mcp.js` handlers. `api.startMCP()` now enforces `mcp.requireKey` on `/mcp/exec` with the shared key (`x-api-key` or `Authorization: Bearer`); identity tokens (guest, operator seat, habitat) are refused on that REST face because it has no guest, seat, or RLS context, while the MCP door still accepts them with their limits. `vant_call` is one hop only on every face and re-runs the guest gate, so deep nesting cannot bypass hidden-tool or role checks. CLI command lookup uses own properties.
- Guest and operator-seat ledgers now take per-brain locks around issue/verify/revoke and reload fresh state inside the lock, so concurrent revocations cannot be lost. Corrupt, unreadable, or malformed-row ledgers (including a bad guest `tools` allowlist or a null seat row) refuse with typed errors (`E_GUESTS_LEDGER_CORRUPT`/`UNREADABLE`, `E_OPERATOR_SEATS_LEDGER_CORRUPT`/`UNREADABLE`) and keep evidence copies instead of overwriting with an empty roster or throwing a raw TypeError.
- Webhook `rotate()` scrubs the retiring route secret from `sealKeys`, so the seal lane expires it with the overlap window. `sync.rebase` now runs pull/push remote-rewrite guards, supports `force`/override, records tips, and rejects prototype-chain provider names; `vant_sync_rebase` forwards `force`. S3 GET reads keep the abort timer/signal through body consumption with a 32 MiB cap; `refLike` rejects empty, `.`, and `..` segments.
- BrainStorage refuses symlink escape on read/write/list/query and gates `has()` through its read check and isolation; Cache enforces `maxPools` at zero/lowered settings and refuses non-JSON values typed; snapshot manifest rows validate before restore/delete (id/label/createdAt, traversal/absolute/NUL paths, duplicates). Encrypt normalizes and validates 8..64-byte salts across `encrypt`/`sealLane`/`nonceUsage`; VAF path/file checks require strings (including falsy non-strings) and enforce `required`; `checkStackHealth()` walks each stacked brain in its own active context and awaits async brain health.

Status-census allowlist adds the new ledger and network fault codes. Pins: `tests/mcp-api-auth.test.js`, `tests/mcp-guest-authority.test.js`, `tests/cli-proto-command.test.js`, `tests/guest-seat-ledger-hardening.test.js`, `tests/encrypt-salt-truth.test.js`, `tests/vaf-path-truth.test.js`, `tests/storage-cache-hardening.test.js`, `tests/webhook-sync-network-hardening.test.js`, `tests/sync-rewrite-guard.test.js`.

### Round 364: relay and dashboard barrage fixes (T1085-VANT-NY5SH)

- Pod relay: `_travelerShapeRel` now matches the full kit structural law (`av`, `signers`, 512 KiB slots, 512 steps, seq); the ride nonce table checks membership before eviction and fails closed when 4,096 live nonces fill; hop forwards 4xx/5xx answers raw and caps outbound answers at 512 KiB (UTF-8 bytes); `relay.sync` refuses batches over 64 before any door call; and the pod bridge stops a batch on in-band door refusals (`isError`, `ok:false`, truncated) with `E_RIDE_DISPATCH`, matching the dashboard relay.
- Solo relay: adds a bounded per-isolate per-IP pre-auth budget (`VANT_EDGE_RATE_PER_MIN`, default 120/min, 429 `E_EDGE_THROTTLED` with `Retry-After` and bounded buckets), links client aborts to outbound hop/stream fetches with cleanup, cancels discarded upstream bodies on redirect and non-2xx answers, refuses present malformed seals with 401 and forwards only validated complete seals, and adds `nosniff`/`no-referrer`/`no-store` to 405 responses.
- Dashboard relay: in-band pod refusals (`result.isError`, `result.ok:false`, truncated markers) now fail the call and stop the family with `E_RELAY_UPST`; `relay.sync` over 64 refuses before fetch; hops send `x-relay-forward` HMAC; malformed seals refuse 401; posture-off 404 is JSON with nosniff/no-referrer. The bridge refuses pod 3xx with 502 `E_BRIDGE_UNREACHABLE`, refuses redirects on guest and operator seat verification with a 1 MiB answer cap, enforces the 1 MiB cap on `/api/mcp/exec`, adds a same-origin/JSON guard (`E_CROSS_ORIGIN` 403, `E_JSON_REQUIRED` 415) on every cookie-authenticated mutation, including the relay browser lane and auth routes, clears the fallback property cookie on both sign-out paths, and ships an enforcing dashboard CSP.

Pins: `tests/relay.test.js`, `tests/traveler.test.js`, `tests/relay-pod-parity.test.js`, `web/relay/test/edge-hardening.test.ts`, `web/relay/test/capabilities.test.ts`, `web/dashboard/test/relay-hardening-r2.test.ts`, `web/dashboard/test/bridge-auth-hardening.test.ts`, `web/dashboard/test/account-menu.test.tsx`.

### Round 363: pod hop path guards and fixed error sentence match the edges (T1084-VANT-CR1VG)

Testing the pod relay hop against the solo and dashboard edge hop guards found two parity gaps:
- `_dispatchHop` in `lib/api.js` checked only for a leading `/` and no `..` in the path. It accepted paths over 512 characters, paths with control characters, and scheme-relative paths such as `//evil.example/x`, then called `network.fetch`. Both edges refused those shapes before any fetch with `E_RELAY_BAD_PATH`. The pod guard now applies the same 512-character cap and control-character scan, and resolves `new URL(path, base)` to check that the joined URL keeps the guarded origin.
- A pod hop fetch failure echoed raw error text in the ack (`upstream unreachable: getaddrinfo ENOTFOUND ...`), while the solo and dashboard hops now answer a fixed sentence. Both pod catch branches now answer `The hop target could not be reached.` with `E_RELAY_UPST`.

Pins: `tests/relay.test.js` 7b and 7c (65/65).

### Round 362: relay.sync batches work on the pod and malformed entries refuse typed (T1083-VANT-T2B9H)

Testing the `relay.sync` bridge lane across the pod relay and dashboard relay found two gaps:
- The pod bridge guard (`lib/api.js` `relay.sync`) required top-level string `name` and `content`, so a valid batched `{ entries: [{ name, content }] }` payload was refused `E_RIDE_DECODE` before any door call. The guard's own error message promised `{ entries: [..] }`, the translator already looped the batch, and the dashboard relay accepted the same batch.
- When a payload carried valid top-level `name` and `content` plus a malformed `entries` array such as `[null]`, both faces selected `entries` and crashed on `en.name`. The pod webhook answered `E_DISPATCH` with a TypeError message in the reply; the dashboard handler rejected with a bare 500.
- Both guards now validate the shape they will use: either one `{ name, content }` or a non-empty `{ entries: [...] }` batch where every entry is an object with string `name` and `content`. An empty `entries` array falls back to the single shape, matching the translator. A malformed batch refuses before any door call: the pod answers `E_RIDE_DECODE` inside the 200 ack, and the dashboard answers `E_RELAY_NEEDS_ENVELOPE`.

Pins: `tests/relay.test.js` 15a-2 and 15a-3 (63/63), `web/dashboard/test/relay-partial-failure.test.ts` (new loop over four malformed payloads).

### Round 361: solo stream bound and dashboard bridge answer guard (T1082-VANT-PAMJV)

Testing the solo relay stream door against the bounded hop door, and the dashboard bridge against the bounded hop answer, found two gaps:
- `GET /api/r/events` opened an upstream SSE fetch for every request that passed the gate, with no cap on live streams per isolate. A holder of the gate key could open an unbounded number of long-lived upstream connections, while `POST /api/r/relay` was bounded at 16 in flight plus 64 waiting.
- `web/relay/functions/lib/edge-control.cjs` now owns a second, separate drop-new pool for live streams: at most 16 per isolate and no queue. The 17th stream answers `503` with `Retry-After: 1` and `{ ok: false, code: "E_RELAY_QUEUE_FULL", inFlight: 16, retryAfter: 1 }` before any fetch.
- `events.ts` holds its slot through a wrapper stream and releases it when the upstream ends, errors, or the client cancels. Refusal paths before the handoff release the slot in a `finally` block.
- The dashboard bridge (`web/dashboard/functions/api/r/relay.ts`) read each pod answer with `lastUp.text()` whole and outside its error catch. A pod answer whose body stream broke mid-read rejected the handler into a bare 500, and a fast or huge answer had no edge cap. `forwardDoorCalls` now reads the pod answer through `readCappedResponse(lastUp, BODY_LIMIT_BYTES)` (1 MiB, cancelled on overflow) and answers a broken or oversized body as a typed `E_RELAY_UPST` ack with a fixed sentence.

Pins: `web/relay/test/edge-security.test.ts` (19 cases), `tests/edge-contract.test.js` E8 (slot bound, refusal shape, idempotent release, handler shape), `web/dashboard/test/relay-partial-failure.test.ts` (2 new broken/oversized pod answer cases), and both app typechecks.

### Round 360: the solo relay edge and dashboard caps match the hop guards (T1088-VANT-C7R2E)

Testing the pod, relay and dashboard seams found five gaps:
- The solo relay (`web/relay/functions/api/r/relay.ts`) let `fetch` follow redirects on a `relay.hop` and had no dotted-name guard, so `localhost`, `*.localhost` and single-label hosts passed before the fetch. A public origin could redirect to http, loopback or the metadata address. The hop now sends `redirect: "manual"`, refuses a 3xx with typed `E_RELAY_UPST`, refuses local names with typed `E_RELAY_BAD_ORIGIN`, and answers a fetch failure with a fixed sentence (no DNS detail).
- The solo SSE stream-through (`web/relay/functions/api/r/events.ts`) had the same two gaps. It now refuses local names with 403, sends `redirect: "manual"`, refuses a 3xx with 502, and rejects a non-integer `ts` with 401 even when signed.
- `POST /api/r/relay` read a chunked body whole before checking the 1 MiB cap. It now streams through a capped reader and cancels the body once the cap is crossed. Shared guard helpers live in `web/relay/functions/lib/host-guard.ts` and `body.ts`.
- The dashboard-relay capabilities page (`web/dashboard/functions/api/r/capabilities.ts`) sent no CORS header, while the solo caps page sends `access-control-allow-origin: *`. The dashboard Settings and Chain clients fetch another relay's caps cross-origin, so a dashboard-relay could not be added as a relay in a browser. The mounted 200 now carries the same wildcard header; the 404 stays unwidened.
- Both relay hops read the whole upstream answer with `up.text()` and checked the 512 KiB cap afterwards, so a public target could make the edge buffer an unbounded answer. The solo and dashboard hops now read the answer under the byte cap and cancel the stream once it is crossed.

Pins: `web/relay/test/edge-security.test.ts` (18 cases), `web/dashboard/test/relay-caps-cors.test.ts` (3 cases) and `web/dashboard/test/relay-response-cap.test.ts` (2 cases).

### Round 358: product links, preview review fixes, and typed relay edge errors (T1079-VANT-PAWFR)

Readiness links and preview review:
- Product links now cover every surface: Vant home, docs, the Brain dashboard, npm (`vant-os`), and Creadev.org in README, AGENTS.md, DEPLOY.md, the docs nav and footer, the home menu and footer, the dashboard footer, sidebar Sites list and lander, and the relay page.
- Home: the drawer section "The install" is now "The system"; the walk gains an npm stop and a matching Learn link; the Ailments rows and their edge copies drop em dashes; Showcase says "The last card is ours"; stale comments are fixed.
- Docs: the CLI reference describes what `vant test` runs now; the release guide promotes through `staging` and fast-forwards `main` (no PR into `main`); the clock and brain-file counts are refreshed; the install page links npm; the dashboard docs name brain.creadev.org.
- Dashboard: the signed-out lander names the pages a visitor can read, links npm, Creadev.org, Terms and Privacy, and drops an em dash; the Connect page adds install guidance for npm and Docker.
- Relay landing page: adds the five product links, the install command and a meta description; removes the unverified claim that brain.creadev.org is a primary relay; fixes the `_headers` comment about same-origin fetches.

Relay edge:
- `web/relay/functions/lib/methods.ts` dispatches every method on the solo relay routes. A wrong verb answers `405` JSON `E_METHOD_NOT_ALLOWED` with `Allow` instead of the SPA fallback HTML; `/api/r/relay` allows `POST`, `/api/r/capabilities` and `/api/r/events` allow `GET`.
- A relay that is enabled without a gate key now carries `code: "E_RELAY_GATE_REQUIRED"` on the `503` from solo hops, solo streams and dashboard-relay hops.
- The dashboard-relay capabilities surface names the mounted route `POST /api/r/relay`, matching the solo face and the runbook. The `vant-dashboard` and `vant-relay` crashtest packs read the same string.
- The stream and 404 relay responses carry `x-content-type-options: nosniff` and `referrer-policy: no-referrer`, as the README states.
- `scripts/pilot-two-relays.js` gives its child pods `VANT_TOOL_TIER=all`, so `npm run pilot:relay` passes with the default tool tier. The operator-seat comments now say the allowlist includes the Security page's bounded `vant_sudo_*` controls.

Pins: `web/relay/test/capabilities.test.ts` (wrong methods answer 405 with `Allow`; enabled-without-key answers 503 `E_RELAY_GATE_REQUIRED` on hops and streams), `tests/relay-parity.test.js` (19/19), `web/home/test/walk.test.mjs` (npm stop and Learn row).

## [0.8.6] - the pin that measured the clock, and a failure detail that named nothing

### Round 357: a CI-red shard, a timing pin, and a smoke detail that hid the reason (T1081-VANT-88HPR)

`sweep (4)` went red on `a68f73a` while the same tree's serial wall was green (892/0). Two test-infrastructure defects, both reproduced locally:

```
node tests/run-all.js --shard=4/6
  ✗ messaging-envelope.test.js  ✗ fresh ts per make (the two differ or match within the same ms)
```

1. **A pin that asserted an accident of the machine.** The pin required two `makeEnvelope()` calls to carry the SAME `ts` - i.e. both `Date.now()` reads inside one millisecond. On a loaded runner (and on a coarse-clock CI box) the tick is straddled and the pin fails, while nothing about the product changed. It now stubs the clock to a known sequence and asserts the real property - each make reads the clock once and never a module-load constant - so it is deterministic on any machine, plus a separate nonce/prefix parity pin.

2. **A smoke failure whose detail named the advisory, not the failure.** `classifySmokeExit` reported the HEAD of stderr, and a battery prints its first-run "[config] Sandbox not configured" advisory there, so a red seed read `✗ smoke:build-test: [config] Sandbox not configured...` - a failure detail that says nothing about the failure. It now joins the head with the LAST lines of stdout, where the verdict sits.

Pins: `messaging-envelope` (36, deterministic) - verified by stubbing `Date.now` and watching the product answer a fresh stamp per call; `ci-smoke-verdict` 9, `ci-seed` 5 unchanged.

## [0.8.6] - the lane that went red for a PR that was already gone

### Round 356: a vanished dependabot PR failed the security auto-merge lane (T1080-VANT-36QRM)

Measured on `main` at `080d089`, twice on the release commit:

```
dependabot security automerge   gate   failure
   ✗ step: enable auto-merge for an eligible security update   (exit 1)
```

The gate's own exit table documents `0` for every VERDICT (`ELIGIBLE`, `INELIGIBLE`, `AUTO-MERGE-UNAVAILABLE`), so `1` could only come from `readPr` throwing. The lane learns its PR number from a FINISHED CI run, and Dependabot closes and recreates its security PRs - so a `workflow_run` can name a number that no longer exists. A 404 was answered as a hard failure, which puts a red check on the release commit for a PR that is already gone.

Fixed: a `404`/`410` on the read is the verdict `PR-GONE` (exit 0, "nothing to gate"), the same shape as `AUTO-MERGE-UNAVAILABLE`. A `401` (bad credential) and a `5xx` still exit `1` - the fix must not turn every error green, and `G2`/`G5` pin that half.

Pins: `tests/security-update-gate-cli.test.js` G1-G5 (a fake `gh` on `PATH` grades the real CLI's exit code; G1/G4 fail against the pre-fix script, G2/G3/G5 are the controls).

## [0.8.6] - the ledger that read as empty

### Round 355: a present-but-unreadable audit ledger reported "0 rows, BLIND, exit 0" (T1077-VANT-MT4K9)

`FileStorage.read` answers `null` for a directory as well as for an absent path (the Files-UI fix), and `audit.getLedger()` treated every `null` as "no ledger". With `.audit.json` a directory (an unreadable trail, a botched restore), the posture report printed:

```
rows     0
verdict  BLIND  <- zero refusals is a control that stopped running, not success
rc=0
```

while `lib/metrics-report.js`'s own header promises exit `2` for exactly that case ("the ledger exists but could not be read (a refusal, never an absence)"). That exit code was unreachable, so a scripted scrape could not tell "nothing happened" from "the evidence is gone" - round 185d's law (ask `has()` before calling a null read absent) applied to the one store that is the evidence substrate.

Fixed: `getLedger()` asks the store whether the path exists before treating a null read as absent, and refuses `E_AUDIT_LEDGER_CORRUPT` naming the path. An ABSENT ledger still answers an empty trail (control).

Also: `posture-metrics.parseWindow` refused `0d` as "not a positive duration" but ACCEPTED an ISO instant at or after the report instant, so `--since 9999-01-01` produced a zero-length window and a `BLIND` verdict instead of a refusal. Both forms now refuse a non-positive window.

Pins: `tests/audit-ledger-unreadable.test.js` U1-U3 (U1/U2 fail against the pre-fix module) and `posture-metrics` M1c.

## [0.8.6] - the argument the release script dropped

### Round 354: an unknown flag silently produced a capped release body (T1076-VANT-RM8C1)

`scripts/release-notes.js` writes the release body, and its argument loop ended in an implicit drop: every token it did not recognise was ignored. Measured on the tree before this change:

- `node scripts/release-notes.js --fulll` (a typo) -> **exit 0 with the CAPPED extraction**, while the operator believed they had asked for the full one. A release body silently missing content, and the exit code agreeing with the wrong answer.
- The parser also carried a dead duplicate `return opts`.

Fixed: an unrecognized argument is a refusal (exit 2) that names it and lists what the script honours; `--help` prints the usage and exits 0; the dead `return` is gone.

Pins: `tests/release-notes-args.test.js` A1-A5 (A1 fails against the pre-fix script; A2-A5 keep `--help`, `--full`, a version positional and `--full-out=` working).

## [0.8.6] - the share index that was a table lookup

### Round 353: Shamir refused nothing it could not represent, and had no pins (T1075-VANT-KR4W2)

A coverage census (which `lib/` modules no suite requires by name) found three: `lib/shamir.js` (179 lines of crypto), `lib/metrics-report.js`, `lib/operator-capabilities.js`. `lib/shamir.js` is the ONE field implementation behind key escrow and horcrux shards, and it had **zero pins**. Walking it measured:

- `combineBytes([{ x: 1.5, ...}])` returned a **wrong secret** with no error; `x: null` the same; `x: '1'` returned the **right** one (a string indexes the log/exp tables by accident).
- `splitBytes({ a: 1 })` split the literal text `[object Object]`; `splitBytes(12345)` split `'12345'`; `splitBytes(Buffer.alloc(0))` split nothing and returned zero-length shares.
- `x = 0` was accepted (the share at x = 0 IS the secret), and a duplicate `x` surfaced as `E_SHAMIR_DIV_ZERO` from deep inside the field.

Fixed: `splitBytes` refuses a secret that is not a Buffer or a non-empty string, `combineBytes` refuses a non-integer/out-of-range `x`, `x = 0`, and a duplicate `x` - all typed `E_SHAMIR_SHAPE`. The header now states the property both callers already rely on: this module carries **no integrity check**, so a caller verifies (key-escrow checksums every share and pins the set id; horcrux-census re-hashes the payload).

Pins: `tests/shamir-truth.test.js` S1-S8 - any-three-of-five in both fields, the below-threshold answer varies per split (randomness is live), the fields are not interchangeable, 255 shares and threshold=total, the refusals (S5/S6/S7 fail against the pre-fix module), and the documented absence of tamper detection.

## [0.8.6] - the address that two barcodes shared

### Round 352: the barcode decoder dropped the indicator, and the signature collided (T1074-VANT-BN3Q7)

`lib/geometry/projection.js` documents the format as `<indicator>-<facility>-<sequence>-<checksum>` and claims "every unique barcode gets unique key", with `verifyUniqueness()` shipped to prove it. Measured on the tree before this change:

- `parseBarcode` stripped every non-digit and took `substring(1, 6)` without ever reading the indicator, so `1-31814-04200-8` and `2-31814-04200-8` produced ONE `_key` and ONE signature - two barcodes, one address.
- `1abc31814xyz04200z8` parsed as `31814` (junk stripped), and `parseBarcode(12345)` threw a raw `TypeError`.
- `reconstruct('abc_def_ghi')` answered `{ isValid: true, barcode: '1-NaN-NaN-NaN' }`.
- The geometric signature quantized depth to 5 decimals while one sequence step is 6.18e-6, so **38% of adjacent barcodes collided**: 124 unique signatures of 200 (1236 of 2000).

Fixed: the indicator is parsed and carried in `_key` (`I_FACILITY_SEQUENCE_CHECKSUM`), the shape is validated (`^\d{12}$` after separators, anything else is a typed `VAF_INPUT_INVALID`), a non-string is a typed refusal, `reconstruct` refuses a key that is not four in-range digit groups, the signature writes depth at 8 decimals (measured 100000/100000 unique across the full sequence range), and `verifyUniqueness` now reports `keysUnique`/`uniqueKeys`/`collisions` beside `allUnique` so a verdict names which claim failed.

Pins: `tests/barcode-projection-truth.test.js` B1-B14 (B1, B3, B7, B8, B13 fail against the pre-fix modules). Docs: `docs/memory/geometry.md` states the format and the identity-vs-signature distinction.

## [0.8.6] - the excuse that outlived the finding

### Round 351: the fuzzer's one open finding, closed (T1073-VANT-WK5N9)

`scripts/fuzz-parsers.js` has carried exactly one finding since it shipped: `unpackAddress()` answered `{face: NaN, localCell: NaN}` for `"abc"`, a negative face for `-1`, and nothing refused. It sat in the `KNOWN` table with the fix written in the reason, deferred because `lib/geometry/fold.js` "was outside vant#574".

- `lib/geometry/fold.js` `unpackAddress` now refuses a non-integer or out-of-range `packed` with `E_FOLD_OVERFLOW` before the division - the contract `packAddress` already enforced on the way in. The `fold-address` row moves from `ok 108 / silent 92` to `ok 75 / typed 125`, zero silent.
- The `KNOWN` table is empty, and the direction that let the entry rot is gated: `staleKnown()` fails `--check` when a recorded finding no longer reproduces, so a fixed finding cannot leave its excuse behind. `--json` carries `staleKnown`.
- Pins: `tests/fuzz-parsers.test.js` F6/F6b/F6c (the refusal), F6d-F6f (bad values, the round trip, the last valid cell), F7/F7a/F7b (no dead entry; a synthetic one is flagged), F8/F8b (the ratchet with a synthetic finding), F14/F14a/F14b (`--check` exits 1 and names a stale key). 35/35.
- `docs/security/fuzzing.md`: the "one open finding" section is now the finding it closed, with the measured row.

## [0.8.6] - the gap the page stated and the doctor did not grade

### Round 350: a documented posture with no row (T1072-VANT-QM7RD)

`docs/security/known-gaps.md` states "unpinned mesh peers are accepted in auto mode", and `vant doctor --security`'s only relation to it was `known-gaps-page` - a row that COUNTS the page's table rows. So an operator running a real mesh had nothing telling them the door they run accepts a peer whose key nobody pinned.

- New check `crew-signatures` (high): `required` is a pass; `auto` with registered peers is a warn naming the count and the fix; `auto` with no peers is a pass that still states the mesh posture (a fresh install must not be told it is exposed); `legacy` is a warn because no ed25519 signature is checked at all; an unreadable or unrecognised posture is `unknown`, never a pass.
- The facts come from `crewBus.status().signatures` (or the env knob) and the node registry's canonical peer list.
- Pins: `tests/doctor-security.test.js` C1-C5 (the strict pass, the peer warn, the fresh-install control, the legacy window, the unknown shapes), plus D1/D16/D21 moved to the 12-check catalogue.
- Docs: the check table and the known-gaps row now name the row.

## [0.8.6] - the lockout the operator could not see

### Round 349: a block was a count, not a name (T1071-VANT-GX4PR)

Rounds 344-347 made the brute-force lockout real, named it on both doors and gave it an escape hatch (`vant vaf unblock <ip>`). The operator's own view was still missing: `vaf.getStatus().state.blockedIPs` is a COUNT, and `vant health` - the first stop - carried no row at all, so a pod refusing its own dashboard could only be diagnosed from the refusals.

- `vaf.blockedList()` answers the live blocks as data (`ip`, `until`, `reason`, `secondsLeft`), dropping expired rows the way `isBlocked` does.
- `vant vaf blocked` lists them (address, wait, reason, and the lift command); `vant health` gains a `vaf-blocks` row - `warn` naming the address and the wait (a deliberate lockout is not a broken install), `ok` with none, `unknown` when the store cannot be read - and the deep probe (`/health?deep=1`, the bot) carries the same row.
- `docs/operations/health.md` names the row and `docs/reference/cli.md` the verb.
- Pins: `tests/vaf-block-visibility.test.js` (4) - the data, the report row (warn and its `ok` control), the deep probe, and the CLI in a real child process. L2 and L4 fail against the pre-fix tree (verified by reverting only the enforcement seam).

## [0.8.6] - the middleware believed the client about who it was

### Round 348: a spoofed header chose the client identity (T1070-VANT-2QPWE)

`lib/vaf.js` resolved the client from `x-forwarded-for` FIRST, so on any deployment that did not strip the header a caller could mint a fresh rate-limit bucket per request (the budget bounded nothing) and aim a block at a third party's address. The MCP door's limiter had learned this in round 20 and opted in explicitly (`VANT_MCP_TRUST_PROXY`); the embedded middleware never did, and the two surfaces had two answers to one question.

- `vaf.getClientAddress(req)` is now the ONE decision: the SOCKET peer unless the deployment opts into a trusted proxy (`VANT_TRUST_PROXY=1`, with `VANT_MCP_TRUST_PROXY` kept as its alias so existing deployments keep their behaviour). `lib/mcp.js`'s limiter calls the same helper, so the surfaces cannot drift.
- `docs/runtime/mcp.md` claimed the door was "not wired to the `Auth` lockout" - false since round 344 - and now states the block, the 403 and `vant vaf unblock <ip>`.
- Pins: `tests/proxy-trust-address.test.js` (6) - a spoofed header is ignored, a block on the socket address still refuses the REAL middleware, the opt-in trusts the left-most hop, the alias works, the limiter asks the shared helper, and the page tells the truth. `tests/vaf-blocked-contract.test.js` names its address on the socket (its fixture used the header, which is the mechanism this round removed).
- Found while wiring it: `V` was not in scope inside the door's limiter (`require('./vaf')` lives in another function), so the first version threw `ReferenceError: V is not defined` on every rate-limited request and hung the door - caught by the neighbour batch, not by a pin.

## [0.8.6] - a refusal that cannot name its own escape hatch

### Round 347: the REST door's block answered a generic sentence (T1069-VANT-X2CXE)

Round 344 wired the lockout into both doors but only the MCP one was pinned. Pinning the REST door found the body half: the door answered `403 BLOCKED_IP` with the class fallback **"This operation is not permitted."** - the message carrying `(operator: vant vaf unblock <ip>)` never reached the wire, because `BLOCKED_IP` was a LITERAL (round 112: a literal falls back to its status sentence, a `CODES` entry gets its own).

- `BLOCKED_IP` joined `errors.CODES` and `DOOR_MESSAGES`: *"Too many failed authentication attempts from this address. The operator can lift the block with: `vant vaf unblock <ip>`"*. The status stays 403 in both the code table and the literal map, and `docs/reference/errors.{md,json}` + the dashboard's `error-status.ts` are regenerated.
- `docs/reference/cli.md` names the `unblock` verb, and the MCP door's raw body still carries the concrete address.
- Pins: `tests/brute-force-lockout.test.js` now 12/12 - R1 drives the REAL REST door (`Server` with `authRequired`, eight wrong keys, then the correct key -> `403 BLOCKED_IP` naming the escape), R2 is the keyless control. Round 344's suite pinned the MCP door only, which is how the generic body survived.

## [0.8.6] - the lockout that locked out the operator

### Round 346: the wall caught the lockout punishing the wrong callers (T1068-VANT-FQ54F)

Round 344 wired the brute-force lockout into the doors. The full wall then reddened three suites (`guest-policy`, `live-fire-regressions`, `operator-seat-capability`) with `BLOCKED_IP`, and the reason was the new gate counting callers that are not guesses:

- **A MISSING credential counted.** A keyless POST is a health probe, not an attempt; eight of them blocked the pod's own loopback address for five minutes (`live-fire-regressions`: "no key must 401, got 403").
- **An IDENTITY TOKEN counted.** The doors accept `vguest_` / `vopcap_` / `vant_` tokens in the same header and validate them on their own path, so a dashboard seat token in `x-api-key` counted as six wrong keys and blocked the operator's host (`guest-policy`, `operator-seat-capability`). Only a guess at the SHARED key counts now.
- **`clearBlocked` could not delete.** `_saveBlockedIPs` merges live peer blocks from disk, so the removal was read straight back and rewritten: `vant vaf unblock 127.0.0.1` printed "Unblocked" while the store still held the row. The save takes a `removed` tombstone set for that write.
- `vaf.clearBlocked(ip)` is the operator escape hatch, `vant vaf unblock <ip>` is the verb, and the `403 BLOCKED_IP` refusal NAMES it (a refusal whose escape exists only in the source is a dead end, round 85).

The pin grew to 10: B6 (a keyless request never counts), B8 (a disk-only peer block is lifted AND stays lifted), B9 (identity tokens never block), plus B7 (the block lifts and the correct key works again). The suite lifts every block it creates at BOTH ends - the store is the repo-root `.circuit-vaf.json`, shared by every suite in the wall, which is exactly how this round was found.

## [0.8.6] - a citation that does not resolve is a rumour

### Round 345: fifteen comments cited issues that never existed (T1067-VANT-K3PFY)

A code comment citing `vant#NNN` is a pointer to the decision record behind a change. Swept every reference in `lib/`, `bin/`, `tests/`, `scripts/` and `docs/` against the API: **211 distinct numbers, 15 of them phantom** (`#816`-`#830`, all cited by recent rounds that guessed instead of allocating). One was worse than phantom: `#815` was FREE when a comment cited it, and this session later took that number for an unrelated issue, so the pointer resolved to the **wrong** record.

- Every phantom reference now names the **task key** of the round that introduced it (`#816/#817` -> `T1023`, `#818` -> `T1024`, ... `#830` -> `T1037`), which is the durable decision record: the key resolves in `labs/TASKS.md` forever, and it cannot be taken by an unrelated issue later.
- `scripts/check-issue-refs.js` is the gate: OFFLINE it compares every reference against `labs/issue-refs.json` (195 verified numbers) and fails an unverified one AND a stale baseline entry; `--update` refreshes the baseline from the API and reports what does not resolve. `npm run lint:issue-refs`, wired into the `ci` job beside the surface census.

Pins: `tests/issue-refs.test.js` 4/4 - R2 is the discriminating one (a made-up number in a fixture tree fails and the finding names the file), R3 proves the baseline cannot rot, R4 refuses a truncated baseline. The pin builds its own phantom numbers at runtime so the gate does not flag the pin.

## [0.8.6] - the brute-force lockout nothing called

### Round 344: a lockout that was reported and never enforced (T1066-VANT-ATHPM)

`lib/auth.js` kept a durable per-identity lockout and `lib/vaf.js` kept a per-IP block with a five-minute penalty, both persisted, both pinned. **Neither was called by a door.** `lib/server.js` and `lib/mcp.js` asked `validateApiKey()` - a pure compare - once per request and moved on, so a wrong key was refused per-request and forgotten: an address could guess at wire speed forever, and `API.getAuthStatus().locked` reported a lockout that did not exist (`_lockedAt` was never assigned by anything, so the window half of that expression could not be true and the counter half latched permanently).

Measured before: `VANT_MCP_REQUIRE_KEY=true`, eight wrong keys, then the CORRECT key -> `200`, with `vaf.isBlocked(ip).blocked === false` and the auth lockout ledger empty.

- `Auth.validateAttempt(apiKey, identifier)` is the seam the doors ask: the block is checked BEFORE the compare (a blocked address learns nothing from guessing right), a refusal is counted on the ledger `recordFailedAttempt` already keeps, and no identifier means no counting - every single-argument caller is unchanged.
- `lib/server.js` (REST) and `lib/mcp.js` (the events tap and `/mcp/exec`) pass the client address and answer `403 BLOCKED_IP` with `Retry-After` once the block lands.
- `API.authenticate` now ENFORCES its lockout (`locked_out` with `retryAfterSeconds`), and the window expires: `getAuthStatus().locked` is one expression that self-heals, and a good key clears the counter. `lockoutDuration: 0` is "no window" (presence-checked, not `||`), and `maxAuthFailures: 0` still locks on the first refusal.

Pins: `tests/brute-force-lockout.test.js` 6/6 - B1/B3/B3b/B4 fail against the pre-fix tree (B1 with "not a function", B3 with "the correct key was ACCEPTED during a lockout", B4 with "the flood was never blocked"), B2/B5 are the controls that hold both ways (the pure compare is unchanged; one failure does not over-lock).

## [0.8.6] - the frame reads as clearly as the text

### Round 357: dashboard accessibility and frame polish

- **Help markers:** `Help` now keeps the label or control it explains and places a separate `?` button next to it. A button or select is no longer nested inside a `role="button"` wrapper. The marker has a full help label and keeps hover, focus, and touch behavior.
- **Contrast:** light and dark tokens now keep body copy at WCAG AAA (7:1) and accent, status, and control colors at WCAG AA (4.5:1). The light theme accent and moss colors no longer fail AA.
- **Motion:** `prefers-reduced-motion: reduce` stops animations, transitions, and smooth scrolling.
- **Focus and landmarks:** the focus trap skips controls inside `aria-hidden`, `hidden`, `inert`, and disabled fieldsets. The signed-out lander now carries the skip link and `main` anchor.
- **Progress and palette:** progress bars carry a label, min/max, and value text. Command palette results expose the active option, announce it, and scroll it into view.
- **Theme:** the system theme now follows operating-system theme changes while the page is open. Native controls and scrollbars follow each theme through `color-scheme`.
- **Status regions:** the session probe, token-save note, and sign-in errors now announce as status and alert regions.
- Pins: `web/dashboard/test/dashboard-a11y.test.tsx`.

## [0.8.6] - anonymous refusals cannot write, and local hosts do not hop

### Round 356: the ledger stays bounded, saves are gated, and local hosts do not hop

Round 355 left five edge gaps from the live verification: anonymous callers could write unbounded ledger rows, saves lacked budgets, and a hop could name a local host.

- **Pre-auth ledger rows:** `functions/lib/bridge.ts` `forward()` spends the per-client-IP budget before any refusal ledger write. A pre-auth `bridge.refused` row (origin missing or breaker open) is written only when the request carried an `Authorization` credential, so anonymous callers write no rows and throttled callers write none.
- **Session delete:** `DELETE /api/auth/session` spends the `auth-session` scope before any store read. It destroys and records `auth.session.destroyed` only for a live session, so a random `bsess_` cookie writes no ledger row.
- **Save budgets:** `PUT` and `DELETE /api/lander` spend the `lander` scope and `PUT /api/dashboard-settings` spends the `dashboard-settings` scope before any store read, matching their GET gates.
- **Hop origin guard:** `relay.hop` refuses `localhost`, `*.localhost`, and single-label host names with `E_RELAY_BAD_ORIGIN` before any fetch. Public dotted names and public IP literals still pass.
- Pins: `web/dashboard/test/hardening-r356-edge.test.ts`.
- Docs: `docs/dashboard/enterprise.md`, `runbook-auth.md`, and `runbook-relay.md`.

## [0.8.6] - one law for tokens, bodies, seats, and saved answers

### Round 355: dashboard hardening across the edge, the profile, and the modules

A full audit of `web/dashboard` found about twenty smaller gaps that the Round 353 sweep left open. Each fix carries a pin that fails against the tree before it.

- **Edge tokens and session bind:** `functions/lib/bridge.ts` checks every token that can ride an Authorization header (printable non-space ASCII, at most 512 characters). A malformed `vg_session_<property>` cookie now means "no token", so the bridge answers 401 instead of throwing out of `Headers.set` as a 500. `POST` and `DELETE /api/session` spend the per-IP `session` scope before any store read or pod check.
- **Guest token proof:** `verifyGuestToken` now requires a real answer. A 200 must be a JSON object with `result` and no `error`. A 403 counts only for a JSON-RPC error with a safe `E_*` reasonCode (a plain `BLOCKED_IP` 403 is not proof). A 429 counts only for `reasonCode: "E_GUEST_THROTTLED"`.
- **Request body cap:** new `functions/lib/body.ts` gives every JSON route (request-otp, verify-otp, session bind, users set-status, lander PUT, dashboard-settings PUT, relay) one 1 MiB UTF-8 byte cap. A declared `Content-Length` over the cap is refused early. A streamed body is cancelled when it crosses the cap. The answer is 413 `E_BODY_TOO_LARGE`. Compliance evidence reads in `lib/compliance.ts` use the same streamed cap and cancel on overflow (`E_ADAPTER_RESPONSE_TOO_LARGE`).
- **Rate gates and headers:** `rateGate` accepts only a strict positive integer in `VANT_EDGE_RATE_PER_MIN`; `0`, a negative, and `Infinity` fall back to 120. Relay POSTs spend the `relay` scope. Lander and dashboard-settings saves spend `lander` and `dashboard-settings`. JSON answers and the manual session and verify responses carry `Cache-Control: no-store`.
- **Relay browser lane:** the browser lane refuses `relay.hop` with an ack carrying `E_RELAY_UNKNOWN_EVENT`. A hop makes the edge fetch another public origin, so it needs the signed relay lane. A hop fetch failure returns a fixed sentence instead of the fetch error text.
- **OTP, email, and disable:** a cooldown refusal answers 429 `E_OTP_COOLDOWN` with a `Retry-After` header and `retryAfterSeconds` naming the remaining wait. The Resend refusal names only the HTTP status, never the provider response body. Disabling an account records `sessionsInvalidBefore`; sessions minted at or before that cutoff stay dead when the account is active again.
- **Profile and direct-door law:** `src/lib/profile.ts` exports `isLocalPodHost`, `allowedPodEndpoint`, and `validateProfilePayload`. Every profile loader (device and PRF unlock) validates the decrypted payload. `fromHex` rejects non-hex text. `setPodEndpoint`, `readPodEndpoint`, and `mergeProfileBack` accept only an address the direct call will use. Onboarding, Settings, and `execDoorDirect` refuse a plain `http://` address outside a loopback or private-LAN host before any probe or token send.
- **UI race and shape guards:** a `/?tour=1` replay link is no longer rewritten to the remembered route (`routeToRestore` takes the query string). Brains search and the Guests roster use ticket guards so stale answers cannot land, and Refresh is disabled while a revoke is in flight or a load is showing. Carriers normalizers refuse bad shapes with `UNREADABLE_CARRIER_ANSWER` and require plain base64 PNG. Pairing refuses non-string values. Out-of-range timestamps read as missing.
- Pins: `web/dashboard/test/hardening-r355-edge.test.ts`, `hardening-r355-ui-core.test.ts`, `hardening-r355-modules-b.test.tsx`, plus extended `carriers-module.test.tsx`, `brains-notes.test.tsx`, and `guests-module.test.tsx`.
- Docs: `docs/dashboard/enterprise.md`, `runbook-auth.md`, `runbook-relay.md`, `runbook-connect.md`, and `web/dashboard/functions/README.md`.

## [0.8.6] - two dashboard edge notes closed

### Round 354: the pod's Retry-After crosses the bridge, and the session probe has a budget

- `web/dashboard/functions/lib/bridge.ts` `forward()` passes the upstream `Retry-After` header through on the response, so a pod 429 or 503 keeps the wait the pod itself named (the JSON body's `retryAfterSeconds` was already there; the header was dropped at the edge).
- `GET /api/auth/session` now spends the edge rate budget in its own `auth-session` scope before any store read. A `bsess_`-shaped random cookie could cost one KV read per request with no limit; a spent budget answers 429 `E_EDGE_THROTTLED` with `retryAfterSeconds` and `Retry-After`. The separate scope keeps session polling from eating the sign-in (`auth`) budget.
- Pins: `web/dashboard/test/bridge.test.ts` (Retry-After pass-through plus a control that adds none when the pod sent none); `web/dashboard/test/hardening-auth-session-gate.test.ts` (the third call from one address is 429, another address keeps its budget, and a no-store request proves the gate runs first).
- Docs: `docs/dashboard/enterprise.md`, `runbook-auth.md`, `runbook-connect.md` and `web/dashboard/functions/README.md` name the `auth-session` scope and the passed-through `Retry-After`.

## [0.8.6] - the dashboard hardening sweep (two parallel audit waves)

### Round 353: defects found across the edge, auth, compliance and UI

Two parallel waves of audit passes walked the whole dashboard. Each fix below carries a pin that failed before the fix.

Edge, relay and bridge:
- `relay.hop` followed redirects: an allowed https origin could answer 3xx to an unchecked host (http, loopback, metadata). The hop now uses `redirect: "manual"` and answers a typed `E_RELAY_UPST` on any 3xx.
- Translated relay and browser-lane door calls shared one rate bucket (`local`) because the synthetic request carried no `CF-Connecting-IP`. It now carries `clientIp(context.request)` (spent at the edge; never sent to the pod).
- The 1 MiB relay body cap counted UTF-16 code units, not bytes. It now refuses a declared `Content-Length` over the cap and counts UTF-8 bytes.
- Edge refusals (`E_EDGE_THROTTLED`, `E_BRIDGE_BREAKER`, `E_BRIDGE_UNREACHABLE`, missing property origin) reached relay callers as "The pod did not accept the bridge call." They now name the edge cause (the code stays `E_RELAY_UPST`).
- `Authorization: bearer <tok>` (lowercase scheme) was dropped. `podTokenFor` now matches the scheme case-insensitively.
- The vendored relay contract `embeddedIpv4` missed IPv4-translated `::ffff:0:0/96` (URL form `::ffff:0:a9fe:a9fe`), so the hop guard judged cloud metadata public. The kit, both vendored copies and their pins are updated.
- Every API route now exports one `onRequest` dispatcher (`functions/lib/methods.ts`): a wrong method answers 405 JSON `E_METHOD_NOT_ALLOWED` with `Allow` instead of a 200 SPA HTML page (live: `GET /api/mcp/exec`) or an empty 405. Unknown `/api/*` paths answer 404 JSON `E_NOT_FOUND` from `functions/api/[[path]].ts`.
- `/api/audit` sends `Cache-Control: no-store`; `GET /api/auth/session` refuses an invalid `?p=` with 400 `E_BAD_PROPERTY`.

Auth, accounts and seats:
- A corrupt OTP code row (`{}` or no numeric `attempts`) crashed `verifyOtp` or turned the attempt budget into `NaN` (unlimited guesses). Invalid rows are deleted and answer `expired`.
- A session row without a `tokens` map passed `sessionFor` and 500'd `seatFor`. `sessionFor` now shape-gates the row (typed 401 instead).
- `providerStoreReady` checked three KV methods while `storeFor` needed four; both now call `kvBindingReady` (`get`, `put`, `delete`, `list`).
- A seat bind whose session ended during the pod verify round trip still answered `{ ok: true, bound: true }`; it now answers 401 `E_NO_SESSION`.
- Wrong methods on the six account routes fell through to the SPA; each route now exports `onRequest` with a typed 405.

Compliance and ledger:
- Returned pod refusals (HTTP 200 with `result.isError`, `result.ok: false`, or a guest response-cap `truncated` marker) were digested as `ok: true` evidence. They now fail closed with `E_ADAPTER_UPSTREAM_REFUSED` (code named, free text never echoed).
- A pod 401 on an evidence query now names the 401 and asks the operator to bind a seat again in Settings.
- Ledger `recent()` passed valid-JSON foreign rows (wrong shape, extra fields) into the audit inbox, and `recent(0)` returned every row. Rows are shape-gated and the cap normalized.

Frontend:
- `propertyHref` put `?p=` after the route hash (`/tools#x?p=work`), hiding the property; it now inserts before `#`, and the `ToolCall` "Open in Tools" link uses it.
- `events.ts` accepted any `scheme://` as a door endpoint (`javascript://` threw in `EventSource`); only `http(s)://` rides the door lane.
- The plain-http local-pod guard in `cruisePodWebhook` was a prefix match (`localhost.evil.example` passed); it now checks exact loopback and private-LAN host shapes.
- Door refusals lost `reasonCode`, `retryAfterSeconds` and `error.message`; bridge reply refusals passed `ms` as an HTTP status and no code; `routeExec` failed over and ran a tool a second time when a refusal arrived inside a sealed answer. All are fixed.
- `profile.ts` shape law: `tokens: null` crashed, arrays passed, `podEndpoint` accepted any scheme; `importProfile` now checks chain hops too. `profile-store.ts` no longer hangs on a synchronous `withDb` throw, resolves writes only on transaction commit, and refuses corrupt PRF bindings typed.
- `lilmd.ts`: markdown inside inline code became real markup (a link or image in backticks went live); code spans are now placeholders until the end.
- `state.ts`: `sanitizeChain` shape-gates persisted and restored chain hops; `AuthGate` `?p=` uses the one strict property rule; `seatRevision` in the tools query key refetches after a token or seat change.
- The chain page called a refused relay "Not a relay"; a `refused` state now names the reason. Settings endpoint cards no longer blame CORS or "no answer" for a non-JSON 200. The `work_assign` summary no longer shows a coded refusal as success. Traveler lineage no longer loops to a pod-supplied `maxSeq`. Live-board search strips control characters.
- Stale-answer guards: carriers share preview (edit and build tickets), traveler send card (edits clear the minted packet; read answers apply only to the id on screen), chat stored channel names re-validated with `parseChannelName`, objects and organizations load tickets.

Docs: `docs/dashboard/runbook-relay.md`, `enterprise.md`, `runbook-connect.md`, `runbook-auth.md` and `web/dashboard/functions/README.md` state the new rules. Pins: 15 new `web/dashboard/test/hardening-*.test.*` files plus additions to existing suites (dashboard: 130 files / 1141 tests); `tests/relay-parity.test.js` covers the re-vendored relay contract.

## [0.8.6] - the dashboard edge believed the caller's forwarded address

### Round 352: a spoofed X-Forwarded-For bought a fresh rate-limit bucket

`web/dashboard/functions/lib/bridge.ts` `clientIp` preferred `CF-Connecting-IP`, then fell back to the left-most `X-Forwarded-For` hop. On any host that does not overwrite the Cloudflare header, a caller could choose its own key for every rate gate on the edge (`auth`, `compliance-export`, `audit`, `users`, and the bridge forward), so the per-minute budget bounded nothing. Round 348/T1070 fixed the same class in the pod middleware: a forwarded header is a claim, not an identity.

- `clientIp` now reads only `CF-Connecting-IP` (set by Cloudflare on Pages requests) and falls back to `local`; `X-Forwarded-For` and `X-Real-IP` are never read.
- Pins: `web/dashboard/test/bridge.test.ts` checks the header precedence and that two requests with different spoofed `X-Forwarded-For` values share one bucket and get 429 on the second call.

## [0.8.6] - a pod 401 on the relay lane now names the missing credential

### Round 351: every pod refusal on the relay lane wore the same upstream code

A translated door call on the dashboard relay (`relay.call`, `relay.sync`, `relay.lost`, `relay.travel`, and the browser-lane `relay.ride`) reported every pod refusal as `E_RELAY_UPST`. A pod door 401 means the call carried no valid pod credential; callers could not tell that from an unreachable or broken pod. The browser-lane ride ack also hid the pod's ride answer behind the generic `answer` wrapper, so a paired browser could not read `rode` or a typed `E_RIDE_*` refusal at the top of `reply`.

- `web/kit/contracts/relay-contract.js` adds `CODES.POD_AUTH` (`E_RELAY_POD_AUTH`); the vendored copies and `.sha256` pins are regenerated.
- `web/dashboard/functions/api/r/relay.ts`: `forwardDoorCalls` returns the last upstream status, and `forwardRefusal` answers a pod 401 with `E_RELAY_POD_AUTH` and a message that names the 401 and asks for a guest or seat token (or a seat bound again in Settings). Other pod refusals keep `E_RELAY_UPST` and name the pod's own reason code when it sent one (for example `E_OPERATOR_TOOL_DENIED` or `E_GUEST_ADMIN`); the free-text message is never echoed. The hop path is unchanged. The browser-lane `relay.ride` ack lifts the pod's ride result (`ok`, `rode`, `ct`, or a typed `E_RIDE_*` refusal) to the top of `reply`.
- Docs: `docs/dashboard/runbook-relay.md` lists `E_RELAY_POD_AUTH` and narrows `E_RELAY_UPST`. `docs/dashboard/hobbyist.md` and `docs/dashboard/runbook-connect.md` state that `mcp.requireKey` does not block the direct `/mcp/tools` probe; it gates `/mcp/exec` and `/mcp/events`.
- Pins: `web/dashboard/test/relay-credential.test.ts` adds four cases (relay.call 401, a 503 control, relay.sync 401, a 403 with a reason code); `web/dashboard/test/edge-ride.test.ts` checks the flattened ride ack and a typed `E_RIDE_DECODE` refusal; `tests/live-fire-regressions.test.js` pins `GET /mcp/tools` as 200 with a tools array while `VANT_MCP_REQUIRE_KEY=true`.

## [0.8.6] - the dashboard stays a viewer, and packs list evidence instead of policy

### Round 343: read-only compliance adapters, declarative evidence packs, and the viewer contract (T1078-VANT-KXWGM)

The dashboard now has a server-side adapter boundary (ADR 0011) without becoming a policy engine:

- **Versioned contract.** `web/kit/contracts/adapter-contract.js` defines `vant-adapters/1`: one upstream endpoint (`/mcp/exec`), a fixed read-only tool allowlist, egress limits (8 queries, 64 KiB response cap, 8 second timeout, no retries), typed refusal codes, and a declarative pack validator. `scripts/vendor-relay-kit.js` vendors a byte-identical copy into `web/dashboard/functions/lib/adapter-contract.cjs` with `.sha256` pins, like the traveler contract.
- **Declarative packs.** `compliance-packs/public/iso27001-baseline/` maps three ISO/IEC 27001:2022 Annex A controls to four read-only evidence queries, all allowed on the operator seat that runs the dashboard export. It lives outside the crashtest `packs/` directory. `packstruct lint compliance-packs/ --deep` passes, the contract validator refuses functions, unknown fields, write tools, duplicate ids, and excess queries with `E_PACK_SHAPE`, and `compliance-packs/sync.mjs` writes the bundle plus its `.sha256` pin. Root scripts `compliance:lint` and `compliance:sync` run both.
- **Read-only routes.** `GET /api/compliance` lists installed packs and adapter capabilities without origins or tokens. `GET /api/compliance/export?pack=<id>&p=<property>` resolves the pod token and origin server-side, runs only allow-listed read-only tools, enforces the edge rate limit, the per-property breaker, and the egress caps, records `adapter.export` or `adapter.refused` in the ledger, and returns a self-attested export with a `sha256:` digest over canonical JSON and `Cache-Control: no-store`. Failures are typed refusals, and pod refusals include the pod's safe reason code (for example `E_GUEST_ADMIN`).
- **Viewer card and links.** The Connections module shows installed packs, their controls, the tools each uses, and an operator-seat export control; non-operator seats see why export is unavailable. VAF, QoS, and the footer link to the published `@creadev.org/security@0.3.5` and `@creadev.org/qos@0.3.5` workbenches, which the dashboard adapter also uses server-side.
- **Docs.** ADR 0011 records the boundary, the ADR index and nav count eleven records, and `docs/dashboard/modules.md` and `web/dashboard/functions/README.md` describe the routes and seat rules.

Pins: `web/dashboard/test/compliance.test.ts` (10) covers contract validation, pack/bundle parity, catalog, export digest, read-only calls, typed refusals, breaker, and rate limit; `web/dashboard/test/compliance-module.test.tsx` (3) covers the card states. Checks: dashboard typecheck, Vitest, production build, ADR/test gates, vendor and pack sync checks, packstruct lint, changelog parity, docs gates, and browser review of the Connections card and footer at desktop and mobile widths.
## [0.8.6] - the 0.8.6 launch: npm and Docker Hub on every front door

### Round 343: npm and Docker Hub first-class in install, onboarding, and release docs

The 0.8.6 release ships the package `vant-os` on npm and the image `dhaupin/vant` on Docker Hub, so every onboarding surface now leads with those two paths:

- **README, docs hub, Quick Start, Install, Setup, Agent Onboarding, Vibe Coding, DEPLOY.md**: install from npm with `npm install -g vant-os` and pin the container with `docker pull dhaupin/vant:0.8.6`. The source clone stays as the development path. Every page keeps the warning that the npm package named `vant` is an unrelated Vue UI library.
- **Home site**: the hero install block and the `/install` page show the npm path first, pin the Docker tag, and replace the old "no npm package" card with the right package name (`vant-os`).
- **Release docs**: the `v0.8.6` tag now names all three artefacts (npm package, GitHub release, Docker Hub image), adds the Docker Hub preconditions and the image verification step to the release page, and adds install and image smoke rows to the release checklist. The advanced release page points at the workflow-cut release instead of a manual draft.
- **Gates**: the home and fiction-signature checks still refuse a global install of the bare `vant` package (the unrelated Vue library) and allow the real `vant-os` package.

Docs gates green: `lint:docs`, `lint:changelog`, and the home build after the copy change.

## [0.8.6] - the wall's five reds: two were mine, three were stale exams

### Round 342: the wall goes green on a reused checkout (T1063-VANT-B5H8W, T1064-VANT-Y3N6P)

A full `node tests/run-all.js` after rounds 338-341 reported five red suites. Triage by re-running each one alone and on a worktree of the session base (`a7e2edd`) separated them cleanly:

| Suite | On the base | Cause |
|---|---|---|
| `capability-matrix` | green | **mine** - `bin/clean.js` lost 13 lines, so every `file:line` in the matrix moved |
| `cli-refusal-census` | green | **mine** - `clean.js` now refuses an unknown word, so its `POSITIONAL_FIRST` exemption was stale |
| `release-verify` | **red** | pre-existing: the package ships `docs/security/known-gaps.md`, the family verifier forbids `docs/` |
| `audit-round40-startverdict` | **red** | pre-existing: the pins assert pre-round-74 wording (`Health: WARNINGS`, `health=OK`) |
| `habitat-crossprocess` | green | residue: gate A counted EVERY workspace in the store, so four workspaces another suite left behind read as a failure |

The two code-adjacent repairs:
- `release.yml` and the battery now pass `--allowed 'docs/security/known-gaps.md'` - a full-file exemption, so the rest of `docs/` stays forbidden - and the workflow-binding pin grades the allowed list in both directions, so the rehearsal cannot certify a tarball the lane would refuse.
- gate A counts its OWN workspaces (`gate-a-*`) plus `default`, not the tree's total. A suite that counts global state fails on any reused checkout, which is the "the wall is not idempotent" class this tree has paid for before.

The two stale exams were trued to the property they defend (a verdict line that is not OK; a degraded line that names both steps, case-insensitively) rather than to the words that happened to be there when they were written.

## [0.8.6] - a destructive CLI that ignored a flag it did not know

### Round 341: `vant clean --ls` cleaned everything (T1062-VANT-R9F3X)

`vant clean` read its flag set with `args.includes(...)` and validated only its POSITIONAL target. Any unrecognised `-`-prefixed token was therefore ignored, and the run fell through to the default target - `all`:

```
vant clean --ls       -> cleaned everything (4 deletes: .cache.json, cache.json, .search-index.json, ...)
vant clean --dryrun   -> a REAL clean (the missing hyphen in --dry-run)
```

Measured with a preload that counts `FileStorage.write`/`delete` on the real CLI: **4 mutations** from a call the operator meant as a listing. Round 25 fixed this shape for unknown VERBS (`default:` fell out of a switch and exited 0); this is the other axis, and `vant erase` already refuses unknown flags with a typed `E_ERASE_FLAG`, so the vocabulary existed.

`bin/clean.js` now refuses any flag it does not know: stderr names the token, exit 2, and nothing is planned or deleted. Every documented flag still works, `-h`/`--help` still exits 0.

A static sweep of the other flag-reading bins found no second destructive default: `prune` previews without `--force`, `erase`/`mirror`/`backup`/`brain` refuse at the verb, and the two that ignore a stray flag (`islands-boot`, `resume`) perform no writes.

Pins: `tests/clean-unknown-flag.test.js` C1/C2 (measured mutations: pre-fix 4, post-fix 0), C3 the real-flag control, C4 the refusal names the token.

## [0.8.6] - a dry run that writes, and a gate that proved itself by mutating the tree

### Round 340: `vant s3 --dry-run` no longer writes (T1061-VANT-M4T7B)

`vant s3 --push --dry-run` printed `DRY RUN — no data will be transferred` and then created and deleted `models/.remote-cli-gate-probe` inside the local models tree, because the write gate proved itself by writing:

```js
await local.write('.remote-cli-gate-probe', 'gate');   // the "gate"
local.delete('.remote-cli-gate-probe');
```

Measured with a preload that counts `FileStorage.write`/`delete` on the real CLI: **writes=2** for `--push --dry-run` and **writes=2** for `--pull --dry-run`. Two consequences beyond the promise: a crash between the write and the delete leaves the probe file in the models root, and a tree whose root is read-only refuses a *dry run* it could have planned.

The gate is asked now (`gate.requireCapability('canWrite', { scope: 's3-<dir>' })`), which is the round-11 policy - the untouched stub allows with one advisory, a configured sandbox refuses typed - so nothing has to be written to find out. Both directions still refuse up front under a lock with the same named message and exit 1, which is what the probe was for.

Pins: `tests/s3-dryrun-truth.test.js` S1/S2 count the writes through the real CLI (pre-fix: 2 each), S3 is the locked-sandbox control (holds both ways), S4 asserts no probe residue.

## [0.8.6] - a machine-output request answered with prose and a success code

### Round 339: `--json` with no verb is a usage error (T1060-VANT-K8W2D)

A sweep of every routed verb whose bin advertises `--json` (29 routes, each run as `vant <verb> --json`) found three that answered with their usage banner on **stdout** and exit **0**:

```
vant export   --json  ->  "Vant Export - Provenance / Compliance Bundle ..."   rc=0
vant universe --json  ->  "Vant Universe - genesis snapshots ..."              rc=0
vant scenario --json  ->  "Vant Scenario - governance playbook ..."            rc=0
```

A script doing `vant universe --json | jq` parsed prose, and the exit status told it the request had succeeded - the round-186h class (a documented machine-readable mode that is not machine-readable) wearing a success code. Each of the three bins even documents the contract it broke, in its own banner: `Exit codes: 0 ok · 1 typed lib error (code on stderr) · 2 usage error`.

A `--json` request that cannot be honoured is now a usage error: the banner goes to **stderr** and the process exits **2**, so a parser sees an empty stream instead of prose. `-h`/`--help` and a bare invocation are still the help door (stdout, exit 0) - that convention is pinned by `cli-smoke` for every CLI and did not move.

Pins: `tests/cli-json-mode-truth.test.js` J1-J3 (all three bins refuse; `universe status --json` still answers JSON), J4 the help-door control, J5 a structural guard so a new `--json` bin cannot reintroduce the shape.

## [0.8.6] - the READ canon lived in two files, and the guest schema advertised its vocabulary twice

### Round 338: one vocabulary per concept (T1059-VANT-Q2P4N)

A mechanical hunt for string tables that exist in more than one place (fourteen candidates across `lib/`) found two that decide a verdict:

```
lib/rls.js     READ_OPS  (16 verbs)  -> which habitat MODE a word gets
lib/system.js  READ_OPS  (16 verbs)  -> whether a word is KNOWN at all
lib/mcp.js     guest_issue schema: enum ['observer','human','agent'] and ['high','medium','low','none']
lib/guests.js  ROLES, TRUST_LEVELS   -> what the door actually accepts
```

The two canons were identical the day this was written, which is the state that hides the next drift: a verb added to one and not the other makes `vant rls allow <verb>` and `vant system allow <verb>` disagree about the same word, and round 9 exists because a verdict surface that fails OPEN on an unclassified verb is not a gate. The schema enums were the same hazard in the other direction - a role added to `lib/guests.js` would be refused by the schema that advertises it.

`lib/op-vocab.js` now owns the canon (`READ_OPS`, `WRITE_OPS`, `classify`, `isRead`), both surfaces require it, and the `guest_issue` schema derives both enums from `guests.ROLES` / `guests.TRUST_LEVELS`. The two surfaces keep their DIFFERENT defaults on purpose - rls maps an unknown word to the stricter WRITE mode, system refuses it - and the pin grades both.

Pins: `tests/vocabulary-drift.test.js` V1-V6. Only V6 (the structural guard against a third copy) fails against the pre-fix tree, and the header says so: the rest are controls proving the unification moved no verdict.

## [0.8.6] - three copies of the credential table, three different sets, and no JWT in any of them

### Round 337: one credential table, three wires (T1058-VANT-J7M5V)

Three modules scan for credentials and each kept its own copy of the pattern table. Measured, before this round:

```
lib/egress-filter.js   7 shapes + the entropy heuristic   (what an outbound embed body passes)
scripts/scan-leaks.js  7 shapes                            (what a clone passes)
lib/stone-secrets.js   9 shapes                            (what a seal passes)
```

The drift ran both ways. The seal-time scan refused a provider key (`sk-...`), an npm token (`npm_...`) and a `Bearer` credential that the egress filter had **never learned**, so a prompt carrying one left for the provider unmasked while the same bytes would have refused a stone. And a **JWT was in none of the three**: its three dot-separated base64url segments are each under the entropy heuristic's 32-character floor, so `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.<sig>` passed every scanner in the tree - a log line, an embed request body and a stone alike.

The three tables now carry one set (with two documented exceptions: the entropy heuristic is an egress-only measurement, and `home-path` is a repo/egress concern rather than a stone's own brain), `jwt` was added to all three, and the parity pin is now bidirectional across all three files - the old pin only asked whether the scanner's ids existed in the egress table, which is why a shape the stone scan had refused for months could stay invisible on the wire.

Pins: `tests/egress-filter.test.js` E19 (three-way parity), E20 (a JWT is caught and masked by all three, and the entropy heuristic alone misses it), E21 (the three shapes the stone scan already knew reach the egress table). All three fail against the pre-fix tables.

## [0.8.6] - two validators let their own arguments switch them off

### Round 336: the legal lookup and the word-stacking threshold (T1057-VANT-9QT3C)

Both functions are public `lib/` exports with no in-tree caller, which is why neither defect had ever been exercised. Both are reachable by any library consumer, and by the model-output law any future tool that forwards a model's text to them is forwarding untrusted input.

`legal.getLegalText(section)` interpolated the section straight into a `RegExp`:

```
getLegalText('(')  ->  THREW SyntaxError: Invalid regular expression: ... Unterminated group
getLegalText('.*') ->  read as a wildcard
getLegalText('1')  ->  could return §10's text (the trailing [\s\w]* absorbed the next digit)
```

A lookup whose every other answer is a coded object threw a raw compiler error at its caller, and the prefix collision is the quieter half: a caller asking for one section could be handed another's text. The label is escaped now (it is data, never a pattern), bounded to 32 characters, refused `VALIDATION_FAILED` when it is not a non-empty string, and the heading is matched to the end of its own line so `§1` cannot match `§10` - and so the returned body is the section's, not a fragment of it.

`vaf.checkWordStacking(content, minRepeats)` interpolated the threshold into a quantifier, so a malformed value compiled into a pattern that cannot match:

```
checkWordStacking('docker docker docker', 'abc')  ->  {blocked:false}   // {NaN,}
checkWordStacking('docker docker docker', 0)      ->  {blocked:false}   // {-1,}
```

The validator answered "not blocked" for the exact input it exists to block, and no error was raised. The threshold is a floor now: a non-integer falls back to the documented default and a value below it cannot weaken the check.

Pins: `tests/validator-input-truth.test.js` L1-L5 (against a fixture LEGAL.md in a throwaway tree - the shipped document has no § headings) and V1-V2. Five fail against the pre-fix modules; L5 and V2 are the controls.

## [0.8.6] - `vant clean` accepted any word and reaped nothing, and the harness's residue was permanent

### Round 335: the clean target set and the scratch residue (T1056-VANT-4WZ8R)

`bin/clean.js` read `targets[0] || 'all'` and every branch tested `target === 'x'`, so a mistyped verb printed the banner, cleaned nothing and exited **0**:

```
vant clean frobnicate  ->  "Total cleaned: 0"  exit 0
```

That is the verdict-surface class the house already declared (a refusal must not answer 0) - `vant config`, `vant prune` and `vant bump` were each fixed for it; `clean` was the one door left. The target set is now a named list (`CLEAN_TARGETS`) and an unknown word exits **2** naming the valid set.

The same file gained the target nothing ever provided: `vant clean brains`. `tests/scratch-brain.js` and `tests/run-all.js` mint a brain per suite and reap it on exit, but a SIGKILLed suite, a killed CI job or a crashed single-suite run leaves the directory behind forever - **31 brain directories** measured under `models/private` in a working tree, none of them the operator's. The reaper keys on the `.vant-scratch` **marker** the harness writes and never on a name pattern (the brain-pin-safety law: `pin-*` could be a real brain), so a scratch-looking name without the mark survives; it also refuses the active brain and any brain the stack names, because reaping one would leave `models/state.json` pointing at a directory that no longer exists (#112's dangling-pointer law). `--dry-run` prints the plan and deletes nothing.

Pins: `tests/clean-brains.test.js` C1-C7 in a throwaway repo-shaped tree (bin + lib copied, `node_modules` symlinked, its own `models/`), so the host's brains are never in reach. Five fail against the pre-fix CLI; C2b/C3/C6 are the controls (an unmarked brain survives, a lookalike name survives, a preview deletes nothing).

## [0.8.6] - a guest seat was answered the host's brain inventory, and a read named the wrong brain

### Round 334: the guest seat's brain inventory (T1055-VANT-2KQ4M)

`brain_read` and `brain_load` resolve the **active** brain and nowhere else, so every other name on the install is inventory a guest cannot act on. Measured on the live door (a `human` guest token, `VANT_MCP_REQUIRE_KEY=true`) before this round:

```
brain_list   -> 31 names: every tenant, every mesh node, every scratch brain
brain_stack  -> ["vant"]                       (the operator's stack)
vant_health  -> brains:["vant"], byBrain:{vant:...}
brain_read   -> path: "models/private/<brain>/identity.md"
```

The #185 H5 rule - a roster is filtered per tenant - had been applied to agents and teams but never to the brain index itself. `_guestBrainView()` is now the one policy: a guest is answered the active brain (intersection for a directory listing, `self` for an answer whose subject is the guest's world, so a pinned brain outside the stack answers `[active]` rather than a misleading `[]`), `filtered: true` + `reason` say so, and `brain_read` withholds the host path (`pathWithheld: true`). The operator lane - a keyed request, stdio, the process itself - is untouched, which is what the dashboard's Brains page needs.

The same sweep found a second defect with no guest involved: `brain.read()` labelled its answer `brain: _currentBrain` - the **module-load pointer**, which ignores a `VANT_BRAIN` pin (round 195's law). Measured: `VANT_BRAIN=cap-probe` read `identity.md` from `cap-probe` and answered `brain: "vant"`; the `path` beside it was right, the name was not. The label now comes from the root actually read (`path.basename(root)`), so a pinned read names the brain it came from.

Pins: `tests/guest-brain-enumeration.test.js` G1-G8 - six fail against the pre-fix tree (G1 the 31-name answer, G3 the sibling name, G5 the operator stack, G6 the health roster, G7 the host path, G8 the wrong label), and G2/G4 are the controls that the filter is scoped to a guest (the operator key and the process lane keep the full roster).

## [0.8.6] - a string document came back as an empty one, and the door's fix was the only guard

### Round 333: `search.rerank` / `compress` / `refine` lost the text of a string row (T1054-VANT-BPXKQ)

Round 184 normalized the MCP door's `vant_rerank` `docs` argument, so the dashboard's one-document-per-line textarea worked. The **layer below the door** was never normalized, and `rerank` / `compress` / `refine` are on `lib/search.js`'s public exports list. Measured on the tree before this round:

```
search.rerank(['hello world'], 'hello')      -> [{0:'h',1:'e',...,10:'d', rerankScore:0}]
search.compress(['hello world'], 1000)       -> [{source:'unknown',trust:...}]   // TEXT GONE
search.refine(['hello world'], 'hello')      -> the rerank garbage, compressed
```

Two distinct failures, both silent: `{ ...mem }` spreads a string into numeric-key characters, and `searchTrust.annotate()` answers `{}` for a non-object - so `compress` returned a valid-looking **empty document** and reported no error. A second caller (a CLI, a skill, an in-process crew) got an answer that looked like a document and contained nothing.

`normalizeDocRow()` now sits at the one place every caller passes through: a string becomes `{ content }`, a non-string non-object becomes `{ content: String(x) }`, and an object row is returned untouched (compress's row identity is part of its contract). The door keeps its own normalization - this is the layer below it, per the round-120 law that a fix at one surface must be pinned at the layer under it.

Pins: `tests/rerank-doc-shape.test.js` S1-S5 fail against the pre-fix module (S2 is the worst: the text is gone), S6 is the control that object rows keep their identity and fields, S7 drives `mcp.call('vant_rerank')` so round 184's door half cannot regress. The class sweep (`...mem`/`...doc`/`...row` spreads over caller-supplied arrays) found no second site: the other spreads are internally-built records.

## [0.8.6] - the dependency wave moved three family cuts and the pin census caught it before a user did

### Round 332: the family pins, the SBOM and two prose censuses after eight dependency merges (T1053-VANT-JB8QR)

Eight dependabot PRs landed in one pass (root, `web/home`, `web/dashboard`, `web/relay`, the docs site, a workflow, the node image digest). `lint:deps` then refused the tree for a reason that is exactly its job: the root lock resolved **poststruct 1.6.0** while `FAMILY_PINS` still recorded 1.5.0. Measured against the locks rather than the manifests, three engines had moved a minor: poststruct 1.6.0, packstruct 1.1.5, monoforge 1.2.1.

A family pin lives in nine places and five of them drift (round 186's law). Trued here: `scripts/audit-deps.js` `FAMILY_PINS`, the two `pin` fields in `govstruct/compliance/vant.json`, four rows in `packs/README.md` (including the poststruct row, which still named **1.3.1** - three cuts stale), the `poststruct.config.js` header, and the `test.yml` step name. Dated wave entries keep their era wording.

Two generated artifacts moved with the lock and are the release lane's evidence, not bookkeeping: `.github/sbom/vant-os.cdx.json` (182 components, regenerated with `--out`, then `--check` green) and `NOTICE.md` (`gen:attributions`). The struct feeds were restamped (`--rows deps,packstruct`), and the packs row's own census was trued from 377 to **389** ids - a number in prose is a claim, and `packs:lint` is the measurement.

`#805` (typescript 5.8 -> 7.1.2) stays unmerged and is now ignored by dependabot: `@typescript-eslint` 8.x peers `typescript <6.1.0`, so the bump breaks the root TS lint lane before any code runs (the same conclusion round 399 reached; the ignore is what stops the weekly rebuild tax).

## [0.8.6] - a tool that cannot be hidden answered success, and two comments pinned a drifting count

### Round 331: `vant tools disable <core>` exited 0, and the catalog size lived in prose (T1052-VANT-NXCDQ)

`vant tools disable brain_read` printed `enabled=true exposed=true (core, cannot hide)` on **stdout** and exited **0**, so `vant tools disable <core> && deploy` was told the tool was hidden when a core tool is always exposed. `disableTool` now answers `refused: true, code: 'CONFLICT'` with the reason, and the CLI writes the refusal to stderr and exits 1 (the round-25 law: a CLI that refuses must not answer 0).

Two live source comments hard-coded the catalog size (`lib/mcp.js` "A fresh install registered 356 tools", `lib/server.js` "any of the 356 tools") while the surface measured **354** - the round-186l doc-lie class, in the module that owns the census. Both now point at `vant tools list` and name no number.

Pins: `tests/tool-tier-door.test.js` - T1 fails pre-fix (the refusal exited 0 and the tool stayed exposed), T4 fails pre-fix (the hard-coded count), T2 is the control that `--grant` is what exposes an admin tool and `disable` removes it, T3 grades the surface as a census (counts sum to total, total equals the row count, no duplicate names, no stray tier, nothing non-core exposed by default).

## [0.8.6] - the first command a new install was told to run was a guaranteed refusal

### Round 330: `vant start` advised `vant sync pull` on an install with nothing configured (T1051-VANT-QSWQQ)

`vant sync pull` needs BOTH halves - `GITHUB_REPO` in `config.ini` and `GITHUB_TOKEN` - and answers a refusal when either is absent. On a fresh install both are absent, and `vant start` printed `Run "vant sync pull" manually when ready` anyway, so the first command a new user was told to run could only refuse.

`lib/sync-readiness.js` is the one resolver now (`syncConfigured()` / `readIniConfig()`), and it is the DOOR's resolver, not a second opinion: the config layer never parses `config.ini` (it loads `vant.config.js` + the `VANT_*` env), so a check that asked it would answer `null` for a repo `vant sync pull` happily reads. `bin/sync.js` `loadConfig()` now calls the same module, with the door's own `CONFIG_PATH` override, so the advice and the door can never disagree. `bin/start.js` prints the sync advice only when it is ready, and otherwise names the missing halves and where they live.

Pins: `tests/sync-readiness.test.js` - R3 fails against the pre-fix bin (start advised a refusal), R4 is the control that a configured install keeps the advice, R1/R2 grade the resolver (both halves named; a commented ini key is not a value).

## [0.8.6] - a typo became a durable record, because a flag was accepted as a value

### Round 329: `--anything` was taken as the positional value by 30 bins (T1050)

`vant registry register --not-a-flag` registered a member literally named `--not-a-flag`; `vant theme set --x` persisted `{"--x":true}`; `vant succession log --x` logged a succession row; `vant habitat init --x` created a workspace with that name; `vant leisure want --x` held a want; `vant consensus propose --x` opened a topic; `vant citations add --x` recorded a citation; `vant metrics inc --x` incremented a counter. A sweep over every verb each bin's own usage block names found **58 runs** that consumed a flag as a value, and the writing ones turned a typo into durable garbage.

`lib/cli-args.js` is the one rule now (`positionals` / `at` / `flagValue` / `isFlag`): a token that starts with `-` is a flag, never a value - the round-186l law ("build the positional list by filtering flags, never by index"), made mechanical. Thirty bins were rewired: registry, sandbox, succession, telegram, theme, stream, rate, trust, notices, citations, escrow, habitat, consensus, leisure, memory, metrics, msg, event, auth, secret, tempo, governance, horcrux, canvas, geometry, lineage, brain. Free-text arguments (`leisure want`, `tempo pace`, `msg post`, `consensus propose`) now join the positionals, so a flag cannot ride into the sentence either.

Deliberately unchanged: the read-only doors (`onboard search`, `context cache`, `legal check`, `error explain`, `keys show`, `network ping`, `format parse`, `transform gather`). A search query or a cache key that looks like a flag is a legitimate string; the defect is a value that lands in a RECORD.

Pins: `tests/cli-flag-not-value.test.js` - F1 drives the twelve write doors in a symlinked fixture and fails if any echoes the flag back (pre-fix it names every one), F2 requires each to ask the shared helper, F3/F4 pin the classifier both ways (a lone `-` is stdin; `feat-x-1` and `v0.8.6` still pass).

## [0.8.6] - a machine mode that answered prose exactly when nothing was wrong

### Round 328: `vant audit-ledger --json` printed human text on an empty list (T1049)

The help documents `vant audit-ledger --json  # machine-readable list output`, and the CLI checked the empty case FIRST: with no rotated archives - a fresh install, or a tree a prune just cleaned - it printed `No audit archives (models/audit-rotate/ is empty or absent).` and exited 0. A consumer doing `JSON.parse` failed on the common case, and the failure looked like the consumer's bug.

`--json` is now answered before the empty check, so the machine mode always emits `[]`. The sweep that found it (every bin that advertises `--json`, run in a fixture) also checked the sibling shape - a human print sitting ahead of the `--json` branch - and `era list`, `forum links` and `backup` already check `jsonOut` first, so this was the one inverted site.

Pin: `tests/audit-ledger-cli.test.js` gate B - the REAL CLI in a symlinked fixture whose cwd has no `models/audit-rotate` (with archives present the old code emitted JSON too, so a pin on this tree could not discriminate; the empty fixture is the case that broke).

## [0.8.6] - the fresh-install notice printed twice and never went away

### Round 327: nothing on the boot path ever created `models/state.json` (T1048)

On a fresh install, every command printed:

```
[brain] state.json missing (fresh install) — starting with defaults (models/state.json will be created on first save)
```

**twice**, and it never stopped: `vant start` - the command whose whole job is to bring the install up - recorded no state, so the next command said it again, forever. Measured on the packed artifact: two lines per command, `models/state.json` still absent after `init --yes` + `start`.

- **Boot now records the brain it booted.** `bin/start.js` persists `models/state.json` once the boot is ready - only when there is no file to clobber, and never under a `VANT_BRAIN` pin (the pin is the machine channel, not a fact about the install). Boot is the command that owns the baseline (round 397's law); it prints `[Start] Recorded the active brain in models/state.json (fresh install).`
- **The advisory is once per process AND once per command.** The loader runs more than once per process (round-397 latch), and the dispatcher prints it before spawning the child that prints it again, so one command read as two problems - `VANT_FRESH_STATE_QUIET` in the dispatcher's `CHILD_ENV` closes the cross-process half.
- The latch flag had to be declared with the module's top-level state: `let` further down the file is in the temporal dead zone when the loader runs, and the first cut answered `Cannot access '_freshInstallNoticed' before initialization` - which the health probe surfaced as `⚠ check could not answer` (UNKNOWN), exactly as designed.

Measured after, on the artifact: one line on a fresh brain, zero after `vant start`, `models/state.json` present.

Pins: `tests/fresh-state-record.test.js` N1/N2/N4 (3 of 4 fail against the pre-fix tree; N3 is the control that a pinned boot records nothing).

## [0.8.6] - an installed pod could not read its own known-gaps page

### Round 326: `vant doctor` exited 2 on a healthy tarball install (T1047)

Packed the artifact, installed it into an empty dir, ran `vant init --yes` then `vant doctor`: `status=UNKNOWN` and **exit 2**. The one unknown was `known-gaps-page` - "docs/security/known-gaps.md was not readable" - for two independent reasons, both in the install posture:

- **The tarball did not ship the page.** `files` carried `index.js`, `NOTICE.md`, `bin/`, `lib/`; the page lives under `docs/`, so a tarball-installed pod had nothing to read. It ships now (one file, ~10 KB): the gap statement belongs where the code is installed, which is what the check exists to guarantee.
- **The probe resolved the page from `cwd`, not from the package.** Even shipped, it read `<operator cwd>/docs/...` - an app directory has no `docs/`. It resolves from the package root first (`path.resolve(__dirname,'..')`) and falls back to `cwd`, so a checkout and a copied tree keep working.

Measured on the real tarball after both: `status=WARN ok=6 warn=5 fail=0 unknown=0`, `✓ known-gaps-page 12 known gaps are stated`, exit 0.

Pins: `tests/package-integrity.test.js` (the tarball ships `docs/security/known-gaps.md`) and `tests/doctor-security.test.js` D11 (the page resolves from the package root when `cwd` has no `docs/` - fails against the cwd-only probe).

## [0.8.6] - the first-user battery failed on installs that are not checkouts, and on any brain holding keys

### Round 325: `vant qc` counted "cannot run here" as "broken", twice (T1046)

`vant qc` is the battery a new user is told to run first. Walked on a tree that is not a checkout and on a booted brain, it reported failures for checks it could never have run:

- **`sync --status` failed on every tarball-installed `vant-os`.** The check drives a git-backed surface, and the packed artifact has no `.git`, so the battery said "1 failed" on installs where nothing was wrong. A check that cannot run is now a SKIP with a named reason - counted, printed in the summary (`8 passed, 0 failed, 1 skipped`) and in `--json` (`skipped`/`skips[]`), and it names the consequence (`vant sync` will refuse in this install). A skip is never a silent pass: the exit code stays 0 only because nothing failed.
- **`horcrux: create → inspect` failed on every booted brain.** The stone was minted unscoped, which round 202 correctly refuses in a multi-brain tree, and the seal-time credential scan (round 299) correctly refuses a brain holding `state/agent-keys.json`. The battery now names the active brain (`--brains <active>`) and declares `--allow-secrets` - the same private lane `lib/backup.js` and `bin/snapshot.js` declare, for a throwaway stone in a temp path the battery deletes.
- **The skip lane needed the right fixture to prove it**: node resolves a symlinked `bin/qc.js` back to the real checkout, so a "non-git install" fixture graded the git tree and reported a false green. The pin runs with `--preserve-symlinks --preserve-symlinks-main`.

Pins: `tests/qc-cli-contracts.test.js` - a non-git install exits 0 with exactly one skip whose reason names git, and a real checkout still RUNS the sync check (so the skip cannot mask it).

## [0.8.6] - two verdicts for one check, and a FAIL every fresh install printed

### Round 324: `vant start` said OK over a WARN, and `vant doctor` failed a placeholder (T1045)

Walked the first five minutes as a stranger again (`vant init --yes` -> `vant start` -> `vant doctor` in a fresh copy). Two lies, both on the first commands a new user runs.

- **`vant start` printed `[Start] Health: OK` on the line under `⚠ Health: WARN — backup, sandbox`.** It read the exit code (`healthCode === 0 ? 'OK'`), and a WARN is exit 0 by design (round 74), so the two lines disagreed about the same check - and `Ready!` followed. Start now CAPTURES health's output while streaming it and repeats the verdict health actually reached (`lib/health-verdict.js parseVerdictLine`), plus a line naming `--strict` for operators who want warnings fatal. The exit code still decides readiness: a warn must not read as broken, but no line may CALL it OK.
- **`vant doctor` exited 1 on every fresh install**: `secret-file-permissions` graded `config.ini` as "holds a secret" because the file carries `GITHUB_TOKEN=${GITHUB_TOKEN}` - an INTERPOLATION PLACEHOLDER, which is exactly what `config.example.ini` ships and `vant init` copies. A FAIL that is always there trains the operator to ignore the check, and its remedy (`chmod 600`) pointed at a file holding nothing. A pure `${VAR}` / `$VAR` / `<placeholder>` value is no longer a secret; a real value on the same file still is. Measured after: a fresh tree answers `status=WARN ok=6 warn=5 fail=0` and exit 0.

Pins: `tests/health-report.test.js` V1 (the parser reads all four verdicts out of the rendered report, ANSI and glyph prefix included) and V2 (start parses it and no line derives `OK` from the exit code, and every later line names `healthVerdict`); `tests/doctor-security.test.js` D9 (a placeholder is not a secret), D9b/D9c (controls: a real value still is, and a placeholder does not hide a real value on another line) and D10 (a fresh-init-shaped tree - 0600 `.env`, 0644 placeholder-only `config.ini` - grades `ok`). D9 and D10 fail against the old probe (verified by aliasing `_hasSecretValue` back to the old regex).

## [0.8.6] - an outage is not an absence (the remote brain, half two)

### Round 323: a remote brain that is DOWN no longer reads as an empty brain (T1044)

Round 322 made the loopback door reachable. This round closes the half that made it dangerous: `_fetchRemote` folded every failure into `null`, so in `mode:'remote'` an unreachable remote was indistinguishable from "this brain has no such document" - and a boot against a dead remote proceeded with an empty brain. #814 had gone half way (it emitted `brain:remote:failed`) but the caller still could not tell.

- A 404/410 stays an **absence** (`null`): the remote answered, and the document is not there.
- Anything else is an **outage** and now THROWS `BRAIN_REMOTE_UNREACHABLE` (`retryable: true`, `details {url, status, cause}`) after emitting the same event. The status is **424 Failed Dependency** - "this request failed because the upstream it depends on did" - which keeps the reason on the wire; a 5xx body is generic by design and would erase the one fact the caller needs.
- The change is scoped to `mode:'remote'`. Dual/private/public keep the total `null` contract, because there the remote is not the source; pinned as a control (R4).

Pins: `tests/brain-remote-fetch-authority.test.js` R1 (a 500 throws the typed refusal, retryable, with the upstream status and cause) and R5 (the real path's cause is a `NETWORK_*` code, i.e. the wall ran) were REWRITTEN - they used to pin the null, which is the defect (the "a pin can assert a defect" law). `tests/brain-remote-loopback.test.js` gains R4 (dual mode stays total) and R2 now uses `127.0.0.1.nip.io`, a name that RESOLVES to loopback but is not a literal: the DNS-rebinding guard must refuse it, which is the exact boundary the literal-only opt-in draws.

## [0.8.6] - the remote brain that could never answer, on the one door it was built for

### Round 322: remote-mode reads refused the loopback door and called it an absence (T1043)

`crashtest (4/4)` failed with `vant-brain/brain-remote-watch-cache-laws`: "the remote-mode load answered `{"content":false,"source":null}`". Measured directly: `brain.setRemoteURL('http://127.0.0.1:<port>/')` + `setMode('remote')` + `load('x')` answered **null**, with no error anywhere the caller could see.

The cause is the SSRF wall doing its job: `_fetchRemote` goes through `lib/network.fetchJson`, whose DOMAIN check refuses every loopback origin - so the remote tunnel was unreachable for exactly the case it exists for in a dev install, a local remote. `_fetchRemote` then swallowed the refusal into `null` (it emits `brain:remote:failed`, but the read is an absence to the caller).

- The domain check is now skipped for a **literal** loopback host only - `127.0.0.0/8`, `::1`, `localhost` - because the URL is the operator's own trust decision and a loopback door is the documented dev/test case. A name that merely LOOKS loopback (`127.0.0.1.evil.example`) keeps the wall, and the internal-IP wall (metadata, private ranges) is never opted out of.
- Measured after: `{content:'REMOTE-CENSUS-PAYLOAD', source:'remote'}`; the crashtest row is REFUSED (it was the last "unknown finding" outside the whitelist on shard 4/4).

Pins: `tests/brain-remote-loopback.test.js` R1 (the literal door serves real content), R2 (a look-alike hostname keeps the wall and nothing is fetched), R3 (the capability gate still runs first - `canNetwork:false` means no read AND no request). R1 fails against the pre-fix `lib/brain.js` (`loopback remote answered null`); R2/R3 hold both ways by design.

Census knock-ons of the same change, restamped in place: `labs/capability-matrix.md` (the `lib/brain.js` line numbers moved - `node scripts/capability-matrix.js`) and `tests/timeout-budget.test.js` T14 (the loopback door writes the same `REMOTE_FETCH_TIMEOUT_MS` in a second options object, 116 -> 117; neither site nests under an envelope, so the one named gap is unchanged).

Left open, named: `_fetchRemote` still reports a failed remote as an ABSENCE. A configured remote that cannot be reached is an outage, and `mode:'remote'` should say so with a typed retryable refusal rather than `null` - that changes the remote-mode API surface, so it needs its own pass.

## [0.8.6] - the suite that graded nothing, for as long as anyone could tell

### Round 321: `export-bundle` ran ZERO assertions and exited 0 (T1042)

`sweep (2)` failed with the wall's backstop line - "self-reported zero tests (exit 0) - an empty pin is not a pass" - and the suite it named had never run a single assertion. `ok()` only QUEUED a pin; `async function _drain()` existed to run the queue and was never called, so the summary printed `0 passed, 0 failed` and `process.exit(0)` agreed with it. Four defects had accumulated behind that silence:

- the pins assigned an undeclared `bundle`, which `'use strict'` refuses with a `ReferenceError`;
- the chain-count assertion said 5 entries while the tree has 4 (the chain covers the DATA files; `content-manifest.json` is the chain itself) - it is now derived from `r.files.length - 1`;
- the "missing password refuses" pin deleted the bundle that the six U5.2 tamper pins then needed, so they all failed `E_BUNDLE_ABSENT` (a refusal pin must put back what it removed);
- nothing else noticed, because the only receipt was the runner's backstop.

`node tests/export-bundle.test.js`: **11 passed, 0 failed** (was 0/0). The library was correct the whole time - the exam was not being sat.

`tests/suite-grade.test.js` gains G5, a structural census over `tests/`: a suite that declares `_drain` must call it (a call count, not a definition), with the census file itself exempt because its own prose names the helper. Five sibling suites that use the same queue pattern were checked and all drain.

## [0.8.6] - the stone that carried every brain, into a tracked file

### Round 320: a bare `vant snapshot` sealed the whole tree into a public, tracked stone (T1041)

`vant snapshot` with no `--brains` captured EVERY brain in the tree - its own summary line said "ALL minds + shared state (no filter)" - and filed the result under `models/public/<brain>/boot/`, the tracked OS template whose password sits in the filename. The smoke battery runs every bin, so a single `node tests/ci.js` on a developer's machine sealed 23 brains (memory, escrow books, 16 msg conversations) into a tracked file. It was found by shipping one: round 319's `git add -A` committed a stone that decoded to `Brains: 23`, and the stone already in the repo decodes to `Brains: 20` - the leak predates this round.

A stone filed under brain B now CONTAINS brain B, which is the rule `--brain X implies --brains X` already stated, applied to the default. An unscoped capture is still available and still explicit: `--brains all`. The scope is printed on every run with that escape named.

Pins: `tests/snapshot-payload-scope.test.js` (3). S1 and S2 fail against the pre-fix bin (`the stone carries 25 brains`, `Payload scope: ALL minds + shared state`); S3 is the control that `--brains all` still captures everything.

**Residual, named not fixed:** the stone committed on 2026-12-03 (`axolotl-p_axolotl2026.svg`, `Brains: 20`, password in the filename) is still in the repo and in git history. Removing it is a history rewrite plus a decision about the shipped demo stone - the same class as the `models/private` history scrub (vant#768), and it needs the operator.

## [0.8.6] - the battery that was red on the tip, and the three reasons

### Round 319: `ci` and `ceiling` were red on every push (T1040)

Nobody had looked at the tip's CI in a while - PRs were bypassed - and `VANT CI` was failing four jobs. Three of the causes were one-line lies:

- **`bin/test-core.js` resolved `test/`, which wave 20 renamed.** `cff2a8c5` (vant#277) moved the repo-root `test/` to `tests/` and carried package.json, the workflow and the ignore files with it; this file kept `path.join(DIR, 'test')`. So `vant test full` found ZERO suites (a missing dir reads as "no tests") and `vant test` / `vant test core` joined their five named files against a directory that does not exist and reported all five as failures. The only receipt was the battery's `smoke:test-core` line, which read like five broken suites rather than one broken path.
- **`vant qc`'s config restore downgraded a credential file.** The janitor snapshots the brain `config.json`, writes round-trips into it and restores the bytes with `atomicWriteFile(file, content)` - no mode. `saveBrainConfig` pins that file 0600 because it can hold raw secrets; the restore recreated it 0644. Measured: the doctor/smoke advisories warning about a world-readable config WERE the battery's own restore, so re-running the battery kept the warning alive forever. A restore that loses the mode is not a restore.
- **The smoke grader identified a usage screen by the literal word "usage".** #827 narrowed it that way, so `compute`, `format` and `canvas` - which print `Available: run, eval, list, status` and exit 1 for a bare no-arg - were graded FAILURES. The screen is content, not vocabulary: the classifier now accepts `Available:`, `Options:` and `Use -h for help` (from either stream) **and refuses to call it usage when stderr carries a fault**, so a binary that throws with a verb list on stdout still fails. `doctor`, `sync`, `node` and `brain-unlock` exit non-zero for a POSTURE (no config, no `--mcp`, no password, findings to report) and are now named skips with their precondition, each measured.

`node tests/ci.js`: **676 passed, 0 failed, 6 skipped** (was 674/2, and 8 smoke failures before the classifier fix).

The residue sweep also named the mutex directory as a literal, which the lock audit reads as a SECOND lock-path formula (`bin/clean.js:348 builds a lock path outside lib/lock.js`). The name now comes from `lib/lock` (`LOCK_DIR`, which that module documents as "callers classify, never build") - and the comment cannot repeat the literal either, because the audit scans text.

Pins: `tests/ci-smoke-verdict.test.js` V7/V8/V9 (the verb-list screen, the fault that must still fail, every posture row naming a precondition), `tests/test-core-tests-path.test.js` (3; P1/P2 fail against the pre-fix bin), `tests/qc-cli-contracts.test.js` (the 0600 restore; fails against the pre-fix qc with `came back 0644`).

## [0.8.6] - the residue a crash leaves, and the sweep nobody owned

### Round 318: `vant clean tmp` sweeps stale atomic-write temps (T1039)

`lib/primitives.atomicWriteFile` is temp + fsync + rename and its own header says a crash can leave the temp behind: `.<basename>.<uuid>.tmp` beside the target. Nothing ever removed one. Round 317 found three in `docs/` - left by an interrupted `bin/docs-build.js` - and the only reason they went away was a test sweeping up after its own kill probe; on an operator's machine they would sit there until someone looked.

`vant clean tmp` now sweeps them: matched on the primitive's own shape (a v4 uuid between the dots, so a user's `.foo.tmp` is never touched), gated on `clean.tmpAgeHours` (a temp a LIVE write is holding right now is too fresh), never walking `node_modules`, `.git`, `dist`, `coverage`, `.agent_tmp` or `.locks`, and depth-bounded at six. `--dry-run` names every one it would remove.

Pins: `tests/clean-atomic-temps.test.js` (7) drives the REAL `bin/clean.js` in a copied tree (bin + lib + package.json, because a fixture without `package.json` cannot load the sandbox and the gate correctly fails closed). Three of the seven fail against the pre-fix bin - the ones that require an actual removal; the fresh-temp, non-matching-dotfile, `node_modules` and depth-bound pins are the over-reach controls.

## [0.8.6] - the pins that could not fail

### Round 317: seven suites whose async pins never ran, and the residue they spilled (T1037; vant#830)

The house pin runner is `function pin(name, fn) { try { fn(); pass(); } catch (e) { fail(e); } }`. Hand it an `async` body and `fn()` returns a promise the try/catch never sees: the pin reports SUCCESS whatever its assertions do, including when the awaited call rejects. A scanner over `tests/` found seven suites carrying that shape over two dozen async pins. Fixed by deferring `AsyncFunction` bodies into a queue and draining it in declaration order before the summary (concurrent execution would interleave shared spies and ledgers).

What the pins were hiding:
- `scenario-crew` had FIVE real failures behind the drop: a cost pin that named a crew which did not exist (so the crew gate answered first and the cost path was never reached), `_interior.spends()`/`refunds()` called as functions when the stub exposes arrays, and a drill pin that asserted through a `Module._load` monkey-patch because `lib/scenario.js` had no `agents` seam.
- `lib-status-table` L14 asserted `work_assign` answers `E_TASK_ABSENT`, but the payload/schema gate refuses first with `MCP_INPUT_INVALID` - the pin now classifies the live refusal through `statusForResult`, the helper a client uses, and requires a sub-500 status.
- `atomic-rewrite-class` D2b asserted that six SIGKILLs catch `writeFileSync` mid-write. That is a race, and it failed the first time it ever executed. It is an observation now, with the deterministic halves (D1, D2, W1) still asserted; D2 also sweeps the `.tmp` residue its own kill probe leaves in `docs/` (the primitive's documented crash residue, which had been accumulating in the tree).

Two real product defects fell out:
- `lib/scenario.js` coerced a non-string `task`/`crew` with `String(...)`, so a caller's `null` became the literal task "null" and passed validation. A non-string is now absent.
- `lib/scenario.js` hard-required `./agents` in two places while every sibling dependency came through `gates`; `gates.agents` is the seam now (default: the real module), which is what let the drill assert the leader without patching `Module._load`.

The class is gated: `tests/async-pin-runner.test.js` scans every suite for a sync runner handed an async body, self-tests its detector against an offender and a safe fixture, and proves end to end that a throwing async pin exits non-zero under the repaired runner shape and zero under the old one.

## [0.8.6] - a gate that could not deny, and a flag the vote path dropped

### Round 316: consensus's inert capability gate, and the vote-time registry option (T1036; vant#829)

`lib/consensus.js` carried a hardcoded `_capabilities` Set and three checks - `_checkCapability('create'|'vote'|'resolve')` - that refused with `E_SANDBOX`, a code naming a subsystem nobody consulted. Nothing could ever remove a member: `_revokeCapability` had no caller, and `_grantCapability(agentId, cap)` IGNORED its `agentId` (wiring it would have turned a per-agent grant into a global one). All three gates were constant true. A gate that cannot deny is worse than no gate: an auditor reads it and concludes voting can be frozen. Removed, with the eight gates that CAN deny named in its place (vaf, the rate limiter, `requireRegistry`, per-agent dedupe, the ledger cap, the scope gate, the resync quarantine, the deadline, and the caller's pipeline).

Two dead "CRYPTO: Encrypt ballot" stubs went with it. Ballots are SIGNED, not encrypted - the outcome is public by design (a tally has to be checkable) and the Ed25519 signature is what protects it. A dead helper named `_encryptBallot` is a confidentiality claim the product does not make.

The real finding in the same pass: `vote(topic, outcome, agent, { requireRegistry: true })` on a ledger created with `requireRegistry:false` was ACCEPTED. The ledger fixes the policy at create and the per-vote option was read nowhere, so the flag was a promise the code never kept. The option is now monotone - it can TIGHTEN the ledger's policy, never loosen it (a voter may not opt out of a strict ledger).

Pins: `tests/consensus-gate-truth.test.js` (G1-G7; G1, G2, G5 and G7 fail against the pre-fix module, G1b/G3/G4/G6 are controls). `tests/consensus-status-truth.test.js` C4 was retargeted from `capabilities` to `operations`, because there is no grant system to report.

## [0.8.6] - the status row that said "verified" over an unverified ballot

### Round 315: consensus reported its guarantees as literals (T1035; vant#828)

`consensus.getStatus()` answered `verified: true, crypto: true, qosEnforced: true`, and `getLayerStatus()` answered `middleware: { vaf: true, qos: true, sandbox: true }`. All constants:

- `verified` is a claim about the ballots in the ledgers, and the module MEASURES the opposite per tally - `tally()` counts `unverifiedBallots` (a ballot whose signature this node could not check), and the four-node mesh pilot recorded it at 1 on an honest pull. The row said "verified" over a ledger that recorded an unverified ballot.
- `middleware: {vaf, qos, sandbox}` claimed consensus runs three layers it does not run: `lib/pipeline.js` runs them for the CALLER, and a caller that skips the pipeline gets none of it. `getStatus().middleware` was the size of a hardcoded Set (always 5).

Now measured: `crypto` (agent-keys exports sign/verify), `qosEnforced` (qos exports the counter pair), `ballots`/`unverifiedBallots`/`verified` (counted across every ledger), `capabilities` as data, `middleware: 'caller-pipeline'`, and the design invariants (`dedupe: 'per-agent'`, `signatures: 'required'`) named as `design` so a fact of the design stops impersonating a measurement.

Pins: `tests/consensus-status-truth.test.js` (C1-C5; five of six fail against the pre-fix module - C4b masks `agent-keys` in a child and requires `crypto` to answer false, which a literal cannot do).

## [0.8.6] - the same truncation, on the two files whose loss cannot be undone

### Round 314: secret shares, the lock proof and brain notes (T1034; vant#827)

Round 313 fixed the atomic-rewrite class on the files whose truncation breaks a GATE. The sweep for the same shape found three more whose truncation breaks a THING YOU CANNOT RECOVER:

- `bin/key.js` wrote Shamir shares and `--generate` keys with `writeFileSync(..., { mode: 0o600 })`. A kill between the truncate and the write leaves a partial share, and a share that does not parse is a key nobody can ever reassemble - the other shares become worthless at the same instant.
- `bin/lock.js` wrote the ownership proof (`{agentId, token}`). A truncated record is a lease no later `vant lock` can verify, and the token is gone with it.
- `bin/node.js` wrote brain `.md` notes. A truncated note is lost memory, and the brain is the point of the product.

All three now write through `primitives.atomicWriteFile` with the same `0600` mode (the primitive creates the TEMP file with the mode it is given, so the secret never lands world-readable even for a moment - verified end to end: `vant key split --generate --out ...` leaves three `-rw-------` shares that parse).

`tests/atomic-rewrite-class.test.js` W1 is the census: nine named sites, each with the reason it must be atomic.

## [0.8.6] - a killed write truncated a tracked page (and the smoke battery that called that a pass)

### Round 313: in-place rewrites were not atomic, and a green smoke could not fail (T1033; vant#827)

Found while closing out the wall: `docs/reference/schema.md` was **0 bytes** in the working tree, and `check-docs-links` reported three broken `/vant/reference/schema` permalinks. The page was intact on the commit, and nobody edited it. `bin/docs-build.js` rewrote the eight frontmatter pages with `fs.writeFileSync` - which opens with `w` (TRUNCATING) and then writes - so a SIGKILL between the two empties the file, and an empty page has no frontmatter, so it has no permalink. The kill came from a harness deadline, not from an author.

Fixed at the class: `docs-build`, `bump` (package.json - an empty one is a parse error for every require and gate), `qc`'s janitor RESTORE of a config it modified, and `init`/`setup`'s `config.ini` all write through `primitives.atomicWriteFile` (hidden same-dir temp + fsync + rename), so a kill leaves the OLD bytes.

The second half of the same wall run was the smoke battery: it graded a non-zero self-exit as a passing USAGE SCREEN whenever the bin had printed something on stdout with a quiet stderr. `boot` (amnesia banner, exit 1 - a fresh tree has no boot source) and `qc` (the battery reporting the sandbox's own gaps, exit 1) both passed that way and could never have failed. The rule is now content-based (a usage screen says "usage" or mentions `--help`), and the two posture bins are named in `POSTURE_NONZERO` so they report as SKIPS with a reason instead of a silent pass. The verdict is a pure exported function (`classifySmokeExit`), so the pin grades the rule the battery applies.

Also trued: the threat model's `_executeTool` line anchor (round 312 moved `lib/mcp.js`).

Pins: `tests/atomic-rewrite-class.test.js` (D1 source shape, D2 the docs-specific kill sweep, D2b the mechanism - 16 MiB writes, six SIGKILLs: `writeFileSync` is caught partial, `atomicWriteFile` never is, W1 the class census) and `tests/ci-smoke-verdict.test.js` (V1-V6; V1 and V4 flip against the pre-fix rule).

## [0.8.6] - the rate-limit tool that answered the concurrency question

### Round 312: `qos_canProceed` advertised a check it never made (T1032; vant#826)

The tool declared `key` and `limit` and answered:

    return { allowed: _qos.canProceed(key, limit) };

`_qos` is the MODULE, and the module's `canProceed()` takes no arguments - it answers the protection-layer **concurrency** gate (`_activeCount < 3`). So every call, for every key and every limit, answered `{allowed: true}`, and `limit` was read by nothing. A client gating work on "the rate limit" was gated on nothing.

There is no process-wide per-client limiter to consult (each door owns one: the MCP door's fixed window, the dashboard edge's `rateGate`, a QoS instance a caller builds), so the tool now answers what IS process-wide and says where the rest lives: `{allowed, key, limit, concurrency:{active,max,allowed}, policy:{maxPerMinute,maxPerHour,windowMs}, note}`. The policy comes from the limiter that would enforce it (`getRateLimiterStatus().config`), so `vant config set qos.maxPerMinute 30` is visible in the answer.

Also removed: the private `_incrementActive`/`_decrementActive` duplicates in `lib/qos.js` (no callers - the exported anonymous pair is the protocol `lib/vant.js`, `lib/brain.js` and `lib/pipeline.js` use).

Pins: `tests/qos-canproceed-truth.test.js` (T1-T5; T1-T4 fail against the pre-fix handler, T5 is the schema control).

## [0.8.6] - fourteen doors put their refusal in the caller's pipe

### Round 311: the refusal sentence belongs on stderr (T1031; vant#825)

`vant registry frobnicate > out.json` wrote `Unknown action: frobnicate` **into `out.json`**. Fourteen bins answered a refusal on stdout: nine with `Unknown action:` (`brain-registry`, `branch`, `consciousness`, `memory`, `node-registry`, `recursion`, `registry`, `webhooks`, `zen`), five with `Unknown command:`/`Unknown subcommand:` (`horcrux`, `notices`, `onboard`, `resolution`, `succession`), plus `rerank` (`[Rerank] Missing query`), `sync` (missing `GITHUB_REPO`/`GITHUB_TOKEN`) and `boot` (the amnesia banner on a failed boot). All now write to **stderr**; the exit codes were already right (round 25/307).

The census grades the SENTENCE, not the stream convention: a usage screen for an invalid flag stays out of scope (75 of 145 bins print one on stdout - a house-wide question, recorded in AGENTS.md rather than churned), while `unknown action|command|subcommand`, `not configured` and `[<bin>] missing <x>` on stdout with a non-zero exit are findings. Pre-fix it names all fourteen.

## [0.8.6] - an unknown flag was a file name, a command name, and a stone

### Round 310: three doors consumed the flag as data (T1030; vant#824)

A typo'd option was not refused - it was USED. `vant compress --verbose x.md` answered `[Entropy] Compressing: --verbose` (it tried to compress a file by that name), `vant brain-unlock --passwrd x` answered `File not found: --passwrd` (a missing backup, not a missing letter), and `vant help --json` answered `No help entry for: vant --json` (a missing topic). Every one reads like the world is wrong rather than the command line.

All three now refuse the way the house refuses: `unknown option "<flag>"` on **stderr**, exit **2**, and the usage hint. `-h`/`--help` stay the successful requests.

The census that found them is derived, not listed: `tests/cli-refusal-census.test.js` already spawned every bin with an unknown word and `--help`; it now also spawns every bin with `--definitely-not-a-flag-xyz` and fails when the flag comes back in the output anywhere except inside a refusal that QUOTES it. Pre-fix it names `brain-unlock.js` and `compress.js`; the probe costs 2s on top of the 35s the suite already takes.

- `docs/reference/cli.md`'s exit-code section states the rule, so the next bin that takes a path as its first positional has the contract in front of it.

## [0.8.6] - the bounds census reaches zero, and both remaining caps refuse instead of forget

### Round 309: The journal window and the nonce tracker's cap (T1029; vant#823)

`scripts/scan-bounds.js` carried two KNOWN GAPS after round 304 closed the other seven. Both are now closed, and both are closed the same way: **a cap that REFUSES, never one that forgets**, because the two cheap fixes are fail-open.

- **`lib/encrypt.js` `_nonceUsage`** held one counter per `(key, pinned-salt)` pair and never evicted. A caller pinning a NEW salt per message grew the map without ever approaching the per-key budget. Evicting the oldest would be worse than the leak - a dropped counter reads as 0 on the next message, which is exactly the nonce reuse the budget exists to prevent - so past 4096 distinct pairs a NEW pair is refused `ENCRYPT_NONCE_TRACKING_FULL` (429, no `Retry-After`: waiting does not free a key). An already-tracked salt keeps working. `VANT_GCM_NONCE_TRACK_MAX` lets a suite prove the refusal without minting 4096 keys.
- **`lib/kernel.js` `_journal`** appended one entry per verb call for the process life, with `seq = length + 1`. Renumbering a compacted journal would give two different records the same `seq`, and `seq` is the record's identity (`basis.at`), so the journal is now a **window over a continuous sequence**: entries fall off the front, `_baseSeq` carries the count, and `census()` reports `entries` (ever appended, unchanged meaning), `window`, `dropped` and `firstSeq`. A `basis.at` that fell off the window is refused `E_NO_DATE` - a dated-in check must not accept a record it can no longer see.

Census after the round: **0 known gaps, 154 proved bounded, 23 reviewed bounded, 0 stale**. Pins: `tests/bounds-last-two.test.js` 6/6 (B1, B3, B4, B5, B6 fail pre-fix; B2 is the control that an existing salt keeps working), and `tests/bounds.test.js` now pins an empty gap list, so a new gap must be added deliberately.

## [0.8.6] - the library that printed into every CLI's data channel

### Round 308: `--json` that could not be parsed, and the module that broke it (T1028; vant#822)

**`vant tools list --json | jq .` failed on line 1.** `lib/compute.js` logged `[COMPUTE] Loaded connector: <lang>` for every connector **at module load, on stdout** - seven lines, on every CLI that loads compute - so the documented machine-readable mode emitted diagnostics before its JSON:

```
[COMPUTE] Loaded connector: go
...
{"tools":[...]}
```

This is the round-57 law ("stdout is the data channel; diagnostics go to stderr") with a library-shaped twist: the offender was not a bin, it was a module 129 others load, so no per-bin pin could see it. The load line is now behind `VANT_COMPUTE_VERBOSE=1` and goes to **stderr** (the connector list is observable through `list()` anyway); `vant tools list --json` parses again (33 KB).

The durable half is `tests/lib-stdout-purity.test.js`, and it grades MODULES with a set **derived from the tree**:

1. collect every `require('../lib/<x>')` in `bin/` - the modules a CLI actually loads (129 of them);
2. require them in ONE child process, marking progress on stderr;
3. any stdout byte is a finding, and the child must reach the last module (a probe that dies early cannot pass on a clean stdout).

It runs in 1.5s, and its control proves the detector: a fixture module that prints at load must be caught. Pre-fix it fails with exactly the `[COMPUTE] Loaded connector` bytes.

- `VANT_COMPUTE_VERBOSE` is registered in `PER_DOMAIN_ENV` (a new env read is an unknown knob until it is), and `lib/qos.js` reads its three `VANT_QOS_*` vars literally again - a dynamic `process.env[key]` made a real knob read as "declared but never read" to `env-inventory-truth`, which is the census working.

## [0.8.6] - two more doors answered success, and a self-test that could not run twice

### Round 307: The refusal-exit census, and a temp dir shared by every process (T1027; vant#821)

**Round 25 found eight doors that printed "Unknown action: <x>" and exited 0. It fixed the ten a hand-written list named - and two more bins carried the same shape, because a hand-written list is the defect.**

- `vant spawn frobnicate` and `vant branch frobnicate` printed a usage screen and exited **0**, so a script that typed the verb wrong read success. Both exit 2 now; `--help`/`-h`/`help`/bare still exit 0.
- `vant bot --help` exited **1**: the missing-token guard ran before the help check, so the one moment an operator asks how to run the bot (no token yet) was the moment the command reported failure. Help exits 0; a bare invocation still exits 1.
- `vant format-test` used a FIXED temp dir (`<repo>/.agent_tmp/format-test`), so two concurrent runs wrote, read and **deleted each other's fixtures**: measured 7 of 8 parallel runs exiting 1, 1 of 1 alone exiting 0. It is per-process now (`format-test-<pid>`), which is what the census needed to be able to grade it at all.

The durable half is `tests/cli-refusal-census.test.js`: it derives the door set from `bin/` (145 files), spawns every one twice at 8-way concurrency (~35s), and asserts

1. an unknown word that answers with a usage screen must NOT exit 0;
2. `--help` must exit 0 on every bin;
3. the bins whose first positional is a VALUE (19 of them: a query, a file, a brain name, the wizards) are named in a reviewed allowlist **with the reason**, and an entry that no longer needs its exemption fails.

Pre-fix the census names all four defects; post-fix it is green.

## [0.8.6] - a rate cap of zero meant sixty, and a config key nothing read

### Round 306: The limiter's zeros, and the scan that could not see them (T1026; vant#820)

**`lib/qos.js` resolved its three knobs with `(options && options.maxPerMinute) || envInt(process.env.VANT_QOS_MAX_PER_MINUTE, 60)`.** Three defects in one line, and a fourth in the scanner that was supposed to catch them:

- **An explicit `maxPerMinute: 0` became 60.** "Admit nothing" is the posture an operator reaches for during an incident, and it was the one value `||` could not express.
- **`envInt` itself refused 0** (`n > 0 ? n : d`, from audit R6-2's NaN hardening), so the env var could not express it either.
- **`qos.maxPerMinute` / `qos.maxPerHour` were registered, documented and never consulted.** `vant config set qos.maxPerMinute 30` answered `{status:'set', persisted:true}` and the limiter still admitted 60 - the round-186 "config fiction" class, in the module that decides whether a flood is admitted.
- **The zero-defaults scanner could not see it**: `Minute` is not a cue word, and `|| envInt(...)` is a CALL, which the regex (literals, booleans, identifiers) never matched.

The two kinds of zero are now separated, because only one of them is a posture:

| Knob | `0` means | Behaviour |
|---|---|---|
| `maxPerMinute`, `maxPerHour` | admit nothing | honoured (a freeze) |
| `windowMs` | a zero-length window, which matches no entry and therefore admits **everything** | refused, default kept |

Precedence is now option -> `config.get('qos.*')` (which resolves flag -> env -> persisted brain config) -> the env var -> the documented default, so the registered keys finally do something. `lib/recursion.js` had the same `||` shape: `check(op, 0)` ("no nesting at all") became the default depth, and `release` read a stored depth of 0 as "no entry" (`|| 1`).

- The scanner learned the rate family (`window`, `rate`, `depth`, `age`) and the **numeric-helper call form** (`|| envInt(...)`, `|| parseInt(...)`, `|| numOr(...)`), with the callee deciding: an arbitrary `|| makeThing()` stays out of scope. Three new pins prove both directions.
- Pins: `tests/knob-zero-and-config.test.js` 10/10 (Q1/Q2/Q3/Q5/Q8 fail pre-fix behaviourally; Q4/Q6/Q7/Q9/Q10 are controls, and Q4 says so - pre-fix a 0 window also answered 60000, for the wrong reason).

## [0.8.6] - the wall caught four ledgers the fast slice skipped

### Round 305: Four census rows that a library change owes (T1025; vant#819)

**Every one of these was a real gap in an earlier round of this session, found by running the six-shard wall instead of the suites I thought were affected.** The fast-slice habit (run the suites you touched) is right for behaviour and wrong for the tree-wide censuses, which read `lib/` and `bin/` whether or not you touched them.

- **`install-graph` G1**: `bin/build-test.js` requires `../run.js` behind an `existsSync` guard (vant#814 made the specifier literal so the model-authority scan could read it). `run.js` is a dev-only entry and is not packed, so the gate called it an undocumented absent require. It is a documented known-absent row now, with the reason: the guard is the public-release shape, and the literal is what makes the authority scan possible.
- **`data-flow-map` M1**: the map still described `lib/brain.js` as a bare `fetch` (vant#814 moved it onto `lib/network.fetchJson`) and listed TWO `lib/embedders/openai.js` rows for one call site. The brain row now names the walls that actually run, and the duplicate is merged.
- **`returned-refusal-census` R1**: `flushAudit()`'s failure answer carried `{ error }` with no `code` - an uncoded returned refusal, by the census's own rule. It answers `{ flushed: 0, ok: false, reason }`: a diagnostic verdict, not a refusal, and it no longer pretends to be one.
- **`bounds-closed` V1**: the pin's title said "200 failed attempts ...", which the wall's self-report backstop reads as `200 failed` and reported as a failing suite with exit 0. The title is rephrased, and the timing assertion is gone - a 100ms budget on a shared runner is a flake, so V1 grades the SHAPE now (exactly one coalesced write site, and `audit()` writes nothing).

- Pins: `tests/data-flow-map.test.js` 15/15, `tests/install-graph.test.js` 7/7, `tests/returned-refusal-census.test.js` 5/5, `tests/bounds-closed.test.js` 14/14.

## [0.8.6] - a login flood was quadratic, and two tables only ever grew

### Round 304: The bounds census finishes, seven gaps down to two (T1024; vant#818)

**Five of the seven remaining rows closed, each one a container that grew with traffic.**

- `lib/brain.js _evolutionChanges` / `_evolutionInsights` accumulated one row per change and per insight for the life of the process, **twice over** (the module arrays and the session's own copies hold the same objects). They are a ring of 500 per session now, and `getEvolutionSession()` reports `dropped`/`max` so a caller can see the record was trimmed.
- `lib/transform.js _delegationHistory` grew one row per delegation event while its reader only ever takes the last 100. A 1000-row ring (ten reads of headroom) with a drop counter, via `delegationHistoryStats()`.
- `lib/escrow.js _spendHistory` was keyed by agent id and **nothing ever removed a key**: an id whose rows had aged out stayed resident forever. An aged id is released, and the table holds a 5,000-agent ceiling dropped oldest-first, so a burst of fresh ids cannot slip under the age sweep. `spendHistoryStats()`.
- `lib/consensus.js _audit` is the fallback buffer that fills only when `lib/audit` throws - the one moment an unbounded buffer turns a logging fault into an out-of-memory fault. It keeps 500 rows and counts the drops in `getStats().auditFallback`.
- **Two rows remain, and they are not deferred for convenience**: `lib/encrypt.js _nonceUsage` must not forget (a forgotten count is a reused nonce), and `lib/kernel.js _journal` IS the chain - its cap belongs in a compaction the module does not have. Both say so in the scanner's own output.

- Ledgers: bounds gaps 7 -> 2, proved-bounded rows 147 -> 152, `tests/bounds.test.js` pinned list updated (a fixed gap must delete its row).
- Pins: `tests/bounds-closed.test.js` 14/14 - D1 fails behaviourally pre-fix, D2/D3/D4 discriminate by absence (the stats surfaces did not exist), stated in the header rather than claimed as flips.

### Round 303: The bounds census closed, and the per-attempt rewrite (T1023; vant#816, vant#817)

**`scripts/scan-bounds.js` and `scripts/scan-deadlines.js` named these on every run since round 74. This round closed them by name.**

**`vant#817`: the request log cost a full read-modify-write PER ROW.** `FileStorage` has no append, so `lib/vaf.js`'s `audit()` re-read the whole `.audit.log` and rewrote it for every entry - and `recordFailedAttempt` audits on every failure. Measured: **12ms per failed authentication attempt**, growing with the file, so the cost was quadratic in the number of attempts and the attacker chose the traffic. A login flood is exactly what this log exists to record, so the amplification landed on the victim. Rows are coalesced now (one read-modify-write per flush; a flush when the buffer of 200 fills, when an address is blocked - the block's context must be durable with the block - or on demand), the file has a 1MB ceiling so the read half cannot grow without bound, and the second `sha256` per attempt is gone (the hashed key is reused in the payload). **Measured after: 0.07ms per attempt, 200 attempts in under 1ms of work.** This file is diagnostics; the tamper-evident evidence chain is `lib/audit.js`, unchanged.

**`vant#816`, the tables that only ever grew:**
- `lib/vaf.js failedAttempts` held one row per source address forever. The row is released when the block is applied (the block now carries the penalty), an aged row (5 min) is swept on insert, and the table has a hard ceiling of 20,000 rows, dropped oldest-first.
- `lib/sudo.js _grants` kept an empty `Map` per task that ever escalated, on every path that removed the last scope (lazy expiry, revoke, a failed revalidation) and after `deleteTask`. A grant that cannot be honoured is not a grant. `grantStats()` is the inspection surface.
- `lib/branch.js`'s git CLI fallback had **no deadline** - the last gap the deadline scan reported. `timeout: 15000`, and a caller may still override it (the options spread is last).

- Ledgers: bounds gaps 9 -> 7, deadline gaps 1 -> 0 (both scanners report zero stale rows), numeric timeout sites 115 -> 116.
- Pins: `tests/bounds-closed.test.js` 10/10 - **B1, B2 and B3 fail against the pre-fix modules**; B4 discriminates by absence (the introspection export did not exist) and its behaviour is pinned post-fix; B2c/B4c are the controls (an under-threshold counter and a LIVE grant are still tracked).

## [0.8.6] - zero is the strictest setting a cap has

### Round 302: The deferred zero-defaults, adjudicated (T1022; vant#815)

**`scripts/scan-zero-defaults.js` has carried a `deferred` table since round 74, and a deferred row is a decision postponed.** This round adjudicated all 36: ten were not ambiguous at all - zero is the STRICTEST setting a cap, a lifetime, a depth, a session ttl or an id budget can have - and `||` turned each one back into the permissive default. They are presence checks (`??`) now and their rows are retired; the deadline family stays deferred because honouring a `0` there would REMOVE the bound, which is the unsafe direction.

**What the ten actually did.** `new Cache({ maxSize: 0 })` - "cache nothing" - stored a value anyway: the eviction loop cannot empty an already-empty cache, so it broke out and the insert ran regardless, leaving one entry resident in a cache asked to hold none until the next write evicted it. A per-set `ttl: 0` ("do not keep this one") was readable for the rest of the millisecond, because the expiry test was `now > expiresAt` and `now > now` is false - the same off-by-a-comparison that let a `ttl: 0` session survive its own cleanup (`>` became `>=` in both). `new Watch({ maxFailures: 0 })` - "tolerate no failure" - answered 3, and `new Spring({ maxRetries: 0 })` - fail fast - answered 5. `new TmpSpace({ maxFiles: 0 })` kept 100. `recursion.checkAsync`'s refusal reported `max: 10` for a caller who had frozen depth at 0, so the receipt named a ceiling that was not the one applied. `sandbox.getBudgetStatus()` reported the sandbox budget when escrow's limit was 0 - i.e. the status surface hid a freeze, the one fact an operator reads that field to learn. `mcp`'s traveler-ledger `limit: 0` (a count-only probe) returned 200 ids.

- Codes: none new (`cache:refused` is an event, not a refusal code - the write returns `{ stored: false, reason: 'size' }`).
- Pins: `tests/zero-defaults-adjudicated.test.js` 10/10 - **7 of 10 fail against the pre-fix modules** (Z1-Z6 behaviourally, Z7 as the constructor shape guard); Z2c/Z4c/Z6c are the controls that hold on both trees.
- Ledgers: `scripts/scan-zero-defaults.js` deferred 36 -> 26 (ten rows retired, zero stale), and `tests/scan-zero-defaults.test.js` says why the remaining ten are deadlines rather than caps.
- Docs: [Bounds](/vant/operations/bounds) states that a zero ceiling caches nothing and a zero lifetime keeps nothing.

## [0.8.6] - a language name was a path, and a hung provider was a promise

### Round 301: The scanners' named gaps, closed (T1021; vant#814)

**The repo carries its own defect hunters, and four of them had been printing the same gaps for weeks.** This round took the ones that fail OPEN - a value that becomes a path, a call that never returns, a failure that reads as absence - and closed them, with the pins that would have caught them.

**A language name was a file name, and one mode validated it.** `lib/sidecar.js buildSpec(lang)` joined the language into `lib/connectors/<lang>-srv.jl`, and `spawnAndWait` then handed that path to an interpreter. `compute.evaluate(code, { lang: '../../../tmp/evil', mode: 'sidecar' })` therefore built a script path OUTSIDE the tree - measured: `/workspace/tmp/evil-srv.jl` - while the same call in subprocess mode was refused, because that path is a table lookup. One mode asked "is this a language we ship?", the other asked nothing. The language is now validated as a plain path segment (`assertLang`), the DERIVED path is contained under `lib/connectors` (`_containedSrvPath`), an inherited table key answers `null` instead of a raw `TypeError` (`COMPILED_LANGS['__proto__']` was truthy), and `lib/compute.js` asks the connector table before it caches a sidecar connector, so both modes answer the same question. An explicit `srvPath` stays the caller's own path - it is a path the caller already holds, like `compute.run(script)`.

**The remote brain read dialled around the sandbox and swallowed the answer.** `lib/brain.js _fetchRemote` used the GLOBAL `fetch`: no deadline, no internal-IP wall, and no capability gate at all - the sandbox's `canNetwork` never saw this path - while every failure folded into `null`, so a refused tunnel was indistinguishable from a brain with no such document. It rides `lib/network.fetchJson` now (deadline, the wall, the breaker): a 404/410 stays an ABSENCE, and anything else emits `brain:remote:failed` with the code and status before answering null. Measured on this sandbox: the refusal is `NETWORK_BLOCKED` from the capability gate the old path bypassed.

**A provider that accepted the socket and never answered held the embed forever.** Both OpenAI embedder POST sites called `fetch` with no signal. They now share one `_post()` that passes `AbortSignal.timeout(this.timeoutMs)` (30s default, `timeoutMs` option) and answers a typed `NETWORK_TIMEOUT` rather than leaking the raw DOMException. A self-hosted OpenAI-compatible endpoint keeps working: a loopback `baseUrl` is legitimate here, which is why this does not ride `lib/network`'s internal-IP wall.

**A computed `require` cannot be read by any static check.** `bin/build-test.js` probed `run.js` through `require(runPath)`, so the authority scan could only report it as a gap. It is a literal specifier (`require('../run.js')`) behind an `existsSync` guard now, and the scan reads **0 findings / 0 known gaps** for the first time.

- Codes: none new (`VAF_PATH_BLOCKED`, `NETWORK_TIMEOUT` already existed and already map to 4xx/504).
- Pins: `tests/sidecar-lang-authority.test.js` 7/7 (4 fail against the pre-fix modules - S1 the traversal became a path, S5 the inherited key, S6 a spawn WAS attempted, S7 the mode asymmetry; S2/S3/S4 are controls); `tests/brain-remote-fetch-authority.test.js` 5/5 (4 fail pre-fix; R2 is the one control that holds both ways); `tests/embedder-deadline.test.js` 3/3 (E1 fails pre-fix by never settling against a real loopback server that accepts and never answers; E2/E3 are controls).
- Ledgers: `scripts/model-authority-scan.js` loses both gap rows (they are `safe` with the receipt now), `scripts/scan-deadlines.js` loses the three closed rows (1 gap left: the synchronous git call in `lib/branch.js`), `tests/deadlines.test.js` D8 and `tests/model-output-law.test.js` L5c grade the direction instead of freezing the old list, `tests/timeout-budget.test.js` T14 moves 113 -> 115 (two sites that used to carry no deadline), `scripts/adversarial-row-map.json` classifies the three newly-changed modules.
- Docs: [The model-output law](/vant/security/model-output-law) reports 0 gaps and says how each closed; [Egress](/vant/security/egress) drops its "the embedder has no deadline" gap.

## [0.8.6] - the cache forgot what it used, and the wall clock moved the windows

### Round 300: Recency and the monotonic clock (T1019, T1020; vant#809, vant#810)

**Two windows lied in the same direction: they answered a question about elapsed time using a value that can be changed from outside.** One is the cache's eviction order, which was the order of first write rather than of use. The other is every duration in the quality-of-service layer, which was measured on a clock an NTP step can move.

**The cache called itself LRU and evicted FIFO.** `set()` pushed a key onto the order only on its first write and eviction shifted from the front, so `set(a); set(b); get(a) x10; set(c)` under `maxSize: 2` evicted `a` - the key that had just served ten reads - and kept `b`, which nobody read. A working set was converted into repeated cold misses under exactly the load a cache exists to absorb, and the hit-rate metric hid it because the misses were spread across keys. The order is a `Map` now: one slot per key (the anti-duplicate property the old `if (isNew)` guard protected is a property of a Map key), and a read OR a write re-inserts to the most-recent end in O(1) - no `indexOf`/`splice` scan on a hot path. `has()` and `size()` deliberately do not touch: a presence check that reorders eviction would let a query decide what leaves next. Both ceilings obey the same order.

**Every QoS duration rode the wall clock.** A rate window, a breaker timeout and an uptime are elapsed-time questions, so a clock step either stretched a breaker's open window by the length of the step (five extra minutes of outage on a dependency that had recovered) or emptied a rate window for free - the fail-open direction. `_now()` now returns `clock.nowMono()` for every duration, and the module reads no clock directly. Wall time is kept only where the value must survive the process: a persisted breaker row's `lastFailure` and the `timestamp` on an emitted event. A row loaded from disk is compared with a CLAMPED elapsed, so a backwards step reads as zero elapsed (still open) instead of a negative number that reopens the origin early. `qos.clockSkew()` reports how far this process has watched the wall move against monotonic time, clamped per event to 24h, so a machine with a flapping clock is visible rather than merely slow to recover. A source that answers `NaN` now throws `E_CLOCK_SOURCE_INVALID` instead of poisoning every comparison - `NaN > timeout` is false for every timeout, which is a breaker that never opens.

**The monotonic origin exposed a latent `|| 0` in the warning latch.** The rate-limit warning is throttled to one line per window, and its "never warned" sentinel was `_rateWarnLast[kind] || 0`. That worked only because epoch milliseconds are enormous; a monotonic reading starts near zero, so `now - 0 < 10000` was true and the FIRST warning of a process was silently muted for its first ten seconds of uptime. The latch is presence-checked now. Same class as the escrow zero-budget law: zero is a value, and so is a clock origin.

- Codes: none new (`E_CLOCK_SOURCE_INVALID` already existed).
- Pins: `tests/cache-lru.test.js` 8/8 (L1, L4 and L6 fail against the pre-fix `lib/cache.js`; L2/L3/L5/L7 are behavioural controls that hold on both trees, and L8 is a shape guard that fails pre-fix by absence); `tests/qos-monotonic.test.js` 13/13 (10 of 13 fail against the pre-fix `lib/qos.js`; M3/M5/M12 are the controls). Updated: `tests/cache.test.js` and `tests/cache-bounds.test.js` B8 encoded the FIFO order as a control - the ceiling did not move, the order did.
- Crashtest: `vant-spine/cache-lru-eviction-order` (REFUSED; EXPLOITED against the pre-fix cache on three of its four checks). `lib/cache.js` left the transitive-only baseline, so the census moves 89 -> 90 attacked.
- Tip repair: the `crashtest` lane was red on `axolotl`'s tip for every shard before this round's work (`Determinism preflight`), because a pack row minted a fixture name from a clock read. The preflight is a FLAT grep over pack sources, so even a comment naming the token trips it; the name is per-run (process id) now and the lint scans clean.
- Docs: [Cache bounds](/vant/operations/bounds) states the recency policy and that a presence check is not a use; [QoS](/vant/operations/qos) gains the monotonic-duration section and `clockSkew()`; [The clock](/vant/operations/clock) drops its "rate windows still compute ages with `Date.now()`" gap and re-measures the census.

## [0.8.6] - the base tip's own gates were red

### Round 300: The census could not see the example config (vant#798)

**`config.example.ini` carried `VANT_VERSION=` and no reader checked it, so the file that tells a fresh install which version it is running could say anything.** It had already drifted once: the example sat at `v0.8.4` while the tree was on 0.8.5 and then 0.8.6, and a hand pass found it (`labs/TASKS-ARCHIVE.md`). The version-truth leg (#270) exists for exactly that class of drift, and its seven readers did not include this file: drifting the example to v0.8.4 left the leg passing 7/7.

The leg reads the example as an eighth claim, comparing the number and leaving the file's own `v` prefix alone, and a shape guard refuses any *committed* config file (`.ini`, `.yml`, `.yaml`, `.toml`, `.env`, `Dockerfile`) that carries a literal `VANT_VERSION=` and is not one of the two gated copies. The readers were a hand-kept list, which is how this file was missed for two releases; the guard names the next hand copy the day it lands, even when its value happens to be right. `config.ini` is exempt by shape rather than by name: a setup writes it per machine, it is gitignored, and it cannot drift for anyone else - the first cut of the guard failed CI by grading the runner's own copy. Two new negative controls pin it: a drifted example fails, and an ungated `deploy.ini` fails even at a correct value; the clean-tree control still passes.

Gates: `version:check` 8/8 with the two new controls, `lint:changelog` parity regenerated, fiction signatures PASS.
### Docs and CLI help truth pass (T1018-DOCS-ZFA0Q)

**Docs and help still said things the code had stopped doing.** `docs/security/history-paths.md` named the wrong rewrite date and still said the gate was not wired into a workflow. It now dates the rewrite 2026-12-19, records a fresh remote check on 2026-12-21 (111 branches and 2 tags, 0 private paths), and explains that `E_HISTORY_GROWTH` in an old clone comes from stale local refs. `docs/reference/cli.md` still said `vant stego snapshot` and encrypted `recover` failed after `3010dd15` fixed them; the note now describes the working flow. Sixteen two-word command descriptions now name real actions. `vant doctor` help in `bin/help.js` and `bin/vant.js` now says 11 checks, and the mesh help row uses a plain hyphen.

Verified: `tests/stego-cli-snapshot.test.js` 3/3, `tests/cli-usability.test.js` 19/19, `tests/onboard-first-run.test.js` 11/11, `tests/docs-code-followups-2.test.js` 9/9, `npm run lint:docs` PASS, and a clean-clone history-path scan (4433 paths, 0 private, exit 0).
### MCP docs and help truth pass (T1019-DOCS-M7T2H)

**MCP docs and help repeated claims the code no longer made.** `docs/runtime/mcp.md` called the core tier read-only, but `lib/mcp.js` classifies four core tools (`brain_current`, `brain_stack`, `vant_boot_status`, `vant_sync_status`) as `write`; the page now names them and removes the read-only guarantee. `docs/reference/mcp-tools.md` said the stdio lane (`bin/mcp.js`) and the REST `/mcp/exec` route (`lib/api.js` `startMCP`) were not tiered yet; both check `mcp.isToolExposed` before `mcp.execute`, and the boundary now says so. `bin/mcp.js --help`, `bin/help.js`, `bin/vant.js`, `docs/reference/cli.md`, and `docs/reference/config.md` now name `VANT_AUTH_KEY` as the canonical MCP key, list `VANT_API_KEY` and `VANT_MCP_API_KEY` as deprecated aliases, and `bin/mcp.js --help` adds `VANT_MCP_BIND` and `VANT_TOOL_TIER` plus the one-shot `--stdio` behavior.

Verified: `tests/qc-cli-contracts.test.js` 14/14, `tests/tool-tiers.test.js` 5/5, `npm run lint:docs` PASS, `npm run lint:coverage` PASS, and `node --check` on the three changed bins PASS.

### Round 299: The honest states (T1016, vant#792 cont.)

**Round 298's three features were right and their edges were still lying.** This round walked each one looking for the answer that reads as a pass when nothing was measured, and for the input that crashes instead of refusing.

**A placeholder exempted the whole line, so a real key rode the stone.** The seal scan skipped a record when its LINE mentioned `example`/`dummy`/`redacted`. Calibration has to be about the MATCHED text, not the line around it: `token: ghp_<36> # example` was exempt, and so was an `agent-keys.json`, where the PEM body follows a literal backslash-n on the same physical line - the body window looked at the next two LINES and found nothing. Both scanners (the seal scan and `scripts/scan-leaks.js`, which shares the law) now test the placeholder against the match and read the PEM body across escaped newlines. A full capture of a real install therefore refuses to mint, which is the rule working: the private lanes that ARE the install (`vant backup`, `vant snapshot`, `export-bundle`) now declare `allowSecrets` rather than silently dropping the agent keys, and `vant transform horcrux` gained `--allow-secrets` for CLI parity with `create`.

**A scan that stopped early reported clean.** The payload walk was depth-capped at 24 and the skip was silent, so a credential nested past the bound was invisible to a scan that answered "no findings". A truncated scan is not a clean scan: it is reported (`truncated`, `skippedDeep`) and the seal refuses it (`HORCRUX_SCAN_INCOMPLETE`).

**A read that exists but cannot be read was reported as missing.** `vant resume` listed a file it could not open under "missing", which sends the next agent to recreate a file sitting right there. The contract now carries `unreadable` (with the error code) and `notGraded` (a stone the decoder cannot parse, with the reason), `--check` fails on either, and `--brain` refuses a name with a path separator or `..` instead of resolving it.

**A tampered stone crashed instead of refusing.** `stego.decodeSvg` answers `null` for an SVG it cannot parse; `transform.fromHorcrux` and `inspectHorcrux` read `.message` off that answer and threw a raw `TypeError`. The verifier is the security-critical half of the ceremony, so every hostile input now answers a typed verdict (`CONFIG_INVALID` / `{ valid: false, error }`).

**The crashtest oracle was measuring its own probe.** The `vant-stones` tamper row reported "tampered stone RESTORED (0 files)" when the probe's stone never minted at all - a full capture of the shared sandbox swept another pack's agent keys, the seal refused, and the row read the missing stone as a broken integrity contract. The probe now scopes its stone, and a probe that could not mint answers `not armed` with the seal's own reason instead of a false EXPLOITED.

**A receipt said `null` for when the stone was minted.** `lib/resume.js` read the mtime off a candidate property the collector never set. It now reports the stone's own recorded timestamp, which is what a receipt is for: a copy, a restore or a checkout rewrites mtime.

**CI found the last one, and it was the tree itself.** `horcrux-verify` and `horcrux-decode-refusal` went red on the first push of this round and green locally, because the path wall blocks every absolute path under `/home/` - and a GitHub runner's checkout IS `/home/runner/work/vant/vant`. So `vant horcrux create /home/runner/.../stone.svg` refused on every runner and on every developer machine whose checkout lives under `~`, while the same command passed on a `/workspace` box. The install this code belongs to is not a system path: the wall now exempts absolute paths inside the install root (and an explicit `VANT_ROOT`) from the sensitive-prefix list, computed on the NORMALIZED path so `<root>/../../x` normalizes out of the tree and stays blocked. The cwd is deliberately not a root - the library lane keeps round 57's wall for everything outside the install, and an operator's typed destination still rides `trustedOutputPath`.

- Codes: `HORCRUX_SCAN_INCOMPLETE` (409).
- Pins: `tests/stone-secrets.test.js` 17/17 (P12-P17 new), `tests/resume-contract.test.js` 15/15 (R12, R14 new), `tests/horcrux-decode-refusal.test.js` 4/4 (new), `tests/scan-leaks.test.js` (placeholder blindness), `tests/audit-round57-horcruxpath.test.js` 10/10 (L5-L7 new: an install under a blocked prefix is writable, the wall outside it is intact, and the mint writes).
- Docs: [Resume Contract](/vant/memory/resume-contract) gains the unreadable/not-graded states; the CLI reference names the new refusals.

### Round 299c: A stone that has never been restored is a hope (T1018, vant#792 req 1)

**`create` proves a file was written. It proves nothing about whether that file restores into a working brain.** The last unchecked item on vant#792 was the drill, and building it surfaced the reason nobody had built it: a restore writes the brain named INSIDE the stone, so a "restore into a scratch dir" was not possible without landing on the live brain.

**`vant horcrux drill [stone] [--brain <name>] [--allow-secrets] [--keep] [--json]`** runs the rehearsal in six reported steps - `source`, `mint`, `verify`, `compare`, `restore`, `landed` - and the receipt names the step that broke. `mint` runs the credential scan, so a brain carrying a live token refuses to drill unless `--allow-secrets` says so; `verify` recomputes both claims; `compare` proves the stone holds exactly the files the brain holds, byte for byte; `restore` runs in a child and must answer `complete`; `landed` compares the restored tree. Exit 0 on a pass, 1 on any break.

**The drill cannot damage the brain it describes, and that is the new contract underneath it.** `transform.restore(data, { rehearsal: true, targetBrain })` lands the payload's brain files in ONE named brain and stops: no mode, no stack, no `currentBrain`, no islands, no agents, no runtime. Measured pre-fix, the same call answered `restored: ["mode","stack","state","currentBrain","brainStorage"]` - a rehearsal that adopted a stone's stack and moved the live pointer to the brain the stone named. That is a restore wearing a rehearsal's name, and it is why a scratch restore was impossible before this round.

- Codes: `HORCRUX_DRILL_NO_BRAIN` (400), `HORCRUX_DRILL_FAILED` (409).
- Pins: `tests/horcrux-drill.test.js` 8/8 (D1-D8: clean pass, the rehearsal lane claims only `brainStorage`, the described brain is not rewritten, a truncated carrier fails at `verify`, a missing brain refuses typed, a credential refuses the mint, the CLI exit codes, and no residue). D2 fails against the pre-fix `transform.restore`.
- Attacked from the outside: the `vant-brain` pack row `horcrux-rehearsal-lands-the-brain-and-nothing-else` (REFUSED; against the pre-fix lane it answers EXPLOITED naming `mode,stack,state,currentBrain,brainStorage,neurons,islands(10),escrow,cron,registry(4)`), so crashtest coverage moves 88 -> 89 modules attacked, 366 -> 367 rows.
- The drill reads no directory of its own: the tree walk and its digests come from `lib/brain-checksums.js`, the payload digests from `lib/hash.js`, the stone's unlink from `lib/storage`, and the scratch brain is reaped through `vant brain delete`. `lib/horcrux-drill.js` is the one reviewed `child_process` row in the runtime ledger (two fixed-argv children, no shell, no caller data), the fs census stays at 97/675, and `tests/timeout-budget.test.js` counts 113 sites (the two bounded children share one named constant).
- Docs: [The Brain](/vant/memory/horcrux) gains the drill section and the step table; the CLI reference names the verb.

### Round 298: Three things a stone has to be able to say (T1013/T1014/T1015, vant#792)

**vant#792's remaining requirements were all the same shape: a stone that cannot state something is a file, not a proof.** Three of them landed together.

**A stone is a memory, not a keyring (req 5).** The plaintext is now scanned before it is encrypted. A brain carrying a live credential refuses to mint, and the refusal names the record and the shape (`github-token at brainStorage.brains.vant.files[3].content`) without echoing the secret. `--allow-secrets` is the deliberate override for a private stone. Calibration is the other half of the feature: a PEM header held as a source constant is not a key and prose about tokens is not a leak, so neither refuses a mint - a scanner that cries on those trains everyone to pass the override. `refresh` runs the same scan, so a token that landed in the brain since the last seal is caught at the next re-seal.

**A stone records the state it describes, and drift is a verdict (req 3).** Every stone now carries `state: { repo, commit, branch, version }`, with any credential stripped out of the remote URL. `vant horcrux drift <stone>` compares that to the tree reading it and answers `current` (0), `drifted` (1: commits behind, a version bump without a re-seal, or both), `foreign` (2: a different repo), `unclaimed` (2: minted before the state existed - never a pass) or `unreadable` (2). `--max-behind N` is the operator's tolerance; the default is 0. A host repo can gate on the exit code directly, which is the whole point: the receipt and the tree cannot disagree.

**The resume contract is in the runtime, not in each repo (req 4).** `vant resume` prints the ordered reads a resuming agent needs (identity, start, goals, lessons, preferences, errors, then the proof), resolved against this install in dual mode - the brain's own copy wins, the public template answers when the brain has none. The proof step finds the newest real stone in the brain and verifies it, so the briefing says whether the artifact you would restore from still matches its claim. It also prints what to re-derive rather than trust (git since the stone, the wall, the ledger rows) and what never to trust without a check. `vant resume --check` is the gate: exit 1 unless every canonical read exists and the stone verifies. `vant resume --json` answers the same contract as data.

**The crashtest pack caught the gate failing open.** Run outside a checkout, `gitState` finds no repo, so a stone describing another repo compared against nothing and answered `current`. Nothing to compare is never a pass, so there is now an `unknown` verdict (exit 2, code `HORCRUX_DRIFT_UNKNOWN`) for a tree with no readable git state, pinned in `tests/stone-drift.test.js` D11/D12 and attacked from the outside by the `stone-drift-and-resume-refuse` pack row, which is REFUSED (it was EXPLOITED before the fix).

**`refresh` carried the scope footgun `create` had.** Round 297 fixed `create` and left `refresh` sweeping every brain in a multi-brain tree, which is the same artifact by a different verb. It now resolves through `transform.resolveStoneScope()` too: unscoped refuses, `--brains <names>` scopes, `--brains all` re-seals the install.

- New: `lib/stone-secrets.js` (the seal-time scan), `lib/stone-drift.js` (state + verdict), `lib/resume.js` (the contract), `bin/resume.js` (the verb).
- Codes: `HORCRUX_SECRET_DETECTED` (400), `HORCRUX_DRIFT` / `HORCRUX_FOREIGN_STONE` (409).
- Pins: `tests/stone-secrets.test.js` 11/11 (P1-P11), `tests/stone-drift.test.js` 10/10 (D1-D10), `tests/resume-contract.test.js` 11/11 (R1-R11). The end-to-end pins matter most: a brain holding a token cannot be sealed, a patched commit reads `drifted` at exit 1, and a contract with a missing read or an unverified stone is not `ok`.
- Docs: [Horcrux](/vant/memory/horcrux) gains the keyring rule and the drift table; [Resume Contract](/vant/memory/resume-contract) is a new page.

### Round 297: A stone names its scope (T1011-VANT-0F67H cont., vant#792)

**`vant horcrux create` in a tree with more than one brain swept EVERY brain into the stone.** A stone is a brain backup; a multi-brain stone is a full-install archive wearing that name, and a restore then wrote every unrelated project back into the tree. The default was the footgun: silence meant "all of them".

- `create` now refuses when the tree holds more than one brain and no `--brains` was given. The refusal counts the brains, names them, and gives both ways forward: `--brains <names>` for a brain backup, `--brains all` for a full-install archive. It fires before the gather, so nothing is written.
- `--brains all` (or `*`) is the explicit full-install opt-in; a name list is trimmed and de-duplicated; `all` anywhere in a list means the whole install; an empty value stays the #219 caller error.
- A tree with exactly one brain proceeds without a flag and says which brain it sealed.
- `vant transform horcrux` mints stones, so it takes the same explicit scope. `vant snapshot` and `vant transform gather|full|backup` keep their documented full sweep: those verbs are install-wide by design.
- New: `transform.resolveStoneScope()` / `transform._stoneScope()` - the scope math as one pure function plus a live resolver, so a library caller gets the same law the CLI does.
- Pins: `tests/horcrux-brain-scope.test.js` 10/10 (S1-S10), including the end-to-end property that `--brains <one>` mints a stone holding exactly that brain and an unscoped `create` writes no file at all.

### Round 296: A stone is real when it can be verified and restored (T1011-VANT-0F67H, vant#792)

**vant#792 asks what it takes for a horcrux to be real: not "does `create` exit 0", but "if the process, the host and the context window all die tonight, does the next one resume with the same understanding, and can we prove it?"** Two of its eight requirements were missing outright.

**A carrier digest is not a content claim.** A README that pins the file's SHA-256 proves the file is the file. It says nothing about whether the brain inside is the brain that was captured - and it cannot tell an operator *which* claim broke, because a re-encoded carrier with a different payload and a single flipped pixel both hash differently. Stones now record two claims in their wrapper: `contentDigest` (sha256 over the plaintext brain, one sorted line per record: `<brain>|<path>|<sha256 of content>`) and `brainCount`.

**`vant horcrux verify <stone>` recomputes both and grades them.** It prints the carrier digest, the content digest and the brain count, then answers: `verified` (the claim matches), `mismatch` (the payload moved under its claim), `unclaimed` (minted before the claim existed - the digests are reported, nothing is compared, which is not a pass) or `unreadable` (not a stone, wrong password, absent). Exit codes: 0, 1, 1, 2 - so CI can distinguish "integrity failure" from "no baseline", the same shape the brain-anchor `verify` already uses.

**The restore drill is a pin, not a hope.** A stone that has never been restored is a backup that has never been restored. `tests/horcrux-verify.test.js` mints a stone from a fixture brain, **wipes the brain**, restores from the decoded payload, and compares every file byte for byte - the difference between "we have stones" and "our stones work".

The remaining four requirements (drift gate, resume contract, credential scan before sealing, `--brains` required for shared stones) stay open on the issue; this pass takes the two the CLI can prove today.

Pins: `tests/horcrux-verify.test.js` 8/8 (V1-V8), all of which need the claim or the verb, so the pre-fix tree fails them.

### Round 295: A deferral is a wait, not a refusal (T1010-VANT-SVAQR)

**vant#789 asked five questions about the GitHub write path. Answering three of them from the code found two defects.** Round 200 taught `lib/network.js` to classify a GitHub secondary limit correctly: a 403 that names a rate limit is a *deferral* (retryable, with `retryAfterSeconds`), while a permission 403 stays permanent. Nothing consumed the classification. Measured on `axolotl`:

- `GitProvider._requestJson` made **exactly one attempt**, so a retryable deferral was a hard failure at the exact moment the correct action is "wait, then repeat the same write".
- `classifyError` (the shared retry ceremony `_run` uses) slept its **local ladder** and ignored the number the server named: a 60-second wait became a 1-second sleep, so every attempt burned before the server would have accepted a retry.

Both are fixed at the doors that already exist. `_requestJson` is now `_fetchOnce` (one attempt under a wall-clock deadline) plus `_fetchText` (repeat a **deferral** once, on the server's own clock), and `classifyError` lets a server-named wait win over the ladder, reporting it as `deferralMs`.

**The direction that keeps it safe is the point.** A deferral is repeated because the server refused to *execute* the request - nothing was created, so a repeat cannot duplicate a comment or a merge. A **5xx is deliberately not repeated** inside the door: that write may have landed, and a duplicate is worse than a failure. A permission 403 is not repeated either. A wait longer than the 65-second ceiling is **not slept through**: the error propagates carrying `retryAfterSeconds`, so a caller reports "wait N seconds" instead of retrying early and failing twice.

Pins: `tests/provider-deferral-retry.test.js` 17/17, **7 fail against the pre-fix tree**; the controls (5xx not repeated, permission 403 not repeated, exponential ladder unchanged, `NETWORK_TIMEOUT` shape unchanged) hold in both directions, which is what stops an over-broad retry from landing.

The other two questions are answers rather than code: nothing coalesces provider writes today (each `addComment`/`createIssue`/`createPR` is one request, and the roster-save coalescing of rounds 293/294 is local, not a forge gate), and there is no single-flight across processes - one install writes with one token.

### Round 200d: Four mycelium lanes adopted, and one of them refused our own packs (T1005-VANT-5AWHA, T1006-VANT-3GZ7V, T1007-VANT-SNHZA, T1008-VANT-7XM88)

**The batch the mycelium re-vendor made possible.** Round 200c brought the reader up to `2584986`; this pass adopted what that reader was built to support, and each adoption exposed a defect on our side rather than theirs.

**T1005 - the task-key allocator read titles and bodies, never changed files.** The K8 scan that ties a key to an artifact asked GitHub for a PR's title and body. A PR that carries an artifact without naming its key in prose read as "key has no artifact", which is the failure mode the gate exists to catch - so it answered the wrong way for the most common PR shape. The scan now also reads the PR's changed-file list and takes a key from an added ledger row or a new file path; it is fail-closed on a missing token rather than silently skipping the file half.

**T1006 - no agent proposes and blesses the same work.** Adopted from mycelium's subagent rule (a lane scout, a break hunter and a contract keeper are separate so one agent cannot both propose and bless a lane). `lib/agents/work.js` recorded `approvedBy` and never compared it with the agent that did the work, so a worker's `approve()` was a rubber stamp indistinguishable from a delegator's. `lib/agents/separation.js` now returns a verdict for every sign-off, `approve()` and `reject()` both consult it, and a self sign-off is refused with `E_SELF_SIGNOFF` naming the worker. The receipt names the same actor the verdict graded - reading the process runtime id first attributed every sign-off in one process to whoever ran `init()`, which is how the first version of this pass got a control case wrong. A roster is graded too: a descriptor declaring both a propose duty and a bless duty is refused `E_SELF_BLESSING_AGENT` (`npm run lint:separation`, now a CI step). An empty roster is an honest zero.

**T1007 - a measurement travels with its artifact.** mycelium ships `lane-receipt@1`; vant had `health()` (what it loaded) and no record of what was ever measured. `lib/lane-receipt.js` binds a claim to artifact sha256 and byte count, space (dim/count/codec), reader commit and evidence, and the git lane reports the verdict on `health().receipt`. Two laws make it a gate: `recall` is **derived** from `hits / probes`, so a hand-written 0.99 its own counts do not support is refused, and a receipt whose bytes, space or reader no longer match is refused by name instead of quietly describing a file nobody has. A missing receipt is `present: false`, not a failure.

**T1008 - a foreign pack is accepted on its own terms.** Asked to accept mycelium's `packs/public/mycelium-content`, our gate refused the shape a foreign repo hands you (`packstruct lint <pack-dir>` answers "pass the packs ROOT"), and its `--deep` mode **imports** the entry module, so pointing it at a pack we did not write runs that pack's top-level code here. `scripts/accept-foreign-pack.js` normalizes the shape, lints shallow by default, requires `--allow-code` before probing, and refuses a manifest that names a spec other than `packstruct@1`. The mycelium pack is **ACCEPTED** (1 pack, 0 violations); our own 32 packs pass through the same path. One fix along the way: requiring `implements` outright refused our own packs, which leave the optional field out - so absence is "unstated" and only a *named* foreign spec refuses.

### Round 200c: The mycelium reader is re-vendored at 2584986, and the reader nearly doubled (T1003-VANT-WCXDN)

**Vant's vendored mycelium lane was nine days and one format generation behind.** All four pinned files had drifted from `fb451ee` (2026-12-11): the snapshot reader grew **36,858 -> 71,120 bytes**, `codec-core.js` 26,432 -> 32,996, the connector 12,909 -> 14,198, the adapter 4,734 -> 4,781. Upstream did not just add features - it added **validation**: `validateManifest`, `validatePayload`, `validateDeltaKey`, a `MAX_MANIFEST_BYTES` bound, canonical number/JSON handling, a codec alias table, and **MYCS4 section directories**. The old vendored reader parsed a manifest on trust.

Re-vendored at `2584986` (2026-12-20) with every `[vant-vendor]` patch re-applied. Upstream's connector and adapter changes were additive (`healthAsync`, `verifyAsync`, `backupAsync`, `callAsync`, `flushAsync`, and `collection` passthrough), so the patches landed without a rebase. Two findings from the exercise:

- **`VENDOR.json` was not a complete manifest.** The adapter carried a real, unrecorded local change: the vant#624 provenance screen (`_screen()` / `_write()`, and `indexBrain` reporting `quarantined`). A patch list that misses a patch is worse than no list - it is the exact thing a re-vendor trusts. It is now recorded as patch 4.
- **The MYCS4 refusal's REASON expired.** `git-vector.js` refused MYCS4 because "a reader that does not know its layout" must not parse it best-effort. The re-vendored reader *does* know MYCS4's layout. The refusal stays (this lane writes MYCS3 and journals MYCD3, so a MYCS4 base has no delta story here) but it is now stated as the lane's contract, and enabling MYCS4 is a named follow-up with its own fixture.

Pins: `mycelium-pin` 15/15 (it grades `VENDOR.json` - a half-finished re-vendor now fails by hash), `git-vector` 11/11, `vector-mode-parity` 6/6, and the eight other vector suites green. The writer still emits `MYCS3` with the same manifest serialization, so committed fixtures stay readable.

### Round 294: The lock wait was the window pass 293 could not see

**A save superseded while WAITING for a contended lock still wrote.** Pass 293 cancels a save at queue entry, but the lock is the one window that check cannot cover: a save that has already asked for the lock sits in `withLock`'s wait while a newer mutation queues behind it, then acquires and writes a snapshot the newer save is about to write again. Measured with a held lock: a two-save burst on a contended lock took the lock twice and wrote the roster **twice**.

The body now re-checks the generation at entry and returns `'superseded'` without writing, so the burst is one write whether or not the lock is contended. The check is at body entry because the body is synchronous: once `_mergeRosterNewcomers` runs, no other JS can run before the write, so this is the last instant a save can be cancelled rather than the first convenient one.

Two properties make the skip safe, both pinned. A contended save with **no** newer save still writes (the skip is not spurious - the check is a generation compare, not "someone else has the lock"). And a skip **never clears `_dirty`**: the mutation has not landed, and if the save that owns it is then refused, `flushAgents()`/`beforeExit` must still retry. The trade-off is stated plainly: a refused newest save now leaves the mutation to the retry path instead of landing it from the superseded save's write, which is the durability contract pass 116 established.

Pins: `tests/agents-save-coalesce.test.js` 8/8 - pins 4 and 5 (the skip, and the skip that must not clear `_dirty`) fail against pass 293 alone with 2 writes and 1 write respectively.

### Round 293: A roster save nobody was waiting for is a cancellation, not a write

**A burst of mutations took the lock once per mutation, for a snapshot only the last one could make true.** `_saveAgents()` writes the whole roster (`_agents`, read under the lock, pass 95), so of N queued saves the first N-1 wrote a snapshot the last one was about to replace - measured: `Promise.all` of six saves took the lock six times, and each acquisition is a chance to lose a race it never needed to run.

pipestruct's rule for this is `abort` on a coalescible plan: the superseded write becomes a cancellation, and the caller makes the stop real. `_saveGeneration` is the key - every call bumps it, and a queued save that finds a newer generation returns before `withLock`, so the burst takes the lock once. A save that arrives while one is **in flight** is not cancelled (the in-flight save snapshotted before the mutation), a cancelled save reports the newest save's verdict rather than a success it did not earn (a refusal there is `terminate`/`prune`'s `E_SAVE_REFUSED`, and a cancel that read as success would resurrect a killed agent), and it never clears `_dirty` (pass 116: that killed the retry path). Pins: `tests/agents-save-coalesce.test.js` 6/6 - the burst pin fails against the pre-fix code with 6 acquisitions vs 1; the in-flight, serial, refusal and drain pins hold both ways.

### Round 200b: A promotion is not graded on the commits its base introduced (T1002-VANT-NH7A1)

**The cadence gate made every promotion fail whenever `staging` carried a commit `axolotl` lacked.** The round-186 rule grades a `staging`/`main` PR's subjects against the reviewed tip (`origin/axolotl..HEAD`) so the 302 already-reviewed commits behind a promotion are not re-graded. But GitHub grades `refs/pull/<n>/merge`, a merge of the head into the base, so a commit that landed on the BASE - a horcrux/state stone, a squash-merged dependabot bump - is inside the merge ref while the head does not carry it, and the tip range reported it as something the promotion introduced. Measured on promotion PR #793: `staging` carried `horcrux: Cinder, the coreforge OSS engineer stone`, `axolotl` did not, and the promotion failed on a commit it never wrote. The remedy the finding asked for (renaming a merged commit on `staging`) is not one.

The subjects are now `HEAD --not <reviewed tip> <PR base>`, so what is graded is what NEITHER side already carries. The fallback for a promotion with no reviewed tip (a hotfix) is unchanged and stays conservative. Pins: `tests/promotion-cadence.test.js` 5/5 - pin 5 models the #793 topology (a base-side commit inside the merge ref) and fails against the pre-fix script; the four existing pins hold both ways.

### Round 200: A rate-limited 403 is a wait, and task keys become real (T1000-VANT-2DD6A, T1001-VANT-RX1AM)

**A 403 was classified by status alone, so every rate limit looked like a permission refusal.** `lib/network.js` marked `retryable` on `>=500`, `429`, `408` and `425`, and parsed `Retry-After` only for 429/503. GitHub answers a *secondary* rate limit with `403` + `Retry-After`, a *primary* limit with `403` + `x-ratelimit-remaining: 0`, and a permission refusal with `403` and neither - so a brain writing too fast got a hard failure at the exact moment the correct action was to wait, with no wait attached and nothing persisted (there is no outbox in this tree).

The transport now classifies the *response*, not the status: a 403 carrying `Retry-After`, an exhausted `x-ratelimit-remaining` (waiting for `x-ratelimit-reset`), or a body that names a rate limit is a deferral carrying `retryAfterSeconds` and a `details.deferral` reason; a permission 403 stays permanent. `network.retry()` uses the wait, so the same write lands on the next attempt instead of failing. Pins: `tests/network-403-deferral.test.js` D1-D8 (5 of 8 fail against the pre-fix transport; the permission-403 controls hold both ways).

**Task keys landed** (#790). `scripts/task-ids.js` is a node port of mycelium's `scripts/task_ids.py`: `npm run task-ids -- next --lane VANT` allocates `T<number>-<LANE>-<nonce>` before a branch starts, and `npm run lint:task-ids` refuses a duplicate key, a duplicate base, a key without a lane or nonce, a malformed `Task key:` line, and an artifact that never reached the ledger. The key grammar, the five-character Crockford nonce alphabet and the check rules are identical to the reference so keys interoperate; four things are vant-shaped - the namespace starts at **T1000** (no collision with mycelium's T1-T999), the ledger dialect is prose (`Task key:` lines and table rows both parse), the GitHub scan rides `lib/network.fetch` instead of `gh`, and a batch pull request may declare several keys. The allocator scans the ledger, the artifact directories and open pull request titles and bodies, and fails closed (exit 2) without GitHub unless `--offline` is given. Pins: `tests/task-ids.test.js` K1-K7 (41).

Docs: `docs/reference/task-ids.md` (grammar, allocation, naming, the four deviations), the ledger's TASK KEYS table (`labs/TASKS.md`), and a CI step in the gate job.

### Dashboard (Bolete) help layer and documentation

Every dashboard module now carries the shared `Help` marker on its headings, fields, filters, summary cards, action panels, review steps, and confirmation dialogs, and the shared sign-out and account-status modals explain their effect through `detail` copy. A new Vitest pin (`web/dashboard/test/help-coverage.test.ts`) refuses a module without a help marker, a missing `Help` import, a shared `Modal` confirmation without detail copy, or an em or en dash in help text.

A new docs Dashboard section covers the whole surface for three audiences: the [overview](/vant/dashboard/), [Hobbyist guide](/vant/dashboard/hobbyist), [Agent guide](/vant/dashboard/agent), [Enterprise guide](/vant/dashboard/enterprise), [Modules](/vant/dashboard/modules), and runbooks for [connection](/vant/dashboard/runbook-connect), [sign-in and seats](/vant/dashboard/runbook-auth), [relay](/vant/dashboard/runbook-relay), and [audit and incident](/vant/dashboard/runbook-incident). The reference page links every guide and the nav lists the section.

A generated [Tool coverage map](/vant/dashboard/tool-map) lists every pod door tool and where the dashboard exposes it, including the reasons for tools that stay explorer-only or CLI-only; `lint:coverage` checks the page against `labs/dashboard-coverage.json` and the registry. The MCP and CLI coverage gates now require a real description instead of a name mention, accepting a table description cell, heading prose, or an explanatory code comment. The MCP Tools Reference gains a "What it does" column on every param table and descriptions for the remaining code examples, and the CLI reference gains a `vant events` row.

### Round 199: The 49 private brain paths are out of git history, and the ratchet that guarded them is now strict

**#543/#768 closed by a whole-repository rewrite, not by a baseline.** 49 `models/private` paths were committed in July 2026 and deleted from HEAD later; the blobs stayed fetchable by anyone who cloned. The measurement said what it was: 36 of them still had a blob, 31.4 KB total, and a pattern sweep found no credentials - dev brain prose, a privacy surface rather than a leak.

`git filter-repo --path models/private --path secrets --invert-paths` was run **once** over a bare mirror holding every remote ref (99 branches, 2 tags), then that single graph was force-pushed. A branch-by-branch pass would have left two parallel rewritten histories, because `filter-repo` is not idempotent: a second pass re-derives parents and moves every SHA again. Measured after the push: **0 private paths reachable from any ref**, and every branch and tag keeps its exact tree (all 99 branch trees and both tag trees compare identical), so only SHAs moved.

The gates that read that history were updated with it. `scripts/history-paths.js` now holds an **empty** `BASELINE` - the strictest form: any private path in history is growth - so the old `E_EMPTY_BASELINE` refusal is gone (emptying the list now makes the gate stricter, not weaker), and `tests/history-paths.test.js` pins both halves: a clean source passes with an empty baseline and a leak still fails. `docs/security/history-paths.md` states the new position. The published red-team log's fix commits were remapped to the rewritten SHAs (`docs/security/red-team-log.md`), because a recorded hash that points at history stops resolving after a rewrite.

Residual, stated plainly: `refs/pull/*` is not rewritten by a branch force-push, so the old blobs stay reachable through `refs/pull/<n>/head` (measured: 49 paths from `refs/pull/788/head`) until GitHub Support purges unreachable objects and the PR refs.

Pins: `tests/history-paths.test.js` 34/34, `tests/red-team-log.test.js` 9/9.

### Docs follow-up fixes: learn audit, think hydrate wait, and stego CLI round-trip

**Fixed three code follow-ups that the docs accuracy pass reported.** `lib/vant.js` `learn()` now calls `audit.log('learn', {...})` with the action as a string, so a successful write also emits `learn:saved`; `think()` awaits `autoHydrate()` and returns the hydrated names; `bin/stego.js` `snapshot` serializes gathered brain data, refuses a carrier that is too small, and passes `(payload, input, output, { password })` to `encodeBrain`; `recover` passes `{ password }` and writes the decoded JSON without double-encoding; `capacity` accepts `-i`/`--image`/`--input`. Pins: `tests/vant-learn-think.test.js` (L1-L2) and `tests/stego-cli-snapshot.test.js` (S1-S3).

### Docs follow-up fixes: CLI help, bump order, cache zeros, comments, and Docker sync config

**Closed the rest of the docs accuracy follow-ups.** `lib/cache.js` `configure()` now keeps explicit `0` values for `maxSize`, `maxBytes`, `maxPools` and `defaultTTL` instead of treating them as unset. `bin/rerank.js` help and docs use the real `compress` and `refine` verbs and no longer promise dotted verbs or a file argument; `bin/sync.js` help lists `--force` as the `--reset` alias and the GitHub guide agrees. `bin/bump.js` commits `package.json` as `release: v<version>` before creating the annotated tag, and `vant bump` fails instead of tagging when the commit fails. `bin/help.js` and `bin/vant.js` describe `vant rate` as Vant's local QoS rate limiter. `lib/brain-checksums.js`, its tests, and docs say five answers, not six. `lib/chain-witness.js` and its docs include sandbox in the chain. Relay comments in `bin/relay.js`, `lib/api.js`, and `docs/operations/relay.md` describe the hop/ride split instead of saying the channel key is never held. `docker-compose.yml`, `Dockerfile`, and Docker, GitHub, Telegram and boot docs keep `GITHUB_REPO` in `config.ini`, not the environment. Pins: `tests/docs-code-followups-2.test.js` (C1, R1, B1, H1, S1, K1, W1, Y1, D1).
### Round 198: Two frontend keys that were not what they said they were (vant#463)

A red-team pass over the dashboard's own libraries - the newest code in the tree and the least covered by the pod's crashtest fleet - found two validators whose behaviour disagreed with their own text. Both are small, both are pinned, and neither needed a pod change.

**`stableKey` dropped a `__proto__` key, so two requests shared one answer.** The single-flight key is a sorted copy of the request, and the copy was built with `out[key] = ...` on a plain `{}`. For the key `__proto__` that assignment re-parents the copy instead of storing the value, so the key vanished from the serialized form: two payloads that differed *only* under `__proto__` produced the identical key, and the guard answered the second request with the first one's in-flight promise. The copy is now null-prototype, which makes `__proto__` an own key again. The pin asserts the collision, the surviving key, and that the sorted copy never inherits from the payload.

**`fromHex` silently truncated a hex field with trailing garbage.** The per-byte check was `Number.parseInt(pair, 16)` plus a `NaN` test - but `parseInt("1g", 16)` answers `1`, so `1g` passed as a byte while the very next line's error text claimed non-hex bytes are refused. The field is now tested as a whole (`^[0-9a-fA-F]*$`). Impact was bounded by GCM (the auth tag still refused the record), but the caller got "wrong key or corrupted data" instead of the honest hex refusal, and a validator that lies about what it checks is the class this house keeps closing. Pins cover the strict refusal, the odd-length refusal, and a real seal/open round-trip as the over-rejection control.

**`vant#463` (travelers in the UI) was already built.** The issue asked for one real dashboard action to emit a traveler and a frame to read its ledger with gaps shown as gaps. Both landed earlier (the client-side mint in `web/dashboard/src/lib/travel.ts` + `api.ts`, the ledger frame in `modules/traveler/lineage.tsx`, which renders a missing seq as a gap row and refuses to invent one), with 36 pins across four suites. The issue was verified and closed rather than re-implemented.
### Round 197: The frontends' deploy lanes are declared, not assumed (vant#783)

The family publish matrix declared a container lane for `web/relay`, but the repo has no `web/relay/Dockerfile` - and neither does any other app. That is not a missing file: it is the wrong lane. Every app under `web/` deploys as a Cloudflare Pages project, its runtime is the Pages Functions under `functions/` (workerd), and the repo ships no Wrangler config by design. A container would have to re-implement that runtime with `wrangler pages dev` and would silently drop whichever functions it forgot to wire - an image that builds, runs, and serves a broken relay.

So the decision is declared instead of guessed: each app's README now carries a **Deploy lanes** statement (Pages only, no container image, no npm package, and why), and `tests/check-web-headers.test.js` pins the declaration - every app with a `package.json` must say it, and no app may carry a `Dockerfile`. Add a container and the pin fails, which forces the README and the publish matrix to move with the artifact. The pod's own image at the repo root is unaffected; it is the only container vant ships.
### Round 196: The tarball ships the pod, not the frontends (vant#782)

`vant-os` shipped every frontend's source: 285 files, 3.24 MB unpacked (about 31% of the package) of `web/dashboard`, `web/home`, `web/relay` and `web/kit`. That was a reasonable default while the apps had no package of their own. Now `vant-dashboard`, `vant-relay`, and `vant-home` each carry a private package manifest and are not published on npm, so their source does not belong in the `vant-os` tarball.

The issue asked for the runtime question to be answered before the `files` list changed, so it was: the pod never reads those sources. The one consumer is Mode B (`mcp.serveWeb`), and `lib/mcp.js` serves `<app>/dist`, which the tarball already excluded (`!web/*/dist`) - with `dist` absent it warns and leaves serving OFF, it never reaches for source. Nothing else in `lib/` or `bin/` opens a path under `web/` (the three matches are comments).

So `files` is now `index.js`, `NOTICE.md`, `bin/`, `lib/`. Measured: **717 -> 432 files, 10.46 -> 7.22 MB unpacked, 3.21 -> 2.07 MB packed.**

The decision is now a gate rather than a comment. `scripts/check-package-posture.js` refuses a `web/` entry (`PACK_SHIP_WEB`, previously a warning) and still passes a negation-only list, and the release lane moved `web/` from `--allowed` to `--forbidden`, so the served tarball is scanned for frontend source BY NAME - `tests/release-verify.test.js` grows the matching battery case (a doctored tar carrying `web/home/src/App.jsx` exits 1 with the file named) plus a workflow-binding assertion that no `--allowed` exemption covers `web/`.

Pins: `tests/package-posture.test.js` P5 (three shapes refused, a negation control still passes), P7 (a real `npm pack --dry-run` ships zero `web/` paths), P1 (the real manifest passes); `tests/release-verify.test.js` 16/16 including the new battery case.
### Round 195: The guessed-brain policy becomes one door, and the snapshot sink stops ignoring the pin

**#765 was fixed for `horcrux create`; the same guess was live on `vant snapshot`, and a deeper split-brain sat under it.** Two defects, both silent.

First, `bin/snapshot.js` derived its default sink from `brain.getCurrentBrain()` - the pointer that freezes when `brain.js` loads - instead of the resolver. So `vant snapshot --brain=alpha` (which the dispatcher turns into `VANT_BRAIN=alpha`) sealed a stone into `models/public/vant/boot/`, the DEFAULT brain's boot dir, while the run's own log line said `alpha (models/private/alpha) via --brain`. `lib/brain-path-cli.js` exists for exactly this ("never `brain.getCurrentBrain()`: that pointer freezes"), and this bin had never adopted it. Measured: the stone and its `.sha256` sidecar both landed under `vant`. Now `resolveBrainName()` decides, and the stone lands under `alpha`.

Second, the default sink had no ambiguity guard at all: with `models/state.json` absent and two brains present, `vant snapshot` minted under the default brain and exited 0 - the #765 shape with a smaller blast radius (the payload is unscoped, but `horcrux list` and boot scans file the stone under a brain nobody named). The decision table moved out of `lib/horcrux-safe.js` into `lib/brain-path-cli.js`, the one resolver (re-exported, so every existing caller and pin is untouched), gained `activeBrainContext()` / `activeBrainVerdict()` so a surface reads the runtime through the resolver instead of assembling five inputs by hand, and `snapshot` now runs it before deriving a path. `--force` is the deliberate escape; `--output` needs no guess at all. The refusal keeps the `HORCRUX_BRAIN_AMBIGUOUS` code (409) because a snapshot IS a horcrux.

The trickle was censused, not assumed. `lib/backup.js create()` gathers the whole tree and its default sink is `models/backup/backup-<type>-<stamp>.<ext>` - no brain in the name, so no guess. `vant export bundle` mints an unscoped horcrux plus a registry manifest - no brain-named target. `lib/carriers.js definedBy` records the brain as provenance, and the plate store it writes resolves the same way, so a guess there is self-consistent. The report surfaces (`bin/qc.js`, `bin/summary.js`, `bin/config.js`) print a name and write nothing; they are documented, not guarded.

Pins: `tests/brain-guess-guard.test.js` (19) - the table's verdicts, the runtime reader, and three real CLI runs in a fixture install (refuse, name-and-mint, explicit `--output`). Reverting `bin/snapshot.js` alone fails three of them: G6a shows the pre-fix CLI minting in an ambiguous tree, G7b shows the pinned run filling the default brain's boot dir, and G7 shows the named brain's boot dir staying empty.

### Round 194: The floor lane's other two suites, and one loader instead of three

**Round 193 fixed the shallow clone and one `.ts` import; the floor lane stayed red on two more suites, both the same class.** Once the floor job had full history, its wall ran and failed on `floor (2)` and `floor (5)` alone. `tests/round122-integration.test.js` I3 imported `web/dashboard/src/lib/status-result.ts` directly, the identical trap round 193 fixed in `status-result.test.js`, and `tests/edge-contract.test.js` spawned its child with `--experimental-strip-types` - a flag node 20 does not have, so the child died with `bad option` and all seven edge pins went with it. Both now go through one shared loader, `tests/import-ts.js`, which transpiles with the tree's own `typescript` and rewrites every relative specifier (a `.ts` sibling is emitted beside it, a `.cjs` or `.js` sibling becomes an absolute `file://` URL, so the staged copy resolves from a temp dir). Three sites, one door: a mirror loaded in-process, and the relay handler handed to a child as a plain ESM URL with no runtime flag at all. New `tests/floor-node-parity.test.js` (3) keeps the class closed: F1 stages a fixture mirror that imports a sibling `.ts` and a `.cjs` and asserts the values survive, F2 refuses any suite that spawns `['--experimental-strip-types']`, and F3 refuses any suite that imports a `.ts` path directly. Measured on a real node 20.19.0 binary: the three suites are green (status-result 32, round122 4, edge-contract 7/7), and floor shards 2 and 5 run 147/147 and 149/149 - the same two shards that were the only red jobs on main's push of `7a18216e`. The crashtest lane still passes the flag to its own children (`scripts/crashtest-run.js`), which is not a floor defect: crashtest runs on the default node, not the floor node.

### Round 193: The floor wall's shallow clone, and a mirror pin that no longer needs the runtime's type stripping

**Two mechanical reasons main's `floor` lane had been red since 2026-12-13, both fixed at the cause.** The floor job runs the FULL wall on the declared oldest node (20.19), and two suites could not pass there. First, `tests/history-paths.test.js` grades git history against a frozen baseline, but the floor job was the one wall job still cloning at `fetch-depth: 1`, so it answered `E_BASELINE_STALE: 49 baseline path(s) are no longer in history` on intact history (the same trap the sweep checkout names for the red-team log gate, vant#695). `floor` and `ceiling-wall` now check out full history, and a new structural pin (`tests/wall-checkout-depth.test.js`, 5) refuses any job that runs `node tests/run-all.js` without `fetch-depth: 0` - it names both jobs on the pre-fix workflow, and its census fixtures fail a shallow job while a full-history control passes. Second, `tests/status-result.test.js` imported the browser mirror `web/dashboard/src/lib/status-result.ts` directly, which relies on node's type stripping (added in 22.18), so S12/S12b died with `Unknown file extension ".ts"` on the floor node. The suite now transpiles the mirror and its relative imports with the tree's own `typescript` (a devDependency `npm ci` installs) into a temp dir and imports from there, falling back to the runtime's own stripping when the compiler is absent, so the mirror agreement is still measured on every supported node instead of skipped on the oldest one. New pin S25 exercises the loader on a synthetic `.ts`. Measured before: main `d58bc3c0` red with `floor (2)`, `floor (5)`, `floor (6)` and `ceiling-wall (2)` red the same way on `bd404f96`; the one unrelated failure in that run was `sweep (4)` L1b, a 404ms contended-wait flake under load.

### Round 192: Live board search, views, pins, and drawer; audit export and saved filters; route titles and focus

**Finished the remaining dashboard follow-ups and closed five gaps found by a subagent scan.** Live board: search text and status filters now ride the page URL (`?q=`, `?status=`, `?event=`) with a **Copy link** button; event rows open a **Details** side drawer with full data, status, family link, and pin/unpin controls; pinned events stay at the top when filters change; saved views store filter sets per property and seat in browser storage (up to 12); pausing adds an unread count to the browser tab title; and a **Reconnect** button reopens a stopped stream. Switching the active property clears the old pod's event ring, paused rows, pins, and open drawer. Audit: the pod ledger syncs search, action, and limit with the URL (`?audit_q=`, `?audit_action=`, `?audit_limit=`), saves filter presets per property and seat, and exports shown rows as CSV or JSON with formula-injection escaping and no added data; the admin-only app audit inbox gains search, kind filter, and 50/100/200 limit controls. Frame and accessibility: each route sets its browser tab title from the module registry and composes with the live-board unread count; the mobile module drawer, command palette, account menu, sign-in modal, and event drawer trap Tab and return focus to their opener; the mobile dialog has an accessible name. Docs: `docs/reference/dashboard.md`, `docs/getting-started/setup.md`, and `web/dashboard/README.md` describe the new controls. Pins: live-board and audit module tests plus new `frame-focus`, `frame-page-title`, and `events-stream` test files. Checks: dashboard typecheck, full Vitest, build, `npm run lint:web`, `node tests/dashboard-redteam.test.js`, `npm run lint:docs`, changelog parity, and Freebuff preview checks.

### Round 191: Live board pause and shareable filters, zero-issue dashboard backlog, help and accessibility loop

**Closed the highest-value dashboard follow-ups and cleared the 19-item dashboard backlog.** Live board: **Pause** buffers incoming events and shows how many arrived; **Resume** appends them and updates the count. The selected event group stays in the page link as `?event=<family>`, a `?tour=1` deep link reopens the tour and is then removed from the link, **Pod today** renders for every connected seat using the existing tools query (guest seats see read cards and an honest operator-seat gate for cards like Current era, with no pod call), and every card shows the last-read time. The tour now has five steps for all seats and covers pause, URL filters, and seat-aware Pod today. Backlog: `web/dashboard/src/api.ts` adds a typed `appAudit(limit)` client with timeout, request guard, and typed refusals, and the Audit inbox uses it instead of a raw `fetch`; Config, QoS, and Struct audit show real empty states and Struct audit no longer shows sample rows. Help and accessibility: Settings adds **Help and tours** with a replay link and **Reset remembered view**; the command palette adds Connect, Status, and replay-tour actions; a skip link targets `#main`; Escape closes the mobile drawer only below 640px. Docs: new `docs/reference/dashboard.md` names all 47 routes, with setup-guide and nav updates. Pins: `live-board`, `live-board-tour`, `qos-module`, `command-palette`, `uistate`, new `struct-audit-module`, `app-audit-client`, and `frame-help` test files; dashboard issues regenerated to 0 open across 47 modules with an empty accepted baseline. Checks: dashboard typecheck, full Vitest, and build; `npm run lint:web`, `node tests/dashboard-redteam.test.js`, `npm run lint:docs`, and changelog parity. Preview checks at 1280px and 390px: tour Finish/Skip/flag, pause/resume with buffer count, URL filter survives reload, `?tour=1` reopen and strip, operator and guest Pod today (guest skipped `era_current`), Settings reset clears the remembered view, palette actions, first Tab reaches the skip link, mobile Escape closes the drawer, audit inbox and pod ledger render, no horizontal overflow, and no page errors.

### Round 190: Top-bar account menu and a first-visit live board tour

**Closed the two remaining dashboard parity gaps: sign-out outside Settings, and guided help around the first live data view.** `web/dashboard/src/frame/AccountMenu.tsx` adds an account menu to the top bar. It shows the account role, the active pod, and the seat state, with links to Settings and Connect and a confirmed sign-out action. Signed-out visitors see a sign-in link instead, and a tab-only token gets **Forget tab token**. The shared `signOutSession` helper in `web/dashboard/src/frame/sign-out.ts` now serves both the menu and Settings so the two paths cannot drift. `web/dashboard/src/modules/live-board/tour.tsx` adds a five-step tour for operator seats and a four-step tour for other seats. It opens once on the first connected visit, highlights the matching board section, remembers completion under `bolete-tour-live-board-v1`, and can be reopened from the **Tour** button. The tour covers stream status, Pod today, event filters, event rows and Details, and next-step links. The setup guide documents both features. Pins: `web/dashboard/test/account-menu.test.tsx` (7) and `web/dashboard/test/live-board-tour.test.tsx` (7); `tests/dashboard-redteam.test.js` R8 now grades the shared sign-out helper. Preview checks: desktop and 390px mobile menu and tour render with no horizontal overflow; signed-in sign-out returns to the lander after the session DELETE; signed-out and tab-only menu states work; tour steps, Finish, Skip, persistence, and reopen work. Dashboard Typecheck, Vitest 108 files / 973 tests, build, red-team 8/8, and `node scripts/dashboard-issues.js --check` (19 accepted, 0 new) pass.

### Round 189: Onboarding opens signed out; the root route stops restoring it

**Walking `/onboarding` in the preview caught two first-run traps.** A signed-out visitor saw the lander instead of onboarding, and the "Open the live board" link hard-navigated to `/`, where route memory restored `/onboarding` and put them back on the setup page. `AuthGate` now lets `/onboarding` render before sign-in (with a "Go to sign in" link for account users); every other route still shows the lander. `routeToRestore` never restores `/onboarding`, so finishing setup reaches the live board; the Lander and sign-in card now point to the Connect page instead of Settings. The onboarding page also clears the token input after a tab-only save, labels the pod address input correctly (the button no longer sits inside its label), turns bridge shape/network failures into plain wording, and shows the tab-only and server-bound flows honestly. Pins: onboarding 9, lander 10, uistate 10, plus door-open, live-board, and public-pages green. Dashboard Vitest 106 files / 959 tests green, typecheck and build clean; `node scripts/dashboard-issues.js --check` reports 19 accepted open issues with 0 new.

### Round 188: Guided first-run dashboard onboarding with live progress and setup actions

**Turned the buried Connect page into a guided first-run flow, and put the fix where a disconnected user actually lands.** `web/dashboard/src/modules/onboarding/index.tsx` now renders three steps (Connect to your pod, Add a guest token, Open your board) with a live Setup progress bar computed from real state: a saved direct address, a passing site probe (`/api/health` plus `/api/tools`), and an active seat. Step 1 switches between This site's connection and Direct pod address; the site probe reports the tools count or the exact failure, and the direct probe still saves an address only after `/health` and a usable `/mcp/tools` answer. Commands have copy buttons, pairing and operator links sit next to the token form, and the board step shows an honest EmptyState with links to `/`, `/chain`, `/agents`, and (for operators) `/work`. `NotConnected` now offers Connect your pod, Open Settings, and Check Status; the Frame shows a SetupBanner for signed-in accounts with no pod seat (hidden on `/onboarding` and `/settings` and gone once a seat is bound); LiveBoard's disconnected state links to `/onboarding` and `/settings`. Setup steps are documented in `docs/getting-started/setup.md`. Pins: `web/dashboard/test/onboarding-module.test.tsx` (8), `door-open.test.tsx` (6), and `live-board.test.tsx` (8). Dashboard Vitest 106 files / 956 tests green, typecheck clean; `node scripts/dashboard-issues.js` reports 19 open issues after retiring `onboarding:docs`, `onboarding:empty-state`, and `pairing:docs` from the baseline.

### Docs once-over: complete nav, reference truth, and onboarding accuracy

- Added a nav coverage gate (`scripts/check-docs-nav.js`) so every docs page appears in the manual nav once and every `/vant` nav link resolves.
- Linked the 42 published pages missing from the manual nav, including health, recovery runbooks, release, assurance, and security reference pages.
- Fixed reference drift in CLI, MCP, config, storage, and tool-capability docs; refreshed security and operations counts, ADR evidence, and getting-started setup, sync, and onboarding steps.
- Fixed generator drift in `scripts/tool-contract.js` and broken relative links in `.github/SECURITY.md`; refreshed the stale schema path in `models/public/vant/schema/transport-protocol.md`.
- Trimmed historical and internal-only sections from public docs (automation, bulkheads, web headers, storage, and the NSC9 industrial seed) and recorded page-level removal candidates in the docs review.
- Merged useful content from nine redundant or placeholder pages into existing docs, then removed the pages: release posts, Linear status, Hall of Fame, RPC, branch and coordination deep dives, legal summary, legacy webhook tutorial, and the dated December 2026 tabletop record (archived under `labs/archives/docs`). Updated nav, links, stats, red-team log gate, tests, and clause-registry paths.

### Round 187: Shared frontend request guard, edge throttle and breaker hardening, and full-suite fixes

**Ran the full 822-suite Node wall and the dashboard lint/typecheck/Vitest gates on the merged axolotl tip, fixed every red check, then added the shared browser protection layer and hardened the dashboard edge QoS path.** Full-suite fixes: `E_BRAIN_RUNTIME_STATE` is now a 400 literal in `lib/status-literals.js` (with regenerated `docs/reference/errors.md`, `errors.json`, and dashboard `error-status.ts`), the capability and tool-refusal matrices are regenerated, R14-15 now compares the over-long brain-name fallback against the tree's active brain instead of assuming `vant`; `ci-seed` S2 checks the active brain's seeded state dir rather than assuming a fresh `vant` pointer; and the credit ledger lock waits 5s (not the 500ms default) so a slow fsync peer does not look dead during a concurrent credit. Edge bridge: `rateGate` stays per-IP (an unverified cookie never buys a new budget), returns `Retry-After` plus `retryAfterSeconds`, expires old windows, and evicts one oldest bucket instead of clearing every budget; `forward` rate-limits before the breaker so a refusal does not spend the half-open probe; `breakerGate` allows exactly one half-open probe after cooldown and reports `half-open`. Frontend: new `src/lib/request-guard.ts` gives `exec` and `readJson` single-flight dedupe and a 120-request/10s client burst guard (`E_CLIENT_THROTTLED`, 429 with wait hint), with keys that include the active property, route lane, and token; `safeExternalUrl` keeps non-http(s) links out of `StructAudit`; `readLander` sanitizes legacy KV HTML on read. Audit note: the pod `pipeline.run` QoS layer remains a pass-through, while the MCP door and edge bridge carry the live limits; the VAF/QoS dashboard pages report the protection-layer posture, not edge/door counters. Pins: `tests/status-census-gate.test.js`, `tests/capability-matrix.test.js`, `tests/tool-refusal-matrix.test.js`, `tests/audit-round14.test.js`, `web/dashboard/test/bridge.test.ts`, `web/dashboard/test/lander.test.tsx`, and `web/dashboard/test/request-guard.test.ts`.

### Round 185: Guest brain state leak fix, verified guest binds, refusal details, fetch timeouts, chat tail safety

**Walked all 49 dashboard routes live in the fresh guest lane, an admin lane, and an operator-bound admin lane; fixed a guest brain state leak and several humanization, clarity, security, and QoS gaps.** Guest Search brain for "preview" returned results after Round 184, but also indexed `operator-seats.json` (seat token hashes) and `config.json` (can hold raw secrets). `lib/brain.js` now excludes non-dot runtime state/config files from the corpus, `brain_read` refuses runtime state files (config stays redacted), and `brain_corpus` redacts secret JSON fields. The dashboard verifies account-bound guest tokens against the pod before binding (`E_GUEST_REFUSED` / `E_GUEST_VERIFY_FAILED`; a JSON 200, 403, or 429 accepts, a proxy HTML 200 does not), so fake shape-valid tokens no longer show a saved seat; Settings and Onboarding show the error and keep no bogus tab token. Door refusals keep their plain detail next to the typed code without double punctuation (including the friendly 429 wait wording), browser pod and relay calls time out with clear messages through one shared fallback-safe signal helper, Chat tail polling skips hidden tabs, prevents overlapping reads per channel, and keeps loaded messages on a failed silent poll, the operator token input has a visible label, Forget this device confirms before wiping the device copy, and the address cards share timeout handling. Visible Audit inbox details, Context island rows, Habitats/RLS workspace addresses, Market results and refusal text, and Workbench refusal text now use plain wording instead of raw JSON snippets or typed codes; raw JSON stays only under collapsed Details blocks. Pins: `tests/brain-notes-mcp.test.js`, `web/dashboard/test/operator-seat.test.ts`, `web/dashboard/test/users-typed-refusal.test.ts`, `web/dashboard/test/pod-seat-ui.test.tsx`, `web/dashboard/test/plain-display.test.ts`, and updated dashboard module tests. Checks: 105 dashboard Vitest files (939 tests), dashboard typecheck and build, focused Node suites (`brain-notes-mcp`, `audit-round20-mcp`, `search-depth-mcp`, `search-answer-truth`), `npm run lint:changelog`, and live preview guest/admin/operator walks pass. A live slow-pod pass held `/api/mcp/exec` past the fetch cap and showed Chat's 15-second timeout refusal; a hidden-tab tail pass sent no polls while hidden and resumed one poll after returning visible.

### Round 186: The knob census told two lies, in opposite directions

**Walked the declared-knob scan (`scripts/scan-config-readers.js`) against the two knobs it was reporting as GAPs, and both answers were wrong — one knob really did gate nothing, the other gated a publish loop the scan could not see.**

`escrow.persistBudgets` / `VANT_ESCROW_PERSIST` was the real one. The knob is declared in the ENV registry and the settings table, defaults to `true`, and is documented as the switch that keeps budget rows out of the brain — and the `Escrow` constructor never consulted it: `persistBudgets: options.persistBudgets !== false`. An operator running an ephemeral or read-only install set the knob and still got a disk write on every spend. It is the same miss round 394 fixed for `escrow.defaultBudget` one line above it, and the same law: a declared knob with no reader is a lie. The constructor now resolves it from config by presence (so an explicit `false` is a posture, not an absence), and a caller's explicit value still wins.

**A third lie sat in the lane itself: the row gate made the house's own promotion impossible.** Opening the axolotl -> staging promotion (302 commits) failed `ci` with ~40 `UNCLASSIFIED lib/<module>.js` findings and a `SENSITIVE-GAP-TOUCHED lib/backup.js`, none of them from that PR's code: the gate diffed the pull request against its OWN base (`git diff origin/staging...HEAD`), and `staging` lags `axolotl` by 302 commits, so every module in the tree read as introduced by the promotion. The gate's question is "what does this CHANGE introduce", and for a promotion that is what the reviewed tip does not already carry - a module that landed on `axolotl` months ago was gated when it landed. The step now diffs a `staging`/`main` PR against `origin/axolotl`, and keeps the PR base as the default for every other PR (and as the fallback when `axolotl` is not an ancestor of HEAD, which is the conservative direction). Pins: `tests/promotion-row-gate.test.js` (4) - the gate still runs, the PR base stays the default, a promotion selects the tip, and the shell rule is graded in a throwaway repo (identical promotion diffs empty, a post-tip module still shows).

`msg.maxPublishDepth` was the false one. The census said "no consumer names the depth" while `lib/msg.js _publishMaxDepth()` passes it as the guard override on every publish, and `tests/depth-limit-truth.test.js` already pinned both directions. The scan could not see the read because it is a section read (`config.get('msg')`), not a key-name read, so the entry is now an allow that names the consumer and the pins behind it. A census that cries wolf trains its reader to ignore it — the same failure `bin/sweep.sh` had in round 10.

Measured after the fix: `node scripts/scan-config-readers.js` reports 96 declared, 81 read (was 80), 15 allow-listed, 0 unread, and one honest GAP left (`test.mode`, whose `isTest()` still gates nothing). Pins: `tests/escrow-persist-knob.test.js` (5) — the knob reaching the constructor and answering memory-only, an explicit caller value winning, the untouched default still persisting, the census naming neither knob as a gap, and the depth knob blocking a nested publish (the corroboration that the removed GAP was false); the two knob pins are red against the pre-fix module. `tests/scan-config-readers.test.js` keeps the recorded GAP list honest (`['test.mode']`).

### Round 186k: `horcrux create` names the missing terminal (#766)

The `--help` half of this branch had already landed on `axolotl` (`c7b184fd`); what remained was the *silence*: a non-TTY `create` with no password printed `❌ Password required` and nothing about why no prompt appeared. It now says so on stderr — "no password and stdin is not a terminal, so there is nobody to prompt" — so a CI log or a piped invocation explains itself instead of looking like a hung prompt.

Pins: `tests/horcrux-create-guard.test.js` G8/G8b (`create --help` exits 0 with the usage block, and `--help` is never taken as an output path) and G9/G9b (non-TTY, no password → exit 2, names the terminal, mints nothing). G9 fails against the pre-fix CLI; G8/G8b are regression controls for the already-landed half.

### Round 186l: `horcrux create` no longer guesses which brain it captured (#765)

When `models/state.json` is absent the brain resolver still answers a name — its `source` reports `models/state.json` even for the fallback, so nothing in the resolver's answer said "this is a guess". In a tree holding several brains, `vant horcrux create` therefore minted a stone for the DEFAULT brain: it verified (the bytes were real) and described a brain the caller never named, with no error anywhere. The worst failure shape for a backup.

A guessed brain is now allowed only when the guess cannot be wrong: no brain directory yet (a genuinely fresh install — the documented first mint), or exactly one. More than one, and `create` refuses with `HORCRUX_BRAIN_AMBIGUOUS`, names the candidates, and points at both escapes: `--brain=<name>` (the dispatcher's global channel, which sets `VANT_BRAIN`) or `--force` to accept the default on purpose. The guard runs before the password prompt and before the overwrite guard, so an operator never authenticates to learn the target was ambiguous.

Found while fixing it: `create` read its positionals by INDEX, so a flag in slot 1 shifted everything — `create --force <path>` ignored the path, and `create --brain=vant <path>` passed the PATH as the PASSWORD. Positionals are now the non-flag arguments.

Pins: `tests/horcrux-create-guard.test.js` G10a–G10g (the decision table), G11/G11b (the real CLI in a repo-shaped temp tree: refuses, mints nothing), G13 (a flag before the path does not hide the path), G14 (naming the brain opens the guard). 10 of them fail against the pre-fix tree — G11 reproduces the reported defect exactly, minting a stone into the ambiguous tree. The class also gets an attack home: `packs/public/vant-brain` row `horcrux-create-refuses-a-guessed-brain` (REFUSED), and `lib/horcrux-safe.js` is classified `storage` in the adversarial row map, so the next change to the guard cannot land unexamined.

### Round 186j: `record-alg` minted a record under an unknown algorithm id (#773)

**`statusOf()` answered `undefined` — a verdict outside its own vocabulary — and `seal()` went on to mint.** `ALGORITHMS` is a plain object literal and every lookup indexed it directly, so `ALGORITHMS['__proto__']` answered `Object.prototype`: a truthy non-entry that slipped past the `if (!entry) return 'unknown'` guard. `entry.status` was then `undefined`, so `seal()` skipped every refusal branch (it tests `'unknown'`, `'unsupported'`, `'deprecated'`) and signed the body under that id — directly contradicting the module's own guarantee that an unknown algorithm is never minted.

The consequence is silent evidence loss, not forgery: `verifySealed` refuses such a record (`not-a-signature-record` / `alg-unavailable`), so a caller gets a "successful" seal that is permanently unverifiable. `algorithm()` also returned a bogus descriptor (`{kind: undefined, status: undefined}`) instead of `null`, and `deprecate('__proto__')` returned true.

Fixed with one own-property accessor (`_entry`) used by `statusOf`, `algorithm`, `deprecate`, `seal`, `verifySealed` and `registerAlgorithm`. Pins: `tests/alg-agility.test.js` A13a–A13e — four fail against the pre-fix module (`seal` printed `MINTED alg=__proto__`), the fifth (verification stays closed) holds both ways by design. Neighbours green: mesh-team-snapshot 6, mesh-team-snapshot-wire 1, alg-agility 60.

### Round 186i: A team-scoped payload now reaches a ring member by default (#769)

**The widening existed, tested and correct, behind an opt-in nobody would guess.** `lib/scope.js` widens `canAccess` on a local resolve MISS for a `team:` owner matching the topology's `jv.team`, for the node's OWN principal only — but it required `VANT_SCOPE_LOCAL_JV=1`, default OFF. So in a real ring the host broadcast, every member acked `{received:true, handlers:1, dispatched:0}`, and only an operator who knew the variable ever saw a payload: scoped traffic was a silent no-op out of the box (#769, reproduced on the four-node dogfood).

**The vetted artifact is the proof.** `genesis accept`/`admit` persist the JV only after vetting the host's ack, so a topology that carries one is itself evidence of membership. The env var is now a **kill switch** (`0`/`false`/`off`/`no`), not a prerequisite; anything else — including unset — leaves the widening on. A tree with no genesis topology (every single install) is unaffected, because there is no JV to match. The widening stays narrow: a resolve MISS only (a local denial is never overridden), `team:` owners only, the node's own principal only, so it still cannot enumerate a team.

Pins: `tests/scope.test.js` grades the decision in five pure cases (default admits the node; every kill-switch spelling disables; self-only; a local denial is never overridden; no topology = no widening) and `tests/mesh-team-scope.test.js` drives the real two-process wire, where M3 now asserts the DEFAULT dispatches. Reverting `lib/scope.js` fails the default pin in both suites (`received:true, handlers:1, dispatched:0` on the wire). Neighbours green: crew-bus 21, genesis-ring 10, genesis-ceremony 5, genesis-snapshot 11, teams-refresh 6, org-sync 9, consensus-read-scope 9, agora-sync 8, agora-distributed 8, forum-trail 3, messaging-envelope 35, market 23, mesh-isolation 4.

### Round 186h: The gate's machine-readable mode was not machine-readable, and two pins outlived their backlog

**`node scripts/dashboard-issues.js --json` is documented as "the report on stdout". It is not parseable.** `build()` loads lib modules that print at load time — `lib/compute.js` logs one `[COMPUTE] Loaded connector: <lang>` line per connector — so the report arrived behind a wall of chatter and `JSON.parse` failed on line 1 (`Unexpected token 'C'`). Found the moment a script consumed the documented mode: filing the dashboard backlog as GitHub issues (#770). `--json` now captures stdout for the duration of the build and replays it to stderr, so stdout carries the report alone; the diagnostics still reach the operator.

**Two pins in the same suite had gone stale, and the suite was red on `axolotl` itself.** `I6` asserted `baseline.accepted.length > 0` and sliced it, so once `377f3a16` drained the backlog to zero the pin could no longer prove the gate refuses anything — it failed with "the baseline is empty, so this pin proves nothing". `I8` asserted three findings were still `open`; they were fixed, so it failed too. Both graded the tree's backlog instead of the law: `I6` now drives both gate directions against a temporary baseline (one that names a row the tree does not have must exit 1; the baseline that matches the tree must exit 0), and `I8` grades the durable verdict (these rows must not be `open`, so a reintroduced bare fetch reopens its row). New pins `I12`/`I13` fail against the pre-fix script. 13/13 green.

The round's two open findings were filed rather than fixed, because both need a decision this agent should not make alone: **#768** the git history still carries 162 private brain paths (a `git filter-repo` rewrite is destructive and needs the operator), and **#769** team-scoped payloads do not cross installs in a ring (a federation design choice: gossip the roster, or let a member trust the JV it acked).

### Round 186g: A vendored component was edited in place, and the crashtest harness caught it as a "shape flood"

**The crashtest gate's phase B went red with a finding that read like twelve unrelated ones: "request-shape flood broke 15 probe(s) across 18 route(s) - first: kit-vendor-ring duplicate key (2x): 500".** The query shape was innocent. The route it landed on runs `scripts/vendor-relay-kit.js --check`, and that check had been failing since `f127e6e1` ("fix: harden dashboard guards"): that commit added a `safeExternalUrl` guard for the STRUCT feed's `sourceHref` href, but it added it to the VENDORED copy (`web/dashboard/src/frame/StructAudit.tsx`) and imported `../lib/safe-url` from the frame. Two laws broke at once - the kit head (`web/kit/components/struct-audit.tsx`) never received the guard, and a vendored copy is not allowed to reach frame-local helpers, because the ring regenerates it from the kit head and would silently revert the fix on the next `node scripts/vendor-relay-kit.js`.

The guard now lives in the kit head as a pure inline helper (a 12-line function, no import - the file is copied into two frames and must stand alone), and the ring was regenerated: the vendored copies and their `.sha256` sidecars are byte-identical to the kit heads again. The real defect was never the query: a `javascript:`/`data:`/protocol-relative `sourceHref` from a remote STRUCT feed would have reached an `<a href>` unguarded the moment anyone re-vendored.

A third stale artifact surfaced on the way: the SBOM restamp dropped the component count from 184 to 182 (the dependency merges genuinely removed two packages), which turned `license-policy` red on a literal `components === 184`. The pin now grades the property — every component allowed, with a floor so a gutted SBOM cannot pass — because a count literal makes every dependency bump a red suite.

The ring had no direct suite either, which is why a broken vendored copy read as a flood of 500s instead of one file name. `tests/kit-vendor-ring.test.js` (6 pins) answers it directly: the script agrees the ring is clean, every vendored copy is byte-identical to its kit head, every sidecar names its own bytes, the pin discriminates on one mutated byte, no vendored component imports a frame-local path, and the feed href reaches `href` only through the guard. Five of the six fail against the pre-fix tree. Before: `node tests/ci-crashtest-gate.js --phase=b --shard=2/4` RED (one library finding). After: GREEN.

### Round 186f: The sign-in lane was the one door with no clock, and the census learned to attack

**Read the dashboard as a team-versus-T comparison again, this time with the census turned on itself: thirteen red-team checks over the 47 modules AND the client infrastructure (edge, frame, lib, app), 1375 rows, 21 open.**

The value of a census is that its checks can fail, so the round started by attacking the tree the way an outsider would. Two findings, one class:

**The sign-in and settings lane was the only fetch lane in the dashboard with no clock.** Round 185 gave the browser's pod and relay calls one shared fallback-safe signal helper (`timeoutSignal`), and the modules use it — but the auth path never did. `AuthGate` probed `/api/auth/session` twice, posted `/api/auth/request-otp` and `/api/auth/verify-otp`, and bound `/api/session` all with a bare `fetch`; the sign-out in `settings/confirm.tsx`, the lander read/write/delete, the build-stamp read in `Frame`, the two `dashboard-settings` calls, the relay capability probe, and the raw `/api/audit?limit=50` were unbounded too. A wedged edge therefore left the sign-in screen spinning with no refusal and no recovery — the exact surface an attacker stalls, and the one surface where "wait forever" looks like a normal login. All 16 call sites now carry `signal: timeoutSignal(...)` (8s for probes, 10s for auth, 15s for the lander write).

**The one HTML sink in the client is a contract, and the contract is now graded where it is enforced.** `Lander.tsx` injects `custom.html` with `dangerouslySetInnerHTML`, which is safe only because the edge strips the lane at write (`functions/lib/lander.ts sanitizeOwnedHtml`). A client-side scan cannot prove that, so the census grades the WRITE path (`sanitizer-wired`, blocker) and marks the client sink `justified` with the sanitizer named as evidence: removing the server strip flips both rows, which is the pin that keeps the pair honest.

The rest of the tree answered clean, and that is now a recorded fact rather than an opinion: no `eval`, no `new Function`, no `postMessage` listener without an origin check, no `iframe`, no secret-shaped literal or `VITE_*SECRET` in the bundle, no credential in a log line, no wildcard CORS, no session cookie missing HttpOnly/Secure/SameSite, every `target="_blank"` carries `rel=noopener`, every storage key is namespaced (`bolete-*`), and every destructive verb sits behind a confirm.

Pins: `tests/dashboard-redteam.test.js` (8) — the hostile fixture fires all twelve pattern checks, the disciplined form of the same code passes all of them, the sanitizer pair flips both directions, a cookie built by a helper is graded where the helper lives, a forwarded options object is justified only when a signal is threaded, every team carries all thirteen rows, the live tree has no open red-team finding, and the sixteen bounded call sites still carry their signal. R7 and R8 are red against the pre-fix tree. `tests/dashboard-issues.test.js` 11/11 (I3 now accepts the declared infrastructure lanes). Dashboard Vitest 105 files / 939 tests green, typecheck clean, `DASHBOARD ISSUES: PASS (21 accepted open issue(s), 0 new)`.

### Round 186b: The cadence gate re-graded three hundred merged commits

**The promotion passed the row gate on its second run and then failed `CADENCE: FAIL (70 findings)` - every finding a PREFIX refusal against a commit that landed months ago.** The same class as the row gate, in a second gate: the PREFIX rule grades what a pull request introduces, and a promotion's range (`staging..HEAD`) is the whole 302 commits behind it, so history that was subject-graded when its own PRs landed on `axolotl` was re-graded as if the promotion had authored it. The remedy the finding asks for - renaming 302 merged commits - is not one, so the promotion could never pass.

The subjects now come from the reviewed tip (`origin/axolotl`, overridable with `--prefix-base`) when the base is `staging` or `main`, guarded by an ancestry check; a hotfix promotion, whose range has no reviewed tip, keeps the full range - the conservative direction. The FILE list stays on the PR base, because a promotion's own diff IS the whole delta and that is what the changelog and code-touch rules should see. An empty subject range is now the correct state for a promotion rather than "the PR carries no commits to grade". Pins: `tests/promotion-cadence.test.js` (4) - the promotion grades clean against the tip, the same promotion with no resolvable tip still fails, a commit the tip does not carry is still named, and an ordinary work PR into `axolotl` still grades every commit it carries (the control); the first is red against the pre-fix script. `tests/cadence-gate.test.js` 22/22 unchanged.

### Round 186c: The base exam graded the promotion with a three-hundred-commit-stale ruler

**The third gate of the same class: `crashtest-base` materialised the merge base's packs and expectation tables, overlaid the PR's `lib/` and `bin/`, and ran the contract table - which for a promotion means grading today's code with the exam written before it existed.** The lane's own comment says why it exists ("the base's exam vs the PR's code"): it catches a PR whose lib change breaks an expectation the base still holds. For a 302-commit promotion the merge base predates the packs entirely, so the answer is noise. It now materialises the reviewed tip for a `staging`/`main` PR, guarded by an ancestry check, and prints both refs (`exam tree: <sha> (merge base was <sha>)`) so a reader can see which ruler was used; a hotfix promotion keeps the merge base.

That is the third gate in this round to ask a promotion the wrong question, so the class is now pinned rather than the instances: `tests/promotion-gates.test.js` (4) scans every workflow step that reads the PR base and answers a verdict about the change (a row gate, a cadence, a base exam) and refuses one with no promotion branch, refuses a promotion branch that selects the tip without an ancestry guard (the guard may live in the step or in the script it runs), and refuses a stale informational allowlist. Verified discriminating: restoring the pre-round workflow flips two of the four. `tests/promotion-cadence.test.js` 4/4, `tests/promotion-row-gate.test.js` 4/4, `tests/cadence-gate.test.js` 22/22.

### Round 186d: The base tip's red, fixed at its cause (three mechanical gaps, one missing seat)

**The axolotl tip was red before this round touched it** (`E_BRAIN_RUNTIME_STATE` at `mcp.js:417` unmapped to a status, two generated matrices stale, and four `vant-dashboard` rows that had never passed). A red tip blocks every promotion, so each is fixed where it broke rather than waived:

- `E_BRAIN_RUNTIME_STATE` is an input refusal (a runtime-state file is not a brain note) and now answers 400 in `lib/status-literals.js`; the status census and the VAF blocked-code contract both go green.
- `labs/capability-matrix.md` and `labs/tool-refusal-matrix.md` regenerated from their own scripts (`node scripts/{capability,tool-refusal}-matrix.js`) - the committed pages had drifted from the tables they render.
- The four `vant-dashboard` rows (`token-source-order`, `bound-token-property-scoped`, `token-intake-binding-law`, `disabled-account-knee-fail-closed`) drove property-scoped doors without seating the two things those doors need: the site origin (`VANT_PROPERTY_<ID>_ORIGIN`, absent = a documented 503) and the pod's `/mcp/exec` seat check (offline = DNS, so the door correctly refused `E_GUEST_VERIFY_FAILED`). The pack now seats a `PROP_ENV` for every shape that names a `property:`, and the run root's `dash-auth` arm accepts an opt-in `podStub` (a stub-miss answers a typed 599, never a hang) so the ride models a configured site and a reachable pod. All four rows now return real REFUSED verdicts instead of never-armed noise.

Verified: all four crashtest shards GREEN, `crashtest-packs` 498/498, `crashtest-warning-census` 8, `crashtest-shard-plan` 12, `status-census-gate` 7, `vaf-blocked-contract` 6, `capability-matrix` 24, `tool-refusal-matrix` 5.

### Round 186e: The new dashboard work read as a backlog (lanes, teams, and 517 issues)

**Asked to read the new dashboard work as a team-versus-T comparison and to stack up issues, the honest first answer was that no model existed to stack them in.** Every claim about a module lived in a different file: the registry knows the route, `labs/dashboard-coverage.json` knows which door tools a module "guides", `web/dashboard/test/` knows the pins, `packs/public/*` knows what is attacked, and the docs know which routes an operator can look up. Nothing joined them, so a module could ship a control calling a door verb that does not exist, or a coverage row claiming a guided tool the UI never references, and the frame would still render it.

`scripts/dashboard-issues.js` is that model: one issue per (module, check), twelve checks, deterministic, with the registry's own sections as LANES (a dept in the teams vocabulary), each module as a TEAM, and each issue a work item owned by it. `--seat` materialises the chart through `lib/teams` in a scratch brain (org `vant-dashboard`, 3 depts, 47 teams), so the census can be read as an org chart instead of a list.

The checks and what they ask: `manifest` and `route` (a folder and a registry row exist for each other, the route is absolute and unique), `door-verb` (every `exec("<verb>")` is a registered tool), `guided-honoured` (a `guided` coverage row names a tool the module actually references - `unproven` when a dispatch table makes that unprovable statically), `pin`, `crashtest` (every door verb the module calls is named by some shipped pack), `refusal` (it renders what it receives), `no-raw-fetch` (door calls go through `exec()`, where the property scope and the build stamp live), `seat` (a writing surface says what a guest sees; a read-only module has none to declare), `empty-state`, and `docs` (a docs page names the route).

Measured on the tree: **517 issues across 47 modules and 3 lanes, 21 open**, every open one verified by hand before it was accepted into `labs/issues/dashboard-baseline.json`. The team-versus-T read the round was asked for is the pair report: `organizations` (the teams surface) 10/11 with a docs gap, `traveler` (T) 11/11. The open backlog is 15 undocumented routes, one module with no pin (`struct-audit`), one raw `fetch("/api/audit?limit=50")` that bypasses the shared client, and five modules with no empty state. Two classes of false positive were found and closed before freezing the baseline: `context` renders through the shared `ToolReadCard` (so it does have a refusal surface), and `onboarding`/`settings` probe an origin that is not bound yet (so `exec()` cannot address it - verdict `justified`, with the reason in the row).

Pins: `tests/dashboard-issues.test.js` (11) - the census covers every registry module, every issue carries a lane/team/check/severity, the lanes are the registry's sections, two builds agree, the committed report matches the tree, the gate refuses a baseline that hides an open issue (through a child process, so a gate that always exits 0 cannot pass), the baseline and the tree agree, the three verified findings are open, and the three false-positive classes stay closed. Gate: `npm run lint:dashboard-issues` + the suite, wired into the `ci` job.

### Round 185: The egress filter could not see the shape a request actually has

**Started as round 183; the dashboard lane took 183 and 184 on the base while this was in review, so the entries are renumbered here.**

**Walked the outbound secret filter (#584) against the bodies it exists for, and found the assignment pattern matching only the one spelling nobody sends.** `secret-assign` was written as `key[:=]"value"`: quotes around the VALUE and none around the KEY. That is the YAML spelling. A JSON body quotes its key, so the closing quote sat exactly where the pattern demanded a colon (`"api_key": "..."` never matched), and an ini/env line has no quotes at all (`OPENAI_API_KEY=...` never matched). The entropy heuristic covered the gap only for long high-entropy values, so a 32-character hex key (exactly 4.0 bits per character, under the 4.2 floor) in a JSON body was invisible end to end - and that is the shape every model request body carries.

Measured before the fix: `{"token": "0123456789abcdef0123456789abcdef"}` scanned clean, `{"api_key": "abcdefghijklmnop"}` scanned clean, `OPENAI_API_KEY=...` scanned clean. Only `key: "value"` was seen.

The pattern now allows the key to be quoted and the value to be quoted or bare, and a bare value must carry a digit - without quotes a long identifier (`process.env.GITHUB_TOKEN`, `config.resolveFilenamePassword`) is indistinguishable from a literal, so it is not a finding. Two follow-ons the wider match exposed: the key boundary had to stop being a `\b` (a compound name like `OPENAI_API_KEY` has no word boundary before `API_KEY`, which is why the env-var spelling was unreachable even after the quote fix), and overlapping spans now resolve by PRECEDENCE - a known shape (`github-token`) outranks an assignment that swallowed it, and an assignment outranks the entropy heuristic that starts at the `=`. Without that, `github_token = ghp_...` redacted to `github_[REDACTED:secret-assign]`: the token's own category lost, and the redacted text kept a fragment of the key name.

The same table lives in `scripts/scan-leaks.js` (the repo leak scanner), so both surfaces got the fix; the repo scan now reports ~30 more assignment hits, all fixtures in `tests/`, `packs/` and `scripts/`, 90 info and 6 warn, zero fail. Pins: `tests/egress-filter.test.js` E15 (JSON and ini shapes), E16 (a hex key entropy cannot see), E17 (a known shape outranks its assignment), E18 (an identifier expression is not a secret); `tests/scan-leaks.test.js` catches a JSON and an ini assignment and refuses a variable reference. E15/E16 are red against the pre-fix module.

### Round 185b: The base tip's own wall, and the sixteen suites it was failing

**Ran the full wall on the axolotl tip before touching anything else: 820 suites, sixteen red, none of them from this round's work.** They sorted into six causes and each one was fixed at its own cause rather than waived.

Five were generated artifacts that had drifted from the code they describe, so the fix is the generator, not a hand edit: `labs/capability-matrix.md`, `docs/reference/errors.md` plus `errors.json` and the dashboard's `error-status.ts`, the `web/home` stats feed, and `docs/reference/tool-capabilities.md` (the page had three tools whose verdicts moved).

Two were real code defects of the kind the gates exist to catch. `lib/primitives.js` carried a raw `throw new Error` in `readFileSync`'s argument check - the module's one documented bootstrap window covers the two `atomicWriteFile` refusals by exact message, and this was a third. The check is gone: `fs` answers a non-path with its own coded `ERR_INVALID_ARG_TYPE`, and that is the module's stated contract (an fs error keeps its code). `lib/tmp.js` logged an audit row inside an empty catch with no census note; the note is there now, saying why a ledger lock timeout must not fail a put that already landed.

Three were test contracts that no longer matched the product. The tmp space set is closed to `workspace` and `shared` (round 177), so the helper pin that built a `TmpSpace` named `r121-helper-probe` now uses `shared`; the brain-admin pin asserted a `models/tmp-space` directory it never created, and now mints it; and `cross-platform` carried an ALLOW row for a `lib/brain.js` line that no longer exists. `red-team-log` L4 assumed full history and called a dead SHA "does not resolve" - on a depth-1 clone the honest verdict is `unverified`, which L10 already pins, so L4 now asserts whichever verdict the tree can support. `crashtest-coverage` gained the two new modules as recorded baseline gaps, and the `vant-authority` pack's expected operator allowlist gained the four tools round 179 added on purpose (`pairing_voucher_redeem` and the three reviewed `/files` tmp writes).

One was a genuine gate blind spot, and it is the interesting one. `lib-status-table` L17 asks "is every declared code still carried by a `lib/` site?", and it was failing on five `E_OBJECT_*` rows - because `lib/objects.js` carries its codes in an object map (`const CODES = Object.freeze({ SHAPE: 'E_OBJECT_SHAPE' })`) and throws them through a helper (`coded(CODES.SHAPE, ...)`), which the census could not follow. It followed scalar constants only. The census now resolves an object-map member in both shapes (`code: MAP.KEY` and `helper(MAP.KEY)`), scoped to codes the status tables already declare. The scope is deliberate and measured: following every map-borne code surfaces 50 undeclared ones across `carriers.js`, `zip-store.js`, `restore-verify.js`, `limits.js` and `anomaly.js`, each of which needs its own 4xx-or-fault decision - that classification is its own pass, and the number is written into the census header so it is a recorded gap rather than a silent blind spot. `E_OBJECT_STORE` was the one code in that family that is a true fault, and it is on the fault allowlist with its reason.

Checks: all sixteen suites green, plus the neighbours they touch (`primitives`, `objects`, `tmp-safety-rules`, `config`, `storage`, `status-census-gate`).

### Round 185d: The base tip's four red suites, and the two classes behind them

**Merged the base (`56deb90a`) into this branch and found its own wall red: six suites, four distinct causes, none of them from this round's work.** Two were mechanical, two were classes worth naming.

The mechanical half: the npm tarball's entry ceiling said 700 while the tree packs 702 (`ci` refused the artifact), and the committed capability matrix and error-status table had both drifted past a generation (the base's own `sweep` shards were red on the same rows). The tarball ceiling moved to 720 in round 185b; the two generated files are regenerated here, and the threat-model anchor moved with them (`lib/storage/file.js:488` -> `:495`, the line the base's isolation commit shifted).

**The first class: `read()` answering null for a directory turned "exists and cannot be read" into "fresh install".** The base's Files-UI fix made `FileStorage.read()` return null for a directory instead of throwing EISDIR, which is right for a viewer and wrong for every writer that treats null as "no rows to merge". Two of them are destructive: the escrow store handed out the DEFAULT budget over rows nobody could read (and `save()` then tried to write over the directory, refusing only at the rename with `EISDIR`), and the islands manifest replaced a path it could not read instead of refusing with `E_ISLAND_MANIFEST_UNREADABLE`. Both now ask whether the path EXISTS before calling it absent - the same distinction `has()` already answers - and the base's own pins (`audit-round47-escrowcorrupt` E6, `islands-truth` I7) are what caught it.

**The second class: a pin that pinned an address.** `tests/deadlines.test.js` D8 pinned the four deadline-free calls by `file:line`, so every unrelated edit above a call turned the census red while the thing worth pinning - which four calls carry no deadline - never changed. It now pins the identity (`file :: call`): a new gap, a removed gap or a changed call still fails; a moved line no longer does.

**And the defect the base's own stack law caught:** popping the ACTIVE brain left the pointer dangling. `removeBrain()` spliced the stack and persisted it but never retargeted `currentBrain`, so `models/state.json` named a brain the stack no longer held - exactly the invariant issue #112 pins ("the stack contains its active brain"). The pointer now follows the new head, and both hydrate paths heal a state file that drifted before the fix. The pin drives a real push/switch/pop and was proved to fail on the pre-fix module (`the pointer still names the popped brain: rb-brain-stack`).

### Round 185c: What CI could see and the local wall could not

**The branch went red on CI for three things no local run measures, and each one was a real gap rather than a flake.** The first is the adversarial row gate (vant#693): a changed `lib/` module must be classified in `scripts/adversarial-row-map.json`, and a sensitive one must cite a shipped attack row. `lib/egress-filter.js` was a recorded gap, so touching it failed - which is the gate doing exactly its job on the pass that fixed the filter. The row now ships: `vant-spine/egress-assignment-shape` scans a JSON body, an ini/env line and a hex key that entropy cannot see, and pins that a known token shape keeps its own category while an identifier expression stays untouched. `lib/primitives.js` and `lib/tmp.js` were unclassified; both are storage, both carry audited no-row annotations saying where their contract is pinned and why a pack row would duplicate it (the tmp tool rows in `vant-authority` reach the module without naming the file).

The second is the crashtest shards, which arm probe routes the pack battery skips locally, and two probe families had rotted against product changes. `brain.updateMyStuff` - removed with the myStuff/yourStuff/dropbox spaces in round 177 - was still seeding the load-circuit and remote-cache probes, so those rows died with `brain.updateMyStuff is not a function`; they seed through `brain.writeTo` now, the API that replaced it. And `canDelete` - gated behind the sandbox in round 177 - was missing from the capability grant of both the tmp-space child and the api-object probe, so their delete legs answered `EPERM: canDelete not allowed` and a working round trip read as a broken door. Shards 3 and 4 now grade clean.

The third is the `brain_state` shape, and it is the one worth keeping: the answer used to be whatever `neurons` the state file held, so a brain that never wrote neuron state answered `{synapses, attention}` with no `mode` - the shape depended on who wrote last, and a clean CI brain failed an assertion the operator's own brain passes. `getNeuronState()` now guarantees the shape (`mode`, `synapses`, `attention`) whatever is on disk, with the current mode as the fallback. The pin asserts the guarantee; its provenance is the shard-4 log rather than a local red, because this tree's state file carries a `mode` and a locally reverted module cannot reproduce the failure.
### Round 184: Sign-out walk, remaining operator multi-option forms and guest read variants; rerank string docs and dotfile corpus leak

**Tested the viewer Sign out flow safely and finished the remaining operator form options and guest read variants live, fixing two backend gaps.** Sign out was tested on the viewer session: the modal cancels with Stay signed in, confirming sends `DELETE /api/auth/session` (200), clears the session cookie, and lands on the sign-in screen; the separate admin session stayed valid after restoring its cookie. Operator forms exercised end to end included the full Streams queue lifecycle (lease, release, complete, fail, delete), all budgets/settlements read actions plus write-form validation, Security sudo reads and review validation, RLS/Habitats verify and enforce checks, every Brains tab action (all 8 search-depth modes, note files, brain admin, stack/evolution, memory), Tools review-and-confirm execution, and Governance, Trust, Forum, Market, and Resolution forms. Guest read variants covered every Brains tab, Consensus status filters and agent view, Market type filters and details, Workbench task detail, Traveler invalid history refusal and packet list, and Onboarding token validation. Fixed two gaps: `vant_rerank` now normalizes plain string documents to `{ content }` rows so the dashboard Rerank documents action returns scored content rows instead of character-indexed keys; `brain.readDir` now skips dotfiles, so runtime state files such as `.audit.json` no longer fill the search corpus and context (which made every guest search exceed the 256 KiB response cap with `E_GUEST_RESPONSE_CAPPED`). Pins: `tests/search-depth-mcp.test.js`, `tests/brain-notes-mcp.test.js`. Checks: those Node tests, lint, changelog parity, and live preview checks pass.

### Round 183: Full live dashboard walk in guest, operator, and admin modes; proto loading, Chain probe, and directory reads

**Walked every dashboard route and interactive form in the guest, operator, and admin lanes against the live dev pod, then fixed three gaps the walk exposed.** Chain's connection probe now checks for an active pod seat before calling the relay: with no guest or operator seat bound it disables the button and says to bind a seat in Settings, instead of showing a misleading HTTP 401 sign-in refusal. Agents' Load proto now searches the same brain-scoped and legacy roots that List protos scans (plus the bundled models store), so listed protos such as `engineer` load instead of returning `NOT_FOUND`. `FileStorage.read()` returns null for a directory like an absent file, so clicking a directory entry on Files shows no content instead of letting `readFileSync` throw EISDIR into the MCP door. Live checks covered guest settings bind/release, chat read and tail, forum read, consensus read/filter/viewer, market browse, workbench tasks, traveler history/list, brains notes/search, agents protos, and all role gates; operator streams create/enqueue/poll/delete, sources/resolution ledger writes, budgets and settlements reads, security/sudo check, RLS/habitats checks and roles action, objects define/attach/detach/delete, nature flick and refused auto-pursuit, rules checks, files tmp put/read/delete/clear, traveler send/hop/carry/history/audit, carriers history/stamp/share preview, guests invite/remove, pairing voucher create/hide/invalid redeem, market lookups, settings private-models toggle, brains notes/search/note read/admin backups/stack/memory stats, and read-only page refreshes. Pins: `web/dashboard/test/chain-module.test.tsx`, `tests/agents-split.test.js`, `tests/storage.test.js`. Checks: focused Node tests, dashboard chain Vitest, dashboard build, and `npm run lint` pass.

### Round 182: Live preview write walk for guests, lander, and market; canTrade grant; fs census

**Ran the next live preview write flows against the dev pod, fixed the stock operator grant for market trade, and cleared the fs census lint failure.** Guest invite shows the one-time token and adds the guest to the roster; revoke removes access at once. Lander save shows the custom HTML and Markdown on a signed-out page; reset restores the built-in page. Market trade refused `CAPABILITY_NOT_ALLOWED` because the `vant init` operator grant and legacy grants lacked `canTrade`; added `canTrade` to the fresh grant and a version 2 migration rule in `lib/operator-capabilities.js` (explicit `canTrade: false` stays false), so boot hydration and an `init` rerun upgrade existing installs. After restarting the dev pod, a live trade completed (`trade_3e2e6dd7`), and live skill listing, buy, delivery, and confirm settlement succeeded (`trade_ec705e36`) with the skills gate restored off. Moved `lib/objects.js` sync reads to a new `readFileSync` primitive in `lib/primitives.js`, removing its direct `fs` require; the census dropped from 99 files to 98 files and 675 call sites, and `scripts/runtime-fs-baseline.json` was stamped to match. Pins: `tests/primitives.test.js`, `tests/objects.test.js`, `tests/operator-caps.test.js`, `tests/init-wizard.test.js`, `tests/init-upgrade-live.test.js`. Checks: those Node tests and `npm run lint` pass.

### Round 181: Live preview write flows for forum, market, accounts, and seats

**Ran the remaining dashboard write actions in the live preview against the dev pod.** A forum post publishes and appears in Recent posts; a market listing with consent creates a listing that Browse listings finds; the operator seat releases and rebinds, and a bad token gets its typed refusal; an admin can disable and re-enable a viewer account, while the self-disable guard refuses. Fixed the Users page error line that lost the server's detail for `E_SELF_DISABLE`, `E_ADMIN_PROTECTED`, and `E_NO_ACCOUNT` and said "The pod refused this request"; `setUserStatus` now keeps the plain detail and typed code. Pins: `users-typed-refusal.test.ts` covers self-disable, protected admin, unknown account, and the `{ok:true}` success reply. Checks: those Vitest files, dashboard typecheck/build, and `lint:changelog` pass.

### Round 180: Live dashboard walk across guest, operator, and admin lanes

**Walked every dashboard route in a live preview against a real pod in the guest, operator, and admin lanes, then fixed the display gaps the mocked tests missed.** Guests now labels an expired guest as `Expired`, hides Remove access for it, and counts it apart from active guests in the roster summary. Consensus cards and detail show an expired open topic as `Expired` with closed voting when this seat cannot call `consensus_tally`. Brains guest Notes labels `brain_list` results as brain names rather than note files and spaces the `(not available)` tab labels. Agents says the pod filtered the empty roster for this seat instead of claiming no agents exist. Live flows checked in the browser: operator files tmp put with review, list, read, and delete; pairing voucher create, QR, and redeem; operator send and guest read in Chat; guest issue and revoke; plus a planted expired consensus topic shown as `Expired` to a guest. Pins: `guests-module.test.tsx`, consensus display status, brain-name-only Notes, and tenant-filtered roster wording; dashboard focused Vitest and typecheck/build pass.

### Round 179: Dashboard lane audit for guest, operator, and admin

**Audited every dashboard module for guest, operator, and admin lane consistency, then aligned the backend lanes.** Fixed silent parser and gate bugs across the modules: `allowed:false` tools are filtered before gating and calls; write-class or malformed tool labels fail closed for non-operator guests; missing `vant_config_set` and pairing/security labels match the door; disconnected or failed tools queries show honest error or not-connected states instead of loading skeletons; returned `{ error, code }` refusals are shown as refusals; destructive reset and delete controls require review or confirmation; stale reviews, channel views, and detail panels clear when inputs change; and Workbench/Connections/Context parse the real `vant_sync_status`, provider-map, and nested context shapes. Backend lane fixes: added `pairing_voucher_redeem` and the reviewed `/files` tmp handoff writes (`vant_tmp_put`, `vant_tmp_delete`, `vant_tmp_clear`) to `OPERATOR_TOOLS`; changed the coverage map to 242 guided, 106 explorer-only, and 6 cli-only tools and regenerated the status summary; made `security_pipeline_report` and `pairing_voucher_generate` admin-class at the guest door and included `_assertNotGuest` in the authority lint; made `market_list` write-class for guests; added `connector.getConnectors` so `vant_connector_list` lists real factory names; and made Settings' Pod address card validate `/mcp/tools` the same way Onboarding does. Pins: operator-seat D7c (isolated tmp handoff writes and voucher redeem), `market_list` guest classification, connector registry list, and focused dashboard tests for every fixed module. Checks: full dashboard Vitest suite, dashboard typecheck and build, `tests/operator-seat-capability.test.js`, `tests/guests.test.js`, `tests/connector.test.js`, `tests/rest-route-table.test.js`, coverage checks, authority lint, docs lint, and changelog parity.

### Round 178: Follow-up hardening for shared handoff, upgrades, and guest authority

**Hardened the shared handoff path and closed follow-up gaps from Round 177.** Added `lib/operator-capabilities.js` with versioned migration rules shared by boot hydration and `vant init` reruns, and pinned the legacy `init --yes` upgrade plus a live isolated-install test (`tests/init-upgrade-live.test.js`) that runs `init` and real shared tmp put/list/delete/clear. Added `scripts/check-authority-classes.js` and wired it into `npm run lint` (`lint:authority`) so every handler calling `_assertNotGuestAuthority` must stay admin-class at the guest door. Extended `lib/tmp.js` with explicit shared rules (1 MB file cap, 100-file cap, atomic replace, 7-day retention sweep with dry-run default), path and symlink guards for every space operation, metadata-only audit rows and events for put/delete/clear/sweep, and a dry-run legacy report (`scripts/legacy-tmp-report.js`) that can move eligible old `myStuff`/`yourStuff`/`dropbox`/`tmp` files into `shared` without clobbering existing files. Finished `/files` with operator-only put, delete, and reviewed clear controls while keeping `shared` as the default handoff space. Updated tmp docs and dashboard tests; checks passed: `tests/operator-caps.test.js` (13), `tests/init-wizard.test.js` (16), `tests/init-upgrade-live.test.js` (2), `tests/tmp-safety-rules.test.js` (8), `tests/tmp.test.js` (14), `tests/market-skill-mcp.test.js` (9), `tests/guests.test.js` (14), `tests/guest-policy.test.js` (6), dashboard `/files` Vitest (14), dashboard typecheck/build, `lint:authority`, `lint:docs`, `lint:changelog`, and `lint:surface`.

### Round 177: Shared handoff tmp space; removed myStuff/yourStuff/dropbox and duplicate brain tools

**Collapsed tmp spaces to `workspace` and `shared`, removed the old aliases and duplicate brain tools, and pinned guest allowlist refusal.** `lib/tmp.js` now accepts only `workspace` and `shared` (`shared` is the pod-wide handoff area at `models/tmp-space/shared`); legacy migrations map `myStuff`/`yourStuff`/`dropbox`/`tmp` into `shared` and move legacy dropfiles there. Removed the `vant_tmp_dropbox*`, `vant_tmp_myStuff*`, and `vant_tmp_yourStuff*` aliases, added unified `vant_tmp_delete` and `vant_tmp_clear`, and removed the duplicate `vant_brain_*` dropbox, stash, and personal-file tools, leaving 5 Brain admin tools (`vant_brain_backups`, `vant_brain_handlers`, `vant_brain_backup`, `vant_brain_restore`, `vant_brain_clear_handlers`). Updated `/files` to offer `workspace` and `shared` with `shared` as the default handoff view, rewrote the dashboard Brain admin panel for the 5 remaining actions, and updated the operator-seat allowlist, migrations, packs, docs, coverage map (239 guided, 109 explorer-only, 6 cli-only), and tests. Added live pin D7b in `tests/operator-seat-capability.test.js`: a guest token with an explicit allowlist that includes storage and tmp tools still refuses them with `403 E_GUEST_ADMIN` (and refuses a non-allowlisted `brain_read` control with `E_GUEST_POLICY`), so an allowlist cannot widen a guest into admin-class storage/tmp tools. Added `canDelete` to the `vant init` operator capability grant so `vant_tmp_delete`/`vant_tmp_clear` work in a fresh install instead of refusing `STORAGE_DELETE_DENIED`; existing installs with the legacy `{canRead, canWrite, canSpawn}` capabilities hydrate `canDelete: true` at boot (explicit `canDelete: false` is preserved), and an `init` rerun persists the upgrade. Aligned `market_skill_gate` with the authority blocklist (admin at the guest door and guarded on every call, reads included) and updated the carriers roster pins for the real `png` lane.

### Round 176: Storage and tmp operator-only at the door; dashboard private-models setting

**Closed the door on guest storage/tmp access and added an admin/operator dashboard display setting.** Every `vant_storage_*` and `vant_tmp_*` tool is now admin-class at the MCP door, so guest tokens refuse `403 E_GUEST_ADMIN` with an operator-seat reason, including `vant_call` pivots; the operator seat keeps only its four allowlisted reads. Added `tests/operator-seat-capability.test.js` D7 covering all 27 storage/tmp tools, pivots, classifier verdicts, and a guest read control. Added the dashboard-wide `Show private models` setting (`/api/dashboard-settings`, KV key `dashboard:settings`, default off): reads return the saved boolean, writes require an admin account with an active operator seat for the named property, and `/files` hides private model entries and refuses private paths while the setting is off. Added `web/dashboard/test/dashboard-settings.test.ts` and updated the Files and Settings tests, PRD, security doc, and functions README.

### Round 175: Operator-only read-only Files page and shared tool-read helpers

**Deduplicated the dashboard tool-read code and added `/files` for storage and tmp reads.** Moved the guarded read state (`toolAccess`, `readToolState`, `PodReadState`) into `web/dashboard/src/lib/tool-read.ts`, shared `useToolRead`, `ToolReadCard`, and `listFrom` in `frame/ToolRead.tsx`, and shared the door/tools page shell in `frame/ToolPage.tsx`; `/workbench`, `/connections`, and `/context` now use the shared helpers. Added the operator-only read-only `/files` page using only `vant_storage_list`, `vant_storage_read`, `vant_tmp_list`, and `vant_tmp_get`: storage paths stay relative to `models/` with traversal checks, tmp offers `myStuff`, `yourStuff`, and `dropbox`, previews cap at 4000 characters, and non-operator guests see the permission gate with no reads. Added those four reads to `OPERATOR_TOOLS`; writes, deletes, clears, and cache tools stay explorer-only. The pod door confines `vant_storage_read`, `vant_storage_list`, and `vant_storage_exists` to the `models/` root instead of the process working directory, refusing outside paths with `VAF_PATH_BLOCKED` (pinned by `tests/operator-seat-capability.test.js` D3f). Updated coverage to 252 guided, 120 explorer-only, and 6 cli-only tools, regenerated the coverage status summary and changelog JSON, and added `web/dashboard/test/files.test.tsx`; updated the PRD, security doc, operator-seat allowlist pin.

### Round 174: Workbench test pins, preview seed command, and beyond-C5 dashboard polish

**Pinned the Workbench async reads and review-to-confirm assignment, added a repeatable seed command, and built the recorded beyond-C5 dashboard ideas.** Workbench tool reads now resolve through a pure `readToolState` helper with pins for ok, returned refusals with their typed code, unexpected shapes, thrown typed/network errors, server-rendered loading states, and locked/refused/absent seats that never call the pod; the work assignment form now uses an exported reducer and submit helper pinned for review gating, back keeping the draft, one confirm at a time, exact `work_assign` args, bad-budget blocking, success/refusal/carrier answers, and carrier-preserving refusals. Added `scripts/seed-preview-workbench.js` and `npm run preview:seed:workbench` to seed `atlas` and `nova` plus two Workbench tasks through real `agent_list`, `agent_spawn`, `vant_audit_list`, and `work_assign` calls; it reuses agents and skips tasks already in `work:assigned` rows so it is safe to run again. Built the frame command palette (Ctrl/Cmd+K over pages, common actions, and pod tool names with route and needed permission), the operator-only coverage status card on `/status` with a generated summary checked by `lint:coverage`, the shared permission explainer on refusals and operator gates, and the per-browser dashboard action trail on `/audit` (tool name, time, outcome code; no arguments or results) with a guest permission gate. Added read-only guided pages `/connections` (`vant_remote_listProviders`, `vant_connector_list`, `vant_sync_status`) and `/context` (`context_inspect`, `context_layers`, `vant_get_islands`) with non-operator guest gates and write links back to `/tools`; the five reads were added to `OPERATOR_TOOLS` and the coverage map now reports 248 guided, 124 explorer-only, and 6 cli-only tools. Recorded the remaining beyond-C5 ideas (including storage/tmp, which needs an owner security decision) in `labs/prd-web.md` §14. Added `test/command-palette.test.tsx`, `test/coverage-status.test.tsx`, `test/permission-explainer.test.tsx`, `test/action-trail.test.tsx`, `test/connections.test.tsx`, and `test/context.test.tsx`; updated the PRD, operator-seat allowlist pin, and generated changelog JSON.

### Round 173: Workbench task trees, live session stream, and branch/sync cards

**Built the C5 workbench from real pod data and explicit gaps.** New `/workbench` page builds task trees from `work:assigned` and `work:refused` rows in `vant_audit_list`, joins the read-class `agent_list` roster for each task's agent seat, and shows a run log, plain refusal log, and live `task`/`agent`/`msg`/`audit`/`stream` events from the frame's single SSE fanout; per-task live events match only a reported work or task ID. The delivery loop reports issue text, assignment status, brain branches (`vant_list_branches`), changed brain files and working-tree state (`vant_branch_is_dirty`, `vant_branch_changed_brains`), and sync provider count (`vant_sync_status`; the pod reports a count, not provider names); the cards state that these are brain-workspace or provider reports, not GitHub code branches or PRs. Pull request and review-queue cards stay explicit unavailable notices because the pod exposes no PR or approval-queue tool. Branch/sync reads were added to `OPERATOR_TOOLS` and moved from explorer-only to guided `/workbench` in `labs/dashboard-coverage.json` (243 guided, 129 explorer-only, 6 cli-only); `work_assign` now asks for review before confirm. Guest gates match the door: non-operator guests read `vant_audit_list`, `agent_list`, and `vant_sync_status`, while non-read-class branch reads and work assignment show the operator gate, and missing `guestClass` fails closed (the gate copy says the tool is not read-class instead of calling it write-class). Wired `/workbench` links into Work, Chat, Agents, and Audit. Added `web/dashboard/test/workbench-module.test.tsx` (14 pins covering helpers, task trees, events, populated/empty cards, reviewer gates, refusals, and tools-query errors) and updated the operator-seat allowlist pin, PRD, MCP reference, guest-auth docs, and generated changelog JSON.

### Round 172: Dashboard review cleanup

Fixed the coverage test's unbounded child call (`tests/child-bounds.test.js` now passes), corrected the coverage map's guided entries for `traveler_stamp` (`/carriers`) and `vant_audit_log` (`/audit`), and tightened `scripts/check-dashboard-coverage.js` so guided entries must name a real dashboard module, match its registry route, and be referenced by that module source. `/agora` now shows refusal notices when the pod refuses `agora_nodes`, `agora_sync_status`, or the action tools instead of calling them unavailable, and keeps action forms explicitly behind the operator seat. Corrected the wording of the `carrier_plate_define` map reason and noted that current pod Agora payloads only report peer names and bus counts, so missing reachability/activity cards stay "Not reported".

### Round 171: Agora page, Tools explorer upgrades, and coverage map

**Shipped the remaining dashboard coverage work.** New `/agora` page reads real `agora_nodes` and `agora_sync_status` answers for a node map, known nodes, reachability, last seen, sync freshness, vote totals, and pull/push activity, with empty/stale/refused/error states and operator-only review/confirm actions for `agora_pull`, `agora_push`, and `agora_vote` (added to `OPERATOR_TOOLS`). The `/tools` explorer now has family jump links, expand-all/collapse-all, `/tools#<tool-name>` deep links with highlighted target rows, risk labels (`read`/`write`/`admin`/`exec`) with two-step confirmation, favorites and recent runs with safe localStorage fallback, and copy request/result buttons; shared `ToolCall` panels link to `/tools#<tool-name>`. Added `labs/dashboard-coverage.json`, `scripts/check-dashboard-coverage.js`, and `tests/dashboard-coverage.test.js`, classifying all 378 catalog tools as guided, explorer-only, or cli-only with reasons; `npm run lint:coverage` now runs the check. Updated PRD checkboxes and guest-auth docs; C5 workbench remains the last open dashboard item.

### Round 170: Guest guard error states and cleanup

**Fixed failed tools-query states in Consensus and Carriers and cleaned up the guestClass guards.** Both pages now show a real error with retry instead of a loading skeleton or loading text when the tools query fails. Consensus no longer enriches a guest topic list with `consensus_get` or `consensus_tally` calls, and its create/vote/tally gates now depend on offered locked tools instead of showing to operators when a tool is absent or the query is pending. Carriers no longer double-checks the operator seat on top of `guestClass`, and its stamp/share gates use the locked-cap set. Also removed Forum's duplicate cap filter, made Market gate any non-read market cap, corrected Governance and Skill market gate copy, and added Traveler audit pending/error notes. Added pins for the Consensus and Carriers tools-query errors, Consensus list enrichment, and Market write-class lookups.

### Round 169: Remaining dashboard modules follow guestClass

**Applied the `guestClass` guard pattern to the remaining unguarded dashboard modules.** Brains root now filters Notes, Search, and Addresses to read-class tools for non-operator guests (`brain_corpus`, `vant_search_semantic`, and the geometry/memory address reads stay operator-only); Organizations gates all `teams_*` admin/write actions; Consensus keeps read-class list/detail reads while gating create, vote, and tally; Nodes keeps `nodes_list` and `agora_sync_status` while gating `agora_nodes` and other write-class mesh actions; Chat, Audit, Nature, and Config check `guestClass` for their read tools and fail closed on missing or write-class labels; Pairing gates both voucher writes; Work gates `work_assign`; Status gates the admin safety scan; and Carriers gates stamp, share, and audit writes while keeping read-class lane and packet reads. Missing `guestClass` fails closed for non-operators, `allowed:false` tools stay hidden, and operator seats keep the full action view. Added focused SSR pins in `guest-class-guards.test.tsx` and updated existing module fixtures; updated guest-auth docs, the dashboard PRD, and generated changelog JSON.

### Round 168: Agents proto reads available to guests

**Reconciled the Agents action panel with the door `guestClass`.** Non-operator guests can now use the read-class `agent_proto_list` and `agent_proto_load` tools to list and read agent protos, while `agent_spawn` and `agent_kill` stay hidden behind the operator gate. Write-class proto tools and missing `guestClass` fail closed; `allowed:false` tools stay hidden; operators keep the full spawn, kill, and proto view. The gate copy now says guests can list or load protos but cannot spawn or kill agents, and the Actions panel copy no longer calls read-only proto actions pod changes. Added focused SSR pins for guest proto access, write/missing-class hiding, read-only proto panels, and the operator view; updated the PRD, guest-auth docs, and generated changelog JSON.

### Round 167: Dashboard guest gates follow guestClass everywhere

**Applied the Round 166 `guestClass` reconciliation to the other dashboard action panels with guest gates.** The Skill market panel now reads `guestClass` instead of a hardcoded write list, so read-labeled `market_skill_list` stays hidden from guests while `market_skill_status` and the gate read remain available. Market hides the write-class `market_stats`, `market_getTrade`, and `market_getBids` lookups and raw write-class actions from non-operator seats, shows the operator gate, and decides raw-action confirmation from `guestClass` instead of tool-name suffixes. Governance keeps its stats and history panels behind the operator gate because all four governance tools are write-class. Forum hides `forum_publish` and the write-class `forum_decisions` and `forum_thread_links` actions from guests while keeping `forum_list` and `forum_status`; its action panel also filters by `guestClass`. Traveler keeps packet history and listing for guests but hides and gates the write-class `traveler_audit` button. Security gates the write-class `agora_nodes` mesh-peer card behind an admin note instead of calling it as a guest read. Missing `guestClass` fails closed for non-operators, and operator seats keep their full action view with review/confirm. Added focused SSR pins for every changed panel, including read-labeled write-class tools at the guest door, and updated the PRD, guest-auth docs, and generated changelog JSON.

### Round 166: C3 guest gates follow the door classification

**Reconciled the C3 `/brain` guest gates with `lib/guests.classifyTool`.** The door `/tools` and `/mcp/tools` routes now include `guestClass` (`read`, `write`, or `admin`) for every tool, and the dashboard carries it through `ToolsOut` and `ToolCap`. Non-operator guests now see only actions whose `guestClass` is `read`: Note files keeps `brain_read`, `brain_list`, and `brain_load`; Brain admin keeps only `vant_brain_my_get` and `vant_brain_my_list`; Stack and evolution keeps `brain_state`, `brain_migration_status`, `brain_geo_list`, `brain_geo_load`, and `brain_evolution_status`; Search depth keeps only `vant_search`; and Memory shows the operator gate only because all eight memory tools are write-class. Read-labeled write-class tools stay hidden behind the gate instead of showing dead actions, and a missing `guestClass` fails closed for non-operators. Operator seats still see every allowed action with write review/confirm. Added focused SSR pins for every panel and extended the door `/tools` contract pin; updated PRD, guest-auth docs, MCP tool reference, and generated changelog JSON.

### Round 165: C3 brain admin, stack, memory, and search depth controls

**Added guided controls for the remaining C3 Brains, memory, and search families on `/brain`.** The `Brain admin` tab covers all 18 prefixed `vant_brain_*` backup, restore, stash, dropbox, personal-file, and handler tools; the `Stack and evolution` tab covers the 21 brain stack, geometry, evolution, link, share, and attend tools; the `Memory` tab covers all 8 memory tools; and the `Search and map` tab gains a `Search depth` panel for the 8 search, embed, and rerank tools while the existing real projection map stays fail-closed. Reads stay available, `allowed:false` tools stay hidden, and writes need an operator seat plus review/confirm with precise warnings for restore, delete, clear, switch, push, and evolution changes. Added the 52 newly exposed tools to the operator-seat allowlist. Added `tests/brain-admin-mcp.test.js` (9), `tests/brain-stack-mcp.test.js` (14), `tests/memory-mcp.test.js` (8), and `tests/search-depth-mcp.test.js` (10), plus focused dashboard SSR/logic suites for every panel. Classified the remaining C3 context, recursion, and island lifecycle tools as explorer-only for this pass, closing the C3 checklist. Updated PRD, MCP tool reference, multi-guest docs, generated changelog JSON, and the tool capability contract.

### Round 164: C3 note files guided controls

**Added guided controls for the six brain note tools on `/brain`.** The new `Note files` tab covers `brain_read`, `brain_list`, `brain_corpus`, `brain_load`, `brain_save`, and `brain_remove`. Reads stay available and the operator gate stays visible; `brain_save` and `brain_remove` need an operator seat and review/confirm, and the full corpus stays operator-only because the door treats it as write-class. Builders enforce safe note/brain names, reject path traversal and `.json` saves, explain that saved notes are markdown and JSON files are read-only with secret redaction, and keep `brain_remove` named as removing a brain from the active stack (files stay on disk). Updated `brain_load` copy and schema to its real behavior: loading note files by name from the active brain, without a no-op type control. Added the five note tools to the operator-seat allowlist and `tests/brain-notes-mcp.test.js` (10 hermetic door tests) plus `web/dashboard/test/brains-notes.test.tsx` (10 SSR/logic pins). Updated PRD, MCP tool reference, and multi-guest docs.

### Round 163: C2 skill market guided controls

**Added guided controls for the seven skill market tools on `/market`.** The new `Skill market` panel covers `market_skill_list`, `market_skill_buy`, `market_skill_deliver`, `market_skill_settle`, `market_skill_status`, `market_skill_sweep`, and `market_skill_gate`. Status and gate reads stay available for allowed seats; writes need an operator seat, show review/confirm warnings, reset confirmation when fields change, and surface typed refusals through the shared action-result rule. Skill listing sends `context.consentGiven: true` and optional seller identity, settlement requires the buyer agent ID, and the gate copy names `market.skillsEnabled` (default OFF) and `E_SKILLS_DISABLED`. All seven tools leave the raw More market actions panel; `allowed:false` tools stay hidden. Added `tests/market-skill-mcp.test.js` through the real door (gate OFF refusals, gate on/off, list consent, status, buy/deliver/settle confirm and refute, sweep shape) and `web/dashboard/test/market-skill.test.tsx` (12 SSR/logic pins). Removed a duplicate `description` in the `market_skill_gate` schema, pinned `market_skill_list` as guest write-class so an observer cannot create listings, and kept gate reads observer-safe while guest gate sets refuse with `PERMISSION_DENIED` in the handler. Updated PRD, MCP tool reference, and skills marketplace docs.

### Round 162: Nature console, agent detail truth, Source confirm, and C2 guided flows

**Wired the Nature console and Agents detail to real door verbs, tightened the C1 review, and added the C2 Escrow and Market flows.** Seven Nature MCP verbs now return real module state and are on the operator allowlist: `nature_status`, `nature_flick`, `leisure_status`, `leisure_autoPursue`, `tempo_status`, `tempo_receipts`, `consciousness_status`. `/nature` reads those cards, keeps the live event feed, hides refused tools, and offers operator-only confirmed `nature_flick` and `leisure_autoPursue` requests; the auto-pursuit request names `leisure.autoPursue` and never flips config. Added operator-only `agent_get`, which hydrates the roster and returns capabilities, `agents.budget.get` budget, and tracked `lastSeen`; spawn/pause/resume and work dispatch now stamp `lastSeen`, and `/agents` loads those fields in the detail panel. `agent_get`, `nature_flick`, and `leisure_autoPursue` are admin-class in `GUEST_ADMIN_TOOLS`. Source actions now require review/confirm. Review fixes: Chat treats returned `msg_list`/`msg_send` refusals as typed errors instead of empty success; Sources keeps returned citation/delta refusals and typed codes; Resolution keeps returned refusal codes; Config keeps typed refusal codes; Agents keeps returned `agent_list` refusals typed instead of showing an empty roster; tempo pace receipts render as readable lines; guest refusals for `agent_get`, `nature_flick`, and `leisure_autoPursue` name the operator seat instead of guest management. Added shared operator-only Escrow actions on `/settlements` and `/budgets` (all 11 `escrow_*` tools, confirm on writes, false-field refusals) and Market guided reads/writes on `/market` (`market_search`, `market_get`, `market_stats`, `market_getTrade`, `market_getBids`; confirmed `market_list`, `market_bid`, `market_trade`, `market_cancelTrade` with `context.consentGiven: true`). Updated PRD, MCP tool reference, and multi-guest auth docs; regenerated the home changelog JSON.

### Round 161: C1 finish, audit fixes, and three more allowlisted tools

**Finished the remaining C1 pages and tightened the controls from the fresh review.** `/resolution` and `/sources` gain guarded forms for `vant_citations_add` and `vant_resolution_track`; `/chat` adds a safe five-second polling tail with Start/Stop and channel validation while `msg_send` stays operator-only; `/organizations` adds the read-only `teams_getOrg` detail panel; `/nature` states its door gap honestly; `/agents` adds a per-agent detail panel using only fields `agent_list` reports. Review fixes: Habitat and `trust_setRequired` writes now require confirmation before they run; `{switched:false}` and `{revoked:false}` render as refusals; Trust reads are gated per allowed tool and do not call refused tools; Security/Trust/Governance keep the typed `ApiError.code`; tests pin `allowed:false` hiding, confirmation, and thrown codes. Config keeps `vant_config_set` host-only by owner decision. Added `vant_citations_add`, `vant_resolution_track`, and `teams_getOrg` to `OPERATOR_TOOLS` and the exact-list test. Updated PRD and docs.

### Round 160: Habitats/RLS and Security/Trust/Governance C1 controls

**Added the next two C1 batches and fixed two Forum result bugs.** `/habitats` and `/rls` share an operator-only Habitat actions panel for workspace create/switch, role add/read, policy set, token mint/revoke/verify, and the enforced check. `/security`, `/trust`, and `/governance` add operator-only controls for the canonical `vant_sudo_*` surface, trust/lineage writes, and governance decide/check; legacy `sudo_*` aliases stay CLI-only. Every panel uses the shared action-result rule, hides `allowed:false` tools, and keeps typed refusals. `forum_vote` now maps `options` to the consensus `ballot`; `actionResult` no longer unwraps a second time after `api.exec`; empty arrays keep the empty-result text. Added all nineteen tools to `OPERATOR_TOOLS`. Pins: dashboard focused 126, mcp-agora 7, operator-seat 15. Checks: dashboard tests, typecheck, build, mcp-agora, operator-seat, web/docs/changelog lints.

### Round 159: shared C1 action-result layer, mocked-exec tests, and Forum controls

**Moved C1 result handling to one shared layer and started the Forum controls.** `web/dashboard/src/lib/action-result.ts` now holds the one rule for typed refusals, empty answers, not-found results, and known error-success shapes; Schedules, Streams, and Agents use it. Streams and Agents controls now call exported run helpers, with mocked-exec tests for fail, lease, poll, refusal, spawn, kill, proto list, and proto load. Empty arrays now follow the same empty-result rule as empty objects. Added an operator-only Forum actions panel for `forum_enter`, `forum_vote`, `forum_castVote`, `forum_message`, `forum_decisions`, and `forum_thread_links`, with vote scope fields, and added those six tools to `OPERATOR_TOOLS`. Controls now hide tools the door marks `allowed:false`. Pins: action-result 4, schedules 11, streams 19, agents 23, forum 6, operator-seat 15. Checks: focused dashboard tests, typecheck, build, operator-seat, mcp, web/docs/changelog lints.

### Round 158: log-only schedule label and per-tool seat labels

**Made the Schedules create control honest and labeled every tool with the operator seat verdict.** The `/schedules` create form now says it creates a log-only timer: `cron_schedule` writes one log line and does not run a command or task. Real job creation stays on the pod host CLI. The door `/tools` and `/mcp/tools` routes attach `allowed: true/false` when the caller sends a valid operator seat token, and `/tools` shows Allowed or Refused per tool plus seat counts. The `cron_schedule` title and docs now describe the log-only behavior. Review fixes: a successful `stream_fail` stays success, empty lease/poll answers get plain text, Agents controls follow the pod tool list, proto-list errors keep their typed refusal, and the tools cache key includes seat state. Pins: schedules 11, streams 16, agents 19, tools 10, operator-seat 15; updated PRD and docs. Checks: operator-seat, mcp, tool-tiers, dashboard focused tests, typecheck, build, web/docs/changelog lints, and live preview of the labels and log-only form.

### Round 157: C1 guided controls, honest Tools catalog, and the Agora plan

**Started C1 with Schedules, Streams, and Agents controls.** `/schedules` now creates, runs, and cancels cron jobs with typed results and a two-step cancel; `/streams` adds queue create, enqueue, poll, lease, complete, fail, release, delete, and watch controls with JSON validation, a delete confirmation, and the one-shot watch note; `/agents` adds spawn, kill, proto list, and proto load behind the operator seat while the roster stays readable. Added the 16 C1 tools to `OPERATOR_TOOLS` and pinned the exact allowlist. The `/tools` page now says it is the pod's full catalog and the door decides each call, instead of claiming every action can run. The traveler move refusal now has one owner in `lib/guests.js`; `lib/mcp.js` imports it. `labs/prd-web.md` adds the Agora page plan (C7): node map, sync and vote analytics, and operator-only pull, push, and vote once allowlisted. Pins: schedules 11, streams 15, agents 18, tools 8; updated operator-seat and audit-round4 tests. Checks: focused dashboard tests, typecheck, build, operator-seat, audit-round4, mcp, docs/changelog lints. Preview: created and cancelled a schedule, created/enqueued/deleted a queue, and listed 26 agent protos as an operator.

### Round 156: coverage roadmap, clear traveler move refusal, and operator Tools explorer

**Added the full coverage plan to the dashboard PRD, fixed the traveler move refusal message, and shipped an operator-only Tools explorer.** `labs/prd-web.md` now carries the full Vant ↔ dashboard coverage plan (§12: baseline, coverage law, workstreams C0–C6 with every missing tool family named, suggested order, and owner policy questions) plus extra dashboard ideas (§13). Guest calls to `traveler_hop` and `traveler_carry` now refuse with `traveler moves need an operator seat — a guest cannot hop or carry a traveler` at both the door gate and the handler guard, instead of the generic guest-management message; `tests/audit-round4.test.js` pins the authorize reason, the handler guard, and the 403 door refusal. New `/tools` module lists every pod tool grouped by family, filters by name or description, and reuses the shared `ToolCall` panel; guests and non-operator seats see a plain operator-seat notice with no tool list or controls. Pins: new `web/dashboard/test/tools-explorer.test.tsx`; updated `tests/audit-round4.test.js`, registry, and route table. Checks: audit-round4, operator-seat, mcp, dashboard suite/typecheck/build, web/docs/changelog lints.

### Round 155: operator-only traveler moves and a seeded preview ledger

**Made the traveler move card operator-only and fixed the Resolution timestamp.** Guest seats cannot hop or carry travelers: `traveler_hop` and `traveler_carry` join `GUEST_AUTHORITY_TOOLS` (admin), both handlers repeat `_assertNotGuestAuthority`, and the dashboard hides the Move a traveler card behind `AdvanceTravelerGate` with a plain operator-seat notice for other seats. The Resolution page now reads the real ledger's `resolved_at` field as the created time instead of showing "not reported". Scratch preview data was seeded through the real libraries (three resolution rows, two citation sources, three settlements, escrow budgets, a daily cap, and holds) and the populated pages were checked as an operator. Pins: `web/dashboard/test/traveler-write.test.tsx` (gate tests), `resolution-module.test.tsx` (`resolved_at`), `tests/audit-round4.test.js` (guest-authority classification). Checks: operator-seat, mcp, audit-round4, dashboard suite/typecheck/build.

### Round 154: Resolution, Settlements, and RLS pages plus the traveler write half

**Closed the last three catalog pages and added the traveler T3 flow.** The dashboard now ships `/resolution` (decision ledger, layer status, citations list, and an explicit citation check through `vant_citations_format`), `/settlements` (settlement records and aggregate counts plus escrow budgets, holds, workspace pools, approvals, and quotas from `escrow_status`), and `/rls` (workspace registry, boundary policy rows, agent context lookup, a read-only access check through `vant_habitat_can`, the identity proviso, and the fail-closed posture). All three are read-only, keep raw answers in details folds, show honest empty and absent-tool states, and gate on the operator seat like the other pages. The traveler module gains the T3 write half in `advance.tsx`: an explicit move card that lists pin-ledger packets, validates an exact id and JSON detail before sending, calls `traveler_hop` or a single-station `traveler_carry`, shows the new address and readdressed fact, and renders typed refusals plainly. New pod reads `resolution_status` and `settlements_list` return `lib/resolution.js` and `lib/settlement.js` reads verbatim; the operator-seat allowlist adds both reads, `vant_habitat_agentContext`, `traveler_hop`, and `traveler_carry`, and the docs and allowlist prose move with them. Pins: new `web/dashboard/test/resolution-module.test.tsx` (15), `settlements-module.test.tsx` (12), `rls-module.test.tsx` (13), `traveler-write.test.tsx` (9), plus updated `tests/operator-seat-capability.test.js`; existing traveler suites stay green. Checks: operator-seat, mcp, dashboard full suite/typecheck/build, root lints.

### Round 153: payload and raster carriers, the Objects container, and four posture pages

**Finished the three carrier lanes declared absent in Round 140, started the Objects container, and added four dashboard pages.** The `png`, `gdscript`, and `binary` lanes in `lib/carriers.js` are now real available lanes: `png` carries the encrypted stone envelope in a real PNG raster through the stego LSB lane and returns a minted pair password once; `gdscript` carries a GDScript source plus the verified packet in the VSTN stone text frame; `binary` carries canonical base64 bytes with declared byte length and sha256 in the same sealed frame. All three re-verify the packet at both ends, refuse wrong input or tamper typed `E_CARRIER_*`, and never run a payload. New `lib/objects.js` implements the pod-side object container from prd-web 4.4 B: brain-backed definitions `{ id, kind, title, schema?, attaches }` with a `.sha256` pinned store, typed ports (`agent`, `tool`, `file`, `service`, `connector`, `relay`, `node`, `object`, `link`, `note`), nested-object existence and delete guards, and typed `E_OBJECT_*` refusals. The door adds `object_list`, `object_get`, `object_define`, `object_attach`, `object_detach`, and `object_delete` (writes are operator-only; guests refuse `E_GUEST_ADMIN`), plus read tools `vant_vaf_status`, `qos_status`, `rules_list`, and `rules_evaluate`. The dashboard adds `/objects` (operator-seat chassis tree with ports, define, attach, detach, and two-step delete), `/vaf`, `/qos`, `/rules`, and `/runtime` (compute status and functions); every page is read-only except the Objects page, gives guest seats a plain admin-access notice, and keeps raw data in details folds. Carriers now offers payload fields for the `gdscript` and `binary` share previews, renders the new PNG raster and text artifacts itself without changing the hash-pinned CarrierShare, and stops treating the three lanes as unbuilt. The operator-seat allowlist adds the twelve new tools, the new object codes map to 400/404/409, and the docs catalog and allowlist prose move with them. Pins: new `tests/carriers-lanes.test.js`, `tests/objects.test.js`, five dashboard page test files, updated `tests/carriers-pass.test.js`, `tests/mcp.test.js`, `tests/operator-seat-capability.test.js`, and `web/dashboard/test/carriers-module.test.tsx`. Checks: carriers 15/15 + 16/16, objects 9/9, mcp, operator-seat, dashboard suite/typecheck/build, web/docs/changelog/surface/tool lints.

### Round 152: seven read-only pages, a pod summary, and clearer budgets and security

**Filled the remaining dashboard gaps with seven read-only pages and made the existing budget and security pages easier to read.** Trust shows the trust leaderboard, one entity's score, a permission check, lineage counts, and a trace. Schedules lists the pod's timer jobs and names the real CLI commands for changes. Streams shows work queues, counts, leases, and the next waiting item, with a name lookup for details. Sources lists citation sources, checks one commit, and shows recorded decision changes for a file. Nature shows recent leisure, tempo, consciousness, dream, and nature events plus the real host commands and config keys; it does not invent controls. Habitats shows workspaces, access boundaries, and a read-only access check. Origins shows boot layers, universe source, world session, and brain succession. Every page that calls admin tools requires an operator seat and gives a guest a plain admin-access notice with no controls. The Live board now covers all 28 event families and adds a compact **Pod today** summary for an operator seat: current era, agents, open votes, budgets, and recent audit, each linked to its page. Budgets now leads with real escrow totals, budgets, holds, workspace pools, approvals, and quotas, and keeps the existing action panels under a closed **More budget actions** section. Security adds an **Access posture** section for sandbox, framework, sudo, and habitat/RLS reads, with a plain note where no status read exists. The operator-seat allowlist adds 27 read-only tools, and the event tap allows the new trust, lineage, governance, stream, RLS, habitat, citations, resolution, consciousness, dream, nature, and genesis families. Pins updated in `tests/operator-seat-capability.test.js`, `tests/tap.test.js`, `web/dashboard/test/live-board.test.tsx`, and `web/dashboard/test/security-module.test.tsx`; new focused tests cover each new page. Preview checks: the operator pages loaded real pod data; Trust returned a score of 0.54 with karma 2 and an allowed `read` check; Sources reported an unrecorded commit honestly; the Live board **Pod today** tiles showed the current era, 2 agents, 3 votes, no budgets, and 278 audit entries; guest seats saw plain admin notices with no forms or action buttons on the new pages; Origins and Security fit at 390px after long IDs were allowed to wrap. Checks: dashboard suite 496 tests across 70 files, typecheck, build, and root web/changelog/docs/surface lints.

### Round 151: Live board shows every pod event group with filters and page links

**Checked what the pod streams and found the dashboard board dropped 9 of the 16 event groups the door tap allows.** The `live-board` manifest now lists all 16 families: eras, nodes, agents, work, budgets, market, forum, votes, messages, succession, leisure, tempo, sync, memory, audit, and universe. The board shows the newest 50 events, adds clickable group filters, labels and links mapped groups to their pages, writes one plain summary line for each event, and opens the raw JSON in a Details fold. New `web/dashboard/test/live-board.test.tsx` pins the family list, labels and routes, filtering order and cap, and summary and details helpers. Preview checks: the board showed All event types plus the groups seen in the stream, selecting Budgets narrowed the list, Budgets and Audit labels linked to their pages, and Details opened the raw event. Checks: dashboard typecheck, full suite, build, web lint, changelog/docs/surface lints.

### Round 150: remaining admin-only page controls gated for guest seats

**Walked Security, Audit, Users, and Eras as a viewer with a guest seat and removed the remaining admin controls.** Security keeps the guest-readable cards but shows plain admin-access notes on Pipeline checks and Guests without calling those admin reads, and hides `Try again` on permission refusals while keeping the top Refresh usable for readable cards. Audit's admin-only app inbox skips its request and hides `Refresh` for non-admin accounts, and `More audit actions` shows only with an active operator seat; breakers and the pod ledger stay readable. Users requires the dashboard admin account role and shows a plain notice without the roster or `Refresh list` for viewers; Eras requires an active operator seat and shows a plain notice without `Refresh` or forms for guests. `operator-seat-gate.test.tsx` now also pins Security, Audit, Users, and Eras. Preview checks: guest Security shows admin notes and only the top Refresh, guest Audit keeps the admin-only inbox message without Refresh or More audit actions and keeps the ledger Refresh, guest Users and Eras show notices with no buttons, and the admin operator still sees Security cards, Audit inbox Refresh and More audit actions, Users roster, and Eras forms. Guest Status has no admin control, Config only refreshes safe settings, and Organizations and Governance show refusal cards with no buttons. Checks: dashboard typecheck, full suite, build, web lint, changelog/docs/surface lints.

### Round 149: operator-seat gate pin for Pairing and Guests, and review cleanup

**Reviewed commit `c125d535` with fresh eyes and added a focused gate test.** Moved the shared Refusal doc comment back onto the Refusal component so the new `isPermissionError` helper sits above it, and kept Guests' tool-list derivation after the access checks. New `web/dashboard/test/operator-seat-gate.test.tsx` pins that both a viewer guest seat and an admin account without an operator seat see the admin-access notices and no Create voucher, guest list, or guest invite controls, while an admin with an active operator seat sees those controls. Checks: dashboard typecheck, 435 tests across 61 files, build, web lint, changelog/docs/surface lints.

### Round 148: operator-seat gates for Pairing and Guests, and review cleanup

**Reviewed commit `309860e0` with fresh eyes and checked Pairing and Guests as a guest seat.** Shared `isPermissionError` now powers the permission checks in Refusal, Governance, and Organizations instead of three local copies, and the Live board bridge effect has one cleanup path instead of two. New `useOperatorSeat` gates admin-only controls on the active pod: a guest seat sees a plain `admin access` notice on Guests and no Create voucher panel on Pairing, while the redeem panel stays available; an admin with an operator seat still sees the guest list, Create guest, Remove access, and Create pairing voucher. Removed the now-dead admin-only notes inside those operator-only panels. Preview checks: guest Pairing hides Create pairing voucher and keeps Redeem voucher, guest Guests hides the roster and create/remove controls, and the admin operator still sees both. Checks: dashboard typecheck, 432 tests across 60 files, build, web lint, changelog/docs/surface lints.

### Round 147: guest-seat preview walk, permission states, and unbound pages

**Reviewed the latest commit with fresh eyes and walked the dashboard as a guest seat and as a signed-in account with no bound seat.** Live board's bridge state is now one `bridgeError` error value instead of a three-way union, and the Agents `MCP ready` help text reads `MCP is the standard way agents call pod actions. This counts agents set up to use it.` Guests, Pairing, Forum, Market, Chat, Nodes, and Audit now show a plain `Not connected` card when no pod seat is bound instead of spinning forever on a disabled tools query; Audit keeps its app inbox and breakers visible and only gates pod event history. Permission refusals now recognize `E_GUEST_CAP` and hide the useless `Try again` button. Organizations shows one permission refusal instead of its full admin forms, and Governance uses the shared refusal card instead of saying `not available right now` for a permission limit. Preview checks: unbound viewer pages show `Not connected` with no stuck loading, and the guest seat shows honest permission states on Organizations, Governance, Guests, Eras, Settings, Audit, and the live board. Checks: dashboard typecheck, 432 tests across 60 files, build, web lint, changelog/docs/surface lints.

### Round 146: remaining preview walk — Agents, Era, Live board, and Onboarding

**Walked Agents, Era, Live board, Onboarding, Users, and Struct audit in the live preview, plus the ledger views in Audit and Traveler.** There is no standalone `/ledger` page; that path shows the normal 404 page. Agents Refresh now reloads the roster without clearing the current search and state filter, and the `MCP ready` stat has a help marker that explains MCP while the row badge has a title. Onboarding says `An operator seat is saved on the server for this session.` when an operator seat is bound, softens the guest-token error copy, and fixes its stale four-step comment. Era keeps the page and its `New era started.` / `Era closed and saved to Past eras.` banner visible while a refresh runs instead of replacing the page with a skeleton. Live board drops an unused tool-count field from its bridge state. Preview checks: Agents search, filter, and refresh, Era start and close with the confirmation showing, Onboarding invalid URL and token messages, Users modal open and cancel, live board stream `Live` with its empty state, and 390px fit for these pages. Checks: dashboard typecheck, full suite, build, web lint, changelog/docs/surface lints.

### Round 145: fresh review cleanup and remaining preview pages

**Reviewed round 144 with fresh eyes and walked Nodes, Forum, Governance, Pairing, Config, and Guests in the live preview.** Simplified the property switcher into one select that disables while loading instead of a duplicate pending branch, removed the now-unused `usePropertyList` helper, and replaced repeated Carriers count expressions with small `countOf` / `countLabel` helpers. Pairing now says pairing adds a guest and links this profile's encryption key, and uses "encryption key" and "sealed calls" in its redeem result notes. Guests shows `Loading guests…` while tools load and adds an active/removed breakdown to the list header when a removed guest is present. Config maps the pod's string `true` / `false` settings to `On` / `Off`, so MCP key required reads plainly. Nodes health labels now say `Healthy`, `Not healthy`, `Status: <value>`, or `No status returned`, while the raw health answer stays in its fold. Preview checks: all six pages fit at 390px, refresh buttons reload data, the forum share button stays disabled while empty, and the text changes render. Checks: dashboard typecheck, full suite, build, web lint, changelog/docs/surface lints.

### Round 144: live preview walkthrough humanization across all dashboard routes

**Walked every dashboard route and main action in the live preview, then fixed the confusing spots found.** Brains Notes and Search keep each note's text from `brain_corpus` and `vant_search_semantic` and show it in a fold under the note title, while JSON state files and `stream/` notes stay hidden and `parseResults` keeps its shape for plain string lists. Consensus settles open topics whose deadline has passed during list load through `consensus_tally`, so cards show `Rejected` and match the detail panel instead of showing `Open` and "ended" together. Organizations shows `Loading roles…` / `Loading assignments…` while its five calls run instead of `0 roles` / `No roles yet.`, adds separators between names and IDs for readable text, and describes missing form permissions in plain words. The property switcher keeps its select shape while `/api/properties` loads instead of flashing plain `property: local` text. Shared action panels use plain tool titles with the raw name beside them across Budgets, Market, Audit, Brains, Nodes, and Work; Market's "More market actions" no longer repeats `market_list`, explains consent plainly, puts Title first on the listing form, and renders listing details as labeled fields with raw JSON in a fold. Chain hop rows and the connection check use plain wording while keeping protocol details in the small caps line and raw answer fold; Security and Status explain entry points and helpers without "doors". Settings uses "encryption key" throughout, plural counts without stray spaces before commas, clearer import and export passphrase labels, `Create a passkey`, `aria-pressed` on theme buttons, and plain relay route badges. Carriers lineage counts read `1 stop` / `1 history entry`, missing counts show `0` instead of a blank, and lanes say `built in`. Brains note rows and action titles separate the plain title from the raw name with `·` so screen readers do not run them together. Work's carrier line reads `Packet <id> (1 step)` instead of `traveler ... (seq 1, 1 step)`, Traveler explains the page without hash jargon, and the lander and sign-in panel describe the current email sign-in and Settings → Pod access flow. Chat removes the empty "Live message activity" panel that channel messages never fed. Pins updated: `dashboard-walk.test.ts`, `consensus-module.test.tsx`, `organizations-module.test.tsx`, `security-module.test.tsx`, `chain-module.test.tsx`, `chain-e2e.test.tsx`, `traveler.test.ts`, `audit-module.test.tsx`, and `key-card.test.tsx`. Checks: dashboard suite, typecheck, build, web lint, changelog/docs/surface lints, and live preview rewalk.

### Round 143: crew-bus moves behind the webhooks door in the Security report

**`crew-bus` is now reported as a helper behind the webhooks door, so all outward entry points show as checked.** `crew-bus` owns no listener: `listen()` registers a route and starts `webhooks`' HTTP server. Inbound requests pass through `lib/webhooks.js` (HMAC check, replay/freshness, source allow-list), then `crew-bus` applies envelope version, registered-peer, ed25519 identity/revocation, and scope gates. The per-file scanner sees none of the middleware-chain imports or shared gate-helper calls in `crew-bus`, so it still lists it in `helpers.unwired`. Outward entry points are now `health`, `mcp`, `server`, and `webhooks` (4 of 4 gated); helpers are 180 (62 gated, 118 unwired). The dashboard parser drops the unused `wiredCount` field and the Status card loses a redundant null check. Pins: `tests/security-pipeline.test.js` now pins `crew-bus` as a helper and pins zero unwired live entry points. Checks: scanner tests, dashboard suite, typecheck, build, web lint, changelog/docs/surface lints, and live preview cards.

### Round 142: Security pipeline counts shared gate helper calls and separates entry points from helpers

**The Security pipeline report now treats shared gate helper calls as safety checks and splits outward entry points from helpers behind pod doors.** The scanner detects `./gate` capability calls (`checkCapability` / `requireCapability`, direct, aliased, inline, or destructured), records `layers.gate`, and includes `gate` in `wired`. The five modules that were miscounted in `unwired` before this change (`citations`, `health`, `lineage`, `node-registry`, `schema`) now count as gated. Each module has `role: "entry" | "helper"`; the report adds `entryPoints` and `helpers` groups (`{ scanned, gated, unwired }`) and lists outward entry points (`crew-bus`, `health`, `mcp`, `server`, `webhooks`) separately from helpers. On this tree: 184 scanned, 66 gated, 118 unwired; entry points 5 (4 gated, `crew-bus` unwired), helpers 179 (62 gated, 117 unwired). The Security and Status cards show entry-point and helper counts and separate folds; `docs/reference/mcp-tools.md` moves with the report shape. Pins: `tests/security-pipeline.test.js` adds a fixture pin for gate helper calls versus require-only, a role-separation pin, and a real-tree miscount pin for the five formerly unwired modules; `web/dashboard/test/security-module.test.tsx` pins parsing and separate folds. Checks: `tests/security-pipeline.test.js` 11 passed; dashboard suite, typecheck, build, web lint, changelog/docs/surface lints.

### Round 141: Brains search hides state rows, search errors show honestly, and review cleanup

**Brains search now applies the same note filter as the Notes tab, and the latest commits got a small cleanup pass.** Search results and the meaning map drop JSON state files and `stream/` notes together, keeping the map points aligned to the remaining rows. A search tool that returns `{ error }` inside a normal reply now shows a refusal instead of "No notes match that search." The Security pipeline card explains that the scan counts direct imports of sandbox, vaf, qos, or escrow and that many helpers run behind pod doors. Review cleanup removed an unused `SafeSetting` type, shortened the note-filter loop, and removed a duplicate Carriers plate lookup. Pins: `web/dashboard/test/dashboard-walk.test.ts` covers search filtering, map alignment, and returned search errors; `web/dashboard/test/security-module.test.tsx` checks the new explanation. Checks: dashboard 431 tests across 60 files, typecheck, build, and web lint.

### Round 140: preview brain notes, clearer declared carrier lanes, and a folded Security module list

**Preview testing now has sample brain notes, Carriers stops styling unbuilt lanes as errors, and Security folds its long list of modules without checks.** The dev preview stack seeds three sample markdown notes (`welcome.md`, `preview-goals.md`, `preview-lessons.md`) in its throwaway `devstage` scratch brain when those files are missing, so the Brains page has notes to read and search without touching the operator brain. `carrier_lane_list` now forwards the named `blocker` for declared-absent lanes; Carriers shows those lanes in plain text as "Declared, not built yet" with the blocker instead of red "Not available right now", and the lane picker labels them "(not built yet)". They are still disabled and still refuse typed because `png`, `gdscript`, and `binary` have no bound runtime (`png` raster/stego interface, GDScript runner, binary-payload runner). Security's Pipeline checks card keeps the four count tiles and moves the module names into a closed `Show N modules without safety checks` fold that explains those modules do not import the safety middleware chain yet. Pins: new `web/dashboard/test/carriers-module.test.tsx`, updated `web/dashboard/test/security-module.test.tsx`, and the `tests/mcp.test.js` roster pin now checks the blockers; `docs/reference/mcp-tools.md` moves with the response field. Checks: dashboard 429 tests across 60 files, typecheck, build, and web lint; `mcp` 37/37; changelog, docs, and surface lints. Live preview showed the three seeded notes, a working note search, the clearer carrier lanes with no red errors, and the closed Security fold at 390px and 320px with no horizontal overflow.

### Round 139: relay config masking, safe config reads, and host-only Config page

**Relay secrets are masked and the Config page replaces dead operator-seat actions with a host-only note and a small safe read-only panel.** `maskIfSecret` and `redactSecrets` matched only `token`, `apiKey`, or `secret`, so `relay.gateKey` and `relay.channelKey` crossed `vant_config_get` and section reads in cleartext; the shared secret predicate now also matches `gateKey` and `channelKey`, the relay keys join `getSecretKeys()`, and the MCP write door uses the same predicate so those keys cannot be replaced through it. New pins G6/G7 in `tests/audit-round2.test.js` and the door pin in `tests/mcp.test.js` failed before the fix and pass after it. The operator-seat allowlist adds `vant_config_get` for a fixed ten-key non-secret allowlist (server port, MCP port, MCP key required, log level, storage type, max agents, skills market, message encryption, daily spend cap, default task budget); any other key, including `relay.gateKey`, `relay.channelKey`, `github.token`, `relay`, and `storage.path`, refuses `403 E_OPERATOR_TOOL_DENIED`, including through `vant_call`. Config now states that changes stay on the pod host (`vant config set` in a terminal), reads the safe keys in a small refreshable panel, and no longer renders the dead `vant_config_get` and `vant_config_set` call panels. Pins: `tests/operator-seat-capability.test.js` exact allowlist and safe/denied read check, `web/dashboard/test/config-module.test.tsx`; `docs/security/multi-guest-auth.md`, `docs/reference/mcp-tools.md`, and `docs/reference/config.md` move with the change.

### Round 138: carrier share previews show every lane artifact and the SVG pair password

**A live walk of Carriers under the operator seat fixed the share previews for three lanes.** `carrier_encode` returned an artifact only when a lane used `frame` or `text`, so `json`, `stone`, and `svg` encoded successfully but the dashboard showed an empty preview; the door now maps each lane's payload (`envelope`, `svg`, or stringified `json`) into the single `artifact` string the spec promises, and returns the minted SVG `stonePassword` once so a recipient can decode the encrypted SVG. Carriers shows that password with a save-once note under the SVG preview, and the pointer address in a shown stamp and the shared packet address in the vendored CarrierShare wrap on narrow screens instead of widening the page. Live checks confirmed pointer stamps, the QR raster, the NSC-9 digits, and the JSON, stone, and SVG previews; `docs/reference/mcp-tools.md` and the `mcp` suite move with the response shape.

### Round 137: operator seat covers dashboard modules, forum feed, governance page, and plain answers

**Walked the admin dashboard under an operator seat and fixed every module that answered `E_OPERATOR_TOOL_DENIED` plus the gaps the walk exposed.** The operator-seat allowlist now includes the browser-lane tools the dashboard modules already render: chat (`msg_send`, `msg_list`), forum (`forum_status`, `forum_list`, `forum_publish`), brains (`brain_corpus`, `vant_search_semantic`, and the read-only address tools `vant_geometry_recall`, `vant_geometry_knows`, `vant_memory_locate`), carriers (`carrier_lane_list`, `carrier_encode`, `traveler_stamp`), market (all `market_*`), budgets (all `escrow_*`), and governance reads (`governance_stats`, `governance_history`). Host config, sudo, shell, and every other tool stay denied; the exact allowlist pin P1, the smoke test D3b, and `docs/security/multi-guest-auth.md` move together. Forum now shows a Recent posts feed from `forum_list` (newest first, with author, time, tags, refresh, and automatic refresh after publishing; the status count updates too) and links to Consensus. Brains Notes reads `brain_corpus` instead of `brain_list` and leaves JSON/stream state files out; Search ignores `market_search`, and Addresses lists only read-only tools. Work now turns `work_assign`'s answer into a plain sentence (agent, work ID, budget hold, era) with the full JSON in a details fold, and links to Agents, Audit, Consensus, and Governance; Chat sends as `dashboard` instead of `dash-guest`; Market explains consent in plain words with the old flag text in a technical detail fold; Carriers links to Traveler, Chain links to Settings and Pairing, and all links keep `?p=` through a small `AppLink`. A new read-only Governance page under Work shows decision totals, denied reasons, and recent decisions with expandable checks. Checks: dashboard 422 tests across 58 files, typecheck, and build; root `operator-seat-capability` 12/12; docs, changelog, home, surface, and web lints; live preview walks at 1280, 390, and 320 verified chat send, forum publish/feed/count, brains search/addresses, carriers lanes, market browse, budgets `escrow_status`, work assign summary, and governance decisions with no horizontal overflow or seat denials on the scanned pages. Config remains host-only and still refuses under the operator seat.

### Round 136: operator flow walkthrough fixes

**Walked through invite guest, assign work, start vote, and review audit in the live preview as an operator, and fixed what blocked or confused the flows.** Assigning work to an existing agent always returned `E_AGENT_ABSENT` because `work_assign` checked the Promise from async `agents.list()` as if it were an array; it now awaits the roster, so the picker's real agent IDs work again and the success path writes a `work:assigned` audit row. The pod audit ledger now records `guest:issued` and `guest:revoked` plus `work:assigned` and `work:refused` outcomes (IDs, names, roles, trust, work ID, and task excerpt; never tokens or hashes), and the Add work and Guests flows were rerun to confirm the new rows appear under Pod event history. On Consensus, the disabled Visibility field no longer reads `Members only` when a blank scope will make the topic public; it shows `Public (no scope owner)` until a scope owner is typed, and the helper explains when visibility applies. Guests now scroll the one-time token panel into view and focus it after the roster refresh, and the token wraps on small screens instead of showing a horizontal scrollbar; guest IDs carry an `ID` label. Honest refusals stay untouched: new-agent spawn still returns the pod's sandbox refusal when the pod denies it, and unregistered agent IDs still refuse voting. Checks: dashboard 408 tests across 55 files, typecheck, build, and web lint; root `mcp` 35/35 (including a new reuse-and-audit pin), `guests` 14/14, `delegation-ledger` 7/7, `operator-seat-capability` 11/11, and `tap` 1/1. Live preview walks passed on desktop and mobile with no horizontal overflow on Work, Consensus, or Audit.

### Round 135: live-preview mobile and wording polish

**Five parallel subagents fixed issues found by scanning every dashboard page in the live preview at 320px and 1280px.** The mobile header keeps the brand icon below 390px with an accessible `Bolete` name, lets the property selector shrink and truncate, and keeps the help marker inside the viewport; long pages no longer get a horizontal scrollbar. Live board uses "Watch live events from this pod in one place.", one `Event types` help marker instead of repeated `?` marks, and plain filter chips. Status shows the safety coverage as compact wrapped chips and puts the 123 unchecked modules into a closed `Show 123 modules without safety checks` block. Settings simplifies encryption key, relay version, request signature, and relay event wording, and lets lander buttons wrap as whole labels. Organizations uses a 2-column summary grid on phones with a stacked section header; Consensus removes the wrong "on the left" prompt and rewrites the scope hint; Traveler shortens the clipped sender placeholder and explains the default; Carriers stacks the share fields and avoids repeating "pod refused"; Chain clarifies route copy, wraps long values, fixes the hop heading, and only says the secure lane is live when a paired profile has a channel key bound. Audit wraps event payloads on a second line and caps the event and ledger lists in scroll areas, cutting the mobile page height from about 9,100px to about 1,900px; Nodes shortens search placeholders, fits `Clear`, tightens sync tiles, and wraps health JSON; Struct audit confirms all five cards render and wraps report content. Brains, Chat, Market, Onboarding, Guests, Pairing, Era, Forum, and Users gained wrapping fixes, mobile stacking, and plainer prompts. Behavior, exports, helpers, testids, honest refusals, safety guards, and pinned contract strings stay intact; `consensus-module.test.tsx` updated for the new scope hint. Dashboard suite 408 tests across 55 files, typecheck, build, and web lint pass. Live preview scans at 320px and 1280px show no horizontal overflow on every route after the header fix, and checked screenshots show the updated layouts clean.

### Round 134: untouched dashboard errors, shared kit copy, and server replies

**Four parallel passes humanized the dashboard code that earlier copy rounds had not reached.** The API client now uses calm words for offline pods, wrong addresses, bad replies, missing keys, relay checks, throttled and blocked actions, paused connections, webhook errors, and Traveler send refusals; codes, statuses, wait hints, and protocol behavior stay the same. The shared error boundary has a calmer heading, a `Try again` button, and a `Copy details` button with feedback. Settings connection checks now explain plain cases: the pod answered but does not allow this site, or no answer arrived (pod down, wrong address, or an insecure address blocked by the browser). Profile, passkey, seal, and Traveler helper errors use plainer wording while keeping every `E_PROFILE_*` and `E_TRAVELER_*` code and validation rule. The vendored CarrierShare and StructAudit kit components got plain decode sentences, share labels, source labels, parser errors, and refusal copy, with regenerated hash pins (`vendor-relay-kit.js --check` passes); the kit components stay byte-identical to kit head. Dashboard server functions now return clearer details for sign-in codes, admin and operator seat limits, disabled accounts, landers, breakers, relay hops, origin and path checks, and upstream errors while keeping error codes, HTTP statuses, security checks, and encryption rules unchanged. Pins updated where wording changed: `connect-lane.test.ts`, `users-typed-refusal.test.ts`, `refusal-contract.test.tsx`, `chain-module.test.tsx`, `door-probe.test.ts`, `carriers-share.test.tsx`. Copy pins in the crashtest kit and dashboard packs now check the new plain wording while keeping the same law checks: typed refusals, signature and seal errors, edge-worker breaker scope, live decode sentences, packet-address hash line, and no auto-download. Dashboard suite 408 tests across 55 files, typecheck, build, web lint, vendor check, relay parity, crashtest phase A, and crashtest phase B shard 3 pass.

### Round 133: shared controls, legal pages, Traveler lineage, and accessibility polish

**Four parallel passes finished the remaining shared controls and made feedback, labels, and states easier to follow.** The shell now has a calmer out-of-date page with a Reload button, clearer property switcher help, and plain page blurbs in the registry; the shared action panel labels its arguments and result area and uses "Run action" and "Running…", while exported helper outputs stay unchanged. Terms and Privacy use sentence-case headings and plain wording for the connection layer, cookies, tokens, sign-in, and audit while keeping every legal and privacy fact. Traveler and its lineage view replace "door" wording with plain pod wording, add a packet-address label on Carriers, rewrite Chain route hints and raw-answer labels, and fix the Onboarding footer so it correctly says a saved guest token stays on the server when signed in. Brains, Status, Work, Config, Budgets, Era, and Security gained clear disabled-button hints, shorter empty states, plain labels, and a "Where this data comes from" note. Guests and Pairing now confirm copied tokens and vouchers, Chat explains invalid channel names and marks the active channel, Market and Forum announce results, Nodes uses plain empty titles with tool names in details, and Audit adds a breaker explanation, friendlier failure counts, and a Clear search and filter button. Behavior, exports, helpers, pinned contract strings, safety guards, and honest refusals stay intact. `nodes-module.test.tsx` updated for the new absent-section titles; dashboard suite 408 tests across 55 files, build, and web lint pass. Live preview loaded the updated legal, shell, and module pages without runtime errors.

### Round 132: shared shell, Settings, and second-wave dashboard polish

**Six more parallel passes made recovery, Settings, Brains, Status, Work, Config, and Budgets plain-spoken and gave every route a cleaner scan path.** The shared shell and recovery UI now use calmer words for refusals, unreachable pods, expired tokens, permission limits, throttling, server errors, 404s, landing, dialog labels, and footer text; the original pod message stays visible, and each mode gives a concrete next step. Settings groups account access, pod address, relay use, backup, and signed-out content with friendlier labels, clearer action verbs, and calmer errors that keep real server messages. Brains, Status, Work, Config, and Budgets use plain account wording, shorter hints, and clearer loading, empty, disabled, and action states. A second wave across Organizations, Consensus, Agents, Era, Security, Guests, Users, Pairing, Carriers, Chain, Traveler, Onboarding, Forum, Market, Chat, Live board, Struct audit, Nodes, and Audit made headers, section titles, buttons, filters, helper text, and feedback easier to scan. Raw packet and route answers sit in closed details where useful, Accessibility labels improved, and behavior, exports, helpers, testids, safety guards, and honest refusals stay intact. Pins updated where wording changed: `organizations-module.test.tsx`, `era-module.test.tsx`, `agents-roster.test.tsx`, `audit-module.test.tsx`; dashboard suite 408 tests across 55 files, build, and web lint pass. Live preview loaded the polished routes without runtime errors.

### Round 131: humanizing and polish across every dashboard route

**Six parallel passes made all dashboard pages feel finished and plain-spoken.** The Era and Security routes got friendlier headings and helper text, clearer labels for checksums, steps, timestamps, guest status, cards, and buttons, and friendlier empty, loading, missing, and error states with a next step; technical source names now sit in collapsible "Data source" notes on Security. Guests, Users, and Pairing use clearer instructions, empty states, action names, error messages, and one-time token/voucher warnings. Carriers, Chain, Traveler, and Onboarding use plain section titles, route and hop wording, simpler checks, packet wording, and friendlier connection steps. Organizations, Consensus, and Agents use plain intros, helper text, calmer error wording that keeps the pod's code and message, and clearer empty states. Nodes and Audit use plainer dashboard, health, inbox, breaker, and history wording while keeping exact counts and honest offline/refused/empty distinctions. Forum, Market, Chat, Live board, and Struct audit use clearer intros, loading and empty states, friendlier labels, plain stream labels, plain report wording, a readable market activity section, and better channel prompts. Behavior, exports, helper signatures, data-testids, safety guards, and honest refusals stay intact. Pins updated where wording assertions changed: `era-module.test.tsx`, `security-module.test.tsx`, `organizations-module.test.tsx`, `consensus-module.test.tsx`, `agents-roster.test.tsx`, `nodes-module.test.tsx`, and `audit-module.test.tsx`; dashboard suite 408 tests across 55 files and build pass. Live preview loaded the polished routes without runtime errors.

### Round 130: Era and Security routes, and more plain-prose migration

**Two new dashboard routes.** Era (`/era`) reads the pod's real `era_current`, `era_list`, `era_trace`, and `vant_succession_info` actions: it shows the open era with intent, line-item buckets, overflow flags, and integrity; archived eras newest-first with their next-wake sentences; the execution trace summary with failed spans and recent spans; and succession trust level, version, and previous brain. It also offers typed start and close actions (`era_start {intent}`, `era_close {next?}`) with a confirmation check before close, plain refusals, and refresh after success. Security (`/security`) gathers the pod's safety facts in one place: pipeline wiring checks from `security_pipeline_report`, guest roster summary from `guest_list`, recent security-related audit events from `vant_audit_list`, registered nodes from `nodes_list`, and mesh peers from `agora_nodes`. Each card has its own loading, missing-action, refusal, and empty state. The operator-seat allowlist grows from 35 to 41 tools with `era_current`, `era_list`, `era_trace`, `era_start`, `era_close`, and `vant_succession_info`; the pack row, capability test, and auth docs pin the new list. Pins: `web/dashboard/test/era-module.test.tsx` (16) and `security-module.test.tsx` (18); dashboard suite 408 tests across 55 files and build pass.

**Older pages migrate to the plain style.** Work keeps the Assign work form first and moves other actions under "Other actions this pod offers"; its labels, placeholders, helper text, and refusal wording are simpler. Config and Budgets explain what they cover, count the actions that change state, and group the panels under "Available actions" with plain write warnings. Status uses plain labels for app, bridge, pod health, pod actions, edge breakers, and the safety check. Brains renames its tabs to Notes, Search and map, and Addresses, and removes visible tool-name lines and corpus/embedding jargon while keeping the real search and projection behavior. The registry descriptions for older modules are plain one-line summaries. Tool ids, exports, helper signatures, safety copy, and honest refusals stay intact.

### Round 129: list roles and assignments, editable Organizations, and a dashboard prose pass

**The pod door can list roles and assignments.** Two new MCP tools: `teams_listRoles` (`{team?}` -> `{roles}`) reads `lib/teams.js listRoles`, and `teams_listAssignments` (`{org?, dept?, team?, brain?}` -> `{assignments}`) reads `lib/teams.js listAssignments` with optional scope filters. Both are admin-class in `lib/guests.js` `GUEST_AUTHORITY_TOOLS` and guard their handlers with `_assertNotGuestAuthority`, so ordinary guests are refused at the door and in the handler. The operator-seat allowlist grows from 33 to 35 tools; the pack row, capability test, and auth docs pin the new list. The tool count moves from 356 to 358 across the generated capability contract, refusal matrix, and home stats, and the capability matrix refreshes its `lib/mcp.js` site lines. Pins: `tests/audit-round7.test.js` (R7-3a/b cover both names, R7-3i proves a guest door call is refused), `tests/operator-seat-capability.test.js` (P1 exact 35-tool list).

**Organizations now shows saved roles and assignments and lets you edit an assignment.** The page was still the only new module not touched by the prose pass. It now loads `teams_listRoles` and `teams_listAssignments` in parallel with the org/dept/team lists, shows Roles (name, ID, resolved team, permission chips) and Assignments (agent ID, brain, resolved org/dept/team/role names with IDs, reports-to) with honest missing-tool, refusal, and empty states, and adds Roles and Assignments summary counts. Each assignment row has an Edit button that opens the Assignment tab prefilled, locks the agent ID, and saves with `editAssignArgs`: every optional scope field is sent (trimmed), so clearing a field removes it while the create path keeps omitting empty fields. Cancel edit resets the form; saved rows refresh after the door confirms. Pins: `web/dashboard/test/organizations-module.test.tsx` (16 cases, including `editAssignArgs`, `recordName`, saved role/assignment rendering, Edit button, refusal and missing-tool states).

**Dashboard prose and ease pass across new and existing modules.** Five parallel subagents simplified labels, helper text, empty states, and error copy into plain words (no "door", "tools", "surface", "payload", or "render" jargon), kept honest refusals and safety copy, and preserved test IDs and helper signatures in Consensus, Nodes, Audit, Agents, Settings, Live board, Status, Work, Chat, Forum, Market, Brains, Struct audit, Budgets, Config, Guests, Users, Pairing, Carriers, Chain, Onboarding, and Traveler. Live board retry now reruns the check instead of staying on loading. Pins updated in the owned module tests; dashboard suite 374 tests and build pass.

### Round 128: scoped operator-seat tokens, seat lifecycle, local OTP mailbox, and repeatable keyed walk

**The master pod key is no longer the dashboard operator credential.** `vant guest seat --name <name> [--expires 1h] [--brain <name>]` now mints a short-lived scoped operator-seat token `vopcap_<hex id>_<hex secret>` (default 1h, max 24h, SHA-256 hash at rest in the brain-scoped `operator-seats.json` state file through `state-store`). The pod door accepts a valid `vopcap_` token at `/mcp/exec` and `/mcp/events`, even with `VANT_MCP_REQUIRE_KEY=true`, but never treats it as a guest identity. A fixed allowlist gates the resolved tool (including `vant_call` pivots): `guest_issue`, `guest_list`, `guest_revoke`, `pairing_voucher_generate`, `security_pipeline_report`, `context_heartbeat`, `brain_current`, `brain_write`, `relay_ride`, `work_assign`, `agent_list`, `traveler_list`, `traveler_status`, `traveler_audit`; the allowlist later grew to 33 tools with the organization, consensus, mesh, and pod-audit verbs (below). Every other tool refuses `403 E_OPERATOR_TOOL_DENIED`; bad/expired/revoked seat tokens refuse `401`. Ordinary guest tokens keep the unchanged guest rule. Pins: `tests/operator-seat-capability.test.js` (11 cases, including `vant_call` pivot denial and guest refusal). Crashtest: `vant-authority/operator-seat-scoped-token-flow` exercises the real seat ledger directly (issue, hash-at-rest check, fixed allowlist, `vant_call` pivot denial, 24h TTL cap, guest-shaped/wrong/expired/revoked refusals, revoke), so `lib/operator-seat.js` leaves the transitive baseline and the adversarial no-row annotation.

**The dashboard now covers organizations, consensus, the pod mesh, the pod audit ledger, and a fuller agent roster.** Two new modules: Organizations (`/organizations`) reads `teams_listOrgs`/`teams_listDepts`/`teams_listTeams`, renders the org -> department -> team hierarchy with search/filters, and provides create forms for orgs/depts/teams/roles, agent assignment, and a permission check; Consensus (`/consensus`) reads `consensus_list`/`consensus_get`/`consensus_tally`, renders status/search filters, topic detail, ballot outcomes, quorum and voter ledgers, and provides create-topic, vote, and anonymous/scoped viewer controls with typed refusals surfaced. Nodes (`/nodes`) now renders the active property/instance, `properties()` and `health()` state, node-registry cards and stats from `nodes_list`, crew-bus identity and peers from `agora_nodes`, and `agora_sync_status` with honest absent/refused/empty/unconfigured states instead of raw call panels. Audit (`/audit`) adds a real Pod audit ledger reader over `vant_audit_list` (limit selector, total/returned counts, search, event filter, newest-first entries, expandable data) alongside the existing admin-only inbox and breakers and `vant_audit_log`. Agents (`/agents`) now has summary counts, search, state filter, state/MCP badges, and honest empty/refusal states. The operator-seat allowlist grows from 14 to 33 tools with the nine `teams_*` verbs, five `consensus_*` verbs, `nodes_list`/`agora_nodes`/`agora_sync_status`, and `vant_audit_list`/`vant_audit_log`; the pack row, capability test, and auth docs pin the new list. Pins: `web/dashboard/test/organizations-module.test.tsx` (12), `consensus-module.test.tsx` (12), `nodes-module.test.tsx` (18), `audit-module.test.tsx` (15), `agents-roster.test.tsx` (11); dashboard suite 370 tests and build pass.

**The dashboard verifies the operator key against the pod before storing it.** `POST /api/session?p=<id>` with `{token, seat: "operator"}` accepts only a `vopcap_` token for a live active admin account, calls the pod's `guest_list` with that token, and binds it server-side only on a valid pod answer. Master keys and `vguest_` tokens refuse `400 E_OPERATOR_TOKEN_INVALID`; pod refusals refuse `400 E_OPERATOR_REFUSED`; unreachable verification refuses `503 E_OPERATOR_VERIFY_FAILED`; viewers/stale sessions/disabled accounts keep their typed refusals. Live: a forged `vopcap_` token was refused by the pod and the admin session stayed unchanged; a fresh token bound successfully, then `guest_list`, `security_pipeline_report`, and `pairing_voucher_generate` returned 200 and `vant_config_set` returned `403 E_OPERATOR_TOOL_DENIED`.

**Operator seats now expire, idle out, release, and clear.** Dashboard operator seats carry a 1h TTL (`VANT_OPERATOR_SEAT_TTL_SECONDS`) and 30m idle timeout (`VANT_OPERATOR_SEAT_IDLE_SECONDS`); `DELETE /api/session?p=<id>` releases the live session's bound seat server-side and clears the raw cookie; disabling an account or losing the admin role clears/drops operator seats. `GET /api/auth/session` reports the live `{role, bound, operator}`. The ledger records `auth.seat.operator.bound`, `auth.seat.operator.refused`, and `auth.seat.operator.released` without token values or PII. Live: release moved the session to `{bound:false, operator:false}`, an admin bridge call then returned 401, and `/api/audit` showed the release row; re-binding worked. Pins: `web/dashboard/test/operator-seat.test.ts` (14 cases covering verification, TTL/idle, disable/demotion, release, audit, and precedence).

**Old guest tab tokens no longer shadow an active operator seat.** `podTokenFor` and the relay browser lane prefer a live bound operator seat over a carried `Authorization: Bearer vguest_*`; the relay accepts both `vguest_` and `vopcap_` seat tokens and forwards only the resolved credential. Settings warns when a tab still carries a saved guest token and offers `Clear saved tab token` without dropping the server-bound seat. Live: a `guest_list` call carrying an old guest Bearer still returned 200 via the operator seat, the conflict notice appeared, and clearing the tab token left `operator:true`.

**Traveler sends now reach the pod instead of failing address re-verification.** `src/lib/travel.ts` canonical JSON sorting did not recurse into arrays, so step objects serialized with insertion-order keys and the pod refused every freshly minted traveler with `E_TRAVELER_ADDRESS`. The serializer now mirrors `lib/state/canonical.js` key sorting at every nesting level. Pins: `web/dashboard/test/traveler.test.ts` M3 fixed-vector parity. Live under the operator seat: `relay.lost`, `relay.call` (`brain_current`, `guest_list`, `work_assign`), Traveler mint/send (`saved:true` via `traveler-store`), and Work Assign (traveler line + typed `E_SPAWN_REFUSED`) all reached the pod. Pins: `web/dashboard/test/relay-credential.test.ts` (8 cases) and `traveler.test.ts`.

**One clear Pod seat card replaces the split seat cards.** Settings now shows a single admin-aware `Pod seat (your identity)` card with active seat status (`operator`, `guest`, none, or memory-only), the property, release control, clear-carried-token control, a visible warning before host-level operator bind, and admin-only `vopcap_` input. Viewer accounts never see operator bind controls. State gains `actions.clearSeat(property)`, removing only that property's token/bound/operator flag and `sessionStorage` copy. Pins: `web/dashboard/test/pod-seat-ui.test.tsx` (7 cases) and existing state tests.

**Local email sign-in works on the dev stack.** New loopback-only `scripts/dev-mail-sink.js` listens on `127.0.0.2:5468` (`VANT_DEV_MAIL_PORT`), accepts `POST /otp` `{to,subject,text}`, logs only the recipient, and serves the latest message at `GET /latest` (`{ok:true, mail:{...}|null}`). `scripts/dev-stack.js` starts it in preview mode, binds `EMAIL_WEBHOOK_URL` to it, and closes it on shutdown. Live: a fresh browser context requested an OTP through the lander modal, read the code from the sink, verified it, and landed on a viewer session; the viewer refused operator bind with `403 E_FORBIDDEN` and no cookie, `/api/users` returned `403 E_FORBIDDEN`, and Settings hid operator controls. Pins: `tests/dev-mail-sink.test.js` (6 cases).

**Repeatable keyed-pod browser walk.** New `scripts/keyed-browser-walk.mjs` drives admin/viewer OTP or cookie sign-in, `vant guest seat` minting, Settings operator bind, guest issue/revoke, pairing voucher mint, guest switch-back refusal, and viewer refusal through `puppeteer-core`. It accepts `CHROME_PATH`/`PUPPETEER_EXECUTABLE_PATH` or `WALK_BROWSER_WS`, never prints tokens/cookies/vouchers/OTPs, and is syntax-checked (`node --check`). This environment has no local Chrome/Chromium binary, so the script was not executed live; every flow it covers was checked in the running preview browser.

### Round 127: admin operator-seat binding closes the admin-guest gap

**Admin dashboard accounts can bind a server-side operator seat.** `POST /api/session?p=<id>` now accepts `{token, seat: "operator"}`. The Worker accepts it only for a live active admin dashboard session with a non-empty non-`vguest_` key (max 512 chars), stores it in the session record with `seatKinds[property] = "operator"`, and returns `{ok: true, bound: true, operator: true}`. Viewer accounts refuse with `403 E_FORBIDDEN`; no session or a stale session refuses with `401 E_NO_SESSION` and never uses the raw-cookie fallback; disabled accounts refuse with `403 E_ACCOUNT_DISABLED`; a `vguest_` token presented as an operator key refuses with `400 E_OPERATOR_TOKEN_INVALID`. `GET /api/auth/session` now reports `operator` beside `role` and `bound`. Settings shows an admin-only Operator seat card that binds the key server-side, clears any carried tab token, and refreshes on reload. Pins: `web/dashboard/test/operator-seat.test.ts` (8 cases: admin bind, viewer/no-session/disabled refusals, `vguest_` rejection, guest replacement, disabled-account drop, unchanged guest binding).

**The guest rule is unchanged.** Pod guest roles and admin-class door gates were not touched; ordinary guest tokens and guest binds stay guest-only. A guest bind replaces an operator seat and clears its kind label. Live on a keyed preview pod (`VANT_MCP_REQUIRE_KEY=true`): the admin dashboard session bound the operator key in Settings (pre-bind admin call 401), then `guest_list`, `security_pipeline_report`, and `pairing_voucher_generate` each returned 200 through the bridge; a guest token got 403 on all three (`E_GUEST_ADMIN` / "guest management is admin-only" on `guest_list`); a no-session operator bind got 401 `E_NO_SESSION`; after reload `/api/auth/session` still reported `operator: true` and Settings showed the active seat.

### Round 126: admin-seat walk - guest roster, session restore, and honest seat labels

**Revoked guests now render as revoked.** `guest_list` returns `revokedAt` as an epoch-ms number, but `src/modules/guests/index.tsx` checked `typeof g.revokedAt === "string"`; revoked identities showed `active` and kept a revoke button. The roster now accepts a number or string timestamp, formats it, and hides revoke for revoked rows. Live: revoking `walk-live-guest` through `/guests` left its issued token at 401, and the refreshed roster named it revoked with no revoke action.

**The roster updates after issue.** Issuing through the Issue form left the roster stale until a manual refresh; the form now calls `onIssued()` and the roster reloads. Live: issuing `walk-refresh-check` raised the roster count from 4 to 5 without pressing refresh.

**A restored tab token no longer cancels the account probe.** `src/frame/AuthGate.tsx` cancelled its `/api/auth/session` probe when `restoreToken` changed `token`, so a reload with an adopted `vguest_` in `sessionStorage` lost the dashboard account role and bound flag (admin-only cards disappeared). The probe now runs until `account` is known; Settings' identity line says memory-only when the tab carries its own token, and bound server-side only when the session's bound token is the active one. Live: reload with the adopted pairing guest kept the admin role and lander editor, and a guest seat still got the typed `E_GUEST_ADMIN` refusal.

**Guests/Pairing admin guidance is visible again.** Round 125's `adminGuard={!open}` made the admin-only heads-up hints unreachable because the forms render only when `open` is true; both forms now show the note.

**Remaining gap: no admin-role guest.** `lib/guests.js` roles are observer/human/agent; every guest token is refused admin-only pod verbs, and `vant guest issue --role admin` follows the documented fallback to human. The dashboard admin account has no operator pod-seat path in the UI (`/api/session` accepts only `vguest_`), so the admin-only pod flows were exercised on the local host seat while redeem+adopt, account disable/enable, and lander save/reset ran through the admin dashboard account and guest binding.

### Round 125: dashboard walk - bound-session relay, lander sanitizer, honest refusals

**Server-bound sessions reach the bridge families.** The browser walk showed every relay-family call (`relay.lost`, `relay.travel`, Work Assign, Traveler send) failing with `refused: identity not valid for this surface` for an account session bound server-side: `functions/api/r/relay.ts` accepted only a `Bearer vguest_*` header as the browser lane, and `forwardDoorCalls` rebuilt the pod request without the bound token. The relay now resolves the browser lane through `podTokenFor` (Authorization header, bound session token, or raw-token cookie), requires a `vguest_` token, and forwards only `Authorization: Bearer <resolved pod token>` - never the dashboard session cookie - while keeping the caller's `?p=` property. Pins: `web/dashboard/test/relay-credential.test.ts` (bound-session forward and property routing). Live on the preview stack: the Chain probe answered `ok:true` (`relay.lost`, `brain_current`), and Work Assign reached the pod and returned its typed `E_SPAWN_REFUSED`.

**A 403 is not always a rejected token.** `src/frame/Refusal.tsx` treated every 403 as a dead access token, so valid guest seats saw "Your access token was rejected" on admin-only surfaces. Permission codes/statuses (`E_GUEST_ADMIN`, `E_FORBIDDEN`, `PERMISSION_DENIED`, `SUDO_DENIED`, ...) now show "This identity is not allowed to do that"; only 401/token/identity rejections keep the token-dead mode. Guests Roster now stores the real `ApiError` instead of synthesizing status 403 and drops the false "No pasted identity on this load" note; admin heads-up hints in Guests and Pairing use `useDoorOpen()` (token or bound session) rather than `!token`. Pins: `refusal-contract.test.tsx` C5b.

**Lander HTML sanitizer is an allowlist rebuild.** `functions/lib/lander.ts` `sanitizeOwnedHtml` now tokenizes tags quote-aware, drops active elements (`script`, `style`, `iframe`, `object`, `svg`, `math`, `base`, `meta`, `link`, `form`, ...) with or without their content, drops every `on*` attribute, and keeps only safe formatting tags/attributes. URL attributes (`href`, `src`, `cite`) are checked after repeated HTML-entity decoding and control/whitespace folding, so `jav&#x61;script:`, `&#106;avascript:`, and `java&#10;script:` are refused; `style` values with `url(`, `expression`, CSS escapes, or `@import` are dropped. Pins: `test/lander.test.tsx` (encoded URL + active tag case). Live PUT `/api/lander` with encoded payload stored `<p>ok</p><a>x</a><a>y</a><img />`; the reset (`DELETE`) restored the built-in lander.

**Smaller dashboard walk gaps.** Pairing's `deepLink` now keeps the active `?p=` property and the adopt button can replace an earlier seat instead of being disabled. LiveBoard probes the bridge for server-bound sessions too (now shows "356 tools behind it"). Forum and Market show loading/error/empty tool-list states; Chain's direct pod bridge row says `gate n/a (direct door)` instead of claiming hops refuse; Brains renders plain string lists (`{brains:["devstage"]}`) as rows instead of raw JSON; Privacy copy now states server-bound HttpOnly tokens, tab session storage, email OTP hashed codes, and the PII-free audit ledger. `scripts/dev-stack.js` defaults the test pod to `VANT_TOOL_TIER=all` (override with the env var) and runs wrangler through an orphan-guarded process-group wrapper so stopping the stack also reaps npx/wrangler/workerd; readiness fails fast if the edge exits (for example, port in use) instead of trusting a stale listener. Pins: `test/dashboard-walk.test.ts`, `test/chain-module.test.tsx`.

### Round 123: batch row classification and the last refusal follow-ups

**Batch/array row classifier.** `lib/status-result.js` adds `classifyRows(result)`: an array result returns `{ batch: true, total, refused, rows }` where every row is classified with the same conservative shape rules and each refused row keeps its own `code`, `status`, catalogue `message` and `retryAfterSeconds` hint; a mixed array keeps success and degraded rows as not-refusal; a non-array input is one row with `batch: false`; `statusForResult(array)` still returns not-refusal. The browser mirror `web/dashboard/src/lib/status-result.ts` now returns `status` from a generated map (`web/dashboard/src/lib/error-status.ts`, built by `scripts/gen-error-status.js` from the same live table, with `--check` covering it) and exports a matching `classifyRows()`. `web/dashboard/src/frame/ToolCall.tsx` uses `classifyRows` through `resultView`, so an array answer with refused rows is marked bad and lists each refused row's `[CODE STATUS]` and retry hint instead of showing one plain success. Pins: `tests/status-result.test.js` S12b, S21-S24 (plus extended S12); `web/dashboard/test/status-result-rows.test.ts`; `tests/error-status-table.test.js` T13; `web/dashboard/test/tool-call-batch.test.ts` B1-B5.

**MCP door 429 body/context parity and wire text hygiene.** The MCP HTTP door's per-client limiter 429 now keeps its `Retry-After` header and JSON-RPC message and adds `error.data { code: 'RATE_LIMIT_EXCEEDED', message, requestId, correlationId, retryAfterSeconds }` for the dashboard client (`doorRpcError`); the door still has no CORS policy and refuses cross-origin POST. Guest read/write budget 429s now send a `Retry-After` header and `retryAfterSeconds` beside `retryAfterMs` and `reasonCode`. A thrown `RATE_LIMIT_EXCEEDED` from a tool now reads the door limiter's remaining window through a closure helper (no singleton limiter) instead of the 1s fallback. `_markRefusalResult` now sanitizes refusal text fields (`error`, `reason`, `message`, string `problems` entries) through `lib/term.sanitize` with a 2000-char cap on its copy, so terminal escape/control bytes and unbounded text do not reach the wire; `code`, `tool`, booleans and degraded successes are untouched and the input is not mutated. Pins: `tests/mcp-door-429.test.js` L1-L4; `tests/refusal-wire-hygiene.test.js` W1-W4.

**Outbound Retry-After.** `lib/network.js` parses a `Retry-After` header (delta-seconds or HTTP-date, clamped to 86400s) on outbound 429/503 error responses and carries it as `err.retryAfterSeconds` and `err.details.retryAfterSeconds`; a missing, invalid or past value adds no field, and other statuses ignore the header. `network.retry()` uses the carried wait over exponential backoff, capped by `maxBackoff`. Pins: `tests/network-retry-after.test.js` N1-N7.

**Market CLI list identity.** `bin/market.js list` no longer sends the undeclared `seller` argument to `market_list` (which the payload gate refused with `E_TOOL_ARGUMENT_UNKNOWN` 400); the CLI identity rides `context.agentId`, and `lib/market.js list()` now uses `data.seller || agentId || 'anonymous'` so an explicit `data.seller` still wins while the CLI records its caller. Pins: `tests/market-cli-list.test.js` L1-L4.

### Round 122: refusal-contract follow-ups (ratchet, waits, CLI, blocked IP, JSON catalogue)

**Returned-refusal ratchet.** `scripts/returned-refusal-census.js` walks `lib/` (skips vendored code), masks comments, strings, templates and regex literals, reads top-level keys only, and counts returned object literals with `error` and no `code` (a shorthand `code` counts as coded; nested objects count once; inline `expr || { error }` fallbacks are outside this walk). The exact per-file baseline (`labs/returned-refusal-baseline.json`, 180 candidates across 42 files) and the method/ratchet doc (`labs/returned-refusal-census.md`) are pinned by `tests/returned-refusal-census.test.js` R1-R5: a new uncoded return must carry a code or be added to the baseline with a reason, and a zero entry is stale. `bin/` is out of scope for this walk.

**Door 429 wait in the body; CORS exposes the headers.** `errors.doorErrorBody(e, { retryAfterSeconds })` adds `retryAfterSeconds` to a thrown 429 body only when the door sends `Retry-After` (hard caps with no rule keep neither field nor header); the REST door (`lib/server.js`) and the MCP HTTP door (`lib/mcp.js`) pass the computed wait. When an origin is allowed, the REST CORS reply now adds `Access-Control-Expose-Headers: Retry-After, X-Request-Id, X-RateLimit-Limit, X-RateLimit-Remaining`. The MCP door sets no CORS headers of its own, so no policy was invented there; its separate per-client limiter 429 keeps its header-only answer. Pins: `tests/door-429-hint.test.js` H1-H7 plus CORS controls.

**Dashboard reads the contract.** `ApiError` in `web/dashboard/src/api.ts` now carries `code` (any table code, not only `E_*`), `requestId` and `retryAfterSeconds`, parsed from the JSON body with a `Retry-After` header fallback. `shortRefusal` prefers the parsed code and keeps the legacy wording when no body is available; `Refusal.tsx` shows the real wait for a throttled answer (`Wait N seconds, then retry.`), and `ToolCall.tsx` shows the wait on a returned refusal and a caught error. Pins: `web/dashboard/test/refusal-contract.test.tsx` C1-C6; full dashboard suite 260/260.

**CLI refusal contract.** `lib/status-result.js` adds one additive export, `formatRefusal(verdict)` (`[CODE STATUS]`, `[no code STATUS]`, optional ` (retry after Ns)`); `statusForResult`'s fields and rules are unchanged apart from the `isError` flag below. `bin/trust.js`, `bin/market.js` and `bin/api.js` print the mapped line and hint, and exit 1 on a returned refusal or thrown error (`api call` used to exit 0 on a refusal, and `run().catch(console.error)` exited 0 on a throw). Pins: `tests/cli-refusal-status.test.js` X1-X5; the existing Round 25 `tests/cli-refusal-exit.test.js` pins are untouched and still pass. Bare `node bin/api.js` (the CI smoke invocation) now prints its usage screen and exits 0 instead of defaulting to `status` and throwing `AUTH_DENIED` (which used to exit 0 through the swallowed catch); `vant api` with no subcommand is still handled by `bin/vant.js` as all-mode.

**VAF blocked IP and the named decrypt fault.** The VAF middleware's 403 blocked-IP branch now answers `code: 'BLOCKED_IP'` (new literal row `BLOCKED_IP: 403`), `Retry-After` computed from `block.until` (minimum 1 second), and body `retryAfterSeconds` when `until` is finite. The code is `BLOCKED_IP`, not `VAF_BLOCKED`, because `httpStatusFor` maps every `VAF_*` code to 400 before reading the literal map. `E_DECRYPT_FAILED` (wrong key or corrupt ciphertext from `lib/encrypt.js`) is now a named 500 fault in `errors.CODES` with an allowlist reason in `scripts/status-census.js`; it is census-visible through a per-file constant and two throws in `_fail`, and literal rows stay below 500. Pins: `tests/vaf-blocked-contract.test.js` B1-B6.

**Machine-readable catalogue and returned-helper gaps.** `scripts/gen-error-status.js` now builds `docs/reference/errors.json` (`{ source, codes: { CODE: { status, retryAfter? } } }`, sorted; `retryAfter` only on 429-mapped codes and equal to the rule) beside `docs/reference/errors.md`; `--check` fails if either output is stale, and one prose sentence in `errors.md` points at the JSON. `tests/error-status-table.test.js` T11-T12 pin currency and completeness. `statusForResult` and the browser mirror now treat `isError: true` as a refusal flag (so a data-carrying not-found answer is classified; the same shape without the flag stays a degraded success), and `market_get`/`market_getTrade` misses carry `NOT_FOUND` (404). Pins: `tests/round122-integration.test.js` I1-I4; `tests/status-result.test.js` S19-S20. Docs and records regenerated: status table, catalogue JSON, returned-refusal census doc + baseline, triage record. Status census: 1397 sites, 461 codes, 320 mapped below 500, 141 at 500 all allowlisted, 0 unlisted.

### Round 121: forum save persists; the last uncoded refusals and two new table rows

`lib/forum.js` `save()`/`load()` called `vant.islands.save(...)` with no `vant` binding, and `'forum:<name>'` is not a valid island key (`createIsland` refuses `:`), so save threw a `ReferenceError` and nothing persisted. It now uses a lazy `lib/islands.js` slot keyed `forum-<safe>`, created on first save; `load()` reads the same slot and restores `intersections` and `publications`. Pins: `tests/forum-save-persist.test.js` P1-P5 (save persists, round trip, direct islands read, overwrite, missing-name control).

The remaining real uncoded refusals from the Round 120 triage now carry table codes: `lib/stego.js` (`VAF_REQUIRED_FIELD` 400 for a missing password; `FORMAT_INVALID` 400 for manifest format and plaintext payloads; `VALIDATION_FAILED` 400 for missing version/invalid type; the wrong-password catch carries `e.code` or `DECRYPT_FAIL`), `lib/sudo.js` (`NOT_FOUND` 404 for an unknown template or task), `lib/tmp.js` (`get` and `cacheGet` misses -> `NOT_FOUND` 404), `lib/legal.js` (missing `LEGAL.md` -> `FILE_NOT_FOUND` 404; unknown section -> `NOT_FOUND` 404), `lib/connectors/git-vector.js` (`delete`/`deleteAsync` unknown id -> `NOT_FOUND` 404). Pins: `tests/returned-refusal-carry-helper.test.js` S1-S7, D1-D2, T1-T2, L1-L2, G1-G2.

Two new rows in `lib/status-literals.js`: `E_ESCROW_PENDING: 409` (the stream gate's `escrow_pending` now carries it; a pending approval is a state conflict, not a timed wait, so it has no Retry-After rule) and `E_TRAVELER_STEP: 400` (the traveler step/ledger-shape refusal shares the `E_TRAVELER_ADDRESS` class; `lib/mcp.js` `brain_write`'s traveler catch now carries the thrown code or `E_TRAVELER_STEP`, not `STORAGE_ERROR`). Pins: `tests/returned-refusal-carry-pending.test.js` P1-P5. The generated status table and the triage record (`labs/returned-refusal-triage.md`) are updated; the retry table is unchanged because neither new row is 429.

### Round 120: returned refusals get their code; degraded successes stay bare

The Round 120 walk found 371 candidate returned `{ error }` objects in `lib/` with no `code` (a single-line grep said 197; the walk includes multiline and nested objects). Triage separated real refusals from degraded successes: 161 `code:` lines were added across 24 `lib/` files, and 213 candidates remain (nearly all probes, catch diagnostics, partial results or helper validity answers). The full triage is in `labs/returned-refusal-triage.md`.

**Fixed, by area.** Market/trust/messages/settlement/memory: validation -> `VALIDATION_FAILED` (400), governance and trust denials -> `PERMISSION_DENIED` (403), missing listing/trade/conversation/message -> `NOT_FOUND` (404), budget refusal -> carries `budget.code` or `BUDGET_INSUFFICIENT` (429), escrow hold refusal -> carries `holdResult.code` or `E_HOLD_REFUSED` (429), trust ledger unreadable -> carries `e.code` or `STORAGE_ERROR` (500), sold out / already completed / no hold to release -> `CONFLICT` (409), memory persist refusal -> carries `e.code` or `MEMORY_PERSIST_FAILED` (500). Agents/lifecycle: quota -> `E_QUOTA` (429 hard cap, no header), missing agent/work -> `NOT_FOUND` (404), lifecycle state conflicts -> `CONFLICT` (409), pipeline gates -> `SUDO_DENIED` (401), `CAPABILITY_NOT_ALLOWED` (403), `RATE_LIMIT_EXCEEDED` (429), `ESCROW_DENIED` (429), `PERMISSION_DENIED` (403), recursion depth -> `E_QUOTA`, context -> `RATE_LIMIT_EXCEEDED` / `BRAIN_LOAD_FAIL`. Queue/gate/storage/cron/sync: stream gate refusal now carries the verdict code or `CAPABILITY_NOT_ALLOWED` (403), validation -> `VALIDATION_FAILED`, rate -> `RATE_LIMIT_EXCEEDED` with a hint only when the seam supplies one, quota -> `ESCROW_LIMIT` (429, rule 3600) with the quota window, missing work/stream/task/provider -> `NOT_FOUND` (404), existing/duplicate -> `CONFLICT` (409), sync conflicts -> `SYNC_CONFLICT` (409), `checkCapability` catch -> `GATE_SANDBOX_UNAVAILABLE` (500), brain storage denials -> `STORAGE_READ_DENIED` / `STORAGE_WRITE_DENIED` (403). Social/brain: missing vote/org/dept/team/island -> 404 codes (`E_NOT_FOUND`, `NOT_FOUND`, `E_ISLAND_NOT_FOUND`), vote closed/deadline/expired/already voted -> `CONFLICT` (409), bad input -> `VALIDATION_FAILED` (400) or `VAF_INPUT_INVALID`/`VAF_PATH_BLOCKED` where the module already uses it, `Not in space` -> `CONFLICT` (409), dream lock held -> `ELOCKED` (409), save/load catches carry `e.code` or their 5xx code. MCP: 27 returned refusals now carry the table code (`MCP_INPUT_INVALID` 400, `BRAIN_NOT_FOUND` / `FILE_NOT_FOUND` / `NOT_FOUND` / `AGENT_NOT_FOUND` 404, `E_TRAVELER_ADDRESS` 400, `PATH_OUTSIDE_ALLOWED_DIRECTORY` 400, `SANDBOX_EXEC_DENIED` 403, `NOT_IMPLEMENTED` / `MODULE_NOT_FOUND` / `STORAGE_ERROR` 500).

**Table change.** `CONFLICT: 409` is a new literal in `lib/status-literals.js` for state conflicts; the generated errors doc is updated. Rules: a source code is carried, never replaced by a generic one; a hard cap gets `E_QUOTA`; no hint is invented.

**Pins.** `tests/returned-refusal-carry-market.test.js` M1-M15; `tests/returned-refusal-carry-agents.test.js` (8); `tests/returned-refusal-carry-queue.test.js` Q1-Q10; `tests/returned-refusal-carry-social.test.js` (17); `tests/returned-refusal-carry-mcp.test.js` M1-M15. Each checks the code, `httpStatusFor`, `statusForResult().status`, the old error text, and controls.

**Left for next.** `lib/stego.js` (7), `lib/sudo.js` (2), `lib/tmp.js`, `lib/legal.js`, `lib/connectors/git-vector.js` (2), stream `escrow_pending` (no honest row yet), and `E_TRAVELER_STEP` (no table row). `lib/forum.js` `save()` calls an undefined `vant` binding (`ReferenceError`) and now answers `E_SAVE_REFUSED` (409); the missing binding is not fixed here.

### Round 119: the error object, both MCP lanes, the CLI census and the doc agree with the table

Five follow-ups to the status-table and refusal-code rounds.

**The error object no longer says 500 for a coded error.** `VantError` set `statusCode` to `500` unless the caller passed one, so a `RATE_LIMIT_EXCEEDED` error reported `statusCode: 500` and `toJSON().statusCode: 500` while the table and the doors answered 429. The constructor now derives `statusCode` from `errors.httpStatusFor` when no numeric status is passed; an explicit numeric status still wins. `lib/bulkhead.js` passed an explicit `503` for `E_SHED`, which the table maps to 429 (rule 1s); the field is gone, so the field, `toJSON()` and both doors all say 429. Pins: `tests/vant-error-status.test.js` V1-V6; `tests/bulkhead.test.js` P4 pin 503 -> 429 (with a table-agreement assert); `docs/operations/bulkheads.md` updated.

**MCP HTTP door and vaf middleware send Retry-After; stdio keeps the typed code.** The HTTP MCP door's throw catch now calls `errors.retryAfterFor` on a 429 and sends the header only when the rule gives one (no header for a hard cap). The `bin/mcp.js --stdio` catch used to answer every non-payload throw with `-32603` + raw message; it now classifies with `httpStatusFor`: a 4xx refusal answers JSON-RPC `-32000`, the catalogue sentence, `reason: <code>`, `data: { code, status }`, `isError: true`; a 5xx/unclassified fault answers `-32603`, `Internal error`, no code. The `lib/vaf.js` middleware 429 now sends `Retry-After` (seconds to `resetAt`) and body `code: 'RATE_LIMIT_EXCEEDED'` + `retryAfterSeconds`. Pins: `tests/mcp-door-retry-stdio.test.js` M1-M4, S1-S4, V1.

**The census reads `bin/` too.** Four CLI usage codes (`E_ERASE_ARG`, `E_ERASE_FLAG`, `E_SUBJECT_ARG`, `E_SUBJECT_FLAG`) mapped to 500 because the census only walked `lib/`. They are now 400 rows in `lib/status-literals.js`; the census reads `lib/` + `bin/` (1235 sites, 456 codes, 0 unlisted). Pins: `tests/status-census-gate.test.js` G7, `tests/lib-status-table.test.js` L20.

**The generated status doc shows the Retry-After rule.** `scripts/gen-error-status.js` now emits a "Retry-After by 429 code" table from `errors.RETRY_AFTER_RULES` (limiter TTL / daily reset boundary / `<n>s` / none) beside the status tables. Pins: `tests/error-status-table.test.js` T9/T10 (table matches the 429 set both ways).

**`statusForResult` (and the dashboard mirror) carries `retryAfterSeconds`.** The helper returned five fields and dropped the hint the refusal carried; it now returns `retryAfterSeconds` (explicit value, ceil, >=1; else null), and `retryAfterSeconds` is in `META_KEYS`. `web/dashboard/src/lib/status-result.ts` matches. Pins: `tests/status-result.test.js` S13-S18 and mirror parity.

### Round 118: swallowed gate verdicts keep their code and retry hint

Two returned refusals dropped what the gate gave them. `lib/msg.js` `post()` answered an exhausted escrow quota with `{ error }` and no code or hint; it now carries `code: 'ESCROW_LIMIT'` (status table 429, rule 3600) and `retryAfterSeconds` from `escrow.checkQuota`. `lib/market.js` `list()` and `bid()` answered `gate.checkRateLimit` refusals with `{ error: 'Rate limit exceeded' }`, dropping `code: 'RATE_LIMIT_EXCEEDED'` and `retryAfterMs`; a new `_rateRefusal()` returns the code and `retryAfterSeconds = ceil(retryAfterMs / 1000)` (1..60s). The same audit found `lib/trust.js` `record()` with the identical rate-limit drop; it is fixed the same way. The capability refusals in market (`list`, `trade`) and trust (`record`) now carry `CAPABILITY_NOT_ALLOWED` (403) instead of a bare message (a broken sandbox still passes its own gate code).

Pins: `tests/refusal-code-carry.test.js` C1-C5 (msg quota code+hint; market.list / market.bid / trust.record rate code+hint against the status and Retry-After tables; capability code 403 with a restored-sandbox control). `labs/capability-matrix.md` is regenerated (one shifted line in `lib/market.js`). `docs/reference/errors.md` states the carry rule.

### Round 117: every 429-mapped code gets an honest Retry-After

The 429 branch in `lib/server.js` gave the 1s default to every code except the three it named. All 23 codes the status table maps to 429 now have a rule in `errors.RETRY_AFTER_RULES`, resolved by `errors.retryAfterFor(error, ctx)`: the thrower's own `details.retryAfterSeconds` wins, then the code's rule. The door sends no header when the rule is `null` (a hard cap), and it never falls to a silent default.

**Windows in seconds.** 60s for the budget family (`ESCROW_DENIED`, `SANDBOX_BUDGET_EXCEEDED`, `BUDGET_INSUFFICIENT`, `E_BUDGET`, `E_BUDGET_EXCEEDED`, `E_BUDGET_REFUSED`, `E_HOLD_REFUSED`, `E_SKILL_BUDGET`, `E_SNAPSHOT_BUDGET`, `E_SCENARIO_BUDGET`) and the 1-minute limiters (`E_RATE_LIMIT`, `E_QOS_LIMIT`, `RATE_LIMIT`, `E_TRAVELER_RATE`, `E_RUNAWAY`); 3600s for the escrow quota window `ESCROW_LIMIT`; 1s for `E_SHED` (a saturated queue frees as in-flight calls finish). **Dynamic hints.** `RATE_LIMITED` and `RATE_LIMIT_EXCEEDED` take the limiter's TTL; `E_DAILY_CAP_EXCEEDED` takes the seconds to the next `escrow.dayReset` boundary. **Hard caps: no header.** `E_QUOTA`, `E_MAX_LEDGER` and `E_AGENT_BUDGET` (step/wall-clock ceiling) do not clear by waiting, so the door omits `Retry-After`.

**Throwers that know their own window now name it** (so the door uses the exact wait): the QoS limiter now computes the TTL of the minute or hour window that refused (`lib/qos.js`, global and per client); `lib/escrow.js` adds `retryAfterSeconds` to the runaway refusal (1min or 1hour) and to a refused `checkQuota`; `lib/agents/work.js` adds it to the `maxToolCallsPerMin` refusal; `lib/agents/core.js`, `lib/teams.js`, `lib/consensus.js`, `lib/vant.js`, `lib/msg.js`, `lib/cron.js`, `lib/connectors/hermes.js` and `lib/traveler.js` add it to their rate refusals. `lib/guests.js` recorded a roster cap as `RATE_LIMIT_EXCEEDED` (a rate code with no honest wait); it is now `E_QUOTA` (hard cap, no header).

Pins: `tests/rest-door-status.test.js` R9 (every 429 code has a rule; unit decisions), R10 (live hard cap sends no header), R11 (live `E_SHED` 1, `E_SNAPSHOT_BUDGET` 60, `E_RUNAWAY` and `E_AGENT_BUDGET` details win), R12 (quota refusal names its window reset); `tests/agent-budget.test.js` B1/B6 (step ceiling names no wait, minute window names 1..60s). `docs/reference/rest-api.md` and `docs/reference/errors.md` state the table. `labs/capability-matrix.md` is regenerated: the source line numbers of the capability checks in `lib/agents/core.js`, `lib/agents/internal.js`, `lib/teams.js` and `lib/traveler.js` moved with the hint edits.

### Round 116: close the two Round 115 leftovers

**1. An honest `Retry-After` for `E_DAILY_CAP_EXCEEDED`.** The daily cap is a calendar window (`escrow.dayReset` / `VANT_ESCROW_DAY_RESET`), not a per-second limit, so the 1s default was wrong. `lib/escrow.js` now computes the next reset instant and exports `secondsUntilDailyReset()`; the daily window and the cap refusal carry `resetAt` and `retryAfterSeconds`; the 429 branch in `lib/server.js` uses `details.retryAfterSeconds` when present, else that helper (60s only if the boundary is unusable). Pinned by R8 in `tests/rest-door-status.test.js` (a `+05:30` boundary: the header is the seconds to that reset, not 1s).

**2. `isError: true` on the stdio lane's own refusals.** `bin/mcp.js --stdio` writes two refusals itself, outside `mcp.execute`: an unknown method (JSON-RPC `-32601`) and a hidden tool (the `not found` result). Both now carry `isError: true`; the shapes, the message, the tool name and the id stay as they were (no forbidden/unknown split). Pinned by I6 in `tests/mcp-returned-iserror.test.js`. `docs/reference/errors.md` and `docs/reference/rest-api.md` state both rules.

### Round 115: ten follow-ups of the status-table work, done in one parallel batch

**1. The census is a gate.** `scripts/status-census.js` + `tests/status-census-gate.test.js` (G1-G6): every code string thrown or returned in `lib/` must map below 500 or sit on a `FAULT_ALLOWLIST` entry with a reason. The scan is recursive (skips `lib/vendor`), resolves per-file `const NAME = 'E_...'` constants and reads `reason:`, `status:`, `error:` and `E_`-prefixed error strings. Measured: 1227 sites, 452 distinct codes, 312 mapped, 140 allowlisted faults with reasons, 0 unlisted. Fixed a blind spot found while integrating: the first version scanned only top-level `lib/*.js` (59 codes were missed, 34 caller rows and 24 fault entries added).

**2. The pass-through returned codes and the other refusal fields.** `lib/status-literals.js` grew to 250 rows (new caller entries cover `E_TOOL_PAYLOAD_TOO_LARGE` 413, `SECURITY_PATH_ESCAPE` 400, `E_GATE_DENIED` 403, `E_JOB_LEASED` 409, `E_SHED` 429 and the rest the wider census found). Pins L15-L19 in `tests/lib-status-table.test.js`.

**3. One client mapping helper.** `lib/status-result.js` exports `statusForResult(result)` (the browser mirror is `web/dashboard/src/lib/status-result.ts` for the shape rule only). Used in `bin/trust.js` (prints `[CODE status]`) and `web/dashboard/src/frame/ToolCall.tsx` (a returned refusal renders as a refusal). `tests/status-result.test.js` 16 pins.

**4. The table is data and the docs are generated.** `lib/error.js` now holds `CODE_HTTP_STATUS` and `INPUT_HTTP_STATUS` maps instead of the long if-chain; `scripts/gen-error-status.js` writes the "Status by Code" block into `docs/reference/errors.md` (`--check` fails when stale); `tests/error-status-table.test.js` 8 pins.

**5. Two holes in the table.** (a) `E_UPGRADE_NO_SURFACE` mapped 501 with a dead catalogue sentence; the 5xx generic contract is kept and the dead row removed. (b) The `message.includes('Unauthorized')` rule now applies only to a code-less error, so a code wins; the server's auth refusal at `lib/server.js` now throws `AUTH_DENIED` (401), not `VAF_REQUIRED_FIELD`, and `tests/crashtest-server.js` row 3c asserts the catalogue code instead of the retired raw text.

**6. `isError` on the MCP result.** `lib/mcp.js` marks a returned refusal result `isError: true` (HTTP stays 200, payload kept); a degraded answer with data beside the error, and a batch, are not marked. `tests/mcp-returned-iserror.test.js` 5 pins; `tests/door-returned-status.test.js` D1/D1b/D2/D6 updated; `docs/reference/errors.md` states it.

**7. The tool contract is published.** `scripts/tool-refusal-matrix.js` writes `labs/tool-refusal-matrix.md` (356 tools: 52 return a refusal, 16 throw, 2 do both, 286 unknown by one-hop static reading) with a digest; `tests/tool-refusal-matrix.test.js` checks the page is current.

**8. A crashtest row for the returned-refusal rule.** `packs/public/vant-rest/index.mjs` gains `rest-returned-refusal-keeps-200` (a returned refusal is 200 with its code; a thrown one is 400); wired in `tests/crashtest-packs.test.js` and `packs/README.md`; the packs suite is 496 passed.

**9. `Retry-After` for `SANDBOX_BUDGET_EXCEEDED`.** The 429 branch in `lib/server.js` treats it like `ESCROW_DENIED` (60s, the same replenishing budget, not a per-second limit); pinned by R7 in `tests/rest-door-status.test.js`.

**10. The other refusal fields.** Covered by the census rules in item 1 (`reason:`, `status:`, `tenantFilter.code`, batch rows and `E_`-prefixed error strings).

**Coverage baseline.** The crashtest coverage map records the two new lib modules as a named gap: `lib/status-literals.js` (transitive, required by `lib/error.js`; graded by the lib-status-table and census tests) and `lib/status-result.js` (unreached by any pack; graded by `tests/status-result.test.js`). `tests/crashtest-coverage.test.js` is 18 passed.

Left for a later pass: `E_DAILY_CAP_EXCEEDED` still gets the 1s default `Retry-After`; `bin/mcp.js`'s stdio unknown-method result does not carry `isError`.

### Round 114: a returned refusal keeps its 200, and the reason is pinned

**The decision: a returned refusal keeps HTTP 200.** Round 113 classed the codes a tool handler returns; this round decides what the door does with them. The 200 says "the door carried the call out", and the body says what the tool decided. A returned refusal is a result, not a transport failure.

**Why not the mapped status.** A 4xx would replace the body with a door error body (`{ code, message, correlationId }`), so the caller would lose the answer it asked for: the workId, the batch rows, the partial result. A 4xx that kept the payload would be a status the body does not match. And the shapes are not one shape: `{ ok: false }` is a refusal, but `{ query, results: [], error }` and `{ count: 0, sources: [], error }` are degraded successes, a batch row's error is one row's verdict, and the MCP schema gate answers `{ error: 'MCP_INPUT_INVALID' }` where `error` IS the code (measured on the live door this round). A door cannot tell these apart by field name, so it cannot pick a status without a per-tool contract. The code is already classed by `httpStatusFor`, so a client that wants a status maps it.

**A refusal the door RAISES is still the mapped status** (rounds 109-113). The two rules sit in one suite so they cannot drift: D3 throws a refusal through the same REST door and asserts 400.

`tests/door-returned-status.test.js` pins it: D1 the MCP door answers 200 for a returned refusal with the code in the body; D1b the schema gate's second shape is still 200 and its `error` code maps 400; D2 the REST `/call` door answers 200 for the same refusal; D3 a thrown refusal answers its mapped status; D4 the returned code maps below 500; D5 the decision is written in BOTH references - `docs/reference/errors.md` (the full reason) and `docs/reference/rest-api.md` (where a REST client reads about `/call`, with a link to the decision) - and the pin reads both files, so a silent reversal or a one-sided edit fails the build; D6 the control that a successful call is still 200 with its result. The `tests/door-error-honesty.test.js` header now says "a refusal it RAISES", with a pointer to this decision.

### Round 113: the returned refusals - codes that never meet the catch

**Rounds 109-112 audited throws. A refusal that is RETURNED never meets a catch, so none of them could see it.** A tool handler can answer `{ error, code }`, `{ ok: false, code }` or a batch row instead of throwing; the door puts that object in a 200 payload, and no code path ever asks `httpStatusFor` about it. A census over the door layer (`lib/mcp.js`, `lib/server.js`, `lib/api.js`, `lib/vant.js`) finds 37 returned codes; two were already mapped (`AUTH_DENIED` 401, `VAF_DENIED` 400) and 35 answered 500.

**24 are the caller's mistake and now answer a 4xx.** 429: `ESCROW_LIMIT`, `RATE_LIMIT`, `E_BUDGET_REFUSED`, `E_HOLD_REFUSED`. 409: `LOCKED`, `E_SAVE_REFUSED`, `E_RIDE_REPLAY`. 404: `E_AGENT_ABSENT`, `E_DELEGATION_PARENT_UNKNOWN`. 403: `E_SPAWN_REFUSED`, `E_DELEGATE_REFUSED`, `E_IDENTITY_MISMATCH`, `E_LOCK_IDENTITY`, `E_TENANT_CHANNEL`, `E_RELAY_BAD_ORIGIN`. 400: `E_TASK_ABSENT`, `E_ERA_UNROUTED`, `E_TIMEOUT_NOT_APPLICABLE`, `E_WATCH_ONE_SHOT`, `MCP_INPUT_INVALID`, `E_RELAY_BAD_PATH`, `E_RELAY_NEEDS_ENVELOPE`, `E_RELAY_UNKNOWN_EVENT`, `E_RIDE_DECODE`. They are rows in `LITERAL_HTTP_STATUS` in `lib/error.js`, beside the round-112 literals.

**11 are genuine faults and keep their 500, with a reason each in the pin**: `CHAIN_WITNESS_FAILED`, `ERROR` (`vant.act`'s catch-all), `RETRY_EXHAUSTED`, `E_TENANT_FILTER`, `E_RIDE_OFFLINE`, `E_RIDE_CLOCK_UNTRUSTED`, `E_RIDE_DISPATCH`, `E_RELAY_UPST`, `E_SANDBOX_STATUS`, `E_SUCCESSION`, `GATE_SANDBOX_UNAVAILABLE`.

**The transport is unchanged, on purpose.** A returned refusal still rides HTTP 200 with the code in the payload: that is the MCP tool-result shape, and the REST `/call` and the route table answer the same object. The table's job here is to CLASS the code, so a client that maps it (or a future door that does) gets 429/409/404/403/400 instead of "Internal error". Changing the status of a returned result would change the tool contract for every client, which is a separate decision.

`tests/lib-status-table.test.js` grows L10-L14: L10 every returned caller row answers its status and a caller sentence (fails on the pre-fix tree on all 24 rows); L11 every returned fault row answers 500 with the generic body; L12 every returned code is still in the door layer; L13 the control that an unknown returned code is still 500; L14 a LIVE `work_assign` refusal (`E_TASK_ABSENT`) is fed back through the table and answers 400.

### Round 112: the literal codes - 63 more strings that answered 500

**Round 111 left the literal codes out. This round classifies them.** A literal code is a `code: 'E_...'` string thrown without a `CODES` entry; the status table only knew `CODES` values, so all of them fell to 500 with "Internal error" and no code. A census over `lib/` finds 63 such codes still at 500 (three literal throws already carried `statusCode: 4xx` - `E_RELAY_GATE_REQUIRED`, `E_CREW_KEY_REFUSED`, `E_SIDECAR_QUEUE_FULL` - and were already right, so they are not in the count).

**42 are the caller's mistake and now answer a 4xx.** 404: `AGENT_NOT_FOUND`, `E_BACKUP_NO_SNAPSHOT`, `E_BRAIN_MISSING`, `E_GRANTS_NOT_FOUND`. 403: `E_AGENT_ISOLATED`, `E_APPROVAL_SCOPE_MISMATCH`, `E_ISLAND_DISABLED`, `E_ISLAND_WRITE_DENIED`, `E_SCOPE_FORBIDDEN`, `E_SKILL_MODULE_REFUSED`. 409: `E_BRAIN_ENCRYPT_DISABLED`, `E_BRAIN_SCRATCH` (a precondition on the deployment, not a fault). 429: `E_TRAVELER_RATE`. 400, the 29 input refusals: key escrow and Shamir (`E_KEY_INVALID`, `E_KEY_QUORUM`, `E_KEY_SHARE_CORRUPT`, `E_KEY_SHARE_MISMATCH`, `E_KEY_SPLIT_OPTIONS`, `E_SHAMIR_FIELD`, `E_SHAMIR_NO_POINTS`, `E_SHAMIR_SHAPE`), delegations and grants (`E_DELEGATION_INPUT_INVALID`, `E_GRANTS_ACTOR`, `E_GRANTS_INPUT`), escrow inputs (`E_ESCROW_RETRIES_INVALID`, `E_ESCROW_USAGE_INVALID`, `E_ESCROW_VARIANCE_THRESHOLD`), crypto (`ENCRYPT_INPUT_INVALID`, `E_HASH_INPUT`, `E_DECRYPT_ALGORITHM`, `E_DECRYPT_FORMAT`), `E_AUDIT_ACTION_INVALID`, `E_BACKUP_DELTA_NOT_RESTORABLE`, `E_BRAIN_MANIFEST_INVALID`, `E_BRAIN_NOT_A_FILE`, `E_BULKHEAD_INPUT`, `E_BULKHEAD_UNKNOWN_SURFACE`, `E_EMBED_PROJECTION`, `E_INPUT`, `E_INVALID_ARCHIVE`, `E_SEARCH_DEPTH`, `E_STATE_PATH`. They are written down once, in `LITERAL_HTTP_STATUS` in `lib/error.js`; `NETWORK_BLOCKED` and `HEALTH_PORT_INVALID` (round 111) moved into the same map.

**21 are genuine faults and keep their 500, with a reason each in the pin.** `BRAIN_CIRCUIT_OPEN`, `E_AUDIT_LEDGER_CORRUPT`, `E_BACKUP_EMPTY`, `E_BRAIN_MANIFEST_UNREADABLE`, `E_BRAIN_SEAL_ROUNDTRIP`, `E_BRAIN_TREE_UNREADABLE`, `E_CLOCK_UNTRUSTED`, `E_CREW_NO_SECRET`, `E_CREW_REVOKE`, `E_CREW_SIGN`, `E_ESCROW_LEDGER_UNREADABLE`, `E_GRANTS_DENIED` (its message is "ledger unreadable", so the name lies about the class), `E_GRANTS_WRITE`, `E_ISLAND_MANIFEST_UNREADABLE`, `E_KEYS_STATE_UNREADABLE`, `E_KEY_AUDIT_REQUIRED`, `E_LAYOUT_MARKER_CORRUPT`, `E_LAYOUT_MARKER_EVIDENCE`, `E_SHAMIR_DIV_ZERO`, `E_WITH_ACTIVE_ASYNC`, plus the three already classified in round 111 (`HEALTH_EXPRESS_UNAVAILABLE`, `NETWORK_BODY_TOO_LARGE`, `SYNC_FAIL`).

**A literal keeps its name.** None of the 42 was added to `CODES`: the catalogue `DOOR_MESSAGES` is pinned total over `CODES` values (E2), and several literals share a class with an existing `CODES` name. The table matches the string, and the sentence is the status class fallback (`STATUS_MESSAGES`), so a 400 literal says "The request is not valid." rather than a per-code line. That is the trade: no duplicate names, a less specific sentence.

`tests/lib-status-table.test.js` grows L6-L9: L6 every literal caller row answers its status and a caller sentence; L7 every literal fault row answers 500 with the generic body; L8 every literal is still thrown in `lib/` (no stale row); L9 the control that an unknown literal is still 500. L6 fails on the pre-fix tree on all 42 rows; L7-L9 hold both ways.

### Round 111: the lib-wide table - faults keep their 500, a caller's mistake does not

**The 36 codes round 110 reported are classified, and the caller ones are fixed.** A census over every `throw` in `lib/` named 38 codes that mapped to 500. Twenty-five of them are a caller's mistake: an absent record or file (`FILE_NOT_FOUND`, `STORAGE_DATA_NOT_FOUND` - 404), a value the door cannot use (`FORMAT_INVALID`, `INVALID_LEVEL`, `LOCK_TOKEN_INPUT_INVALID`, `MEMORY_INPUT_INVALID`, `MEMORY_FORGET_RECEIPT_REQUIRED`, `PATH_OUTSIDE_ALLOWED_DIRECTORY`, `SECURITY_DANGEROUS_FILENAME`, `STORAGE_FORMAT_INVALID`, `STORAGE_TYPE_UNKNOWN`, `VALIDATION_FAILED` - 400), a capability refusal (`READ_PERMISSION_REQUIRED`, `WRITE_PERMISSION_REQUIRED`, `SUDO_RESTRICTED`, `NETWORK_BLOCKED` - 403), a busy lock or a moved remote (`LOCK_ACQUIRE_FAILED`, `LOCK_FAILED`, `LOCK_TIMEOUT`, `SYNC_CONFLICT` - 409), a payload over its cap (`STORAGE_CAPACITY_EXCEEDED`, `STORAGE_LIMIT_EXCEEDED` - 413), and a budget already spent (`SANDBOX_BUDGET_EXCEEDED` - 429). Each has its own catalogue sentence; before this round every one answered 500 with "Internal error" and no code.

**Fifteen codes are genuine faults and keep their 500, with a reason each.** `GIT_ERROR` (a git command failed), `GITHUB_SYNC_FAIL` (a provider sync failed), `HEALTH_EXPRESS_UNAVAILABLE` (express is not installed), `SERVER_START_FAILED` (the sidecar never became healthy), `STORAGE_ERROR` (a write did not land), `UNKNOWN` (an embedding provider, a security module or a token is missing), `INTERNAL_ERROR` (the deliberate failure specimen), `WAL_SEALED_NO_OPENER` / `WAL_SEALED_UNOPENABLE` (the sealed journal cannot be opened), `SANDBOX_CIRCUIT_OPEN` (the subsystem failed repeatedly), `NETWORK_BODY_TOO_LARGE` (the upstream answered more than this pod will hold), `MODULE_NOT_FOUND` (a module is not installed), `NOT_IMPLEMENTED` (a provider method was never built), `SYNC_FAIL` (the sync base class) and `CONFIG_MISSING` (a setting is absent at boot).

**Two codes carried both classes, so the table could not change as a whole.** `UNKNOWN` was the caller's code in `msg.js` (a bad `maxMessages`, scope, era tag, participant cap), `recursion.js` (a bad operation name) and `cache.js` (a value over the cap), and the fault code everywhere else; `GITHUB_SYNC_FAIL` was a bad privacy value at one site. Those nine sites now throw `INPUT_VALIDATION_FAILED`, and the two codes keep their 500 for the fault sites. A 5xx body is generic by design and carries no code, so the table cannot fix a mixed code by mapping it.

**Two codes are literals the callers read by name.** `NETWORK_BLOCKED` (the network gate, pinned by eight suites) and `HEALTH_PORT_INVALID` (the health door) are not in `CODES`, so the table matches them as strings; a new `CODES` entry would have added a duplicate of `NETWORK_DENIED`. `NOT_IMPLEMENTED` was mapped to 501 first and reverted: `doorMessageFor` answers "Internal error" for every status at or above 500, so the 501 gave the caller nothing the 500 did not and told a small lie about the pod's health.

`tests/lib-status-table.test.js` pins it: L1 every caller row answers its status and its sentence (no path, no slash); L2 every fault row answers 500 with the generic body and no code; L3 every classified code is still thrown in `lib/`, so a table entry cannot outlive its throw site; L4 the split sites throw the typed code (behavioural, through `msg.create`); L5 the control that a code in neither table is still a 500. L1 fails on the pre-fix tree.

### Round 110: the REST door's status table, audited the same way

**Two refusal codes on the REST request path answered a bare `Internal error`.** Round 109 ran this audit over `lib/mcp.js`; this is the same census over `lib/server.js` and the route layer it mounts (`lib/api.js`). `lib/server.js`'s own ten throws all name a mapped code, and the one code that maps to 500 - `CONFIG_MISSING` at the TLS bind - never answers a request, because the server refuses to start. There is no bare `throw new Error` in `lib/server.js`, `lib/api.js` or the chain modules they call (`vaf`, `qos`, `escrow`, `limits`, `header-value`, `vant`), so that half of the audit is clean.

The finding is in the route layer. `api.execute` throws `INPUT_VALIDATION_FAILED` when the operation names no tool, and the same code is thrown by the request-path collaborators (the vaf gate's `Input validation failed`, the crew bus's name and port checks, the regex safety check, the lock token check). `httpStatusFor` had no row for it, so every one of those refusals reached the wire as a 500 with the reason erased. It maps to 400 now, with the catalogue sentence "The request is not valid." The pipeline's QoS refusal, `RATE_LIMITED` (`lib/pipeline.js`), was outside the table too, so a rate-limited `POST /call` answered 500; it maps to 429 now, and the door's `Retry-After` branch treats it as the limiter it is. `E_RELAY_GATE_REQUIRED` is a literal code, but it carries `statusCode: 400` and the table honours that, so it is left as it is - a census that reads only `code:` would have called it a 500 by mistake.

`tests/rest-door-status.test.js` pins it: R1 every thrown code in `lib/server.js` maps below 500 or is the bind refusal (allowlisted with its reason); R2 no bare `throw new Error` in either file; R3 every thrown code in `lib/api.js` maps below 500 or carries an explicit 4xx `statusCode`; R4 the table rows; R5 the LIVE door with the real route table mounted - a routed write succeeds, a bent body answers 400, a mapped refusal answers 400, and none of them says "Internal error"; R6 the control that a plain `Error` is still a 500 fault. R3 and R4 fail on the pre-fix tree; R1, R2, R5 and R6 hold both ways and are guards.

**Reported, not changed.** A wider census over `lib/` finds 36 codes that are thrown somewhere and still map to 500 (for example `VALIDATION_FAILED`, `FILE_NOT_FOUND`, `NETWORK_BLOCKED`, `LOCK_TIMEOUT`, `SYNC_CONFLICT`, `NOT_IMPLEMENTED`). Many are genuine faults (`GIT_ERROR`, `WAL_SEALED_NO_OPENER`, `STORAGE_ERROR`); the rest are a per-module judgement and were outside this door's scope. Also observed and not changed: `lib/server.js` answers `VAF_REQUIRED_FIELD` (400) for "Unauthorized - valid API key required", which is the wrong class for an auth refusal but not a 500, and changing it would change what clients see.

### Round 109: a caller's mistake is never a 500

**Fourteen throws in the MCP door answered a bare `Internal error` for things a caller did wrong.** `httpStatusFor()` is the one status table; a code it does not know falls to 500, and a 500 body is generic by design, so the caller also loses the reason. The audit mapped every `throw new errors.VantError` in `lib/mcp.js` and found four code families outside the table: `STORAGE_NOT_FOUND` (7 sites - an unknown traveler id, an address that does not re-verify, an absent packet) answered 500 and is now 404; `CONFIG_INVALID` (4 sites - a secret key set through the config door, the operator's `config.json` written or read through the storage door) answered 500 and is now 400; the storage door's sudo refusal carried the literal `E_STORAGE_SUDO_REQUIRED`, which is not in `CODES` at all, and is now `SUDO_DENIED` (401); and the MCP recursion guard borrowed `BRAIN_LOAD_FAIL` for a caller's runaway loop, and is now `VAF_OBJECT_TOO_DEEP` (400). Two deliberate fault codes keep their 500: `INTERNAL_ERROR` (the retry-demo failure) and `CHAIN_WITNESS_FAILED` (a dispatch bypassed the security chain - the pod's invariant broke, not the caller's request).

`tests/door-status-table.test.js` pins it: S1 every thrown code in `lib/mcp.js` maps below 500 unless it is one of those two stated faults; S2 every `CODES.X` the file names exists (a typo would be `undefined`, also a 500); S3 an unknown traveler id answers 404 with catalogue text; S4 a secret key through the config door answers 400; S5 the table rows; S6 the control that a genuine fault still answers 500 "Internal error" with no code. S1, S3, S4 and S5 fail on the pre-fix tree. Two door-body pins used "restore a missing image" as their fault specimen; a missing image is now a typed miss (404, catalogue text), so their specimen is a file that exists and is not an image - the 5xx surface is still graded, with the same generic body and correlation id.

### Round 108: consent is the door's to state, and a refusal is never a server fault

**The market consent fix moved into the door.** Round 107 made the page send `context.consentGiven: true`. The flag belongs one layer down: `market_list`, `market_bid` and `market_trade` now take an optional `context`, and the door states `consentGiven: true` when the call leaves it out. An explicit `false` is still refused, and the refusal now NAMES the missing field - `consent flag missing: market_list needs context.consentGiven: true`, code `E_MARKET_CONSENT` - where it used to say "Governance: listing not allowed" for a caller's omission. `market_bid` and `market_trade` had no `context` parameter at all, so the flag could not reach the gate; both have one now. The gate below the door is unchanged: a library call with no flag is still refused. The `/market` page states the flag for all three write verbs as well, so it never depends on the default, and an explicit `false` typed in a raw panel is kept so the gate stays visible.

**Two MCP calls answered a bare `Internal error` for a guest.** `security_pipeline_report` and `pairing_voucher_generate` guard themselves with `_assertNotGuest`, which threw `API_REQUEST_INVALID` - a code the status table did not know - so the class fell through to 500 and the door replaced the refusal with the generic fault body. The guard now throws `PERMISSION_DENIED` (403, "This operation is not permitted."), and `httpStatusFor` maps `API_REQUEST_INVALID` to 400 so no caller error can reach the wire as a fault again. `security_pipeline_report` also scanned `<repo>/lib/lib` (it joined `'lib'` to a `__dirname` that already was `lib`) and answered `{scanned: 0}` as a success; it scans the real tree now. The dashboard suite is 252 green, the live-fire regressions 26, and `tests/market-consent-door.test.js` ships 10 pins of which 9 fail on the pre-fix tree (D10, the voucher mint, is the control).

### Round 107: every page walked as a guest, and the market gate says what it wants

**The market refusal had a name.** `market_list` answered "Governance: listing not allowed" on the test pod. The cause is one missing flag: `lib/market.js` asks governance with `requiresConsent: true` and reads `context.consentGiven`, which defaults to false, so `lib/governance.js` refuses with "Consent required" while the copy blames governance. The same call with `context: { consentGiven: true }` created `listing_2b55f994`. `/market` now has a **Place a listing** panel that sends the flag and says in plain words why the refusal happens; a listing placed through the page created `listing_c4d59167`. Pinned by `web/dashboard/test/market-consent.test.tsx` (M1 the args, M2 the copy).

**Every dashboard page was walked on a guest seat** against the local pod, photographed, and the tool verdicts recorded in `artifacts/dashboard-walk.md`: 356 tools, 159 callable without args, 116 ok, 12 refused by the seat (admin-only guest management, exec-class verbs, network egress, compute, the guest response cap), 31 business errors, 197 needing args. Two findings beyond the market one: the Pages bridge caps 120 calls a minute per session (`E_EDGE_THROTTLED`) and a guest token carries a write budget of about 20 writes before it answers "write budget exhausted". `security_pipeline_report` and `pairing_voucher_generate` answer a bare `Internal error` over MCP while the voucher path works from the CLI.

### Round 106: every home page has one h1, and every description fits

**Eleven of twelve home pages had no `<h1>`.** Only the lander did; every other page's first heading was an `<h2>`, so a screen reader and a crawler got no page title. Each page's section heading is now its `<h1>` (`.sec-head h1` keeps the design's scale, not the hero's), and the maintenance stage - which is what `/status` prerenders while its live board is gated off - carries one too. The build's own audit went from "no non-empty h1" on `/status` to none, and all 12 baked pages now carry exactly one.

**Two descriptions were outside the 70-165 band** (`/` at 249, `/audit` at 234), so search results truncated them. Both are rewritten (153 and 165). Four more pages had a client meta description that differed from the prerender's - the same page describing itself two ways - and those are synced.

`web/home/test/page-headings.test.mjs` pins it: H1 (one `<h1>` per page component), H2 (the maintenance stage), D1 (70-165 characters), D2 (client meta equals prerender). H1, D1 and D2 all fail on the tree before this round; the suite is 114 tests green after it.

### Round 105: a bound session is an identity, found by running every module against a real pod

**Four modules said "Not connected" to a signed-in, bound session.** Running the dashboard against a live test pod (Pages functions under `wrangler pages dev`, a local KV, a local mail webhook, and `vant headless` with `VANT_TOOL_TIER=all`) showed /work, /brain, /budgets and /config refusing with "No identity is active yet" while /agents, /chat, /forum and /market were live. Cause: the four gated on the PASTED token only, and the server-bound lane (prd-web.md 3.5) keeps no browser copy. `useDoorOpen()` in `frame/conn.tsx` is now the one rule - pasted token OR a live account session bound for this property - and the four modules use it. `test/door-open.test.tsx` pins it: D1 fails on the pre-fix gate, D2 (anonymous still refuses) and D3 (a pasted token still opens) are the controls.

**The endpoint card now names a refusal as a refusal.** A cross-origin read that the door refused and a host that is DOWN both reach JS as one bare `TypeError: Failed to fetch`, so the card said "unreachable" for a pod that answered in curl and declined the origin. `settings/door-probe.ts` classifies the failure with an opaque `mode: "no-cors"` probe: a resolve proves the host answered, so the copy says the door does not allow THIS site; a reject keeps "Unreachable from THIS browser". Pins P1/P2 are the behavioural pair, P3 pins the probe shape, P4 keeps the two copies distinct; the live card was checked in both states.

**Two setup facts, measured, that the docs did not say.** A fresh `vant headless` exposes the CORE tier only (15 tools) until `VANT_TOOL_TIER=all` is set (356 tools); and `agent_list` filters by tenant, so a guest with no workspace sees an empty roster even when agents exist. Both are behaviour, not defects, and both now have a run recipe in AGENTS.md.

### Round 104: the traveler lane's floor comes from the peer, and the public surfaces were opened

**A brain restored from an older backup minted counter numbers the peer had already opened.** The nonce ledger knew only what THIS install issued; nothing on the traveler lane passed the peer's mark as a floor, so the restored brain shipped a doomed record, the peer refused it, and the sender learned nothing. The landing ACK now carries `lane: { keyId, opened }` (highest sequence that peer opened) on a success AND on a replay refusal. `sendTraveler` persists it in `state/nonce-offsite.json` - its own file and lock, so restoring the ledger alone does not restore the mark - and `allocate()` reads the offsite mark for the keyId it is about to mint. A ledger below it refuses `ENCRYPT_NONCE_ROLLBACK` locally, before the wire, and the caller cannot forget the floor because it is not the caller's argument. The mark is monotonic; a corrupt offsite file refuses `ENCRYPT_NONCE_LEDGER_CORRUPT` rather than reading as zero. `tests/nonce-offsite-floor.test.js` ships 10 pins: O1/O2/O2c/O3/O4 fail on the pre-fix tree (8 of 10 fail there in total), O5 is the no-mark control, and O6/O7 are labelled durability guards. Field 0 AAD is unchanged.

**Three public surfaces got a full once-over, and opening the dashboard found the worst one.** `npm run dev` served the vendored `functions/lib/*-contract.cjs` raw, so every named import failed to link and the whole SPA booted to a blank page with no console error; a dev-only Vite plugin now wraps those contracts into ESM and derives the export names from the contract itself. `Frame` wrapped EVERY route in the auth gate, so `/terms` and `/privacy` answered the sign-in lander instead of their own text; the legal pages now render in a public shell, pinned by `test/public-pages.test.ts`. The dashboard's relay-posture card no longer stays on "loading" when `/api/r/capabilities` answers 200 HTML on a host with no functions, and `travelerCall` treats 404/501 as "this deploy has no carrier": the Work action still runs, says no traveler exists, and a real refusal still stops it (pins E5 plus the existing E1-E4). The relay README taught a retired r/1 generation and a parity block that does not exist; five truth pins now derive the routes, header and caps version from the handler and the vendored contract. The home site's `/audit` page had no client meta entry, so it hydrated to a 404 title while serving 200; the entry is added with a three-way pin. The home audit also measured 11 of 12 pages with no `<h1>` and out-of-range meta descriptions - reported, not fixed.

### Round 103: field 0 rides the tag, the last named pending closes, and two same-tick admits cannot both open

**The AEAD tag covered the plaintext and left field 0 unauthenticated, so a ciphertext holder could rewrite the counter sequence under a valid tag.** Field 0 carries the KDF parameters, the salt, the cipher id and, on an ordered lane, `nonce-ctr-<n>`. `openLane()` reads that number and lets it move the durable nonce high-water mark, so one edited field could deny every later genuine row on the lane; the field could also be stripped and leave the record with no order at all. An at-rest record now ends field 0 with `aad-v1`, and the tag is computed over `vant-field0-v1 NUL <field 0 as written>` (`cipher.setAAD` / `decipher.setAAD`). A record with no marker is the pre-pass format and still reads with no AAD forever; an unknown marker (`aad-v2`) or an unknown `vant-kdf-v<N>` header refuses with `E_DECRYPT_FORMAT` rather than falling back to no AAD. The record keeps its four colon fields and the relay wire keeps its frozen bare-salt shape. `tests/encrypt-field0-aad.test.js` ships 8 pins: four tamper pins that fail on the pre-fix tree (rewritten sequence, stripped marker, unknown marker, unknown version) and four controls (genuine record, six-field pre-#595 record, relay envelope, ordered-lane seal). `tests/crypto-agility.test.js`'s fixtures moved with the marker without weakening a check.

**Two named gaps closed beside it.** `lib/round-manifest.js` signed every row through `lib/agent-keys` directly, so a manifest named its key but not its algorithm - the last entry on the dated pending list in `tests/alg-agility.test.js`. `mint()` now seals through `lib/record-alg`, so every row carries `alg` and `kid` INSIDE the signature; `verify()` dispatches on the row's own `alg`, and an unknown id, a swapped `kid` or a stripped stamp is refused (a stripped stamp is a failed signature, not a legacy row). A row written before the stamp still verifies inside the documented legacy window. Pins A12 and A12c-A12g: five of the seven fail on the pre-fix tree, and A12b/A12f are the controls. `lib/genesis.js` claimed its admission ceremony only AFTER the ring-secret lookup, so two `admit()` calls for the same joiner in one tick both passed the guard and the second overwrote the first - the #534 clobber, still open for calls that start together. The slot is now reserved synchronously before the first `await`, a refused setup releases only its own reservation, and the new pin starts both calls in one tick with the secret in the store (the slow path): exactly one opens, the other answers `E_ADMIT_IN_PROGRESS`, and the open ticket is the winner's.

### Round 102: the audit after the batch (five lane fixes, the missing crypto module, and a mesh handshake)

**CI was green on `2680d99d`; the audit found five real defects beside it, and each is now fixed with a pin that fails on the old code.** `lib/agent-isolation.js` added the ACTIVE brain to every caller's allow-list, so any agent could read the operator's brain with no share (`brainsFor()` now uses it only when the registry names no brain); a path-scoped share never granted, because a stored relative path was compared with a full path (`_relInBrain` / `_sharePath` now compare in one brain-relative POSIX form and `grant` refuses `..` and absolute values). `lib/consensus.js` kept the resync vote block in an in-memory map, so a restart accepted votes while the dated quarantine still stood (`_resyncGateFor` reads the persisted record every time), `lib/round-manifest.js` `record()` now stamps its round under the brain lock and re-reads inside it, and `releaseResync` only lifts the gate when the store confirmed the release (`E_RESYNC_RELEASE_UNKNOWN`). `lib/encrypt.js` bounded the counter sequence (digits only, `Number.isSafeInteger`, typed `E_DECRYPT_FORMAT`) so a rewritten `nonce-ctr-<n>` cannot move the high-water mark or exhaust it, and `lib/nonce-ledger.js` refuses a present-but-corrupt ledger with `ENCRYPT_NONCE_LEDGER_CORRUPT` instead of silently resetting its marks; `allocate()` refuses `ENCRYPT_NONCE_EXHAUSTED` at the safe-integer ceiling. The catch census is restamped 690 to 691, the measurement the durable-peek `try` in `encrypt.js` produced.

**The Round 100 CHANGELOG claimed `lib/record-alg.js` shipped, and it had not: only branch `agent/crypto` carried it, while #595 and #578 were closed as completed.** Commit `b503bdb5` is now merged on `axolotl` with the ordered-lane seal kept beside the alg/kid stamping (48 alg pins, the unknown-alg and hybrid fail-closed cases included). One named pending stays: `lib/round-manifest.js` still signs through `agent-keys` directly, and the alg suite's dated pending list names it rather than hiding it.

**The audit's gate gaps closed in the same round.** `node scripts/gen-trust.js --check` now runs in the `ci` job, `npm run fuzz` runs in the nightly lane (#574), and `npm run security:clock` runs in the weekly lane (#696), so three scripts that existed and graded nothing now grade on a schedule. Two issue-acceptance crashtest rows landed: #533's partition/rejoin quarantine (votes withheld, an unknown release refused) and #534's second concurrent admit (`E_ADMIT_IN_PROGRESS`). The pack census moves to 358 rows and 77 attacked modules, and `lib/record-alg.js` stays a named baseline gap pinned by its own suite rather than an unreviewed module.

**The mesh suite no longer bets on a clock.** It started the member 2500ms after the host, slept 6000ms before the first send and 12000ms before the member printed; one run lost that bet with `ECONNREFUSED` and read as "member not ready". The children now hand-shake through ready/done marker files in a temp dir, the ports come from the OS, and the member prints only after its own durable facts (one landing body and the replay refusal) exist. Two docs that send a reader to a write door (`docs/brain/memory-conflicts.md`, `docs/operations/bulkheads.md`) were re-measured: nine stale `file:line` citations now name the real call.

### Round 101: the counter nonce gets a durable sequence first, and the fleet boundary is written down (#526, #699)

**A deterministic GCM counter nonce is only safe behind a sequence that cannot repeat, so the sequence landed before any lane may ask for one.** `lib/nonce-ledger.js` keeps one row per `keyId` (`sha256(key + salt)`) in `state/nonce-ledger.json` through the state store: `issued` is the last number handed out and `opened` is the highest one accepted. Every allocation runs under the brain's cross-process lock, so two writers cannot read one value and both mint it; an unavailable lock refuses with `ENCRYPT_NONCE_BUSY` and never falls back to a random nonce. A floor above `issued` is a restored or cloned brain, and it refuses with `ENCRYPT_NONCE_ROLLBACK` instead of replaying. Reopening a sequence at or below `opened` refuses with `ENCRYPT_NONCE_REPLAY`, the AEAD tag is verified before the high-water mark moves, so a forged record cannot advance it, and the table holds 512 keys and refuses a new one rather than forget a mark. `lib/encrypt.js` adds `sealLane` / `openLane` / `orderedLanes`: only the `traveler` and `audit` lanes may use a counter, any other lane or an unpinned salt refuses with `ENCRYPT_NONCE_LANE`, and the record keeps its four `:` fields, so the sequence rides field 0 as an optional `nonce-ctr-<n>` and every v1 ciphertext still decrypts.

**The traveler wire is the first real caller, so the counter is no longer dead code.** `lib/crew-bus.js` adds `laneSeal` / `laneOpen`: the bus derives a per-sender lane key from the route's shared secret (`sha256(domain, lane, sender, secret)`) so the HMAC secret never leaves the transport and two nodes cannot count into one sequence, then seals with `Encrypt.sealLane('traveler', …)` and opens with `Encrypt.openLane`. `sendTraveler` seals by default; `{seal:false}` keeps the plaintext wire for an older peer, and a receiver still accepts a plaintext payload. A retry lands under a fresh number, while a byte-identical wire record refuses with `ENCRYPT_NONCE_REPLAY`. The pins are `tests/encrypt-counter-nonce.test.js` (nine: restart, rollback, v1, two concurrent writers, lane refusal, replay, and the forged-record high-water case) plus the mesh suite, which now proves a real seal over the wire and a refused replay. The audit lane stays available and unclaimed: audit rows are HMAC-chained, and a sealed row store is a separate slice. The lock's stale TTL is 10 s, so a killed writer blocks new allocations for at most that long. Separately, `docs/integrations/fleet-boundary.md` records why this repo consumes the struct family and speaks railyard's connector verbs rather than being re-stamped as a coreforge site: no `site.config.js`, no `.coreforge/`, no `coreforge update` lane, one door at `lib/connectors/index.js`, and `railyard/lib/connectors/CONTRACT.md` plus `railyard/lib/api.js` named as the contract a new connector adapts to.

### Round 100: nine lanes, seventeen issues, and a cadence gate that decides what a commit may be called (#533, #534, #537, #542, #563, #570, #573, #574, #575, #578, #587, #588, #595, #615, #668, #678, #696)

**The second half of the security 0.9 backlog landed on `axolotl` as nine branches, one per lane.** `lib/genesis.js` keeps a per-joiner admission ceremony map instead of one `_admitHelloState` slot: concurrent admits for different joiners complete, a second admit for the same joiner is refused `E_ADMIT_IN_PROGRESS`, and an abandoned ceremony expires on its TTL. `lib/mesh-status.js` reports per peer `{fingerprintAge, revocation, lastSeenMs, trust}` and exits 2 when any peer is revoked, while a peer with no pinned key reads `stale` rather than `verified`. `lib/round-manifest.js` gives each node a signed per-topic chain, and `consensus.resync()` withholds a vote until a peer is caught up, quarantining a forked or badly signed chain with a typed reason instead of merging it. `lib/traveler.js` gains `reconcile` / `quarantineFork` / `mergeOnRejoin`: two advances past the same seq are a fork, both branches stay readable as evidence, `advance()` refuses a quarantined branch with `E_TRAVELER_FORKED`, and only `resolveFork()` reopens one. `lib/agent-isolation.js` resolves the calling principal at the storage seam and refuses another agent's private brain with `E_AGENT_ISOLATED` unless an audited, TTL-bounded share exists. `lib/connectors/node.js` runs untrusted code in a worker thread with `resourceLimits`, a hard kill and one `compute:node:exec` audit row carrying the code hash and never the source. `lib/record-alg.js` stamps `{alg, kid}` on every signed record it owns and refuses unknown, unavailable, wrong-kid, stripped or out-of-window stamps; `ml-dsa-65` is registered with no provider so a record claiming it fails closed, and the hybrid id needs both halves. `lib/subject.js` now reads the real store shapes, exports traveler bodies, erases a subject's message rows on delete and writes the signed receipt before anything leaves. `lib/conformance/iso27001.json` maps 18 Annex A controls to mechanisms with 5 named gaps, and `vant conform --profile iso27001` reuses the bundle machinery. `scripts/fuzz-parsers.js` reaches the six parsers the issue names (found and fixed a raw `RangeError` out of `stego.decode()` on a truncated PNG, and a grader that scored Node `ERR_*` codes as typed refusals). The release job declares `environment: npm-release`, a `workflow_run` lane enables auto-merge for Dependabot security updates only, and `scripts/repro-build.js` packs a commit twice and compares the digest. `docs/security/trust.md` is generated from a claim registry whose rows must resolve to a real test, a real gate and a real proof path.

**Two process laws measured this round.** The cadence gate accepts only `fix:`, `chore:`, `deps:`, `docs:`, `test:`, `release:`, `promotion:`, `revert:` or `agent-<name>:`; a branch commit named after its lane (`mesh:`, `crypto:`, `subject:`) fails the PR's `ci` job, so the batch landed as one merge on `axolotl` and the branches were closed rather than merged. And `web/home/src/generated/stats.json` drifted on every branch the moment it was merged with a sibling, because each branch restamps its own tree: the merged tree is the only one whose counts are true, so the restamp is a per-merge step and the final numbers are lib 256, tests 772, docs 225.

### Round 99: the security 0.9 P1 batch lands, seven PRs and one lane at a time (#531, #532, #535, #539, #561, #564, #565, #566, #582)

**Nine open P1 issues became seven parallel branches, and the gates they tripped were as much the work as the features.** `lib/crew-bus.js` now signs every envelope with the sending node's ed25519 identity and refuses an unsigned, forged or revoked-key envelope before any payload gate (shared HMAC is the opt-in `legacy` factor); `lib/agent-keys.js` carries a signed revocation with a monotonic epoch that a revoked key cannot outrun and a new key ends. `lib/team-snapshot.js` ships a host-signed roster so a member resolves a team scope from the JV it acked instead of its own empty store, and `lib/scope.js` `explain()` names the refusal. `lib/ledger.js` chains every row with `seq`/`prevHash`, refuses a torn peer snapshot in `merge()` and reports the first break in `verify()`, while stamping inside the brain lock so two writers cannot mint one seq. `lib/escrow.js` binds an approval to `{travelerId, station}`, records the burn and names the original traveler on reuse; `lib/traveler.js` `witness()` compares the declared station bill with the observed landings, refuses an off-route hop with a dated nonconformity row, and `lib/carriers.js` quarantines a diverged letter. The Docker lane is now signed and attested (cosign plus SLSA on the registry digest, self-verified in the workflow) beside the npm half that already shipped. `lib/memory.js` quarantines a row written from untrusted provenance, keeps it readable but unable to authorise, and adds `provenance` / `distrust` plus a `memstruct@1` round trip. `vant conform` builds a dated ISO 9001 evidence bundle with a hash manifest and a `--verify` that refuses a flipped byte.

Measured on the merged tree: `libModules 253`, `testSuites 763`, `lint:home` and the capability matrix restamped once, `adversarial-row-gate` 0 findings, fs census 98/681. Two laws this batch proved. A PR that adds a suite ALWAYS drifts `web/home/src/generated/stats.json`, so the feed is a per-branch commit and the merged tree is restamped once, never per PR. And the `crashtest-base` lane runs the MERGE BASE's packs against the PR's code, so a PR cannot relax the attack row that grades its own refusal: #564's `E_APPROVAL_SPENT` moved into `details.approvalCode` because the base row still demands the family code `E_TRAVELER_STEP`, and the sharper code needs its own base-first PR.

### Round 96: the CVE fix-target clock runs in CI (vant#546)

**`scripts/cve-clock.js` could grade a disclosure against the response targets, but nothing called it and the ledger it reads did not exist.** `labs/security-advisories.json` is now a committed ledger (`{version: 1, advisories: []}`; no published advisory yet, so the clock prints "nothing to clock"). `npm run cve:clock` runs it, the `ci` job runs that script on every pull request, and the existing weekly cron re-runs the lane so an overdue row fails between commits. Three pins join `tests/cve-clock.test.js` (T19 committed ledger passes, T20 the script and step exist with the weekly cron, T21 an overdue synthetic advisory exits 1 with `OPEN-OVERDUE`). `.github/SECURITY.md` and `docs/security/advisories.md` state the wiring; the GHSA-to-ledger sync stays a named follow-up.

### Round 95: the cadence gate refuses a shallow base

**Three PRs went red on the cadence step with 1646 "no round prefix" findings on branches that were clean.** The job log showed the range: a step earlier in the `ci` job ran `git fetch --depth=1 origin "$BASE_REF"` in the shared checkout. That marks the base commit as a shallow boundary, so every commit older than the base looks reachable only from the head, and `base..HEAD` returns the whole history. The adversarial row gate no longer fetches with `--depth`; it fetches `+refs/heads/$BASE_REF:refs/remotes/origin/$BASE_REF` and diffs against that named ref. Cadence now refuses a shallow checkout with `CANNOT MEASURE` and the fix in the message, instead of grading a range it cannot trust (pin C21). The cadence step also reads `--git-base=origin/$BASE_REF`: `FETCH_HEAD` is a shared file with one line per fetched ref, so the first line is not the base.

### Round 94: the webhook write check asks `canWrite` (vant#685)

**`lib/webhooks.js` gated subscription writes on `_checkWrite`, which read the store's capability flags by name; a store that answers `canWrite(storeId)` was never consulted.** The check now calls `canWrite` when the store exposes it and keeps the flag read as the fallback, and `_checkWrite` is awaited so an async verdict is honored. The capability matrix pins the new shape across store implementations, the hardening suite passes 30 of 30, and `AGENTS.md` records the discovery: shared helpers that look for a flag instead of calling the store's own method fail open on stores that only implement the method.

### Round 93: the provenance handoff is digest-pinned (vant#676)

**The `publish` -> `release` handoff moved the provenance files through the artifact store, and nothing checked those bytes.** `publish` now writes `provenance.sha256` and passes the manifest's own sha256 to `release` as a job output, a channel the artifact store cannot rewrite. `release` re-hashes the downloaded manifest and refuses on any difference, then runs `artifact-digest.js verify --strict`. The step is skipped when the output is empty (manual-first or already-served cuts, where `publish` uploads no provenance). Three pins join `tests/artifact-digest.test.js` (26 passing), and `docs/operations/release.md` states the handoff next to the existing digest section. The attestation is not widened to the manifest: the SLSA subject digest still covers the tarball.
### Round 92: the fs census becomes a ratchet (vant#548)

**The structural scan already held six request/process modules to a 26-row ledger. Its `fs` census was the hole: a new module calling `fs.readFileSync` was printed in a count and never failed the scan.** The census is now a ratchet. `scripts/runtime-fs-baseline.json` records 98 files / 681 call sites at this cut; growth fails with `E_FS_CENSUS_GROWTH` and names the file, a shrink passes and prints the headroom, `--stamp-fs` lowers the ceiling and refuses to raise it, and a missing baseline fails the run. `npm run lint` runs the scan, so the gate rides the lint door. Five pins join the suite (P16-P20, 20 total, all passing); `docs/security/structural-scans.md` states the ratchet and the real numbers.

### Round 97: the ISO 9001 map is data, and a gate reads it (vant#567)

**`tests/iso9001-carriers.test.js` hardcoded its ten clauses: nothing tied a clause to a mechanism, a record or the test that walks it.** `labs/conformance/iso9001.json` now holds 10 clause rows (`clause`, `title`, `mechanism {path, contains}`, `record`, `test`, `note`) plus 3 named gaps (6.1 risks, 7.2 competence, 9.2 internal audit), with `labs/conformance/iso9001.schema.json` next to it and no new dependency. `scripts/conformance-registry.js` refuses a row whose mechanism path or symbol is gone, a missing record, a test that never walks the clause, an orphan clause, a duplicate, a bad gap and an unknown key; `--check`, `--json` and `--render` ship with it. 14 pins in `tests/conformance-registry.test.js` cover the refusals and the exit codes, and the carrier test now loads the registry, so the walked set and the listed set cannot drift. A mapping is not a certificate.

### Round 98: a brain can be deleted on purpose (vant#579)

**The data-minimization page said the only whole-brain erasure was a manual `rm -rf`.** `vant brain delete <name>` now plans by default (paths, file count, bytes) and removes `models/private/<name>` and `models/public/<name>` with `--yes`, pops the persisted stack, re-checks and prints `residue: none`. It refuses a non-segment name, the active brain (`E_BRAIN_ACTIVE`) and a missing brain (`BRAIN_NOT_FOUND`), with a containment check per root. 17 pins in `tests/brain-delete.test.js` cover plan-deletes-nothing, both trees and the stack repair, a second delete, the active refusal, five traversal names and a stack-only brain. `docs/about/data-minimization.md` and `docs/security/erasure.md` state the command; git history stays the record.

### Round 91: the gate flags are checked against the lanes

**Round 90 set `gates.packstruct`, `gates.crashtest` and `gates.poststruct` true because `test.yml` runs all three. Nothing read those flags.** `packs/public/lane-shapes` lands (from govstruct 1.2.0) and makes the claim checkable in three steps: `gate-has-lane` refuses a declared-true gate with no CI lane (`E_GATE_UNLANED`), `lane-is-declared` refuses a lane that runs a tool the config marks false (`E_GATE_LANE_UNDECLARED`), and `gate-lane-bites` refuses a declared-true gate whose only lanes cannot fail (`E_GATE_LANE_INERT`). The pack reads workflow structure, not lines: it parses jobs, steps, flow filters and block scalars, so a commented-out command or a `continue-on-error` step does not count as a lane.

Measured on this tree: the first run against the stale `false` flags answered four `E_GATE_LANE_UNDECLARED` refusals (packstruct, crashtest x2, poststruct); with Round 90's `true` flags and this pack, all three checks answer zero findings. `packs:lint` moves to 32 packs / 375 ids, `packs:audit` keeps its three pinned known findings, and the crashtest surfaces already split `{ checks }` packs into `checkPacks` (Round 90), so the new pack is never attacked or sharded.

### Round 90: govstruct 1.2.0 lands with its four shape packs

**The hold from Round 88 is lifted.** `govstruct` moves `1.1.1` -> `1.2.0`. The cut turns a zero-pack `check` from a pass into a refusal (`E_NO_PACKS`), so the four check-profile packs `govstruct init` scaffolds now live in this tree: `packs/public/env-shapes`, `floor-shapes`, `pin-shapes` and `version-shapes` (56K, pure readers over files on disk). On this tree `env-shapes`, `floor-shapes` and `pin-shapes` answer zero findings.

**The three `version-truth` findings are lawful surfaces, so the check learned the layout.** It refused `web/home` (`1.0.0`) and `web/dashboard` + `web/relay` (`0.1.0-alpha.1`) against the root `0.8.6`. Those are independent deliverables, not workspace members: the root declares no `workspaces`, and ADR 0006 plus the one-way boundary say the web apps carry their own version. The vendored `version-shapes` pack now compares only package.json files the root actually declares as workspaces, so a root with none cannot refuse a lawful app version. `govstruct.config.json` now declares `packstruct`, `crashtest` and `poststruct` true: `test.yml` runs all three lanes, and the old `false` flags were the exact drift the 1.2.0 notes name. `scripts/audit-deps.js` (the pinned HOLD note and `FAMILY_PINS`), `govstruct/compliance/vant.json`, `packs/README.md` and the `test.yml` step comment move with the cut, and `NOTICE.md` plus `.github/sbom/vant-os.cdx.json` are regenerated from the final lock.

**The crashtest surfaces learned the second profile.** `packs/public/` now carries both profiles, and packstruct SPEC v1 section 3 declares a profile by entry shape, not by a manifest field. `scripts/crashtest-run.js` loads the manifest contract only and splits the `checks`-shaped packs into `checkPacks`, so they are never run as attack packs and never planned onto a shard. `tests/crashtest-packs.test.js` still discovers and manifest-validates every pack, then hands a check-profile pack to its own host instead of demanding an EXPECTED row, and the shard-plan pin counts both lists against the tree. Measured: the contract suite 488 passed / 0 failed, shard-plan 12 / 0, `--plan` names 27 scenario packs plus the four check packs, and `crashtest lint-determinism` stays flat over 32 sources.

### Round 89: the container ships Node 26, and the ceiling moves with it

**The image and the published range now agree.** `Dockerfile` moves to `node:26-alpine@sha256:86e5f875...` - the multi-arch index, so amd64 and arm64 both resolve, and its config says Node 26.15.0. The one-line bump was not enough on its own: the manifest capped the tree below 25 and `vant doctor` called 26 untested. `engines.node` now opens to `>=20.19.0 <27.0.0`, `lib/node-support.js` adds 26 to `POLICY.tested` and moves the exclusive ceiling to 27, the `ceiling` and `ceiling-wall` jobs run Node 26, and `docs/getting-started/install.md` plus `.github/SECURITY.md` name 26 as the tested ceiling. Measured before this change: the full wall on Node 26.15.0 answered 754/754 in 740.8s (Node 24.22.1: 754/754 in 728.8s), `npm ci --omit=dev` installed clean, and `vant --version` printed 0.8.6. `vant doctor` no longer warns on 26; 27 is odd and still warns.

### Round 88: the npm group bump rides six tool cuts, and govstruct waits at 1.1.1

**The npm-minor-patch group lands its six clean updates.** `gamestruct` 1.7.1, `packstruct` 1.1.5, `poststruct` 1.5.0, `monoforge` 1.2.1 and the two `@typescript-eslint` 8.75.0 packages pass every gate on this tree, and `NOTICE.md` plus `.github/sbom/vant-os.cdx.json` are regenerated from the final lock. `govstruct` stays at 1.1.1: 1.2.0 refuses this repo's crashtest packs with `E_NO_PACKS` because it now expects check-profile packs, so that cut needs its own PR and a pack-layout decision. `poststruct` 1.5.0 is the family cut, so `scripts/audit-deps.js` and `govstruct/compliance/vant.json` move their pin with it.

### Round 87: a DSAR export, a delete with a receipt, and a receipt that checks offline

**Data subject access (vant#668).** No command found what a brain holds about one person, exported it, or proved a delete. `lib/subject.js` + `vant subject` now name four categories with a count each - brain files (path or text names the subject), live audit rows, `state/traveler-ledger.json` rows and `state/msg-conversations.json` rows - and report an absent store as an empty category WITH its reason instead of dropping it. `delete --apply` hands the brain files to `lib/erasure.js` (receipt first, `legal:erase` tombstone last) and signs a receipt under `<brain>/legal/subject-receipts/`; `verify --receipt` recomputes the HMAC offline from the canonical bytes. A delete without a key is refused before the first file leaves. 10 pins in `tests/subject-access.test.js`; X3 is the discriminating one (a sibling subject's file and rows must stay out), measured by making the matcher always answer true. Named gaps: the export is JSON, not a zip (no archive dependency), the receipt is keyed HMAC and not a public signature, and `lib/subject.js` carries an audited no-row annotation in `scripts/adversarial-row-map.json` rather than a pack row.

### Round 86: the named gaps closed, and eight more security-0.9 issues

**A newer brain layout is read-only in the store too, and health says so (vant#656, both named gaps).** `lib/storage/file.js` `write()`/`delete()` now refuse a path under a `models/` tree whose `private/.layout-version.json` is above `LAYOUT_VERSION`, with `E_LAYOUT_DOWNGRADE` and `details {marker, onDisk, supported, where}` - before the WAL intent, before any bytes land, and measured on the tree being written rather than on this process's install. Reads still work, a path outside `models/` is never refused, and `writeRaw`/`deleteRaw` stay explicit bypasses. `lib/health-report.js`'s `migration` row now fails on a downgrade and names both versions instead of answering "no pending migrations", and `lib/health-human.js` prints the versions and the upgrade remedy instead of the legacy-import advice. 8 pins in `tests/layout-write-refusal.test.js`; W6 and W7 flip pre-fix (`the migration row is "ok" on a v4 tree`, `a FileStorage write landed on a newer layout`), W4/W5/W8 and the outside-`models/` control hold on both trees. `docs/operations/downgrade.md` drops its named-gaps section.

**The pod's own response headers are graded (vant#664, gap closed).** Every `res.setHeader`/`writeHead` in `lib/server.js` handed its name and value to Node, which refused a control character with a raw `ERR_INVALID_CHAR` and the door answered a 5xx fault with no code. The security header map and each CORS allowlist entry are now graded in the constructor (`E_HEADER_INVALID`, `details.where` names the option), and `_guardResponseHeaders()` wraps `setHeader`/`writeHead` at the door's mouth so a route-built header is refused before the response is committed - an uncaught one answers HTTP 400 with `code: E_HEADER_INVALID`. 11 pins; H8/H9/H11 flip pre-fix (`the set-point refusal is not typed: ERR_INVALID_CHAR`, `the refusal answered 500 instead of 400`), H10 is the control.

**Model provenance has an operator surface and reaches the bundle (vant#631, both named gaps).** `vant model pin|list|verify` exposes `lib/model-provenance.js`: a pin records the provider, model, version and WHO pinned it (`--by`, on the audit row), a changed `--version` says DRIFT and appends a `model:drift` row naming both versions, and a malformed value is the module's `E_MODEL_PROVENANCE_INVALID` (exit 1, store untouched). `vant export bundle` now carries `provenance.json` - the pins, the drift rows, the declared model and a stated self-attestation limit - inside the L-hash chain, so editing it fails `vant export verify` with `E_BUNDLE_TAMPERED`; bundle format is v2 and v1 bundles still verify. 6 new pins (M9-M14): all 6 fail on the pre-fix tree ("Unknown command: model", no `provenance.json` in the chain); the 8 existing pins hold. The residual is unchanged and still stated: a declaration is self-attestation.

**The daily cap counts the whole day, and rolls when you say (vant#635, both named gaps).** The install-wide daily spend window is now written on every debit, cap or no cap, so a cap set at noon bounds the rest of the day against the morning too; the residual is honest - a debit recorded by an older binary left no day total, and a budget row carries a cumulative `spent` with no timestamps. The window rolls at `escrow.dayReset` / `VANT_ESCROW_DAY_RESET`, a UTC offset `+/-HH:MM` (default `+00:00`); an unusable value refuses the window `E_ESCROW_DAY_RESET_INVALID` instead of falling back to UTC. `vant escrow status` and `vant escrow daily` print the day and the boundary. 11 pins; D7-D10 flip pre-fix, D11 is the older-store control.

**TLS verification is on and cannot be turned off (vant#663).** Nothing under `lib/` or `bin/` ever set `rejectUnauthorized` to false (measured: zero hits), so the missing pieces were a private-CA path, a typed refusal and a gate. `VANT_CA_BUNDLE` adds anchors to the system roots, is graded before Node sees it (regular file, at most 4 MiB, at least one `CERTIFICATE` block, every block parses) and refuses `NETWORK_TLS_REFUSED` reason `ca-bundle` BEFORE the socket if it cannot be used; a verification failure is the same code with reason `verify` instead of the raw `DEPTH_ZERO_SELF_SIGNED_CERT` it used to be. `network.tlsPolicy()` reports the posture, and `tests/tls-policy.test.js` T1 gates `lib/` and `bin/` for every way to widen trust with an empty allow-list. `docs/security/egress.md` documents the proxy story it measured (Node 24 needs `NODE_USE_ENV_PROXY=1`; `fetch()` is not covered). 8 pins; T3-T6 and T8 fail pre-fix.

**A tool call is an untrusted document (vant#633).** `JSON.parse` accepted `{"a":1,"a":2}` as `{a:2}` and a 1000-deep object without a word, and the schema validator ignored every field it did not declare, so a hostile provider could smuggle a parameter through the door or an in-process call (measured: 10 MB of arguments ran the tool). `lib/tool-payload.js` grades the payload in one place: a 1 MiB size cap, a duplicate-key refusal read off the TEXT, at most 32 levels of nesting, 512 keys per object, 10000 items per array, 512 KiB per string, and an undeclared argument refused when the schema declares its own `properties` (a bare `{type:'object'}` tool stays permissive). Both seams are in `lib/mcp.js`: the door body parse and `_executeTool`. 12 pins; 10 flip pre-fix, 2 are controls. `tests/mcp-schema.test.js` carried a pin that ASSERTED the pass-through; it grades the refusal now.

**An audit row is a graded extract, not a copy of the payload (vant#667).** `audit.log(action, data)` wrote `data` whole, so a token, an API key or an envelope dump reached the one file this tree never rewrites, while the same bytes were already redacted on their way to stderr. `lib/audit.js` now grades the payload in `_gradePayload()` before the row digest covers it - both writers (`log()` and `batch()`) call it, so a new module inherits the grade and nothing opts in - and a module outside `lib/audit.js` writes no ledger. Exact credential shapes, secret-named keys and home paths are stored as `[REDACTED:...]`; the entropy heuristic's run is restored in place because masking an opaque identifier erased evidence (a delegation row lost its `actor`, `agent` and `chain`). 14 pins; E12 is a real census (11 writers through one seam), E14 grades the writer against a seven-credential corpus and fails pre-fix with the plaintext still in the row. Residual in `docs/security/erasure.md`: shape-based, so free-form prose about a person still lands.

**A scheduled job carries the authority it was minted with (vant#638).** A timer was unattended authority: measured, a job scheduled by a `['canRead']`-only agent still fired after that agent's set was emptied, because `schedule()` dropped the `authority` option and `status()`/`list()` had no creator key. A schedule record now holds the creator, the granted set (the delegation canon: `null` = ROOT), the capability the job needs and an expiry. `schedule()` refuses a capability the creator does not hold (`E_CRON_AUTHORITY_DENIED`) and refuses to arm an agent-minted grant it cannot audit (`E_CRON_AUTHORITY_UNAUDITED`); a fire is graded against the creation snapshot intersected with the creator's current set before the claim is taken, and a lapsed or revoked grant refuses (`E_CRON_AUTHORITY_EXPIRED` / `..._DENIED`) with the refusal counted, emitted as `task:authority-refused` and written to the ledger. `cron.grant()` / `vant cron grant <id> --for 30d --by <you>` renews (only narrowing, row first, rollback on a failed row), and `vant cron list` prints creator, set, needed capability and expiry per job. A legacy record (no authority block) still fires and is marked `legacy` - refusing it would stop every backup a stock install already armed. 16 pins; all 16 fail on the pre-fix tree.

**An upgrade is a second door, and it answers the same rule (vant#665).** `lib/server.js` registered one request handler and no `'upgrade'` listener, so Node answered an upgrade as an ordinary request (measured on the base tip: 401 with no `code`, 404 for the path, never a `101`) - the chain ran only by that fallback, and registering a streaming route would have moved the request off it with no policy to inherit. `lib/upgrade-policy.js` now decides every upgrade on the raw socket with the ROUTE's own rule (`server.authRequired` + `x-api-key`): no credential and an invalid key are `E_UPGRADE_UNAUTHORIZED` (401), a guest or habitat token is `E_UPGRADE_FORBIDDEN` (403), and an authorised upgrade is `E_UPGRADE_NO_SURFACE` (501) pointing at `GET /mcp/events`, the plain authenticated tap that does stream. Any future route wraps its socket in `guardStream()` - 1000 messages, 1 MiB, 10 minutes, 60 s idle - and U10 fails any `lib/` or `bin/` upgrade handler that does not consult the policy. 11 pins; U1-U4 flip pre-fix, U5 is the control.

**A hold's expiry is a duration, not a wall reading (vant#639).** A hold stores `timeout = Date.now() + holdTimeout`, and #637's guard only DELAYED the wrong answer a clock step produces: measured, a hold with 300s left answered `{held:false, reason:'expired'}` 61s after a +1h step, and a hold 1s past its window answered `{held:true}` after a -2h step. Each hold now also carries the monotonic deadline it was taken with, stamped with a per-process epoch, and the liveness check answers from it when the row carries this process's stamp - a `settimeofday` cannot move it. The wall reading is the witness: a disagreement past the 5s budget sets `inconsistent`/`skewMs` on the answer and emits one `escrow:hold:inconsistent`. A row another process (or an older binary) wrote answers from its absolute expiry, and a `createdWall` in the future REFUSES `E_CLOCK_UNTRUSTED` rather than resurrecting a dead hold. The store-load prune asks the same rule. 8 pins; H1-H4, H6 and H8 flip pre-fix, H7 is a control. Residual: a restart loses the monotonic baseline, so a forward step across one is indistinguishable from an old row.

**A prompt is policy, and it is hashed (vant#632).** `lib/prompt-template.js` hashes the 26 shipped `AGENT.md` prompts into `models/public/vant/agents/templates.json`, and `resolve(id)` refuses a brain-local copy that would replace a shipped one (`E_PROMPT_TEMPLATE_SHADOWED`, 403, both digests). Measured before the fix: `protos.loadProto('general')` answered the private copy with no word. An override needs an operator (`allowLocal(id, {by})`), writes a `template:override` row before the store accepts it, and an approval that cannot be audited does not take effect. `record(id)` puts the digest on a `template:used` audit row, and `vant export bundle` carries every digest in `provenance.json` inside the L-hash chain. 6 pins; P2 and P5 flip when the shadow check is removed, and the pre-fix suite cannot run at all (no module) - said in the header rather than claimed as a flip.

**The gates this round tripped.** The catch census re-baselined from 638 to 647, which is the measurement (the payload door, the upgrade policy, the cron verdict and the provenance guards each brought a documented catch), and C1 still passes at zero undocumented awaited-write swallows. `audit-round12-doors` D4 expected `MCP_INPUT_INVALID` for a call that omits a required field AND sends an undeclared one; the payload gate answers first with `E_TOOL_ARGUMENT_UNKNOWN`, so the pin now grades "a typed refusal, never `Unknown tool`, and never a code-less body" and says why the order is deliberate. Three lock-audit suites read the LOCAL `models/` tree; two stale lockfiles whose holder pid was dead (left by an earlier run in this workspace, not tracked and not in any commit) failed them and CI could never see it - check the holder before believing a lock-audit red.

### Round 85: four more issues in parallel, and every pin measured on the tree it names

**An older binary refuses a newer layout (vant#656).** A tree written by a newer vant opened without a word in an older binary, which then wrote back the fields it knew. `migrations.writeRefusal()` reads the layout marker and refuses a marker above `LAYOUT_VERSION`; `assertWritable(where)` throws `E_LAYOUT_DOWNGRADE` with `details {onDisk, supported, remedy, where}`, and the one locked `models/state.json` read-merge-write in `lib/brain.js` asks it before the lock is taken. Reads keep working. `vant doctor` prints `layout: v4  this binary supports up to v3  READ-ONLY`, carries the `layout` object in `--json`, and exits 1 on a read-only tree. `docs/operations/downgrade.md` states the mode. 5 pins; 3 flip pre-fix (absent exports, `saveNeuronState` answering `{"ok":true}` on a v4 tree, `doctor --json` with no `layout` field); W4 and W5 are controls. Named gaps: the health `migration` row still does not fail on a downgrade, and the file-level brain writers are not guarded.

**One header grammar where the wire is built (vant#664).** Measured first: the relay builds no caller-supplied header at all (`relaySend` sends a fixed `content-type` and the hex HMAC, `relay.hop` forwards `content-type`), so the boundary is `network.fetch(headers)`, which the relay, `sendWebhook` and the adapters all ride. Node already refused a CR/LF/NUL value there, but as a raw `TypeError` (`ERR_INVALID_CHAR`), and the peer received 0 requests, so no injected header ever left the process. The gap was the untyped refusal and the unwritten grammar. `lib/header-value.js` now states it: the name is an RFC 7230 token (at most 256), the value is HTAB, SP, 0x21-0x7E or 0x80-0xFF (at most 8192), anything else is `E_HEADER_INVALID` (400). The refusal names the header, never echoes the value, and prints the name with control characters replaced. `lib/network.js fetch()` asserts before DNS and socket, and `sendWebhook` keeps the typed code. 7 pins; 6 flip pre-fix (four on `ERR_INVALID_CHAR`/`ERR_INVALID_HTTP_TOKEN`, one on a missing `code`, one on the missing module), H4 is a control. Named gap: the pod's own response headers come from boot options and are still graded by Node per request.

**A decision row can name its model (vant#631).** `lib/model-provenance.js` defines one strict shape `{provider, model, modelVersion?, promptTemplateId?}`, resolves a declaration from `VANT_MODEL_PROVIDER`, `VANT_MODEL`, `VANT_MODEL_VERSION` and `VANT_PROMPT_TEMPLATE_ID`, and keeps a per-provider pin store at `<brain>/state/model-pins.json`. A malformed value refuses `E_MODEL_PROVENANCE_INVALID`. `audit.log()` validates a payload's `provenance`, stores the normalized object inside `data` where the row digest covers it, and appends a `model:drift` row BEFORE the row that revealed the version change; a malformed provenance writes no row. 8 pins; 6 flip pre-fix against a behaviour-only stub (so the flip is the behaviour, not a missing module), 2 are controls. Residual, written into `docs/security/known-gaps.md`: a declaration is self-attestation. Vant has no language-model call site, so the ledger proves that a claim was made, by whom and when, not what the provider served. `vant model pin` is a library function, not a CLI command yet.

**A daily cap that a task budget cannot lift (vant#635).** Per-task budgets each kept their own headroom, so a loop that spread its work over tasks spent without a ceiling. `lib/escrow.js` now keeps an install-wide daily window in `escrow.json` (`daily: {day, spent}`, `dailyCap`) and enforces it in `_recordSpend` before the rate window: the debit past the cap is refused `E_DAILY_CAP_EXCEEDED` (429) with `spent`, `cap`, `headroom` and `day`, while the task's own row keeps its headroom. The UTC day boundary asks the clock guard, so an untrusted clock refuses instead of opening a new day. `setDailyCap(n, { by })` appends an `escrow:daily-cap` row BEFORE it accepts the value, refuses without an operator identity, and refuses the change when the row cannot be written (`E_ESCROW_CAP_UNAUDITED`). `vant escrow daily [<n>]` sets it, `status` prints the headroom, and `escrow.dailyCap` / `VANT_ESCROW_DAILY_CAP` are documented. 7 pins. Six fail pre-fix by absence, so the enforcement seam alone was also removed: D1 then records 10 of 10 debits under a 50-credit cap, D2 leaves the task row at 100 instead of 50, D3 finds no day total on disk, D5 reports `spent: 0`; D7 is the uncapped control. Named gaps: the cap counts debits made while it is set, and the reset boundary is fixed UTC.

**The gates the wave tripped.** CI named four, all fixed in the same round. The bin-truthfulness gate reads return-object keys statically, so `gatherState()`'s shorthand `daily,` was invisible to it: the key is spelled `daily: daily` now. `VANT_ESCROW_DAILY_CAP` joined `config.example.ini` (the config-registry gate names any registered knob the example file omits). `lib/model-provenance.js` answered a foreign-shaped pin file with `throw new Error`, which the backbone-wiring raw-throw census refuses: a store reader now answers `unreadable`, the same shape a torn read gives. And the catch census re-baselined from 605 to 638, which is the measurement, not the 5% slack; C1 still passes at zero undocumented awaited-write swallows.

### Round 84: four issues in parallel, and one suggestion measured and kept

**A document is not a prompt (vant#709).** `VectorStorage.addBulk` sent document text through `embed.generate`, whose `pipeline.run` (PUBLIC) runs VAF's prompt-injection scans. Measured on `axolotl`: a markdown table refused with `VAF_INPUT_INVALID` (`Content blocked: /\|/`), a code fence refused on its own fence pattern, and a fresh store answered `[true,true]` anyway because `_textToEmbedding` fell back to the 128-wide hash, so the corpus landed in the wrong space. The document path now asks the existing library-internal `blobContent` gate (length and format), the query path keeps every scan, a refused document is named by id while the rest of the batch lands with a count, and a content-gate refusal is rethrown instead of re-embedded. 5 pins; 4 flip pre-fix. One more refusal shape came out of review of PR #714: a document refused by the SECURITY CHAIN (or escrow, the clock, the lock) was still hashed 128-wide and stored, because the first version rethrew only a `VAF_` content refusal. A typed refusal is now rethrown on the document path, and pin G6 fails pre-fix with `addBulk` answering `[true]`, size 1, width 128.

**An offsite disagreement is an alarm (vant#700).** The off-brain anchor already shipped (`lib/audit-anchor.js`, `VANT_AUDIT_ANCHOR_DIR`, 10 pins), but a coordinated rewrite of the ledger and the offsite head answered `verify()` with `offsiteTruncated: true` and health `degraded` while the tamper journal stayed empty and no `security:tamper` event fired. `verify()` now records the disagreement in the tamper journal and emits `security:tamper` at critical, naming both heads, deduped on the reason the journal hash already covers. 3 pins; 2 flip pre-fix, and the airgapped control holds on both trees.

**One credential law on both doors (vant#666).** The MCP door read no URL credential, but it also refused none: `POST /mcp/exec?token=...` and `GET /health?api_key=...` answered 404 after the secret had already travelled in the URL, while the REST door refused the same request with `401 AUTH_DENIED`. One vocabulary and one message now live in `lib/url-credential.js`; the MCP door refuses a credential-shaped query before routing (401, parameter names only, no secret echoed, one `mcp:auth:failed` row), and a non-credential query (`?beat=`, `?p=`) is untouched. 3 pins; 2 flip pre-fix.

**Orphaned work is reclaimed (vant#640).** Measured with a real child: a SIGKILLed holder left its escrow hold on disk for the full 300 s, `sendTraveler` wrote no durable record at all, and a dead owner's lockfile stayed. Holds now record `ownerPid`, `sendTraveler` writes an in-flight claim before the wire, and `lib/orphan-reaper.js` reclaims by liveness (`process.kill(pid, 0)`), never by age: a dead owner's hold is released through `escrow.release`, its traveler is marked `abandoned` with `landed:false`, and its lockfile is swept only after stale plus grace. Each writes one audit row. `vant doctor` reports orphans and never reaps them, and a record with no owner pid is reported, never reclaimed. 4 pins.

**The door refusal shape, measured and kept.** A review suggested the install-lock refusal return a result object "like every other door refusal". Measured on the live door: a result-style refusal (unknown tool) answers HTTP 200 `{"result":{"error":"not found"}}`; a thrown refusal (`compute_eval` without sudo) answers 403 with its code; the lock refusal throws `E_INSTALL_LOCK_HELD`, which `httpStatusFor` maps to 409. A returned object carries no `code` field, so `httpStatusFor` reads it as 500 and the door's success path writes 200. The suggestion would turn a 409 into a 200, or need a second status channel beside the result. The throw stays, and both lock suites stay green (wiring 9/9, save-refusal parity 16/16).

**A batch refusal carries its rows as data (PR #714, fix 2, by j-w-i).** `VectorStorage.addBulk` named a refused document and the written count in the prose message only, so a caller had to parse English to learn what landed. The rejection now carries `err.written` (how many documents landed), `err.results` (one row per input document: `true` for a written row, `{id, ok:false, error, code}` for a refused one) and `err.failed` (the refused rows). A typed refusal that aborts the batch also reports what landed before it, so a chain, escrow, clock or lock refusal no longer loses the count. Pins G7 and G8 fail on the pre-fix tree with both fields `undefined`. Landed from the contributor's PR #714 with credit; the PR is closed, unmerged.

### Round 83: the archive row measured the wrong tree

**The archive row answers for the tree the report names (round 81 follow-up).** `collect({ brainPath })` measures the tree it was given: every row uses the resolved path. The `audit-archives` row did not. It read `process.cwd()/models`, so a report about a copied, restored or inspected tree printed the CURRENT install's file count, bytes and prune receipt. The models root is now derived from the resolved brain path (the nearest ancestor named `models`), and `archiveBounds()` takes `modelRoot` so the reader and the report cannot disagree. A brain path with no `models/` ancestor answers `no archive family`, never this process's family. Measured on the pre-fix tree: a report naming a tree with 1 archive answered 3, the count of the current directory. Pin L14 flips on that measurement, and it is the only pin in the suite that does.

**Ten issues in two parallel waves, and the wiring that makes their gates real.**

**Logs redact before they print (vant#658).** `lib/redact.js` runs every message and payload through the leak-scan credential table before it reaches stderr, and a line it cannot scan prints `[REDACTED:unscannable]` rather than the raw text. A payload is walked: a secret-looking key is masked whole, string leaves are redacted. `audit.logFile()` points the logger at a bounded sink (`maxBytes`, `maxFiles`, `maxAgeDays`), and `docs/operations/log-retention.md` states the three bounds and the retention. 9 pins, 4 of them fail with the planted token in the output on the pre-fix tree.

**An erasure leaves a tombstone, never a silent hole (vant#667).** `vant erase <subject> --file <rel> [--apply]` writes its receipt under `<brain>/legal/erasures/` before the first delete, refuses `E_ERASE_EVIDENCE` for an audit or legal target, refuses a tree that is not the active brain, and appends one `legal:erase` row that names a one-way subject digest plus each file's pre-erase hash and byte count. A tombstone that cannot be appended answers `recorded:false`. The policy, and its residual (a tombstone proves a record existed), is in `docs/security/erasure.md`. 12 pins. Named gap, issue stays open: audit rows still carry payload objects, so the "references, not payloads" acceptance is a census of 3 payload sites, not a fix.

**Two installs over one models root are refused (vant#659).** `lib/install-lock.js` takes one lockfile per models root, names the holder pid and its age on a refusal, reclaims a stale holder by rename-and-verify, records `install-lock:stale-reclaimed` and `install-lock:forced` in the ledger, and `vant health` carries an `install-lock` row that measures the tree the report names. 10 pins, two real child processes. **Wired (round 83 follow-up):** the lock is now taken by the production write entry points themselves - every write-class tool at the `lib/mcp.js` door (the server, the REST door and the MCP client all answer through it), `migrate({apply:true})` and `rollback()` in `lib/migrations.js`, and `vant erase --apply`. A read tool, a migration preview and an erase plan never touch it. A nested acquire inside one process is re-entrant and only the outer release unlinks the file; any other process is waited for `HOLD_WAIT_MS` (1.5 s) and then refused `E_INSTALL_LOCK_HELD` (409 over HTTP) before the handler runs, naming the holder pid and, when the lockfile says, the other install root. `vant lock install [--force|--release]` is the operator door the refusal line names. `tests/install-lock-wiring.test.js` adds 9 pins: 7 fail on the pre-wiring tree (a stub refusal is ignored and the migrate applies, the tool writes, erase proceeds), 2 are controls that hold both ways.

**An upgrade path is a checked-in fixture (vant#660).** `tests/fixtures/upgrades/` holds the real v0.8.2 and v0.8.4 trees (scrubbed, each with a manifest of tag, commit, the `git ls-tree` it came from and a sha256 per file) plus a layout-v2 tree with pre-chain audit rows, and `tests/upgrade-paths.test.js` upgrades each through the shipped CLI: every byte lands, the marker reads v3, health is green and both the fresh chain and the legacy trail verify. 10 pins. Finding pinned, not fixed: `marker.write` declares `version: 2`, so a v2 tree settles as up to date against a v3 target.

**A migration previews unless it is told to write (vant#655).** `vant migrate` with no flags prints the plan and moves nothing; `--apply` takes a verified snapshot under `models/.snapshots/migrations/<id>/` first and refuses when the snapshot cannot be written or verified; `--rollback [id]` restores it and compares hashes; `--snapshots` lists them. `vant start` now passes `--apply` explicitly, so boot's write is a named act. 10 pins, and the crashtest rows and three older suites moved to the explicit flag. Audit, lock and WAL files are evidence and runtime state, so a rollback never rewrites them.

**Every workflow names its token scope (vant#674).** `test.yml`, `docker.yml` and `eyes-spot.yml` declare `permissions: contents: read`; `release.yml` declares read at workflow level and takes `id-token: write` in `publish` and `contents: write` in `release`, the only write scopes in the repository. `tests/workflow-permissions.test.js` fails a workflow with no block, a write scope in any job other than those two, and `write-all`. 10 pins; the census was red until the YAML landed.

**PR text cannot reach a `run:` block (vant#673).** `scripts/workflow-injection-audit.js` extracts every `run:` block (inline, folded, literal) with real line numbers and classifies each expression: an untrusted context fails with file:line, a matrix is trusted only when its block is literal. Measured: 5 expressions inside `run:` blocks across 6 workflows, 0 untrusted, 1 review note. 12 pins, 7 of them flip when the untrusted branch is disabled.

**No release lane restores a cache a PR can write (vant#675).** `scripts/release-cache-audit.js` refuses a `node_modules` cache key, any cache in a release-class workflow, a PR-controlled key and an `npm install` in a release lane. Measured: 0 `actions/cache` steps, 11 `setup-node` npm cache directives (the download directory, not `node_modules`), 0 in either release workflow. 11 pins.

**The defaults and the data flow are inventories, not prose (vant#687, #688).** `docs/security/defaults.md` lists 35 security defaults with the value, the file:line that produces it and the exact way to change it; `tests/security-defaults.test.js` fails when a row no longer matches the code. `docs/security/data-flow.md` maps 27 outbound call sites to their destination, data class and opt-out; `tests/data-flow-map.test.js` lexes `lib/` and `bin/` (comments, strings, templates and regex literals are not call sites) and fails on an unlisted site or a stale row. 20 pins together. The defaults page is linked from `.github/SECURITY.md` and the trust page links both.

### Round 82: six lanes in parallel, and every clock site wired

**Five more clock sites ask the guard (vant#637).** The last named gap is closed: `lib/network.js isExpired()`, `lib/memory.js _isExpired()` (whose two read paths used to read a clock refusal as "no such row"), `lib/escrow.js` hold, approval and spend-rate checks (the load-time hold prune now skips instead of erasing live holds), `lib/persistent-grants.js list({activeOnly})` and `lib/habitat.js` token verify and mint take one reading. All five refuse `E_CLOCK_UNTRUSTED` through a jump. 14 pins, 8 of them flip when the guard call alone is replaced; `lib/escrow.js` 59.2 and `lib/memory.js` 85.3 now measure higher locally, so their floors move up with them. `lib/network.js` is the exception: 55.4 here and 49.2 on the CI runner of the same commit, so its floor is set from the lower number and the row says why.

**A scheduled job has one runner (vant#641).** Two schedulers could run the same job: nothing claimed it. `lib/single-flight.js` keeps one atomic claim per job under `<brain>/state/cron-leases/`, refuses a second fire with `E_JOB_LEASED` (naming the holder and its expiry), fails closed with `E_JOB_LEASE_UNAVAILABLE` when the claim store cannot be used (a fire with no claim runs nothing), and takes over a dead holder by atomic rename plus a token read-back, writing a `cron:lease:takeover` row. A long fire renews by heartbeat. `vant cron list` shows the holder. 6 pins, including two real children racing one job; pre-fix the race ran the job twice.

**Every action reference is classified (vant#672).** `scripts/action-pin-audit.js` names every `uses:` in every workflow with its verdict (SHA, tag, local, docker) and refuses a floating ref with file:line. Measured on this tree: 39 refs across 6 workflows, all SHA-pinned, 0 floating. The `ci` job runs it. 7 pins.

**A brain switch cannot serve the previous brain's corpus (vant#623).** `loadCorpus()` cached by mode alone, so after `switchBrain('beta')` a sync and an async load still answered alpha's identity and notes while `read()` answered beta. The cache key now carries mode, the private root and the public root, and the resident corpus is dropped on a switch, a mode change and inside `withActiveBrain()`. 6 pins, 3 flip when the key check is reverted; one control keeps two loads of one brain identical.

**The invariants are generated, not listed (vant#652).** `scripts/property-invariants.js` runs six invariants over seeded cases: escrow spent never exceeds its limit and a refund round trip returns the same value, audit `seq` increases by one with `prev` equal to the previous hash across a rotation, the live ledger stays at or under `LEDGER_MAX_ENTRIES`, cache bytes stay under `maxBytes`, and an attenuated set is a subset of its parent. Every invariant is handed a broken seam first, so a harness that cannot catch a break fails too; a counterexample is shrunk and its seed printed. 11 pins. Finding: `Escrow.getBudget()` returns the live row, so a snapshot read before a write changes after it.

**Faults are injected, and the verdicts are written down (vant#650).** `tests/fault-injection.test.js` drives ENOSPC and EIO at the state and storage writers, a clock step and DNS failures, and grades what each caller does. Eight faults bite and are refused or survive; seven controls prove the same call succeeds without the injection. Findings pinned as current behaviour: a state read that hits EIO escapes as a raw `EIO` rather than a typed refusal, `audit.log()` rethrows a raw `ENOSPC`, and `network.fetch` to an allowlisted host whose DNS answers ENOTFOUND rejects raw. 20 pins.

**The archive row has its own section.** `lib/health-human.js` draws `audit-archives` under the trail it belongs to, so no check id falls into the anonymous fallback list.

**Three pins had to move with the code, and one was grading a defect.** The two teams suites move the wall clock 61s and 120s on purpose to clear a 60s rate window; now that the escrow window asks the clock guard, each one re-baselines it (`_resetEscrowClockGuard()`) after its own step, or its harness reads as an untrusted clock. `search-answer-truth` S1 compared the stats row for the first STACK brain against the corpus of the CURRENT brain: they agreed only while the stale corpus cache (#623) served the first brain, so the pin was passing for the bug's reason. It reads the named brain now, proved on a two-brain tree where the old pin answers 76 against 71. `deadlines` moves its named gap to `lib/brain.js:2231` after the brain edit.

### Round 81: a prune that leaves a receipt, and a floor that cannot hide a drop

**A prune cannot remove evidence without a record (vant#619 follow-up).** The archive ceiling deleted the oldest files and left nothing behind, so a policy prune and a cut trail looked the same afterwards. `pruneArchives()` now writes `models/audit-rotate/.audit-pruned.json` BEFORE the first delete, with a `planned` record that names every file and byte about to go and a `done` record that names the outcome. A prune that cannot write the receipt deletes nothing and answers `refused: 'receipt-unwritable'`. The receipt is a dotfile, so every reader accepts only `audit-<digits>.json` and never lists it as an archive. 4 new pins (13 in the suite) measure the seam at a ceiling of one file, the refusal, and the health row.

**Rotation cannot overwrite its own archive.** Two rotations inside one millisecond both wrote `audit-<ms>.json`, and the second replaced the first: evidence was lost before any prune ran. Rotation steps to the first free name now.

**The archive ceiling is on the health surface.** `vant health` gains an `audit-archives` row: files, bytes, both ceilings, the oldest archive and the last prune from the receipt. Over a ceiling is a `warn`, or a `fail` when the last prune left files in place; an unreadable receipt is a `warn`, never a quiet `ok`. `archiveBounds()` publishes `lastPrune` and `receiptUnreadable` from the same read-only call.

**Coverage floors are two points under a recorded measurement.** The 20 percent ratio is gone. It was widest exactly where coverage was thin, so at 9.5 percent a quarter of `lib/mcp.js` could have vanished and the gate would still pass. Every row now carries `measured`, the floor is at most `MAX_SLACK_POINTS` (2) below it, and a looser row is refused as `FLOOR_TOO_LOOSE`; a floor above its measurement is `FLOOR_ABOVE_MEASUREMENT`. Measured on Node 20.20.2, 22.24.0 and 24.22.1 (all three agreed): delegation 100 to 98, taint 96.4 to 94.4, memory 84.4 to 82.4, escrow 53.8 to 51.8, network 50.8 to 48.8, audit 36.9 to 34.9, server 26.3 to 24.3, sandbox 21.6 to 19.6, mcp 9.5 to 7.5. Two new pins (13 in the suite): a 40-point allowance is refused, a 1.3-point allowance passes.

### Round 80: the gaps each wave named, closed one by one

**Every durable bus event is a schema row (vant#606).** `lib/event-wiring.js` now writes through one boundary: `security-event.fromBusEvent()` builds the row, `auditName()`/`auditData()` place it, a payload key the schema does not own keeps its top-level place (so a reader sees no change), a rich value is flattened to a bounded string, and a payload that still cannot ship writes `SECURITY_EVENT_PAYLOAD_REFUSED` with the schema's code in `detail` instead of a partial row. A sync failure reaches the ledger as well as the health check. The census moves 13 of 13 emitters from `gap` to `conforms`. 8 pins.

**The audit archive family has a ceiling (vant#619).** Rotation capped the live ledger and left the archive directory unbounded: 40 rotations produced 40 files and 66,340 bytes with nothing counting them. `pruneArchives({maxFiles, maxBytes})` removes the oldest archives until 24 files and 64 MiB hold, through the shared `FileStorage` so a delete carries containment, the capability gate and the WAL. `archiveBounds()` states files, bytes, ceilings, oldest and newest. The active ledger is structurally out of reach, and `verify()` still walks the retained chain. 9 pins.

**A grant, a rate window and a ride nonce ask the clock guard (vant#637).** `lib/sudo.js can()` refuses a TTL grant check while the wall and monotonic readings disagree, `lib/qos.js RateLimiter.check()` refuses instead of letting a forward step empty a window, and `lib/api.js` refuses a ride with `E_RIDE_CLOCK_UNTRUSTED`. Each site keeps one guard and makes a new one when the clock source changes, so a fake clock gets a new baseline. 10 pins over injected jumps, 4 of them flip when the trust helper is stubbed. Still unwired and named on the page: escrow, habitat, persistent-grants, memory, network.

**Ten architecture records, a template and a PR ask (vant#661).** `docs/adr/` gains key separation, the taint carrier at the door, the fail-closed clock and the quarantine clock, plus `TEMPLATE.md` and a pull-request section that asks for a record on a security-relevant change. Each record states what it costs and cites real paths; `tests/adr-index.test.js` fails when a cited path does not resolve, the count is not ten, the template loses a section or the PR ask disappears. 9 pins.

**A quarantine has a security floor and a flake rate (vant#654).** The gate refuses `SECURITY_QUARANTINE` for seven declared security suites and for any entry that sets `security: true`, because a security assertion is fixed and never parked. `scripts/quarantine-flake.js` runs every registered suite, records the run in `tests/quarantine-runs.jsonl` under a 2,000-line ceiling, and reports runs, passes, failures, rate and the last failure per suite. It never blocks: a failing suite is a data point, and only torn bytes exit non-zero. Both lanes run in the `ci` job. 15 policy pins, 9 lane pins.

**A read row is measured, not assumed (vant#683).** `scripts/tool-contract.js --probe` classifies every tool by the door class and the guest verdict (62 of 356 read-only), then runs a sample of eleven read tools through the real dispatch path against a temp brain and fails when a byte changes. A write followed by a throw is still a write, a skip is counted and never read as a pass, and a sampled tool outside the class is refused by name. It runs in the `ci` job. 11 pins.

### Round 79: the quarantine gate in CI, six stability issues, and two new test gates

**An expired quarantine fails the wall (vant#654).** The register had a gate and no lane: `npm run lint:quarantine` runs `scripts/test-quarantine.js` in the `ci` job of every push and pull request, so an entry past its `expires` date, a skip with no entry, an entry with no skip and a malformed entry each fail the build. The real tree scans 0 markers in 649 suites. Q12 grades the wiring itself: it reads the workflow and `package.json` and fails when either half of the step is gone. 12 pins.

**Security events ship a stable schema (vant#606).** `lib/security-event.js` gained `fromAuditRow(entry)`, which projects a durable audit ledger row onto `vant.security-event/1` and carries the chain link as `ledgerSeq`, `ledgerHash` and `ledgerPrev` so a payload cannot shadow it, plus `toSiem(row)` and `toSiemLine(row)`, which flatten a row to a scalar-only transport line. An action that is not a family:verb name is refused with `E_SECURITY_EVENT_VALUE`, never guessed at. `lib/audit.js` is untouched, so an old ledger still projects. 9 pins, one a labelled control. Named gap: `lib/event-wiring.js` still writes its own shape, so its 13 emitters stay `gap` in the census.

**A cache has two ceilings and a metric (vant#619).** Entries were bounded at 1,000 and bytes were not bounded at all (measured: 200 values of 1,000 chars stayed resident under a 50,000-byte ceiling that did not exist). `lib/cache.js` now evicts oldest-first until both `maxSize` and `maxBytes` (32 MiB default) accept the write, refuses a value that can never fit with `EFBIG`, caps the buffer pool at `maxPools`, and reports `bounds()`: entries, bytes, peak bytes, evictions and evictions by cause. `stats()` keeps its six keys. 9 pins.

**A clock decision takes its own reading (vant#637).** `assertTrusted()` answered from a flag nobody set, so `withinWindow()` and `isBefore()` passed a clock jump, and a stamp from the future read as fresh because the age went negative. The decision now samples wall against monotonic time before it answers, so both public verbs refuse `E_CLOCK_UNTRUSTED` through a jump, and a stamp past the 5s budget refuses the new `E_CLOCK_STAMP_FUTURE`. 7 pins, 6 fail pre-fix, one a control. Named gap: the guard still has no caller, and seven modules read `Date.now()` directly.

**Six security decisions get a record (vant#661).** `docs/adr/` holds six architecture decision records for choices this tree already made, each with Status, Context, Decision, Consequences, Alternatives rejected and Evidence pinned to real paths: the fail-closed gate, delegation attenuation, taint authority, the per-hop network wall, the audit head MAC and anchor, and one version truth. `tests/adr-index.test.js` fails when a cited evidence path does not resolve, a number repeats, a heading is missing or a dash class appears. 7 pins.

**A pin is worth what it can catch (vant#648).** `scripts/mutation-gate.js` applies one declared mutation at a time to a security module and runs that module's own suite against it, through a `--require` loader hook, so the mutated bytes exist in the child's memory and never on disk. Six mutations across `lib/taint.js` and `lib/delegation.js`, all KILLED in 1.8s. A survivor, a suite that never loads the module, a stale or ambiguous `find` each fail loudly. 10 pins. The first run also found that `authorises()` had no pin at all: `tests/taint-authority.test.js` T14 closes it.

**Coverage has a floor per security module (vant#653).** `scripts/coverage-floor.js` measures function coverage for nine security-critical modules from `NODE_V8_COVERAGE`, with no dependency and no wrapper to install, and fails when a module drops under its measured floor minus two points. Measured: delegation 100.0%, taint 96.4%, memory 84.4%, escrow 53.8%, network 50.8%, audit 39.7%, server 26.3%, sandbox 21.6%, mcp 9.5%, in 8.9s. The numbers are on the posture page. 10 pins.

### Round 78: the two wave-8 gaps, the deputy at the door, and six stability issues

**The MCP door attenuates a delegated crew (vant#583).** `agent_spawn` now declares and accepts `capabilities`, and it REFUSES a set that names no parent with `E_DELEGATION_PARENT_UNKNOWN`: a set with no delegator cannot be attenuated, and reading a bare request as "the operator asks for this set" was the deputy hole one layer up. A granted mint writes `delegation:granted` with the child, the parent, the resulting set and the chain; a refusal writes `delegation:refused`. `capabilityFor()` maps the spawn verbs to `canSpawn` (measured: `agent_spawn` and `work_assign` derived `canExecute`). Group E of the attenuation suite adds 6 pins.

**Taint reaches the next caller (vant#581).** `_executeTool` returns a tainted result inside an explicit carrier, scanned to four levels, so the provenance crosses the JSON wire; a result with no taint keeps its exact shape. `memory.remember()` and `memory.state()` store the record on the row, and a read re-attaches the marker to the value and reports `taint` beside it; `find()` reports it per row. Four new pins grade the memory round trip and the carrier, including one nested object. The remaining seams are named on the page: webhooks, crew relay, tool arguments and `memory.learn()` text.

**The audit head MAC is keyed by the secret.** `lib/encrypt.js` defines `hmacSign(data, key)`; `lib/audit.js` and `lib/audit-anchor.js` passed the two arguments swapped since round 77, so the MAC was keyed on the public payload with the secret as the message and a low-entropy `VANT_TOKEN_SECRET` could be tested offline against a record. Both now key with the secret, and both still accept a legacy record so an upgrade does not report a forgery. `tests/crypto-inventory.test.js` C13 grades all three facts.

**A redirect hop cannot inherit the caller's escape (vant#662).** The SSRF wall re-ran on an ordinary hop, but the recursion spread `skipDomainCheck` into it: a 302 from an allowlisted URL to a second loopback origin was fetched with no domain check and no DNS guard (measured). The hop now clears the escape; an allowlisted target still passes. `tests/ssrf-redirect-hops.test.js` has 6 pins, and the finding pins fail with only that line removed.

**A newer brain layout is refused by name (vant#656).** `lib/migrations.js` refuses a layout version above the supported one with typed `E_LAYOUT_DOWNGRADE`, before any write, and `status()` reports `downgrade` plus the on-disk and supported versions. `vant migrate --status` now exits 1 on that tree. 6 pins; 3 fail with only the two guards disabled.

**Every MCP tool has a capability contract (vant#683).** `scripts/tool-contract.js` derives one row per tool from the live registry: door class, guest verdict and the delegation capability. The doc carries 356 rows and a stamped count, and the pin fails when the page and the registry disagree. It measured that 201 tools are guest-write and 15 are guest-admin.

**A skipped security test needs a register (vant#654).** `scripts/test-quarantine.js` scans `tests/` for skip markers and refuses an unregistered, stale or expired entry; `tests/quarantine.json` is the register, and `docs/testing/quarantine.md` states the review clock. The real tree scan finds 0 markers in 641 suites. 11 pins against fixture trees.

**The cryptography inventory states what the code does (vant#669).** `docs/security/crypto-export.md` lists every primitive with a citation, the parameter values read from code (100,000 PBKDF2 iterations, 16-byte salt, 12/16-byte nonce, 1,048,576 nonce budget, 2048-bit RSA floor), the limits measured, and a plain export-control posture. `tests/crypto-inventory.test.js` has 17 pins and fails when a stated value leaves the code.

**A credential cannot ride a URL (vant#666).** The REST door authenticated from the header only, but `server:request` emitted `req.url` whole, so `?token=<secret>` reached the event stream (measured). The event now carries the path and parameter NAMES only, and a credential-shaped query parameter is refused with 401 and `Cache-Control: no-store`. 7 pins; 4 fail with the refusal and the redaction disabled.

### Round 77: six stability issues, and the door each one needed

**The security chain has a runtime witness (vant#547).** `lib/chain-witness.js` counts entries into `pipeline.run` and dispatches into `_executeTool`. `_executeTool` measures the delta across its own chain call and throws typed `CHAIN_WITNESS_FAILED` at zero, with a `security:chain-witness-failed` audit row, so a bypass cannot pass silently again. `vant health` prints `chain-witness` as a ratio; `0/0` is a pass, and an in-flight dispatch is not evidence. 12 pins. The bypass pin fails when only the delta check is removed.

**A captured webhook cannot replay after eviction (vant#536).** `lib/replay-watermark.js` stores one freshness mark per route and declaring sender beside the replay ledger and refuses a stamp at or below it with 409, before the signature pool is consulted. The mark is capped at now, so a future date cannot refuse honest traffic. A timestamp-less envelope has no ordering and is now refused (401) unless its route is named in `VANT_WEBHOOK_TSLESS_ALLOW`. This is a deliberate contract change. 9 pins.

**Delegation is attenuated (vant#583).** `lib/delegation.js` gives a child the intersection of the parent's capabilities and the request, never the union and never a default. `authorize` refuses with `E_DELEGATE_CAPABILITY`, and `chainFor` returns a label such as `helper <- reader <- operator` that lands in the audit row. A spawn grant to an unknown parent is refused. Named gap: no shipped door passes `capabilities` yet, so the wall is proven and not enforced. 18 pins, 10 of them flip when attenuation is stubbed to identity.

**Prompts are filtered on the way out (vant#584).** `lib/egress-filter.js` scans the assembled model-provider body by value and answers `allow`, `redact` or `block`, default `redact`. The only live request builder is `lib/embedders/openai.js`, and the filter runs there before the transport. The audit row carries provider, category and count, never the value or its length. `vant config egress <mode> [provider]` is the door. 14 pins; reverting only the embedder wiring turns the planted-token pin red.

**Ingested content carries taint (vant#581).** `lib/taint.js` marks content with `{source, trust, fetchedAt}` and refuses an authority use with `E_TAINT_AUTHORITY` until the operator re-states it. `network.fetchJson` marks the parsed body today. The unmarked seams are named on the page: webhooks, MCP results and arguments, crew relay, memory writes and raw text fetches. 10 pins, six flip when the refusal is removed.

**The audit head has an offsite anchor (vant#593).** `lib/audit-anchor.js` publishes the head to an append-only signed JSONL outside the ledger directory, rotates past 1 MiB, and reads every anchor file so deleting the active one cannot lower the head. A sink inside the brain is refused with `E_AUDIT_ANCHOR_INSIDE`. `verify()` adds `offsite`, `offsiteTruncated`, `offsiteForged` and `offsiteMissing`, and health names each one. Peer and timestamp sinks are interfaces with tests, not wired. 10 pins, five flip when the comparison is stubbed off.

### Round 76: an SBOM, a claim-to-test gate, timeout budgets, brain checksums, restore proof, and a security doctor

**An SBOM from the lockfile (vant#538).** `scripts/sbom.js` emits CycloneDX 1.5: 188 lock entries, 184 components (4 nested duplicates folded), 238 graph edges, three `NOASSERTION` licences counted and never invented, a content-derived serial and no timestamp, so two runs byte-match. `.github/sbom/vant-os.cdx.json` is committed and `sbom --check` runs in CI: a dependency change without a regenerated SBOM fails the wall.

**Claims bind to tests (vant#554).** `scripts/check-claims-tests.js`: 394 test paths named in prose, 47 bound pin claims, 42 resolve, 10 known gaps printed, 0 findings. Three ledgers with a reason per row and a stale row fails. The binding is narrow on purpose: only a backticked path followed by a parenthesis is a claim, because this tree is full of id-shaped tokens ("Wave U6", "H1 of #185", "round R4").

**Timeouts sit inside their budget (vant#555).** `scripts/scan-timeouts.js`: 100 numeric timeout sites in `lib/`, one nested under an envelope, and one real gap - `lib/remote.js:183` passes `timeout: timeoutMs` inside a race whose arm is `setTimeout(..., timeoutMs)`, so both fire and the provider's reason is lost to the generic rejection.

**Brain files have a checksum manifest (vant#594).** `lib/brain-checksums.js` (`vant.brain-checksums/1`) answers five separate things - match, missing, changed, extra, unchecked - and never collapses them: after a lossy restore the manifest is the witness, so a manifest row with no file is MISSING, not "extra". 182 rows over `models/public/vant`, all matching. No signature: a corrupt file and its manifest can be rewritten together, and the page says so.

**A backup proves it restores (vant#589).** `lib/restore-verify.js` decodes a real artifact, reassembles every chunk, proves each file's digest, parses every JSON file, writes the tree to a temp dir, reads it back, and re-verifies the audit chain. One break per copy is pinned: dropped record, corrupted body, altered chunk digest, edited audit row, traversal path, bumped manifest - each with its own typed code.

**A security doctor (vant#577).** `lib/doctor-security.js` runs ten checks over real state with a tri-state answer, where `unknown` never prints "all good" and ranks above `warn`. On this tree: 5 ok, 4 warn, 1 fail - `config.ini` is mode 0644 and holds a token.

### Round 75: three source-shape gates, a bulkhead map, and a clock that refuses instead of guessing

**Three structural scans (vant#548, #549, #550).** `scripts/audit-runtime.js` holds the six request and process modules (`http`, `https`, `net`, `dns`, `child_process`, `vm`) to a ledger with 25 reviewed rows and one printed gap: `lib/context.js:588` builds a shell string. Its `fs` clause is a printed census, not a gate: 81 files and 511 call sites, because a gate that is red on every run gets turned off, and the adapter migration is its own issue. `scripts/dispatch-scan.js` finds 0 handler calls outside `pipeline.run`. `scripts/audit-swallow.js` reads 9 verdict-raising `try` blocks and 0 swallowed catches; both historical shapes fail a fixture pin.

**Posture metrics (vant#610).** `lib/posture-metrics.js` counts refusals by code, module and actor from the hash-chained ledger only, plus the chain-witness ratio, and answers `suspicious` on a zero-refusal window that has rows (a control that stopped running, not a quiet week). Label caps fold 45 codes into 40 plus `other`. `vant security metrics --since 7d --json` reads this tree: 1741 rows, 244 refusals, 88% of them uncoded. No `/metrics` endpoint: an unauthenticated posture read stays an operator decision.

**Bulkheads with a reason per cap (vant#620).** `lib/bulkhead.js` wraps the existing `lib/qos.js` primitive, whose queue never bounded, and adds a typed `E_SHED` with the surface and the depth. Four separate semaphores: provider 8/32, mesh 8/16, storage 16/64, webhooks 4/32. Saturating the provider leaves storage serving, and a registry that shared one semaphore fails the pin. No call site is wired; 13 are named with line numbers.

**Retrieval grades its hits (vant#624).** `lib/search-trust.js` grades `trusted > known > unknown > tainted` from recorded provenance, never from the document's text. Only the operator's own tree authorises; unknown degrades to quoted evidence, never to trusted. An unattributable index write is quarantined with `E_INDEX_QUARANTINED`.

**Memory writes carry a revision (vant#627).** `lib/memory-rev.js` refuses the second writer with `E_MEMORY_CONFLICT` and both versions, upgrades a legacy row instead of refusing it forever, and cannot resurrect a tombstone. `learn()` markdown and the semantic `experiences` array still write last-wins, stated with counts. The CAS is read-then-write: cross-host atomicity needs a storage swap primitive.

**The clock is checked, not trusted (vant#637).** `lib/clock.js` splits `nowWall()` from `nowMono()` behind a 5s skew budget, and `lib/clock-guard.js` turns a jump into a `security:clock` row and refuses freshness decisions while the clock is untrusted. A backward jump does not re-admit a replay; a forward jump does not silently void a hold; drift inside the budget refuses nothing. 916 `Date.now()` sites in 130 modules still opt out, named with line numbers.

### Round 74b: a security row that a SIEM can read, and the collections nobody bounded

**One security event schema (vant#606).** `lib/security-event.js` defines `vant.security-event/1`: eleven closed fields, a frozen row, a bounded `detail` map, `toJSONL`, and an adapter from the bus. The census in `tests/security-event.test.js` derives the 13 emitters from `lib/event-wiring.js` and reports every one as a GAP for the same measured reason - the payload carries no severity, outcome, code, actor or correlation, and detail is unbounded. A new emitter fails as unclassified; a fixed one must move its row to `conforms` in the same commit. The wiring itself is not landed.

**Bounds have a census (vant#619).** `scripts/scan-bounds.js` reads module-level containers only (an instance field dies with its object, a different question) and passes one with printed evidence: a cap, a delete/clear, a Weak container, a fixed key domain, or every write inside a registration function. This tree: 124 proved bounded, 23 reviewed, 0 findings, and **9 known gaps printed on every run** - `brain._evolutionChanges`, `consensus._audit`, `encrypt._nonceUsage`, `escrow._spendHistory`, `kernel._journal`, `sudo._grants`, `transform._delegationHistory`, `vaf.failedAttempts`.

**Optional deps fail closed (vant#647), and the tree passes.** Seven real require sites in three packages (`@xenova/transformers`, `express`, `memstruct`), proved by a child process that masks each package: the embedder answers `isAvailable() === false` then refuses `CONFIG_MISSING`; the express door refuses `HEALTH_EXPRESS_UNAVAILABLE` naming the REST alternative; `memstruct` falls back structurally. No bare `MODULE_NOT_FOUND` reaches a caller.

**Cross-platform pins (vant#651).** `tests/cross-platform.test.js` grades a `/` applied to a value that came from `path.*` (provenance, not punctuation), `git ls-files` case collisions (zero today, and the detector is proved on a throwaway repo with `A.md` + `a.md`), and the runner's own separator discipline. One real DEBT is printed: `tests/audit-round14.test.js:97` compares a filesystem path with a `/` literal, so the assertion cannot fire on Windows.

**The docker job learns the truth about volumes.** An empty named volume at `/app/models` hides the image's own tree, so the hardened run now copies that tree out first and mounts the copy.

### Round 74: a hung probe is not healthy, and a pattern is not a promise

**Health is tri-state (vant#609).** `lib/health-verdict.js` now ranks `fail > unknown > warn > ok`, and `unknown` is fatal in every mode: a probe past its 5s deadline, a probe that throws past its own catch, a row that cannot be classified. `vant health` exits 1 for `unknown` and `--strict` adds `warn`. `health-report.guarded()` had the defect in one line - a check that threw returned `warn`, which is a pass mark; it is `unknown` now. `degraded` is accepted as an alias for `warn`.

**Operator patterns get a door (vant#618).** `lib/regex-safety.js` validates a pattern before `new RegExp`: a length ceiling, nested quantifiers (`(a+)+`, `(a*)*`, `(a+){2,}`), prefix-ambiguous alternation (`(a|aa)+`), backreferences, oversized repeats, and it refuses typed. `lib/webhooks.js` filter expressions are validated at ADD time, so a catastrophic filter is refused when it is set, not when it runs. `{ unsafe: true }` opts into a slow pattern and still cannot opt into an unbounded one. Not wired, and reported: `lib/legal.js:227` interpolates a section name into `new RegExp` unescaped.

**One limits policy (vant#617).** `lib/limits.js` names seven caps and their real sources (1 MiB bodies on REST/MCP/webhook, 512KB travel, 32M provider/network responses, 90K stream shard) plus three surfaces that are NOT capped (`rest.headers`, `rest.response`, `stream.queue`) with a reason each. `tests/limits-census.test.js` derives the door set from the tree: 7 payload doors carry their exact pending wiring call, 4 delegate, 3 are not doors. The wiring itself is NOT landed - an operator-configurable cap must not be silently overridden by the policy default, so each site needs the override decision.

**Golden wire formats (vant#649).** `tests/golden/` freezes the bytes of the messaging envelope, the traveler tr/1 packet, a persistent-grant row and an audit-ledger row, with `scripts/regen-golden.js` requiring `--why`. A changed field fails and names it (`~sample.payload.topic`). Two encoders stamp the wall clock with no seam (`messaging.makeEnvelope`, `audit.log`); the corpus freezes the clock in a child process instead of scrubbing the value.

**Deadlines are counted (vant#621).** `scripts/scan-deadlines.js` classifies every outbound call in `lib/`: 20 carry a deadline, 12 are bounded another way, and 4 are real gaps printed on every run - `lib/brain.js:2209` (remote fetch), `lib/embedders/openai.js:39,70`, `lib/branch.js:88` (`git` with no caller deadline). A black-hole server proves the class: the timeout rejects in 300ms, the undeadlined call is still open at 700ms.

**Docker posture (vant#644).** `docker-compose.hardened.yml` runs the image read-only with `cap_drop: ALL`, `no-new-privileges`, one tmpfs and the brain volume; `docs/operations/docker-hardening.md` lists every writable path with the code that writes it. No seccomp profile and no `pids_limit` on purpose, and the page says why. A `docker-hardened` CI job built the image and tried `touch /app/nope`; it is removed after two runs, because an empty named volume hid the image's own brain tree and the container then never answered `/health`. The recipe and the two findings are on that page - a gate that cannot be read is not a gate.

### Round 73c: install scripts, licenses, and the brain a suite must not touch

**Install scripts (vant#643).** `vant-os` declares no `preinstall`/`install`/`postinstall` - only `prepack` and `prepublishOnly`, which run on the packer's machine - and no lockfile node carries `hasInstallScript` (189 nodes: 184 dev, 5 prod). `tests/install-scripts.test.js` pins both halves and then checks the claim the way a user meets it: every bare `require` in `index.js`, `lib/` and `bin/` is a builtin, a declared dependency or one of three documented optionals behind a `try/catch`, and no shipped code execs a `node_modules/.bin` tool. So `npm ci --ignore-scripts` suppresses nothing, and the README now says so.

**Licenses (vant#646).** `NOTICE.md` is generated from `package-lock.json` by `scripts/gen-attributions.js` - 4 shipped rows and 180 build-only rows, deduped by `name@version`, no timestamps - and it ships (it is in `files`). `tests/attributions.test.js` re-derives the rows from the lock, fails on a stale file, a missing license, or an allow entry that now carries a real id. Three struct-family tarballs record a license POINTER rather than an id; each pointer row states that it points at the package's own LICENSE file.

**Suite isolation (vant#556).** `tests/_isolation-guard.js` snapshots the operator's real brain tree (572 files) and `tests/suite-isolation.test.js` proves it discriminates: a fixture that writes the brain is caught and named, a scratch-brain write is not flagged (that IS the isolation), a `state.json` rewrite is caught and restored, and five real suites leave the tree byte-identical. It found one real leak - `tests/teams.test.js` wrote `models/private/vant/orgchart/teams.json` on every direct run - now on `scratchBrain()`. The pins grade behaviour, not a grep: `REAL_TREE_SUITES` is pinned to exactly `['slate.test.js']`, so a new real-tree suite fails until someone adds it with a reason.

### Round 73b: what a consumer installs, what a reviewer owns, and what the docs admit

**The tarball (vant#642).** 650 entries, 9.62 MiB unpacked, of which 283 were `web/`: this machine's `web/home/dist` build (1.91 MiB, and it changed between two packs of the same tree), 48 `web/*/test` files in a consumer's `node_modules`, and the home site's build inputs. `web/*/src`, `public`, `functions` and `web/kit` DO ship - `lib/mcp.js` Mode B serves `<frontend>/dist`, and the consumer builds it - so the negations are `web/*/dist`, `web/*/test`, `web/home/scripts`, `web/home/migrations`: 575 entries, 7.48 MiB. `tests/npm-tarball.test.js` pins it: no path git ignores (asked of `git check-ignore`), no dist, no node_modules, no secrets or brain paths, `files` and the tarball agree, every shipped `web/` path has a reason, and a size ceiling.

**CODEOWNERS (vant#611, #614).** The file existed; the pin did not, and it had drifted - `/lib/guards.js` named a module that has never existed (coverage that covered nothing) while `lib/brain-lock.js` (constant-time compare), `lib/connectors/s3.js` (SigV4 key material), `lib/vendor/**` and the two vendored connector files declared outside it were unowned. `tests/codeowners.test.js` derives the sensitive surface from the tree (vendor manifest, workflows, hooks, `scripts/(scan|audit)-*.js`, and every `lib/` module that signs, MACs, encrypts or compares in constant time) and fails when one is uncovered. GitHub enforces this only on a protected branch - that half is a repo setting.

**Docs (vant#616, #572, #545).** `docs/security/known-gaps.md` states eleven limits with the surface each one touches, `docs/security/advisories.md` states how a report becomes an advisory and the response clock, and `docs/operations/release-signing.md` states the real custody chain (per-run OIDC identity plus npm provenance, checked by `scripts/verify-release.cjs`) and names where no key exists at all rather than inventing one. The nav rows landed with them, and `SECURITY.md`'s `lib/sync.js` "fail-open by documentation" line is corrected: round 67 made that gate refuse a host-configured sandbox without `canNetwork`.

### Round 73: the red wall had four different causes, and three of them were gates

**`docs / build`.** Dead in 24 seconds on every push since round 71: `bundler: failed to load command: jekyll` -> `cannot load such file -- bigdecimal`, raised from liquid 4.0.4. Ruby 3.4 stopped shipping `bigdecimal` as a default gem and this Gemfile never declared it. Declared now, so `bundle install` provides it.

**`crashtest (4)`.** `teams-governance-depth` reported `the governance depth broke at: rate budget` on every fire. Round 60 split the one shared create counter into per-kind buckets (`org:create`, `dept:create`, `team:create`), and the pack still asserted the old shared name: `rateLaw.eventIdentifier === 'global'`. The row, its description, its refusal detail and the pack README now name the bucket; the law itself (floor refuses `E_RATE_LIMIT` with `team:rateLimited` on the bus) is unchanged.

**`sweep (2)`, `(3)`, `(6)`.** Two gates grepped for `throw new Error(` and found the vendored MYCS3 reader, which throws plain Errors by design. Both take the same CLOSED exemption as `atomic-writes` and `hash-canon`: only files `VENDOR.json` declares are exempt. With the vendor noise gone the gate named three raw throws of OURS (`lib/connectors/index.js`, the `switchBrain` refusal in `lib/transform.js`, the `VectorStorage` requirement in `lib/adapters/mycelium.js`), all `VantError` with a code now. `cli-dead-gate` matched a call only as `_checkWrite()`, so `carrier.js`'s labelled `_checkWrite('carrier plate define')` read as a dead gate that was in fact wired - the pin now accepts any argument list and still fails a gate that is never called. `audit-round59-ratelimit` used `fs` without requiring it.

**Four laws that were prose became scans** (vant#540, #544, #551, #552). `scripts/scan-config-readers.js` reads the declared surface from `lib/config.js` itself and fails when an `ENV_REGISTRY` row or `_DOMAIN_GETTERS` key has no reader outside the registry; three keys that currently gate nothing are recorded as GAPS and printed on every run, never blessed (88 declared, 72 read, 16 allow-listed with reasons, 0 unread). `scripts/scan-zero-defaults.js` flags `|| <number>` and `|| true|false` on a budget/cap/limit/ttl/quota name, where zero is a deliberate value: 37 hits are deferred with their lines printed until each gets `??` (the escrow `defaultBudget: 0` fail-open the issue names is pinned shut). `scan-leaks.js --fast` plus `.githooks/pre-commit` gates the staged blob (< 2s, fail-closed on a missing repo, the PEM header constant still passes), the full scan runs in its own CI job with the history (`fetch-depth: 0`), and `SECURITY.md` carries the rotate-first runbook. `audit-deps.js --dev` audits the chain that BUILDS the artifact (`--omit=dev` only covers what ships), reports a census line, prints provenance for new dev deps on a PR, and `--strict` is the mode that turns an advisory into a verdict - it already names one real critical dev advisory in this tree (`cross-spawn` < 8) without blocking CI.

### Round 71: a gate that could not answer read as permission, a traveler that never crossed acked as landed

**The carrier CLI.** Both writes (`plate`, `encode --out`) asked the gate inside `try { ... } catch (e) { /* gate unavailable = allow */ }` and handed `checkCapability` a sandbox of their own - which also skipped the gate's own "present but broken" refusal (`if (!options.sandbox && _sandboxLoadError)`). Measured: with `checkCapability` throwing, the plate was written and the CLI exited 0; `encode --out` leaked a raw uncaught stack; an unloadable sandbox surfaced as a `VantError` traceback from `lib/config.js`; a real denial printed `sandbox says no` and dropped its code. One `_checkWrite()` now asks the gate without an override, allows only an explicit `allowed: true`, and refuses typed otherwise; the top-level `require` names a lib that cannot load; and the two READ verbs (`list`, `plates`) name a damaged plate store (`E_CARRIER_PLATE_STORE`) instead of letting it escape as a stack - `list` asks the strict reader before it prints, because a roster missing its plate half is not the roster it promises.

Pins: `tests/audit-round71-carriercli.test.js` (8; 7 red pre-fix; T5 is the control that the untouched stub still allows a first-run write).

**The mesh landing.** `install(bus)`'s land handler answered `{landed:true, already:true}` on `status(packet).seen` alone. `seen` is a ledger QUERY (it matches a 12-char id prefix), so a packet whose body was never written, a row sharing only that prefix, and a different traveler written over the same id all acked as landed. A landing is now a verdict about the stored row: the exact id must be in the pin ledger AND the retained body at `state/travelers/<id>.json` must verify; otherwise the ack is `{landed:false, code:'E_TRAVELER_BODY'}` (new `CODES.BODY`), and a damaged ledger answers `E_TRAVELER_LEDGER` at the seam instead of falling through. The exact same packet re-delivered is still `already:true` - a transport retries, and idempotency is what makes that safe.

Pins: `tests/audit-round71-travelerlanding.test.js` (13; 8 red pre-fix).

**The guest roster filter.** The pass-213 tenant filter's catch answered `{agents:[], count:0}` for a filter that THREW - the exact answer a tenant with an empty crew gets. Rows are still withheld at every miss, and the answer now says why: `tenantFilter: {applied:true, failed:false, scopeOwner}` when it ran, `{applied:true, failed:true, code:'E_TENANT_FILTER'}` plus an `mcp:auth:failed` event when it did not. A non-array `agents` field is withheld too (it cannot be filtered); non-guest calls are untouched.

Pins: `tests/audit-round71-tenantfilter.test.js` (6; 3 red pre-fix).

**The org demo's exit.** `vant org demo` ended `await agents.flush(); return;`, leaving termination to "nothing else is live". It now flushes, writes through stdout/stderr's callbacks, and exits 0, so a live handle from any booted subsystem cannot hold a finished demo open and the chart cannot be cut on a pipe. The hang recorded in round 70b did not reproduce in this round's environment (measured: the demo exits in ~0.4s on the round-70 tree); the exit is explicit either way.

Pins: `tests/audit-round71-orgdemoexit.test.js` (5; 2 red pre-fix - an armed interval and a pending timer both held the old demo open past 6s).

**The plate store's pin.** A define writes the rows and then their `.sha256` pin; a pin failure threw the filesystem's own `EISDIR` AND left the row on disk while the process did not register the plate. Both halves now answer `E_CARRIER_PLATE_STORE`, the refusal says the row LANDED and the store is unpinned, and the landed plate is registered so store and process agree. `renderPlate` answers a throwing rows provider as `failed: [{channel, code:'E_PLATE_ROWS'}]` + `gateFailed` + `degraded` instead of `count:0`, and a persisted row skipped at hydrate is named (`carrier:plate_hydrate_skipped`) instead of vanishing.

Pins: `tests/audit-round71-platestore.test.js` (10; 4 red pre-fix).

### Round 70b: a restore that never moved house, a write whose file never landed, and a demo that built a chart of undefined ids

**Restore.** `transform.restore` graded a brain switch that THREW as a clean restore: measured with a throwing `switchBrain`, it answered `verdict:'complete'`, `errors:[]`, and left `_setSkipSave` true, so every later brain save in that process was silently skipped. The switch block now records the refusal as `{currentBrain: message}`, clears the skip flag in a `finally`, and saves neuron state only after the switch landed. A payload whose `restoreNeuronState` is missing is an error; an inapplicable `config` section is named in `skipped` (a stock backup carries it and no build can apply it).

Pins: `tests/audit-round70-restoretruth.test.js` (7; 4 red pre-fix).

**Storage primitives.** `StateStorage.getCurrent()`/`getStatic()` threw a raw `TypeError` on a torn `.state.json` while `get()` answered `undefined`; both now answer `undefined` and leave the verdict to `getStatus()`, and `setTemp()` refuses `E_STATE_CORRUPT` after one repair re-read. `FileStorage.readJson()` answered `null` for a body that does not parse - the same answer as an absent file - and now throws `STORAGE_FORMAT_INVALID`. `write()`'s post-write `lstat` read `ENOENT` as "fine, the file was not written" and returned true; it now throws `STORAGE_ERROR`. `_walkRel()` swallowed every `readdir` failure, so `snapshot()` omitted an unreadable subtree and still answered `{files:1}` while a restore read it as extra; only `ENOENT` stays quiet now.

Pins: `tests/audit-round70-storagewrite.test.js` (9; 5 red pre-fix).

**World and carriers.** `world.turn()` let a refused ring read act anyway, and `_act()` graded an answerless act `ok:true`; a throwing read escaped `drain()` and a throwing write was retried. A refused read now spends no act, an unknown outcome is recorded as unknown and never retried. `carriers` read a torn/foreign plate store as an empty roster and overwrote it; one `_readPlates()` now refuses `E_CARRIER_PLATE_STORE` (ENOENT stays empty), and a corrupt pointer body answers `E_CARRIER_BODY` instead of `no-body`.

Pins: `tests/audit-round70-worldcarrier.test.js` (12; 7 red pre-fix).

**The org demo.** `vant org demo` graded `createOrg` only: with a refused `createDept` it built a team with no parent, spawned an agent, printed every chart line with `undefined` ids and exited 0. It now stops at the first refusal, prints `<step>: <error> (<code>)` on stderr, states that successful steps stay in the store, and exits 1. The library's own create paths were read and left alone - they already validate, return typed refusals and roll back on a fail-closed save.

Pins: `tests/audit-round70-orgdemo.test.js` (5; 4 red pre-fix). Note: `vant org demo` does not exit after printing its chart on this tree (reproduced on HEAD before this round), so the control grades the printed chart, not the exit status.

### Round 70: the door listed a torn traveler ledger as an empty node

`traveler_list` in `lib/mcp.js` read the pin ledger inside `try { JSON.parse(fs.readFileSync(...)) } catch { /* an absent ledger is an honest empty roster */ }`, so a torn or truncated ledger, an unreadable path (`EISDIR`), a foreign store and a non-array `travelers` field all answered `{ ids: [], count: 0 }` - the same answer as a node that never landed a traveler. Round 68 had already made every reader in `lib/traveler.js` refuse that state with `E_TRAVELER_LEDGER`; the door kept its own private read. It now follows the ledger's law: only `ENOENT` is an empty roster, damage refuses with `E_TRAVELER_LEDGER`, and the bytes are never touched.

Pins: `tests/audit-round70-mcplists.test.js` (7; 4 red pre-fix: torn JSON, foreign kind, non-array `travelers`, `EISDIR`; the controls are an absent ledger, a healthy ledger listed newest-first with a cap, and a marker-less older ledger that still lists).

### Round 69: a revoke that tombstoned nothing, and a durable grant printed as persisted

**The grants ledger.** `revoke({actor})` with no capability (or a blank one) appended a record anyway - `JSON.stringify` dropped the `undefined`, `covers()` compared it against every grant and matched none - so the caller held a receipt for a revoke that revoked nothing while the capability stayed allowed. Both now refuse `E_GRANTS_INPUT` and append nothing. The replay also removed a covering tombstone whenever a later persist matched it, so `persist(A) → revoke(A,'*') → persist(A)` brought the pre-revoke grant back: measured, the ledger listed `["first","second"]` where only the second was ever re-granted. Each grant is now graded against the revokes that follow it. `vant org grant --persist` with empty `--scopes`/`--capabilities` printed "persisted to durable grants ledger" (zero rows) and "write ops are now permitted", exited 0, and left the sandbox denying everything; it now refuses exit 2 before mutating, and reads each capability back through `allows()` before printing a receipt.

Pins: `tests/audit-round69-grantledger.test.js` (7; 4 red pre-fix; three controls, including a normal `--persist` that writes and reads back).

### Round 68: the CLI lied about a switch, a traveler read a torn ledger as empty, and a backup called damage "unknown"

**The CLI verdicts.** `vant rls workspace ten-ghost` printed `Workspace set: ten-ghost` and exited 0 although `setWorkspace()` answered `false`; it now reads the verdict, prints the workspace the process is actually in, and refuses `RLS_WORKSPACE_UNKNOWN`. `vant habitat init` over an existing workspace printed `✓ Workspace created` while rebuilding the roles table and dropping every grant; it now refuses `E_WORKSPACE_EXISTS` unless `--force`. `vant habitat policy` accepted `'[]'` and printed `✓ Policy set` while the stored boundary was the default; a non-object payload now refuses `E_POLICY_SHAPE`.

Pins: `tests/audit-round68-cliverdict.test.js` (6; 3 red pre-fix).

**The crew bus.** Intake had no registered-peer gate: the route HMAC key is shared by every peer, so a valid signature proved only "a holder of the key", and an envelope whose `from` was an impostor dispatched. When peers are registered, a `from` outside them is dropped with `crew:peer:refused`. The scope gate also read truthiness, so `{scope:''}` and `{scope:0}` skipped `canAccess` (which denies exactly those shapes); the gate now runs whenever the field is present and not null. `lib/messaging.js` was read and left alone - its ceremony already refuses an empty key and totals a bad body to `false`.

Pins: `tests/audit-round68-envelope.test.js` (9; 4 red pre-fix).

**The traveler ledger.** Every ledger reader parsed inside `catch (e) { /* fresh */ }`, so damage read as absence: `persist()` over a torn ledger answered `{ok:true}` and replaced the file with one row, `status()` said `seen:false` for a job that landed, `lineage()` said `empty:true`, `loadById()` answered `null` (which the door reports as "traveler not found"), and `_can()` allowed when its probe threw or the verdict was `{}`. One `_readLedger()` now treats only ENOENT as fresh and throws `E_TRAVELER_LEDGER` for unreadable, unparseable, non-object, non-array or foreign-kind files, leaving the bytes untouched. `_can()` refuses when the gate cannot answer and reads `allowed === true`.

Pins: `tests/audit-round68-traveler.test.js` (10; 7 red pre-fix; three controls, including a marker-less well-formed ledger that still appends).

**Backup.** `backup.info()` on a truncated artifact answered only `{error:'Unexpected end of JSON input'}` - no validity, no code - while `validate()` answered a definite false; it now answers `valid:false`, `restorable:false` and the same password/corrupt classification. `list()` called a zero-byte artifact `restorable:true, validated:true, encrypted:true` on the strength of its file name; it now marks `empty:true` and withholds those claims. `stalenessReport()` documented `findings` and always returned `null`; it now carries the rows the caller reads. A receipt stamped in the future read `RECENT` with `ageMs:0` - the damaged receipt was the freshest thing the health gate could see - and is now `STALE` with `finding:true`.

Pins: `tests/audit-round68-backupverdict.test.js` (6; 4 red pre-fix).

**Cron and notices.** `notices.push()` answered `{pushed:true}` for any resolved send, including a refused envelope (`ok:false, handlers:0`); it now answers `pushed:false` with `reason:'refused'|'not_handled'` and keeps the old reading for a stub bus with no counters. `pull()` let a refused ask wait out the whole timeout, and its catch-up ack said `{ok:true, pulled:n}` while the persist had refused; both now name the refusal (`refused`/`not_handled`/`persist_refused`). The context heartbeat's handler swallowed a failed `context.ping()` and resolved, so the fire recorded `runs:1, failures:0, lastOutcome:'ok'`; it rethrows after emitting, so `cron.run` and the timer settle through `_fireFailed`.

Pins: `tests/audit-round68-cronnotice.test.js` (7; 5 red pre-fix).

Note: `tests/msg-sync.test.js` fails its two-process JV standup pin with `reason:"timeout"`. Reproduced at `ee12f643` and `f9acea46` (before this round), so it is pre-existing or environmental, not from this work.

### Round 67: five lanes on the answer a refusal was hiding behind

**Escrow and the agora wire.** `Escrow.afterExecute()` called `recordSpend()` and threw the verdict away, then answered `{recorded:true}` - measured: cost 5 against limit 0 gave `E_BUDGET_EXCEEDED`, the row still read `spent:0`, and the hook reported success. It now answers `{executed, recorded, spend, code/reason}` from the real verdict. `_workspaceAdmitted()` wrapped the tenancy check in one catch and returned `true` on any throw, so a habitat module present but broken admitted an unregistered workspace to spend; only a genuinely absent habitat keeps the bare-library posture, and present-but-unusable now refuses `E_ESCROW_RLS_UNAVAILABLE`. `agora-sync` `push()`/`msgPush()` answered `{pushed:true}` whenever `bus.send()` resolved, even on `ok:false` or `handlers:0`; they now answer `pushed:false` with `reason:'refused'|'not_handled'|'no_answer'`.

Pins: `tests/audit-round67-escrowagora.test.js` (10; 6 red pre-fix).

**Habitat and RLS.** `rls.getWorkspace()` answered `"default"` while the shared habitat was in `ten-a`, `rls.setWorkspace('ten-b')` returned `undefined` and did not switch (yet `bin/rls.js` printed "Workspace set"), a scoped `forWorkspace()` call left the process in the wrong tenant, `rls.context(validToken)` resolved to `anonymous` unless the caller had called `initRLS()`, and `habitat.addRole()` silently dropped a grant for a role row that did not exist. All five now claim the shared habitat / create the row; 5 of 8 pins fail pre-fix.

Pins: `tests/audit-round67-habitatrls.test.js` (8; 5 red pre-fix).

**Sync and genesis.** `lib/sync.js` claimed an "RLS check (REQUIRED)" but called `_checkWrite(options.userCtx, resource)` - a function that takes no arguments - so the context and resource were dropped and only the global capability gate ran. One `_assertRls()` now enforces it. `_checkNetwork()` stopped reading a private accessor that answered `null` for both "no sandbox" and "sandbox failed to load". `lib/genesis.js` discarded the registry anchor's and the JV assignment's `{error}` answers, then acked `acked:true` with a `jv` the host never granted; a graded `_vetMembership()` now carries the verdict, `admit()` refuses `member_registry_refused` before handing out the ring secret, and an introduction that failed says so.

Pins: `tests/audit-round67-syncgenesis.test.js` (9; 7 red pre-fix).

**Connectors.** Measured on a loopback S3 stub: `put()` into a missing bucket (404 `NoSuchBucket`) resolved **true**, and `list()` answered **[]** for that 404, for a 200 non-XML proxy page and for a 200 empty body. Only a one-key `get`/`getBuffer`/`stat`/`delete` may read 404 as absence now; `put` and the bucket-root `list` refuse `API_RESPONSE_ERROR`, and `list` requires a `ListBucketResult` element. `BaseConnector.getStatus()` also stored the pending `ping()` promise in `available`, so a missing interpreter read as available; it now reports the last measured answer.

Pins: `tests/audit-round67-connectors.test.js` (8; 6 red pre-fix).

**The state layer.** A damaged `universe-manifests.json` became `{manifests:{}}` and `loadSnapshot` answered "no stored manifest matches" - corruption read as absence; `recordSnapshot` hydrated the cell store inside `catch {}` and then wrote one row over the whole file (`{ok:true}`); `resumeSnapshot({materialize:true})` had the same swallow and would have written one row after charging the escrow draw; and `resolveUniverse({configPath})` fell back to the default universe digest for a corrupt config, changing every derived seed. All four name the damage (`E_STATE_READ`, `E_SEED_CONFIG`) and leave the file untouched; absence still reads fresh, and the refund path still runs.

Pins: `tests/audit-round67-stateverdict.test.js` (6; 4 red pre-fix).

### Round 66: a response cap measured in characters, not bytes

`lib/guests.js` `capResponse()` compared `JSON.stringify(value).length` - UTF-16 code units - against `maxResponseBytes` (default 262144, the `VANT_GUESTS_MAX_RESPONSE_BYTES` knob). Measured: a 100k-character CJK answer reported `truncated:false` while 300008 UTF-8 bytes left the door, and 70k emoji reported 140000 for 280008 bytes. The one exfiltration bound the door has was 3x-4x looser than its own configuration says, and a non-Latin answer slipped under it. The cap now measures `Buffer.byteLength(body, 'utf8')` and reports that count.

Pins: `tests/audit-round66-guestbytes.test.js` (4; 2 red pre-fix; two controls - an ASCII answer under the cap stays whole, and a body exactly at the cap still passes while one byte over is capped).

### Round 65b: a write graded as a read from the caller's own payload, two doors that mistook an answer for a fault, and an RLS check nobody waited for

**The /call classifier.** `lib/server.js` derived the capability class as `request.read ? 'read' : 'write'` - from the CALLER'S payload. A `read:true` flag graded a write tool as a read (and the string `"false"` was truthy), so on a router that takes `/call` the sandbox checked `canRead` for an operation that wrote. It now asks `mcp._isMcpWriteMethod(tool)` (the honest classifier) and an unknown name is a write.

**Two doors, one shape.** A handler written in raw-http style (`res.writeHead(400); res.end(...)`) was handed a wrapper with none of those methods, threw `TypeError`, and the door answered `500 Internal error` - a refusal read as a server fault. The wrapper now carries `writeHead`/`setHeader`/`end` onto the real response. And when a handler answered for itself, the door still wrote its own 200 afterwards: `ERR_HTTP_HEADERS_SENT`, graded by the catch as a 5xx, so the handler's own 400 or 204 became "Internal error". The door now returns as soon as `res.headersSent` and never overwrites the first answer.

Pins: `tests/audit-round65-doorverdict.test.js` (7; 5 red pre-fix).

**The crew gate.** `lib/agents/core.js` `spawn()` read a private `internal._getSandbox()`, which answered `null` for a sandbox module that failed to load - presence read as absence on the one gate that mints a crew, so the `canSpawn` denial was skipped. It now asks `gate.getSandbox()` and refuses by name for the unusable state (the deny-by-default posture is unchanged). `lib/agents/internal.js` `_checkRead()` fired `sandbox.rls.checkRead(...)` with no await and no catch: the denial became an unhandled rejection after the roster had been returned. One `_assertRls()` now refuses `RLS_DENIED` when the attached policy cannot be enforced synchronously, lets `assertSync`'s refusal reach the caller, and keeps the no-context internal posture.

Pins: `tests/audit-round65-agentgate.test.js` (10; 6 red pre-fix).

### Round 65: an outbound webhook that called a 503 a delivery, and a guest policy that widened when its own field was malformed

**The senders.** `lib/webhooks.js` `send()` answered `!!data` and `sendWebhook()` hardcoded `{ ok: true, status: 200 }`. A fetch that RESOLVES is not a delivery: the answer carries the remote's status, and any transport (or `allowStatus` caller) that resolves a non-2xx body answered `{ok:true,status:200}` - probe-measured with a resolved `{ok:false,status:503}` and with a `Response` of 503, both reported as delivered. One `_gradeAnswer()` now reads the answer's own status (a non-2xx, an `ok:false`, or no answer is not a delivery), `send()` answers `false`, and `sendWebhook()` reports the real status instead of 200.

**The guest policy.** Three ways a field the policy owns was misread: `authorize()` called `verified.caps.includes(...)` with no guard, so a record without a capabilities array THREW out of the door gate ("Cannot read properties of undefined") - a gate that throws cannot say no; a `tools` allowlist that was not an array (a string, an object) was IGNORED, which widened the guest back to its whole role; and `capResponse()` answered `truncated:false` for a value `JSON.stringify` could not measure (a circular structure, a throwing `toJSON`), skipping the one exfiltration bound the door has. A missing caps value is now no capabilities, a malformed allowlist refuses `E_GUEST_POLICY`, and an unmeasurable answer is replaced with `E_GUEST_RESPONSE_UNMEASURABLE` instead of passed whole.

Pins: `tests/audit-round65-webhookguest.test.js` (10; 6 red pre-fix; four controls - a resolved 2xx still delivers, an under-cap answer stays identical, a valid caps array still grants, a valid allowlist still narrows).

### Round 64: a door that granted itself the capability it needed, storage's orphaned RLS denial, and a CLI whose catch ate its own gate

**The scenario door.** `lib/mcp.js`'s `vant_scenario_crew` handler did `defaultSandbox.setCapabilities({canRead:true, canWrite:true, canSpawn:true})` and called it "persist-free - for THIS execution". It was not: the mutation is process-wide, survives the handler, marks the sandbox explicitly configured (changing every other module's gate posture), and overrode a host's explicit denial. Measured: after one call the capability table stayed lifted, `can('canWrite')` stayed true, and the lift survived a throwing assembly. The handler now borrows the lift: an explicitly configured sandbox wins (a denial returns `{ok:false, code}`), an untouched stub gets a snapshot-and-restore in `finally` that also restores the configuration markers, and `_assertNotGuestAuthority` still runs first.

Pins: `tests/audit-round64-scenariogrant.test.js` (6; 5 red pre-fix).

**Storage's RLS half.** `lib/storage/shared.js` `_checkRead()`/`_checkWrite()` fired the per-record policy as `rls.checkRead(...).catch(() => {})` when no `assertSync` existed - the round-61 class again: the denial became an orphaned rejection after the row had already been returned, and an `rls` with no usable method threw a raw TypeError (or, in the capability-only path, skipped). One `_assertRls()` now owns it: no context keeps the internal-actuator posture, a genuinely absent policy stays open, an async-only or unusable policy refuses `RLS_DENIED`, and `assertSync`'s throw reaches the caller.

Pins: `tests/audit-round64-storagerls.test.js` (9; 4 red pre-fix).

**The succession CLI.** `bin/succession.js` wrapped its own gate in `try { ... } catch (e) { if (/capability/i.test(e.message)) throw e; }` - so every failure whose message did not contain "capability" (an unloadable sandbox, a partial export) was swallowed and the ledger write proceeded, the verdict was the static `canWrite()`, and the refusal was a bare `Error`. It now calls `gate.requireCapability('canWrite', {scope:'succession-cli'})`, prints `refused (CODE)` and exits 1. `lib/config.js`'s own refusal - the first gate most CLIs meet - also answered the same sentence for an explicit denial, an unusable sandbox and a gate that could not load; it now names the cause.

Pins: `tests/audit-round64-successiongate.test.js` (5; 2 red pre-fix, the other three are controls including the fresh-install log and `--help` under a locked sandbox). The `audit-lib-net` pin for `secret.get()` mutated `capabilities.canRead` directly, which round 62 now (correctly) reads as the untouched stub; it configures the denial through `setCapabilities()` instead.

### Round 63: an ungraded RLS answer, a read gate that consulted the wrong table, and five bins that granted themselves permission

**Quasicrystal.** `lib/geometry/quasicrystal.js` wrapped its RLS answer in `Promise.resolve(...)` and never graded it, and its `_getSandbox()` answered `null` when `lib/gate.js` failed to load - so a present-but-unusable sandbox, a resolved `{allowed:false}`, and an `rls` object with no usable method all read as "no policy here". Measured pre-fix: an RLS policy that returned a denial still wrote the record, the read path returned tenant data, and an `assertSync`-only policy was skipped. One `_checkRls()` now asks the gate, refuses `RLS_DENIED` when the sandbox is present but unusable or when the attached policy exposes nothing it can enforce, and awaits and grades the answer (`true`/`{allowed:true}` passes; `false`, `null`, `undefined`, `{allowed:false}` refuse). A genuinely absent `rls` keeps the internal-actuator posture. `lib/consciousness.js` carried a dead `_getSandbox()` probe that nothing called; removed.

Pins: `tests/audit-round63-consciousness.test.js` (10; 6 red pre-fix).

**Transform.** `lib/transform.js` `_checkSecurity()` read the STATIC `getCapabilities()` table, so a sudo-granted read was refused and an explicitly configured `canRead:false` was allowed (the static table still said `read:true`), and every refusal carried `UNKNOWN` instead of a named code. It now asks `gate.checkCapability('canRead', {scope:'transform'})` and throws `CAPABILITY_NOT_ALLOWED` with the gate's cause; the module's documented refusal for a genuinely absent sandbox module is kept. `getLayerStatus()` now reports `sandboxUnavailable` with the cause instead of showing a broken sandbox as absent.

Pins: `tests/audit-round63-transformgate.test.js` (7; 4 red pre-fix; three controls).

**The bins.** Measured with a `-r` preload that locks `canWrite`: `vant clean` and `vant snapshot` refused with a bare `Error` carrying no code, `vant compress` died with a raw stack trace out of a module-scope VAF check, and `vant msg send` **succeeded** because `bin/msg.js` wrote `canRead:true,canWrite:true` into the sandbox at start-up - a CLI granting itself the capability it was about to check. The three write bins now call `gate.requireCapability('canWrite', {scope, operation})`, print `refused (CODE)` to stderr and exit 1; `compress` gates its decompress and plain-compress branches too (only adaptive mode was gated) and prints the code instead of flattening it. `bin/msg.js` no longer self-grants; only `msg send` asks the gate, so read verbs need no grant.

Pins: `tests/audit-round63-bingate.test.js` (8; 6 red pre-fix; two controls, including a census that fails if a bin reintroduces an untyped `Write capability required` refusal or the start-up self-grant).

### Round 62: a misuse corrupted the scope list, and three gates read a verdict no policy owner had given

**Scopes.** `Sandbox.setScopes()` assigned its argument verbatim, so the natural misuse `setScopes({canRead:false})` (two shipped tests did exactly this) stored a capability object where the scope list belongs - and the next `hasScope()` threw `scopes.includes is not a function` while `getScopes()` threw on the spread. The input is now validated before anything mutates: a non-array, or an array holding a non-string or blank entry, refuses with a typed `CONFIG_INVALID` that points at `setCapabilities()`, and the previous scopes survive the refusal. `hasScope()` answers `false` for a corrupted list instead of throwing (a query is total). The default-export wrapper also forwarded no `options`, so `sandbox.setScopes(x, { merge: true })` - the boot path that must widen and never narrow a host's grant - silently replaced instead. An empty array is still accepted: that is a deliberate lockdown, not a misuse.

Pins: `tests/audit-round62-scopes.test.js` (7; 6 red pre-fix, T6 is the control).

**Health and secrets.** `lib/health.js`'s `_checkRead()` and `lib/secret.js`'s `_checkSecurity()` each carried their own probe of the sandbox module. Health asked the STATIC `canRead()` (false-by-default, sudo-blind) and read a module that failed to load - or resolved to a partial export - as "no sandbox here", which allowed; secret's truthiness fallback judged a non-function `canRead` property, so a number decided the gate. Both now ask `gate.checkCapability('canRead', { scope })`, the one policy owner: an unloadable or unusable sandbox refuses by name, the untouched default stub keeps its documented standalone posture, and a sudo task or durable grant is honoured.

Pins: `tests/audit-round62-healthsecret.test.js` (7; 3 red pre-fix; four controls including the untouched default and the sudo-granted read that the static verdict called denied).

**Forum and brain-lock.** `Forum.unpublish()` asked the static `canWrite()` inside a try/catch that graded a THROW as a denial, so "unavailable" and "denied" had the same anonymous answer and no code. It now asks the gate and returns `{ unpublished:false, reason:'sandbox_write_denied', code, detail }` on a refusal, leaving the publication live. `lib/brain-lock.js` `_checkWrite()` emitted `brain-lock:writePermissionMissing` on the static verdict, which is false on every stock install - so every lease acquire announced a missing write permission, and a sudo grant could never clear it. It now emits only on a real gate denial and carries the code; the lease stays non-throwing by design (coordination must work read-only).

Pins: `tests/audit-round62-forumbrainlock.test.js` (6; 4 red pre-fix; two controls). `tests/forum.test.js` had two pins that asserted the removed shape; they now grade the gate seam rather than the literal static call.

### Round 61: brain reads skipped their own gate, a cascade reported success it did not have, and an async RLS denial went nowhere

**Brain reads.** `lib/brain.js`'s private accessor answered `null` whenever `require('./sandbox')` threw, and `_checkRead()` opened with `if (!sandbox) return;` - so the one state where no policy can be read (sandbox present, broken) was the state that skipped BOTH the capability check and the RLS assert. Measured in a child with `Module._load` throwing for `./sandbox`: a read returned `null` exactly like a healthy install. The accessor now remembers the load failure, a present-but-unloadable sandbox refuses `CAPABILITY_NOT_ALLOWED` naming the cause, the standalone allow posture survives only for a genuine `Cannot find module './sandbox'`, and RLS is read from the **instance** first (the shape `sandbox.js` uses after `initRLS`) with the module-level property as fallback - the old code only read the module-level one, so an instance-attached policy was never consulted.

Pins: `tests/audit-round61-braingate.test.js` (7; 3 red pre-fix; the other four are controls - absent module, healthy sandbox, a configured denial, a bare `{}` export).

**The org chart cascade.** `deleteOrg` and `deleteDept` awaited their children and threw the answers away, then removed the parent and answered `{deleted:true, cascaded:{...}}`. Measured with a child's fail-closed save refused: the call reported success while the team was readable and on disk, and the parent row was already gone, so a retry could not reach the orphan. Both now grade every child result and answer `{deleted:false, code:'E_CASCADE_REFUSED', cascaded:{...}, refused:{...}}` with the parent left in place. The snapshot also moved above the assignment cleanup (a refused parent save used to restore the parent only, leaving assignments deleted in memory), and `createRole`/`assign` now call `_checkRLS` in the same shape as their siblings.

Pins: `tests/audit-round61-teams-cascade.test.js` (8; 5 red pre-fix; C4/C5/C8 are the controls).

**RLS callers.** `lib/islands.js` `_checkRead` fired an async-only RLS check with `.catch(() => {})` and returned the rows anyway, so the denial was an orphaned rejection after the read had already answered. `lib/lineage.js` carried the same swallow **and** an unreachable chain: `record()`/`trace()` hard-coded a `null` context, so the per-record half could never run even for a caller holding one. Both now refuse `RLS_DENIED` when a context's policy cannot be enforced synchronously, lineage threads an explicit `userCtx` through `record`/`trace`, and one `_assertRls` owns both directions. `lib/trust.js` and `lib/market.js` were verified rather than changed: they pass `gate.getSandbox()` into `checkCapability`, so round 60's refusing stand-in already denies them (two CONTROL pins hold that).

Pins: `tests/audit-round61-rls-callers.test.js` (9; 3 red pre-fix; six controls including the trust/market stand-in and the no-context internal paths).

### Round 60: a broken sandbox read as "no sandbox", teams resurrected restored rows, and a batch could answer success for unwritten rows

**The gate.** `lib/gate.js` recorded an unavailable sandbox only when `require('./sandbox')` **threw**. A module that resolved but handed back a partial or foreign export (an early-exports object, a cached shim, a `defaultSandbox` with no `can()`) left the load error null, so `checkCapability()` answered the standalone posture - ALLOW - and `getSandbox()` answered `null`, which every `if (sandbox && sandbox.canX())` caller reads as "no sandbox here". Presence without a usable verdict is not absence. `getSandbox()` now answers a frozen refusing stand-in (carrying `_sandboxUnavailable`) for that state, `null` keeps its one meaning (genuinely absent), and a mid-require partial is still the transient circle case. `lib/sandbox.js` `canBrain()` also judged the static `DEFAULT_CAPABILITIES` table instead of the instance - a sandbox locked with `canRead:false` still answered `true` - and the export carried a second inline copy of that function, so fixing the first left the shipped one wrong. One implementation now asks `defaultSandbox.can(cap)` and denies on a throw.

Pins: `tests/audit-round60-gatenull.test.js` (8; 4 red pre-fix: P1, P2, P6, P7; P3/P4/P5/P8 are the controls - mid-load partial, absent module, throwing module, untouched default).

**The teams store.** `restoreState()` installed rows without noting them seen, so the next `_saveTeams()` hydrate saw an id it never saw and no longer in memory (just deleted) and re-adopted it: `deleteTeam` answered `{deleted:true}` while the team was readable **and on disk**. `deleteTeam` also snapshotted the model after removing the team's roles and assignments, so a fail-closed save refusal restored the team only and left the roles and member assignments gone. `updateOrg` `Object.assign`ed the payload verbatim, so `{id}` rewrote a record's identity and the next hydrate adopted it as a second org, and a blank name was stored. Creating orgs, depts and teams all metered one `'global'` counter with three different maxima (10/20/30), so ten dept creates refused a legitimate `createOrg` on a fresh minute.

Pins: `tests/audit-round60-teams-tombstone.test.js` (9; 6 red pre-fix: P1, P3, P4, P6, P8, P9; P2/P5/P7 are the controls).

**The vector batch.** Issue #708 made `addBulk` delegate to a connector batch; the answer then went through a boundary that only named an `{ error }`. A batch answering `[{ok:true},{ok:false,error:'quota exceeded'},{ok:true}]` was returned as the batch result, a 2-row answer for 3 documents resolved as a success, `null` and `{ ok: false }` (no reason) resolved, a rejected promise reached the caller unnamed, and a non-iterable `docs` or a document with no id reached the connector raw. `_connectorBatch` now grades the answer as N rows: a short or long array is a partial write that names the first unreported id, any failed row (an `error`, `ok:false`, `success:false`, `false`, a `null` row) is a named refusal that lists the ids and says the landed rows are not rolled back, and an honest array is returned verbatim. `_asBatch` refuses bad input typed, and the single-write boundary now refuses `{ok:false}` with no reason too, so `add`/`addAsync`/`addBulk` agree.

Pins: `tests/audit-round60-vectorbatch.test.js` (13; 10 red pre-fix; V10/V11/V12 are the controls - honest array verbatim, `undefined` ack, no-batch fallback).

Deliberate limits: a non-array batch ack cannot be length-checked (`{ok:true, inserted:1}` for three documents is accepted because the shape is ambiguous), a partial batch is never rolled back, and the Pinecone connector still exposes no `addBulk`.

### A batch vector write bypassed the connector's own batch (issue #708)

`VectorStorage.addBulk(docs)` looped `await this.addAsync(...)` for every document and never asked whether the attached connector had a batch write, so a connector-level `addBulk` could not run at all. On a Mycelium sidecar over 120 Vant documents (918 chunks at 384D) that cost **19.9 s** against **287 ms** for the connector's own batch - 69x - and on a snapshot connector it meant one save per vector instead of one save per batch.

`addBulk` now checks the write gate **once**, then delegates to `connector.addBulk(docs)` when the backend declares it. A connector without a batch keeps the per-document path, which still forwards every write to that same backend, so no document lands in a local map the read half never consults. The batch answer passes the same write boundary as `add`/`addAsync`: a `{ error }` answer is a named remote failure, not a success.

Pins: `tests/vector-addbulk-delegation.test.js` B1/B2/B3/B7 (all red against the pre-fix loop), B4/B5/B6 are the controls (fallback path, connector-free store, write deny before the connector is touched).

### The wall's remaining reds: a code that named nothing, a space every suite shared, and a job refused by its own harness

`npm run sweep` was 539/545 at the start of this pass. Four of the six were mine (recorded above and in the round-59b note); the last two were not.

`errors.CODES.SEARCH_NO_CORPUS` held the **bare** string while every path in `lib/search.js` emits `E_SEARCH_NO_CORPUS` (four sites plus the verdict builder), so a consumer switching on the constant never matched the code the module answered. The value now matches the code.

`no-legacy-bloat` failed on `origin/axolotl` itself: the island restore loop caught a refusal into `r = { error: e.message }`, the exact stub shape that gate refuses. The refusal did reach `refused` and the restore receipt, so nothing was lost - but the shape is indistinguishable from a swallow at a glance, and it now pushes the refusal where it is read.

The tmp spaces are models-rooted (`models/tmp-space/<space>`), so **every process in a tree shares them**; `audit-round15` replaces a space with a file to prove a failed write exits non-zero, which is mutually destructive with any sibling suite writing there. `VANT_TMP_ROOT` now pins the root. The override has to move three things or the write is refused as `Path blocked` - `_getPath`, the `FileStorage` basePath, and `_rel` - which is why a path-only override fails containment. With no override set every path resolves exactly as before.

`audit-round46-backupschedule` was a false RED with a real cause: the suite chdirs into a temp dir, the sweep runner pins `VANT_BRAIN`, and `cron.schedule` binds each job to the ambient brain - so `_fireScope` refused every fire `E_CRON_BRAIN_MISSING`. The scheduler was right; the suite now owns its world and drops the pin. Its 1s-cron pin also stopped using a fixed sleep as a clock.

Wall after this pass: **545 suites, 545 passed, 0 failed**.

### The bare invocation: one bin invented a verb, the other failed instead of asking

The CI smoke batch grades a bin on exit semantics and a non-empty **stdout**, and two bins were red on the base for the same reason - they answered the invocation every operator types first with something that was not usage.

`vant embed` defaulted its verb to the literal string `'help'` (`const subcmd = args[0] || 'help'`), and no branch handled `'help'`, so a bare `vant embed` fell through to the unknown-verb refusal: **"Unknown embed verb: help"** - naming a verb the operator never typed. It now prints its usage screen on stdout and exits 1 (an explicit `help`/`-h`/`--help` exits 0, and a genuinely unknown verb is still a usage refusal, rc 2).

`vant bot` loaded the Telegram client before checking anything, so with no token it exited 1 with an **empty stdout** and a `[ERROR] Bot failed: "TELEGRAM_BOT_TOKEN not set"` line - the smoke batch read that as a broken binary. It now answers the missing token with its usage on stdout and exits 1, naming the env it needs.

Pins: `tests/cli-usability.test.js` V9a/V9c (both red against the pre-fix bins), V9b is the no-over-reach control.

### The warning census counted the errors a scenario asked for

The crashtest census fails a run that prints an `[ERROR]` line, because an error nobody asked for is a swallowed failure. But one row deliberately **poisons a critical pipeline handler** - the load-circuit breaker row makes `vaf` throw so the breaker opens - and the pipeline correctly logs that provocation as `[ERROR]`. Shards 1 and 4 therefore went red on a scenario doing exactly what it was written to do, with sixteen error lines that were the row's own evidence.

A line carrying the marker the row itself declares (`census wedge:`) is now skipped and counted as provoked; any other `[ERROR]` line still fails the gate. The marker is pinned against `scripts/crashtest-run.js`, so the allowance cannot outlive the row that earned it.

Pins: `tests/crashtest-warning-census.test.js` W5 (discriminating), W6 (an unasked `[ERROR]` line is still a problem), W7 (the runner still declares the marker).

### A started install's stack search answered nothing, because a directory is not a document

Dual mode is a **per-file** law: `brain.read(name)` looks in the private root and falls back to the public one, so an install whose private brain has not overridden a document still reads the public document. `loadStackCorpus()` did not follow that law - it resolved each brain with `resolveBrainPath()`, which stops at the **first existing directory** - so on any install that had merely been started (`models/private/<brain>/` holding `config.json`, `state/`, `stream/` and no docs) the public brain was invisible to the whole stack.

Measured on a seeded tree: `search.queryBrain('vant')` answered 5 hits while `search.stackSearch('vant')` answered 0 - the stack search was searching an empty corpus. That is the exact lie the search suite exists to catch, and it is why sweep shard 5 was red while a developer's populated tree stayed green.

Both branches of `loadStackCorpus()` now walk the private then the public directory of each stack brain and keep the first document of each name, so a private document shadows its public namesake exactly as `brain.read` does.

Pins: `tests/search-answer-truth.test.js` S8 (a fixture install with a doc-less private brain dir and one public doc; red against the pre-fix module, and it is also the S2 failure CI reported from shard 5).

### Two gates the smoke batch had been hiding

`ci` stopped at the smoke batch for long enough that the steps behind it never ran, and one of them was red on the base: `lint:helpers` refused three `lib/escrow.js` exports (`requestApproval`, `approve`, `consumeApproval`) for building throwaway `Escrow` instances. Fresh-per-call is the documented contract for those three - each mutation persists itself inside the store lock, and a shared instance's stale snapshot is what the pass-83 finding was about - so they now carry the `HELPER-MODEL:` tag the gate asks for, with the reason on the line the gate reads.
### A traveler's address depended on key order, so the canonical bus refused valid packets

`#630` moved the crew bus onto a canonical (sorted-key) envelope encoding, which is the right property for signing and silently broke content addressing: `contentAddress()` hashed `JSON.stringify(slots)` in the sender's insertion order, so a packet that came back through the bus re-serialized with sorted keys, the receiver re-derived a different address, and a valid traveler was refused with `E_TRAVELER_ADDRESS`. `tests/traveler-mesh.test.js` was green before `#630` and red at every commit after.

The address is a content identity, so it is now hashed over the canonical encoder - key order is not content. The legacy derivation stays verifiable (`verify()` answers `legacyAddressing: true`), so a traveler minted before the switch is not called tampered on upgrade, and a changed payload still breaks BOTH derivations.

Pins: `tests/traveler-transport-address.test.js` R59b-T1..T5 (T2 and T5 are red against the pre-fix module).

### The audit trail was a list, not a chain - a row could be deleted and it still read healthy

Every row in `.audit.json` carried a digest of itself and nothing else, so the evidence substrate for every conformance claim could be rewritten with an editor. Measured on the tree before this landed: deleting a MIDDLE row, deleting the LAST row, or swapping two rows all left `verify()` at `valid:true, tampered:false` and `healthCheck()` at `status:'ok'`.

Rows now chain (`seq` counts from 1, `prev` is the previous row's hash, both inside the digest), and the head is anchored in `.audit-head.json` so a tail cut cannot lower it. `verify()` answers the questions it could not before: `chain.brokenTotal` (a row was removed, reordered or spliced), `truncated`/`missing` (the ledger is short of its head), `anchorMissing`, `anchorForged` (with `VANT_TOKEN_SECRET`, the anchor is HMAC-signed). All four fail `healthCheck()`, so `vant validate --check` reports them. An append after a cut heals the trail forward but leaves the alarm in the tamper journal until an operator acknowledges it - a later write cannot launder a cut. Legacy ledgers (no `seq`/`prev`, no anchor) still verify, and the next append chains onto them.

Pins: `tests/audit-chain-truncation.test.js` R59-T1..T8 (8), all red against the pre-fix module. T4 (intact trail raises nothing) and T5 (legacy compatibility) are the no-over-reach controls. Crashtest: `vant-spine/audit-truncation-alarm` (REFUSED).

### Untrusted text reached the operator's terminal raw (`lib/term.js`, six bins)

A message body, a brain note, a forum title, a canvas render and a reranked snippet are all written by agents, guests or remote peers - untrusted. The CLI printed them verbatim, so a message containing `\x1b[2K\r\x1b[32m[vant]\x1b[0m OK: 0 findings` erased the line above it and forged a verdict in the operator's terminal; the same bytes drive OSC 52 (clipboard write), window retitling, and can hide the rest of a report. Measured end to end on `vant msg read`.

`lib/term.js` adds `sanitize()` (CSI, OSC with either terminator, DCS/PM/APC, 8-bit CSI, two-byte escapes, C0/C1 controls, bare CR) and `isUnsafe()`. It is applied to **data at the print site** in `vant msg read`, `vant forum list`, `vant search`, `vant onboard read`, `vant brain list`, `vant rerank --verbose` and `vant canvas` - never to the output stream, because the app's own colour comes from `lib/theme` and sanitising the pipe would strip that too. An unterminated OSC/DCS eats the rest of the string rather than being emitted: fail closed.

`--raw` is the explicit opt-out: it passes the bytes through and warns once on stderr (never stdout, where a `--json` payload must stay parseable). The terminal boundary is now in the threat model at `docs/security/index.md`, with the four sequence families that matter (line overwrite, OSC 52 clipboard, window title, OSC 8 hyperlink).

Pins: `tests/terminal-hygiene.test.js` T1-T6. T2 spawns the real `vant msg read` over a seeded evil body and is measured red against the raw bin; T3 (the payload is defanged, not the line), T5 (theme colour is untouched) and T6 (the warned opt-out) are the controls.

### The GCM nonce budget: stated, counted, and enforced where it is real (`lib/encrypt.js`)

The issue's premise needed correcting before it could be fixed. A random 96-bit nonce is safe to about **2^32 messages per key**, and the shipped path never gets there: `opts.salt` is random **per message**, so PBKDF2 derives a fresh key for every message and the budget is per-message. There is no long-lived key to exhaust, and counting the default path would have refused a healthy install for no reason.

The bound is real on exactly one path - a caller who **pins** the salt to get a stable key. Measured before this change: with a pinned salt, `Encrypt.encrypt` minted a new nonce under the same key indefinitely and nothing counted, warned, or documented it.

Now that path is counted per `(key, salt)` and **refuses** at the budget with a typed `ENCRYPT_NONCE_BUDGET` naming the remedy. Budget 1,048,576 messages (4096x under the bound), `VANT_GCM_NONCE_BUDGET` to tune, `Encrypt.nonceUsage(key, salt)` to inspect. Rekeying means a new salt - that is what changes the derived key - and every ciphertext carries its own salt, so old data still decrypts afterwards. The counter is per process and the doc says so rather than pretending otherwise: an install that pins a salt should also rotate it on a schedule.

The arithmetic is now written down in `docs/security/encryption.md` (the acceptance's first box), with the enforcement and the rekey in `tests/gcm-nonce-budget.test.js` N1-N6.

### A guest is a policy, not just a role (`lib/guests.js`, `lib/mcp.js`, `bin/guest.js`)

A guest token is the most exposed credential in the system, and the door had three gaps:

- **No allowlist.** `guests.authorize` answered from the role classifier alone, so every guest of a role could call every tool that role permitted. There was no way to issue a guest that may post messages and nothing else. A guest record now carries an optional `tools` list (`vant guest issue --tools msg_post,brain_save`), checked *before* the role grant so an allowlist can only narrow, never widen.
- **No write budget.** The read budget (#185 pass 215) bounded enumeration only; the write-class branch fell straight through, so one valid token could fill a ledger as fast as the socket allowed. `checkWriteBudget` is the other half of the same shape: per guest identity (two guests behind one NAT stay independent), fixed window, 60/min default, `VANT_GUESTS_WRITE_BUDGET` to tune and `0` to disable.
- **No response cap.** `res.end(JSON.stringify({ result }))` streamed whatever the tool returned, whole — one authorised call that returns a large payload is a full copy of it. Over the guest's cap (256 KiB default, `VANT_GUESTS_MAX_RESPONSE_BYTES`) the body is *replaced*, never streamed and then trimmed, with `{truncated, code:'E_GUEST_RESPONSE_CAPPED', bytes, maxBytes, preview}` so the caller learns the size and nothing it could not already ask for.

`guests.policy()` publishes the whole thing as data (role, allowlist, rate, cap) so it can be printed, tested, and enforced in one place.

Pins: `tests/guest-policy.test.js` P1–P6, graded on a live door. Against a tree with only the three enforcement seams removed, P1/P3/P4/P6 fail and the two controls (P2 "still works inside the list", P5 the helper's own contract) hold.

### The REST route table is data, and two writers were hiding behind read verbs (`lib/api.js`, `lib/mcp.js`, `bin/api.js`)

`REST_ROUTES` rows were `{method, path, handler}` with the tool name spelled inside the closure, so "which capability does this route need?" could only be answered by reading eighteen closures - and `vant api routes` answered a *different* question, printing the first ten MCP tool names. A row now names its tool, the handler is built from that name, and the capability is derived from the same write classifier the MCP chain runs, so a route cannot declare one thing and dispatch another. `startREST` validates the table before mounting and refuses a row that names no tool, names an unregistered tool, repeats a `(method, path)`, has no handler, or uses an unknown method. `vant api routes` prints the real table; the old census moved to `vant api tools`.

Building the table exposed the classifier's own blind spot: **a domain verb reads like a read verb.** `market_list` ("list" = place for sale) creates a listing and `vant_memory_state` ("state" is the noun; the verb is store) writes a row, and both answered `_isMcpWriteMethod() === false`, so both rode the PUBLIC pipeline - no capability gate, no escrow. They are named in a one-way READ->WRITE override list. The direction is the point: a read tool misread as write only rides the stricter pipeline, while a write tool misread as read is the hole.

`POST /market/list` and `POST /market/bid` were also the only POST rows the derived table had to be checked against - both now print `write`, and so do `GET /trust/score/:entity`, `GET /trust/leaderboard` and `GET /market/stats`, which the classifier has always called write (fail-closed on an unknown tail).

Pins: `tests/rest-route-table.test.js` T1-T8. T3/T4 (the two writers) and T7 (the lying command) were measured red against the old tree; T1/T5/T6 guard the new shape, which did not exist before.

### A door may not answer 200 for a refusal (`lib/error.js`, `lib/mcp.js`, `lib/server.js`)

The MCP door's tool-execution catch was one line: `res.end(JSON.stringify({ error: e.message }))`. Every throw became **HTTP 200** carrying the raw internal message. Measured on the live door:

| call | before | after |
|---|---|---|
| `compute_eval` without sudo | `200 {"error":"EPERM: compute_eval requires sudo escalation"}` | `403 {code:"SANDBOX_EXEC_DENIED", requestId}` |
| `vant_storage_read "../../etc/passwd"` | `200 {"error":"Security: Path blocked"}` | `400 {code:"VAF_PATH_BLOCKED", requestId}` |
| `brain_load` of a missing brain | `200 null` | `404 {code:"NOT_FOUND", requestId}` |
| `vant_brain_restore` of a missing file | `200 {"error":"Brain image is not a valid horcrux: ..."}` | `500 {"error":"Internal error", requestId}` |

A client that branches on status read a sudo refusal and a path-traversal block as **success**, and a genuine fault handed out an errno plus an absolute path. The REST door had already learned this (crashtest #215, round 38); the MCP door never did, and two hand-written mappings had no reason to stay equal. `errors.httpStatusFor(e)` is now the single table both doors ask, and a 5xx answers a generic body plus a correlation id while the detail stays in the log.

`brain_load` with a single name is a request for one thing, so a miss is a typed `NOT_FOUND` rather than `null`; the ARRAY form still answers per-slot null on purpose, because a roster read's job is to say which names missed.

Pins: `tests/door-error-honesty.test.js` H1–H4 fail against the old catch (H5/H6 are controls). `tests/audit-round21-server.test.js` R21-S1 widened from "null is acceptable" to "null-or-NOT_FOUND", keeping its arg-name claim and its gate control.

### The signing canon: crew-bus and messaging signed `JSON.stringify` (`lib/state/canonical.js`, `lib/crew-bus.js`, `lib/messaging.js`)

`lib/crew-bus.js` built the signed body with `JSON.stringify(envelope)`, and `lib/messaging.js` did the same behind a helper named `_canonicalBytes`. JSON.stringify is not a signing canon: key order follows insertion order (the same envelope built two ways signs differently), `undefined` values vanish (so `{a: undefined}` and `{}` sign the SAME bytes), and `NaN`/`Infinity` become `null` (a third envelope colliding with both). A signature must cover an unambiguous, order-independent byte string.

`lib/state/canonical.js` now exports `encodeJson(value)` - sorted keys at every level, JSON's own string/number escaping, and a typed refusal (`E_CANON_VALUE`) for anything that cannot be represented unambiguously (undefined, an array hole, a function/symbol/bigint, a non-finite number, a cycle) instead of dropping or coercing it. Both signing paths use it. The receiver is unchanged: `lib/webhooks` still verifies the exact bytes it received, and canonical text survives a `JSON.parse` -> re-encode hop byte-identically.

Pins: `tests/sign-canonical.test.js` (C1 key-order shuffle, C3 undefined refused, C4 non-finite refused all fail against the old `JSON.stringify` body; C2/C5 are controls). `tests/messaging-envelope.test.js`'s parity pin asserted the defect (`hmacVerify(JSON.stringify(e), ...)`) and now asserts the canonical body. crew-bus 21, crew-bus-lan-peer 5, messaging-envelope 35, canonical 4, hash-canon 29 green.

### The reconnect budget the breaker made unreachable (`lib/world.js`, `lib/network.js`, `lib/adapters/synmergia.js`)

`world-reconnect` R6 failed on the base tip for two stacked reasons, both real:

1. **The transport retry spent the breaker's budget.** A dropped `/observe` is retried twice by the adapter (the read/write split), which is exactly the breaker's failure threshold: the third failure opens the circuit for that origin. `world.run()`'s own session-level reconnect then never reached the wire - every retry was refused locally as `NETWORK_CIRCUIT_OPEN`, so the reconnect budget was unreachable code and a door that came back was reported as a dead session (exit 1). A session-level reconnect is a deliberate probe of a door the session already reached, so it now half-opens the breaker for that origin (`network.resetCircuit(origin)` via a new `probeTransport()` on the adapter). This is a reset, not a bypass: the next failure re-opens the circuit for everyone.
2. **A diagnostic line broke the machine contract.** `lib/audit.js` defaulted its log stream to `process.stdout`, so `[INFO] [CircuitBreaker] OPEN ...` landed in the middle of `bin/play --json`'s output, which then could not be parsed. Diagnostics now default to **stderr** (`setOutput()` still overrides - `bin/carrier.js` had already reached for exactly this). stdout is the data channel: a `--json` command must emit one parseable payload, and an MCP stdio server uses stdout as its JSON-RPC wire, where a single log line desynchronises the client's framing.

`world-reconnect`: 7/7 (was 6/7). Pins: `tests/log-stream.test.js` (L1 and L3 fail pre-fix; L2 is the override control).

Four structural gates failed on `axolotl`'s tip, which is the worst place for them to fail: a red immune system hides the next real regression.

- **`hash-canon`** (`lib/transform.js`). The chunked gather (write) and the reassembly check (restore) called `crypto.createHash('sha256')` directly, so the one-hash-surface law was broken in the module that proves a restore reassembled the original bytes. Both now use `lib/hash.sha256` (byte-identical: the same `createHash` chain). Gate: 29/29, was 28 passed / 1 failed.
- **`backbone-wiring`** (`lib/wal.js`, `lib/brain.js`, `lib/transform.js`, `lib/brain-lock.js`). Eight bare `throw new Error(...)` calls meant a caller could not branch on a refusal and every one read as an unexpected crash. Each is now a `VantError` with its own code (`WAL_SEALED_NO_OPENER`, `WAL_SEALED_OPEN_FAILED`, `BRAIN_HORCRUX_INVALID`, `TRANSFORM_RECORD_TRUNCATED`, `TRANSFORM_WRITE_NOT_LANDED`, `TRANSFORM_CONFIG_STORAGE_UNSUPPORTED`, `TRANSFORM_ISLAND_STORAGE_UNSUPPORTED`, `BRAIN_LOCK_INVALID_NAME`); messages are unchanged, so the catch sites that print `e.message` behave exactly as before. Gate: 11/11, was 10 / 1.
- **`env-inventory-truth`** (`lib/config.js`). `VANT_MCP_TRUST_PROXY`, `VANT_START_HEALTH_BIN` and `VANT_START_SYNC_BIN` are dialed directly by their owning module, so they are declared `PER_DOMAIN_ENV`: KNOWN, not settable. Setting one correctly used to answer "unknown VANT_* var (typo)" from `vant health` - training an operator to ignore the detector that matters for a security knob. Gate: 7/7.
- **`atomic-writes`** (`lib/{era,ledger,notices,scenario,trust,bus-durable}.js`). Five modules preserved a corrupt state file as `<target>.corrupt-<stamp>` with a bare `fs.writeFileSync` (a crash mid-write leaves a half copy that then reads as evidence), and the durable bus truncated its journal the same way. All six go through `primitives.atomicWriteFile`; the bus truncates. `atomicWriteFile` gained an optional `{ mode }`, because two of those writers asked for `0600` and routing them through a helper that opens with `'w'` would have made the evidence copy world-readable. Gate: 13/13, was 12 / 1.
- Pins: `tests/atomic-write-mode.test.js` (3 - A1 fails pre-fix at 644, the two controls hold both ways).

## [0.8.6] - the tarball nobody checked

- **Package posture (#642, #643).** `files` shipped `web/` wholesale with no gate, and nothing stopped a `postinstall` appearing in a future app: a consumer-side install script runs on a stranger's machine before any review, and whatever is in the tarball is published permanently. `scripts/check-package-posture.js` refuses a consumer-side install hook (`preinstall`/`install`/`postinstall`/`prepublish`), refuses private residue in the declared file set (`models/`, `.env`, `*.map`, `node_modules/`, key material), and refuses a package with no `files` whitelist. It runs as `prepack`, so `npm pack`/`npm publish` cannot skip it, and it writes human output to **stderr** because `npm pack --json` parses stdout. `web/` is reported as a warning, not refused: dropping the frontends from the tarball is a release decision, not a hygiene fix.
- **Review ownership (#611).** `.github/CODEOWNERS` names the security owner for the gates, the crypto/key paths, the evidence ledgers, the doors, the mesh identity modules, the harness (`packs/`, `tests/`) and the release pipeline. Process is a control only when it is enforced.
- Pins: `tests/package-posture.test.js` (6 - the gate refuses every bad shape and allows every legitimate one; the controls hold both ways).

## [0.8.6] - the trail that healed and told nobody

- **Round 54 (the alarm with no subscriber).** `lib/audit.js` salvages a torn ledger from its intact prefix and heals the file (round 21) - correct - but the healing left **no durable trace**. `audit:corrupt` and `audit:salvaged` were emitted to the event bus with **zero subscribers anywhere in the tree**, and the recovered chain verified clean, so a truncated trail was indistinguishable from an intact one afterwards. Measured: truncate `.audit.json`, read it, and `verify()` answered `{ valid: true }` while nothing anywhere named the tear.
- Fixed: a **tamper journal** (`<brain>/.audit-tamper.json`), append-only and hash-chained (`prev`/`hash`), records every tear next to the ledger it describes; `security:tamper` is emitted at `critical` severity; `verify()` now answers two different questions - `valid` ("do my rows match their digests") and `tampered` ("was this trail ever torn"); `healthCheck()` reports `degraded` while a tear is unacknowledged, and `acknowledgeTamper()` records the acknowledgement as another chained entry, so "we saw it" is evidence too. An unrecoverable tear records `recoverable: false` **before** it refuses, so the refusal leaves evidence instead of vanishing with the throw.
- Pins: `tests/audit-tamper-alarm.test.js` (6 - all six fail pre-fix) and the `vant-spine/audit-tamper-alarm` crashtest row (REFUSED; verified EXPLOITED pre-fix). `clear()` resets the journal with the ledger, since it already drops every row.

## [0.8.6] - the gate that could not report a hang

- **Round 27 (an unobservable bound).** `tests/ci-crashtest-gate.js` bounded the run root at `RUNROOT_TIMEOUT_MS = 15m` — the SAME number as the `crashtest` job's `timeout-minutes: 15` in the workflow. When the run root stopped answering, the job always died first, so the PR got a 15-minute red with **no verdict, no row list, and no evidence of where it stopped** (measured twice: shards 2 and 4, 2026-12-05). The bound is 10 minutes now (axolotl landed the same defect independently, with `killSignal: 'SIGKILL'` because a SIGTERM'd child that ignores the signal leaves `spawnSync` never returning — the merge keeps both halves), and a timeout is reported AS a timeout: `run root timed out after 10m — the last rows it reached are below`, carrying the tail of what the run root printed, so the next hang names its own row instead of costing an afternoon.
- The bound and the budget are now pinned as a RELATIONSHIP, not two constants: P8 reads `RUNROOT_TIMEOUT_MS` out of the gate and `timeout-minutes` out of the `crashtest` job and fails unless the gate's bound sits at least a minute inside the job's. Verified discriminating: at 15m/15m it fails with "a hang would kill the job before the gate can report".
- **Measured, not assumed.** Locally the run root can hang on shards 2 and 4 on BOTH trees (axolotl included) — a synchronous spin after the rows, ~80% CPU, zero active handles, which no `SIGUSR1` inspector can interrupt. That is an artifact of this sandbox (CI answers the same shards in 62-98s on `axolotl`), which is exactly why the receipt matters: the CI hang could not be reproduced here, so the gate has to be the instrument that names it.
- **Round 26 fold.** The merge with axolotl's `state-store` verdict-object refactor (`_refused`/`stateRefusals()`) keeps this branch's receipts by moving them into `_refused` itself — one insertion point, so every refusal reason is emitted on the bus (`state:persist:failed`, carrying the reason AND a code) and written to the audit ledger, not just the per-process registry.

## [0.8.6] - the collector that decoded every pipe chunk on its own

- **Round 24 (a multi-byte character split by the pipe).** `tests/_child.js spawnCollect` accumulated child output with `stdout += chunk`. Adding a Buffer to a string calls `toString()` on THAT chunk, and a pipe hands over 64KiB at a time - so any multi-byte character straddling a read is decoded twice, as two U+FFFD. The capture is then LONGER than the bytes the child wrote, which makes every byte-equality pin depend on where the output happens to end. Measured: `tests/release-notes-budget.test.js` B4 compares `--full`'s captured stdout with `--full-out`'s file; it passed on `axolotl` by alignment luck, and once `CHANGELOG.md` grew ~2k characters a `→` landed on the 64KiB boundary - `captured 378225 / file 378224`, exit 1. The collector now keeps the Buffers and decodes once. A 65538-byte single write (65535 `a` + one three-byte character) reproduces it deterministically, because the pipe cannot deliver it in one read.
- The same `out += d` shape lives inline in ~40 older suites (grep `+= d.toString()`); those only grep lines rather than compare bytes, so they are left alone - the shared harness is the one a byte-equality pin runs through.
- Pins: `tests/child-harness-decode.test.js` (4 - 3 fail pre-fix: a character split across three writes, one straddling the 64KiB read, and the stderr path; the ASCII control holds both ways).

## [0.8.6] - the refusal answered as a value (writeTo, and the state write with no receipt)

- **Round 26 (writeTo).** `brain.writeTo({ name }, key, data)` joined the brain NAME and the KEY straight into a path under `models/`. The storage layer refused a traversal, but `format.saveFile` answers `{ error }` instead of throwing (it is also a CLI/format helper), and `writeTo` handed that value back unchanged - so `await brain.writeTo(...)` RESOLVED on a refused write and the code was flattened to a message string. Every sibling entry point (`brain.write`, `storage.write`) throws. Fixed: the name and every key segment are validated as brain path segments (typed `VAF_PATH_BLOCKED`), and a `saveFile` error is re-raised as a typed `VantError` carrying the original code (`format.saveFile` now preserves it).
- **Round 26 (state-store).** `stateStore.persist()` / `persistMerged()` answered a boolean that ~10 of their ~30 consumers ignore (msg, forum, notices, trust, ledger, governance, era, genesis, bus-durable, trace), and a failure left only one `console.error` - invisible to any remote observer and absent from the audit ledger. `clear()` was worse: its catch body was `return false;` with no log at all. The verdicts stay (these functions never throw by contract), but a failure now leaves a receipt: `state:persist:failed` / `state:clear:failed` on the bus plus a `state:persist_failed` / `state:clear_failed` audit row, and a lock refusal is tagged `STATE_LOCK_UNAVAILABLE` with its reason.
- Pins: `tests/writeto-refusal.test.js` (6 - the traversal pins resolved a value pre-fix) and `tests/state-persist-receipt.test.js` (4 - three fail pre-fix). Both fail the REAL filesystem, not a mock. `lib/plates.js` was checked for the same class and is clean: it exports no write verb by design.
- **Test hygiene.** `tests/island-boundaries.test.js` registered its probe island unconditionally, and the island manifest lives at the BRAIN ROOT (`models/private/islands.json`), which the runner's per-suite scratch brain does not isolate - so the suite's second run met its own prior registration and died on `Island already exists`. Registration is now idempotent for the probe; the suite passes twice in a row.

## [0.8.6] - the save that did not land (memory reported a durability it never had)

- **Round 25 (the swallowed save).** `Memory._save()` ended in a bare `catch (e) { /* fail silently */ }`, so a write the brain refused (a locked brain, a read-only habitat, a filesystem refusal) vanished: `remember()` answered `{remembered: true}` and `clear()` answered `{cleared: true}` while the on-disk list was untouched. The row looked durable and the wipe looked done - and the next cold instance loaded the OLD list and wrote it back over whatever the caller believed. Fixed: `_save()` returns a verdict `{persisted, error?}` and emits `memory:persist:failed`; `remember()` reports `persisted` (plus `persistError` when it did not land), and `clear()`/`clearType()` report `persisted` too. Nothing throws - a refused persist is a verdict, not a crash.
- Pin: `tests/memory-persist-verdict.test.js` (6 - the failure is REAL, not mocked: a plain file is created where the memory directory must be, so every write beneath it fails with `ENOTDIR`; the two refused-write pins and the event-bus pin fail pre-fix).

## [0.8.6] - the write nobody could see (a stale read cache destroyed memory rows)

- **Round 25 (the memory row that vanished).** `lib/brain.js` caches every successful load for 60s, and the cache was wrong in two ways: `brain.write()` never invalidated the entry it replaced (so the next load in the same process answered the PRE-write content), and the entry was keyed by the file name alone, so a dual-mode fallback hit (the stack or the public brain) was cached as if it were the active brain's own content. A cold reader then loaded the stale list, appended its own row, and saved - **destroying the row the previous writer had just persisted** while `remember()` answered `{remembered: true}`. Reproduced outside the suite: a fresh brain, two `Memory` instances, one row silently gone. Fixed: entries are keyed by `<brain>/<name>`, `invalidateCache()` drops the name under every brain (existing bare-name callers still work), and a completed write drops its own key (bare and `.md`) plus the corpus cache.
- Receipt: `tests/memory.test.js` "a fresh Memory loads the persisted history instead of overwriting it" was failing on a started tree (a stack row seeded the stale entry) and green on a pristine one - the wall's verdict depended on the operator's brain. Both are green now.
- Pin: `tests/brain-cache-write-invalidation.test.js` (6 - three fail pre-fix: the stale read after a write, the brain-less cache key, and the end-to-end cold-instance data loss; the cache-hit and cache-disabled controls hold both ways).

## [0.8.6] - the log level nobody read

- **Round 25 (a declared knob with no reader).** `lib/config.js` declares `VANT_LOG_LEVEL` in the env map AND `log.level` in the settings table, and exports `logLevel()` - and nothing ever called it. `lib/audit.js` (the logger) held `_logLevel = 'info'` and only `setLevel()` could move it, so an operator who set `VANT_LOG_LEVEL=debug` (or `vant config set log.level debug`) got exactly the same silence, and `VANT_LOG_LEVEL=error` still printed `[INFO]` lines. The logger now resolves its level from config on first use (config requires audit, so the require is lazy, with a recursion guard); `setLevel()` still wins, and an unrecognized value falls back to `info` instead of silencing the log. `logLevel()` also consults the persisted flag first and validates its answer, like every other knob.
- Pin: `tests/config-log-level.test.js` (6 - three fail pre-fix: the debug pass-through, the error-level silence, and the bogus-value validation; the default, setLevel and bogus-fallback controls hold both ways).

## [0.8.6] - a client's bad bytes answered as a server fault

- **Round 25 (the webhook intake).** The door is UNAUTHENTICATED and read its body with a bare `JSON.parse` inside the handler's generic `try/catch`, so a POST that was not JSON answered **500** carrying the parser's own text (`Expected property name or '}' in JSON at position 1`): a client error reported as a server fault, and the same catch echoed `e.message` for every other failure - the internals of a failed request handed to a stranger. A malformed body is now a **400** with a fixed message, and the 500 path answers a fixed message while the log keeps the detail. The request base was also derived from the `port` ARGUMENT (`new URL(req.url, 'http://localhost:' + port)`), so the natural object call `startServer({ port: 0 })` produced an invalid base and the throw landed BEFORE the try block - every request became an uncaught exception instead of a served refusal. Only the pathname is read, so the base is a constant now.
- **Round 25 (`stego.parseBootstrap`).** Same module, same law, different function: `decodeSvg` documents "a decoder answers; it never throws on a hostile document", but `parseBootstrap('not-json')` threw a raw `SyntaxError` out of the decoder. It answers `null` for a corrupt document now. A wrong PASSWORD still throws from `decrypt` - that is a caller error, not a bad document, and an existing pin owns it.
- Pin: `tests/webhook-body-verdict.test.js` (6 - five fail pre-fix: the 400 verdicts, the echoed message, the port-derived base and the throwing parser; the real-bootstrap control holds both ways).

## [0.8.6] - the refusal that exited 0

- **Round 25 (a refusal the shell reads as success).** Ten operator doors answer an unknown verb with `Unknown action: <x>` and a pointer to `--help`. Two of them (`vant registry`, `vant backup`) exit 2; the other eight - `brain-registry`, `branch`, `consciousness`, `memory`, `recursion`, `webhooks`, `zen`, `node-registry` - printed the refusal and fell off the end of the file, so the process exited **0**. A script that typed the verb wrong read SUCCESS. The same shape sat in `vant bump`: a bare call printed `(no changes made - an explicit bump type is required)` and exited 0. All nine now exit 2, the convention the two correct doors already used. Measured across all 137 bins with a bogus verb: 8 answered 0 before, 0 after.
- **Round 25 (the clean cron door answered a question nobody asked).** `vant clean --setup-cron` and `--remove-cron` each carried their own name list and the lists had drifted: setup scheduled `daily-tmp-clean`, removal cancelled `weekly-tmp-clean` - an id that never exists. So `--remove-cron` printed `[REMOVE] weekly-tmp-clean` and `✓ Done` while the tmp job it was asked to remove stayed scheduled. Two more verdict lies in the same blocks: `cron.cancel(id)` answers a BOOLEAN and does not throw for an absent id, so the `try/catch` was aimed at the wrong signal (a real error printed `[SKIP]`, a no-op printed `[REMOVE]`); and a job that failed to schedule printed `[ERROR]` followed by `✓ Done`, exit 0. One shared `CLEAN_CRON_JOBS` list now feeds both doors, removal's verdict is the boolean, and a failed setup exits 1 with a count.
- Pins: `tests/cli-refusal-exit.test.js` (32 - 16 fail pre-fix across the eight doors, the flag path and the bare bump; the documented-verb controls hold both ways) and `tests/clean-cron-verdict.test.js` (5 - 4 fail pre-fix, including a forced `cron.schedule` throw that must exit 1).

## [0.8.6] - the migration that reported its own success as a failure

- **Round 23 (the verify read the wrong brain).** `vant migrate --brain-name <name>` imports into the named brain, then verifies the import through `lib/brain.js`. `brain.js` resolves an ambient `VANT_BRAIN` **ahead of** any `switchBrain`, so with `VANT_BRAIN` set the verify read the pinned brain instead: corpus empty, `verified:false`, and a migration that had moved all nine files correctly printed `❌ Migration ran but could not verify the imported brain`, exited 1, and **withheld the layout marker** - so `vant onboard status` still reported `LEGACY / pending migrations (2)` on a fully migrated install, and the operator is told their content may be lost. The verify now pins its read to the brain the step just imported into and restores the previous env afterwards. Measured on the fixture: `verified:false` + exit 1 + `LEGACY` before; `verified:true`, `marker.write wrote:true`, `Layout at v3`, `Install state: CURRENT` after.
- Pins: the existing `tests/migrate-onboard-journey.test.js` "explicit --brain-name beats VANT_BRAIN (flag wins)" pin (14/14 now; it failed on a clean `axolotl`).

## [0.8.6] - the suite that printed "0 failed" and exited 1

- **Round 22 (two verdicts that disagreed).** `bin/build-test.js` runs `require('./health')` as one of its checks. That require executes the whole health CLI in-process: it prints a report and sets `process.exitCode` when a check fails. The test only caught a throw, so the run printed `Results: 15 passed, 0 failed` and **exited 1** - a caller (CI, the CLI census, a human) had no way to tell which check broke, and the census classified the run by its exit code alone. The health check now records the exit-code change as its own failure, so the summary and the exit code always agree (`14 passed, 1 failed`, `✗ health.js runs: health reported a failing check (exit 1)`).
  - The companion defect was in the gate that watches it: `tests/cli-dead-gate.test.js`'s "a fresh sandbox still runs the read-only CLIs" control graded `build-test`/`health` by exit code against the operator's brain, so a diverged integrity anchor or a brain with no public half read as a capability-gate failure. The control now owns a seeded two-sided scratch brain, which makes exit 0 a property of the gate again.
- Pins: `tests/build-test-verdict.test.js` (5 - 3 fail pre-fix: the counted failure, the named failure, and the exit-code/summary agreement; the two controls hold both ways).

## [0.8.6] - the snapshot that could not see a same-size rewrite

- **Round 21 (a fingerprint made of metadata).** `scripts/cli-census.js snapshotTree()` signed every file with `mtimeMs + ':' + size`. The census takes that picture before and after a run to prove a bin did not scribble on the checkout, and a stat-only signature is blind to exactly the write it is meant to catch: a same-length rewrite inside one clock tick. Measured: `snapshotTree` on a file holding `one` and then `two` reported no change at all, which is also why `tests/cli-census.test.js`'s own snapshot pin failed intermittently. The signature is now a content digest (`size:sha1[:16]`), which costs ~50ms for the whole 5.4MB `models/` tree and removes the mirror-image false positive too: a bare `touch` with identical bytes no longer reports a change.
- Pins: two new pins in `tests/cli-census.test.js` (a same-size rewrite IS a change; a `touch` with identical content is NOT) - the first fails pre-fix, the second fails pre-fix in the other direction.

## [0.8.6] - the secret the encoder wrote in plaintext

- **Round 19 (the two halves of one policy).** `lib/stego.js decodeSvg()` refuses a plaintext payload outright ("encrypted data required"), but `encodeSvg()` and `encodeToBuffer()` still carried an `if (password) encrypt else plaintext` branch. With no password - exactly the shape `canvas.embed(name, secret)` reaches - the encoder wrote the secret as base64 into the carrier: readable by anyone who opens the file, and unreadable by this module's own decoder, so the caller lost the secret while getting a success verdict. Both encoders now require a non-empty string password and a string message/carrier (typed `VAF_REQUIRED_FIELD` / `VAF_INPUT_INVALID`), so no plaintext payload can be written.
  - A carrier with no `</svg>` close tag (a self-closing `<svg/>`) took the embed `replace` on the chin: the call returned a document with no payload and no complaint. It now refuses, because a secret that is silently dropped is worse than a loud failure.
  - `decodeSvg(12345)` / `decodeSvg(null)` threw a raw `TypeError` (`svgContent.match is not a function`) and `decodeFromBuffer(5)` threw out of `toString`; a decoder answers, it never throws. Both answer `null` for a hostile input.
- Pins: `tests/stego-encoder-policy.test.js` (9 - 7 fail pre-fix, including a pin that names the plaintext secret in the pre-fix document).

## [0.8.6] - the secret on the wrong side of the brain

- **Round 18 (defaults that disagree).** `save()` / `load()` / `list()` all default to the brain's private tree, but `embed()` / `reveal()` / `unwrap()` defaulted to `public: true`. Two costs: the documented flow (`save` -> `embed` -> `reveal`) failed at step two with `STORAGE_NOT_FOUND` because `embed` looked for art on the public side; and a secret embedded with default options was written into the public half, the tree meant for demos and sharing. All three now default to the private side, matching the rest of the module.
  - `unwrap()` returned `{ chain: [] }` for art it could not decode - the same shape as "this art carries no chain", so a caller could not tell a refusal from an empty result. It now names the stop: `reason: 'not_found' | 'undecodable' | 'no_bootstrap' | 'max_depth'` plus `stoppedAt`.
- Pins: `tests/canvas-secret-sides.test.js` (6 - 4 fail pre-fix; the `p_`-convention and explicit-public controls hold both ways).

## [0.8.6] - art in the stone directory

- **Round 17 (the public canvas half was the horcrux directory).** `getCanvasPath(true)` resolved to `<public>/boot`: the directory that holds the encrypted brain stones (tracked in the repo, hidden from search by `.ignore`, and scanned by boot for `-p_<password>.svg`). So `canvas.share()` / `save({public:true})` / `embed()` wrote user art into the shipped template, `list({public:true})` reported the brain's own backups as artwork, and art named like a stone became a boot decrypt candidate. The public half now has its own `canvas/` directory; `boot/` stays read-only stones.
- Pins: `tests/canvas-public-path.test.js` (4 - 3 fail pre-fix; the stone-discovery control holds both ways).

## [0.8.6] - the share that never settled

- **Round 16 (locked twice, and three verbs that printed a Promise).**
  - `lib/canvas.js share()` called `save()` from INSIDE its own `_withLock` body. `save()` queues on the same in-process mutex behind the task that is waiting for it, so the returned promise **never settled**: a caller hung forever, the CLI exited 0 with no output, and the typed "Nothing painted" refusal was never delivered. `_share` now calls the unlocked `_save` body.
  - `bin/canvas.js` called the async `paintSpiral`/`share` without awaiting (round 15's class, one door out): `vant canvas spiral` printed `Promise { <pending> }` and exited before the paint landed, `vant canvas share` printed nothing at all, and `vant canvas svg <name>` dropped its documented positional because `toSVG()` takes options. The CLI is async end to end: `spiral` paints, saves and prints its SVG, `svg <name>` reads the saved artifact back (and refuses a missing one), `share` reports its verdict and exits 1 on a typed refusal.
  - `lib/canvas.js toMarkdown()` dereferenced the null canvas state and threw `TypeError: Cannot read properties of null (reading 'theme')`, while `toSVG()` answers an empty document for the same case. It now answers a document (`Themes: none`, `Tiles: 0`).
- Pins: `tests/canvas-share-deadlock.test.js` (9 - 8 fail pre-fix; the empty-`<svg></svg>` control holds both ways).

## [0.8.6] - the async call nobody awaited, in lib/

- **Round 15 (the same shape as round 14, one layer down).** Round 14 fixed `bin/islands-boot.js`; the identical defect lived in the library, where a pending Promise is truthy and serializes to `{}`:
  - `lib/boot.js boot()`/`main()` threw **`toHydrate is not iterable` on every call** (`islands.autoHydrate`/`hydrate` are async) - the documented runtime boot path was dead. `getManifest()` also promised an `Object` while returning a Promise.
  - `lib/branch.js push()` refused its own documented default (`branch too short: min 1`, because it validated the empty placeholder) and, past that, pushed the literal ref **`[object Promise]`** (`currentBranch` is async). `commit()` logged `Committed on [object Promise]`.
  - `lib/update.js getStackUpdateStatus()` and `lib/skills.js getStackSkills()` stored a Promise per brain, so every per-brain entry serialized to `{}`.
  - `lib/vant.js initAgent()` fire-and-forget `autoHydrate` while the debug log claimed "Auto-hydrated". Every call is awaited, `push()` resolves its target before validating it, and the two stack aggregates are async (their only in-tree consumer was the update suite, now awaited).
- Pins: `tests/async-called-sync.test.js` (6 - 5 fail pre-fix, including a tree-wide class scan that flags any unawaited `islands.autoHydrate/hydrate/getManifest`, `currentBranch` or `checkForUpdate` call).

## [0.8.6] - the CLI where every verdict said success

- **Round 14 (unawaited async + a success label on every refusal).** `bin/islands-boot.js` reported every outcome as a success:
  - `--list` died on `Object.entries(manifest.islands)` because `islands.getManifest()` is **async** and was called synchronously (raw `Cannot convert undefined or null to object`, exit 0);
  - `--island <name>` died on `toHydrate.join` for the same reason (`autoHydrate` is async), and the per-island loop logged `hydrated` for every name because a pending Promise is truthy;
  - `--create`/`--delete`/`--enable`/`--disable` printed the refusal text *behind a success label* (`Created: Island already exists: identity`) and exited 0;
  - the top-level `.catch` logged and left exit 0. Every async call is now awaited, every refusal names itself on stderr with exit 1, and `--island` reports hydrate success instead of a file list `hydrate()` never returned.
- Pins: `tests/islands-boot-verdicts.test.js` (8 - all 8 fail pre-fix).

## [0.8.6] - the argument the CLI dropped, and the refusal that exited 0

- **Round 13a (silently ignored flags).** `bin/watch.js` parsed `process.argv.slice(3)`. The dispatcher spawns `[script, ...argv.slice(3)]`, so a child's first *user* argument is `argv[2]` - parsing from `argv[3]` dropped it. Measured: `vant watch --interval 999` printed "Watching for changes every 60 seconds", and `vant watch --daemon` never wrote its pid file (the daemon flag never reached the parser). `bin/summary.js` fixed exactly this shape in pass 93; watch kept the bug. It now parses `slice(2)` and skips a leading `watch` token, so the direct, subcommand and dispatcher shapes all work.
- **Round 13b (a refusal that exited 0).** The global `unhandledRejection` handler in `lib/vant.js` logged `[WARN] Unhandled Rejection` and left the exit status alone, so a process whose only work was a refused write reported success: `vant boot` under a locked sandbox printed `ECAP: write not allowed` and **exited 0**. A non-benign rejection now sets `process.exitCode = 1`; a benign peer death (EPIPE / ECONNRESET / ECONNABORTED, the same classifier `uncaughtException` already uses) keeps its status.
- Pins: `tests/cli-arg-shapes.test.js` (5 - 3 fail pre-fix; the two controls hold both ways by design).

## [0.8.6] - the gate that was never called

- **Round 12 (dead enforcement).** Nine bin CLIs declared a capability gate and never invoked it: `build-test`, `health`, `load`, `node`, `setup`, `stego` called **neither** `_checkRead` nor `_checkWrite`, and `boot`/`watch` called only the read one while still writing. Round 11 made those gates look canonical, so the source read like enforcement while every path ran unguarded. Each now calls its gate where the work happens (`setup` gates before the interactive wizard rather than after it, so a locked host refuses at once instead of after the operator types a whole config); `sync`'s local write gate was removed because that file has no write path of its own (`lib/sync` gates internally). Pins: `tests/cli-dead-gate.test.js` (10 - 7 fail pre-fix: the structural scan names all 15 dead definitions, and each ungated CLI exits 0 under a fully locked sandbox).

## [0.8.6] - the gate that refused the first run

- **Round 11 (first-run deadlock).** Twelve bin CLIs (`audit`, `boot`, `build-test`, `bump`, `health`, `load`, `lock`, `node`, `setup`, `stego`, `sync`, `watch`) each carried an inline copy of the capability probe `if (sandbox && !sandbox.canWrite()) throw new Error("Write required")`. `DEFAULT_CAPABILITIES.canWrite` is **false**, so on a default install every one of them threw an **uncaught** error before doing anything: `vant audit --out report.md` printed `Error: Write required` with a stack trace and exited 1. `lib/gate.js` already encodes the right policy (an untouched sandbox is allow-with-warning, an explicitly configured one is enforced) and `bin/succession.js` / `bin/snapshot.js` had already special-cased it - the other twelve now route through `gate.requireCapability`, so a fresh install works and a locked-down host still refuses with a typed `CAPABILITY_NOT_ALLOWED`. Pins: `tests/cli-first-run-gate.test.js` (3, all fail pre-fix - fresh write succeeds, a locked sandbox still refuses and writes nothing, and a structural scan finds no remaining static-verdict probe).

## [0.8.6] - the world lane waits for the world

`world.turn()` observed and then acted. A world that streams its content says so -- synmergia publishes `ready:false` while it dresses and offers `world_ready` as a predicate -- but vant never asked, so a brain could act into a half-built world, read "gone or disabled", and blame itself.

### Changed

- **The eyes are pinned.** W11 looks once through `world_see`: the descriptor comes back exactly as the door wrote it, `/see` is hit once, and a look spends no act and moves no cursor. W11b is a blind door's honest refusal with no invented pixels. Both fail against a handler that fabricates a frame (proven by mutation).

- **A turn waits before it spends an act.** `observe()`'s `ready:false` now means `waitFor({ world_ready: true })` (budget `readyMs`, default 15 s) before the act path; a world that never dresses is an honest `{ kind: 'observe', ok: false }` refusal naming the timeout, and no act is spent. A door that does not publish `ready` is an older door and is taken at its word -- no wait is invented for it.
- **The verdict is visible.** `status()` carries `ready` (the last observe) and `waited` (turns that waited for the world), so `world_status` tells a caller what the brain actually saw.
- **The ring resume is pinned.** W10 replays a ring carrying `entity_entered_zone` / `entity_left_zone` from the cursor: delivered once, a resume from the recorded cursor re-delivers nothing, only frames past the cursor arrive, and a reply without a `frame` never rewinds the cursor (W10b).

Pins: `tests/world-lane.test.js` W9 / W9b / W9c / W10 / W10b (14/14).
## [0.8.6] - a prefix is not a boundary, and an unknown verb is not a success

- **Round 9 (write escape + fail-open validator).** `lib/geometry/index.js initStorage(basePath)` gated on `basePath.startsWith(brainPath)` and handed the raw string to the store. A `startsWith` is not a boundary: `models/private/vant/../escape` created `models/private/escape`, and the sibling `models/private/vant-evil` was accepted as "under the brain". It now resolves the path and requires equality or a separator-terminated child. `lib/backup.js _validateWatchdogDestination` listed sensitive prefixes WITH a trailing slash, so the directory itself passed - a watchdog destination of bare `/etc` (or `/root`, `/usr`, `/var`) answered `{ ok: true }` from the function whose header says "failing closed". Boundary-aware now. Pins: `tests/prefix-boundary.test.js` (8; 4 fail pre-fix, 4 are controls).
- **Round 10 (exit codes).** `vant snapshot <typo>` used to TAKE a snapshot for the stray positional (a flag-only CLI that ignores what it does not parse) - it now refuses with a usage error and exit 2. `vant islands --status` turned out to be unimplemented - `bin/test-all.js` graded it as passing because the usage text contains the word "Islands" and the old default branch exited 0 (a smoke test that grades help output). It now reports `Islands: N available, M hydrated`; the wrong-exit-code fix below is what exposed it. Seven dispatchers printed their help and fell out of the switch, so `vant <cmd> typo` exited **0** - `vant config typo && deploy` proceeded on a command that never ran. `bin/era.js` and `bin/export.js` already answered `process.exit(2)` (the documented convention: 0 ok, 1 typed lib error, 2 usage); `config`, `islands`, `teams`, `stego`, `backup`, `prune` and `traveler` now match, while bare `<cmd>` and `--help` still exit 0. Pins: `tests/cli-unknown-subcommand.test.js` (10, driving the real CLI as a child so the exit code is the subject).

## [0.8.6] - zero is a value (the caps a `||` default loosened)

Every knob in this batch exists to TIGHTEN a posture, and `options.cap || default` answered the permissive default exactly when an operator asked for the strictest setting. Round 394 fixed this shape for `escrow.defaultBudget`; the rest of the family stayed.

- `lib/num.js` `numOr(value, dflt)` - the default applies only to undefined / null / '' / non-numeric; a declared `0` holds. Wired into `lib/sandbox.js` (budget, readQuota, writeQuota, maxConcurrent, failureThreshold, successThreshold, the island cap, and `isolate()`'s four inherited caps), `lib/qos.js` (throttle limit/window), `lib/escrow.js` (defaultQuota, circuitThreshold), `lib/auth.js` (maxAttempts), `lib/api.js` (maxAuthFailures), `lib/server.js` (requestLimit, maxRequestCost).
- Measured before the fix: `new Sandbox({ budget: 0 })` ran with **10000**, a zero read quota became **100**, `maxAuthFailures: 0` locked nothing until the **fifth** bad key, `new Throttler({ limit: 0 })` admitted **10** calls, and `isolate({ budget: 0 })` handed an untrusted sub-sandbox **100**.
- The boolean twin: `lib/error.js` `logErrors: options.logErrors || true` is ALWAYS true, so `{ logErrors: false }` could never turn logging off. Now `!== false` (`showErrors` normalized to `=== true`).
- Documentation truth: `lib/vaf.js` claimed its `MAX_*` keys are "overridden via config.ini or environment variables" - neither is true (`config.js` never parses config.ini, and the bare names are read through `config.get('<KEY>')`). `bin/init.js` / `bin/setup.js` now say in the generated config.ini that only `GITHUB_REPO` (bin/sync.js) and `VANT_VERSION`/`MODEL_PATH` (bin/load.sh) are read from that file, and the rest are `vant config set` keys.
- Pins: `tests/zero-is-a-value.test.js` (12) - **10 fail against the pre-fix tree**; the two controls (unset keeps defaults, non-numeric falls back) hold both ways.

## [0.8.6] - the inventory that did not know its own module's knobs

`ENV_REGISTRY` powers `vant config list env` and the typo detector (`unknownEnvVars`, surfaced by `vant health` and `vant config list`). It was a hand-maintained list that had drifted from what the code reads.

- **22 vars `lib/config.js` itself declares and reads were unregistered** - the whole `recursion` family (round 6 made it live), the escrow runaway caps, `escrow.persistBudgets`, `webhook.corsOrigins` (round 4b's CORS allowlist), the webhook replay ledger and TTL, `VANT_CONFIG`, `VANT_TEST`. So `vant config list env` omitted knobs an operator can set, and setting one correctly answered **"unknown VANT_* var (typo)"**. Registered, with the type and fallback each reader uses.
- **50 more are dialed directly by their owning domain module** (`lib/sudo.js`, `lib/storage/file.js`, `lib/secret.js`, ...). Registering those would promise a `config set` write path they do not read, so they are declared in `PER_DOMAIN_ENV` (env name -> owning module) instead: known, and still not settable. `unknownEnvVars` now consults it, so a correctly-spelled domain knob is no longer reported as a typo while a genuine typo (`VANT_SUDO_RATE_MAXX`) still is.
- `config.example.ini` gained the depth-limit, escrow-runaway, webhook-intake and runtime blocks the registry now advertises (the existing "every non-secret registry var is documented" gate demanded it, which is the honesty loop working).
- Pins: `tests/env-inventory-truth.test.js` (7) - six fail against the pre-fix tree; the seventh is the control (a genuine typo is still flagged). The gate is bidirectional: every direct read must be registered or declared, and every declared entry must still be read somewhere, so the list cannot rot in either direction.
## [0.8.6] - every child names its deadline

115 suites import `child_process`. Six shared the bounded helper; the rest trusted themselves. A suite that spawns without a bound can hang the wall until the harness kills it 120s later, with no name attached - the same shape that made `child exit null` cost hours twice.

- **`tests/child-bounds.test.js`**: a census that reads the tree and fails when a suite grows an unbounded child. A file passes when it requires `./_child`, passes a numeric `timeout`/`timeoutMs`, sets a killer timer, or carries a documented `child-bounds: long-lived by design` marker (2 such children: the epipe child that *is* its suite, and the MCP servers a live-fire suite SIGTERMs itself).
- **23 files bounded**: `timeout: 30000` on the sync calls, a `SIGKILL` killer plus `clearTimeout` on the async ones, and `clearTimeout` in every close handler.
- The census pins itself against a fixture (an unbounded spawn must be caught, a bounded one must not), so it cannot pass by reading the wrong tree.

## [0.8.6] - the merge queue an agent can actually read

Two agent sessions worked `axolotl` on 2026-12-03. Each merge turned the other's PR `dirty`, and one PR re-did work that had already landed. GitHub shows a PR's own state; it does not show the order, and it does not show two PRs touching the same files.

- **`scripts/pr-queue.js`** (`npm run queue`): the open queue against a base with each PR's check rollup and state, the ORDER to merge (ready -> running -> needs-rebase -> red, drafts last, oldest first within a rank), and an overlap matrix naming the files two open PRs share - so a rebase is expected instead of discovered. `--base=`, `--json`.
- Exit 0 when something is mergeable now, 1 when nothing is, 3 when the API is unreachable - so a session-start ritual can ask it a question and get a verdict.
- Pins: `tests/pr-queue.test.js` (10) - the check rollup vetoes a clean tree, drafts sort last, overlap names the shared paths, and one read-only live read.

## [0.8.6] - the options the tools advertised and never read

Round 4 walked the CLI flag doors. This round walks the same shape one level in: an MCP tool schema (or a lib option object) names a parameter that no line of code reads, so the caller's request is accepted and silently dropped.

- **`auth_require` ignored `permission`.** The handler destructured it as `_permission` and never read it, so any valid token answered `allowed:true` whatever permission was asked for - a tool named "require auth for operation" that checked the operation not at all. Worse in the other direction: a guest (`vguest_`) token, the one credential class this tree grades per permission, was refused as an invalid token. The handler now asks `auth.checkPermission`, which ENFORCES for guest keys and answers `permissionEnforced:false` with the documented note for the shared-key era instead of implying a check that did not happen.
- **`cron_schedule` advertised `enabled` and dropped it**, and `lib/cron.js schedule()` hardcoded `enabled:true` - so `scheduleCompute`/`scheduleEmbed` (which both pass the flag through) and every MCP caller got a live task when they asked for a paused one. `enabled` is now honoured at schedule time, `enable(id, false)` stops the clock instead of only flipping a flag the timer never read, and `cancel()` shares the same timer-clear path.
- Pins: `tests/advertised-option-truth.test.js` (8) - seven fail against the pre-fix tree; the eighth (an invalid token is still refused) is the control.
## [0.8.6] - the smoke watchdog had no headroom

`tests/ci.js` runs every `bin/` smoke test under a 5s watchdog: a binary still alive at the deadline passes only if it is a known server, otherwise the harness calls it hung. `bin/qc.js` is a nine-check battery, each check a **fresh process**, and it measured 4.3s on an idle machine - 87% of the budget before any CI load. So `smoke:qc` failed on a shard runner ("hung past 5000ms watchdog") while every other smoke binary finished under 500ms.

- `BIN_BUDGETS` now carries `qc: 30000` (the budget `test-all` already had). A hang is infinite, so a generous budget still catches one; a 5s budget on a 4.3s battery catches only luck.
- Pins: `tests/ci-bin-budget.test.js` (3) - the configured budget must be at least 3x the binary's measured wall time, a fast binary must still fit the default (no blanket inflation), and the budget map stays small and named.
## [0.8.6] - the depth limits that never left the config table

`lib/config.js` declares a `recursion` section (a `maxDepth` plus nine per-operation caps), plus `event.maxEmitDepth` and `agents.maxDelegateDepth`, and `config.example.ini` documents them. `lib/recursion.js getMaxDepth()` answered its hardcoded 10 whatever was declared - the body was `return defaultDepth;` behind a comment about the config-load cycle - so `VANT_RECURSION_MAX_DEPTH=2` changed nothing. `msg.maxPublishDepth` was worse: in the registry and in the ini, read by no code at all.

- The cycle the old comment names is real (audit -> event -> guard.check -> config.load -> `_checkRead` -> event), so the fix is an **injection**, not a require: `config.load()` pushes the declared limits into the guard via `recursion.setLimits()`, and the guard still never loads config. Per-operation rows win over `maxDepth` for their own family; `event.maxEmitDepth` / `agents.maxDelegateDepth` win only when the operator actually set them, so their defaults cannot shadow a `recursion.emit` the operator chose.
- `msg.publish()` passes `msg.maxPublishDepth` as the override the guard already accepted, so the more specific knob wins over the family default.
- A declared `0` is a freeze (refuse the first call), consistent with the escrow budget rule. `null` is NOT zero: `Number(null) === 0`, and an unset row that coerced would block every operation at depth 0.
- Pins: `tests/depth-limit-truth.test.js` (9) - eight fail against the pre-fix tree; the ninth is the control (a self-republishing handler still passes at the declared default).

## [0.8.6] - the shard lanes stop paying for a gate they do not run

Every shard job seeded its tree with `node tests/ci.js` - the whole smoke batch - because the wall's fresh-install pins read on-disk state a booted tree has. The seed was a side effect of a gate; the gate was not why the step existed.

- **`ci.js --seed`** runs only the bins that CREATE that state, measured 2026-12-03 by running each bin in a clean tree and recording what it wrote: `boot`, `build-test`, `clean`, `docs`, `docs-build`, `init`, `islands-boot`, `migrate`, `prune`, `qc`, `snapshot`. 3.9s against the batch's 19.5s. A name that no longer exists in `bin/` is a hard failure, so the list cannot rot silently.
- **The lanes that gate keep the full batch.** `ci` (node 22), `ceiling` (node 24) and `floor` (the oldest node) still smoke every bin on every push; only `sweep` and `ceiling-wall` - lanes whose job is the suite wall - seed with `--seed`.
- **Validated by a seed-only wall, not by reasoning.** A clean copy with a real `.git` and nothing else, seeded with `--seed`, runs the wall 285/286; the one failure reads `models/public/vant/identity.md`, which the copy's tar excluded, and it fails identically under the full batch.

Pins: `tests/ci-seed.test.js` (4) - the seed runs the listed bins and nothing else, leaves the state the wall reads, every listed name exists, and the workflow keeps `--seed` in the shard lanes while `ci`/`ceiling`/`floor` keep the full batch.
## [0.8.6] - the flags the help screens promised

Four operator doors documented a flag no line of code read. All four failed SAFE (they refused or printed usage), so nothing was corrupted - but a documented surface that does not work is the same class as a knob with no reader.

- **`vant bump` ignored its own type flags.** The module header documents `[-p|--patch|-m|--minor|-M|--major]`, while the parser only accepted a POSITIONAL type: every documented flag form answered "an explicit bump type is required". The flags are now aliases for the positional form, `--yes` still gates the write, and the usage line names both.
- **`vant rate -s` printed the usage screen.** `cmd = args[0]` sent the documented `-s/--status` to the `default` branch. The flag now reads the status.
- **`vant carrier encode --out` wrote nothing.** The header documents `encode <lane> [--out frame]`; the flag was read nowhere. `--out <path>` now writes the lane's artifact (stone/svg/nsc9/text, or the json packet) under the same `canWrite` gate `plate` uses, reports the path on stderr, and leaves stdout as the JSON envelope. A pathless `--out` and `--out` on `decode` refuse.
- **`bin/branch-manager.js` carried a dead declaration.** `const opts = process.argv.slice(3)` was assigned and never read; removed.

Pins: `tests/cli-flag-truth.test.js` (11; eight fail against the pre-fix tree, including a structural scan that keeps any `bin/` file from declaring an argv slice it never reads).

## [0.8.6] - the store the operator writes is the one the runtime reads

`vant config set` printed `✓ Set k v (persisted to <brain>)` and wrote the file. Nothing read it.

- **`config set` was decorative.** `get()` consulted the persisted brain config only when the caller passed `{ brain }`, and no runtime reader passes it - so every `vant config set` was invisible to the code it was meant to configure (`get()` fell straight through to the env/literal defaults). `get()` now resolves flag -> exported env var -> persisted brain config -> defaults -> domain getter. An env var the operator actually exported still wins; an unset one gets no vote.
- **The persisted value ignored the declared type.** `config set prune.staleDays 1` stored the STRING `"1"`. `setConfig` now coerces to the registry's declared type (`number`, `bool`) before writing, and `get()` coerces on the way out so values written by older builds read back typed.
- **The prune safety flag was inverted.** `bin/prune.js` dispatched `runPrune(args.slice(1))` - dropping the very flag the handler then looked for - so the documented `vant prune --force` was a dry run, while `vant prune --dry-run --force` was a REAL prune. Handlers now receive the full argv, and `--dry-run` always wins.
- **`--stale-days=` never parsed.** A fixed slice offset turned `--stale-days=30` into `'=30'` -> `NaN` -> silently the 90-day default; `-D=` (the daemon short flag) was read as a stale-days value. One `_numArg()` helper now parses `--name=value` everywhere, and the documented short flags (`-d`, `-f`, `-l`, `-s`, `-D`) dispatch instead of printing help.
- **Zero is a value (again).** `staleDays || DEFAULT_STALE_DAYS` turned a zero threshold into 90 days in both `prune()` and `listPrunable()` - the pass-394 escrow class.
- **`prune.autoClean` now reaches a branch.** It was declared in the registry and read by nothing; it is now the operator's "clean without asking" consent for a plain run (default off keeps today's preview).
- **`prune:completed` reported keys that do not exist.** The event carried `removed`/`retained`, but the stats object has `staleRemoved`/`fluffRemoved`/`kept`, so every subscriber got `undefined`. It now reports the real numbers.

Pins: `tests/config-set-read-path.test.js` (6; three fail against the pre-fix tree) and `tests/prune-cli.test.js` (8; seven fail against the pre-fix tree, the `--stale-days=3650` control holds both ways).
## [0.8.6] - the flywheel turns again

The kernel PRD's aliveness frame (`labs/prd-kernel.md` section 5a) was declared, not wired. `Nature.tick()` had zero callers, so momentum only accumulated and no spark ever fired; `start()` emitted an event and started nothing; `save()`/`restore()` had no callers, so "persists momentum between sessions" was false; `backup` minted a SECOND Nature whose threshold and decay could never tick; and the multibrain config family wrote a Map that died with the process. Both spark consumers - boot's dream consolidation and the scheduler's entropy backup - were unreachable.

- **A real clock.** `start()` runs an unref'd tick loop (`nature.tickIntervalMs`, default 60s); `stop()` ends it, and a beat already queued at stop no longer decays anything.
- **A correct spark.** The old condition fired on any decayed value under the threshold, so an uncharged flywheel sparked. The engine now arms on charge (`momentum >= threshold`), fires exactly once on the tick that decays back through it, then resets. `threshold: 0` is a value, not a missing option.
- **Momentum outlives the session.** Boot restores the `_flywheel` row from brain memory and starts the clock; a spark persists the new state.
- **One flywheel per process.** The backup scheduler only listens on the shared bus (`nature:spark` -> entropy backup); its phantom `entropyThreshold`/`entropyDecay` knobs are gone, and `addChaos()` spins the shared instance.
- **Cosmic timing is honest.** With `entropy.cosmic` ON, the clock samples the walled connector once per connector ttl; the sample adds chaos AND scales the decay, so the spark moment cannot be predicted from the threshold. OFF (the default) does no network I/O.
- **Knobs are real.** `nature.threshold` / `nature.decay` / `nature.tickIntervalMs` are declared (`VANT_NATURE_*`) and resolve flag -> env -> persisted brain config -> default, so `vant config set` actually moves the engine.
- **The surface tells the truth.** `vant nature status` reports momentum, threshold, charge, last spark, chaos and the cosmic posture (it used to print boot status); `vant nature config` prints the four frame keys instead of `config.getAll()`, which was dumping tokens.

Pins: `tests/nature-engine.test.js` (16) - 15 fail against the pre-fix tree. `tests/nature.test.js` retires the phantom multibrain API pins and asserts the family stays gone.

## [0.8.6] - the cosmic fetch leaves the crypto module

`lib/encrypt.js` carried a solar-weather fetcher. `fetchCosmicEntropy()` called the global `fetch` - no SSRF wall, no allowlist, no circuit breaker - from inside the module that mints keys and tokens, and it sat behind a knob that was never declared: `entropy.cosmic` had no config-registry entry, so `config.get('entropy.cosmic')` answered `null` even with `VANT_ENTROPY_COSMIC=1` set. Three call sites (`lib/nature.js`, `lib/habitat.js` twice) gated on that phantom key.

- **The fetch is a connector now.** `lib/connectors/entropy.js` samples NOAA SWPC / NASA sunspot data through `lib/network.fetchJson` - domain check, DNS-rebinding guard, external circuit breaker, 5s timeout - with a fixed https host allowlist (`services.swpc.noaa.gov`, `api.nasa.gov`), an hourly cache, and a local-bytes fallback that never throws. Registered lazily in `lib/connectors/index.js`.
- **`lib/encrypt.js` is pure crypto again.** `key()` and `generateToken()` are `crypto.randomBytes` only; the cosmic branch and the whole Category H block are gone. The hex-width contracts are unchanged (`key(8)` = 16 chars, `key()` = 64).
- **The knob is real.** `entropy.cosmic` is declared in the config registry (`VANT_ENTROPY_COSMIC`, default `false`) and resolves through `config.cosmicEntropy()` (flag -> env -> persisted brain config), so `vant config get entropy.cosmic` reports what the runtime enforces.

Pins: `tests/entropy-connector.test.js` (12) - four fail against the pre-fix tree (the crypto module's network surface, the missing getter, the undeclared knob, the old callers); the connector pins cover the allowlist, the https rule, the fallback and the ttl cache. `tests/nature.test.js`'s two Category H gate pins now stub the connector instead of `encrypt.getCosmicEntropy`.

## [0.8.6] - say which node you are on, and give the abort class a home

Three follow-ups from the 2026-12-03 red shards, all of them about the *shape* of the failure rather than the bug.

- **Node parity preflight** (`tests/node-parity.js`, wired into `tests/run-all.js`). `.nvmrc` pins the version CI's `ci`/`sweep` lanes run; the runner now says out loud when the local major differs, and stamps the node into the sweep banner. `VANT_NODE_PARITY=strict` refuses the run (use it when chasing a version-sensitive bug); `=off` silences it. CI defaults to `off` because each job pins its own node on purpose (20.19 floor / 22 / 24). A green wall on node 24 no longer implies a green CI on node 22 without a word of warning.
- **`tests/_child.js`** — one child-spawn helper (bound, exit code **and signal** in the message, stderr echoed, env passthrough) replaces six hand-rolled copies in the `*-crossprocess` family. `child exit null` becomes `child exit null (signal SIGABRT)`.
- **Crashtest home for the class**: `packs/public/vant-spine` gains `wal-knob-no-constructor-cycle` — a row that boots a child and grades bounded re-entry of the knob resolver (pre-fix: EXPLOITED, the abort itself; post-fix: REFUSED at 6 re-entries) plus a control that the switch still answers, so a "fix" that deletes the knob fails too.

## [0.8.6] - the WAL knob stops calling itself

`wal.enabled` became a real switch in the round-2 pass, and the switch had a loop: the knob reads the current brain's config, and that reader (`loadBrainConfig`) builds a `FileStorage` of its own - which asks the knob again. One `boot.init` re-entered the storage module's `require('../config')` **968 times** before the stack broke, and the unwind landed inside V8's regexp compiler, which aborts (`RegExpCompiler Allocation failed`) on node 22: every CI shard that spawns a child process went red intermittently, while node 24 tolerated the same loop.

- **`lib/storage/file.js`**: a re-entry guard in the WAL resolver. The inner store falls back to the legacy `VANT_WAL=1` alias instead of recursing.
- **`lib/config.js`**: the brain-config reader builds its store with `wal: false` - it is what the knob consults, so it must not ask the knob, and a read-only config probe has nothing to journal.
- Pin: `tests/wal-knob.test.js` boots a child with a `require` hook and fails if one boot re-enters the resolver more than 20 times (pre-fix: 957; post-fix: 6), and fails if the boot itself dies.

## [0.8.6] - dead declarations, round 2

Four more things were designed to be wired and were not. Same class as the flywheel: a surface that promises a capability, with nothing behind it.

- **The delegation ledger could not end a delegation.** `lib/transform.js` listens for `agent:completed` / `agent:failed`; `lib/agents/work.js` emitted neither - only `agent:delegating` -> `agent:delegated`. So every delegation stayed `active` forever and the active map only grew. The runtime now emits the terminal event on both paths, and the tracker closes the entry it opened (same id) instead of appending an orphan row. The tracker also wires at module load: it used to wire on the first `gather`, so every delegation that happened before anyone gathered was invisible.
- **A refused task stranded the agent.** `agent.state = 'idle'` sat after the pipeline call, so a throwing delegation left the agent in `working` for the rest of the process. The assignment is now on both paths, and the failure still reaches the caller.
- **The WAL switch switched nothing.** `wal.enabled` / `VANT_WAL_ENABLED` was declared in the config registry with a `true` fallback and documented as "crash-safe writes", and no code read it: the real switch was an undocumented `VANT_WAL=1`. `vant config get wal.enabled` answered `true` while every store ran without a journal. `lib/storage/file.js` now resolves the declared knob (flag -> env -> persisted, tri-state so "unset" means the store default) with `VANT_WAL=1` kept as the legacy alias and a per-store option still winning. The registry row's fallback is `null` - it no longer claims a default it does not apply.
- **Two knobs had no capability behind them.** `sync.interval` ("fallback ms between sync polls") and `prune.maxSize` (there is no size-based prune) were stored and never consulted, by anything. Removed from the registry, the defaults object and `config.example.ini`.
- **The phantom multibrain config family is gone.** `getBrain*Config` / `setBrain*Config` / `getStack*Configs` in `lib/event.js`, `lib/shell.js`, `lib/recursion.js`, `lib/sudo.js` and `lib/agents/multibrain.js` wrote an in-memory map that nothing read (`set*` had no caller, so `get*` always answered a hardcoded default). `lib/connector.js`'s copy stays: `vant connector configs` reads it.

Pins: `tests/delegation-ledger.test.js` (6) - all six fail against the pre-fix tree. `tests/wal-knob.test.js` (8) - five fail against the pre-fix tree. The retired families carry "stays gone" pins in `tests/{event,shell,recursion,sudo,agents}.test.js`.

## [0.8.6] - the brain pin stops being radioactive

`VANT_BRAIN` is an ambient pin: it retargets every brain path in the process, and it was silent. In the four-node lab it pointed a host at a deleted scratch brain, the identity layer found no state file, minted a fresh keypair, and every peer refused the stranger - which looked exactly like a broken rotation chain. Four layers of defence, each with its own pins:

1. **The identity layer fails closed.** `agent-keys` now tells three states apart: `absent` (a fresh brain - minting is legitimate), `loaded`, and `unreadable` (a file exists but cannot be trusted). `ensure()` refuses an unreadable state with `E_KEYS_STATE_UNREADABLE` instead of silently replacing a real identity; `VANT_ALLOW_KEY_REINIT=1` is the deliberate escape. `hydrateStatus()` exposes the verdict.
2. **The pin is validated and loud.** `getBrainPath()` applies the same segment rule the public resolver and `state-store` already used, so `VANT_BRAIN=../../etc` can no longer escape the brain root (it is ignored with a warning). A live pin announces itself once on stderr - `[brain] <name> (<path>) via VANT_BRAIN` - and `VANT_BRAIN_STRICT=1` turns a missing pinned brain into `E_BRAIN_MISSING` instead of creating an empty one (one line on stderr, exit 1 - the boot-time corpus warm-up used to throw it synchronously and print a stack).
3. **Scratch brains are marked, and services refuse them.** The test harness writes `.vant-scratch` into every brain it mints. `vant mcp`, `vant node` and `vant headless` refuse such a brain (`E_BRAIN_SCRATCH`, exit 3) unless the caller is a harness or sets `VANT_ALLOW_SCRATCH_BRAIN=1` - a service on a throwaway brain has a throwaway identity.
4. **Humans get an explicit channel.** `vant --brain <name> <cmd>` pins one command without exporting anything, and `vant brain current [--json]` prints the active brain, its path, its source (`--brain`, `VANT_BRAIN`, or the `state.json` stack), whether the directory exists, and whether it is scratch. `vant health` names the pin too.

Pins: `tests/brain-pin-safety.test.js` (13) - 12 fail against the pre-fix tree; the thirteenth is the control that an unset pin stays quiet.

## [0.8.6] - the census reads the minor

`scripts/audit-deps.js` is the family census: `FAMILY_PINS` records the family's current cut per engine, and three checks compare the manifest, the lock and the govstruct compliance map against it. All three compared the **major only** (`got[0] !== want[0]`), so an engine could sit a whole minor behind its cut and `lint:deps` stayed green. That is how the drift #476 had to fix by hand accumulated: `eyestruct` was declared `^1.3.2` while the cut was `1.4.0`, the nightly lane ran `1.1.0`, and `docs/freestruct.config.yml` claimed `1.3.0` for an engine the tree resolved at `1.5.0`. None of it was invisible to a reader; all of it was invisible to the gate.

### Changed: the family cut is major AND minor (a patch rides)

`pin:family-minor`, `lock:family-minor` and `pin:map-minor` now name the refusal, and the message carries both cuts plus the remedy ("a patch may differ; bump the pin, or declare a FAMILY_HOLDS row"). A patch difference stays legal in both directions: the manifest rides `^` carets, so the lock legitimately resolves newer patches.

### Added: a hold is declared, dated and explained

The census now has a place for the case the old check was silently tolerating. `FAMILY_HOLDS` records an engine that must stay behind (`at`, `why`, `until`), and the pin law reports it as an `info` row instead of a pass. Two properties are pinned: a hold that covers the drift reports itself with its reason and its expiry, and a hold for a *different* cut does not cover a new drift, so a stale hold cannot mask anything.

### Verified

`tests/depstruct-family-cut.test.js`: 7 pins, 5 of them fail against the pre-fix script (the patch-rides control and the real-tree control hold both ways, by design). Every case runs the REAL script in a throwaway tree, so the logic under test is the shipped logic, and a hold is injected as data, never as edited code. `lint:deps` stays green on this tree (every engine sits at its recorded cut), and the pass also trued `FAMILY_PINS.packstruct` to `1.1.4`, the cut #481 landed. Full wall: 278 suites, 278 passed, 399.1s.

## [0.8.6] - the family pins ride the newest cuts

Seven of the nine family engines were already at their newest published cut; two were not. `eyestruct` sat on `1.3.2` while `1.4.0` shipped, and `poststruct` sat on `1.2.0` while `1.3.1` shipped. The rest - `prestruct 1.6.0`, `freestruct 1.5.0`, `packstruct 1.1.3`, `crashtest 1.4.0`, `memstruct 1.0.0`, `gamestruct 1.5.1`, `govstruct 1.1.1` - are the newest tarball on npm and the newest version on each repo's default branch, so this pass pins them where they stand and moves only the two that moved.

### Changed: eyestruct 1.3.2 -> 1.4.0 (the session-and-canon cut)

The new cut adds `spot --session` (capture a page a browser is already showing), an `overlay: clean` route key (cut a route's canon without the element-id annotation), and a `walk --json` baseline pairing. Vant takes none of the three as a feature - its eye ledger is empty by design (0 artifacts, 0 rows) and its capture verbs are LAN-local - but it takes the pin, and the CI lane that rides it: `.github/workflows/eyes-spot.yml` was still running `npx -y eyestruct@1.1.0`, three minors behind the dev-dependency in the same family. Both spots now name `1.4.0`. The gate verdict is unchanged: `gate: 0 visual artifact(s) all explained by 0 ledger row(s); pin ghcr.io/fleet/pinned-chromium:2026-10`.

### Changed: poststruct 1.2.0 -> 1.3.1 (valid markup stops failing)

`1.3.0` was never tagged, so its arc ships inside `1.3.1`: one attribute reader replaces the per-module regexes that each assumed double quotes, lowercase names and `rel` before `href` - so `rel='canonical'`, `<LINK REL=...>`, an unquoted `href` and a `rel` token list are read instead of reported missing. Empty frontmatter blocks are legal, a wrong-shaped config refuses by name instead of throwing a raw `TypeError` with a temp path in it, and the audit became a pure function of tree content (sorted walks, so finding order no longer depends on the filesystem the dist landed on). Vant's baked home dist re-measures at the same verdict: **0 fail / 17 warn**, the warns being the demoted `language/dash-class` rows plus the `head/h1-absent` and description-length rows the house copy already carried. The stamped feed row moves with it, as the CI comment demands.

### Changed: the census that names the pins

A pin lives in more than one place, and five of them had drifted: `scripts/audit-deps.js`'s `FAMILY_PINS` (the depstruct cross-check), `govstruct/compliance/vant.json` (the evidence map), `packs/README.md`'s STRUCT toolchain table, `.github/workflows/eyes-spot.yml`, and the step names and comments in `.github/workflows/test.yml`, `docs/operations/ci.md`, `poststruct.config.js`, `labs/.eyes/README.md` and `README.md` (which still said `eyestruct@0.9`). All now name `eyestruct@1.4.0` and `poststruct@1.3.1`. The dated wave entries in `packs/README.md` keep their era wording, per the house rule.

### Verified

`npm ci` clean on the regenerated lock. `lint:deps` (17 declared deps, all ledgered, family pins matching), `govstruct lint && check && surface --verify && doctor`, `struct:check`, `packs:lint` (24 packs, 335 ids), `packs:audit`, `test:eyes`, `lint:coverage`, `lint:helpers`, `lint:surface`, `lint:docs` - all green. Full wall: 269 suites, 269 passed, 386.8s (measured on the rebased tree).
## [0.8.6] - the traveler crosses the mesh

### Added: a traveler can be handed to a peer over the crew bus

The traveler names three carriers - stations, pods, and the mesh - but only two existed. Stations were local `hop`s, pods rode `relay.travel` into a door's append-only store, and a mesh peer had no way to receive a job envelope at all. `traveler.install(bus)` and `traveler.sendTraveler(bus, node, packet)` add the third leg with the door's own landing law: the receiver re-derives the content address BEFORE anything lands, only a registered peer may land one, and the store stays append-only.

A re-landing of the same id answers `already: true` instead of refusing - a transport retries, and an idempotent landing is what makes a retry safe without weakening the append-only rule. `sendTraveler` refuses to ship a packet that fails its own address, so a bent envelope never reaches the wire; if a hostile sender bypasses the helper, the receiver refuses it anyway (`E_TRAVELER_ADDRESS`) and writes nothing.

Pins: `tests/traveler-mesh.test.js` (3, real two-process crew bus) - a traveler crosses and lands in the peer's store with exactly one body; re-landing is idempotent and does not grow the store; a bent packet neither ships nor lands. All three fail against the pre-fix `lib/traveler.js`.

## [0.8.6] - the mesh keeps its keys and its ledgers

### Fixed: a re-keyed principal was bricked on every peer that had pinned it

`agent-keys.enroll()` pinned a peer's public key once and refused every later change - deliberate anti-substitution, but it left no way to rotate. A host that re-keyed (or re-installed) could not be verified by any peer that had met it before: every ballot failed `E_BAD_SIGNATURE` forever, and the only recovery was deleting the peer's local state by hand. The four-node lab hit exactly this.

A pinned key now changes along a **rotation chain**: `agent-keys.rotate()` mints a new keypair and records the hop `{old, new, ts}` signed by the OLD private key, so only the holder can rotate and a peer that pinned the old key can follow the chain forward. `enroll(principal, pem, {chain})` walks it from its own pin; every other change is still refused. The chain rides the existing ceremony - the genesis hello and ack and the ring `member.intro` - so a member that meets a re-keyed host simply adopts the new key on the next handshake. `vant keys list|show|rotate` exposes it, and the chain persists with the pins.

Pins: `tests/agent-keys-rotation.test.js` (9) - a valid chain moves the pin; no chain does not (immutability preserved); a forged chain, an unrelated chain and a backwards walk are refused; a two-hop chain lands on the latest key; the chain persists; and a member that pre-pinned the OLD host key adopts the NEW one from the ack over a real two-process wire. Seven fail against the pre-fix `lib/agent-keys.js`/`lib/genesis.js`.

### Fixed: a remote ballot needed a manual topic push first

A peer could only record a ballot for a topic it already held: `agora-sync.vote` sent the ballot alone, so the owner answered `Vote not found` until an operator pushed the topic by hand (one extra call per topic, and the live lab's host ballot timed out for want of it). A ballot now implies the ledger, in both directions: the asker pushes the topic before the ballot (merge-only, idempotent, best-effort), and an owner that still does not hold the topic pulls it from the voter and retries the ballot exactly once. A topic that exists nowhere still refuses cleanly - the pull is not a retry loop.

Pins: `tests/agora-topic-auto.test.js` (3, real two-process wire) - a ballot lands on a peer that never received the topic; with the push disabled the pull backstop still recovers it; a nonexistent topic refuses with `Vote not found` and leaves no phantom ledger. The first two fail against the pre-fix `lib/agora-sync.js`.

## [0.8.6] - the gates CI never ran

The `ci` job ran fourteen gates and skipped seven that `check:battery` had been running by hand. A dead doc link, an undocumented MCP tool, a lock-path leak, a parse error or a drifted struct feed all merged green, and a maintainer found out only by remembering to run the battery. The two frontends that are not `web/home` were never installed, typechecked, tested or built at all, and `engines.node` promised every Node version above the floor while CI ran two of them.

### Added: the lint, docs and census gates in CI

Three steps in the `ci` job, placed with the other doc gates: eslint over `lib/` and `tests/` plus `lint:web`; the three halves of `lint:docs` that CI never ran (`check-docs-style.js`, `check-docs-links.js`, `check-docs-frontmatter.js`, since language and truthfulness already had their own steps); and the surface census (`lint:coverage`, `lint:helpers`, `lint:locks`, `struct:check`). Measured 8.4s combined against a 12-minute job timeout. The three doc halves are called directly rather than through `npm run lint:docs`, so the two that already run are not run twice.

Verified discriminating on a80ff859: a redeclared const in `lib/` exits 1 from eslint, a dead relative link in `docs/operations/testing.md` exits 1 from `check-docs-links`; both restored, both green.

### Added: `web-dashboard` and `web-relay` lanes

Two parallel jobs, so the wall stays a MAX rather than a sum. `web/dashboard` (25 test files, 183 pins) runs typecheck, its vitest suite and the Pages build; `web/relay` runs typecheck and the build, with the pins step marked in place for the day it grows a test script. Each installs only its own app's dependencies, with `cache-dependency-path` scoped to its own lockfile; the pod's `package.json` stays untouched, per the one-way boundary.

Verified discriminating: a type error in `web/dashboard/src` exits 1 from the typecheck step, and a type error in `web/relay/src/main.ts` exits 1 from the build step.

No lint step lives in these jobs, and the first CI run is the receipt for why: neither app declares `eslint` (or an eslint config of its own), so `npm run lint` inside an app resolves the pod's binary and the pod's root config from the parent `node_modules`. In an isolated job that is `sh: 1: eslint: not found`, and in a full tree it lints exactly the file set `lint:web` already covers in the `ci` job. The app scripts are still not self-contained, which is worth fixing on its own terms.

### Added: a `ceiling` lane on Node 24

`engines.node` is `>=20.19.0`, an open upper bound, so every future major is inside the published promise and outside the test. It had already bitten once: on Node 24 / npm 12 `npm pack --json` answers an object keyed by package name where npm 10 answers an array, and `tests/release-verify.test.js` normalizes both, so the object branch had never run in CI. The new lane runs the smoke doors and `release-verify` on every push and PR (~45s measured), plus one wall shard on main and the weekly cron, mirroring `floor`'s cadence.

Verified on node 24.22.2 / npm 12.2.2: `node tests/ci.js` 530 passed, `release-verify` 11/11. Verified discriminating by removing the object branch from the pack normalization, which fails the suite with "npm pack --json answered no pack row".
## [0.8.6] - the mesh names its principals

### Fixed: a host that reused genesis state could not cast its own ballot

`genesis.admit()` wrote only the MEMBER's row into the node registry. `create()` and `join()` write BOTH principals, so a host that booted normally was fine - but a host that RESTARTED onto existing genesis state (`genesis_reused`, no `create()` this boot) had no registry row for its own agent. `consensus.localvote` then refused the host's own ballot with `E_NOT_REGISTRY`, which is how the four-node lab found it. `admit()` now registers the host principal under the same "both principals" rule.

### Fixed: the admit ack named the node, not the host's agent

The ring ack carried `agentId: state.self`, where `state.self` is the host's NODE name. The member therefore bound the host node to a principal that is not the host agent, and `agora-sync`'s vote identity bind refused every host ballot (fail-closed, silently - the asker could only report `timeout`). The ack now carries the host's real agent principal (the same pair the join path acks), `_waitForAck` passes it through, and `genesis.accept()` registers it so `resolvePrincipal(hostNode)` answers the host agent. The host's vote-signing key is enrolled under that same principal.

Pins: `tests/genesis-mesh-identity.test.js` (4) - a reused host registers its own principal and can vote; a member on its OWN brain learns the host principal from the ack and resolves the host node to it; a ballot claiming a principal the sender is not bound to is refused and never counted; a correctly bound ballot still votes. The first two fail against the pre-fix `lib/genesis.js`.

## [0.8.6] - the node gate reads the floor

### Changed: Agent time is a house rule

`AGENTS.md` carries the maintainer policy near the top, before "Your Job": stop when done, stop when stuck, spend budget on understanding, leave the trail. It is prose policy from the maintainers, not a battery check (railyard#125).

### Fixed: the CI gate's supported-node list was a literal that rotted

`tests/ci.js` held `supportedNode: ['18','20','22']`. Node 18 fell below the `engines.node` floor (`>=20.19.0`), and Node 24 - the runtime the container image now ships - was never added, so the gate warned and exited 2 on a runtime the code runs green: measured 2026-12-02 on Node 24.22.2, `node tests/ci.js` reported 529 passed / 0 failed / 1 warning / exit 2. The gate now reads `engines.node` from `package.json` and compares major.minor, so any line at or above the published floor passes and only a genuinely old runtime warns. It is importable without running the battery, which is what lets the pins drive the predicate directly.

Pins: `tests/ci-node-floor.test.js` (6) - the gate floor equals the engines floor, at-floor passes, a newer major passes, one minor below refuses, an older major refuses, and a `v`-prefixed version parses.

### Fixed: the home changelog json had drifted one heading behind

The merged tree carried `_headingCount: 126` while `CHANGELOG.md` had 127 headings, so `npm run lint:changelog` failed on `axolotl`. Regenerated with `npm run build:home`; the parity gate is green again.

## [0.8.6] - the image rides the LTS line

### Changed: base image `node:22-alpine` to `node:24-alpine` (digest-pinned)

Node 24 is the active LTS line and the one the runtime should ship on; 22 still receives backports but is on its way out. The base moves to `node:24-alpine@sha256:da569d43...` - still the multi-arch index, so amd64 and arm64 both resolve, and dependabot's docker ecosystem keeps the digest fresh. `engines.node` stays `>=20.19.0`: the floor is the oldest line the code runs on, not the line the image ships.

Dependabot opened `node:25-alpine` on 2026-12-02. Odd-numbered Node majors are the short-lived Current line, never LTS, so that PR was declined; `tests/package-integrity.test.js` now pins the image to an even (LTS) major so the next one is refused by the gate rather than by memory.

### Added: the image VERIFY lane can be run by hand

`docker.yml` gains `workflow_dispatch`. The VERIFY lane is the only place a Dockerfile change is graded, and a `pull_request` event does not always reach Actions - three dependabot PRs opened on 2026-12-02 produced no runs at all, while the same trees passed the moment the wall was dispatched by hand. An image claim is now gateable on demand instead of only on an event that may not fire.

## [0.8.6] - pass 397 (the first five minutes, walked as a stranger)

A fresh clone, a fresh HOME and no TTY: the walk a new user actually makes. Five surfaces failed it, all of them in the direction of "the install looks broken when it is fine".

### Fixed: `vant init` with no terminal exited 0 having written nothing

A piped or redirected stdin has no TTY to answer on, so readline resolved every prompt as EOF: the wizard printed `GitHub repo (...):` and exited 0 without writing `config.ini`, `.env`, the operator grant, the summary or the cheatsheet. Agents are the majority first-runners and they never have a terminal, so the one command written for them was the one that silently did nothing. It now detects the missing TTY, runs the `--yes` defaults, and says which path ran (`No terminal detected (stdin is not a TTY) - running the --yes defaults`), with the interactive branch untouched for a real terminal.

### Fixed: health called a brand-new install DIVERGED

`vant health` anchors an integrity baseline on its first run, and the bootstrap commands write brain CONTENT afterwards: `vant init` writes `models/private/<brain>/config.json`, and `vant start` seeds `identity.md`, `goals.md`, `lessons.md` and `start.md` into an empty brain. Both are inside the verifier's content root, so the next `vant health` reported `DIVERGED from last anchor` in red with a `node -e ... anchorNow()` recipe, for files the install itself had just written. The command that writes now owns the baseline: `init` and the `start` seed leave a baseline behind (a new `anchorBootstrapBaseline` helper only fires while the install has none, and the seed path fires only when it actually seeded, so neither can bless a pre-existing change). Health itself is unchanged and stays strict - tampering right after the first anchor must still DIVERGE, which the `vant-state-wiring/brainverify-health-lifecycle` crashtest row pins from the outside.

### Fixed: the untouched-sandbox advisory printed twice on every command

`lib/gate.js` latched its advisory by scope, and `config` plus `storage` both consult the same untouched stub, so every fresh command opened with the identical sentence twice. The latch is keyed by message now: one message, one line, and a different message still warns. The same duplication had a second source: the dispatcher's early delegations (`help`, `api`, `mcp`) spawned without the `VANT_GATE_QUIET` marker the main route already set (issue #230 fixed only that route), so `vant help <cmd>` printed the parent's advisory and then the child's. All four spawns now share one child env.

### Fixed: an unconfigured `vant sync` did not say what was missing

`vant sync --push` (the SLEEP step the cheatsheet names) answered `Config not set. Run vant setup first.` - true, unhelpful, and pointed at the wrong wizard. `getRemoteUrl()` returns null for an absent `GITHUB_REPO` OR an absent `GITHUB_TOKEN`, and the message named neither. It now lists the missing half by name and points at `vant init` plus `.env`; the exit code stays 1.

### Added: `Start here` in the banner, and init/qc in `vant help`

`vant init` (the First Five Minutes wizard, #182) and `vant qc` (the first-user battery, #181 Part B) were routed and documented, but invisible in both help surfaces - a new user saw a hundred commands and no first move. The bare banner now opens with `Start here:` naming `vant init`, `vant qc` and `vant start`, and `vant help` lists both as commands.

The docs follow the same three steps: `docs/getting-started/quick-start.md` runs init (interactive, or `--yes` / piped stdin when no terminal answers) then `vant qc` before `vant start`, and `docs/getting-started/agent-onboarding.md` gained a Step 0 for the fresh clone that has no config, no `.env` and no operator grant.

Pins: `tests/onboard-first-run.test.js` (11; seven fail against the pre-fix tree, the four controls hold both ways).

## [0.8.6] - pass 399 (measured performance pass - leaks, hot paths, CLI startup and the home bundle)

Each change was measured before it landed; commit bodies carry the before/after numbers and the method. Output, durability and locking behaviour are unchanged, with two noted exceptions: `vant --help`/`--version` no longer print the sandbox advisories (they were a side effect of loading the runtime), and `mcp --help` no longer prints connector-load lines ahead of its banner.

### Changed: Network, request and security surface

- `vaf`: stop re-scanning input that decoding left unchanged
- `server`: shield each keep-alive socket once, not once per request

### Changed: State, persistence and storage

- `state`: index the anchor ledger instead of re-reading it per persist
- `cache`: stop appending a duplicate eviction slot on every re-set
- `memory`: drop capped experiences from the per-type index too
- `grants`: answer allows() from one ledger read instead of two
- `storage`: answer has()/read() existence from the containment lstat

### Changed: CLI, tooling and the rest of lib

- `search`: lowercase each corpus doc once, not once per query
- `cli`: skip lib/vaf hydration for the in-process vant built-ins
- `cli`: load lib/mcp after the mcp --help exit, not before
- `scripts`: run the `npm run check` syntax gate 4-wide
- `cli`: vant help <cmd> skips the dispatcher's vaf load too
- `tests`: start the ci.js server-bin smokes together, not back to back

### Changed: Web (dashboard, home, relay, kit)

- `web/home`: load the three.js hero scene lazily, off the main chunk
- `dashboard`: read audit-ledger and account rows concurrently

## [0.8.6] - pass 398 (audit pass - 120 verified bug fixes across lib, bin, scripts and web)

An audit pass over lib/, bin/, scripts/ and web/. Every fix was reproduced before it was made and carries a regression test that fails without it (four dashboard UI fixes were verified in headless Chrome, since the dashboard has no DOM test harness). Each change is limited to the defect its line names; commit bodies carry the repro.

### Fixed: Network, request and security surface

- `server`: Server.Static threw ReferenceError - path was never required
- `server`: POST /call 500'd on any Server with routes (unbound `sandbox`)
- `network`: fetch corrupted UTF-8 split across response chunks
- `network`: follow relative redirects, drain 3xx bodies, bound the hops
- `network`: don't forward credentials across a cross-origin redirect
- `network`: measureLatency timed the response cache, not the network
- `remote`: GitProvider._requestJson leaked its timeout timer
- `network,qos`: withTimeout left its deadline timer armed
- `webhooks,encrypt`: re-spelled signatures bypassed webhook replay dedupe
- `webhooks`: routes named "info*" were swallowed by the info endpoint
- `mcp`: the 33rd event tap crashed the door instead of answering 429
- `mcp`: event taps that ended on their own leaked their slot and listener
- `config`: VANT_MCP_REQUIRE_KEY=1 left the MCP door open
- `habitat`: context() kept honoring a signed token after it expired
- `habitat`: RLS policy lookup resolved inherited names to allow-all
- `server`: the escrow budget gate on POST /call could never refuse
- `sandbox`: read/write quotas were never enforced (unawaited limiter)
- `sandbox`: maxConcurrent never bit - the slot was freed before the op ran
- `s3`: list() requested object key "x" instead of the bucket root
- `s3`: ListObjects parser dropped objects from real S3 responses
- `connectors`: SSH-style origin remotes produced a bogus owner/repo
- `security/gates`: allowed decisions lowered the agent's trust score
- `connectors`: subprocess stdout/stderr corrupted multi-byte UTF-8
- `server,mcp`: request bodies split mid-character reached tools as U+FFFD
- `vaf`: checkRateLimit admitted limit + 1 requests per window
- `server`: a bind failure crashed the process instead of rejecting listen()
- `server`: an explicit port 0 bound the configured 3456 instead
- `server`: routed handlers never received req.query
- `network`: callers could preset the redirect-hop counter
- `trust`: a trust requirement of 0 silently became the 0.3 default
- `escrow`: denials threw ReferenceError - `errors` was never required
- `escrow`: any context naming a service crashed - CircuitBreaker never imported
- `vaf`: Sanitize.string threw ReferenceError and missed most control chars
- `sandbox`: isolate() threw ReferenceError - unbound `sandbox`
- `network`: SSRF wall checked DNS servers, the socket dialled getaddrinfo
- `encrypt`: a non-numeric expiresIn minted a token that never expired
- `secret`: the sandbox canRead gate never refused

### Fixed: State, persistence and storage

- `wal`: treat replay's resolved marker as handled
- `state-store`: report unmarked state files as 'unmarked', not 'corrupt'
- `tmp`: release the brain lease when put/delete validation fails
- `cache`: return cached falsy values instead of reporting a miss
- `backup`: incremental backup without outputPath no longer crashes
- `horcrux-safe`: restore cwd when a new-target write fails
- `memory`: load persisted semantic memory instead of overwriting it
- `bus-durable`: detach() unbinds the wrapper attach() registered
- `consensus`: checksum() hashes the ledger, not "{}"
- `node-registry`: generated ids skip ids already in the peer table
- `lineage`: trace() terminates on parent cycles
- `succession`: log survives a corrupt or list-less .ledger.json
- `registry`: remove() is not undone by the persist merge
- `context`: build({ brain }) reads the requested brain's static files
- `context`: buildBrain() no longer leaves the brain on the stack
- `sync`: a corrupt .providers.json no longer fails a good pull
- `state/checkpoint`: resume the append seq after recover()
- `state/checkpoint`: close off a torn tail so later appends don't brick the log
- `state/anchor`: an anchor appended after a torn line is not lost
- `wal`: close off a torn journal tail before the first append
- `storage/state`: object-form setCurrent/setStatic no longer throw
- `forum`: the escrow gate actually emits forum:escrow:blocked
- `storage/remote`: ReposStorage.pull() no longer throws ReferenceError
- `storage/remote`: RemoteStorage loads the real S3 client again
- `storage/vector`: local add()/search() resolve lib/hash again
- `storage/brain`: validate the category before creating any directory
- `storage/config`: ConfigStorage.set() cannot write to Object.prototype
- `storage/island`: island names cannot escape the island store
- `msg`: clear(channel) persists, so a restart cannot resurrect it
- `storage/vector`: a zero vector scores 0, not NaN
- `brain`: getBrainPath() traversal fallback no longer throws
- `prune`: kernelWitnessRetire settles the async prune it gates
- `state/mesh`: snapshots carry the LWW authority table
- `backup`: scheduled _runBackup actually writes the horcrux
- `storage/brain`: append() no longer replaces a write()-created entry
- `storage/state`: set*() no longer writes back a stale snapshot
- `registry`: a registration sharing a seed's name survives restart

### Fixed: CLI, tooling and the rest of lib

- `mcp-cli`: route --stdio dispatch through the validated executor
- `mcp-cli`: echo the request id on --stdio error replies
- `vant-cli`: propagate a signal-killed child as a failure exit
- `vant-cli`: spawn routed children with process.execPath
- `event`: once() and self-unsubscribe no longer skip the next handler
- `event`: unique Job ids for jobs created in the same millisecond
- `search`: release the hybrid recursion guard on every exit
- `search-cli`: skip flag values when collecting --hybrid/--hyde query words
- `embed`: cosineSimilarity answers 0 for a zero-magnitude vector
- `tempo`: parse decimal durations instead of their fractional digits
- `pipeline`: initLayers loads config instead of throwing on a const
- `habitat-cli`: `token mint <agent> <ttlMs>` read an undefined variable
- `branch`: autoBranch called undefined module-scope helpers
- `schema`: require the audit logger and error module it references
- `validate-cli`: report single-error schema results instead of crashing
- `telegram`: startPolling logs through the required logger
- `branch`: await currentBranch/listBranches in the checkout CLI path
- `branch`: merge() awaits currentBranch before the on-main check
- `node-cli`: validate --mcp-port / -i without vaf's missing number type
- `resolution`: heading/bullet lookups use \\s, not a literal 's'
- `resolution`: escapeRegex inserts one backslash, not two

### Fixed: Web (dashboard, home, relay, kit)

- `dashboard`: disabled-account refusal leaked the handler's source text
- `dashboard`: multi-word property ids never resolved their pod origin
- `kit`: isPrivateIp judged IPv4-mapped IPv6 hosts as public
- `dashboard`: a "//host" hop path re-targeted the relay forward
- `relay`: a "//host" hop/stream path re-targeted the solo relay
- `dashboard`: lander markdown double-escaped link and image URLs
- `home`: status board headline was "unknown" over live endpoint data
- `home`: status admin endpoint.reset emptied the board instead of resetting it
- `home`: /contact human check re-drew its question on every keystroke
- `dashboard`: relay intake sent every door call to the "local" pod
- `dashboard`: bridge calls ignored the active property (?p=)
- `dashboard`: an unattached property was reported as an open breaker
- `dashboard`: users roster never showed the admin gate's typed refusal
- `dashboard`: the property switcher never switched, and nav dropped ?p=
- `dashboard`: the Traveler module had no route (nav link answered 404)
- `dashboard`: sign-in modal stole focus from the field being typed in
- `dashboard`: the bridge forwarded its own ?h=/?p= to the pod, which 404s them
- `dashboard`: a dead session cookie was treated as a disabled account
- `dashboard`: relay intake masked a refused door call behind a later success
- `relay`: the SSE stream-through was killed HOP_TIMEOUT_MS in
- `dashboard`: lander html sanitizer kept on* handlers not preceded by a space
- `dashboard`: sign-out left the board's SSE stream open
- `dashboard`: a bound property read as unauthenticated after a switch
- `dashboard`: a verified pod door endpoint never moved the board stream
- `dashboard`: chat painted a previous channel's tail under the new name

## [0.8.6] - pass 396 (the artifact is the release: the second bin, the tarball, and the policy)

### Fixed: the `mcp` bin could not run as a command

`package.json` declares two bins, `vant` and `mcp`. `bin/vant.js` carried a shebang and mode 100755; `bin/mcp.js` carried neither. A local `npm install` symlinks `node_modules/.bin/mcp` straight at the file, so executing it handed JavaScript to the shell: probe-verified `./node_modules/.bin/mcp --version` answered `/acp-node: Permission denied` and `models: not found`, then exited 0 - a broken command that looks like it worked. The file now opens with `#!/usr/bin/env node` and is executable, so the installed shim runs the real server.

Pin: `tests/package-integrity.test.js` asserts every declared bin exists and opens with a node shebang.

### Fixed: the tarball shipped dev lockfiles and build caches

`npm pack` included `web/*/package-lock.json` (3 files) and `web/*/tsconfig.tsbuildinfo` (2 files) - build artifacts of the frontends, never runtime. The `files` allowlist now negates them: 660 files / 9.6 MB became 655 / 9.3 MB, and the pin holds the line (no `node_modules/`, `models/`, `.env`, `.git`, logs, lockfiles, build caches, or tarballs). The container context got the same treatment: a `.dockerignore` now keeps `models/private` (the operator's memory), `.git`, `.env*`, dependencies and dev trees out of the build context, which the daemon receives in full before any `COPY` runs.

### Added: package integrity pins and honest publish metadata

`tests/package-integrity.test.js` (6 pins) reads the REAL `npm pack --dry-run` file list rather than trusting the `files` array: version is single-sourced (`package.json` === `lib/version.js`), every bin exists with a shebang, `engines.node` parses and the running node satisfies it, publish metadata is complete and https, the tarball ships the runtime (`index.js`, `bin/vant.js`, `bin/mcp.js`, `lib/vant.js`, `lib/brain.js`, `LICENSE`, `README.md`), and the tarball carries no operator data or caches. `description` now states the product instead of calling itself a CLI; `homepage` points at the site; `bugs.url` is declared.

Verified end to end: `npm pack` -> install the tarball in an empty project -> `vant --version` answers `0.8.6`, `mcp --help` exits 0, `require('vant-os')` loads the API.

### Fixed: `engines.node` promised 18; the code needs 20.19

The manifest declared `node >= 18`, CI only ever ran 22, and nothing measured the gap. A full suite run on the official 18.20.8 binary answered 257/261: `hash-canon` died on `zlib.crc32 is not a function` (core since 20.15), `packs-host-loader` refused an ESM pack because module syntax detection was not enabled by default until 20.19, and two timing-dependent suites (`brain-lock`, `crew-bus`) followed the slow path down. The same four suites are green on 20.19.5, and so is the whole wall - so the honest floor is `>=20.19.0`, and that is what `engines.node` now says.

The container had the matching lie: `FROM node:20-alpine` floated a line whose early minors cannot run this code. It is now `node:22-alpine`, a maintained LTS line.

Pins: `tests/package-integrity.test.js` compares the running node against the declared floor as major.minor (not just major) and refuses a Dockerfile base image older than the floor.

### Fixed: the image's version label and env were empty

`ARG VERSION=0.8.6` was declared before `FROM`, which makes it visible to `FROM` only: inside the stage, `LABEL org.opencontainers.image.version="${VERSION}"` and `ENV VANT_VERSION=${VERSION}` both expanded to empty strings, so every published image carried a blank version. Building the image surfaced it (BuildKit's `UndefinedVar` warning); the stage now re-declares `ARG VERSION`. Verified by building from the tree and running the image: `VANT_VERSION=0.8.6`, `vant --version` answers `0.8.6`, and the image label reads `0.8.6`.

Pin: `tests/package-integrity.test.js` refuses a Dockerfile that expands `${VERSION}` after `FROM` without re-declaring it in the stage.

### Fixed: `vant brain pop` printed success but never persisted

`removeBrain()` spliced the in-memory stack and emitted the event, but nothing wrote `models/state.json` - the exact class #243 fixed for `push`. A popped brain came back on the next boot, and `vant brain pop` reported "Popped from stack" while the file still listed it. The removal now persists through the same `loadStack()` mechanics push uses. Pinned in `tests/brain-state-243-244.test.js` (pop half: disk stack and memory stack must agree).

### Fixed: the image shipped `models/state.json` as a directory

The Dockerfile's runtime-user step ran `mkdir -p /app/models/private /app/models/state.json` and then `touch` on the same path - `mkdir` made a DIRECTORY named `state.json`, and `touch` on an existing directory succeeds silently. Every container start therefore logged `[brain] state.json schema fault - unreadable (EISDIR)`, the brain pointer never persisted, and nothing failed. The `docker verify` lane caught it on its first real run (the smoke asserts `VANT_VERSION`, which still answered). Fixed: only `models/private` is mkdir'd; `touch` creates the file. Pinned twice: `tests/package-integrity.test.js` refuses any `mkdir -p` argument that names a `.json` path (comments stripped first), and the CI smoke now asserts `state.json` is not a directory inside the built image. The image's touched file then surfaced a second edge: an EMPTY `state.json` (the fresh-install shape) was read as corrupt JSON and raised the schema-fault banner on every container start. It now takes the fresh-install default silently-but-honestly, pinned in `tests/brain-state-243-244.test.js`.

### Fixed: the wall was not honest on an empty install

The sweep runs every suite against its own empty scratch brain, and `embed-projection` failed there while passing on a populated one: `search.semantic`'s empty-corpus early return answered `{ results: [], context: '' }` - no `memories`, no `projection` key - so a consumer reading `out.projection` got `undefined` instead of the honest null the suite's own contract pins. Two fixes, one pin each:

- `lib/search.js`: the empty-corpus return is now key-honest (`results`, `memories`, `context`, `projection: null`), so "no corpus" is distinguishable from "shape drift" on any install.
- `tests/embed-projection.test.js`: the suite now mints its own scratch brain and seeds one identity document before the search pins, so it answers the same on an empty install as on a full one (verified with a foreign `VANT_BRAIN` set).
- `lib/brain.js` `getPublicPath()` gains an OPT-IN full pin: with `VANT_PUBLIC_PIN=1`, `VANT_BRAIN` pins the public half to the same brain. Before this a suite on its own scratch brain still read the OPERATOR's active public tree, so the answer depended on whose brain was active. Opt-in on purpose - install-level flows (migration, onboarding, succession) legitimately read the OS template while a private brain is pinned, so an implicit pin broke them (measured: two suites went red before the opt-in).

New pin: `tests/search-empty-corpus.test.js` (4 pins, hermetic) fails 4/4 against the pre-fix `lib/search.js`.

### Added: the self-building frame, dogfooded

`tests/three-agent-org.test.js` spawns three reusable subagents through the install's own crew (`lib/agents`), each provisioned into its own habitat workspace at spawn, and puts them through both scenarios against real code: the ISO 9001 line (a scoped traveler routed through four stations signed by the agents themselves, every station a delegated work item that is completed and approved) and the mesh org (three registry nodes ratify the line through consensus, then the auditor walk certifies the letter). Workspace isolation is asserted - a `ws-line` record is readable by the line steward and invisible to the other two contexts - and the crew is terminated at the end. 12 pins, hermetic (scratch brain).

### Fixed: the pilots left a public brain behind

The pilot harness reaped only `models/private/<minted>`, but a boot of a minted brain writes `models/public/<minted>/boot/...`, and `models/public` is TRACKED: `models/public/meshtest` was sitting in `git status` as untracked residue. `reapBrains` now removes the public counterpart when the run created it, leaves a public brain that existed before the mint alone, and the harness pin covers both halves (5 pins).

### Added: CI lanes for the claims this pass made

- **The engines floor gets a lane.** `test.yml` gains a `floor` job that runs the FULL wall on Node 20.19 (pushes to `main` and the weekly schedule; PRs stay on 22, one sweep each). The claim in `engines.node` is now enforced by the thing that would break it.
- **The image gets a lane.** `docker.yml` gains a `verify` job that builds the image and smokes it (`VANT_VERSION`, `vant --version`, the OCI version label) on every PR and on pushes to `axolotl`/`staging`. Before this, the push job was gated to non-PR events and the dev branches were not in its trigger list, so a broken Dockerfile was discovered only after merge. Publishing stays gated to `main`, the `release/v*` lines and tags.
- **The base image is digest-pinned** (`node:22-alpine@sha256:1314...`), and dependabot's docker ecosystem now bumps it weekly so the pin cannot rot.

### Fixed: the Pages walk caught an undocumented edge variable

`npm run pilot:pages` (the DEPLOY.md §12 local half) was RED on `env surface truth`: `functions/api/build.ts` reads `VANT_BUILD_STAMP`, the doc contract only covered `CF_PAGES_COMMIT_SHA`, and the dashboard README is not one of the two files the row accepts. Documented in `web/dashboard/functions/README.md` next to the other deploy knobs. The walk is now 7/7 GREEN (relay build, dashboard build via bun, no-wrangler law, vendored kit, env surface, secret hygiene, owner checklist).

### Added: an enterprise security policy

`.github/SECURITY.md` grew from a disclosure note into a working contract: supported versions (0.8.x, Node >= 20.19, Linux as the tested platform), reporting through private advisories with the posture the reporter tested, response targets by severity, in/out-of-scope lists, and - the part that matters for review - a trust-model table naming the enforcement point for every boundary (MCP chain, capabilities, VAF, storage, shell, SSRF wall, guests, webhooks, relay, crew bus, crypto). It also lists the known documented postures (unconfigured sandbox advisory, `sync` network fail-open, loopback binds, non-secret `/info`, guest write-without-authority) so they are not filed as findings, plus an operator hardening checklist, the security-testing lanes, and a safe-harbor statement. README links it from the Links section.

## [0.8.6] - pass 395 (the mesh gets a dogfood pilot, and one harness for every pilot)

### Added: `npm run pilot:mesh` - N real pods on one wire

The mesh was the least-exercised surface before fleet handoff: every pilot put TWO pods on one corridor (traveler, relay, carriers), and the mesh's own legs - presence, cross-node agora, settlement, the federated view - had only in-process suites, which share one store and therefore never see node-local state disagree. The pilot runs a FLEET of real processes, each with its own brain, crew-bus port, registry and escrow books, driven over stdin JSON lines: presence (every pod registers every other), agora (pod 1 proposes; the rest pull it over `crew.state`, vote, and a second round converges on identical votes AND hash), economy (the buyer debits its OWN escrow and sends the settlement invoice; the owner records the claim), federation (each shareable report sees N nodes and the passed topic), idempotency (a re-pull adopts nothing) and resilience (a stopped pod refuses a pull honestly; the local view still builds). 18 acts at N=3, 20 at N=5 (`--nodes 5`), zero mocked stores.

### Fixed: presence counted registry ROWS, so a 3-pod mesh reported 6 peers

A node carries two registry rows - the crew-bus transport self-registration (`crew_<name>`) and its vetted identity - and every presence surface counted rows: `vant mesh status` printed "6 node(s)" for three pods, `getStats().total` inflated, and `nodes_list` showed each peer twice. `node-registry.listNodes()` now returns one canonical row per name (principal id beats the `crew_` transport id, freshest `lastSeen` breaks ties) and `getStats()`, both mesh-status builders, the `nodes_list` tool and `vant nodes list` read it. `list()` keeps its id-keyed contract.

Pin: `tests/mesh-presence-dedup.test.js` (5; all fail pre-fix).

### Fixed: the tally hash covered node-local bookkeeping

`consensus._hashTally` hashed the whole tally result, including `unverifiedBallots` - which ballots THIS node could cryptographically verify. agora-sync's transport verify compares the owner's stamped hash with the asker's re-derived one, so an HONEST pull reported `verified:false` whenever the asker lacked the owner's enrolled key (the migration window). The pilot measured it: the only differing field between owner and asker was `unverifiedBallots` 0 vs 1. The hash now covers the portable tally result; the counter stays on the returned tally as observability.

Pin: `tests/mesh-tally-portability.test.js` (3; 2 fail pre-fix, the third pins that the field is still surfaced).

### Added: one pilot harness (`scripts/pilot/pods.js`)

`reservePort` was byte-identical in three pilots, each pilot carried its own fixed brain literals and a reset-at-start loop, and the mesh pilot was about to become the fourth copy. The harness now owns the three seams every pilot shares - a free loopback port, a run-scoped scratch brain (`mintBrain`, reaped on exit) and a JSON-line child-pod driver (`Pod`) - and `pilot:pods`, `pilot:relay` and `pilot:keyless-ride` import it (their copies, fixed names and reset loops are gone, so parallel runs and crashes leave no residue). A pilot is a SCENARIO over the harness, never another copy of it. `pilot:mesh` refuses to boot a node without `VANT_BRAIN`, so a manual run cannot write the operator's brain.

Pin: `tests/mesh-pilot-harness.test.js` (3).

## [0.8.6] - pass 395 (the engines ride the family's correctness round, and the docs audit learns to see a site)

### Changed: prestruct 1.6.0 and freestruct 1.5.0 (vant#431)

Vant was the last repo in the family still on the old engines. Both bumps are the same shape: a correctness round that turns a green build that shipped the wrong head into a refusal, so the interesting work is what the new audits catch on this tree (below).

- `web/home/package.json` pins prestruct `1.6.0` EXACT, not a caret. The gate allows either; exact is the honest form here because `web/home/src/islands.js` is a vendored copy of the engine's init template and its header must name the version it was copied from. A caret pin lets the installed engine drift past the vendored file, which is precisely the drift the freshness check exists to catch.
- The vendored `islands.js` header moves `prestruct@1.5.1` to `prestruct@1.6.0`. The engine body is byte-identical (diffed against the 1.6.0 tarball's `init/src/islands.js`), so this is a header-only re-vendor, the same shape as 1.3.0 to 1.5.1.
- `docs/package.json` moves freestruct `1.4.1` to `^1.5.0` with the lock re-resolved, and `.github/workflows/docs.yml` moves its lane SHA to `733c0fe` (freestruct v1.5.0) with `freestruct-version: '1.5.0'`.
- The docs caller now names `pagefind-version: '1.6.0'` instead of inheriting the lane's default. The lane defaulted to 1.5.2 while `docs/package.json` already declared `^1.6.0`, so CI indexed the shipped site with one binary and a local rebuild with another. Both say 1.6.0 now.
- `DEPLOY.md`'s runbook follows: the prose pin and the hand-run recovery install both name `freestruct@1.5.0` + `pagefind@1.6.0`, so a reader who rebuilds by hand no longer reinstalls the old engine.
- `web/home/ssr.config.js`'s `breadcrumb` comment told the truth of a pin two cuts back ("inert-but-safe on the current prestruct@1.3.0 pin"). The key is live, and 1.6.0 is the cut that fixed the trail's three defects (it keeps the served trailing slash, skips segments that are not routes, and labels the tail from `meta.crumbName` rather than `meta.title`).

### Fixed: the docs baked one `<title>` twice, and freestruct 1.5.0 fails that now

`docs/reference/storage.md` and `docs/operations/storage.md` both carried `title: Storage`, so both pages baked `<title>Storage</title>`. 1.5.0's audit grades a site instead of one page at a time, and a duplicate `<title>` is a FAIL there because Google shows one and suppresses the rest. Nothing caught it before because a duplicate only exists BETWEEN two pages. The reference page is now `Storage API` (its h1 and its nav row move with it, matching the `Locks API` / `Compute API` siblings); the operations page keeps `Storage`, and it is the only one.

### Fixed: the family pin records had drifted from the tools that actually run

`scripts/audit-deps.js` `FAMILY_PINS` and `govstruct/compliance/vant.json` still recorded crashtest 1.3.0, eyestruct 1.1.0, packstruct 1.1.0, poststruct 1.1.0 and govstruct 1.1.0 while the manifest and the lock resolve 1.4.0, 1.3.2, 1.1.3, 1.2.0 and 1.1.1. The ledger's pin law only compares majors, so nothing failed: a silent drift of exactly the class the ledger exists to catch. Both records now name the resolved line, and `packs/README.md` follows (its three crashtest references to 1.4.0, the STRUCT table to packstruct 1.1.3 / eyestruct 1.3.2 / poststruct 1.2.0 / govstruct 1.1.1 / monoforge 1.2.0, and the pack census to the 335 ids `npm run packs:lint` actually prints). The dated history further down that file keeps its era wording.

The same drift reached the tool that stamps the audit board: `scripts/struct-feed-stamp.js` ran `npx -y packstruct@1.1.0` while the repo pins 1.1.3, so a restamp graded the packs with an engine one cut behind the ledger. It now runs the pinned line, and the restamped row is honest about what moved: 333 to 335 ids censused and 6/9 to 7/10 conformance honored (3 pinned known findings unchanged), both flavors plus their `.sha256` sidecars, `struct:check` green.

### Also: the home stats strip refreshed

`web/home/src/generated/stats.json` is a committed build artifact (the same posture as `changelog.json`). `build:home` refreshed it to the tree's real counts: lib modules 194 to 196, doc pages 127 to 128, test suites 245 to 259.

Verified: `lint:prestruct` and its 8-case battery, `build:home` (12/12 pages, the 1.6.0 audit at 0 failures / 14 warnings), poststruct over the new dist (0 fail / 17 warn), `lint:docs`, `lint:surface`, `lint:claims`, `lint:pins`, `lint:changelog`, `lint:deps`, `lint:home`, `struct:check`, and govstruct `lint` / `check` / `surface --verify`. The docs lane itself builds in CI (no Ruby here); `freestruct validate` accepts `docs/freestruct.config.yml` on 1.5.0, and no config change was required (the `site.url` is well-formed, which is the one cherry-pick 1.5.0 names).

## [0.8.6] - pass 394 (the battery's swallowed failures get a voice, vant#410)

### Added: the nav hierarchy, UI-state memory, and the deploy-stamp breaker (the FRAME pass)

prd-web.md 3.3-5c and section 10, landed together because they are one idea: the frame should remember where you were and never serve you a half-old deploy.

The sidebar is now the two-level category tree the PRD describes. The root lists categories (Observe, Work, Ops, Missions, Relay - computed from the registry, so there is no second nav list), each with its icon and item count; opening one swaps the sidebar to that category's modules, and the category header plus the brand mark are the way back. Depth stops at two by design; a category over eight rows gains a render-order subheader instead of a third level. The burger, the mobile drawer, the active-module highlight, and the one-nav-truth rule are untouched: the hierarchy swaps WHAT the sidebar shows, not HOW it opens.

`src/frame/uistate.ts` is the UI-state memory: the last category, the last module route, and the last instance per module, in localStorage keyed per property. Positions, never payloads - every read is validated, so a corrupt or hostile value is dropped rather than rendered. A boot on `/` restores the remembered route; an explicit deep link (or 3.5's returnTo) always wins.

The cache-busting breaker is three layers. Vite already content-hashes assets and the shell ships no-store. Every bridge `/api/*` call now carries the deploy stamp as `?h=` (a deploy identity - `CF_PAGES_COMMIT_SHA`, or `VANT_BUILD_STAMP` - never a per-request timestamp), and the new `GET /api/build` answers the bridge's own stamp with `no-store`. If the two disagree, the frame renders the honest stale-deploy state with a hard-refresh path instead of limping on mismatched graphs; an unversioned ("dev") build is treated as unverifiable and never raises a false alarm.

Pins: `test/nav-hierarchy.test.ts` (9), `test/uistate.test.ts` (9), `test/build-stamp.test.ts` (6) - 24 new dashboard tests, and the whole dashboard suite stays green (183).

### Fixed: a zero escrow budget was read as "unset", so a freeze granted 1000 units

`Escrow` resolved `defaultBudget: options.defaultBudget || 1000`, and `getBudget` resolved a per-agent row the same way. Zero is a VALUE in these knobs: `defaultBudget: 0` is the "only explicitly funded identities may spend" posture that `lib/leisure.js`'s token-play gate is built on, and a per-agent 0 is a freeze. Both silently became the 1000-unit default - probe-verified `create({ defaultBudget: 0 }).canSpend('brain:unfunded', 1)` answered `allowed: true, available: 1000`, so the gate that exists to stop an agent running up the operator's bill failed open. `maxHolds: 0` had the same shape (admitted 100). Knobs now resolve by presence then finite-ness; an explicitly funded identity still spends inside its limit.

Pins: `tests/escrow-zero-budget.test.js` (6; 4 fail pre-fix, both controls hold) and the `vant-spine/escrow-zero-budget-freeze` crashtest row (REFUSED).

### Fixed: the operator's escrow freeze knob reached nothing

`VANT_ESCROW_DEFAULT_BUDGET` was declared in `lib/config.js` (both the env map and the settings table) with no reader: `vant config get escrow.defaultBudget` answered `0` while every `new Escrow()` used 1000. The constructor now resolves its default from config, so `VANT_ESCROW_DEFAULT_BUDGET=0` (or `vant config set escrow.defaultBudget 0`) actually freezes spending. The `creditMode` knob was the opposite kind of lie - declared in config and stored on the instance, but never consulted by any code path - and is removed rather than left pretending.

### Added: a freshness header for webhook sources that never stamp their body

Round 4c recorded the residual honestly: HMAC over bytes with no timestamp has no freshness horizon of its own, so a captured signed request is refused only while its signature sits in the dedupe pool. Routes whose source stamps in a header can now declare it - `register({ timestampHeader: 'X-Slack-Request-Timestamp' })` - and the intake requires and enforces it: stale, future-dated, missing and malformed headers all answer 401, and seconds-vs-milliseconds is read by magnitude. A payload `ts` still wins where present, a route with neither keeps the dedupe-only posture (`VANT_WEBHOOK_REPLAY_TTL_MS`, default 24h), and `GET /info/<route>` now reports which posture a route is in. A `timestampHeader` that is not a usable header name refuses at register rather than silently degrading the route.

Pins: `tests/webhook-freshness-header.test.js` (11; 8 fail pre-fix, the three controls hold both ways) and the `vant-spine/webhook-timestamp-header-freshness` crashtest row (REFUSED, pure gate + live socket).

### Changed: dependabot targets `axolotl`

All six update entries now carry `target-branch: axolotl`. Computed against `main` - which lags the dev branch by dozens of commits - every PR arrived stale: #413-#416 were already present, #419/#421 superseded, #417/#418/#420 needed hand rebuilds. `staging` and `main` receive the bumps through promotion.

### Fixed: the escrow durability row minted into a brain the consumer never read (vant#410 finding 1)

`vant-carriers/traveler-scope-escrow-durability` minted its approval through a cwd-relative `require('lib/escrow.js')` while the traveler it drives (`T`) was captured at the REPO root, so in any real checkout - where `models/state.json` names a working brain - the writer resolved `vant` from the sandbox state file and the consumer resolved the checkout's brain from the root state file. The approval landed in a directory the consumer never opened, and the row reported `not_found` on a library that was behaving correctly. The row now mints through the pack's own module instance (the same one `T.advance` consumes with) and refuses to continue when `escrow.save()` does not answer `{saved:true}` instead of discarding the verdict.

Repro: seed `models/state.json` with `{"stack":["flint"],"currentBrain":"flint"}` and run `CRASHTEST_PACKS_JSON=1 node tests/crashtest-packs.test.js` - pre-fix 429 passed / 1 failed with the issue's exact `not_found` message, post-fix 430 / 0.

### Fixed: `endEvolutionSession()` swallowed a ReferenceError and lost every session record (vant#410 finding 2)

`lib/brain.js` called `_getMemory()` - a helper that only exists in `lib/context.js` - inside a catch that downgraded the failure to one `console.warn`. The memory half of the evolution session was dead code on every run. A lazy `getMemory()` (the house pattern: memory requires brain, so the require cannot be static) now resolves `lib/memory`, and the session record reaches `memory.query('evolution/session-<id>')`. The module's deferred auto-start also no longer replaces an explicitly started session - auto means "ensure one exists".

Pin: `tests/brain-evolution-memory.test.js` - five assertions; four fail pre-fix (the auto-start clobber, the swallowed warning, the missing record, and the summary id).

### Added: a warning census in the crashtest gate (vant#410 finding 3)

`tests/ci-crashtest-gate.js` inspected output only when a phase failed, so a green run printed ~11.4k `[WARN]` lines unread. Phase C now censuses every `[WARN]`/`[ERROR]` line and the sandbox fail-open posture notice, normalizes generated ids, and fails on a new class, a count beyond 120% of the reviewed baseline, or any `[ERROR]` line.

### Fixed: the github-actions dependabot group no longer swallows majors (vant#404)

Ported from `staging` 92a6db7e: the group carried `patterns: ["*"]` without `update-types`, contradicting the file's own header. It now filters to minor/patch like the npm groups above it.

## [0.8.6] - pass 393 (the family seam grows a principal, and the brain's store merges)

### Added: `principal` on the world seam - vant can drive a named agent body (vant#363)

synmergia's agent-play lane seats more than one body behind one door: a `principal` names WHICH body a primitive drives (absent or `''` is the local seat, the human; a handle is that agent's body). `lib/adapters/synmergia.js` now passes it through - `world.observe({ principal })` rides the door's own `?principal=` route and `world.act(handle, verb, value, { principal })` rides a top-level `principal` on the `/act` body. The key is top-level on purpose: the door folds a dictionary `value` into its args, so a principal folded into `value` would be swallowed when `value` is a scalar. Both paths stay on gamestruct's reference `DoorClient` when no principal is given, so the common case is byte-identical. The principal is the wire key the door already reads, so no gamestruct release is needed for vant to speak it.

Pin: `tests/synmergia-adapter.test.js` S9 - a principal routes observe to the agent body (not the human seat), a principal act carries the key top-level (a scalar value never swallows it), and no principal keeps the reference `{id,verb,value}` shape (fails pre-fix 9/1, passes post-fix 10/0).

### Added: `sync()` on the memstruct adapter - the replicated tier (vant#354)

`exportStore()`/`importStore()` are the store tier; the record grammar also owns the merge, so two installs of the same brain converge without a translation layer. `lib/adapters/memstruct.js` gains `sync(local, remote)`, memstruct's reference merge (SPEC section 4): records are keyed by id and each id resolves to the winner of the total order - the clock (the later of the last edit and the deletion), then a canonical content hash as the tie-break. The merge is therefore commutative and associative (same inputs, same output, any order or device), a newer edit never loses to an older one, and a tombstone is carried forward so a deletion propagates. It uses memstruct's own `mergeStores` when the dev package is present and a dependency-free mirror of the same math when it is not; both hold the four normative properties.

Pin: `tests/memstruct-adapter.test.js` M7/M7b - the union is id-sorted, the newer edit wins, a local-only and a remote-only id both survive, the merge is commutative, the mirror equals the reference `mergeStores`, a newer tombstone propagates, and a non-`memstruct@1` side refuses typed (fails pre-fix 8/2, passes post-fix 10/0).

## [0.8.6] - pass 392 (memstruct interchange - the brain speaks the family record grammar, vant#354)

### Added: `lib/adapters/memstruct.js` + `tests/memstruct-adapter.test.js` - the brain as a memstruct store

The brain is markdown in your repo, so git history is the memory lineage. That is the *store* tier. The *record grammar* - what a memory IS - is owned by [memstruct](https://github.com/dhaupin/memstruct) (`memstruct@1`), a language-neutral standard: one envelope, one merge contract, no transport. This pass lands the vant side of the interchange.

`lib/adapters/memstruct.js` is a pure data conversion, so it sits beside `langchain.js` in `lib/adapters/` and registers as an ADAPTER (`connectors.memstruct()`) in `lib/connectors/index.js` - not a connector (those carry endpoints and auth; memstruct has neither). `exportStore()` walks `models/<side>/<brain>/`, maps each markdown file to a record (path -> `id`, git history -> `createdAt`/`updatedAt`, side -> `scope`, body -> `body`), and returns a deterministic, id-sorted `{ memstruct: 1, records: [...] }`. `importStore()` writes live records back, refusing any id that escapes the brain root (path traversal) or does not name a markdown file; a `deletedAt` record is a tombstone and is never written.

`tests/memstruct-adapter.test.js` pins the contract with eight discriminating assertions (registration, export envelope, determinism, round-trip, tombstone skip, traversal refusal, non-`memstruct@1` refusal, lint parity with the real `npx memstruct lint`); stashing the adapter fails all eight.

`memstruct` joins the devDependencies with a conscious dep-ledger row (`lane: code`): `lint()` requires it opportunistically for lint parity and falls back to a dependency-free structural check, so the runtime never hard-depends on a dev package.

## [0.8.6] - pass 391 (the gamestruct bridge - vant drives the world through the family's own DoorClient, vant#360/#361/#364)

### Changed: `lib/adapters/synmergia.js` - the world client is now gamestruct's `DoorClient`, walled by vant

`lib/adapters/synmergia.js` was a hand-rolled HTTP client written against gamestruct SPEC v0.1.0. gamestruct has since shipped its own reference client (`gamestruct/adapters/vant`, `DoorClient` + `pursueOne`) and the normalizer that folds a door's flat `actions[]` into the SPEC node tree (`gamestruct/adapters/synmergia`, `doorNodes`). This pass replaces the hand-rolled transport with a thin SEAM over those: vant keeps only what is vant's.

The security posture is unchanged and now rides one wall. `DoorClient` takes an injected `fetch` (SPEC N25); vant injects its own `lib/network.fetch`, so every door request keeps the SSRF IP wall, the DNS-rebinding refusal, and the circuit breaker - exactly like the relay hop and the crew bus. A literal loopback door has no DNS to rebind, so it skips the domain check; a remote door keeps the full wall. The door URL still refuses `user:pass@` typed (a leaked userinfo is a leaked secret). `lib/network.fetch` gains a small opt-in `allowStatus` option (default `[]`, so the fail-closed posture is byte-identical): a door carries a first-class refusal as HTTP `409` and an honest timeout as `408` (SPEC N21/N3), and without it that refusal would surface as a bare `HTTP 409` - the opposite of "every refusal is a value".

vant is CommonJS and gamestruct is ESM; the modules load with a cached dynamic `import()` (gamestruct is zero-dependency, so this pulls in nothing but itself).

### Fixed: a literal loopback door is now recognised (vant#360)

The door's loopback test was a fixed set (`127.0.0.1`/`::1`/`localhost`). `new URL().hostname` returns an IPv6 literal WITH brackets (`[::1]`), so an IPv6 loopback door was not recognised as loopback and got the full domain wall - `Network: domain not allowed` - and could never connect. The test now strips the brackets, accepts any `127/8` address, and keeps `localhost`. Pin S8.

### Added: `world.see(opts)` - the eyes (vant#361)
`see()` forwards to the door's `/see` and returns the descriptor UNCHANGED; a blind door's refusal is an honest `{ ok:false, reason }`, never a throw. `world.nodes()` / `world.find()` expose the door's actionable list folded through gamestruct's own `doorNodes`, so a caller locates a handle without hardcoding ids. The door's own multi-agent extension (`/coord`: register/delegate/step) stays on the seam, since it is not one of the four primitives.

### Changed: `lib/adapters/synmergia-leisure.js` - the ledger seam only (vant#364)
The leisure plug no longer re-implements the choose-one-affordance step; gamestruct's `pursueOne` owns that (the same lane used without an objective). Vant keeps the want-list: record wants, pick the next, mark it pursued with the world's own result as the receipt. A world with nothing to offer is honest, not a fabricated act.

### Removed: `lib/connectors/world-base.js` - the pre-gamestruct residue (vant#364)
`BaseWorldConnector` (added wave E, vant#337) declared a world-connector contract (`identities`/`inventory`/`txForward`) before the gamestruct lane existed. It had no consumer in `lib/` - only its own pin - and it pointed the opposite way from the settled architecture (a downstream world subclasses and implements, versus gamestruct, where vant is the client and the world implements a door). The bridge now exists, so the residue goes: the file and its pin are removed. The `economy-seam` suite keeps its ledger/tape/event pins.

`tests/synmergia-adapter.test.js` pins all of the above against a REAL loopback door (nine assertions: registration + door hygiene, the four primitives, refusal-as-data, the network wall, `/coord`, `see`, `find`/`nodes`, the leisure seam, loopback detection). Stashing the adapter fails every pin.

## [0.8.6] - pass 390 (auditing pass - the boot URL guard no longer trusts a substring, and no longer misses cloud metadata)

### Fixed: `bin/boot.js` - the remote-horcrux URL guard was both bypassable and incomplete
`boot()` fetched a remote stego image behind two checks, and both were wrong. The HTTPS gate allowed plaintext http when the WHOLE URL string contained `localhost` (`!validation.url.includes('localhost')`) - so `http://internal-svc:8080/localhost` and `http://evil.example.com/localhost` passed the gate and were fetched over plaintext from a REMOTE host while looking loopback. And `validateUrl` blocked internal hosts with a partial list: it missed cloud metadata (`169.254.169.254`), the bulk of `172.16/12` (only `172.16.` was caught, not `172.17.`-`172.31.`), IPv6 loopback/ULA/link-local (`[::1]`, `[fd00::]`, `[fe80::]`), `0.0.0.0`, and `.internal` names. The guard now reads the PARSED hostname (a new `isLoopbackUrl` helper, never a substring), refuses anything `network.isInternalIP` flags (the same internal set the SSRF wall uses), and fails CLOSED if `lib/network` is somehow unavailable. Pin: `tests/boot-url-guard.test.js` (5 pins - metadata / full RFC1918 / IPv6 hosts refused, a public host admitted, and the substring bypass closed; fails pre-fix, passes post-fix).

## [0.8.6] - pass 389 (auditing pass 388 - the owner can no longer vouch for a remote ballot, and an intro can no longer re-key a principal)

### Fixed: `lib/consensus.js` + `lib/agora-sync.js` - the owner no longer SIGNS a remote ballot it never saw a signature for
The remote vote dispatcher forwarded `signature: undefined` when a peer sent none, and `vote()` then fell into its LOCAL branch: the owner minted a key for the peer's principal and signed the peer's ballot itself, recording `verified:true`. A peer could therefore get the owner to vouch for an unsigned ballot. `vote()` now takes `remote:true` from that leg and FAILS CLOSED: the sender must supply its own signature, verified against its enrolled key (an un-enrolled principal is adopted but flagged `verified:false`, never re-signed). Pin: the `k-nosig` leg + an unsigned wire ballot acked `E_BAD_SIGNATURE` (`tests/agent-keys.test.js`).

### Fixed: `lib/agora-sync.js` - `member.intro` can no longer RE-KEY a registered principal
`member.intro` enrolled a public key for ANY introduced member, including one this node already knows. `enroll()` is immutable so an already-pinned key was safe, but a principal that was REGISTERED yet had no key yet (the pass-388 migration window) could be pinned to a peer's own key - re-keying it so the attacker's ballots verified as the victim (probe: `labs/probe-intro-rekey.js`, variant B). A key is now enrolled only for a principal this node has never seen, or when the SAME introducer re-broadcasts it (the genesis host propagating a member's key after the hello). Pin: the `rekey-victim` / `brand-new-member` legs (`tests/agent-keys.test.js`).

### Fixed: `lib/agent-keys.js` - reserved principal names are refused; `tests/agent-keys.test.js` isolates its brain
`ensure()`/`enroll()`/`enrolledKey()` now refuse `__proto__` and friends (a principal carrying one would corrupt the key maps). The suite mints a scratch brain (pass 378) instead of writing keys into the real one - its `peer-agent` fixture collided with `tests/agora-sync.test.js` and leaked an enrolled key that silently dropped that suite's wire ballot.

### Fixed: `lib/mcp.js` - the vote surfaces bind to the VERIFIED token subject
`consensus_vote` and `forum_castVote` took `agentId` from the caller verbatim and never consulted the registry-verified request subject that the HTTP door already threads through the request (pass 86). A caller holding a verified bearer token could therefore ballot AS any other agent - the same identity class the pass-387 wire leg closed. When a verified subject is present the ballot is cast AS that subject and a claimed `agentId` that differs is refused (`E_IDENTITY_MISMATCH`, fail-closed); without a verified context (CLI / in-process) the declared `agentId` still stands. Pin: the `mcp-identity-bind` legs (`tests/mcp-agora.test.js`).

### Housekeeping
The two probes this pass added (`labs/probe-vote-signature.js`, `labs/probe-intro-rekey.js`) mint a scratch brain and reap it on exit instead of wiping the shared `models/private/vant` state - a probe that wiped it raced the sweep's own suites (`ENOTEMPTY`). Five prose em/en dashes in `docs/essential/sudo.md`, `docs/operations/webhooks.md`, and `docs/security/encryption.md` were normalized to hyphens, so `lint:docs` is green again (it was red before this pass).

## [0.8.6] - pass 388 (votes are signed with real per-agent keys - the ledger proves WHO cast each ballot)

### Added: `lib/agent-keys.js` - per-agent Ed25519 vote-signing identity
Each principal now has a real Ed25519 keypair. The PRIVATE key stays local, on disk at mode `0600` (the same pin `config.json` uses), and never leaves the node; the PUBLIC key is published during the genesis / ring ceremony so peers can verify that principal's ballots. A ballot is signed over the canonical encoding of `{kind:'vant-vote', topic, agentId, outcome, ts}` (the #146 deterministic encoder), so a signature is stable across processes and key order. Everything is synchronous - `consensus.vote()` is synchronous, so the async `lib/secret.js` store cannot sit in the signing path.

### Fixed: `lib/consensus.js` - vote signatures were DECORATIVE (constant HMAC key, never verified)
`_signVote` fell through to `createHmac('sha256', agentSecret || 'default')` because no caller ever threaded a secret, and `_verifyVote` was defined but called from nowhere in `lib/` or `tests/`. Every ballot in a ledger was therefore HMAC'd with the literal constant `'default'` - reproducible by anyone - and nothing ever checked it: the ledger carried no proof of authorship and tampering was undetectable. `_signVote` now mints a real per-agent signature, and `_verifyBallot` is enforced on every adoption path (fail-closed: a bad signature is dropped, `E_BAD_SIGNATURE`).

### Fixed: `lib/agora-sync.js` - the remote vote leg no longer RE-SIGNS a peer's ballot under the owner's key
The remote `vote` dispatcher called `consensus.vote(topic, outcome, agentId)` with no secret, so the owner re-signed the peer's ballot with its OWN fallback key - laundering a foreign ballot and erasing any authorship proof. The voter now signs with its own key, the `ts` travels with the signature, and the owner verifies the exact payload against the voter's ENROLLED key instead of re-signing.

### Fixed: `lib/genesis.js` + `lib/agora-sync.js` - the ceremony now exchanges vote-signing keys
`genesis.hello` carries the joiner's public key and `genesis.ack` returns the host's; both ends enroll the other during the ceremony that already exchanges the pair secret (public halves only). The ring admission path does the same, and the host re-broadcasts the member's now-known key over `member.intro` so every standing member enrolls it. Ballots from a principal with no vetted key are still adopted during the migration window but are flagged `verified:false` and surfaced as `unverifiedBallots` on the tally - observable, never silent.

Pins: `tests/agent-keys.test.js` (sign/verify round-trip, tamper + wrong-key refusal, 0600 mode, immutable enroll, the remote verify-not-resign leg, and the merge-drop; 4 of its 8 pins fail pre-fix); `tests/genesis-ceremony.test.js` (the two-process ceremony's joiner ballot is `verified` - `unverifiedBallots === 0`). Probe: `labs/probe-vote-signature.js`.

## [0.8.6] - pass 387 (a signed envelope proves the NODE, not the agent it names - the agora binds remote ballots to the sender's vetted principal)

### Fixed: `lib/agora-sync.js` + `lib/consensus.js` - a registered peer can no longer cast a ballot AS another node's agent
The crew bus signs ENVELOPE BYTES with the shared mesh secret, so a signature proves only that the sending NODE holds the pair key - not that the node owns the agent identity it names. The remote-vote dispatcher checked that `from` was *a* registered peer, then took `payload.agentId` verbatim and passed it straight to `consensus.vote`. On the shared-secret mesh genesis boots (and the tests use), any registered peer could therefore ballot as any registry-known agent: probe-verified `peer-c` voted as `victim-agent` and the owner counted + attributed the ballot (`labs/probe-ballot-identity.js`). The dispatcher now resolves the sender's VETTED principal through the same `node-registry` anchor genesis writes (`resolvePrincipal(from)`; node-name convention when no binding was vetted) and drops a ballot whose `agentId` is not that principal.

The same binding now guards the ledger-push leg: `state.push` called `mergeTopic` with the whole snapshot, adopting foreign ballots unguarded - probe-verified `peer-c` stuffed a ballot for `victim-agent` via `state.push` and the owner counted it (`labs/probe-push-injection.js`). `mergeTopic` gained an optional `admitVote(agentId)` filter, and the push dispatcher admits only the sender's own ballot. A `pull` (a deliberate read from a chosen owner) is unchanged, as are all existing `mergeTopic` callers.

### Fixed: `lib/agora-sync.js` - a node can no longer SELF-intro to forge its own principal
`member.intro` (the ring-admission leg genesis broadcasts) adopted `{name, agentId}` into the receiver's registry, and `resolvePrincipal` treats a `kind:'ring-member'` entry as a VETTED identity. A registered peer could therefore self-intro with any `agentId`, forge a vetted principal, and then vote as it - bypassing the identity bind above. An intro introduces OTHER nodes; a node never introduces itself, so a self-intro (`member.name === from`) is now refused. Probe: `labs/probe-intro-self-spoof.js`.

### Fixed: `lib/agora-sync.js` - the gossip summary resolves the asker's VETTED principal, not the node name
`gossip.request` keyed its scoped-topic filter on the crew node NAME, while `msg.request` and `status.request` resolve the vetted principal. Membership is by agent id, so a member node whose crew name differed from its principal was wrongly denied its OWN scoped topics in the summary (fail-closed, but wrong). The filter now resolves `_senderPrincipal(from)`, matching the other legs.

### Fixed: `lib/agora-sync.js` - a scoped ledger is no longer leaked to a non-member through `state.request`
`state.request` answered a registered peer with `consensus.exportTopic(topic)` - the FULL ledger, votes and voter identities included - and relied on the crew-bus envelope gate to drop scoped traffic. But that gate reads TOP-LEVEL `payload.scope`, while the reply NESTS the ledger (`payload.ledger.scope`), so the gate never saw it: probe-verified a registered peer outside the scope received the complete scoped ledger (`labs/probe-state-scope-leak.js`). The owner-side handler now resolves the asker's vetted principal and withholds the ledger as `null` (indistinguishable from not-found, the leg's stated design) when the scope denies.

Pins: `tests/agora-distributed.test.js` (two FLIP pins - the vote-leg spoof and the push-leg injection - each fail pre-fix, pass post-fix); `tests/genesis-ring.test.js` (the self-intro refusal, plus a legit intro of another node still adopting); `tests/agora-hygiene.test.js` (the gossip principal resolution, fails pre-fix); `tests/agora-sync.test.js` (the scoped-ledger withholding, fails pre-fix). Registry rows in `tests/agora-distributed.test.js` + `tests/mcp-agora-sync.test.js` now carry the vetted `name`->`id` binding genesis writes.

## [0.8.6] - pass 386 (the first real cross-install run - two installs federate, and the carrier stops refusing its own artifact)

### Fixed: `lib/carriers.js` - a lane's own `encode()` output is now a legal artifact for that lane
`decode(lane, encode(t, lane))` used to throw `E_CARRIER_SHAPE`: every carrier's `encode()` wraps its artifact in a `{ carrier, kind, <field> }` object, but `decode()` was handed that wrapper and expected the bare payload, so the artifact a lane had just emitted was refused by the same lane. Callers had to know each lane's private field name (`json.json`, `nsc9.frame`, `stone.envelope`, `svg.svg`, `qr.png`). The top-level `decode()` now unwraps a lane's own artifact back to its payload (and carries the svg `stonePassword` through), so `decode(lane, encode(t, lane))` round-trips on every lane. The unwrap is strictly additive: a raw payload still rides as before. Pin: `tests/carriers-pass.test.js` (FLIP, discriminating).

### Fixed: `lib/market.js` - a query search no longer crashes on a listing with no title/summary
`market.search({ query })` called `l.title.toLowerCase()` / `l.summary.toLowerCase()` unguarded, so any listing that carries neither field threw an uncaught `TypeError`. The mesh's own `crew-pin` listings set no `summary`, so a query search over a store the mesh had touched crashed. Search now reads an absent title/summary as empty and matches only the fields that exist. Pin: `tests/market.test.js` (discriminating).

### Added: `labs/mesh/cross-install-real-run.js` + `tests/cross-install.test.js` - the first two-install federation
Two INDEPENDENT vant installs, two brains, two repos, federating over the layer vant already ships (not the same-disk JV harness). Install A (`vant`) hosts: `genesis.create` mints the pair secret (handed to the peer out-of-band), forms the JV org model, opens the joint topic, casts its own ballot, and mints the triage pin (a `traveler`). Install B (`cairn`) joins: `genesis.join` with the out-of-band secret (the ack proves both sides booted the same key), casts a REMOTE agora ballot over the HMAC crew bus, then picks the traveler off a carrier, verifies it, advances its own station (the triage verdict), and carries it back; the host verifies continuity across both stations. The run exercises both transports a real install pair rides: the LIVE WIRE (crew bus) and the GAPPED LANE (the traveler over a carrier - no socket at all; here a file, in production a git commit, a stone, a scan frame). 6/6 phases. The suite test builds a HERMETIC peer install (its own `lib` + its own brain) and runs the harness against it, so the capability is pinned, not just demonstrated.

## [0.8.6] - pass 383 (the release lane waits for the release it verifies, vant#343)

### Fixed: `.github/workflows/release.yml` + `scripts/verify-release.cjs` — verify stops racing release, and the attach step actually runs

`verify` declared `needs: publish` only, so on a fresh tag cut it ran **concurrently** with `release` and judged the npm registry and the GH release before either had settled - red-flagging a publish that had already landed (first seen on the sibling `packstruct` v1.1.0 pilot; both legs went green on a manual re-run). `verify` now declares `needs: [publish, release]`, and its `if:` is unchanged, so it still stands alone in verify-only mode. The same shape had already landed family-wide (crashtest, packstruct, govstruct, eyestruct, prestruct, monoforge, freestruct, poststruct, gistory, coreforge) - vant was the straggler.

The same pass fixed a second defect in the attach step: its env used single-brace `${ needs.publish.outputs.version }` instead of `${{ ... }}`, so both values interpolated **literally** and the step's `npm pack "vant-os@${ needs... }"` could never resolve - the step burned its whole poll budget and exited 1 on every cut. The step also gained the `GH_TOKEN` its closing `gh release upload` authenticates with (every family sibling carries it; vant did not).

Both poll budgets widen to the family values: the release-attach poll `24 x 5s = 120s` -> `60 x 5s = 300s`, and the registry poll default in `scripts/verify-release.cjs` `20 x 6s = 120s` -> `60 x 6s = 360s` (the `VERIFY_RELEASE_ATTEMPTS` / `VERIFY_RELEASE_DELAY_MS` knobs stay overridable). `tests/release-workflow.test.js` is the receipt: five assertions that each fail on the pre-fix shape (the race, the literal-expression typo, the missing `GH_TOKEN`, and both budgets).

## [0.8.6] - pass 382 (start arg-slice - `--brain-name` reaches the seed again, vant#353)

### Fixed: `bin/start.js` — `vant start --brain-name <x>` seeded the DEFAULT brain

The dispatcher (`bin/vant.js`) spawns `start.js` with `process.argv.slice(3)` (dropping the `start` verb), but `bin/start.js` `main()` also read `process.argv.slice(3)`. The double slice was off by one: the first flag after the verb was eaten, so `vant start --brain-name openhands` arrived as `['openhands']`, `_resolveSeedTarget` never saw the flag, and the seed silently landed on the default brain (`vant`). Every sibling bin script (`brain.js`, `health.js`, `migrate.js`, `sync.js`) already used `slice(2)`; `start.js` was the lone outlier. It now reads `slice(2)` too. `--seed-starter`/`--no-migrate` looked fine only because losing a boolean is silent; a lost `--brain-name` value is not.

The migrate-onboard-journey suite invoked `bin/start.js` DIRECTLY, so it never exercised the dispatcher slice and missed this. `tests/start-brain-name-dispatch.test.js` drives the real `vant start` path through `bin/vant.js` and pins both halves: the NAMED brain is seeded, and no stray default brain appears.

## [0.8.6] - pass 381 (CI trigger - every PR into axolotl gates again, vant#349)

### Changed: `.github/workflows/test.yml` — the PR trigger adds `axolotl`, so all axolotl PRs run CI

The `pull_request` trigger listed only `[main, staging]`, so a work PR into `axolotl` (the dev branch) ran no CI. That was a deliberate speed trade: CI was slow, and the minutes were not worth spending on axolotl PRs. CI is fast now, so the gate goes back on. The PR trigger is `[main, staging, axolotl]`.

PR CI keys on the PR's **base**, never its head, so listing `axolotl` covers *every* PR into it - `agent-*`, `fix/*`, or any other head name. The head branch never enters the filter, so no head-pattern list could have expressed this. Integration and promotion PRs (`staging`, `main`) are unchanged. `docs/operations/ci.md` (trigger table, embedded shape, prose) and `AGENTS.md` (the branch-slate note) move with it.

## [0.8.6] - pass 380 (pack-lane residue + the audit host profile, vant#328)

### Fixed: `packs/public/vant-leisure/index.mjs` — the pack reaps its own scratch brains

The pass-378 suite lifecycle stopped `tests/*` leaks, but the pack lanes still minted scratch brain dirs (`leisure-pack-row`, `leisure-pack-empty`) through the real run root, and a direct `npx crashtest run` bypasses the sweep sandbox that used to reap them. The leisure pack now resolves its scratch paths at arm time and removes the ledger plus its brain dir in every row's `finally`, with a process-exit hook as the net for an early return; the dir is removed only when empty, so real brains are never touched. `tests/crashtest-packs.test.js` pins the post-run absence (430 checks green).

### Changed: the packstruct audit host face takes crashtest 1.3.0's host profile

`scripts/audit-host-loader.js` now loads the conformance bundles with `validateProfile: false` — the host-face path crashtest 1.3.0 added for packstruct SPEC §7 — and enumerates the bundle's pack dirs because 1.3.0's root scan does not forward the option. That closes the old `clean` and `env-claims` pins from pass 379 (both now load), and exposes three SPEC §2 manifest norms crashtest still does not enforce: empty description, name/dir mismatch, and undotted version. Those three are pinned individually in `scripts/audit-packs-gate.js`; `npm run packs:audit` exits 0 with 9 cases (6 honored, 3 pinned upstream gaps).

The face tries the honest ROOT scan first and falls back to per-dir enumeration only when the root throws — the enumeration is the 1.3.0-pin workaround (crashtest `main` already forwards the option, unreleased at this pin), so the face needs no further change once a cut carries it. A manifest refusal throws on both paths, so the refuse bundles still exit non-zero. `tests/packs-host-loader.test.js` pins the face's two directions against the real engine (a profile-minimal accept bundle loads, an unsupported `schemaVersion` refuses, a missing path exits 2); the accept case fails against the strict load, proving the test bites.

The docs pipeline's `freestruct` pin also moves `1.2.0 -> 1.3.0` in `docs/package.json` + lock, matching the docs-lane version pass 379 named.

### Fixed: the packstruct feed pin and the receipts move with the 9-case corpus

The pass-380 restamp left two readers behind the new 9-case corpus. `web/home/test/struct-feeds.test.mjs` still capped `honored + pinned` at the old 8-case total (red CI on the branch), and the `packs/README.md` live-corpus receipts still showed the pre-advance `8 pack(s) / 48 id(s)` lint and the old one-row `clean` audit. The pin now reconciles the counts to the total the feed's OWN finding states (every case is honored or a named pin) instead of a hardcoded corpus size, so a future corpus move re-pins from the feed rather than a magic number; the receipts restamp to the measured `24 pack(s) / 333 id(s)` and the `6/9 honored, 3 pinned` audit.

### CI note: no parallel speedup yet

crashtest 1.3.0's `--concurrency` only races rows that declare `isolated: true`; `packs/` has no such row, and the CI gate's contract table / run root are custom serial drivers, so the new flag does not shorten either job. The library-heavy phase B remains the wall; opting rows in would be a separate isolation pass, not a flag flip.

## [0.8.6] - pass 379 (family pins - the devDependency cuts advance to the family floor)

### Changed: family devDependencies + CI pins advance to the current cuts

Every family devDependency moves to the current cut: `crashtest ^1.2.0 -> ^1.3.0`, `eyestruct ^1.0.0 -> ^1.1.0`, `packstruct ^1.0.0 -> ^1.1.0`, `poststruct ^1.0.0 -> ^1.1.0`, `govstruct ^1.0.0 -> ^1.1.0`, and `monoforge ^0.9.0 -> ^1.1.0` (the last two were never advanced off the 0.x/1.0 line). `web/home` moves `prestruct 1.2.0 -> 1.3.0` (the SSRF-guard security round), and both lockfiles re-resolve to the new cuts.

CI moves off its floats: the `eyes-spot` lane's `npx -y eyestruct@1` becomes `eyestruct@1.1.0` (a bare major floats the engine), the `docs` lane's caller SHA moves to freestruct v1.3.0 (`7dfb172`) with `freestruct-version 1.2.0 -> 1.3.0`, and the test-workflow step comments name the new cuts.

### Changed: the prestruct floor guard moves to `^1.3.0`, and the vendored engine copy refreshes

`scripts/check-prestruct-pins.cjs` FLOOR moves `1.2.0 -> 1.3.0` and the guard's battery gains the inverse case (the old `^1.2.0` floor now fails). The vendored `web/home/src/islands.js` header moves to `prestruct@1.3.0` — the body already matched the 1.3.0 engine byte for byte, so only the version line moved.

### Changed: the dependency-ledger census and the compliance map move with the pins

`scripts/audit-deps.js`'s `FAMILY_PINS` table and `govstruct/compliance/vant.json`'s `pin` fields both still recorded the pre-advance cuts (`monoforge 0.9.0`, `crashtest 1.1.0`, the rest `1.0.0`). The `lint:deps` census cross-checks them against the declared carets, so the advanced pins turned a stale ledger into a red gate — `pin:family` and `lock:family` both flagged `monoforge`. Both now record the current cuts (`crashtest 1.3.0`, `eyestruct`/`govstruct`/`monoforge`/`packstruct`/`poststruct` `1.1.0`); `npm run lint:deps` is PASS.

### Changed: the packstruct conformance gate tracks packstruct v1.1.0

`scripts/audit-packs-gate.js` pins `packstruct@1.0.0 -> 1.1.0` and its expected corpus size `8 -> 9`. The v1.1.0 corpus adds the SPEC-2 `env-claims` accept bundle, which crashtest's scenario-profile loader refuses for the same reason it refuses `clean` (a manifest-level accept case that fails the scenario contract at load), so the allowlist gains the `env-claims` row and the gate stays honest: 7/9 honored, both gaps pinned to the one upstream engine finding.

## [0.8.6] - pass 378 (test-harness hygiene - the suite that mints a scratch brain reaps it, vant#328)

### Fixed: `tests/*` — scratch brains no longer outlive the suite that minted them

The pass-328 heap sweep found ~110 timestamped scratch brains (`ag-test-*`, `ht-test-*`, `rls-test-*`, …) left by test runs. The sweep janitor only reaps mints made during one full sweep, so direct suite runs, fixed-name mints (`qc-*`, `p9x-*`, `gstest`) and killed shards leaked forever. `tests/scratch-brain.js` now owns the suite-local lifecycle: `scratchBrain(name)` validates the name, points `VANT_BRAIN` at it, and reaps exactly that dir from `models/private` + `models/public` on process exit — real brains and hostile names refused, silent and idempotent so cleanup never masks a suite result. Every scratch-minting suite uses it, and the audit suites reap their child-process brains in a `finally`; the sweep-level autoreap stays the net for SIGKILL/timeout residue. Pinned 5/5 in `tests/scratch-brain.test.js`.

## [0.8.6] - pass 377 (home identity - the brand graph states the affiliation too, vant#261)

### Changed: `web/home/ssr.config.js` — the maintainer Person carries `worksFor` Creadev.org

The docs identity block (pass 376) states the affiliation in schema.org terms: founder `Creadev.org` on the Organization graph, and the maintainer's `Person` with `worksFor` pointing back. The home site's owner-face brand graph baked the maintainer `Person` without that relation, so two surfaces told slightly different stories about the same identity. The home graph's `Person` now carries the same `worksFor: { @type: Organization, name: Creadev.org, url }` — one affiliation, stated identically everywhere it is claimed, with the pin updated in `test/config.test.mjs` (the owner-face JSON-LD contract now asserts the relation as part of the Person shape, not as an incidental extra).

## [0.8.6] - pass 376 (docs identity - founder + maintainer JSON-LD into the freestruct config, vant#261)

### Added: `docs/freestruct.config.yml` — the identity block the docs bake could not carry

Vant's docs site carries no authorship: the Jekyll `_layouts` own titles and descriptions by design (the missing-only contract), and the freestruct post-render layer's identity keys were never configured. The engine's schema has the exact two seats for it: `author` (ships as the schema.org founder on the Organization JSON-LD the engine already injects) and `jsonLd` (custom structured-data blocks appended to the injected set, missing-only everywhere). The block now reads truth: `author: Creadev.org` as the founder, and a custom `Person` JSON-LD for the maintainer (`dhaupin`, resolved to the GitHub profile, `worksFor` Creadev.org) — one block, every baked page, machine-readable schema.org graph. Verified with the pinned engine itself: `npx freestruct validate` exits 0 with no config warnings (unknown/retired keys never die silently — the loud-diagnostic posture confirmed the exact-seat naming).

## [0.8.6] - pass 375 (pin discipline - the plate determinism comparison strips the per-call stamp, vant#260)

### Fixed: `tests/board-plates.test.js` — the never-mutates pin cannot flake on a clock boundary

The pass-372 suite's never-mutates pin compared two `plates.renderPlate()` exports byte-for-byte to prove the export is immutable — but the export legitimately carries `renderedAt`, a per-call millisecond stamp, so two consecutive renders landing on either side of a clock boundary produced a 1ms-differing payload and the strictEqual flaked CI (run 42146929417, sweep shard 4 on the wave-21 promotion merge). The pin's intent is immutability of the ROW CONTENT, not of the stamp; the comparison now strips `renderedAt` from a local copy before the strict compare. Discrimination unchanged: the mutator-verb census, the viewer-independence, and the row-identity holds all stay; the pin still fails if an export ever carries row mutation or unselected fields — only the legitimate per-call stamp is exempted. Verified: 4/4 standalone greens, then the exact CI sequence (tests/ci.js seed + shard 4/4) run twice, both 59/59.

## [0.8.6] - pass 374 (the carriers pass - countersigned station records, declared-absent payload lanes, party pod holds, vant#341)

### Added: the countersigned station record — every stage datable (vant#341 §1)

carry() always walked CHECK (the scope lineage gate), RISK (the single-use approval burn) and AUDIT (the bus + trail) per station — what the certified letter never produced was the DATABLE PROCESS RECORD. It does now: every stage of `carry()` emits a countersigned row `{ stage, who, heldBy?, templateRow, receiptRef, at, verdict }` onto `report.records` — who ACTED (individual identity always), the hold (the pod when the stage rides one), the matched bill row (only DECLARED fields, a pod mirrored as its sorted member set, a template-less route mirroring the house wildcard `{ by: '*', op: '*' }`), the receipt reference (the SEED letter's root id + the landing seq — `rootId:seq`, the stable meterable hook integrators price routes from; per-step ids are the ledger's business, not the meter's), the timestamp, and the verdict: `'pass'` or the TYPED refusal code. Every refusal is countersigned too — a refusal is never silent, it datables. Template rows may make their record BINDING (`record: 'required'`): a letter whose required stations were not countersigned `pass` is NOT built (`report.built: false` with `report.unbuiltRecords` naming the stages), exactly like a reordered stage refuses — the bill's record duty is followed whole.

### Added: `gdscript` + `binary` on the roster — the declared-absent payload lanes (vant#341 §2)

Real operations also move payload PROCEDURES (PLC scripts, .gd mods, data patches) with their paperwork. Two lanes join the roster following the qr/png declared-absent pattern verbatim — the roster names its own holes, nothing pretends, `carry`-/`template`-invariants untouched: `gdscript` (family payload, carries `code-gdscript`) - a GDScript payload rides the stone frame (`VSTN:1:<seal>:<ctext>`) as a TEXT artifact, the control-byte ban fitting a .gd source naturally; `binary` (family payload, carries `payload-binary`) - base64-in-stone inside the existing 256 KiB ceiling (STONE_MAX_CTEXT), integrity-sealed carrier-side, the mesh/pod lane staying the named carrier above it. Both verbs encode/decode/matches REFUSE TYPED (`E_CARRIER_CARRIER`) until a runner is bound: carriers carry, runners run — a lane that cannot run stays silent; when a runner contract lands, only these entries re-open, nothing else changes.

### Added: party routes — the pod hold rides the pod, the identity stays individual (vant#341 §3)

Multiple agents operating AS A PARTY, each stage possibly needing a DIFFERENT member: `by` now accepts a peer set (an array of named members — the pod hold) with `actingBy` naming the member who acts at that station. The station RUNS as an individual on the wire (`advance({ by: actingBy })` — CHECK resolves the ACTING member's scope exactly as before, the single-use approval burns at their hand), while the route report and the station records carry BOTH: `by` = the individual, `heldBy` = the pod. The bill (template) declares the hold WHOLE: a pod row matches a pod hold as a SET (order is the pod's business, membership is the bill's), a solo row stays solo — pod↔solo or solo↔pod refuses typed `E_CARRIER_TEMPLATE` before anything moves (a hold is named whole, never halfway); an unnamed pod member or an `actingBy` outside the pod or missing on a pod stage refuses typed `E_CARRIER_SHAPE`. Fail-closed unchanged: a refused stage drops the packet and `replay()` certifies where continuity stopped — the record now shows exactly who did and did not countersign it.

### Tests: `tests/carriers-pass.test.js` — 14 pins, discriminating

Each ask pinned as FLIP against a record-less / solo-only / roster-without-lanes tree: the roster honestly names both payload holes (typed refusals on every verb, blockers naming the missing runner, built-ins untouched); landed stages are countersigned with the bill-row mirror, the rootId:seq receipt (unique per stage, anchored to the seed letter) and the honest wildcard mirror for template-less routes; a mid-route refusal (the RISK lane) is countersigned typed at its stage; `record: 'required'` builds when satisfied and names its unbuilt stages when missed; pod holds ride with `actingBy` + `heldBy` (identity individual on the packet ledger), refuse an unnamed/malformed/outside acting member, and the bill matches pod sets order-insensitively while pod↔solo deviations refuse typed before anything moves; a mixed pod+solo multi-stage letter builds with all records passing and the walk clean. Regression parity pinned against the pass-260 template law: deviations throw typed before routes move (they never return half-reports). audit-round6 (18/0), mcp (34/0), and the whole wave series green beside it; changelog pass-374 + docs funnel 6/0 + 4/0.

## [0.8.6] - pass 373 (the boost lane - feature-duration windows buy display time, never rank, vant#340)

### Added: `lib/boost.js` — the rank-neutral monetization primitive for surfaces

Wherever hosted communities run their own surfaces (the wave-F channel + plate world, #339), the demand arrives immediately: "show mine more." The naive answer - bought RANK order - poisons the surface, paid placement over organic order being a canonical trust-destroyer. Wave G writes the rank-neutral answer instead: **a boost buys display TIME, never rank** - the purchasable is a bounded window (`record({ id, channel, rowId, by, seconds })`), the organic order is never touched (the export carries no ordering verb at all; one window per cell at a time, checked as a SPAN intersection so a candidate starting after a cell's busy-until is a fresh purchase, not a stack), and tolerance runs both ways: extend by REPLAYING the same id - the same id with the same intent returns the SAME window unmoved, flags `replayed: true` honestly, and emits no second `boost:recorded` event (an audit journal that never double-counts the sale) - while the same id with a DIFFERENT intent refuses typed `E_BOOST_ID_CONFLICT` and a fresh id over a span-crossing cell refuses `E_BOOST_OVERLAP` (money cannot stack a row's clock). Boosted rows SELF-IDENTIFY through engine-added structure only: `plates.render` now adorns live windows as `row.boost = { id, until }` plus a `featureWindow` export (boostId + until per boosted derive id) - no seller copy exists anywhere on the purchase surface to leak, the same no-free-text discipline as the plates law it rides. Tenancy is BOOST-NEUTRAL: the window list (`active({ viewer })`) and the render marker are computed THROUGH the owning channel's own visibility gate - a boosted gated row is withheld from an unauthorized viewer exactly like the unboosted one was (withheld-and-counted, never leaked, the feature window obeys the same gate as the rows), and the marker rides only rows that already passed tenancy at the plate. The purchase binds a PLATE-REGISTERED channel (a phantom surface refuses `E_BOOST_UNKNOWN_CHANNEL`), windows are seconds-bounded (positive, finite, <= 365d or `E_BOOST_WINDOW` - a window, not a lease), `by` names the buyer (accounting names its sale), and events ride the bus in the typed economy-events pattern (`boost:recorded`) so integrators audit the feature window the same way they audit the sale; `audit()` serves the sorted closed journal and the export shares the plates module's spine rules (refusal codes ride the `errors.CODES` table, no phantom names). Wave-F parity verified: its 10 pins stay 10/0 with the adornment live (an unadorned render is byte-deterministic, the boost rides outside the template fields).

### Tests: `tests/boost-lane.test.js` — 13 pins, discriminating

The four laws are each pinned as FLIP pins against a pre-fix tree (module absent, or a stack-anything / silent-double-record / tenancy-blind variant): the window purchase is a unit-shaped record with real span math; the replay returns the SAME window with exactly ONE recorded event; the same id with a different intent refuses; a second live window over a busy cell stacks NOTHING while another ROW is unaffected; expiry is real (a now past the span sees only fresh windows, a span-crossing candidate refuses); tenancy at the window is the owner's gate verbatim (unauthorized viewer: withheld + honest count; authorized: present); the plate marker + featureWindow ride together and obey the same gate the render ran (a boosted gated row leaks nothing, nothing reorders for it); and the journal never double-counts. Controls pin phantom-surface refusals, completeness/window-bounds typed edges, bare-render byte-determinism with an honestly empty featureWindow, and code-table membership (no phantom codes). Pre-fix: the suite refuses to load the primitive; post-fix 13/0.

## [0.8.6] - pass 372 (the publication primitive - channels carry typed engine rows, plates render them read-only, vant#339)

### Added: `lib/plates.js` — one typed publication primitive for player-run surfaces

A store-front, a guild schedule, an auction board, an event calendar - downstream kept hand-rolling the same unifier over organs vant already owned (listings, claims, chapters, envelopes, typed events). Wave F writes the primitive itself. **CHANNEL** = a row family a module already generates, registered with its owning module id and a `rows()` provider the plate calls fresh at each render; provenance rides a deterministic derive identity (`${channel}:${rowId}@${version}`) so any reader caches and rehydrates without trusting a copy. **PLATE** = a read-only rendered view over 1..8 channels, and the three laws are structural, not aspirational: (1) template fields only - a template maps an output field to a row-field SELECTOR, and authorial content at render time (string literals, embedded objects, markup) refuses typed `E_PLATE_TEMPLATE`, so a render can never grow a new injection surface; (2) tenancy enforced at the plate, fail-closed - a channel declares its tier honestly ('public' or a `gate(row, viewer)` callable), and an undeclared tier is refused at registration (`E_CHANNEL_VISIBILITY`) rather than reading as public by default; a row the viewer cannot see is WITHHELD and counted, never leaked and never re-shaped; (3) the plate never mutates - the export carries no write verb for rows (the only `clear` is the test seam beside it, the suite pins the export shape), every write path stays in the owning module. Render output is deterministic (rows sorted by derive id), JSON-safe by construction, and exposes ONLY the template fields plus derivation - unselected row fields never leave the plate. Typo grammar for the double-blind: the refusal codes ride the `errors.CODES` table (E_CHANNEL_INPUT / E_CHANNEL_DUPLICATE / E_CHANNEL_ROWS / E_CHANNEL_VISIBILITY / E_PLATE_INPUT / E_PLATE_DUPLICATE / E_PLATE_UNKNOWN / E_PLATE_UNKNOWN_CHANNEL / E_PLATE_TEMPLATE), the typed-error convention wave A sealed. The naming reconciliation came from vant#341's confession and settled per its own gate: PLATE stays the reader layer's verb (render), CARRIER stays the process layer's verb (carry, lib/carriers.js) - two layers, one word each, and this module renders while that one moves.

### Tests: `tests/board-plates.test.js` — 10 pins, discriminating

The three plate laws are each pinned as FLIP pins against a pre-fix tree: undeclared visibility refuses (and a ghost half-registration is impossible), template-field-only render (unselected `owner`/`tier` fields never ride the output), authorial text (string or object literal) refuses typed, tenancy withheld-and-counted for an unauthorized viewer while the authorized viewer sees the row and an honest `0 withheld`, and the export carries no write verbs beside `clearState`. Controls pin the stable provenance derivation across renders, multi-channel plates (a `since` filter rides the rows' own `at`), typed code-table membership (no phantom codes), and deterministic reading order. Pre-fix (module absent + codes table prior state): the suite refuses to even load the primitive - 10 fails; post-fix 10/0, and the whole memory suite stays green beside it.

## [0.8.6] - pass 371 (the economy seam - the credit-side ledger, the market tape, typed economy events, and the world-base connector contract land, vant#337)

### Added: `lib/ledger.js` — the credit side of the economy's books

lib/settlement.js's own header admitted it: the claims ledger records that a settlement happened but never answers "what have I earned, and what am I holding?" The ledger module closes that half. Its law is settlement's law verbatim - the owner's record is evidence, not income: a credit is a DERIVED row that names the settlement/trade ref it derives from, and refs are unique (a settlement becomes income exactly once - a double-credit is a typed E_LEDGER_DUPLICATE refusal, not a silent second entry). Amounts are cents-clean, capped, and positive-finite or refused; hydrate/persist follow the settlement pattern (merge-only adoption, seen-but-absent tombstoned); balance/history are read-only; every credit emits `economy:ledger.credited` on the bus.

### Added: `settlement.tape(listingKey, opts)` — price discovery for programs

A read-only export over settled owner-claims, per listing key: the realized trade count, the last-N realized prices, and a MEDIAN that publishes only above its guardrail (fewer than 3 realized claims is not evidence - a two-number median is noise dressed as a price, so the report names WHY it withheld). Tenant-gated like the publish-only trail exports: a scoped claim stays invisible to an ungated viewer, the scope machine decides who counts. No settle write path and no new trust rides the tape.

### Added: `lib/connectors/world-base.js` — the world-shaped connector contract

The connector base classes covered language compute and hosted services; a foreign WORLD is neither. The contract is declared upstream so downstream integrators and the transit machinery speak the same three verbs - identities() (the principal map), inventory() (a scoped read/export), txForward() (the tx-root stream a consuming ledger adopts through refs) - while vant itself stays world-agnostic. The base class is contract, not half-implementation: instantiating it and calling a verb refuses typed instead of silently no-opping, and the manifest (contract()) is machine-readable.

### Verification

tests/economy-seam.test.js carries 7 pins (the ledger ref law, the persistence read-through, the bus event, the tape count/median/guardrail/tenancy, the connector contract's no-op refusal). Adjacent suites hold: settlement 10/0, mesh-status 7/0. Wave E of the Synmergia port-review adoption (#337); remaining series items are the channel/board primitive naming + primitive (#339/#341), the boost lane (#340), and the carriers pass (station records, payload lanes, party routes - #341).

## [0.8.6] - pass 370 (the publish-only exports - the forum decision trail becomes a read-only artifact and consensus learns the reconcile report, vant#335)

### Added: `forum exportTrail(thread, opts)` — one derivation, many readers

The durable decision log behind threadDecisionTrail exports as a read-only artifact: json rows only (the format gate names 'json' as the whole supported surface — the machine-readable contract IS the export; clarifying renderings belong outside the engine), an optional `since` filter on vote timestamps, and an optional voters-digest withhold (`withholdVotes: true`) for audiences that need the outcome without the voter names. A publication-backed thread rides the EXACT same tenancy gate the vote-carrying read path uses (`_publicationVisible`, pass 87 rules) — fail-closed to an anonymous reader (E_FORUM_VISIBILITY), so a publish-only channel cannot leak a gated row either. No write path and no vote surface is exposed by the mode.

### Added: `consensus reconcile(topic)` — a health report, roots not ballots

The cross-process merge unions votes and carries reap tombstones, but the surface never answered "do our ledgers agree". reconcile(topic) reports, per reachable tier (hot in-memory + the disk snapshot row each hydrate would load), the topic's deterministic row hash, vote-row count, and reap state, plus the first divergent row id on divergence — and DELIBERATELY no voting and no automatic repair: the caller (tenant) decides what reconciliation means. Tombstone discipline is kept in the report itself: a converged reap reads as agreement (both tiers dropped the row) while still naming the tombstone, and a tombstoned topic can never read as resurrected.

### Verification

tests/forum-consensus-exports.test.js carries 8 pins; ALL flip by stashing the lib/forum.js + lib/consensus.js fixes (verified pre-fix), and the adjacent suites hold green post-fix (forum-decisions-persistence 12/0, ledger-persistence 5/0). Wave D of the Synmergia port-review adoption (#335); the economy seam (#337: credit-side ledger, market tape, typed economy events, world-base connector) is the next pass.

## [0.8.6] - pass 369 (the market settles by the record - vend-able settle contracts, the settle-verifier seam, and the trust layer as a per-tenant opt-out, vant#333/#334)

### Added: vend-able settle contracts (deterministic settle without buyer discretion)

bin/market settlements used to put the go/no-go squarely on the buyer's hand. Now a skill listing can carry a settle contract - a template object whose typed clauses (payloadIncludes tokens, payloadLength bounds; nothing else is accepted) the DELIVERY PROOF must match - and the buyer's confirm key only triggers the deterministic re-verification: the record decides. An unmet clause refuses typed (E_SKILL_CONTRACT carrying the unmet list) with the escrow semantics untouched - the hold releases, no debit, no penalty - and refute never consults the record (the release path stays the buyer's own hand). The contract is buyer-visible on skillStatus; contractCheck(tradeId) reads the deterministic evidence before the key is spent. A generic listing carrying a contract is refused fail-closed.

### Added: the settle-verifier seam (registered per trade)

registerSettleVerifier(tradeId, verifier) attaches a deterministic judge whose verdict (confirm | release) IS the settle decision when the buyer's confirm fires. A throwing or non-deterministic verifier withholds settlement typed (E_SKILL_VERIFIER) - the hold stays, no debit ever moves - and a seam-ruled release never bites the seller's trust feed (the seam's release is not a buyer complaint).

### Added: the trust layer as a per-tenant opt-out

The market.trustMode config key (off | record (default) | full) is consulted at every trust write/read site inside the market: 'off' writes no feed, reads no reputation (skillStatus surfaces sellerReputation: null and the trade path skips the score checks), while holds, scarcity counts and sweeps behave identically. A stray config value reads as 'record', so a typo can never silently disable the watchdog writes - and trustWritten tells the truth about an attempt (false under 'off', not accidentally true).

### Verification

tests/market-settle-contracts.test.js carries 9 pins on the skill surface; 8 are finding-shaped (flipped by stashing the lib/market.js wave-C fixes, verified by stash) and the refute-never-consults control holds both ways by design. The existing tests/market-skills.test.js suite holds 23/23 green. Wave C of the Synmergia port-review adoption (#333 + #334); #335's forum/consensus exports are the next pass.

## [0.8.6] - pass 368 (the srv wire contract becomes a supported interface — contract:1 negotiation marker on /health plus the contract doc, vant#338)

### Added: `lib/connectors/SRV-CONTRACT.md` - the supported wire interface of the language sidecars

The smallest port-review asks (#338) was mostly a documentation ask, and it landed exactly as proposed: the rust-srv / julia-srv wire shape (GET /health, POST /eval {token, code}, POST /stop {token}, their bodies, their error shapes, and the loopback single-token threat model) is now a declared supported interface in one contract doc, so a downstream integrator can mirror it for another language instead of reverse-engineering a sidecar. No behavior changed.

### Added: the `contract: 1` negotiation marker on `/health`

Both sidecars now answer `{"ok":true,"lang":"<lang>","contract":1}` — integrators negotiate on the marker instead of guessing, additive fields stay inside the same version, and a breaking wire change is a bump. The shared runtime (`lib/sidecar.js` `healthy()`) still probes `ok === true && lang === spec.lang` and never the whole body, so the marker rides under it harmlessly; its header doc now names the contract. Headers of both sidecars declare the supported interface.

## [0.8.6] - pass 367 (memory standing, wave A of the Synmergia port-review series: the durable state class, tombstone receipts, and the multi-writer declaration land, vant#336)

### Added: `memory.state(key, value, { durable: true })` - the standing class

The port review read the unified memory module and asked what it takes to run a small economy on it. The answer for memory is three additive flags, one at a time, with the default behavior untouched. Standing facts (reputation, indebtedness, holds, membership) now have a class of their own: a durable row carries no expiresAt at all, so it survives every read-time sweep and every cold read, and the only release is an explicit forget — standing that decays on a TTL timer is indistinguishable from a bug. The law has teeth: a durable row with a TTL next to it is a confused pin and refuses typed (MEMORY_INPUT_INVALID); a default (TTL) overwrite of a durable row refuses typed too, because a silent downgrade re-arms decay with no receipt — replace standing only with another durable:true write, or release it properly.

### Added: `memory.forget(key, { receipt })` - the tombstone receipt

Erase is loud since the B0 tombstones (#249); now it is datable. The receipt is template-shaped - reason (the why) and an optional stable reference - and it stamps the residue itself with at and by, so a forgotten hold, warrant or membership reads back as data, not silence. For a durable row the receipt is mandatory (MEMORY_FORGET_RECEIPT_REQUIRED when missing), because standing that is erased silently is indistinguishable from theft. Ordinary (non-durable) rows keep releasing exactly as before, receipt optional. The residue of standing keeps the durable marker as residue metadata - this row WAS standing - while reads stay gone.

### Added: `memory.state(..., { multiWriter: true })` - the contested-by-construction declaration

A note namespace can now be declared multi-writer: the flag records on the row, carries forward through the note-envelope merge the way the writers union does, and surfaces on every envelope read. The module still never adjudicates - disjoint writers flag a conflict exactly as before; the declaration only makes the contestedness legible to later readers.

### Verification

tests/memory-durable.test.js carries 7 pins, ALL discriminating - stashing the lib/memory.js + lib/error.js fixes flips every pin pre-fix (verified by stash), and the existing tests/memory.test.js suite holds green post-fix (29/29). Typed refusals ride two new canon codes (MEMORY_INPUT_INVALID, MEMORY_FORGET_RECEIPT_REQUIRED), values mirroring the names. Series context: this is wave A of the downstream design-note adoption (#333-#341); #338's srv-contract pin is the next pass.

## [0.8.6] - pass 366 (audit round 9 follow-up: the verdict surfaces get
their own crashtest pack — the class is now attacked from the outside, in the engine's own verdict language)

### Added: `packs/public/vant-verdict-surfaces` — the allow/deny verdict surfaces (10 oracles)

The round-9 fix (pass 365) pinned the class in `tests/rls-op-classification.test.js`. This pack is the class's crashtest HOME, so the packstruct census counts it and the engine attacks it from the outside: the packstruct census moves 23 packs / 322 ids → 24 packs / 333 ids, and the crashtest ledger 299 rows / 116 REFUSED → 309 rows / 126 REFUSED (0 EXPLOITED either way).

- Eight rows drive the **REAL operator door** — `bin/vant.js rls allow`, `bin/vant.js system allow`, `bin/vant.js habitat can` — as an in-process child spawn (the `vant-carriers` `bin/traveler` precedent), so the verdict AND the exit code are measured, which is what a script actually reads. The pack derives `ROOT` from its own file location, so the bin is the repo's while cwd stays the harness sandbox (the RLS decision reads the throwaway `models/` tree, never the workspace's).
- Two rows drive the **layer helpers** directly — `lib/rls.js isOperationAllowed` (every unlisted word resolves WRITE, the read canon READ) and `lib/system.js isOperationAllowed` (the verdict OBJECT carries `allowed:false` for an unknown word).
- Direction matters: an unclassified write verb (`grant`), a typo (`raed`), an unknown word (`totally-bogus-op`), and a write verb passed as a mode (`habitat can delete`) must all REFUSE; three read/write-holds controls pin that the fix did not over-reach. Reverting the round-9 fixes flips the seven finding-shaped rows to EXPLOITED (verified against the pre-fix tree); the controls hold both ways by design. Zero sockets.
- Verification: the contract suite's `vant-verdict-surfaces` table (10 rows) and the real-harness run root both green; `npm run packs:lint` censuses the new pack (0 violations); `npm run packs:audit` holds 7 honored / 1 pinned; `npm run struct:check` green.

## [0.8.6] - pass 365 (audit round 9: the verdict surfaces stop failing open — an
unclassified operation word is a refusal, not a pass)

### Changed: the pod `test/` directory is now `tests/` - the convention flips (vant#277)

The pod consolidates the web apps' own suites into the repo-root test lane, and that lane was spelled `test/` - the last tree-wide name that hid the integration lanes from spelling the same thing their siblings (crashtest, freestruct) do. This wave names the reversal of the deliberate consolidation in `4788a1a4` (the /tests stragglers fold into /test): the pod now spells it `tests/`, one convention for every member of the family. Everything load-bearing moved in the same commit: the CI workflow (`.github/workflows/test.yml`), the root `package.json` scripts, the ignore-rule scratch paths (`tests/tmp/`), the vendored `govstruct/compliance/vant.json` lane names, the `lib/audit-report.js` deep link, the harness self-headers, and a fresh `scripts/struct-feed-stamp.js` ring restamp (`--check` green on both web flavors). The web apps' own `test/` directories are their own trees and are untouched (the one-way domain law).

### Fixed: audit round 9 across the access-control/enforcement seam (3 findings, 16 discriminating pins)

The class: a surface classifies an operation WORD against a small hardcoded list and falls back to the LOOSER class. Every one of them is a gate whose verdict reads ALLOWED for a word it never heard of — the opposite of the house's own "unknown = write" law (`lib/guests.js classifyTool`). An unclassified word is now a refusal.

- **`lib/rls.js isOperationAllowed` (R9-1)** mapped `op` with `['write','create','update','delete','commit'].includes(op) ? 'write' : 'read'`, so EVERY unlisted word resolved to the LOOSER `read` policy: `vant rls allow grant <resource>` printed ALLOWED while the identical write verb `delete` printed DENIED, and a typo (`raed`) read as a pass. The READ canon is now explicit (`read`/`get`/`list`/`status`/…) and everything else is WRITE — fail-closed on the verb the way the guest door already is.
- **`lib/system.js isOperationAllowed` + `bin/system.js` (R9-2)** — the stub returned `{ allowed: true }` for ANY string, and the CLI truthy-tested that OBJECT (`allowed ? 'ALLOWED' : 'DENIED'`), so `vant system allow totally-bogus-op` printed ALLOWED and exited 0. The stub now refuses an unknown/empty word, and the CLI reads the `.allowed` field and sets the exit code (the shape `bin/rls.js` already used).
- **`bin/habitat.js` `can` (R9-3)** — the mode guard checked presence then coerced `mode === 'write' ? 'write' : 'read'`, so `vant habitat can delete <res> <user>` (a write verb) and `vant habitat can garbage …` both answered against the LOOSER read policy and printed ALLOWED. The mode is `read|write` or it is a usage error; the silent downgrade is gone.
- Verification: `test/rls-op-classification.test.js` — 16 pins, both directions. Stashing the fixes flips 9 finding-shaped pins (grant/set/ mint/record/assign/spawn/revoke/issue + typo + bogus/empty + the two `habitat can` coercions); the read-canon and explicit-write controls hold BOTH ways by design. Adjacent suites green: system 12/0, habitat-rls 23/0, habitat-rls-qc 13/0, rls-hookups 19/0, security-hardening 22/0; seed `test/ci.js` 521 passed / 0 failed.
- Swept the rest of the class: `lib/mcp.js` (level→scope, comment-correct), `lib/tmp.js`, `lib/server.js`, `lib/pipeline.js` all fall back to WRITE (safe direction); `lib/rules.js evaluate` is total; `lib/guests.js classifyTool` is the law the above now match. A crashtest pack for this family is a follow-up pass (the round-8 `vant-authority` precedent).

## [0.8.6] - pass 364 (round-8 ledger entry: the dedicated vant-authority crashtest pack)

### Round-8 audit landed: cherry-pick `506fa600` (PR #326, Openhands) — entry the round itself never wrote

- The MCP auth + guest-authority lane gets its own crashtest pack (`packs/public/vant-authority`, 6 self-contained socket-free rows driving the real `lib/mcp` / `lib/guests` / `lib/auth` in-process) instead of riding the `vant-spine` catch-all: `auth_create` must mint `{token,userId,roles}` and never hand back the live Auth instance / `options.tokenSecret` (the process token-signing key); `auth_require` must read the verdict field (a bad token is a truthy `{valid:false}` object, so `if (!verified)` failed open); all 23 authority verbs are admin-class and refused to a default `human` guest; 12 authority handlers refuse a guest `AsyncLocalStorage` context with a typed throw; a NEW forward-looking invariant asserts every verb whose handler calls `_assertNotGuestAuthority` is also admin-class at the door (with a scan-rot guard proving the scan detects the known family); and the block stays narrow (ordinary read/write verbs unchanged).
- Discrimination (independent, this repo's law): reverting the round-7 fixes flips 5/6 rows to EXPLOITED, each naming a distinct finding; the sixth (the narrowness guard) holds both ways by design.
- Landed by cherry-picking the branch head rather than merging it: a plain merge would have reverted the two newer axolotl changes (the changelog receipts + the pass-363 CI speed lane; the poststruct/govstruct 1.0.0 bumps). Content is otherwise byte-identical.
- Gates: `packs:lint` 23 packs / 322 ids clean; `packs:audit` clean (1 ALLOWED-pinned); `struct:check` green; contract suite 414 passed / 0 failed; `crashtest-run --pack=vant-authority` REFUSED 6 / EXPLOITED 0. The STRUCT feed rows were restamped as part of the pack (crashtest 23 packs / 299 rows / 116 REFUSED / 0 EXPLOITED; packstruct 23 packs / 322 ids), both flavors + `.sha256` pins.
- Round-8 also filed **#327** (docs onto the family docs-lane) — tracked there.

## [0.8.6] - pass 363 (CI speed lane: the suite wall fans out, gates stop queueing behind it)

### Where the wall was measured (2026-11-04, this tree)

- Full sweep: 227 suites / all green / 450s serial; the 20 slowest suites carry 73% of the wall (`forum-decisions-persistence` alone 86.6s, the livefire timer family ~110s). The single `ci` job serialized ~14 independent lint/struct gates behind that whole wall.

### The lane (test/run-all.js #363 · .github/workflows/test.yml)

- `node test/run-all.js --shard=N/T`: round-robin split of the sorted suite list across T workers, composing with --only/--skip/--from/--to. Chosen over contiguous alphabet chunks because suite cost is not uniform along the alphabet — interleaving spreads the slow clusters evenly.
- test.yml splits the serial job: `ci` keeps the gates, a `sweep` matrix runs the wall as 4 parallel shards (fresh runner + checkout each, so the order-independence seam never has two suites racing one workspace). fail-fast off: a red shard must not cancel the others' receipts. The crashtest job is unchanged.
- First CI receipts (push 5b88257c): gates + shards 3/4 green; shards 1/2 exposed an implicit lane dependency — the old single job always ran `node test/ci.js` BEFORE the wall, seeding the models/state.json baseline the state-dependent pins expect (init-wizard rerun-grant, state- persistence #224, kernel-wiring census ENOENT). The seed is now an explicit `Baseline seed` step in the sweep job; invisible locally, this workspace already carries it.
- Measured locally before landing: shards are disjoint and cover all 227 suites exactly (4 × ~57, set-union check); worst projected shard 196s (the old wall was 450s); shard 2/4 re-ran end-to-end green at 213.7s with exit 0.

## [0.8.6] - pass 362 (round-7 ledger entry + the STRUCT toolchain on latest)

### Round-7 audit landed: merge `d141d739` (PR #325, Openhands) — entry the round itself never wrote

- Three auth-door defects fixed: `auth_create` handed back the live Auth instance (tokenSecret disclosure -> token forgery for any identity); `auth_require` failed OPEN (verifyToken resolves to a verdict object, so `if (!verified)` never fired on an invalid token); seven guest-authority verbs (`trust_record`, `trust_setRequired`, `teams_createOrg/Dept/Team/ Role`, `teams_assign`) joined `GUEST_AUTHORITY_TOOLS` plus `_assertNotGuestAuthority` guards in every handler.
- Verification before merge (independent, this repo's law): round-7 suite 0/14 pre-fix vs 14/14 post-fix (stashing sources); mcp + crashtest-packs green; the full 227-file battery green locally (109 via run-all + 30 + 88 batched, 0 failures); vant-spine row REFUSED post-fix.

### The STRUCT toolchain re-pinned to the latest npm truth (measured via `npm view`, not memory)

- packstruct 1.0.0, eyestruct 1.0.0, crashtest 1.2.0: already ON latest — untouched.
- poststruct 0.9.0 -> 1.0.0 and govstruct 0.9.0 -> 1.0.0 (both 1.0.0s are 2026-11 releases). The real lanes re-ran green on the new majors: `govstruct lint` 1 member(s) clean, `check` 0 pack(s) over, `surface --verify` every promised field honored + compliance-blocks 1 member(s) + network offline, `doctor` clean; poststruct audit over a fresh `build:home` dist: exit 0, schema 1, counts 0 FAIL / 17 warns.
- Version-truth spots updated to match: `poststruct.config.js` header, the two CI lane comments in `.github/workflows/test.yml`, the two CURRENT rows of the packs/README STRUCT table (historical wave narratives keep their as-was pins), the family-pins ledger in `scripts/audit-deps.js`, and the compliance map `govstruct/compliance/vant.json` — the depstruct census caught the first push's missing pair (pin:family + lock:family majors must agree) and this pass corrects it; `npm run lint:deps` now reports 14 declared deps all ledgered, evidenced, and lockfile-resolved.

## [0.8.6] - pass 361 (docs nitpick round: the checkout-docs fiction
measured out, the reference lists verified clean, duplication absorbed)

### Fixed: docs/drift sweep - every change below measured against live truth (no claims restated from memory)

- The CI page's embedded workflow copy was FICTION against .github/workflows/test.yml: it still showed the retired `develop` trigger branch, a single job, `timeout-minutes: 8`, node 20, checkout v4, and a fabricated standalone-suites-for-loop with evals/coverage steps. Rewritten to the measured truth: branches [main, staging, 'agent-*', axolotl] (staging-rule canon; develop retired, axolotl covered pre-PR), `ci` + the separate `crashtest` job (determinism preflight `npx crashtest lint-determinism` + `node test/ci-crashtest-gate.js`, NOT a re-run of the battery inline), the full REAL gate list (security + scoped npm audit `--omit=dev`, eyes gate, packs deep lint + conformance audit, surface/home/changelog/ fiction/language/truthfulness/ledger gates, poststruct + govstruct + depstruct lanes incl. the two --probe spot fires, standalone suites via `node test/run-all.js`), and the workflow table rebuilt with the jobs column. The runner command list and its troubleshooting twin now live ONCE (operations/testing.md absorbs it - ci.md points, never restates).
- relay-playbook.md quoted suite-pin counts that had quietly rotted: it claimed relay.test.js 26 / relay-parity 16 / mcp 17; the MEASURED runs answer 61 / 19 / 34 (the exact numbers that made the page a lie the moment a pin landed). The page now names WHAT each suite covers and states that the suite output is the count of record; kept the one count that has not drifted (no-legacy-bloat 13, re-measured).
- scenario-playbook.md claimed `test/scenario-crew.test.js` (8 pins); measured 13 (the U3 wave grew it). Updated with the measured number.
- relay.md's Bring-up section restated the playbook's Recipe 1 verbatim; now points at the playbook (recipes live once) and keeps only the mechanism paragraphs (posture, fail-closed binding).
- rpc.md's MCP-door section omitted `GET /mcp/events` (the pass-212 SSE tap - an advertised, authed, throttled route with dashboard family filtering) from the endpoints table, and claimed the door's 404 "echoes the two real endpoints" when the live 404 names FOUR (/mcp/tools, /mcp/exec, /mcp/events, /health). Both corrected.
- The verification sweep found the OTHER numeric lists clean: the MCP catalog table has ZERO duplicated rows and no phantom tool rows (347 registry tools, each mentioned per the coverage gate); the CLI reference resolves every routed bin claim (the cli/binary gates were green before and after); compute.md's connector list matches the seven languages the loader mounts; errors.md, era.md (7 pins), genesis-ring (8 checks), reference/tmp.md all verified as claimed.
- Gates after the edits: frontmatter, links, style (127 files), language, fiction signatures, docs-truthfulness, surface consistency all PASS.

## [0.8.6] - pass 360 (audit round 6: the QoS/escrow money-and-rate canon
becomes covenantal - a throttle bypass, two dead caps, a bricked circuit, and free budget all close)

### Fixed: audit round 6 across the un-audited QoS/escrow/carriers frontier (5 findings, 13 discriminating pins, 402/402 crashtest battery)

- The throttle key re-minted on EVERY call, so an anonymous function drew a fresh random key per invocation and the limit never bound - the throttle was a silent no-op for exactly the inline arrows callers throttle. The key is now computed once at throttle() time.
- RateLimiter's maxPerHour was parsed and surfaced in its config but NEVER enforced - the hourly cap was config fiction and a client (or a rotation of client ids) could burn its minute quota every minute. The hour cap is enforced per-client and globally (the minute window's anti-rotation law), and garbage VANT_QOS_* env integers fall back to their defaults instead of producing NaN limits (an env-only route to silently disabling the limiter).
- The protection-layer circuit exported FAILURE_WINDOW_MS but had no clock: five failures bricked the module-level circuit forever (no auto-close, no decay) - an availability denial one transient blip could leave behind. An open circuit now recovers closed on the first read after its window (fail-closed stays inside the window); the window is env-tunable (VANT_QOS_FAILURE_WINDOW_MS) with a setFailureWindow() test seam.
- escrow.recordSpend/refund mutated the ledger on NEGATIVE amounts: spent decremented and available re-derived without an upper clamp, so a negative spend minted budget past the limit - free credits in the money seam; a NaN poisoned the row into permanent denial. Spend now requires a strictly positive finite number and refund a nonnegative one, as typed refusals before any row is touched (workspace rows included).
- carriers.replay built its typed refusal label with a raw JSON.stringify, so a cyclic arrival crashed the helper with a raw circular-JSON TypeError instead of the typed E_CARRIER_SHAPE it exists to name. The refusal no longer crashes.
- Verification: test/audit-round6.test.js - 18 pins, every finding has at least one pin that FAILS pre-fix (verified by stashing the lib fixes: 13/18 fail as finding-shaped) and passes after; full wall 226 passed / 0 failed; contract battery 402/0 with the new qos-throttle-and-escrow-totality row (strict REFUSED); packs:lint 22 packs / 314 ids; lint 0 errors; audit gate ALLOWED (0 EXPLOITED).

## [0.8.6] - pass 359 (the crashtest 1.2.0 sign-off: the census campaign
closes against the released library)

### Changed: crashtest bumps to the released 1.2.0 and the vet gate pays out

- The devDependency pin moves `^1.1.0` -> `^1.2.0` (package.json + package-lock.json, registry tarball, integrity-checked) now that crashtest 1.2.0 is published on npm - the fix-range that sat dev-only on GitHub released, so the deliberate-pin veto (#273) lifts. npm ci verifies the manifest end to end.
- The vet measured the 1.1.0 -> 1.2.0 package diff (32 files): every contract-relevant change is fail-closed or additive - the PASSED verdict bucket (a positive probe, never a defense claim), load-time expect-spec validation, loud refusals for zero-match filters and typo-d ctx knobs, a var/secrets name-collision check in buildEnv, skipped-flag rendering on REFUSED rows, and two opt-in flags (--allow-vacuous, --lint-packs). Default exit discipline unchanged.
- Post-vet gates x2 on the bumped library: contract battery 400/0 both passes with verdict tables identical, crashtest gate GREEN, packs audit ALLOWED (1 pinned known finding, 0 EXPLOITED), packs:lint 22 packs / 312 ids, the eyes gate flat, the runner 39/0.
- The two orphan doors (test-all, format-test) join the #181 door-pin table (28 -> 30 doors, all held), paying the door-pin IOU the wave-14 row recorded. The #273 sign-off is stamped in packs/README.md wave 16: the census-family-closed status graduates to sign-off closed.

## [0.8.6] - pass 358 (the cron truth: Pages has no cron triggers, and the docs stop pretending it does)

### Fixed: the setup docs taught a dashboard section that does not exist

- The owner could not find "Settings → Functions → Cron triggers" on the vant-pub Pages project - correctly, because that section does not exist: Cloudflare ships cron triggers on WORKERS projects only (their own Pages→Workers migration guide lists Cron Triggers under the features Workers has that Pages does not; verified against developers.cloudflare.com, October 2026). functions/README.md and DEPLOY.md now teach the honest posture: no schedule is possible on Pages, history stays honest through the visitor-driven throttled sweep, and a fixed cadence rides any external scheduler pointed at `GET /api/status/summary`. The onScheduled handler stays in the tree (it fires if the project ever moves to Workers, where the same DB binding and cron triggers exist).
- Verified live: the vant-pub deploy serves the fresh 503 shape (short error clause + separate fix line), confirming the current build is deployed; with the DB/admin key bindings applied the next deploy flips it to the full board.

## [0.8.6] - pass 357 (the /showcase page: the fleet's portfolio, the self entry, and the submit door)

### Added: route ten, the portfolio of real Vant installs

- **/showcase SHIPS** (the site route table is now ten): case-study cards, each with a picture, a title, an industry tag (small pill), one short purpose paragraph, an expandable "read more..." (plain `<details>`, works with no JavaScript), and the outbound dofollow `target=_blank` link. Cards prerender at build time from `src/showcase.mjs`, the same pure-data law as walk.mjs, so crawlers and no-JS visitors read the whole story; the data module is the documented D1 swap point for when the web/home admin dash lands (test/showcase.test.mjs pins the card shape so the swap keeps it).
- **THE FIRST CARD IS OURS, AS DIRECTED**: "Axolotl at Creadev.org" (industry: agent infrastructure): the maintainer's headless Vant pod with an MCP door, the pass ledger behind this very site, and the Creadev.org fleet (core brain, agent work, the four public sites) under one status monitor. Link: creadev.org, dofollow.
- **THE SUBMIT DOOR**: a static prefilled GitHub issue-composer link (the same honest pattern as /contact: the site composes nothing, GitHub holds the submit button). Pre-fill carries project, production URL, industry, one-line purpose, longer description, and a picture URL, with the review-before-you-press note; no JS required because the whole URL is built at build time.
- **NAV + FOOTER, ONE LIST**: WALK gains "Showcase" after Security (between Security and Status across the menu, the footer Vant column, and the drawer's "The install" section), so the tour grows a stop; grid/prev-next widgets follow automatically. LEARN gains a tenth docs link (Operations) to hold the footer columns at equal height via the owner's same-count rule (LEARN.length === WALK.length, pinned).
- Pins moved with the contracts: config.test.mjs nine -> ten routes; new showcase pins (full card shape, outbound links, picture files resolve under public/); the ram route pin, walk pins, and home gate all re-verified after the build.
- Verified: build:home 10/10 (zero warnings), vitest 40/40 (config 6, walk 9, status-math 20, showcase 5), lint:home, web-home style (no em dashes in the new copy), lint:changelog parity, pilot:pages GREEN.

## [0.8.6] - pass 356 (docs quality sweep: SEO descriptions everywhere, bottom crosslinks everywhere, and issue #239's HTML residue out)

### Fixed: the docs layout's dead script tag and dead CSS (issue #239)

- **THE DEAD CLASSIC PAGEFIND TAG** (docs/_layouts/default.html): `<script src="/vant/pagefind/pagefind.js">` throws `import.meta outside a module` on every built docs page (Pagefind 1.x ships ESM bundles) - silently, since it is a load-time console error. Deleted; the `await import(...)` inside doSearch() is the whole loader. Tree search confirms the working loader is the one remaining reference.
- **THE DEAD LINE-NUMBERS CSS** (same file): the `prism-line-numbers.min.css` CDN link and its orphan support block removed - the plugin script was never loaded, nothing adds the `line-numbers` class, so the request was waste on every page. The theme CSS and prism.min.js + autoloader stay.
- Issue dhaupin/vant#239 closed on trunk.

### Added: page-specific SEO descriptions and bottom crosslinks on every docs page

- **DESCRIPTION FRONTMATTER IS NOW ON EVERY PAGE**: 71 pages were falling back to the layout's generic site description (the `page.description | default:` line); each now carries a truthful one-sentence description drafted from its own section's contract.
- **BOTTOM CROSSLINKS ARE NOW ON EVERY SURFACE**: the 9 section-index pages + the root hub + ethics.md carried no closing link section; each now ends with a `## Related` block (truthful links verified against the frontmatter permalinks). Content pages already carried `## Related` / `## Next` / `## Next Steps` bottoms (112 of them).
- **THE /status STATIC COPY CAUGHT UP TO THE MONITOR** (web/home Status.jsx + ssr.config meta): the page copy and route description still described the browser-checks posture; rewritten to the honest server-side story (edge sweeps, D1 history, labeled fallback, and the nothing-records-you line kept).
- Verified: lint:docs five gates, check-language (`PASS, 209 prose files), check-home, build:home 9/9 with zero warnings.

## [0.8.6] - pass 355 (the /status monitor goes server-side: D1 history, edge sweeps, and the deploy half fully documented)

### Added: the D1-backed status monitor (web/home Pages Functions + island)

- **THE MODEL**: Pages Functions sweep each public asset (six owner-named defaults: Vant Home, Vant Brain, Vant Relay caps, Vant Docs, Axolotl headless/MCP, GitHub CI passing-tests), record `up | degraded | down` per check into a D1 database, roll up daily buckets, and serve the whole board in one GET. 35-day history cells (a quiet day renders no-data, never fake downtime), 30-day uptime percent, the monitor's own freshness (a stopped monitor surfaces as its own row), a maintenance-alert spot (info/warn/critical, one live banner), and an operator panel (alert set/clear, endpoint add/remove/reset, forced sweep) guarded by a constant-time admin-key compare. The board is modular: any https URL with a kind (http | json-ok | github-ci) becomes a monitored asset by admin POST.
- **THE FILES**: `web/home/functions/_lib/status-math.js` (pure core, no env/fetch/D1), `_lib/status.js` (schema self-heal + six-endpoint seed + throttled sweep + summary assembly), `api/status/summary.js` (public GET, anti-hammer throttle), `api/status/admin.js` (fail-closed x-admin-key door), `api/status/scheduled.js` (cron sweep, throttle-skipped). The island (`StatusBoard.jsx`) re-aligned to the stylesheet (status-overall / status-bars mix-* buckets / status-panel operator rows) with the direct-browser fallback intact for unbound deploys. Palette: `--ok`/`--fail` tokens added to BOTH themes; the dark theme also gained `--signal` (a latent bug: the warn dot rendered nothing in dark before).
- **THE DATABASE IS `vant-pub`** (named for the site's public-surface data, more to live there later). Versioned migration: `web/home/migrations/0001_status_monitor.sql` - deliberately applyable, but not required: tables self-create on first read.
- **BINDINGS LIVE IN PAGES SETTINGS, NEVER CODE** (owner law, no wrangler strings): `DB` (D1), `STATUS_ADMIN_KEY`, optional `STATUS_SWEEP_SECONDS`, optional cron trigger. The full checklist lives in `web/home/functions/README.md`, including the cron-trigger truth: a D1 migration only moves schema, so no migration can set a cron trigger (Pages project setting; dashboard or the owner's own Pages-API PATCH automation - endpoint checked against Cloudflare's current docs).
- **DEPLOY.md ROMAN SWEEP**: new section 13 (the docs site is CI-owned: Jekyll -> npm freestruct --strict -> Pagefind, zero panel work), an Overview row for it, and the home-site section 12.0 rewritten around the monitor's binding table (the stale "no env vars, no functions" home claims are gone). Install coverage audit: local / Docker / cloud / Pages frontends / docs all verified against the repo (docker-compose.yml and .env.example claims re-checked true).
- Verified: lint:home, pilot:pages (GREEN incl. the no-wrangler law), vitest 35/35 (new status-math suite pins the pure core: defaults, day buckets, uptime math, alert pick, admin-key compare), build:home 9/9.

## [0.8.6] - pass 354 (the whole-page read: every surface read end to end, four drifts caught)

### Fixed: what survived the gates was a raw DOM property, a wrong API-limits claim, a missing space, and a leaked lock

- **THE WHOLE-PAGE READ (owner ask: read all of web/home for sense, tone, verbosity, information; then the docs for residue/fiction)**: every page source, AppLayout, Nav/Footer/walk contracts, the islands, and ssr.config read end to end; then all ten docs section-index pages plus migration/setup/integrations prose. Verdict: the voice is consistent and honest across both surfaces (the "honest posture" paragraphs on /security, /status, and /contact read the same hand), verbosity is right, and every information path points at a shipped docs page. Four defects were all that survived:
- **THE PRE-ISLAND PLACEHOLDERS USED RAW `class=` PROPS** (Status.jsx and Contact.jsx): the same `<p class="island-loading">` in both made every prerender print React's Invalid DOM property warning; both are className now and the rebuilt dist is warning-free (build:home 9/9 with zero warnings).
- **THE /terms API-LIMITS CLAIM** pointed at the wrong machinery: "vant watch respects the API limits" described a rate limiter watch does not have - bin/watch.js polls with plain `git fetch origin` + `git rev-parse`, so it draws no REST quota at all. Rewritten to the verifiable story: watch avoids the API because it uses git plumbing; GitHub API limits apply to automation that calls the API itself.
- **A MISSING SPACE in docs/integrations/index.md** (`index.js`but) from line-wrapping damage.
- **A LEAKED LOCKFILE** (models/private/vant/.locks/ state__state_market.json.lock) had lint:locks failing; swept, audit green again. Also this pass: the axolotl brain refreshed and the canonical stone resealed (safe-write, round-trip verified, sha256-matched), with labs/TASKS.md's ledger top block carrying the real pass hashes.
- Verified: the full gate train - build:home 9/9 (zero DOM-property warnings), lint:home, lint:docs (all five), lint:changelog, lint:surface, lint:claims, lint:coverage (MCP 347/347, CLI 135 bins), lint:helpers, lint:locks, web/home suite 15/15, battery 15/0.

## [0.8.6] - pass 353 (one green for the whole brand; the docs palette rides web/home)

### Changed: owner picked web/home's green (#0b8a5c); docs now wear the home palette

- **THE CANONICAL GREEN IS WEB/HOME'S (#0b8a5c)** (owner direction: "I like that shade better"). Both favicons retint: web/home index.html and the docs layout's inline SVG bookmark (the two favicons were the last #059669 holdouts; the home brand tile already sat on #0b8a5c, which is exactly why the mismatch was visible).
- **DOCS TAKE THE HOME PALETTE, NAME FOR NAME** (docs/_layouts/ default.html): every :root/[data-theme] token now carries web/home's value - warm paper bg (#f7f6f3), ink/text/muted from the home ramp, home's border (#e3e0d8) and link (#0b7a52), accent #0b8a5c with hover #0b7a52 (home's own darker family member), and the dark mode rides the same ladder (bg #0b0d10, card #12151a, accent #2dd4a0, link #34d399). Docs-only tokens got home-family derivatives (bg-sidebar warm paper / dark step, text-light), everything else follows by token so sidebar, header, buttons, and callouts recolor as one.
- **CODE BLOCKS JOIN THE TERM TILE**: the VitePress-era #1e1e1e hard- coded pre/Prism backgrounds became --bg-term tokens (#16181d light / #06070a dark - exactly what a home Term renders), the language label wears --term-dim, and the copied clipboard state switched its hard- coded emerald to --accent-bright (#10b981 light / #5eead4 dark).
- **THE VITEPRESS RESIDUE (the freestruct cleanup sweep)**: bin/ docs-build.js's help advertised `--out DIR (default: docs/.vitepress/` `dist)` and a --version flag - a CLI shape from the old home-brew docs system; the script never implemented either (it only stamps frontmatter + optional --commit), and no VitePress tree has shipped for many passes. Help rewritten to what the door truly does (stamp, optional commit, site build is CI's Jekyll + freestruct + Pagefind pipeline), the unused vaf/sandbox/execSync imports dropped; --help/--h exits remain side-effect-free. Repo-wide grep confirms no vitepress references left outside the throwaway copies (test/tmp/ vant-qc junk clone, .agent_tmp reference stash). The docs tree itself held no residue: hand-rolled sitemap/robots pages are gone, the two render-time Jekyll plugins are the live nav/redirects pair, the freestruct config and Package pipeline step are current canon.
- Verified: build:home 9/9 (favicon baked into dist, changelog json regenerated + parity PASS), lint:home PASS, lint:docs PASS, no stray brand hexes in the docs layout (grep clean).

## [0.8.6] - pass 352 (the fiction sweep, round two: the pages that shipped dead APIs)

### Fixed: copy pointing at code that does not exist, now pointing at code that does

- **THE EMBEDCONFIG FICTION (docs/essential/boot.md)**: the "Embedded Config" section taught `require('vant').storage.get('brain')` then `brain.embedConfig({...})` + "extracted automatically" - embedConfig exists NOWHERE in lib (grep: zero hits), and the whole flow underneath it used the legacy PNG stone path that pass 178 in lib/stego.js itself records as "never successfully encoded anything" (bin/stego.js snapshot crashes today: empirically reproduced, `brain.compress is not a function` BrainStorage has no such method, and even without that, encodeBrain(message, input, output) is called as (input, output) so the image PATH would land in the PNG as the payload). The section now teaches the working stone: `vant config set` for brain persisting config, `vant snapshot --password` for the stego-SVG horcrux (the gather DOES carry config - lib/transform.js gather-config), and the Full Example now boots `vant boot --image=<svg-url> --decrypt <pw>` against a `vant snapshot` output, with the caveats updated (SVG stones, the PNG stone path retired, chunking replaced by --brains scoping).
- **THE WRONGLY-NAMED DOOR (docs/runtime/mcp.md)**: Remote Access told people to `export MCP_BIND_ADDRESS=0.0.0.0` - no such env var exists; the real one is VANT_MCP_BIND (lib/config.js mcpBindAddress). And the TLS section claimed `vant mcp --server` takes VANT_SERVER_CERT/KEY - those live on the REST sidecar (`vant server`, bin/server.js, port 3456). TLS section retargeted honestly (reverse proxy for the MCP door, Caddy example kept, native-TLS pointer moved to `vant server --cert/--key`), and the env table now labels the VANT_SERVER_* rows as sidecar vars and VANT_MCP_API_KEY as the deprecated alias of VANT_AUTH_KEY (lib/config.js says so).
- **THE BOOT THAT WASN'T (docs/essential/islands.md + cli.md)**: the flag block (`vant islands --list / --prompt / --island`) and cli.md's `vant islands boot` both point at a verb coupling that does not exist: bin/islands.js has NO boot subcommand (its verbs: list/create/trigger/ load/boundaries/mcp - empirically confirmed: `vant islands boot` falls through to raw usage help). The flags live on bin/islands-boot.js under `vant islands-boot`. The docs now write that verb where the flags/boot behavior actually is.
- **THE UNROUTED PROGRAMMATIC SURFACE (index.js)**: `require('vant')` (the root package import four docs pages teach: RAG tutorial, runtime.md, api-runtime.md, custom-island.md, islands.md) exports the lazy gotter modules but NOT init/think/learn/remember - every snippet that called `vant.think(...)` or `await vant.init(...)` on it would throw. The root entry now re-exports the documented memory surface (all four are real on lib/vant.js's own exports), and `storage` joins the export map so `require('vant').storage.get('state')` resolves like islands.md says it does. Export smoke now passes end to end: storage.get('state') returns the StateStorage with setStatic/ setCurrent/setTemp, islands expose findTriggers/autoHydrate/hydrate, search exposes query/hybrid ({memories, results, context} and {fused} both checked true in lib/search.js).
- **THE AGENTS.md SUCCESSION PATH LIE**: the guide said trust levels live at models/private/_succession.json - lib/succession.js resolves the file via brain.getPublicPath() (models/public/<brain>/); AGENTS.md now names the per-brain public path, matching the FAQ page.
- Verified: exports smoke PASS, docs gates PASS (style/links/frontmatter/ language/truthfulness), changelog parity PASS, lint:home PASS, build:home 9/9 (json regenerated), battery green.

## [0.8.6] - pass 351 (the fiction sweep: every live-page error found, fixed)

### Fixed: copy that lied about the install path, the clocks, and the page count

- **THE NPM LINK HOLE (homepage hero, the first-win card, and the /install clone card)**: all three Term blocks ran bare `vant start` / `vant onboard` straight after `npm ci` - but npm ci only fills node_modules/.bin, so with no npm link the PATH has no `vant` command and the promised copy-paste first session died at exactly the step the five-minute claim hangs on. All three now carry the `npm link` line, the canon from docs/getting-started/install.md (the docs quick-start page already taught it); Install.jsx's header comment records the reason so the next editor keeps it honest.
- **THE DOCS HUB PROMISED 60 SECONDS TWICE (docs/index.md)**: "install in 60 seconds" in the description and "The 60 second start" as the heading, while the same page's door table and the whole marketing site say five minutes. Retitled "The 5 minute start" and the description aligned. The hub's MCP command came right after `npm ci` with no link of its own, so it now ships as `node bin/vant.js mcp`, consistent with its already-correct `node bin/vant.js start` sibling.
- **THE HOME SECTION NUMBERS SKIPPED 09/10**: after 01-08 the walk jumped to 11 (Where Vant fits) and 12 (FAQ). Renumbered to 09/10.
- **AGENTS.md TIMED THE QUICK START AT 2 MINUTES**: the repo guidance promised 2 min, the quick-start page itself says about five minutes twice; the TOC line now says the 5 minute setup.
- **NOTED NOT FICTION** (verified, left alone): docs pages served with a trailing slash (docs.creadev.org/vant/memory/brain/) 404, but the shipped permalink shape is extensionless-without-slash (the sitemap.xml URLs are the canon form) and every same-shape link in the repo already writes it; and the quick-start `vant load`/ `vant watch`/`vant learn`/`vant onboard wake` verbs all checked real against docs/reference/cli.md and the bin sources.

## [0.8.6] - pass 350 (docs credit, generated stats, walk pins, and the small sweep)

### Added + Changed: the /docs footer carries the credit; the stats strip is generated truth; the walk contracts get pins

- **DOCS FOOTER CREDIT** (docs/_layouts/default.html): the docs hub now ends its footer with the same closing line as the home site: "© 2026 Vant, open source agent memory under MIT | Made by Creadev.org" (dofollow, target=_blank), replacing the bare trailing creadev.org list item it folded in.
- **THE STATS STRIP IS BUILD-TIME TRUTH (the #2 fix)**: hand-pinned numbers retired. `web/home/scripts/gen-stats.mjs` runs FIRST in build:home and writes src/generated/stats.json: CLI + MCP from the coverage gates' own output (a no-PASS run fails the build), lib modules / doc pages / test suites from a repo census (git-truth: all 182/126/218 re-measured), version from package.json. Home.jsx renders data-count from the JSON, so the page can never claim a number the repo does not have; the JSON is committed like its changelog sibling.
- **THE WALK CONTRACTS GET PINS (the #3 fix)**: `src/walk.mjs` is now the pure-data single source (WALK, LEARN, routeKey) imported by Nav, Footer, and AppLayout; test/walk.test.mjs locks the contracts at source level: unique labels/hrefs, internal stops must exist as shipped routes, one Home origin, Learn count == menu count with all unique docs.creadev.org deep links, and the routeKey trailing-slash/fold cases (the /brain-walk bug stays dead).
- **THE #4 SWEEP**: nav brand and drawer brand are Links now (no full reload on every brand tap); the canonical/OG URLs ride the normalized route key (they match the slashless sitemap paths); drawer focus moves in on open and returns to the opener on close (a11y); `renderItem`'s unused parameter is gone; and the retired hand-written lander `index.bak.html` is deleted (git history keeps it: the design reference served its purpose, and the style gate no longer needs the exemption). Four bak mentions in comments updated.
- Verified: build:home 9/9 (stats baked: cli 130, mcp 347, lib 182, docs 126, tests 218, v0.8.6), lint:home PASS (truth + style), changelog parity PASS, home suite 11/11 (config 6 + walk 5).

## [0.8.6] - pass 349 (the footer says © 2026)

### Added: the copyright year joins the meta row

- **© 2026 AT THE FRONT of the footer's final sentence** (owner direction): "© 2026 Vant, open source agent memory under MIT | Made by Creadev.org" now sits in the bordered meta row on every route, with the dofollow Creadev.org link unchanged.
- Verified: build:home 9/9, lint:home PASS (truth + style), changelog parity PASS, home suite 6/6 (the © line grep-confirmed baked into the dist meta row).

## [0.8.6] - pass 348 (the walk finds /brain/, and the white pages get their observers)

### Fixed: two navigation bugs in one shell file

- **THE WALK LOOKED UP RAW PATHNAMES**: the prerendered site serves trailing-slash URLs (vant.creadev.org/brain/) while client-side navigations ride without them (/brain), and the walk/meta lookups keyed the raw pathname, so the widget "sometimes" missed depending on which door the visitor used: the /brain-missing-back/next report. `routeKey()` now folds both shapes to one key in every pathname-keyed lookup (walk index, page-meta sync).
- **THE WHITE-PAGE CAUSE (the fx observer lifecycle)**: the reveal/counter effect only ran when AppLayout itself re-rendered, and AppLayout NEVER re-renders on a client-side navigation (only Routes swap), so a newly navigated page's .fx-reveal elements were watched by no observer and shipped invisible, the "flaky animations" the owner spotted. AppLayout now reads the route (load-bearing hook), so the fx engine re-runs per route and the new page gets its observer pass like first paint did; the fx-in/fx-counted guards keep the re-runs idempotent, and the reveal threshold drops 0.12 to 0.05 so a tall cards row cannot out-wait the observer either.
- Verified: build:home 9/9, lint:home PASS (truth + style), changelog parity PASS, home suite 6/6.

## [0.8.6] - pass 347 (the external-link affordance: one rule, every door marked)

### Added: off-site links wear the arrow-up-right glyph

- **THE SYSTEM** (owner direction: "an icon for external links"): every anchor that leads off vant.creadev.org renders a small arrow-up-right glyph after its label. One attribute selector is the whole mechanism: internal links are all relative (`href="/..."`) while off-site links are all absolute, so `a[href^="http"]::after` marks every external surface at once (nav, drawer, footer columns, cards, learn-mores, buttons, the status board's live-rendered links) with zero per-link bookkeeping that could drift.
- **HOW IT MARKS WITHOUT TOUCHING MARKUP**: the glyph is a masked currentColor pseudoelement, 10px at 0.72 opacity, so it inherits each link's color in light and dark theme; the prerendered HTML is unchanged, which keeps the link-truth gates, JSON-LD, and changelog parity exactly as they were.
- Verified: build:home 9/9, lint:home PASS (truth + style gates), changelog parity PASS, home suite 6/6 (the compiled stylesheet carries the rule on every route).

## [0.8.6] - pass 346 (the final footer sentence: one credit line, dofollow door)

### Changed: the meta row speaks the closing credit

- **THE FINAL FOOTER SENTENCE** (owner direction, verbatim): the bottom meta row now reads "Vant, open source agent memory under MIT | Made by Creadev.org" with Creadev.org as a **dofollow target=_blank** link to https://creadev.org (the same rel treatment the old family column's creadev.org door carried).
- **NO DUPLICATE CREDIT**: the closer statement's trailing "Free and open source under MIT, made by Creadev.org." is retired so the exact requested sentence stands once, at the very bottom. The closer keeps its page-agnostic summary; the meta row is the only credit line.
- Verified: build:home 9/9, lint:home PASS (truth + style gates), changelog parity PASS, home suite 6/6 (the dist meta row carries the sentence + link on every route).

## [0.8.6] - pass 345 (the footer is two columns: Vant and Learn; the engine mentions leave)

### Changed + Fixed: the footer reorganizes around the menu; /status stops listing sister engines

- **PRESTRUCT AND FREESTRUCT ARE OFF THE SITE** (owner direction): the footer's "Freestruct docs" link AND the "built from the docs system this site prototyped" parenthetical are gone (retired with the whole column rewrite below), and /status's live board no longer probes or lists prestruct.creadev.org or freestruct.creadev.org (the status surface list is Docs hub + Brain dashboard now). Engineering comments that name prestruct as the BUILD ENGINE of this very site stay - they are not site copy, they are the build contract.
- **THE FOOTER IS TWO COLUMNS AT EVERY WIDTH**: the phone-stacking bug (owner SS: the link columns collapsed to one column) dies with the old 1.35fr/1fr/1fr grid. New structure, per owner spec:
  - **Col 1 "Vant"** loads THE SAME menu as the main site menu (one WALK list from Nav.jsx drives both surfaces, so menu and footer cannot drift): Home, Install, Brain, Security, Releases, GitHub, Docs, Status, Contact.
  - **Col 2 "Learn"** is wiped and rebuilt: nine external links to specific docs areas (quick start, agent onboarding, install guide, the brain, brain search, MCP, REST API, CLI reference, security) - the same count as the menu.
  - The page-agnostic closer statement stays, spanning on top; below the columns a new meta row (bordered) keeps the footer-only routes reachable: "Vant, open source under MIT" + Changelog / Terms / Privacy (version text stays version-free to respect the package.json truth pin).
- Verified: build:home 9/9 (the two-up footer baked on every route: two columns on desktop AND phone widths), lint:home PASS (truth + style), changelog parity PASS, home suite 6/6.

## [0.8.6] - pass 344 (quick start folded into /install, and the site went hyphen-voiced)

### Changed + Added: the five-minute setup lives at /install; the voice rules ship as a gate

- **QUICK START LEFT THE MENU** (owner direction): the docs quick-start stop is gone from WALK (now nine stops: Home, Install, Brain, Security, Releases, GitHub, Docs, Status, Contact), and **/install absorbed the job** - a new "The five-minute setup" section whose three cards carry the deep docs links (quick start walkthrough, the full install guide, agent onboarding), replacing the orphan note that used to dangle at the page bottom. Page walk remaps automatically: /install prev is Home next is Brain; /brain prev Install next Security, unchanged.
- **EVERY START/INSTALL BUTTON POINTS AT /install NOW**: the home hero "Quick start guide" is "Get started" to /install (an internal Link now, no hard reload), the closing "Start in 5 minutes" links /install, and "Send your agent"/"Watch it live" stay on their own doors. The drawer's "Get going" is Home + Install (indices remapped; the walk order stays WALK's order).
- **THE LANGUAGE AUDIT, DONE AS A GATE**: scripts/check-web-home-style.js is check-docs-style's voice set for the site (em/en dashes banned, tabs, trailing whitespace; arrows stay - the learn-more arrows are load-bearing UI design, not prose decoration), wired into `npm run lint:home` so it runs on every pass. The sweep fixed every dash in the live copy AND the code comments (the census was 70+ hits: hero, security chain list, privacy, install headings, status board strings, error messages, META/OG titles - "Install - Vant" everywhere now - footer closer, Brain page, the new bolete comments; converted to commas, colons, and periods, not blind hyphens, so the sentences read like house copy). src/generated (the changelog JSON artifact) and the frozen index.bak.html reference are exempt, same as CHANGELOG.md is in the docs gate.
- Verified: build:home 9/9, lint:home PASS (13 files + the style gate), changelog parity PASS (regenerated with the reworded _source line), home suite 6/6.

## [0.8.6] - pass 343 (the Brain stop gets a page, the menu gets a bolete sidebar)

### Added — the /brain marketing page + the walk stop went internal; the drawer went structural

- **A REAL BRAIN PAGE** (`/brain`, the walk's fourth stop is internal now): the marketing page for the dashboard side of Vant — sessions as they happen, agents and work, memory in transit (three cards), then "Open the door" (accent button to **brain.creadev.org** + docs hub) and "Run your own" (web/dashboard, codename Bolete, MIT, self-hostable). Claims are lifted from the FAQ/truth, not invented. New route in AppLayout (item + META) and ssr.config.js (title/desc mirror the META — one sentence, two places), so the page prerenders with full telemetry. The walk order is UNCHANGED:  Home → Quick start → Install → **Brain** → Security — prev/next now works ON the Brain page (prev Install, next Security).
- **THE MENU ITEM**: "Brain (dashboard)" → "**Brain**" → `/brain` — the label drops the parenthetical and the hop is internal. brain.creadev.org stays a first-class door in the page content + footer family column.
- **THE BOLETE SIDEBAR** (.menu-drawer, mirrors web/dashboard's SideNav structure): the expanding dropdown panel is retired for the mobile menu icon (which stays on the right); the tap now slides in a full-height right drawer over a scrim — sections as tiny uppercase heads like the dashboard nav's observe/work/ops: **Get going** (Home, Quick start, Install), **The install** (Brain, Security, Status, Contact), **The family** (Releases, GitHub, Docs), **More** (Changelog, Terms, Privacy — the footer-only stops now reachable in the drawer). Sections are presentational grouping: the walk order stays WALK's order, untouched. Scrim click, Escape, and link taps all close it; body scroll locks while open; reduced-motion rides the --fx dial.
- Verified: build:home 9/9 (the /brain route prerenders with the walk widget at the right hops), lint:home PASS, changelog parity PASS, home suite 6/6.

## [0.8.6] - pass 342 (the site tour: the menu order IS the walk, prev/next on every stop)

### Added — the page-walk widget (owner direction: "users can walk through the site")

- **ONE ORDER, TWO SURFACES**: the owner-directed tour (Home → Quick start → Install → Brain → Security → Releases → GitHub → Docs → Status → Contact) now lives as ONE ordered list (`WALK` in Nav.jsx, exported) that both the main menu and the new prev/next widget read — the menu order and the walk order cannot drift. The menu is reordered to it exactly (Releases ahead of GitHub, Docs after, "Home" joins the nav as the origin; **Changelog leaves the nav** — the owner's list has ten stops and it is not one; it stays reachable in the footer's "This site" column). Same 10-link count, so the pass-339 desktop tightening still holds.
- **THE WALK WIDGET** (`AppLayout.jsx PageWalk`, one `<nav class="page-walk">` between page content and footer on every walk stop except Home): `← Prev: <page>` (outline) and `Next: <page> →` (accent) buttons whose hops are the walk's neighbors — /install's next is Brain, /security's next is Releases, /status's next is Contact. Next wraps Contact back to Home, so the tour is a loop. External stops are honest first-class hops (their pages live on the other sites). Exclusions fall out of the list membership automatically: no widget on Home (the origin), terms, privacy, changelog (not a stop), or the 404.
- **THE CHEESY ROW RETIRED**: Security's "Related pages: privacy (what leaves your machine), terms (...)" paragraph is gone — the only related-links row on the site; the walk replaces the pattern.
- **CONTACT-FORM OVERFLOW GUARD**: the SS overflow was the previous deploy's island layout (the current form already fits: one auto-fit minmax(200px, 1fr) row = one column at 393px); a `.form-grid > * { min-width: 0 }` guard is added so no child can ever force the grid wider than the container again.
- Verified: build:home 8/8 (walk widget + new nav order baked into every dist route in the directed order), lint:home PASS, changelog parity PASS, home suite 6/6.

## [0.8.6] - pass 341 (the footer closer: an every-page statement, no site tourism)

### Changed — the footer blurb is rewritten (owner direction via mobile SS)

- **THE CROSSLINK SENTENCE IS GONE** — "One of four crosslinked sites: this home page, the docs hub, the Brain dashboard, and the Freestruct docs (built from the docs system this site prototyped)" no longer introduces the footer; the links it named already live in the "The family" column one glance away, so the paragraph repeated them.
- **THE CLOSER IS A REAL VANT SUMMARY** (owner direction: "applicable to footer on every page"): "Vant. Persistent memory for AI agents: plain markdown brain files in your own repository, read when a session opens, written before it closes, inherited every time after. Free and open source under MIT — made by Creadev.org." The session-cadence clause is the house phrasing (home meta description, verbatim); MIT is plain text like every other license mention on the site (no LICENSE file URL exists to link — package.json carries the truth); Creadev.org links with the same noopener treatment the family column uses. No hard line break (the mobile SS break came from the old backup lander's <br>, already absent from source).
- Verified: build:home 8/8 (the new closer baked into every route), lint:home PASS, changelog parity PASS, home suite 6/6.

## [0.8.6] - pass 340 (the counters round: numbers that count, an MCP neighbor, a shorter door)

### Fixed — counters stuck at 0 + the CTA copy/wrap

- **COUNTERS NEVER OBSERVED (the "190 zeroing bug", found on mobile)**: the AppLayout port of the lander's VantFX merged reveal + count-up into ONE IntersectionObserver pass but only `observe()`d the `.fx-reveal` set — the `[data-count]` stat values were zeroed pre-paint and then watched by nothing, so every counter in the stats strip stayed at **0 forever** (the pre-JS/HMR/real-dev-shapes truth values could only come back via the reduced-motion path). Both sets are observed now; count-up plays on scroll like the checked-in backup lander did.
- **STAT ROW GAINS "MCP COMMANDS"** next to CLI commands: `data-count={347}` **347 MCP commands** — the number is the check-mcp-coverage.js truth (347 registered tools, matching the MCP docs catalog), same accounting rule as CLI's 130 (check-cli-coverage.js). Seven stats now (six counters
  + version), still one flex-wrap row.
- **CTA COPY: "START IN 5 MINUTES"** — owner direction via mobile SS; the "Start the five minutes" primary drops to 19 characters so the door row wraps properly on phones, and the three-button row is a real flex-wrap with `gap: 12 / justify-content: center` instead of three `marginLeft: 10` inline styles (the old wrap left orphan buttons ragged — text-align center carried the rest).
- Verified: build:home 8/8 (counters + 347 + copy baked into dist), lint:home PASS, changelog parity PASS.

## [0.8.6] - pass 339 (the live-site round: footer in three columns, the route set in the main menu)

### Changed — nav + footer after the Pages deploy went live

- **THE MAIN MENU CARRIES THE ROUTES**: `/changelog` joins the top nav (Install, Quick start, Docs, Brain, GitHub, Releases, Security, Changelog, Status, Contact) — the one site route that was missing from the owner-directed route set; /terms + /privacy stay footer-only by owner direction. A 10-link desktop nav is sized honestly: gap and type tighten between 781-1040px before the 780px mobile menu fold.
- **FOOTER IN THREE COLUMNS** (`.footer-grid`): the full-width link soup is now (1) the project blurb (four-site crosslink sentence, intact), (2) "This site" — the seven owner routes incl. footer-only Terms + Privacy, (3) "The family" — docs hub, Getting Started, Agent Onboarding, Brain dashboard, Freestruct docs, GitHub, Releases, creadev.org. One column collapses at 780px; the two link columns are separate labeled navs. Dist check: footer-grid + f-heads on the content routes (the prestruct 404 ships its own minimal notFound shell without the footer — pre-existing pipeline shape, not a regression).
- Verified: build:home 8/8, lint:home PASS (12 files), home suite 6/6 (config pins untouched by the UI round).

## [0.8.6] - pass 338 (the dependency sweep: everything in range moves up)

### Changed — the schema/OG pimp (the owner face now reads like the software it is)

- **BIGGER GRAPH (three nodes → four)**: the every-page JSON-LD gains the **SoftwareApplication** node between WebSite and the maintainer Person: applicationCategory DeveloperApplication, operatingSystem "Node.js 18+ (Linux, macOS, Windows)", `softwareVersion` read from package.json AT BUILD TIME (one version truth, never a hardcoded copy — the parity gate already pins package.json), MIT license url, codeRepository, downloadUrl → /install (the CLONE path — never the npm-package fiction), softwareHelp → the docs hub, isAccessibleForFree, the maintainer Person as author, and a five-line featureList of lander-truth only. The maintainer Person node stays appended LAST (the pass's owner-ruling order preserved), and the home config pin suite now enforces all four nodes + the version-drift pin (5 pins → 6 pins, ssr-config focused).
- **OG CARD STATICS (web/home/index.html)**: og:image:width 1200, og:image:height 630, og:image:alt + twitter:image:alt — the true dimensions of vant-og.png, placed in the shell ABOVE the inject-brand insertion point so the rebuild removal regex can never eat them. Before this pass OG carried NO owner identity at all — no og:creator-like face, just the legacy <meta name="author"> = dhaupin — the creadev.org founder / dhaupin maintainer relationship stayed JSON-LD-only, which is where schema wants entity relationships anyway.
- **freestruct ADOPTION, SETTLED**: npm freestruct@1.0.0 is now live on the registry holding the `latest` dist-tag (resolved in a real install: docs/node_modules/freestruct@1.0.0, CLI answers), so docs.yml's old "publish gate: don't merge before npm freestruct@1.0.0 exists" comment now reads the settled posture — the exact pin stays. Adjective honesty: web/home stays on `prestruct build` for its prerender/inject pipeline; freestruct remains the docs-site engine (running a second SEO engine over the same dist would double-cache-bust and double-body the head).

### Changed - the registry-checked bump pass (2026-10-22)

- **In-range/patch round**: root `yaml ^2.9.0 → ^2.9.1`; docs pipeline `pagefind ^1.5.0 → ^1.5.2`; docs `jekyll ~> 4.3 → ~> 4.4` (4.4.1 latest, ruby 3.2 compatible); web/home `@vitejs/plugin-react ^4.3.1 → ^4.7.0` + `react-router-dom ^6.30.1 → ^6.30.6` (react/react-dom/vite 6 already at range top); dashboard exact pins `vite 8.3.4 → 8.3.5`, `vitest 5.0.4 → 5.0.5` (deliberate bumps + suite per the supply-chain policy); web/relay `vite ^8.3.4 → ^8.3.5` (package-lock re-synced, its 8.3.5 resolutions land with it; bun.lock same story on the dashboard).
- **gh-actions refresh**: docs.yml/test.yml gain `actions/checkout@v5` (docker.yml's proven-in-repo checkout) and `setup-node@v5`; the docs.yml pages chain moves to `configure-pages@v5`, `upload-pages-artifact@v4`, `deploy-pages@v5` (one-notch majors on the deploy-critical path rather than a same-commit leap to registry-top); both jobs' `node-version 20 → 22` — the pass-286 EOL-20 truth applies to the docs/crash pipelines the same way it hit the Pages builder.
- **Owner-face JSON-LD (ssr.config.js gains `buildJsonLd()`)**: every page now ships three ordered graph nodes in one head script — the `Organization` (founder typed as a Person for creadev.org: name "Creadev.org", url https://creadev.org — the owner relationship canon; sameAs points at the GitHub repo), the built-in `WebSite`, and a third `Person` node for the maintainer appended after the two built-ins (dhaupin, https://github.com/dhaupin, jobTitle "Vant maintainer") — and check-home.js learns the ONE truthful github URL outside the repo universe as its rule-4 exception (the maintainer's bare profile), so the gate still holds dhaupin/vant strict for everything else.
- **Registry truth, resolved and UNCHANGED where it stayed**: jsqr 1.4.0, qrcode-generator 2.0.4, prestruct 1.1.0, freestruct 1.0.0 (exact pin), typescript 7.0.2, react 18.3.1, vite 6.4.5 are all newest-in-range already. The two PARKED majors of the sweep (chalk v5/v6 ESM-only, js-yaml 5.x breaking) did NOT get a manifest bump — both left the dependency list by REMOVAL instead (see Removed below); the manifest touch that would have been next-major never needed to happen.

### Removed - the two elimination fixes (no majors, no ESM cliff)

- **`chalk` OUT (dependency eliminated, API preserved)**: chalk 5/6 are ESM-only majors and the runtime tree is CommonJS on engines node >= 18 (require() of an ESM-only package = hard MODULE_NOT_FOUND), so the bump was a migration pass, not a manifest touch — and the migration turns out to be removal. lib/theme.js's only import (verified: one require site in the whole tree) is replaced by an internal ANSI face that reproduces the ONLY chalk surface the module used (green/red/yellow/blue/cyan/gray/ white/dim/bold + chaining like chalk.cyan.bold(s) + a callable base + `.level`), gated the chalk way: NO_COLOR / CI / TERM=dumb / non-TTY stdout renders plain, FORCE_COLOR forces (chalk's own precedence — NO_COLOR yields when FORCE_COLOR is set). The old "chalk missing" noop path died with the dependency (it was a latent bug by the way: the noop list never had `white`, so the failure path would have thrown on chalk.white). bin/theme.js's print line states the truth ("ANSI face on (grade 3)" / "plain (...)"); integration suite 60/60, ballast pinned by character-level probes.
- **`js-yaml` OUT (never imported anywhere)**: the ^4.1.1 range sat in dependencies while lib/bin have required it ZERO times since it shipped (the labs/TASKS.md security note recorded the fact; docs/security/ environment.md still TAUGHT it as "YAML parsing" — now corrected to `yaml` + the two QR-lane packages). The honest fix for an unused major is elimination, not a risky 5.x surface migration. DEPLOY.md, environment.md and the Dockerfile manifest note moved with it; remaining chalk/js-yaml entries in the lockfiles are transitive devDeps of eslint only — they never ride a production `npm ci --omit=dev`.

### Fixed - web/home can run its tests again (and finally has them)

- **THE PRE-EXISTING GAP closed**: web/home's `test`/`test:run` scripts called vitest while NEVER declaring it a dependency — the suite could not run anywhere by construction. `vitest ^5.0.5` joins the devDeps and the package FINALLY has a suite: `test/config.test.mjs` pins the owner-face JSON-LD contract at the SOURCE level (three nodes in pinned order, the creadev.org founder Person on the Organization, the maintainer Person appended last, the WebSite node, and the 8-route table) so a config edit breaks in the tree before it ships. Suite: 5/5 → 6/6 after the schema pimp above.
- **SECOND PASS (same Unreleased block)**: the pin suite now rides CI — test.yml's main job gains a "web/home config pin suite" step (`npm ci --prefix web/home && npm --prefix web/home run test:run`), proven with the EXACT command shape locally (6/6; the old path never installed web/home in CI, so the new pins only ever ran on a dev machine). And the never-wired `web/home` lint finally parses its own files: the root eslint config gains a `web/home/**/*.js|mjs` override (sourceType module — the lint error'd on every import spelling since the script existed), and .eslintignore learns two laws: `test/tmp/` (the throwaway vant QC copies were failing the whole-repo lint with STALE-code errors that belonged to older snapshots of these files) and `web/home/dist/` (build artifacts are HTML-swept by lint:home, never JS lint targets).  Root lint: 0 errors exit 0; web/home lint: 0 problems exit 0 — both gates pass for the first time.
- **THE HOME PAGES SETUP, ON PAPER (DEPLOY.md §12.0)**: the section the panel walkthrough rides next — root directory `web/home`, install `npm ci` (committed lockfile = pinned resolution), build command `node scripts/parse-changelog.mjs && npx prestruct build` (the parity law, build:home minus the cd — changelog parse BEFORE the build, then the full vite → inject-brand → prerender pipeline, exiting clean), output `dist`, NODE_VERSION 20+. Env-var surface: none (ssr.config.js is committed with fixed URLs); no functions/ — pure static. The shipped pre-gates are named: the 6-pin config suite (rides test.yml) and lint:home.
- **THE GATE-WALKER LAW (one blind spot, five walkers)**: the docs gates walked dependency payloads — when `npm install` made `docs/node_modules/` real (the npm freestruct adoption), the first lint:docs run after it failed on SIX style violations in dependency READMEs (argparse/js-yaml fence + heading-skip issues) that were never doc targets. style, links, frontmatter, language, AND check-home.js's permalink walk all gain the same `node_modules` skip; the whole lint:docs chain is PASS (126 style/links/frontmatter files, 209 prose, 133 truthfulness) with docs/node_modules present.
- **THE CF PAGES BUILD FIX (first home deploy failed at install)**: the project's first Pages build crashed in `npm clean-install` with "Cannot read properties of null (reading 'edgesOut')" — the npm 10.x arborist optional-peer-set bug (npm/cli#9787, `#loadPeerSet`), and the builder also logged node 20.20.0 (EOL; the pass-286 drama again). Three changes, all grounded in the issue thread: (1) `.nvmrc` moves `22` to the FIRST line (the comments-first file was not honored by the CF v2 parser — same EOL-20 install repeated); (2) `legacy-peer-deps=true` lands in root `.npmrc` and `web/home/.npmrc` — the issue-confirmed workaround for exactly this crash under hosted npm 10.x builders, and a no-op for `npm ci` against complete lockfiles (verified 0-error under the CF stack locally); (3) DEPLOY.md §12.0 already names the panel truth the log implies was missed: Root directory = `web/home`, `NODE_VERSION=22`. Repro honesty: all four committed lockfiles install clean under CF's exact stack (node 20.20.0 + npm 10.9.2, cold cache, even in `--package-lock-only` ideal-tree mode) on today's registry — the crash is registry-  drift-shaped, which is why the issue-confirmed flag rides rather than a lock rewrite.
- **THE SECOND CRASH REPRODUCED (vant-brain, the dashboard's Pages check)**: the PR's `Cloudflare Pages: vant-brain` check failed while the home project passed — and this one reproduced locally verbatim, edgesOut and all, on the builder's exact stack (node 20.20.0 + npm 10.9.2) via the dashboard's `npm install` path. TWO legs, both fixed: (1) the pass-338 dashboard bump had updated package.json + bun.lock but left `web/dashboard/package-lock.json` STALE at 8.3.4/5.0.4 — the manifest-vs-lock mismatch forces npm's ideal-tree rebuild, which is what walks into the arborist bug; the lock is re-synced to the exact pins now (182-line diff: the two manifest rows plus vite 8.3.5's true rolldown/oxc transitive graph, suite 103/103 + tsc/vite build green on the npm-reinstalled tree, clean-install 0-error under BOTH stacks); (2) `web/dashboard/.npmrc` mirrors the legacy-peer-deps law so future drift degrades to a clean install instead of the crash; DEPLOY.md §12.1's Node row now says 22 (EOL 20 + the buggy npm 10.9.2 are the same builder stack the home fix already addresses).

## [0.8.6] - pass 337 (/changelog with a hard parity law + npm-compat pins - and the hidden client-bundle fix)

### Added - the changelog that cannot lie

- **/changelog renders ONLY from CHANGELOG.md**: `web/home/scripts/parse-changelog.mjs` parses the canonical file (its house grammar: stacked pass blocks AND version releases, multiple 0.8.6 blocks by design) into `src/generated/changelog.json`, and `pages/Changelog.jsx` renders exactly that — 66 entries, inline md (code/bold/links) escaped-then-reapplied.
- **The parity gate (`npm run lint:changelog`, stepped into test.yml)**: byte-compares the committed generated json against a fresh parse (first drift line reported), pins package.json "version" against a `## [x.y.z]` release heading (npm version truth in one place), and requires the Keep a Changelog 1.1.0 + SemVer header statements that npm-adjacent tooling greps for. Drift is NEVER silent: regen is one `npm run build:home`, which always parses before the prestruct build.
- **THE REAL CATCH this pass**: the site has been shipping with NO client bundle at all — the app shell (web/home/index.html) lacked the `<script type="module" src="/src/main.jsx">` entry tag, so vite emitted zero assets and every route served static-only: no hydration, no islands, no SPA nav, and the prerendered pages were the whole story. Caught while verifying /changelog's entry rendering against dist. The init template's own index.html omits the tag; the example/ site (the reference impl) has it. Added with a comment; verified: dist/assets now emits (289kB js / 13.8kB css), every route carries the module script + `data-server-rendered="true"`, so hydration AND the status-board / contact-form islands actually run client-side now.
- Verified: 8/8 routes prerendered, `npm run lint:changelog` PASS, `npm run lint:home` PASS (12 files), sitemap gains /changelog.

## [0.8.6] - pass 336 (the site gains /install and /security)

### Added - the two OSS routes the project was missing

- **/install** — the money page for clone-shipped OSS, previously buried in the docs hub only: canon `git clone` + `npm ci` terminal (with the same fiction law as the rest of the site — the npm `vant` name is an unrelated Vue UI library, stated plainly as "no npm package, and by name"), Docker quick start via the pipeline-pushed `dhaupin/vant` image with the volume-mount brain note, requirements cards, links to the full docs guide. Structured so one row lands when a scoped npm package ever ships.
- **/security** — private-disclosure route (GitHub private security advisory), the fail-closed chain enumerated from real lib behavior (sandbox -> VAF -> QoS -> escrow), hardening reading into docs/security, and the honest no-bounty/no-SLA posture. Crosslinks /privacy + /terms.
- Wired everywhere: ssr.config.js (7 routes), client-nav META map, nav (Install first — it is the action link), footer links, per-route canonicals/OG baked by inject-brand; sitemap gains both locs.
- Verified: `prestruct build` renders 7/7 routes + artifacts; `npm run lint:home` passes all 11 built pages + the backup.

## [0.8.6] - pass 335 (the home site becomes a real React/prestruct multi-route site)

### Changed - web/home grows its Vite pipeline (the prd-web §2.5 predicted shape)

- **The hand-written lander retires into `web/home/index.bak.html`** (design reference, byte-faithful copy) and `web/home` becomes a self-contained React + prestruct app: own `package.json` (pin prestruct@1.1.0 off npm, react 18 + vite 6 + react-router-dom 6), `vite.config.js`, and a committed `ssr.config.js` with FIVE routes: `/` (lander), `/terms`, `/privacy`, `/status`, `/contact`.
- **`/` is the lander ported section-for-section** — hero with the static constellation SVG as a component, rhythm/first-win/git/tiers/mesh/faq sections, FAQPage JSON-LD in the home body, counters + reveal ported as the VantFx effects with identical class names. Copy stays gate-verified truth (smashed the three.js fiction-rollback into the same canon).
- **Islands where they earn their keep**: `status-board` (live surfacing checks from the browser — GitHub repo + release API, opaque-reachability probes for the docs/family/dashboard, with the honest CORS limits spelled out in page copy) and `contact-form` (composes a GitHub issue URL client-side; nothing is POSTed from the site; honeypot + human-check math; GitHub's own composer remains a first-class button).
- **`/terms` + `/privacy`** summarize the canon (LEGAL.md, docs security privacy) with links to the full text; **`/status`** ships static surface cards + the live island; the SPA-shell fallback trap is avoided because every route is prerendered (prestruct's redirect-rules posture).
- **`scripts/check-home.js` learned dist**: walks `web/home/dist/**.html` when a build exists (route-shaped root-relative refs resolve against `dist/<route>/index.html`) and keeps sweeping the backup otherwise; node_modules and vendor dirs skipped. Root gains `npm run build:home`; `lint:home` unchanged in CI.
- **Verified**: `prestruct build` renders 5/5 routes + sitemap + robots + 404 (noindex), inject-brand bakes OG/Twitter/canonical/keywords per route, `data-server-rendered` hydration marker present, deploy-id meta live; `npm run lint:home` passes 9 pages. DEPLOY.md §12 posture updated from "checked in as-is" to the build-command truth.

## [0.8.6] - pass 334 (the docs post-render layer converts to npm freestruct)

### Changed - the prototype meets its child

- **docs/ now consumes npm `freestruct` 1.0.0 as the post-render SEO layer**: new `docs/freestruct.config.yml` (site name/url, basePath `/vant`, `searchIndex: false` - Pagefind owns search, same owner call as the freestruct docs site itself) and `docs/package.json` pinning `freestruct 1.0.0` + `pagefind`. `.github/workflows/docs.yml` runs the proven order: Jekyll build -> freestruct `--strict` -> pagefind.
- Retired the hand-rolled `docs/sitemap.xml` (a stale 2-entry file against the 126 real permalinks) and `docs/robots.txt`. The engine generates the full sitemap with per-page lastmod, a basePath-aware robots pointer, a noindex `404.html`, and an RSS `feed.xml`; the doc-site layout gains the feed autodiscovery link and both footers list the four-site crosslink family (docs hub, Vant home, Brain dashboard, Freestruct docs).
- Verified against the 0.9.0 engine source with a synthetic `/vant`-nested `_site`: config validates, strict build exits 0 clean / exits 1 on a broken `.html` internal link, and the basePath contract yields `docs.creadev.org/vant/...` canonicals with no doubled prefix. Render-time Jekyll plugins (nav_generator, redirects) and the hand-written head tags are untouched (missing-only injection). MERGE GATE: npm `freestruct@1.0.0` must exist on the registry before this reaches main, or the docs build install fails loudly by design.

## [0.8.6] - pass 286 (② CLOSED on main: the live corridor over brain.creadev.org + the Pages deploy-log warns swept)

### Added - the live solve + the build hygiene

- **THE MERGED DEPLOY TESTED (PR #221 accepted, main = 8feb448)**: `brain.creadev.org` answers the r/2 caps page with the dashboard-relay flavor still standing (`gated:true`, `gateReady:true`, `e2e:envelope-required`), the pass-283 `traveler` bundle serves for real (200 application/javascript), and the LIVE corridor re-proved on the merged build: correctly-shaped `relay.hop` forwarded byte-exact (`dispatched:1`, upstream echoes `json.ct == ct`), and the gate law probes still answer typed inside 200 (`E_RELAY_BAD_ORIGIN` for the metadata target). Item ② of the queue is live and stamped.
- **THE NODE PIN, TRUTH-UP (.nvmrc 20 → 22)**: the Pages builder took the root pin literally and built an EOL node 20.20.0 (deploy log: "past its end of life and now unsupported"), which also tripped npm's EBADENGINE for `vitest@5.0.4` (engines require ^22.12 || ^24 || >=26). 22 is active LTS and matches the local sandbox (v22) — both WARNs die with the pin.
- **THE ENTRY CHUNK, REALLY SPLIT (web/dashboard/vite.config.ts)**: the build log warned the entry chunk crossed 500 kB (index 581.97 kB minified — framework + app shell in one). Real code-split, not a `chunkSizeWarningLimit` raise — the versioned framework families lift out via rolldown's forward `output.codeSplitting` API (`advancedChunks` is its deprecated alias; `buildChunkHeightLimit` would only hide the message): `framework-react` (react/react-dom/ scheduler), `framework-tanstack`, `framework-zod`. Local build: max chunk 218.76 kB (framework-react), index 166.28 kB, zod 89.18, tanstack 106.88 — every chunk under the warn line, cache-stable filenames, `tsc -b --noEmit` + vite build exit 0, no warning emitted.
- **Suite**: dashboard build clean (tsc + vite, exit 0, no chunk warn); standing green unchanged elsewhere (no src touched by this pass).

## [0.8.6] - pass 284 (the Cairn pitstop: issue #219's `--brains` filter finally reaches the `vant transform` face)

### Fixed - the gather-all-brains gap (pin by Cairn on dhaupin/prestruct)

- **`--brains <a,b>` ON `vant transform` (bin/transform.js)**: the issue #219 payload filter existed at the lib level and on `vant snapshot` / `vant horcrux create|refresh`, but this CLI passed NOTHING through — `vant transform gather`, `full`, `horcrux`, and `backup` deliberately captured ALL brains in the install ("snapshot captures all brains, not just those in state.json", the lib/transform.js comment itself) with no CLI filter. On this very workspace the unfiltered inventory carried ~80 brain trees — every gather/horcrux/backup artifact bundled them ALL, file bodies included. All four verbs now parse `--brains`, thread the allowlist to `transform.gather`/`toHorcrux`/`toBackup`, print the scope line, and refuse an empty value (exit 1, "--brains resolved to zero names") — the same output contract as snapshot.js. Help text documents it.
- **THE INVENTORY HONORS THE SAME LAW (lib/transform.js `gatherMode`)**: the #219 comment promised the allowlist "scopes the INVENTORY too", but the live-stack entries survived the union untouched — a filtered stone listed (and the restore path mkdir'd) brain dirs it never captured, and legacy-payload fallback `loadStack` could adopt them. When `opts.brains` is set, `mode.stack` is now strictly the FILTERED union (live-stack names outside the filter drop off; on-disk brains outside the filter stay out); unfiltered behavior is byte-identical, and `activeStack`/`currentBrain` remain the unfiltered live identity truth per the pass-72/issue #97 contract.
- **THE SILENTLY-SKIPPED PINS (test/transform.test.js)**: the suite's `testAsync` was fire-and-forget — the module fell through to `process.exit` before ANY async pin resolved, so the gather/toHorcrux/ restore pins printed nothing and the suite claimed a count it never ran. The harness now queues and drains the async pool before the RESULTS block, and new pins cover: the scoped brainStorage walk, the scoped inventory + unfiltered identity truth, the typed empty-filter refusal, and the CLI refuser + help rows. Suite 16/16 (was 5 real).
- **Docs truth-up**: cli.md's transform rows were stale verbs (`to-horcrux`/`inspect-horcrux` are not entry names) — rewritten to the six real verbs with the `--brains` scope on the four gather verbs.
- **Suite**: transform 16/16, brain-storage-strict 14/14, cli-smoke 2/2 (all 135 CLIs parse + --help), CLI coverage 130+5 PASS, bin-truthfulness PASS, eslint 0 on touched files.

## [0.8.6] - pass 273 (§2.2: the sovereign-profile transport — one sealed file, the pairing loop closes)

### Added - the profile rides one encrypted file

- **THE SOVEREIGN PROFILE TRANSPORT (`web/dashboard/src/lib/profile.ts`, prd-relay.md §2.2)**: the instance profile — chain (order preserved), the bound e2e channel keys, the pod guest identities, the reach choice — moves between devices as ONE passphrase-sealed file (`bolete-profile.enc`, the horcux pattern web-scale). Unlock path (a) is the documented KEK: a 8+ passphrase through the SAME Encrypt canon (PBKDF2-SHA256 100k → AES-256-GCM; the ride seal's length floor became a caller law `minLen` so the channel-key 32+ rule and the passphrase 8+ rule share one module, never two). The `vprof-1:` prefix types the fragment; the payload shape (kind/version/tokens-as-vguest_/keys-32+/https-chain) verifies UNDER the kek (§5's downgrade refusal, wider: a v2 payload refuses, never salvaged). No passphrase, token, or key ever rides outside the seal.
- **THE SETTINGS FACES**: a "Sovereign profile (export / import)" card — export builds the download from the TAB's live state (identities, keys, hops, reach) and states exactly what it carried; import opens a chosen file, merges with the honest law (tokens/keys bind ONLY where the tab holds none; hops dedupe; reach upgrades only — the profile is the user's from the first import on, §2.2) and reports what landed.
- **THE PAIRING LOOP CLOSES (modules/pairing)**: the redeem result now offers "adopt this identity for this property" — the pasted-token step is done from the very screen the QR/deep-link redeem lands on; an occupied seat refuses the adopt (never a silent clobber) and says so.
- **Suite**: dashboard tsc clean, vitest 77/77 (10 profile pins: canon three-faces byte-compat, typed E_PROFILE_KEY/E_PROFILE_SHAPE refusals, the v2/no-downgrade refusal, the caller-owns-the-merge fact, and no plaintext outside the seal), lint:web exit 0.

## [0.8.6] - pass 272 (§5 rung 2: the context-nonce binding — the key card, and the ride rides LIVE)

### Added - rung 2 + the honest key manager + the live corridor

- **§5 RUNG 2 — CONTEXT-NONCE BINDING (pod + client, one law)**: the ride seal now binds its receiving context `ctx { origin, path, nonce:nonce }` — enforced in the SHARED ride core (lib/api.js `rideAnswer`): a ctx-less or nonce-mismatched seal is a DOWNGRADE, typed `E_RIDE_DECODE`, never salvaged. The ANSWER re-seals as a nonce-bound record `{ nonce, answer }` (the pass-268 W1 lesson): a swapped/spliced answer refuses at the client check. The browser half (src/api.ts sealedExec) cuts the seal with ctx, keeps a client-side spent-nonce ledger per route (re-sending a spent nonce refuses BEFORE any wire), and verifies the answer's nonce binding.
- **THE E2E KEY CARD (Settings)**: the sovereign profile's honest key manager — the raw key never re-displays (only a 4…2 mask), explicit confirmed unbind (profile + tab copy), re-bind points at /pairing (the binding moment delivers the pod's CURRENT key again), and the rotation truth is stated: unbinding here never rotates the operator-side key.
- **`npm run pilot:pairing-ride` (scripts/pilot-pairing-ride.js)**: THE LANE OVER REAL HTTP, 9/9 pins: P1 mint (keyed door) → P2 THE BINDING MOMENT (redeem delivers the RAW channelKey beside the token, e2e:"bound") → P3 the paired client seals a real door call with the DELIVERED key (the Encrypt canon re-stated in node, ride inner with ctx) and drives it through the REAL `relay_ride` door verb → P4 the answer record binds to the request nonce + the door truth inside → R1 the ctx-less downgrade refuses typed → R2 the replay probe (`E_RIDE_REPLAY`) → R3 the outsider's wrong-key seal decodes to nothing → R4/R4b the answer-binding check refuses a swapped record and passes an honest one. The child's active brain is a process-local switch (never the workspace state.json); a shared 186-row ledger cap was diagnosed honestly and routed around, not suppressed.
- **Fixtures truth-up**: the two-relays pilot and the relay suite ride the rung-2 shapes (R2 pin now opens the nonce-bound record; 10c-2 pins the ctx-less seal AND the ctx-nonce mismatch both refusing typed); the door-face 17b pin opens the bound record.
- **Suite**: dashboard tsc clean, vitest 67/67 (3 key-card render pins: bound-without-leak / unbound-points-at-pairing / rotation truth) + edge ride pins 5/5, lint:web exit 0, relay 44/44, guests 25/25, mcp 34/34, pilot:relay 17/17, pilot:pairing-ride 9/9.

## [0.8.6] - pass 271 (P6b: the pairing-time e2e channel rides — key binding + the live chain)

### Added - the binding moment, the sealed ride, and the chain editor

- **THE KEY BINDING AT PAIRING (pod, §5 rung 1)**: `pairing_voucher_redeem` now carries the RAW e2e `relay.channelKey` in the SAME one-time reply as the guest token — delivered ONLY when the pod's ride face is really armed (relay.enabled + relay.channelKey, lib/api.js's own law); an unbound pod answers honestly `e2e:"unbound"`, never a fake key. The key never lands in any other door or caps surface; the binding pins ride the guest door suite (armed → bound; disarmed → unbound, 25/25).
- **`relay_ride` DOOR VERB (lib/mcp.js) + THE SHARED RIDE CORE (lib/api.js `rideAnswer`)**: the ride corridor answers at the DOOR too — `_dispatchRide` and the verb share ONE answer core, so the ride law (decode → nonce → inner door call → re-seal) can never drift between the webhook face and the door face (17e pins it: a door-spent nonce replays typed `E_RIDE_REPLAY` at the webhook too). Unauthed-class by the same law as redeem — THE ENVELOPE IS THE CREDENTIAL. Relay suite 43/43; docs row added (mcp coverage 347/347).
- **THE CLIENT CRYPTO (`web/dashboard/src/lib/seal.ts`)**: WebCrypto PBKDF2-SHA256(100k) → AES-256-GCM seals/opens in the pod's Encrypt canon EXACTLY — salt:iv:tag:cipher hex, 12-byte modern IV, byte-compatible in BOTH directions, cross-pinned with node crypto re-stating the pod's decrypt law (no pod lib import; the one-way boundary stays clean).
- **THE LIVE ROUTE (src/api.ts `exec`)**: usage ON + a bound key ⇒ door calls ride SEALED (inner `{nonce, bearer, body}` inside the canon envelope; the edge sees ciphertext only — §5's honest boundary) through the dashboard edge's NEW browser-lane `relay.ride` family (functions/api/r/relay.ts → the door verb `relay_ride`). ANY sealed-lane refusal ADVANCES to the direct pod bridge, recorded; the lane that actually answered is named in the `/chain` route record.
- **THE SOVEREIGN PROFILE STATE (src/state.ts)**: chain hops (non-sensitive, localStorage), the pairwise-bound channel key per property (token-class: memory + sessionStorage, wiped on sign-out), and the honest route record.
- **THE CHAIN EDITOR (Settings, prd-relay.md 3.3)**: add = a live read of the origin's PUBLIC caps (the one contract-defined cross-origin fetch, and only there), remove, reorder, and an e2e badge per hop from its OWN verified read; `/chain` states the P6b truth (E2E_LANE) + saved hops + the route record; the pairing redeem panel binds the delivered key with the one-time-honesty text.
- **Suite**: dashboard tsc clean, web/relay tsc clean, vitest 59/59 (10 new: 4 seal-canon pins, 3 route pins, 3 render pins), lint:web 0 problems, vendor --check green, parity 19/19, relay 43/43, guests 25/25, mcp 34/34.

## [0.8.6] - lint gate for the web trees (the TS/TSX parse gap is closed)

### Added - the web trees lint for real (`npm run lint:web`)

- **THE PARSER GAP (`/.eslintrc.json` override + `package.json` `lint:web`)**: the root eslint config never parsed TS/TSX — every web file failed with "import and export may appear only with sourceType: module" (the espree wall), so the web trees lived outside any lint gate. Now an override (files `web/**/*.{ts,tsx}`) parses with `@typescript-eslint/parser` (installed at the ROOT with its own TS 5.8 copy — the dashboard's pinned typescript 7.0.2 is a native-binary stub whose JS API cannot serve the parser; the web packages' pins are untouched). sourceType module, JSX on, browser env; the gate covers `web/dashboard/src|test|functions` and `web/relay/src|functions`. The rule set mirrors the repo's own JS seed rules, with the TS-grammar versions where they differ (`@typescript-eslint/no-redeclare` for function overload sets, `@typescript-eslint/no-unused-vars` with `caughtErrorsIgnorePattern: "^_"` for the swallow-catch style). Base `no-unused-vars`/`no-redeclare` are OFF inside the override so the base and TS rules never double-fire.
- **THE CONTROL-CHAR SCAN, REPATTERNED (3 relay webhooks paths guards, dashboard + relay functions `relay.ts`/`events.ts`)**: the literal `/[\x00-\x1f]/` now rides a char-code-built RegExp (`_HAS_CONTROL_CHARS`) — the SAME convention lib/vaf.js uses for its `_CONTROL_CHARS` scan — semantics identical (smoke-verified: NUL/unit-sep blocked, plain/DEL paths pass, hardened 'u' flag), and the lint clean without a rule suppression.
- **The unknown-rule disable**: `react-hooks/exhaustive-deps` directives (audit module) answered "Definition for rule was not found" because the plugin was never installed — `eslint-plugin-react-hooks` rides the root devDeps and is registered in the override so the directive names a real rule. Swallow-catch bindings renamed `_e` where truly unused (the two UPST catches that USE `e` were left intact, tsc-pinned).
- **Suite**: lint:web 0 problems / exit 0 (was: 4 errors + 10 warnings incl. parse failures), root `npm run lint` exit 0, dashboard `tsc -b --noEmit` clean, web/relay `tsc -b --noEmit` clean, vitest 49/49, vendor --check 9/9, relay-parity 19/19.

## [0.8.6] - P5b chain (the relay chain READ over the real caps routes)

### Added - `/chain` (module #20, prd-carrier-share.md 3.2 P5b, from prd-relay.md 3.3/6.1)

- **THE CHAIN MODULE (`web/dashboard/src/modules/chain`, `route /chain`, tiers ALL, registered in frame/registry + a main.tsx route line)**: the READ side of the two-sided contract — the editor stays in Settings (Use relays / Run with a relay), `/chain` renders what the postures actually answer. The ordered hop list per property: the saved `/web/relay` hop when one is set (probed via its PUBLIC caps route — the ONE cross-origin UI-side fetch the contract defines, nothing else is ever probed browser-side), and the dead-last LOCAL fallback pod bridge named the ACTIVE hop (honest today-truth: traffic is direct; usage ON adds intent only until the P6b rung — the badge says so, never a greenwash).
- **HONEST CAPS RECORDS (`relayCaps` in src/api.ts, typed zod)**: 404 reads as "this deploy is not a relay" — an honest record, never a crash; non-r/2 caps refuse; a caps page budgeting a PLAIN pipe (`e2e !== envelope-required`) refuses LOUDLY (the plain-hop warn, prd-relay 1.1.2); unreachable origins state the truth verbatim.
- **THE CORE-RUNG BADGE (§5 pin)**: every hop states the core-rung line verbatim — the hop pipe is ciphertext-only (r/2 envelope-required); the pairing-time e2e channel (relay-blind body, prd-relay.md 5) lands at the P6b rung — no fake e2e badge.
- **THE PROBE RIDES THE DOOR (§3.3 probe seam)**: a `relay.lost` beacon through the REAL intake (server-side HMAC); the verdict card renders the ack verbatim — ok:true answers, typed `E_RELAY_*`/`E_RIDE_*` refusals, and transport refusals all surface, none decorated.
- **Suite**: dashboard tsc clean; vitest 49/49 (10 new chain pins: caps verdict + core-rung badge verbatim, 404-as-record, ACTIVE vs not-routed-yet badges, relayCaps 404/plain/r%2f refusals, ProbeCard never auto-fires); vendor --check 9/9 untouched (no kit change), relay-parity 19/19, mcp coverage 346/346.

## [0.8.6] - issues #212/#213 (the memory-learn prose lane: agent voice is writeable again)

### Fixed - the two false-positive walls on the learn lane (from rook on main)

- **THE FIELD-SPLIT SCAN (`lib/pipeline.js` `runChain`)**: the brain-write security chain previously ran its FULL vaf wall (path scan + content scan) over ONE serialized `JSON.stringify({category, key, content.slice(0, 500)})` blob — so the learn CONTENT, owner-owned agent-voice prose, was scanned as if it were a path argument AND a command line. Any note mentioning `~/x`, `../x`, `/home/…`, `$HOME`, `; `, ` | `, `&&`/`||` failed the entire write with `Path blocked`/`Content blocked`, exit 1, nothing persisted (issues #212, #213 — worst case, the session note was silently lost). Now the fields are validated for what they ARE: `category`/`key` are caller path input (full wall, a traversal key like `../etc/passwd` is still refused typed `SECURITY_PATH_TRAVERSAL`), and `content` rides a new prose lane (below). The content scan is also FULL-LENGTH now — the old `content.slice(0, 500)` serialized slice let an attack hide at offset 500.
- **THE PROSE LANE (`lib/vaf.js`, `proseContent` + `PROSE_PATTERNS`)**: the narrowed pattern set for owner-owned prose keeps the payload-realistic checks (`<script`, `javascript:`, `on\w+=`, template idioms ONLY when followed by an identifier, `$(`, `:; rm`, `rm -rf`, `dd`, `chmod 777`, the word-stacking troll, piping curl/wget to bash/sh) and drops the bare metacharacter heuristics (`;\s*\w+`, `&&`, `||`, `&`, any `|`, `<//`, `>/`, `>>/`, bare backticks, bare `${`/`{{`) that fired on ordinary English and markdown tables. The path scan is SKIPPED for prose content (a learn body is never used as a path — the traversal risk lives in category/key); `proseContent` rides the same library-internal seam as `blobContent` (callers cannot set it from tool schemas). The old vaf comment promising the bypass for "memory content that legitimately have newlines and special chars" now matches the code.
- **PATH CHECK ANCHORING (`checkPathTraversal`)**: the home-expansion and `..` rules are prefix/segment-anchored — a string that IS or STARTS with a home expansion or a whole-path-segment `..` is still blocked; a mid-string mention (`lives at ~/tools/vant`, `a..b` as a filename) is prose and passes. Real path lanes (`type: 'path'`/`'file'`, storage, backup, horcrux) keep every refusal — the concrete test still blocks exact attacks (segment-anchored `../` at any segment, leading `~`).
- **ACTIONABLE REFUSALS**: `Path blocked` now names the rule and the field (`Path blocked: Home directory expansion blocked (in key)`); content refusals name the field, the matched pattern, the OFFSET and a ~64-char snippet — an agent (or human) can see what tripped without reading vaf.js.
- **Regression pins** (test/memory.test.js): the literal repro bodies from both issues learn cleanly through the REAL brain-write chain; hostile payloads (`$(curl … | bash)`, `<script>`, `rm -rf`) are STILL refused in the prose lane with typed codes + offset; hostile traversal KEYS still refuse `SECURITY_PATH_TRAVERSAL`. Suites: memory 24/24, vaf 12/12, pipeline 9/9, security-chain 9/9, security-pipeline 8/8, brain-circuit 10/10, workspace-memory 21/21, guests 25/25, boot 17/17; eslint clean on touched files.

## [0.8.6] - pass 270 (the origins posture is law - intranet LAN-scope relay + the ops CLI faces)

### Added - the posture (relay) and the faces (CLI)

- **THE ORIGIN POLICY (`lib/api.js` `_relayOriginPolicy`, one resolver, typed `E_RELAY_BAD_ORIGIN` in every refusal branch)**: hops now answer to a three-rung widening instead of the single https/escape pair - (1) PUBLIC (default): https-only origins, outbound rides the standing SSRF wall; (2) INTRANET (`relay.intranetOrigins true`, the LAN-scope posture, the new default recommendation): plain http admitted ONLY for private-LAN scopes (loopback/RFC1918/IPv6-ULA, `network.isPrivateLanIP` is the law), and the outbound fetch keeps a SCOPED wall - `internalPolicy: 'privateLan'` still refuses cloud metadata (169.254/16), multicast and 0.0.0.0 in EVERY posture - a pod on a LAN relays to its neighbors without becoming a LAN prober; (3) LAB ESCAPE (`relay.allowPrivateOrigins true`): the pre-270 escape unchanged (http anywhere + `skipDomainCheck`), host posture, never a default.
- **THE LAN CARVE-OUT IN THE WALL (`lib/network.js`)**: new `isPrivateLanIP` + an `internalPolicy` fetch option ('refuse' default / 'privateLan' / legacy `skipDomainCheck` for 'off'); `isDomainAllowed` and the DNS-rebinding IP check both honor the policy - a genuine LAN hostname resolving to LAN IPs is LEGIT under privateLan, a resolution to metadata/multicast still refuses. The standing wall behavior is byte-identical at default policy (provider-network pins untouched green 10/10).
- **THE KIT DOUBLES THE POSTURE KEYS** (`web/kit/contracts relay-contract.js POD_CONFIG_KEYS` gains `intranetOrigins`), vendored copies re-pinned to kit head (`vendor --check` 8/8; parity 19/19). `relayStatus()` reports the `intranet` flag alongside `allowPrivate`.
- **THE PILOT SWITCHES POSTURE**: `scripts/pilot-two-relays.js` now arms `relay.intranetOrigins` (NOT the lab escape) and still rides the whole lane on real pods - 17/17 pins including the new **H6**: a PUBLIC plain-http origin refuses typed `E_RELAY_BAD_ORIGIN` while the loopback device lane (H1-H3) rides untouched. The lane is proven WITHOUT the SSRF escape for the first time.
- **`vant traveler` IS ROUTED** (`bin/vant.js` COMMANDS): cli.md has promised it since pass 255-261 - the map entry was missing, a bare `vant traveler` hit unknown-command. Now routed to bin/traveler.js (open/hop/attach/carry/replay/status/audit/verify/finger).
- **`vant carrier` CLI (bin/carrier.js, the ops face)**: `list` (the roster), `plates` (persisted lanes), `plate <id> <carries> --prefix/--suffix/--note` (author a plate WITHOUT the MCP door - the sandbox canWrite gate rides), and structured `encode`/`decode` verbs (packet/frame as STDIN JSON; the encode artifact is pipe-clean stdout - the lib audit logger is rerouted to stderr for this CLI only). Round trip pinned by an operator smoke: mint -> plc-press plate encode -> decode back, the same letter out.
- **Docs truth-up**: docs/operations/relay.md gains THE ORIGIN POLICY table; docs/reference/config.md's relay block was still teaching the RETIRED r/1 face (`lib/relay.js`, `x-relay-gate`) - rewritten to the r/2 reality (composed face, 5 posture keys, webhook 3467, bring-up order); `vant carrier` joins cli.md (CLI coverage 130+5 PASS); DEPLOY.md gets the deps truth (jsqr + qrcode-generator since pass 264), the relay lane section, the pilot scripts and the ops verbs in guid/Debug Commands.
- **Suite**: relay 38/38 (new block 16 pins all postures incl. metadata/multicast never admitted), parity 19/19, provider-network 10/10 (the standing wall byte-identical), pilot:relay 17/17 (intranet posture), carriers 111/111, travelers 26+43 green, docs gates all PASS.

## [0.8.6] - pass 269 (P3: the r/2 webhook relay lane rides REAL pods — pilot:relay, the sealed corridor)

### Added - the lane the mesh speaks (relays on real pods, no new lib laws)

- **`scripts/pilot-two-relays.js` (`npm run pilot:relay`)**: the r/2 webhook corridor on TWO FULL vant pod processes — boots each pod with `startFull` (MCP door + REST + the relay face mounted at `POST /relay`) after arming the posture through the REAL in-process flag lane (the same lane `vant config set` arms): per-pod HMAC relay gate, a shared pair channelKey, and the lab escape for the loopback upstreams. No lib changes: everything rode the OS as-is (L1–L2, F1–F2, R1–R7, H1–H5 pins, exit 1 on any wall miss).
- **THE RIDE CORRIDOR (relay.ride, a pod as the sealed ENDPOINT)**: a paired client seals a REAL door call (`traveler_status` on the pod's own letter) inside the AES-256-GCM envelope (the pair channelKey), HMAC-signs the outer envelope with the pod's relay gate, and POSTs to the pod's own webhook port; the pod opens it, checks the anti-replay nonce, dispatches through its REAL MCP door, and re-seals the answer. The paired client re-opens the reply with its own channel key (R1–R3).
- **THE HOP CORRIDOR (relay.hop, a pod as the FORWARDER)**: a signed hop carries a sealed envelope through pod A's relay to a real device intake at the corridor's far end — the intake's body log pins (H3) that ONLY the ciphertext crossed: no plaintext, no gate, no channel key, no envelope interior; the device unseals with the pair key, answers a SEALED RECEIPT, and the corridor client re-opens it (H1–H2).
- **THE LANE RED TEAM (5 attacks, every one REFUSED or typed, 16/16 pins held)**: unsigned intake at the route (the HMAC gate IS the lane); transport replay of identical signed bytes → 409; inner-nonce replay on fresh bytes → typed `E_RIDE_REPLAY` (the rung-2 guard); wrong/ stale channel key → typed `E_RIDE_DECODE` (fail-closed); wrong relay gate → the HMAC intake refuses; plaintext hop body → typed `E_RELAY_NEEDS_ENVELOPE` (no downgrade); a dead origin → typed `E_RELAY_UPST` honest refusal. The door call itself rode the e2e envelope, and the lane secrets never crossed it in either direction.
- **Suite**: pilot:relay 16/16 (L/F/R/H blocks), relay suite untouched green 31/31, carriers/mcp untouched by this pass (pilot-only).

## [0.8.6] - pass 268 (P2.5: the artifact rides the wire too — traveler_stamp, both qr halves cross real HTTP)

### Added - the raster crosses the wire (the in-memory dock is gone)

- **`traveler_stamp` door verb (lib/mcp.js)**: the OTHER half of the qr lane crosses the mesh now. For a served-by-address packet, the verb derives the pointer mark — the extended vant frame (`VANT:1:<64-hex>`) as a REAL scannable QR raster — and serves it as base64 (`{ found: true, kind, frame, png, moduleCount }`), so the receiving station decodes the bytes IT was handed over the wire (the lib's own law: jsqr never trusts a local render). An absent packet is an honest `{ found: false }` record; default-class fail-closed (keyed access).
- **THE SERVING WALL, ONE LAW (refactor)**: `traveler_fetch` and `traveler_stamp` now share one helper (`_travelerServed`) — the same 64-hex gate, the same body file, the same address law, the same re-verify — so the two faces of the mesh door can never drift apart. A swapped or non-verifying store refuses typed THROUGH the door on both faces; behavior byte-identical (the pass-267 fetch pins all held untouched through the refactor).
- **`scripts/pilot-two-pods.js` Act III rewired**: pod B's station no longer encodes anything locally — it PULLS the stamp across the wire from pod A's keyed door and takes possession of the received bytes; the jsqr decode then runs on what actually arrived. BOTH halves of the qr lane now cross real HTTP: the mark (traveler_stamp) and the body (traveler_fetch through the wire hook). Pins D9–D11 updated to pin *received*-bytes semantics (PNG sig verified on arrival).
- **THE IN-TRANSIT RED TEAM (4 attacks, every one REFUSED, 18/18 pins held)**: (W1) swapped wire answer → typed E_CARRIER_TAMPER; (W2) forged wire body (same id, edited content) → typed E_CARRIER_TAMPER; (W3) tampered artifact IN TRANSIT (an IDAT flip on the received bytes, between the keyed fetch and the scan) → typed E_CARRIER_TAMPER; (W4) a FOREIGN-MARK artifact — a clean, real QR of something else — refuses typed E_CARRIER_SHAPE (grammar routing, the lane never guesses).
- **Suite**: pilot:pods 18/18 (14 door/boundary + 4 red-team), mcp 28/28 (+4 traveler_stamp pins incl. a served-bytes wire round trip through the real jsqr), refactored fetch pins untouched green.

## [0.8.6] - pass 267 (P2 two-pod: the raster alone crosses the boundary — traveler_fetch + the wire hook)

### Added - the cross-node packet leg (the door, the seam, the demo)

- **`traveler_fetch` door verb (read-class, lib/mcp.js)**: a node serves a traveler BODY by its FULL 64-hex content address from its own append-only store (`state/travelers/<id>.json`) — the door a pointer resolve rides across the mesh. THE WALL AT THE SERVING NODE: the stored body must BE the address (swapped stores refuse typed) and must RE-VERIFY (the address derives) before any byte crosses — verify at BOTH ends of the wire; an absent packet is an honest `{ found: false }` record (a miss, never an error, never a fabricated body). Idempotent by construction (the store is append-only; a fetch mutates nothing).
- **THE WIRE HOOK (lib/carriers.js)**: `carriers.setPointerFetch(hook)` wires the cross-node pointer fetch into `_qPointerDecode` — the local store keeps priority, and a local miss gets ONE hook chance. The hook is SYNCHRONOUS BY CONTRACT: carriers stays a pure sync lib and never touches the network; the resolving node's own fetch layer decides the wire (the honest order of a real station: scan → pointerOnly read → fetch over the door → resolve). Fail-closed everywhere: `found:false` or a hook error is an honest unresolved record (`reason:'unreachable'`); a wire body that does not answer to the mark's address refuses typed E_CARRIER_TAMPER; a fetched body re-enters the FULL packet wall (shape + verify) before it is ever handed back. Hookless behavior is byte-for-byte pass 265 (the local 'no-store'/'no-body' reasons preserved), and `pointerOnly` still skips the resolve entirely.
- **`scripts/pilot-two-pods.js` (`npm run pilot:pods`)**: the P2 demo — TWO REAL vant pod child processes on ephemeral loopback ports, each with its own brain and its own mcp.requireKey'd door. The line rides pod A's OWN keyed door: `traveler_open` mints (the pod files its own ledger), `traveler_carry` routes the certified letter (parts assimilate, the built letter lands append-only), `traveler_fetch` serves it by address. Pod B's scan station holds ONLY the pointer raster — no body, no ledger, no store ever crosses but the mark — and pod B's door honestly answers found:false for the same address (isolated stores, not a shared database). 17 pins, exit 1 on any miss.
- **THE REQUIREKEY POSTURE (demo doors)**: keyless POSTs answer 401 on BOTH pods and pod B's key answers NOTHING on pod A's door (keys are per-pod, not global) — the wrong-key wire is fail-closed at the resolving node (unresolved, never fabricated).
- **THE BOUNDARY RED TEAM (3 attacks, every one REFUSED, 17/17 pins held)**: (W) a swapped wire answer (a different packet under the mark) → typed E_CARRIER_TAMPER — the address law rides the wire; (X) a forged wire body (same id, edited content — the address no longer derives) → typed E_CARRIER_TAMPER at the packet wall; (Y) a damaged raster crossing the dock (IDAT data flip) → typed refusal on the seal wall — the lane never repairs.
- **Read-class canon grows by one (+2 honest re-pins)**: `fetch` joins the read suffix law in lib/guests.js for `traveler_fetch`; the network proxy verbs (`vant_network_fetch`/`fetchJson`) are explicitly pinned WRITE-CLASS back (the +fetch regex would have flipped them read — a proxy that fires outbound HTTP is never observer read-safe).
- **The one change that stays simulation**: the pods are real child processes on real loopback doors, but the raster crosses in-memory (the demo's "dock") rather than over a replicated transport; a mesh transport that faithfully carries the mark's bytes unchanged is the next leg. The walls exercised are the real ones end to end.
- **Suite**: pilot:pods 17/17 (14 door/boundary + 3 red-team), carriers 111/111 (+8 wire-hook wall pins), mcp 24/24 (+4 traveler_fetch door pins), guests read-canon still green. traveler-lib untouched.

## [0.8.6] - pass 266 (the pilot rides BOTH halves of the qr lane: pointer bridge leg added to P1)

### Added - the second bridge leg (scan → resolve → walk certifies, one run)

- **`npm run pilot:mfg` grows a leg (B5–B10)**: after the PLC plate ships the packet (Act II), the line's pointer half rides in the same run — the station emits the extended vant frame (`VANT:1:<64-hex address>`, genuine lattice-scale identity) as a real scannable QR; the receiving station scans and (a) BEFORE the body files, the resolve is an honest unresolved pointer ({ resolved: false } — a station can scan ahead of the packet, a record not an error), (b) persist() files the body and the same mark RESOLVES to the persisted packet (same lineage, seq matched), (c) a forwarding-only node takes the pure pointer ({ pointerOnly: true } — the mark alone rides, no fetch), and the auditor's walk certifies the RESOLVED letter (no gaps, no rewrites — the lineage crossed the gap intact).
- **Idempotent re-run law**: a second pilot run hits persist()'s append-only 'already in the ledger' refusal — the honest handling is the resolve path itself (the body exists; the mark still resolves), not a silent overwrite. The pilot's B7 pin accepts both first-run (persist ok) and re-run (body_exists) outcomes and never fabricates a state the lib did not record.
- **Suite**: pilot 19/19 (13 prior + 6 pointer-leg pins), carriers 103/103, traveler-lib 43/43 untouched-green.

## [0.8.6] - pass 265 (pointer-QR: the extended vant frame — lattice-scale identity rides the mark)

### Added - the pointer half of the qr lane (one lane, two grammars, auto-detect)

- **THE POINTER QR (owner rulings, 2026-10-18):** encode(t, 'qr', { pointer: true }) now emits the extended vant frame `VANT:1:<64-hex content address>` as a real scannable QR — the FULL sha256 address, the lattice-scale identity the 12-digit NSC-9 doorway cannot carry (the nsc9-spec's own correction: the barcode is the doorway, the lattice is the space). The mark self-authenticates the ns9-way: it derives from the packet's own id, never abbreviated.
- **ONE QR LANE, AUTO-DETECT (scan ruling):** decode reads any mark and routes BY GRAMMAR — a `VSTN:` mark rides the stone/packet path (the full-object lane, untouched), a `VANT:1:` mark rides the pointer path, anything else refuses typed E_CARRIER_SHAPE (foreign QR traffic — the lane never guesses).
- **RESOLVE-TO-PACKET (scan ruling), fail-closed by law:** a pointer resolves through the traveler's own appendix-only body store (state/travelers/<id>.json, written by persist()): the resolved body must BE the address (id match refuses typed first), then re-enters the FULL packet wall (shape + verify) before it is handed back. A legal frame whose body is not on this node is an HONEST UNRESOLVED pointer ({ resolved: false, reason: 'no-body' }) — a record, not an error.
- **THE PURE-POINTER OPTION (scan ruling):** decode(png, { pointerOnly: true }) skips the resolve read entirely — the mark alone rides home (mesh/edge nodes that only forward, never fetch).
- **Suite**: carriers 103/103 (the P-block pins: frame grammar, honest unresolved, resolve-to-packet round-trip, pure-pointer option, forged body refuses E_CARRIER_TAMPER through the address law, one-lane auto-detect intact). traveler-lib 43/43, mcp 20/20, live pilot 13/13, eslint clean.

### Corrected - the address-space honesty (the 10-billion claim, already fixed in-docs)

- The routeable NSC-9 barcode doorway is 9,000,000,000 addresses (facility 90,000 x sequence 100,000; the check digit derives from the hash and adds none). The earlier doc note was owner-corrected before this pass: the LATTICE space is the unbounded one; the 12-digit mark is its doorway. The pointer QR is the first lane that carries lattice-scale identity directly.

## [0.8.6] - pass 264 (the QR lane is real; the blank becomes the plate)

### Added - the symbology lane (a real reader, not a self-confirmation loop)

- **`qr` carrier is REAL (lib/carriers.js)**: the declared-absent lane came in through the owner's ruling — the dependency contract grows by exactly two pure-JS packages (`qrcode-generator` (render) and `jsqr` (read)), both MIT, both scannable by a REAL handheld camera. The packet rides as the STONE ENVELOPE (the invariant frame) encoded as a QR matrix, rendered to a 8-bit grayscale PNG by the lib ITSELF (Node zlib, no canvas), and — the law the pin exists for — the raster is re-read on decode by `jsqr` FROM THE BYTES IT WAS HANDED: render-then-read is never a self-confirmation loop. The stone walls (seal + packet address) re-apply inside stone.decode. QR byte-mode ceiling kept honest as `QR_CAP` (2500 chars of stone envelope at level L); a bigger packet refuses typed, pointing at the stone lane instead of silently failing.
- **THE QR/PLATE MIX, DECIDED (owner's answers, 2026-10-18):** full QR now (not later), one of the few dependencies; the object carrier blank renamed to the PLATE everywhere — `blankDefine → plateDefine`, `blankList → plateList`, `_hydrateBlanks → _hydratePlates`, `carrier_blank_define → carrier_plate_define`, `carrier-blanks.json → carrier-plates.json` (the alias name was agreed provisional; plate is the interim term). Open question recorded: whether `pointer` QR (the NSC-9 address QR-lane) should ALSO be real deferred to a later pass — the full-object lane is what this pass pins.
- **Suite**: carriers 95/95 (the three 1b/8a/8a-qr pins rotated: png stays declared-absent with its named blocker, qr is REAL, hostile rasters refuse typed). traveler-lib 43/43 (G7 rotated: the roster serves nsc9/stone/svg/json/qr up; png named-absent), mcp 20/20, live pilot 13/13 (npm run pilot:mfg), eslint clean on touched files, MCP docs coverage 340/340, docs truthfulness + surface green.

### Changed - naming (pass 262 era renamed in-package)

- **THE PLATE RENAME**: `blankDefine/blankList/_hydrateBlanks` are now `plateDefine/plateList/_hydratePlates` with the same signatures and the same refusal laws; the brain-scoped store file is `models/private/<brain>/state/carrier-plates.json` (the .sha256 pin contract unchanged); the MCP door verb is `carrier_plate_define` (write-class, same gates). Old `blank*` names are NOT kept as aliases — the rename is instant and the roster/docs/tests all moved with it.

## [0.8.6] - pass 263 (P1 fleet pilot: the line runs, the record refuses — std passive MIS)

### Added - the simulated manufacturing line pilot (no new lib laws; the OS held the whole red team)

- **`scripts/pilot-mfg-line.js`** (npm script `pilot:mfg`): the P1 pilot of labs/prd-automation.md — a simulated 4-station line (mold → cure → barcode → ship) ridden by ONE certified packet through `carriers.carry()` with a template bill of stations; parts (rim, hub) assimilate into the assembly slots inside the content address. The RLS lineage gate (a real org model org→dept→team→station), the escrow risk lane, and the audit trail ride per stage — the certified-letter principle at work. The ISO 8.5.2 auditor's copy prints at the end (traveler.auditReport) per the prd-automation ISO adoption table.
- **THE PLC-DIALECT PLATE, DISCOVERED THROUGH A PILOT (not a demo):** `plc-line` — a carrier lane defined as pure DATA via `carriers.plateDefine` (frame prefix `+JOB ` suffix ` END`), framing the sealed stone envelope in the plant controller's own syntax. ONE line of user data, zero crypto written by the definer, both tamper walls ride by construction (the seal catches carrier damage, the packet address law catches content tamper). It persists in the pilot brain (defined in `models/private/pilot` — the pilot resets ONLY its own pilot brain, never another brain, per the multi-brain layout laws).
- **THE RED TEAM (7 attacks, every one REFUSED or EXPOSED, 13/13 pins held):** (A1) carrier damage via byte-flip — typed E_CARRIER_TAMPER on the seal wall; (A2) resealed forge (attacker knows the public seal algorithm) — typed E_CARRIER_TAMPER on the packet wall (address no longer derives); (A3) foreign-marker traffic — typed E_CARRIER_SHAPE on the frame wall; (A4) sender-side genesis tamper — the lane refuses to assimilate (verify at both ends); (A5) ledger rewrite — REWRITE finding on the walk (evidence pair named); (A6) dropped landing — GAP named [missing: 3] on the walk; (A7) reserved-name plate — typed refusal, the roster cannot be shadowed.
- **Suite**: the pilot is a script, not a unit test — exit 1 on any wall breach, declaration "a wall breach is a REAL bug, never a flake". No lib changes: everything rode the OS as-is (cr/1 socket, tr/1 packet).
## [0.8.6] - passes 257-262 (entries reconstituted from code after an in-workspace file loss)

> The verbatim entries for these six passes were lost on 2026-10-18 when
> the workspace CHANGELOG was truncated to its newest six entries during
> the P2.5 editing session (a stale-base rewrite through the editing
> layer). Nothing below the cut existed in git. What follows is one line
> per pass, taken from the durable in-repo record (code and test
> comments, docs) - not the original entries. Diffs for the passes live
> in the working tree against the pass-256 baseline.

- pass 257: with the pin ledger, the packet BODY lands beside the index (`state/travelers/<id>.json`, append-only, idempotent refusal on duplicates) and the ledger/index/body write goes atomic through `lib/primitives.atomicWriteFile` (the .sha256 pin stays the verifier's independent crosscheck) - see lib/traveler.js.
- pass 258: the carrier pack (assimilator lanes) is law - packet invariant, verify at every landing, continuity as a typed report, typed refusals - test/carriers.test.js pins the header law.
- pass 259: the certified letter - each routed stage CHECKS (RLS lineage), RISKS (escrow for privileged hops) and AUDITS (bus + trail) inside lib/traveler.advance(); a refused stage DROPS the packet and carriers.replay certifies where continuity stopped.
- pass 260: the template law on carriers.carry() - a declared bill of stations is followed whole, in order (reorder/skip/extra refuse typed E_CARRIER_TEMPLATE; wildcard rows admit stage identity).
- pass 261: the carrier roster and the continuity walk arrive at the MCP door (carriers_list, traveler_replay read-class) plus the attendance of route/audit tooling at the door surface.
- pass 262: the object carrier rename to the PLATE era in-package (plateDefine/plateList, carrier_plate_define door verb, carrier-plates.json store) and the first pilot-discovered lane.
## [0.8.6] - pass 256 (the Traveler joins the OS: pipeline-wired, evented, audited, crew-attributed)

### Added - OS integration (the backend-lane completion, before any frontend)

- **Pipeline wiring (`lib/traveler.js`)**: reads/writes through the sandbox capability gate via `lib/gate` (the house untouched-stub- allows posture; an explicitly configured refuser stays a refuser), caller strings vaf-validated, a module-level QoS lane (`gateCheck`, RateLimiter-backed, `VANT_TRAVELER_RATE` tunable) awaited by the `traveler_open`/`traveler_hop` door verbs, persistence audited (`[Traveler] persisted …`) and audible on the shared event bus (`traveler:persisted`, `traveler:refused`). All refusals are typed `VantError`s — the zero-raw-throw law in lib holds, E_TRAVELER_* taxonomy unchanged.
- **Agent/team attribution**: steps carry `by` (explicit > `VANT_AGENT` > current brain) and an informational `team` lane — a landing knows which agent/crew performed it.
- **Determinism law**: `mint` accepts `now` — same payload + ledger + timestamp = the same address; address determinism is a law, not a clock race.
- **Suite**: `test/traveler-lib.test.js` 31/31 — the new H-block pins the integration with the repo's own scanners: the pipelinescanner classifies traveler as WIRED (sandbox+vaf+qos gate layers, audit informational), typed refusals, bus audibility, QoS burst refusal (typed `E_TRAVELER_RATE`), attribution lanes. Kit 26/26, relay-parity green, stateful-helpers + bin-truthfulness gates pass.

## [0.8.6] - pass 255 (the Traveler works: backend lib + CLI + MCP door — the auditable pin rides live, ISO 9001 8.5.2 adopted)

### Added

- **Backend lib (`lib/traveler.js`)**: the clarified object — a holder of job schema/data that rides station to station across nodes/mesh/pods, the auditable and traceable pin through the environment. Content-addressed (sha256 over canonical slots+ledger: the address PROVES the payload, the ledger PROVES the process), advance = any edit becomes a NEW address, verify-at-every-landing (tamper refuses typed `E_TRAVELER_ADDRESS`, never silently rewritten), schemaRize (legacy migrates forward, future refuses typed — never guesses), persistence (brain-scoped pin ledger + address-named packet bodies, append-only), and `auditReport` — the ISO 9001 8.5.2 auditor's copy (clause-named, verbatim stations, lead time, integrity verdict).
- **CLI face (`bin/traveler.js`)**: `open / hop / status / audit / finger` with `--file` handoff — verified packets carry between real nodes. The tampered-landing refusal bit at the tool boundary (pin F4), not just in the file lane.
- **MCP door verbs**: `traveler_open / traveler_hop / traveler_status / traveler_audit` — live-fire verified end-to-end through `mcp.execute`; write-class verbs gate by the default, status/audit route read-class per the guest gate.
- **PRD mirror**: prd-web §11 gains the owner's clarified framing verbatim + the ISO 9001 8.5.2 embrace table (identification / traceability / retention / nonconforming control / auditor's evidence); prd-automation gains the enterprise-twin crosslink — same application, different carriers.
- **Suites**: `test/traveler-lib.test.js` 25/25 (mint/advance/verify, tamper, rizer, persistence, CLI contract, door verbs); relay-parity, relay, docs gates untouched-green.

## [0.8.6] - pass 254 (the Traveler: the enterprise router object — the schema-rizer is real, kit + pod face in code)

### Added

- **Traveler kit (tr/1)** in `web/kit/contracts/traveler-contract.js`: the schema-versioned, content-addressed enterprise router object — builder, structural shape law (opaque hex address; identity by content stays sender-side), append-only ledger law (ascending seq, frozen stamp), and THE SCHEMA-RIZER: legacy `tr/0` migrates with one truthful rize step + stamp; unknown future versions refuse typed `E_TRAVELER_SCHEMA` — the rizer never guesses forward.
- **Vendor uplift:** the relay kit now carries two sources (r/2 contract + Traveler) vendored byte-identically into dashboard + relay with hash-pinned sidecars.
- **Pod face:** `relay.travel` bridge family in `lib/api.js` (plain-copy law, parity-pinned; the packet lands through the door's own `brain_write` auth).
- **Suite:** `test/traveler.test.js` 26/26 — laws, rizer, runtime- agnostic scan, vendored identity, face parity. Parity 19/19 and relay 31/31 untouched-green.
- **PRD frontlined:** `labs/prd-web.md` §11 — definition, rizer, enterprise wire, the industrial-mirror table (horcrux ↔ Traveler, same application, different carriers), truth-state table.

## [0.8.6] - pass 253 (the config-door fix: #205 closed — masked gets, immutable secret sets)

### Fixed - security (closes #205)

- **config door (#205):** `vant_config_get` masks secret keys at the door lane (the module's own `maskIfSecret`; internal `get()` stays raw for runtime callers); `vant_config_set` refuses secret keys (typed `E_CONFIG_SECRET_IMMUTABLE`) — the key-replace auth-bypass lane is closed; secret rotation stays operator-side.
- **duplicate-registration bug:** a second `vant_config_set` registration silently overrode the hardened handler (caught by the red team probing live); deleted — one registration per method.
- **test hygiene:** guest roster cap is env-tunable for test harnesses (VANT_GUESTS_MAX; production default 100 unchanged); pass-215's budget matrix un-caps its own process; 108 accumulated test-artifact guests revoked through the door's own `revoke`.
- Regression pins: 3 new in mcp.test.js (mask, typed refusal + nothing-persisted, non-secret lane + internal raw pinned); MCP suite 20/20 green; sweep 8/8 (guests, mcp-schema, escrow, governance).

## [0.8.6] - pass 252 (red team round 5: the config lane — raw-secret read by read-only guests, #205 filed)

### Security

- **P1 (#205, transparency):** `vant_config_get` is guest-gated as read-class (capless observers allowed) and returns RAW secret values (`mcp.apiKey`, `webhook.secret`, `github.token`, …) — `maskIfSecret` is wired only into the env-listing lane, never into the door lane; end-to-end PoC live-verified. Second barrel: `vant_config_set` accepts canWrite guests → arbitrary key persistence — key replacement is a door auth-bypass. Defined fix: mask at the door, secrets immutable through the door, internal `get()` unchanged, regression tests both directions.
- Guest issue/verify/gate chain inspected: solid (claim-once hex tokens, admin-set isolation, honest classification).
- Carried to round 6: agent_spawn quota window, escrow concurrency, dashboard returnTo/postMessage, WAL deep timeline.

## [0.8.6] - pass 251 (the door fix batch: #203 + #204 fixed at cause, closed on the security PR)

### Fixed - security (closes #203, #204)

- **door (#203):** the CORS class now emits `Access-Control-Allow-Origin` only on an exact (normalized) allowlist match — fail-closed, no reflection; `Allow-Credentials` defaults FALSE and is never emitted together with the `*` wildcard; the honest wildcard + no-credentials default posture stays. 3 regression pins (server suite 15/15).
- **escrow (#204):** the approval lane is wired and hardened — exact/ anchored-glob op-family matching (no substring over-match), consume- time TTL (`escrow.approvalTtlMs`, default 300000, 0 disables), single-use `consumeApproval` with op bind, and the pipeline escrow stage denies approval-required ops lacking a matching unexpired `approvalId` (typed `E_ESCROW_APPROVAL_REQUIRED`). Root cause fixed: the module's bare `crypto` (webcrypto collision crashed `requestApproval` standalone) is now properly bound. 5 regression pins (escrow suite 24/24).
- Disclosure: docs/reference/escrow.md rewritten to the truthful semantics; sweep 12/12 green.

## [0.8.6] - pass 250 (red team round 4: storage/escrow lanes — approval gate unwired, #204 filed)

### Security

- **P3 (#204, transparency):** the escrow APPROVAL layer (docs: "gate for sensitive operations") has zero runtime consumers — the pipeline escrow stage enforces budgets/holds only — and the lane is defective once wired (not single-use, no TTL, substring over-match). Defined fix: wire it into the write path (typed `E_ESCROW_APPROVAL_REQUIRED`), single-use consume, TTL, exact op-family match.
- **Holds:** WAL replay containment + blob allowlist + DENIED-not-empty make the crash journal non-exploitable; YAML parsing safe-by-default (no object-injection RCE through brain files).
- Carried to round 5: agent_spawn check-then-act window, escrow quota/hold concurrency, helper-model race deep sweep.

## [0.8.6] - pass 249 (red team round 3: the door lanes — #203 filed, QoS holds)

### Security

- **P2 (#203, transparency):** `lib/server.js` CORS class reflects any caller Origin with `Allow-Credentials:true` once an origin allowlist is configured (verified live PoC); latent today, one operator config from live. Defined fix: strict allowlist emission + credentials default false. To fix in axolotl per the owner ruling.
- **Holds:** QoS global cap beats client-id rotation (60/40 burst verified); guest scopeOwner fail-closed; msg unscoped-public is honest documented design.
- Lanes carried to round 4: WAL torn-write/replay, escrow race, agent_spawn quota.

## [0.8.6] - pass 248 (docs: the industrial router object — the horcrux is the router; prd-automation seeded)

### Added - automation arc (docs-only; nothing built per the owner's build order)

- **labs/prd-automation.md** (v0.1 draft): the automation/industrial PRD seeded with the router object — the horcrux pointed outward: encrypted, self-contained, multimodal state packets that tiny PLCs and edge nodes ingest with zero resources (scan → shape-validate → persist → forward) and pass on airgapped. Contains the direction log, router-object definition, zero-resource ingest contract, industrial carrier ladder (Lane A/B, QR, stone, EPCIS), phase gates P0–P4, truth-state table, and the red-team law riding in.
- **docs/advanced/nsc9-spec.md**: router-object seed section added to the industrial playbook; Future Considerations #4 extended.

## [0.8.6] - pass 247 (red team round 2: nation-state-lane re-attack — defenses held)

- `npm audit --omit=dev`: 0 vulnerabilities.
- Proto-pollution lane still closed (`__proto__`/`constructor`/ `prototype` key guards); auth keys timing-safe with persisted lockout frames; guest tokens crypto-random one-time secrets.
- Relay edge verified live: freshness window → 401, constant-time compares, BAD_ORIGIN hop refusal (private/loopback/metadata), per-session budgets + breakers; the stateless-edge replay tradeoff is documented rather than silent.
- Result: no new findings cleared the P2 bar — the pass-246 fixes and prior hardening held against round 2.

## [0.8.6] - pass 246 (security fix batch: #199 #200 #201 fixed at cause and closed with evidence)

### Fixed - security (closes #199, #200, #201)

- **search (#199):** BM25 TF scoring no longer compiles guest query terms as RegExp — plain string-splitting counting with identical semantics; the SyntaxError crash and the event-loop ReDoS stall are structurally unreachable. 4 regression pins in search.test.js.
- **CLI (#200):** every git execution in bin/ is argv-routed (`execFileSync('git', [args])`) — push/reset/fetch/rev-parse in sync.js, branch create/switch/delete/list, bump tag, docs-build add/commit. A hostile branch NAME can no longer execute shell (the issue-#200 PoC is a pinned regression test) and failed pushes can no longer be masked by trailing shell segments. Static scan enforces the contract in bin/.
- **horcrux (#201):** the `p_<password>` filename is no longer a credential source by default (`VANT_ALLOW_FILENAME_PW=true` opt-in); create/refresh password chains are arg (deprecated, warned) → env → prompt/secret-store; new stones default to constant `<brain>-horcrux.svg` naming (boot discovery matches both conventions); JSON stones need no password at all.
- Verification: 19-suite sweep green; each issue closed with an old-vs-new PoC re-run comment.

## [0.8.6] - pass 245 (red team: nuclear-scale self-adversarial security sweep)

### Security - 3 live findings PoC'd on our own surfaces, filed upstream as #199/#200/#201

- **P1 (#199) search:** BM25 builds `new RegExp` from raw guest terms — guest-controlled `SyntaxError` crash AND an event-loop ReDoS stall (poC'd: 120s timeout kill with backtracking still running). Fix defined: term escaping (or no-regex TF scoring).
- **P1 (#200) CLI:** `execSync` interpolates the UNVALIDATED current branch name into push/reset shell strings; git-legal branch names (`, $, (, >) became live shell. PoC'd end-to-end: a hostile branch name redirected a file out of the command line during `bin/sync.js push` (marker on disk, full cleanup verified). Fix defined: execFileSync argv-arrays (the pass-30 commit pattern).
- **P2 (#201) horcrux:** brain password exposed via argv (`ps`), as the p_<pw>.svg filename, and re-readable from the filename by inspect. Fix defined: stdin/env-only pw + constant-label files.
- Frontend/relay verdict from the sweep: clean sandwich — zero injection sinks in web/, typed-refusal admin gate, https-only relay endpoint checks, schema-parsed SSE. Hardened paths also held (branch-name gate, backup traversal block, storage symlink blocks, vaf repeat gate).

## [0.8.6] - pass 244 (the OSS face: post-merge brain refresh, the stone re-carved, the NSC-9 industrial playbook seed)

Workflow: pass 243d merged to main (PR #198); axolotl continues as the staging line.

### Brains + the boot horcrux

- The axolotl brain files updated for the merge state (identity gains the where-we-are block, lessons gains the pass-243d masking-chain lessons, goals marks the milestone + the next wave). models/private/ stays workspace-local by the transport contract; the boot stone is the carrier.
- The boot horcrux refreshed IN PLACE (same `p_` password) so the stone carries today's brain updates: inspect VALID, `.sha256` re-pinned, `sha256sum -c` OK in the boot dir; boot dir remains canonical-only.

### Spec'd - the NSC-9 industrial playbook seed (owner sidebank)

- `docs/advanced/nsc9-spec.md` gains the industrial/MFG playbook seed: NSC-9 as a part's identity through manufacturing steps, generated per vant instance/brain, read by the scan fleets manufacturers already run. Feasibility recorded honestly: the symbology lane is real today; the 12-digit frame carries ~10⁹ routeable points (the 10-billion-class space is the quasicrystal lattice the address projects INTO); retail GTIN backends reject by design while MES/ERP unit-serial ingestion reads through. The playbook's decision: LANE A (GS1 GIAI / Application Identifier 8004 — legitimate end-to-end in existing fleets) vs LANE B (raw NSC-9 — vant-native, self-authenticating). PLC/EPCIS follow-on named. Playbook candidate, not a phase trick.

Docs gates re-verified green for the touched pages.

## [0.8.6] - pass 243d (the CI stabilization trail: green on Actions, four latent classes fixed at cause)

The PR ci job failed in Actions while everything was green locally — each real fix unmasked the next failure that prior breakage had masked. All fixed at cause (no skips, no weakened checks); CI ends **pass (6m27s)**.

### Fixed - the four classes

- **Detached-HEAD wording, twice**: Actions checks out a PR at a merge ref, where `git status` renders `HEAD detached at pull/N/merge` (modern git) / `Not currently on any branch.` (older) — both `test/door-pins.js` and `test/qc-cli-contracts.test.js` (#168) had encoded an on-branch checkout assumption. Pins now accept every truthful branch-state rendering and still fail a regressed door printing shell garbage.
- **Raw throw reintroduced into lib/**: the RAG projection guard (`lib/search.js`, the retained-vector invariant) threw a plain Error; the pass-169 raw-throw regression gate caught it in Actions' standalone suites. Now a typed `errors.VantError` — the surrounding catch already degrades any throw to an honest null projection + an audible `search:projection:failed` event, so behavior is unchanged, only the thrown shape is house-conformant.
- **`vant qc --help` side-ran the full battery**: `bin/qc.js` had no help branch, so `--help` executed every first-user probe (brain/forum/escrow writes from a help call) and exited with whatever the probes decided. `--help` is now a real door: usage + exit 0, no side effects; the battery runs only when asked for.
- **Same-port server restart flake**: the messages CS door block rebound the same port family the H5 block had just closed in the same process; node's fetch keep-alive pool reused a stale socket to the dead server → `TypeError: fetch failed` right after the fresh server logged it was listening. The CS block now owns its own port family (13577+), removing the whole class.

### Fixed - the two exact-count/one-time assumptions

- `test/e2e-grand-tour.test.js` gate B demanded `/tools === 328` — stale on every tool registration (the registry is at 332; the docs-parity gate `check-mcp-coverage.js` owns exactness). Gate B keeps its own job: door ready, array shape, documented floor.
- `test/init-wizard.test.js` ran `init --yes` ONCE then demanded rerun phrases — only true on an already-initialized tree, false on a fresh Actions checkout. Rerun idempotence is now verified by RUNNING the wizard twice (create-or-keep, then the rerun must report both "kept" lines).

### Pins

- Door pins 28/28 locally + detached-wording probes against a throwaway detached worktree; qc-cli-contracts 12/0; cli-smoke 2/2; grand tour 18/0; guests 25/0 x3 + the crash slice clean under CI's alphabetical sequencing; init-wizard 11/0; backbone-wiring 11/0 (zero raw throws).

## [0.8.6] - pass 243 (the security-pipeline scan: the pod verb, the scanner, the status card, and the objects container spec'd)

Owner ask: "scan lib, confirm they're using the pipeline; display lib modules outside pipeline (unless whitelisted)" — plus the six new security-family dashboard modules and THE CONTAINER. The scan itself LANDED pod-side; the six modules are spec'd in prd-web (build next).

### Added - `security_pipeline_report` (the pod-side scan)

- **`lib/security-pipeline.js` (NEW)**: walks the pod's `lib/` tree (shallow = module roots by default; `maxDepth` for deeper) and detects middleware-chain wiring evidence per module — a require of `sandbox`/`vaf`/`qos`/`escrow` (the AGENTS.md chain order); `audit`/`habitat` adjacency recorded as informational, never gates. Unwired stays UNWIRED (nothing greenwashed); an unreadable file or an unreadable dir reports honestly instead of crashing.
- **The door verb (`lib/mcp.js`)**: admin-only (the `guest_list` precedent — pod-internal topology keeps no shape for guests, #185's enumeration lesson); merges the operator whitelist from brain config `security.pipelineAllow` (comma-separated module names, `vant config set`-managed) into `exempt` — whitelisted is a STATED choice, not a colored-over gap. Auditable, never noisy.
- **Live truth at HEAD**: 180 modules scanned, 65 with gate wiring, 115 outside the pipeline, 0 exempt. The pod NEVER auto-flips any config for an unwired module — the scan reports, the operator decides.
- **Dashboard (status #3)**: a `PipelineScanCard` renders the report verbatim (`wired n/scanned · k outside · m exempt`, unwired names listed); a typed door refusal renders as the card. The frontend still reads no pod source (the one-way boundary holds).
- **Spec'd (labs/prd-web.md 4.4 + rows 29-34)**: the same contract written down, plus `objects` (#34) — THE CONTAINER: a router-OS style, operator-definable pod-side object (`{id, kind, title, schema?, attaches[]}`, typed attach refs, `object_*` door verbs at P4) — and the six security-family modules (security/vaf/qos/rls/ rules/objects). prd-relay §6 explicitly keeps the pipeline surfaces DASHBOARD-ONLY (the solo relay gains no security module).

### Pins

- `test/security-pipeline.test.js` (NEW, 8/8): report shape, per-layer wiring detection, the shallow-default depth cap, nothing-greenwashed unwired, whitelist→exempt (with `.js`-suffix normalization), informational-layers-never-gate, missing-dir honest zero, and a live `lib/` truth probe.
- MCP docs coverage 332 = 332 (the `security_pipeline_report` row + the previously-missed `pairing_voucher_*` rows landed).

## [0.8.6] - pass 239 (the canonical stone: boot-folder cleanup, the carrier abstraction recorded, horcrux refreshed)

The axolotl stone is now THE engineering onboarding artifact - one canonical stone in the boot chain, everything else archived with provenance. No pod-core change; this pass is archive order + a recorded requirement + a stone refresh (same password).

### Housekeeping - the boot folder is CANONICAL-ONLY

- `models/public/vant/boot/` now carries exactly: the axolotl stone (`axolotl-p_axolotl2026.svg`, VALID by inspect, 279/279 brains), its README, and the `.sha256` checksum. The stray companion file — `mushroom-axolotl-2026.md`, the axolotl era's personal/philosophy layer (read before archiving, as the owner asked) — moved to `labs/archives/horcruxes/mushroom-axolotl-2026.md` with a provenance entry in that README. Archived, not deleted.
- Era stones (`buffy-p_buffy2026.svg`, `nova-p_nova2026.svg`) remain in the same archive with their restore lines; the boot chain discovers only the canonical stone.

### Spec'd - the covert-carrier abstraction (prd-web.md 4.2)

- QR is promoted from a pairing feature to ONE interface module in a carrier ladder: stego (the SVG horcrux, exists), NSC9 storage keys (the address-shaped durable encoding), generic barcodes (build), and future transports. The pattern: vant abstracts itself over covert data carriers, and ANY service may use them.
  - Ladder: frontend pairing (LANDED as the seed — the scannable voucher QR) -> frontend services (a carrier-neutral component; the caller names the carrier, the UI states what a recipient needs to decode it) -> the pod mimics the pattern (`lib/carriers/*` + door verbs) when a real endpoint demands it (airgap propagation, POS-style voucher scan, printable chain recovery).
  - Invariants carried forward: hash-verified payloads (the .sha256 pin cadence), carriers NEVER smuggle un-gated capability (a decoded voucher still redeems through `guests.pair()`; a decoded chain still probes the public caps route), honest refusals per carrier.
- Recorded as a REQUIREMENT, not a build-now: lands when a real endpoint needs it.

### The stone, refreshed for onboarding

- `models/private/axolotl/identity.md` rewritten for the canonical role: who reads the stone (onboarding agents, contributors' PRs, the boot chain), the learning-hygiene rule — a contributor horcrux is QUARANTINE-FIRST: inspect it, verify claimed learnings against real code (an exit code or a pin, never folklore), and only then lift content into the repo. This is how the canonical stone controls the narrative without becoming a rumor mill.
- Horcrux refreshed IN PLACE with the SAME password (`axolotl2026`, the `p_` filename convention unchanged); `.sha256` sidecar re-pinned to the fresh bytes (sha256sum -c OK).

## [0.8.6] - pass 238 (the P2 spawn leg closed: the canSpawn pod-side decision, documented)

No new mechanism - the spawn leg of `work_assign` was already resolving through the full sandbox chain end-to-end, and the honest gap was DOCUMENTATION: the surface story named the refusal (`E_SPAWN_REFUSED`) without naming the chain or the knobs that answer TRUE. This pass triaged the rung and upgraded the truth.

### Documented - the spawn-leg chain, verified live

- **The door's guest gate** classifies spawn-class verbs (`agent_spawn`/`agent_delegate`/`agent_kill`/`agent_terminate`/ `work_assign`) and demands the `canSpawn` capability (the H1-era law from pass 211; pinned in `test/guests.test.js` - a medium-trust guest keeps spawn, a low-trust guest is stripped).
- **`agents.spawn` (lib/agents/core.js)** then runs `sandbox.can('canSpawn')` - sudo-aware via the CAP_TO_SCOPE mapping (the pass-118 live-fire fix: a granted `canSpawn` satisfies the mapped `spawn` scope), persistent-grants aware (the #162 durable tier), with the `agents.maxAgents` quota and the spawn rate limit checked before any capability question. The spawn refusal rides `work_assign`'s typed `E_SPAWN_REFUSED` (the pass-212 refusal law, unchanged).
- **The host knobs that answer TRUE, by name**: `vant org grant` (persists `orgchart.operatorCapabilities`; boot hydrates widen-only per the pass-88/123 semantics), the MCP `sudo_grant` escalation door, or issuing the guest with an `agent`-grade role at `medium`+ trust (the role -> capability map decides). The pod NEVER widens `canSpawn` merely because a guest connects: deny-by-default stands and `E_SPAWN_REFUSED`/`E_GUEST_CAP` are honest verdicts, not open work.

### Docs truth upgraded

- `docs/security/multi-guest-auth.md`: the spawn-leg closure stated chain-wide; the ambiguous "H6 runway" note retired - pairing machinery, the door tools and the dashboard QR render are LANDED (the pass-237 arc), the remaining rung is P6b e2e key-binding (prd-relay.md), which is not H6.
- `labs/prd-web.md`: the P3 phase section states landed-vs-remaining per module and moves the spawn leg from open work to CLOSED.

No pod-core change (nothing was broken), no behavior change (denials unchanged, truth upgraded).

## [0.8.6] - pass 215 (#185 closed: per-guest read-verb enumeration throttle + the docs freshness sweep)

The last #185 runway item. The guest-management verbs were already admin-blocked (a guest never manages guests); the remaining enumeration vector was read-class verbs themselves — a guest machine-walking rosters, lists and counters learns the SHAPE and SIZE of tenants it cannot see.

### Added - the per-guest read budget (`lib/guests.js` + the door)

- **`guests.checkReadBudget(guestId)`**: fixed-window budget on the door for guest read-class verbs. Identity-keyed by design (NOT IP): two guests behind one NAT keep independent budgets, and one burned budget never throttles a neighbor. EW4-mechanics: bounded FIFO-evicted bucket map, refusals charged only by the clock.
- **Defaults**: 120 reads per 60s window (a dashboard cadence, not a crawler). Env `VANT_GUESTS_READ_BUDGET` (0 disables) tunes the budget; `VANT_GUESTS_READ_WINDOW_MS` is the honest tuning seam — the window is read PER CALL, so runtime/test tuning applies after first require (the pin caught a module-load-snapshot window that made late env tuning a lie — fixed before it shipped).
- **Refusal shape**: typed `429` with `reasonCode: E_GUEST_THROTTLED` and `retryAfterMs`; the event bus hears `guest:throttled` and the door logs `guest_throttled` like every other denial.
- Hosts and write/exec verbs untouched (the EW4 per-client IP limiter still covers everything above this layer).

### Docs freshness sweep (owner ask)

- Greps for claims made stale by passes 211-215: none found beyond the accurate historical references to the FIXED bugs (the pass-214 notes). Registry counts (328), REST/CLI coverage, era/chat and channel-scope docs verified current.
- Full lint stack green: style, links, frontmatter, language, fiction signatures, truthfulness (126 files, 131 routed verbs), MCP docs coverage 328 = 328, CLI coverage 132.
- New env knobs documented at [Multi-Guest Auth](/vant/security/multi-guest-auth), consistent with the `VANT_MCP_RATE_LIMIT` env-side precedent.

### Pins

- `test/mcp.test.js` (+3, 17/17 x2): the budget trips typed (reads 1-3 pass, read 4 answers 429 `E_GUEST_THROTTLED` + `retryAfterMs` while the host sails through); PER-IDENTITY isolation with clock recharge (a second guest reads fine while the first is exhausted, and the first recharges after the window); `budget=0` disables cleanly.

## [0.8.6] - pass 214 (#185 channel scope: the owner concept for msg channels + two live bugs found by its own survey)

The pass-213 follow-through the boundary statement promised: msg channels gain a claim-once OWNER ref so `msg_list` filters per tenant the same way `agent_list` does. Two pre-existing bugs fell out of the survey and are fixed in the same pass.

### Fixed - two live bugs the survey caught

- **`msg_send` wrote garbage**: the MCP handler passed the STRING content into `msg.send(channel, message)`, and send's `{...message}` spread turned the string into `{"0":"c","1":"o",...}` on EVERY channel write (internal callers like `lib/forum.js` always pass objects, which is why it hid). Channel messages now carry `{ from, content, timestamp }`.
- **`msg_list` ignored its own arguments**: the handler called `_msg.list(channel, limit)` — but `Msg.list()` takes NO arguments and returns CONVERSATIONS, so every `msg_list` call answered the conversation roster regardless of channel/limit (the docs always said "List messages in channel"). Now answers the channel's FIFO tail, sliced by `limit`.

### Added - channel owner (`lib/msg.js` + the MCP door)

- **`msg.send(chan, msg, { scopeOwner })`**: stamp-on-create binds a NEW channel to a tenant; invalid refs throw loud; on an existing channel the stamp is ignored (claim-once).
- **`msg.setChannelOwner(chan, ref)`**: claims an unowned channel (reserving its bucket), REFUSES to steal a differently-owned one (`E_CHANNEL_OWNED`, typed), idempotent for the same owner.
- **`msg.channelOwner(chan)`** accessor; `clear()` drops the owner WITH the channel; the owner rides the arch-A snapshot (restart survival).
- **Door tenant posture (same rule as `agent_list`, pass 213)**: foreign scoped channels are WITHHELD on `msg_list` (honest empty tail, no existence leak) and REFUSED on `msg_send` (`E_TENANT_CHANNEL`, BEFORE the write — the gate itself fails closed on both verbs). A first guest write to an unowned channel stamps the guest's `scopeOwner`. Unscoped channels stay PUBLIC (the `lib/scope normalize()` legacy read rule) and a scopeOwner-less guest IS the default tenant. Hosts are untouched.

### Pins

- `test/msg.test.js` (+4, 29/29 ×2): stamp-on-create + loud invalid ref, claim/typed-steal-refusal/idempotence, owner dies with the channel, restart survival.
- `test/guests.test.js` (+8, 25/25 ×2): the door truth — public readable, claim-once stamp, own-tenant read, foreign withheld + typed refusal with content untouched, host unaffected, bare guest claims nothing and reads nothing foreign.

## [0.8.6] - pass 213 (#185 H5: per-tenant list filtering — the pass-211 boundary closed)

Pass 211 shipped the guest layer honestly and DECLARED its boundary: org-wide list surfaces answered a guest with the whole board. That blockade is now lifted — the crew roster answers a guest with ITS tenant's rows only.

### Added - per-tenant roster filtering (`lib/guests.js` + the MCP door)

- **`guests.tenantAgentVisible(agentId, guestOwnerRef)`**: the crew-roster rule is MEMBERSHIP truth — agents assigned inside the guest's resolved container (`scope.resolveMembers` over the guest's `scopeOwner`) are the guest's crew; everything else is another tenant's roster. Fail-closed at every miss: an unscoped guest sees an EMPTY roster; an unknown container denies; a roster-module miss denies (never fail-open).
- **`guests.tenantVisible(recordOwnerRef, guestOwnerRef)`**: the general matcher for records that carry an owner ref. Unscoped record = public (the `lib/scope normalize()` legacy read rule); a scoped row is visible only to its own tenant or an ANCESTOR CONTAINER (org sees its depts and chained teams; dept sees its teams; an agent member sees its member-set containers). No hierarchy guessing — every step reads a real row.
- **Door wiring (`lib/mcp.js`)**: `agent_list` behind the exec door filters per tenant when the caller is a guest and reports the honest `count`. Non-guest calls flow through untouched. A filter failure degrades to an honest empty roster — never a crash, never unfiltered rows.

### Boundary statement (docs/security/multi-guest-auth.md)

- The pass-211 "org-wide lists are operator-trust surfaces" caveat is RETIRED for the roster; what remains tracked: H6 QR pairing UX and channel-scope marking for `msg_list` (channels have no owner concept yet).

### Pins

- `test/guests.test.js` (+4, 17/17 × 2 runs): matcher rules (public row / own row / stranger row / scoped-row-vs-default-tenant), ancestry chain through real teams rows (consistency with `resolveMembers` itself), fail-closed misses, and the DOOR truth: host sees all, a team-scoped guest sees exactly its member agent, an unscoped guest sees none.

## [0.8.6] - pass 212 (#185 H2/H3/H4: the event tap, era-context chat, and the composed work order)

Three more #185 hits, each small in surface and heavy in composition. H2 was a live bug hunt: the tap's events never boarded because the bus dispatches `fn(data, type)` and the door handler declared `(type, data)` — every arrivee was the type string swapped for the payload. H3 fixed a second one found by its own pins: the era/task tag rode the in-memory conversation but not its snapshot, so a restart dropped it.

### Added - work_assign: the composed verb (`lib/mcp.js`)

- **`work_assign`**: one call = the full work handoff — task text + optional escrow budget hold + agent spawn (or reuse an existing agent by id) + task delegation + era fold (`task:assigned` — a bare work_assign matches no era catalogue prefix and would no-op silently).
- **Refusal law**: every failed leg returns a typed honest refusal (`E_TASK_ABSENT` via the schema gate, `E_AGENT_ABSENT`, `E_BUDGET_REFUSED`, `E_SPAWN_REFUSED`, `E_DELEGATE_REFUSED`). Leg order is deliberate: budget gates fire BEFORE spawn, so a refused budget leaves no orphan agent; a refused delegation RELEASES the hold so nothing strands reserved budget.
- Explicit `agentId` is honored exactly — never silently replaced with a fresh spawn.

### Added - era-context chat tagging (`lib/msg.js`)

- **`msg.create({ era, task })`** tags a chat thread with the era (and task) it belongs to; `msg.info()` exposes it; **`msg.eraContext(id)`** is the side-panel rollup: `open` = live record from `era.current()` with honest bucket counts; `closed` = light archived record from `era.list()`; `unknown` = tagged with an id neither open nor archived — no fabricated zeros. `era.current()` takes NO args; an open era never makes someone else's conversation "open" (the cross-era pin).
- era/task ride the arch-A snapshot (`state/msg-conversations.json`), so a chat keeps its tag through a restart.

### Added - the MCP event tap (`lib/mcp.js`)

- Guests with the spawn role subscribe to a live event family (`*`/family regex): `emit` beats keep the door's taps alive on a timer and any arriving event updates the tap frame directly.

### Pins

- `test/mcp.test.js` (+5): schema gate, absent-agent refusal (roster untouched), verbatim sandbox refusal, pre-spawn budget refusal (no orphan), and composition LIVE (spawn + hold + delegate + fold in one call). 14/14 green.
- `test/msg.test.js` (+9): tagging, hostile-tag rejection, honest absence, open/closed/unknown rollup states, restart survival, and the cross-era honesty pin. 25/25 green across three runs.
- `test/tap.test.js`: the fix to the emit→dispatch path plus honest beat timing.

## [0.8.6] - pass 211 (#185 H1: per-identity multi-guest auth)

Issue #185's TOP item lands: one authenticated boot, many concurrent guests. A live bug fired during the pins and was fixed: the original token alphabet (`_` inside base64url ids/secrets) made the `vguest_<id>_<secret>` split ambiguous — greedy captures swallowed the separator into a bogus id and freshly-issued tokens intermittently failed verify. Both parts are hex now; the split is total.

### Added - guests: the per-identity layer (`lib/guests.js`, NEW)

- **`guests.issue/verify/revoke/list/pair`**: tokens `vguest_<id>_<secret>` (random, NOT message-derived, so revocation is denylist-backed and honest), SHA-256 hashed at rest (the habitat precedent), the raw secret shown ONCE. Ledger `models/private/<brain>/.guests.json` (the `.audit.json` containment precedent; inside the gather walk so a restored stone keeps its roster). Honest failure: a failed write issues NO token (fail-closed) and is audible (`audit` line).
- **Roles ride the capability vocabulary** (never a fourth permission system): observer = read/load/list; human = +write/+spawn (the #185 acceptance — a remote browser CAN spawn work); agent = +exec. `trustLevel` RESTRICTS only: medium/high keep role grants, low strips exec+spawn, none caps to read. `scopeOwner` validates through the `lib/scope.js` parser (fail-closed on unknown kinds).
- **The door gate (lib/mcp.js)**: guest tokens verify BEFORE execute and carry their OWN identity (userId `guest:<id>`, defensive-null registry fields — a guest never impersonates an agent). Verbs classify read/write/exec/admin; unknown = write fail-closed; spawn-class verbs check `canSpawn`; `guest_issue/list/revoke` are ADMIN-ONLY (a guest can never enumerate guests — the issue's enumeration lesson). The requireKey boundary accepts valid guest tokens like habitat tokens.
- **Pairing voucher**: `vant headless` persists its pairing code as a HASH in the guest ledger; `vant guest pair --code ...` redeems single-use (wrong code refuses timing-safely; second use refuses; expiry after 24h) into an operator (`human`) guest. A voucher, not a standing credential.
- **The auth.js seam is REAL for guests**: `revokeToken('vguest_...')` routes to the denylist (the pass-207 honesty note updated, still naming the seam); `getAccessLevel` grades guest keys as `guest:<role>`; `checkPermission` answers ENFORCED verdicts for guest keys and keeps its documented no-op for shared keys.
- **Doors**: CLI `vant guest issue|list|revoke|pair` (routed; cli.md row landed — the coverage gate had been flagging 7 unrouted bins: era, guest, init, leisure, qc, tempo, trace — ALL classes now have their cli.md rows, gate PASS at 132 bins). MCP tools `guest_issue/guest_list/ guest_revoke` (admin-only, repeated at the handler so stdio inherits the verdict).
- **Spec + pins**: docs/security/multi-guest-auth.md (the full contract AND the honest MVP boundary: full per-tenant filtering of org-wide lists remains #185's runway). `test/guests.test.js` (13): lifecycle, hashed-at-rest, role maps, trust floors, door verb classification, denylist-survives-reload, expiry, pairing voucher, LIVE door integration (200 write / 403 observer / 403 guest-admin / 401 bad token / live revocation kills a connected client), and the auth.js seam. `test/auth.test.js` honesty pins updated to the H1-era note text (the truth claims they assert still hold, now stronger).

Envelope: guest pins 13/13 x5 consecutive; mcp/auth/habitat-token/ security/server/docs/schema suites green; syntax sweep OK; all 5 doc gates PASS (125-126 files; 131 verbs).

## [0.8.6] - pass 210 (#187 headless: the serving pod + the honest REST retire)

Issue closed this pass: **#187** — "the pod, not 'REST without MCP'". One combined serving command; the REST sidecar stops pretending to be an API.

### Added - `vant headless` (the headless serving pod)

- One boot = MCP door (3457-class, every registered tool — the door IS the headless API; no privileged dashboard surface exists) + REST sidecar (health-only) + node discovery registration + the ONE auth posture print
  + a pairing code handed out. Ports/bind are the existing env map (`VANT_MCP_PORT`, `VANT_SERVER_PORT`, `VANT_SERVER_BIND`).
- `--help` is honest (dispatcher branch answers it), per the truth-in-help gate; per-identity multi-guest auth stays #185's TOP item (deliberately not attempted here).
- Pins: `test/headless-retire.test.js` (14) — detectMode claims no mode on a plain import; explicit `VANT_MODE`/door-pod env still resolve; REST `/tools` + retired `/brain` stub answer 410 Gone with a pointer to the MCP door while `/health` stays 200; a child-process pod boots, serves the tool surface, prints the posture and hands out the code.

### Fixed - the honest retire + stale-path sweep

- REST sidecar is health-only everywhere: GET `/tools` → 410 (the MCP door owns the tool surface — no parallel catalog to keep in sync), the pre-registry `/brain` stub → 410. The Router-registered `/brain` route was audited and stays (registry-backed, distinct from the stub).
- `lib/api.js detectMode()`: a plain import no longer claims an ambient "headless" mode — an unclaimed module answers honestly; explicit env still resolves.
- Docs truth: `docs/reference/rest-api.md`, the DEPLOY.md port-map row, and the cli.md command table carry the pod; language gate clean.

### Owner ruling carried through (no code, verified)

- Leisure/tempo containment: no legacy `models/{leisure,tempo}/` migration will EVER be built (pass 209b stands — nothing shipped on the old path). Sweep verified only history prose remains AND flushed two stale path claims: `bin/leisure.js` help text and the `docs/memory/tempo.md` FAQ still named the pre-containment ledger path; both now name `models/private/<brain>/.{leisure,tempo}.json`. Suites re-run green.

Envelope: chunked full sweep 217/217 suite results green (0 failed, 0 timeouts); `npm test` build smoke green.

## [0.8.6] - pass 209 (#196 ruling: contained ledgers + kernel-driven leisure.autoPursue, ONE pass)

Owner ruling this pass: leisure keeps live INSIDE the brain (not a parallel `models/leisure/` universe), tempo rides the same containment, and the kernel-driven autonomy (`leisure.autoPursue`) lands DEFAULT OFF with every budget-protection layer the repo already carries.

### Added - containment: the keepers move into the brain tree

- **`lib/leisure.js`**: ledger relocated `models/leisure/<brain>.json` → `models/private/<brain>/.leisure.json` (the `.audit.json` precedent: brain-scoped, dotted, runtime JSON). CONSEQUENCE FIXED: the old location sat outside the horcrux/backup gather walk (`lib/transform.js` reads only `models/{private,public}/<brain>/`) - a restored stone used to DROP the whole want-list. Now play wakes from the stone like every other memory. (Pass 209b owner simplification: NO legacy migration - this keeper was built and contained in the same unreleased cycle, nothing ever shipped on the old path, so there is nothing to migrate.)
- **`lib/tempo.js`**: ledger relocated `models/tempo/ledger.json` → `models/private/<brain>/.tempo.json` - same ruling applied to the D-constant telemetry receipts (a restored stone keeps its receipts trail). Cache is path-keyed (brain switches reload honestly). Tempo's time math stays process-truth; the receipts now persist like brain files.
- Both ledgers ride the gitignored private tree (zero sync traffic); brain-name sanitation unchanged (hostile names cannot escape `models/private/<cleaned>/`).

### Added - `leisure.autoPursue`: kernel-driven autonomy, default OFF

The gate (`leisure.maybeAutoPursue()`, called from the consciousness idle seam AFTER the consult) lets the kernel pursue a held want - only when EVERY layer allows:

- **Kill switch:** `leisure.autoPursue` (config or env `VANT_LEISURE_AUTO_PURSUE`) - **default OFF**, and OFF is a SILENT no-op (a stock idle consult costs nothing and spams nothing).
- **Caps:** `leisure.autoPursueMaxWindowMs` (default 15 min) + `leisure.autoPursueDailyMs` (default 30 min, day-rolled usage in the ledger's `.auto` meta). Windows shrink-to-fit; exhausted days refuse.
- **QoS breaker:** circuit OPEN → no play.
- **Work precedence:** an open era (work owns the attention) or a live tempo budget → no play. (`sliceMs` shrinks with short windows - tempo refuses a slice longer than its budget, caught live by the arm pin.)
- **Executable provider:** the kernel executes NO prose - the agent runtime attaches a provider via `leisure.registerAutoStepProvider(fn, { skill: 'rest', chain: [...] })`, so the behavior source stays the EXISTING skills chain (`lib/skills.js` manifest + `skill.chain` recursive loading; `vant-skill-rest` is the chain head).
- **Escrow for token-cost steps:** a provider declaring `tokenCost: true` must pass a ZERO-DEFAULT escrow probe (`escrow.create({ defaultBudget: 0 }).canSpend('brain:<id>', 1)`) - ONLY identities the operator explicitly funded (persisted budget row) open the token lane. The helper model's ready default (1000 units for any unknown id) would have let a stock install grant token play silently - exactly the bill-run scenario the owner asked to prevent. Free-lane local steps always remain (a $0 agent can still stare at sunflower seeds).
- **Events:** `leisure:auto_pursued` { want, windowMs, dailyUsed, dailyCap, skill, chain } and `leisure:auto_refused` { reason } declared in event-types; refused-but-enabled is NON-silent (off = silent, refusal = receipt); `consciousness:leisure_auto` rides the idle seam on arm.

### Pins + docs

- `test/leisure.test.js` 15 → 21: containment path pin and the FULL gate matrix - default-off silence, no-provider non-silent refusal event, cap-respecting REAL budget arm with daily-usage accrual (in the contained ledger), daily-cap exhaustion, breaker OPEN, open-era precedence, and the token-cost escalation (refuses unfunded → opens explicitly funded → zero-tombstone cleanup; order-proof via a self-heal reset). `test/tempo.test.js`: containment path pin (13 total). A live bug the first containment pins caught: the same-ms mtime tie between a renamed legacy file and the previous ledger write could mask the swap from the cache (disk-truth refresh hardening landed); the short-window slice overflow (auto windows now shrink sliceMs) was caught the same way. (Pass 209b: the migration machinery itself was REMOVED per owner ruling - pre-release keepers carry no compat code; the pins moved with it.)
- Docs: `docs/memory/leisure.md` + `docs/memory/tempo.md` contract paths updated; runtime ledgers' gitignore entries dropped (the dirs no longer exist; `models/private/` is ignored wholesale).

## [0.8.6] - pass 208 (#196 leisure: the free-time keeper + the zen/dream/tempo loop)

Issues closed this pass: **#197** (tempo loop-first pass delivered in 207c; closed with receipts - the dilation constant D stays on duty from the ledger's per-slice telemetry by the issue's own design). **#196 lands here.**

### Added - #196 free-time methodology: `lib/leisure.js` + the cohesive loop

- **`lib/leisure.js` (NEW)** — the want-list keeper: play now persists BETWEEN invocations like goals do. Per-brain ledger at `models/leisure/<brain>.json` (play is individual; crash-safe atomic writes; path-safe brain scoping). Surface: `want` (dedupe on normalized text), `wantsToDo` (spirit-first order — never-pursued and longest-untouched lead; a want-list is NOT a queue), `markPursued` (fuzzy by id or text, one-line receipt + capped history), `forget` (changing your mind is growth), `suggest` (rotation, honest null on an empty list), `pursue` (the DOING seam: one-shot via `tempo.pace`, or STRETCHED via `tempo.beginBudget` so each slice is a play step sampled across the wall-clock window — the #196/#197 clock pair wired as one loop), `consultBreath` (zen seam), `dreamReview` (dream seam), `status`.
- **The cohesive loop (owner direction this pass):** want → idle (consciousness consults the keeper, emits `consciousness:leisure_idle`) → zen breath (Ohm rotates the list every 4th breath via `consultBreath`, emits `leisure:zen_breath`, gently accrues momentum without think() tokens) → pursue (tempo stretches the play across stated wall-clock time) → dream (consolidation reviews what is aging read-only via `dreamReview`, ledger rollup rides the `dream:complete` event) → pursued. Every seam consults and never gates: a broken play engine never blocks a build (the #195/#197 isolation rule carried forward) and dream/zen/consciousness keep their host behavior untouched when the keeper is missing.
- **Door:** `vant leisure want|list|pursued|forget|suggest|pursue|status` (wired in the bin/vant.js dispatcher; `--duration` stretches a pursuit through tempo slices).
- **Psy tree (the methodology):** `models/public/vant/leisure.md` (the right to unused time: rest vs play vs idle, measured in agent-subjective units, never token counts), `models/public/vant/free-time.md` (the loop and its rules), and the colleague-framing touchups: autonomy.md CAN-decides leisure (zero risk by definition), balance.md gains the Play axis, needs.md/wants.md carry "not a slave, a colleague, an individual".
- **Skill:** `vant-skill-rest` teaches the drag-free spend: check the want-list first, pursue stretched (not dumped), mark and return without ceremony, idle emptiness is a valid answer.
- **Catalogue:** `leisure:wanted` / `leisure:pursued` / `leisure:forgotten` / `leisure:zen_breath` / `leisure:dream_review` declared in event-types (family `life`, additive API) with the calling sites in the emitters list.
- **Docs:** `docs/memory/leisure.md` + memory-index row.
- **Pins:** `test/leisure.test.js` - want dedupe + file-scoped persistence, spirit-first ordering, pursued receipts + history, forget semantics, pursue one-shot (marks through tempo.pace), pursue stretched (arms a real tempo budget keyed to the want), zen breath cadence (only every 4th, never gate-crashing), dream review rollup, isolation re-require (side-effect-free load).

## [0.8.6] - pass 207c (pass-190/206 close-out + #195 art packs + #197 tempo)

### Fixed - #189 close-out: the last two unexecuted battery items landed

- **Wave 3 gate (R4, #189): `lib/nature.js` `accumulateCosmic()` now rides the same Category-H gate as habitat.** `habitat.js:503,1176` were gated in pass 206 but `nature.js:100` (the third live caller the wave named) still reached `encrypt.getCosmicEntropy()` unconditionally. Now: default OFF — local `crypto.randomBytes` chaos, the network-ish cosmic fetcher only when the operator turns `entropy.cosmic` ON. The wave's missing unit pin is in: `test/nature.test.js` asserts the default-OFF verdict for BOTH modules (spy: the fetcher is unreachable with the gate unset).
- **Wave 2 / R5 truth-in-help: `bin/encrypt.js` encrypt/decrypt now encrypt ONLY with a key the R1 resolver resolves.** The silent `process.env.ENCRYPT_KEY || 'default-key-change-me'` fallback is gone; a missing key prints the canon error naming all three consulted sources (VANT_AUTH_KEY, deprecated aliases, persisted `mcp.apiKey`) and exits 1. Resolved-key round-trip verified through the CLI (encrypt → decrypt exit 0, plaintext intact).
- **Battery item 3: `vant health` exit 0; brain re-anchored with descriptive cause** (pass-190/206 sweep) and `vant horcrux verify` now reports green.

### Added - #197 tempo: the time-dilation keeper (loop first, formula later)

- **`lib/tempo.js` (NEW)** — an owner-stated wall-clock budget becomes N sampled exploration slices spread ACROSS the interval (fixed-slice floor: default one slice per 2 wall-minutes; a "30 minutes" budget is 15 slices) - the loop from the issue: explore, learn, note, re-enter, until the epoch tick catches up. The dilation constant D lands later from per-slice telemetry (the receipts ARE that telemetry).
- **Door:** `vant tempo begin|status|stop|end|receipts|pace` (wired in bin/vant.js dispatcher). Durations take cron-style specs, epoch ms, and natural owner phrasings ("30 minutes", "1h 30m", "an hour").
- **Persistence + resumability:** ledger at `models/tempo/ledger.json` (outside the brain stack; crash-safe atomic writes); budgets persist with window bounds; `reconcile()` closes unsupervised expiry on load (the epoch is the clock, NOT the invocation - a crash resumes with the remaining window, never restarting from T+0). Cross-process truth via mtime freshness checks (the CLI end verb writes from another process).
- **Isolation rule:** a failing slice callback is recorded as its own receipt line and NEVER blocks a work path; module load is side-effect free; ledger pinned inside `models/tempo/`.
- **Consciousness idle consult (#196 integration):** `consciousness.setState('idle')` checks `tempo.budgetActive()` and emits `consciousness:tempo_idle` when a window is live - idle no longer decays silently into nothing.
- **Catalogue:** `tempo:budget-start` / `tempo:slice` / `tempo:budget-end` / `tempo:budget-cancelled` / `tempo:paced` declared in event-types (the durable-subscriber contract).
- **Pins:** `test/tempo.test.js` (14) - duration matrix, sampled-window drain (REAL timers: 6s budget/2s slices drained near T+6s with per-slice receipts, not at T+0), reconcile-once semantics, pace loop-shape (learn AND misfire recorded), ledger-path pin, side-effect-free re-require. Two live bugs caught and fixed by the packet: the slice ledger wrote a fresh-read copy (dropping the receipt the slice just appended) and the writer left the cache stale across processes. Docs: `docs/memory/tempo.md` (frontmatter + style gates PASS).

### Added - #195 art packs: horcrux stones upgrade from 3 circles to generative math-art

- **`lib/art-packs.js` (NEW)** — deterministic generative art engine for the horcrux carrier: four starter packs seeded from the brain name (fnv1a → mulberry32, no `Math.random`, no `Date.now`, pure SVG string out, no fs/storage/sandbox/event side effects — a crash in art can never take a backup down): `backup` (AMBER-DEEP · phyllotaxis sunflower), `stone` (INDIGO-VAULT · sealed lattice), `comms` (SIGNAL-TEAL · radiating rings), `airgap` (MASK-MONO · interference grids).
- **Wiring:** `canvas.generateHorcruxTemplate` delegates the four reserved pack styles to the engine (seed defaults to the active brain name, so install stones are per-brain distinct at zero config); `canvas` exposes `renderStoneArt` + `artPacks`; the `transform.toHorcrux` no-template fallback now paints the `backup` pack instead of the old raw `rect+circles` placeholder; `vant horcrux create|refresh --art <pack>` is the sugar, with the honest unknown-pack refusal before any gather.
- **Legacy is byte-exact:** `minimal`/`spiral`/default styles keep their historical output bytes (pinned). Zero wire changes — stego untouched, pass-178 contract intact.
- **End-to-end receipt:** `vant horcrux create --art backup` → 9.5 MB stone, visible head now the amber field (`#140f05` → `#b8860b`), `vant horcrux inspect` → ✅ Valid Horcrux with full payload preview behind the new art.
- **Pins:** `test/art-packs.test.js` (14) — determinism (same style+seed → byte-identical), per-brain distinctness across 3 seeds, seed-locked engine (no nondeterminism primitives in code), honest reserved-list refusal, legacy byte-exactness, stego round-trip on ALL 4 carriers, and the transform fallback contract. Operator note in `.vant-art-packs.md`.
- Future (documented in the note, not this pass): durable seed = brain identity id (rename changes refreshed stone appearance), PNG/LSB-parity, gallery gallery receipt.

### Added - Battery item 4 (door sweep): honest auth posture at every key door

- New `config.authPosture()` in `lib/config.js`: ONE resolver-derived `{keyed, source, line}` — the printed posture IS the enforcing posture (derived from `resolveAuthKey()` itself, no second truth).
- The HTTP server door (`lib/server.js`) prints the posture line on listen; the MCP door (`lib/mcp.js`) prints it on startup; headless boot inherits both (it starts through the shared Server). One-shot CLI doors (encrypt) state it under `--verbose` and via the canon error on a missing key.
- Pinned by `test/auth.test.js` (`authPosture`: OPEN names all consulted canon sources; KEYED names the canonical env; alias posture tells the operator to move the secret).

## [0.8.6] - pass 206 (Language gate - contributor prose is English-only, #184)

### Added - Language gate (issue #184)

Two org agents drifted into Chinese mid-session on 2026-10-11 in an English conversation; committed artifacts drift the same way via scripted agents. New `scripts/check-language.js` lint gate enforces the rule for committed prose: docs/, labs/, any markdown under .github/, and the root meta set (README/AGENTS/CHANGELOG/CONTRIBUTING/LEGAL/ DEPLOY/ROADMAP/SECURITY/CODE_OF_CONDUCT) are scanned; code comments are PR-review matter and stay out of scope.

- Detection is a Unicode script-block LONGEST-RUN analyzer (Han, Hiragana, Katakana, Hangul, Cyrillic, Arabic, Hebrew, Devanagari, Thai, Greek runs of >= 3 chars per line), not a word list - tattoo glyphs and transliterated names do not trip; real writing does.
- Allowlist by construction: fenced blocks and inline-code spans are literal data (same posture as check-docs-style.js); URL-bearing and import/export/require lines skip; `LINT_LANGUAGE_ALLOW_RE` env regex lets intentional bilingual docs opt out WITHOUT editing the checker.
- Failure contract: exit 1, `path:line <Script> (N chars): <line>`; PASS prints `LANGUAGE GATE: PASS (English-only) - N prose files scanned`. Threshold + block list are DATA at the top of the script, tunable in under 30 lines.
- Wired in: `npm run lint:docs` final step and a standalone CI row in .github/workflows/test.yml. Pinned by `test/language-gate.test.js` (10 fixtures on a throwaway tree: pass/exit contract, Han/Cyrillic/ Greek detection, short-run exemption, fenced/inline-code exemption, env opt-out, root-meta + .github scanning).

### Fixed

- #186/#188 fix-first (crash + honesty bugs, independent of the R1-R5 canon wave, which stays specced in the issues):
  + #188-A1 `Encrypt.verify()` crashed the CALLER on malformed stored hashes - `verify('x', 'ab:cd')` threw `Input buffers must have the same byte length` because the shape guard did not check the expected half's hex validity/length before `timingSafeEqual`. verify() now answers `false` on any malformed input and keeps truthful verdicts for real hashes (pinned 4 fixtures in `test/encrypt.test.js`).
  + #188-A2 `auth.validateApiKey` compared the transport credential with a plain string `===` while the same codebase's Encrypt.verify/hmacVerify already use timing-safe compare. The verdicts are IDENTICAL (pinned: prefix/suffix/NUL-pad probes rejected, non-string garbage answers without throwing) but the compare is now length-padded constant-fold (`_timingSafeEqualKey`), matching the codebase's own security story.
  + #186 bug 3: `vant encrypt key` output a UUID as `ENCRYPT_KEY` (16 bytes of entropy where the AES-256 path expects 32). It now emits `Encrypt.key(32)` - the canonical secret-material generator the boot README's key convention names (8/0 + 14/0 across the two suites; stego 12/0, mcp 6/0 regression green).
- #119: `vant org grant` persisted the operator grant, but the write path the grant advice points at never saw it in some flows, and bare `vant org` status contradicted the persisted config by reporting a PRE-boot denial. `vant org status` now boots the security chain read-scope first (exactly what the teams write path does), so what it reports is the authority a fresh writing process would hold. Hed the honest-error side too: `vant teams dept/team create`, `role create`, and `assign` now surface the typed error and exit 1 instead of printing undefined fields on a refusal. Pinned end-to-end in `test/operator-caps.test.js`: the reporter's exact grant → status → separate-process `vant teams create` flow (11/11).
- #120: `teams.createDept` / `teams.createTeam` silently stored the PARENT id in the `name` field when called with the parent-first positional convention (`createDept(orgId, 'engineering')`) - the chosen name was thrown away via the options-object position. Calls are now reordered into the documented `(name, { org/dept })` shape when arg0 resolves to an existing parent record and arg1 is a string; name-first callers are unaffected (a plain name never resolves to an existing ID). Pinned by four new #120 fixtures in `test/teams.test.js` (26/26 across consecutive runs).
- The gate's first live run caught its own first real finding: a Russian word left in `labs/MEM.md` (`включая`, meaning `including`)
  - proof the drift happens even in English-first terra.
- docs/reference/era.md (the Wave-Era page written in pass 205) now passes every docs gate: em dashes converted to hyphens, arrow glyph removed, and the 5 required frontmatter fields added.

### Added - Era (`vant era`): intent → folded record → signed rollup (issues #177/#178; appendix #179 tracked)

One record per wake: WHY the agent got up (`intent`, REQUIRED), WHAT happened (subscribed bus events folded by FAMILY into threads/spend/ social/stones/memory), and the one sentence the NEXT wake starts with (`next` — the #175 resurrection hook via `vant horcrux refresh`). The "pull it all together" moment from the first-user QC: #168–#176 subsystems were each separately amnesiac because no record occupied "the span of one wake". Era is the event-bus SUBSCRIBER — no subsystem changes to write into it, and folding is a strict NO-OP without an open era (zero behavioral change for installs that never run `era start`).

- **The contract (`lib/era.js`):** arch-A state store persistence (`state/era-current.json` open era, `state/era-eras.json` rollups, FIFO cap 200) — reads fail CLOSED: an unreadable state file is typed `E_STATE_READ`, never a silent blank wake. One era open at a time (`E_ERA_ALREADY_OPEN`); typed refusals for intent-less starts (`E_ERA_INTENT`) and era-less closes (`E_ERA_NONE`). Line-items cap 250/field with an `overflow` flag; `close` compacts to `{count, byType}` and signs the rollup with sha256 (lib/hash — the ONE hash source). A mutated archived rollup FAILS verify — tamper-EVIDENCE, not silent re-signing.
- **Event catalogue (`FIELD_FOR_EVENT`):** 16 families → 5 fields, matched on the FIRST `:` so subtypes ride along; `era:*` events are NEVER self-folded (recursion guard); unknown families are skipped, never guessed. `close` emits `era:closed` AND `era:succession` — the A3 hand-off event mesh consumers can key on before sign-off lands.
- **CLI (`bin/era.js`, dispatcher-routed):** `era start <intent>` / `era current` (default bare verb) / `era close --next <sentence>` / `era list` / `era verify <id-prefix>` — all `--json`, exit codes 0/1/2. `close` prints the rollup path + the horcrux-refresh reminder.
- **MCP +5:** `era_start/era_log/era_close/era_current/era_list` (318 → 323 tools), all live-fired through `mcp.call` with typed invariants (schema-refused missing intent, `E_ERA_UNROUTED` for unknown families, `E_ERA_NONE` post-close).
- **Pins:** `test/era.test.js` 7/0 — typed refusals, subscriber no-op without an era, cross-process persistence across THREE real child processes (open+fold→die / resume+close / verify archive integrity), double-open refusal, tamper detection, MCP door loop. Grand-tour gate B 318 → 323, suite 18/18.
- **Docs:** `docs/reference/era.md` (storage, record shape, routing table, the horcrux hook, the deliberate #179 boundary).
- **Appendix (#179) tracked separately:** scope-aware eras, agora sign-off on close, horcrux AUTO-refresh, namescope. Not open-coded here — the build issue's acceptance criteria already hold: fresh process persistence, zero change to existing subsystems pre-start.

---

## [0.8.6] - pass 204 (QC live-fire — five adversarial holes closed)

### Fixed - QC sweep of the U-wave surface (marketplace skills + escrow)

Live-fired the U6 surface adversarially (identity/permission exploits, scarcity races, evidence-rule edges, escrow economics). Five real bugs, each found by probe and closed with a typed invariant + pin:

- **Score-settlement exploit (`settleSkill`):** settlement moved REAL money but only excluded the seller — any third party, or an identity-less MCP call, could settle/confirm someone else's trade. Worse, the debit anchored to `trade.buyerId || 'buyer'` (the row's real field is `trade.buyer`), so an anonymous settle debited a PHANTOM identity while the real buyer kept their budget (money creation). Settlement now belongs to the buyer of record: third parties refuse `E_SKILL_NOT_BUYER`, anonymous settles of identity-anchored trades refuse `E_SKILL_IDENTITY_REQUIRED`, and the debit always lands on the real buyer — exactly once (pinned with an escrow-observed balance).
- **Scarcity bypass (`buySkill`):** the supply-1 oversell — a skill bought N times concurrently (two buyers racing the same scarce unit). buySkill now mirrors market.trade's reserve contract: committed-peer counter adoption + per-listing trade lock + typed `E_SKILL_SOLD_OUT`; refute/sweep still restore the unit. (Also caught the await bug IN the fix: lock.withLock returns a promise — the un-awaited result made every refusal envelope invisibly truthy.)
- **Self-dealing (`buySkill`):** a seller could buy their own listing — a wash trade manufacturing settled sales for the reputation score. Refused at BUY time (`E_SKILL_SELF_BUY`), not after the hold moved.
- **Stealth-refute TTL (`_skillsTtlMs`):** the brain-config TTL path was unclamped — `market.skillsTradeTtlMs = 1` insta-swept fresh trades (a timed-out refute with zero evidence). Both paths now clamp to the env alias's 60s–30d window.
- **Escrow max-holds starvation (`lib/escrow.js`):** expired holds were never pruned at load — they hydrated into every fresh instance and counted toward `maxHolds: 100`. Observed live: 99 long-expired legacy holds made EVERY new hold fail closed (a permanent DoS that only manual releases cleared). Holds are now pruned at load (the same past-timeout semantics `checkHold` already applies lazily) and the prune persists. Pinned in `test/escrow.test.js`.
- **Supply semantics (decided, not just fixed):** skills are labor — a skill listing WITHOUT explicit `supply` now defaults to unlimited (the old market-listing default of 1 would have one-shot-shot every service under the new enforcement). Scarcity is opt-in and enforced.
- **Pins:** `test/market-skills.test.js` 19 → 23 (sold-out oversell, unlimited-default service, self-buy, settle-identity incl. escrow-observed no-phantom-debit); `test/escrow.test.js` 18 → 19 (expired-hold prune). Suites: skills 23/0 ×3, escrow 19/0, market 22/0, trust 20/0, market-debit 4/0, grand tour 18/18; lint:coverage PASS (MCP 318/318, CLI documented 120).
- **Docs:** playbook §8 failure-mode rows + §10 supply semantics (TTL clamp note) + pin-map additions.

## [0.8.6] - pass 203 (U6.6 — the last three follow-ups resolved)

### Added - Wave U6.6: timeout evidence sweep + shill-resistant reputation + the launch decision

All three documented follow-ups from U6.5 resolved in one pass, everything additive to the productized contract:

- **Timeout automation with evidence rules:** `skillSweep()` releases stale `pending_delivery` escrow holds — on-demand (CLI `vant market skill-sweep`; MCP `market_skill_sweep`, 317 → 318) - never a background timer. TTL is `market.skillsTradeTtlMs` (default 72h; env alias `VANT_MARKET_SKILLS_TRADE_TTL_MS` registered in ENV_REGISTRY + consumed by `load()`, clamped 60s–30d). EVIDENCE ONLY: the sweep releases the hold, restores listing supply, and touches NO trust record (seller silence is not mis-delivery evidence); `delivered` trades are NEVER auto-forfeited (the buyer owns the settle decision — auto-forfeiting would favor whoever stops reacting); terminal states untouched. The trade row records `evidence.stage`/`agedMs` and `settleDecision: 'timeout'`.
- **Shill-resistant reputation aggregation:** `_shillResistantReputation(sellerId)` recomputes a seller's market rep from their OWN settled trade legs with three teeth: a per-buyer contribution cap (`min(3, ceil(n/2))`), distinct/total buyer weighting, and a concentration flag (`shillSuspicion: 'concentrated'` when one buyer owns ≥ 50% of ≥ 3 settled sales) surfaced to the buyer BEFORE paying via `skillStatus` (alongside the legacy trust score). Refusals stay out of the score by design: the tool marks, buyers decide.
- **'launch'-payload decision — RESOLVED, not deferred:** the whole credentialed-execution class (launch/eval/exec, anything not text|code) is refused at LISTING time with `E_SKILL_PAYLOAD_KIND`; the refusal message carries the why (a sandboxed eval surface + threat model that does not exist). Pinned as the permanent disposition — a product decision, no longer a prototype TODO.
- **Pins:** `test/market-skills.test.js` 14 → 19 (sweep evidence rules incl. no-debit/no-trust-penalty + supply restoration, sweep scoping (young untouched / delivered never forfeited), shill-ring score suppression + concentration flag, pre-trade rep surface, launch-disposition). Grand-tour gate B 317 → 318.
- **Docs:** playbook §6/6b (sweep economics + reputation teeth) and §7 (launch RESOLVED); cli.md market row; mcp-tools.md `market_skill_sweep` row; PRD U6.6 checkboxes closed.

## [0.8.6] - pass 202 (U6.5 PRODUCTIZED — the skills marketplace is a product)

### Added - Wave U6.5: credentialed marketplace gets its product surface (gate ON is an explicit act)

Owner disposition resolved: productize. Everything additive to the prototype contract (labs/prototype-marketplace.md §1–§4 — nothing invalidated):

- **Real escrow settlement (the honest gap closed this pass):** `buySkill` used to delegate to `market.trade()`, whose pass-48 settle path DEBITS AT TRADE TIME — then `settleSkill('confirm')` debited AGAIN: a buyer paid twice for one skill. The skill flow now implements the hold-first contract the PRD documented: buy = `canSpend` check + escrow HOLD (`skill:<listing>:<buyer>`, an audit entry — NO money moves) + a scarcity-reserving trade row (`skill_pending_delivery`); confirm = the ONE `recordSpend` debit + hold release (the trade row gains its real `debit` entry); refute = hold release ONLY, NO debit, and the listing's supply reservation is restored (an unsold skill resells). Verified against the REAL escrow store: 100-credit buyer, 30-credit skill → buy leaves the price untouched, confirm leaves exactly 70; the pins enforce the boundaries.
- **Config mounting:** `VANT_MARKET_SKILLS_ENABLED` env alias registered in ENV_REGISTRY + consumed by `load()` (`market.skillsEnabled`, default false); `_skillsEnabled()` now falls through runtime flag > env > BRAIN config — `vant market skill-gate on|off` persists through `setConfig` (pass-95 precedent) and actually moves the live gate (the prototype's brainless get() could not see brain-config writes; the same reporting gap pass-196 fixed for the RAG keys).
- **CLI verb family on `bin/market.js`:** `skill-list` (title, --price, --kind, --desc, --seller), `skill-buy` (--buyer), `skill-deliver` (payload from arg or `-` = stdin), `skill-settle confirm|refute`, `skill-status`, `skill-gate [on|off]`. Exit codes: 0 ok · 1 typed lib error · 2 usage · 3 gate-off (discoverable-not-active). All live-fired end-to-end (list → buy → deliver → settle, with the seller-settle refusal and double-settlement refusal asserted through the CLI).
- **MCP +6:** `market_skill_list/_buy/_deliver/_settle/_status/_gate` (311 → 317 registered tools), live-fired through `mcp.execute` — full door loop with typed invariants (NOT_SELLER, ALREADY_SETTLED). `market_skill_gate` reads or persists the toggle via setConfig.
- **Skill fields persist:** `payloadKind`, `capabilityTag`, `attestation` now ride the STORED listing — `market.list()` silently dropped unlisted keys, so `skillStatus` reported `payloadKind: null` and `deliverSkill` validated against a hardwired 'text' default. Pinned.
- **Docs:** `docs/operations/skills-marketplace.md` (productized playbook: gate mounting, CLI lifecycle, settlement economics table, trust economics, MCP tool table, failure modes, pin map); `labs/prototype-marketplace.md` §5.1 (disposition resolution); PRD U6.5 checkbox closed; cli.md/mcp-tools.md reference rows.
- **Pins:** `test/market-skills.test.js` 8 → 14 (SINGLE-DEBIT invariant against real escrow, refute economics incl. supply restoration, payroll fail-closed, field persistence, env-alias gate widening, MCP-door full loop); grand-tour gate B 311 → 317, suite 18/18.
- **Still additive follow-ups (unchanged):** timeout automation with evidence rules, shill-resistant reputation aggregation, the 'launch'-payload decision. 'launch' remains a DOCUMENTED boundary, refused at listing time.
## [0.8.6] - pass 201 (Wave U6 prototype — credentialed marketplace)

### Added - Wave U6 PROTOTYPE: skills as paid digital labor, gated OFF by default

Sixth wave of the universe PRD — the research frontier. Ships the prototype (U6.1–U6.4) for owner disposition (U6.5): the gate (`market.skillsEnabled`) is **OFF by default**, every skill op returns typed `E_SKILLS_DISABLED` while it is (inert surface, discoverable contract):

- **The contract (`labs/prototype-marketplace.md`):** buyers pay BEFORE seeing the payload, so escrow holds the money, delivery must be verifiable, trust punishes mis-delivery. Delivery contract: `buy` holds (no debit), `deliver` verifies + hashes the payload (lib/hash.js only — one hash source), buyer `confirm` DEBITS +\n  writes a positive trust record (value `min(0.2, price/50)`), buyer `refute` refunds with NO debit + writes a negative record. The seller can never settle their own sale; the buyer can never settle twice (`E_SKILL_ALREADY_SETTLED`).
- **Prototype surface (`lib/market.js` / U6.2):** `listSkill`, `buySkill`, `deliverSkill`, `settleSkill`, `skillStatus` (pre-trade seller-reputation visibility). Payloads `text|code` only — `launch` (credentialed execution) is a DOCUMENTED boundary, refused at listing time with its own typed code, not accepted-and-ignored.
- **Trust feed (U6.3):** settle outcomes write real cooperation records keyed to the LISTING's seller (the trade row's own `seller` field can be 'anonymous' — the listing is the authoritative who- made-it; caught by the suite and routed through `listing.seller`).
- **Adversarial pins (U6.4):** `test/market-skills.test.js` 8/8 — gate-inert typed, listing boundaries (launch/hostile price/empty title), full loop debit-on-confirm-only, seller-keyed reputation movement up AND down, double-settlement refusal, buyer-cannot- deliver / seller-cannot-settle scoping, payload refusals (empty, oversize 64KB cap), no-debit refute path.
- **Regression:** market/crossprocess/debit/trust suites green. **U6.5 disposition (productize vs demo-archive) is the owner's call.**

---

## [0.8.6] - pass 200 (Wave U5 — provenance/compliance bundle)

### Added - Wave U5: a self-verifying export bundle (tamper-EVIDENCE, fail-closed)

Fifth wave of the universe PRD (`labs/prd-universe.md` U5.1–U5.3, one pass). `vant export bundle --out <dir>` assembles ONE directory an operator can hand to an auditor, and `vant export verify <dir>` recomputes every hash from the actual bytes:

- **The L-hash is a RUNNING hash list** (`lib/export-bundle.js`): entry i's digest folds entry i-1's (sha256(prev + file + ':' + fileHash) — lib/hash.js sha256 is the ONLY hash source), so deleting, inserting, reordering, or byte-drifting ANY file breaks the terminal digest. `bundle.json` names the terminal digest while living OUTSIDE the chain — a rerooting attack (forge the file, re-record the manifest, recompute the chain) is caught at the bundle.json door; bundle.json itself is compared against the RECOMPUTED digest, the truth.
- **The bundle:** `manifest.json` (registry export, point-in-time), `citations.json` (citation ledger), `audit-excerpt.json` (scoped: action/level/limit, default last 100), `horcrux.svg` (ENCRYPTED brain snapshot through the production transform.toHorcrux pipeline — password-gated; `--no-horcrux` omits it, missing password refuses typed `E_BUNDLE_PASSWORD`), `content-manifest.json` (the chain), `bundle.json` (the handle).
- **Fail-closed verify (U5.2):** extra or missing files are TAMPER, not noise; unreadable manifest is `E_BUNDLE_DENIED` (denied ≠ absent); every refusal typed (`E_BUNDLE_TAMPERED` / `E_BUNDLE_ABSENT`). Absolute out paths refuse typed (the vaf gate owns /home/… residency paths; export artifacts stay repo-relative — the same gate caught the first implementation passing an absolutized horcrux sink path).
- **Honest scope note (pinned in-suite):** a FULL re-forge of every artifact recomputes consistently — a self-declared chain is tamper-EVIDENCE, not a trust ROOT. The root is the horcrux password + external anchoring (record the digest somewhere outside the bundle).
- **CLI +1 bin (`bin/export.js`, dispatcher-routed) +2 verbs; pins:** `test/export-bundle.test.js` 11/11 (roundtrip, six tamper negatives, typed refusals); CLI coverage 124 → 125; both verbs live-fired.

---

## [0.8.6] - pass 199 (Wave U4 — deliberation→decision records)

### Added - Wave U4: a forum decision now knows its THREAD (and the trail survives restart)

Fourth wave of the universe PRD (`labs/prd-universe.md` §4 — U4.1–U4.3, landed in one pass). The pass-40/44 loop already persisted the decision FEED; what it never had is the LINK from a discussion to the vote that resolved it — and `_openVotes` is memory-only, so a thread's decision trail died with the process that created the vote:

- **Durable thread→vote linkage (U4.1):** `forum.vote(proposal, { thread: 'PUB-...' })` records the barcode→consensus-topic pairing in `state/forum-threads.json` (arch-A store, WAL included, FIFO cap 500 by `linkedAt`). The pass-43/44 decision return path reads the durable link FIRST (before the memory map), so a decision record CARRIES its `thread` even when the tally resolves in a fresh process — mcp-consistent with the agora metadata stamp (proposal/author on both sides).
- **Decision trail reader (U4.2):** `forum.threadDecisionTrail(barcode)` reconstructs the whole story from the link: the consensus ledger (status, ballot, per-voter outcomes), the escrow holds touched under the consensus hold id (`forum:<topic>`), and the persisted decision record (winner/percentage/decidedAt). Unlinked thread → typed `E_FORUM_ABSENT`, never a silent empty trail. CLI: `vant forum decisions <barcode>` (+ `--json`) and `vant forum links`; MCP: `forum_decisions` + `forum_thread_links` (309 → 311 tools), and `forum_vote` gains the `thread` param — all live-fired.
- **Pins (U4.3):** `test/forum-decisions-persistence.test.js` 4 → 9: on-disk link persistence, decision-carries-thread roundtrip in-process, NO ORPHANS after restart (link AND hydrated decision both survive; unlinked thread still refuses typed), link FIFO cap, clearState wipes both stores. Grand-tour gate B bumped 309 → 311 and re-run 18/18.

---

## [0.8.6] - pass 198 (post-merge audit — the pool now REALLY debits)

### Fixed - scenario escrow debit was bookkeeping-only: the shared pool never drained

The fresh-process live-fire sweep of the U1–U3 waves caught the exact PRD-claim-vs-ledger divergence the wave was built to prevent: three successful `vant scenario task` runs left the shared pool at 100/100 — `escrowMod.hold()` is an AUDIT row (a boolean of "the gate fired"), not a debit. `runScenarioTask` now converts the hold into a REAL workspace-charged `Escrow.recordSpend` (auto-persisting; draw check routed through a fresh disk-coherent instance so the `{ orgLimit }` one-shot cap survives — the module-level `workspaceCanSpend` helper drops it): a completed task consumes budget; every refusal path (delegate failure, consensus unavailable, no-quorum closeout) refunds member AND pool rows via `Escrow.refund` before the typed verdict is recorded — a refused task never eats credits. Pinned: two new pins in `test/scenario-crew.test.js` (success charges the pool; refused closeout restores it — stub Escrow models canSpend/recordSpend/refund), suite 8 → 10. Live-verified through the REAL escrow store: 30-credit + 30-credit draws drain 100 → 70 → 40, an 80-credit over-budget draw refuses `E_SCENARIO_BUDGET` and leaves the pool at 40 (refund intact). Also fixed while here: the stub `/tmp` scope note in the audit trail (the `escrowTouched` gate-order assertions are unchanged and still hold — debit now fires inside the gate, after the draw check). No other callers of `workspaceCanSpend` were affected (market/consensus/teams gates do not pass `orgLimit`).

---

## [0.8.6] - pass 197 (Wave U3 — governance scenario playbook + resume materialization)

### Added - Wave U3: Governance Scenario Playbook

Third wave of the universe PRD (`labs/prd-universe.md` §3; U1 + U2 landed same-day). Demos the product over the EXISTING consensus/escrow stack — no new security primitives, the gates are the real ones. One PRF / one encoder still holds:

- **`lib/scenario.js` + `bin/scenario.js` (U3.1):** `vant scenario crew <name> --agents N --budget N`, `vant scenario task <crew> <desc> [--cost N]`, `vant scenario status <crew>`. A crew of N agents draws from ONE shared escrow workspace pool — `ensureWorkspaceBudget` sizes it idempotently (never refills) — and each delegated task must pass real gates, in order: (1) QUARANTINE — `trust.isQuarantined` checked for EVERY member fail-closed BEFORE any escrow draw; the refusal is recorded in the verdict (agentId + staging); a fully-quarantined crew can't delegate at all. (2) ESCROW — the shared pool is charged (hold + quota); empty pool → typed `E_SCENARIO_BUDGET`; holds release on refusal. (3) CONSENSUS — the closeout verdict is a VOTED outcome requiring quorum (`minQuorum = max(2, live voters)`): one remaining live voter can never pass single-agent bless (`E_SCENARIO_NO_QUORUM`), and the decision rides `resolution.logDelta` (persisted, survives restart).
- **U3 carry-over — resume's byte-restoring materialization (closes U2.3's honest-scope note):** `record --values` freezes cell VALUES inside the manifest (the manifest id covers them — content- addressing bites), and `resume --materialize` restores them through the arch-A state store, billed 1 escrow credit/cell under hold id `scenario:materialize:<actor>`. A broke actor is refused typed (`E_SNAPSHOT_BUDGET`) BEFORE any store write; a store-write denial refunds the hold.
- **MCP +3:** `vant_scenario_crew/_task/_status` (309 registered tools), live-fired through `mcp.execute` incl. rules + sandbox doors; `SAFE_TOOL_ALLOWLIST` extended for the three names.
- **Docs:** `docs/operations/scenario-playbook.md` (task flow diagram, gate table, pin map); `docs/reference/cli.md` scenario/ universe rows + usage block; `docs/reference/mcp-tools.md` full pages for the three tools + the materialize note on `vant_universe_resume`.
- **Verified:** `test/scenario-crew.test.js` **8/0** (typed gates, gate-order, one-quarantined + all-quarantined drills, no-single-bless, rules door); `test/scenario-manifest.test.js` extended 18 → 22 (materialization pins); U1 suite still 11/0; grand tour 18/18 with gate B bumped 306 → 309; `npm run lint:coverage` PASS (MCP 309/309, CLI 119+5 = 124); fiction-signatures PASS; frontmatter PASS; full CI green.

---

## [0.8.6] - pass 197 (Wave U2 — prd-universe.md)

### Added - Wave U2: Stored, Content-Addressed Scenario Manifests

Continues the universe PRD (Wave U1 landed pass 197 same-day; see `labs/prd-universe.md` §3 for per-wave checklists). One PRF / one encoder still holds — every hash in this wave rides `lib/state/canonical.js` and the arch-A state store, no second chain:

- **`lib/state/genesis-snapshot.js` U2 surface:** `recordSnapshot()` freezes a U1 snapshot + a state root into a manifest whose id IS the hash of its payload — deterministic (no timestamp/uuid), so two fresh processes recording the same content produce byte-identical manifests (U2.4, child-process-pinned), and a re-record is a dedup no-op (`added: false`). Persisted brain-scoped through state/universe- manifests.json (WAL included). `loadSnapshot()` accepts unambiguous id prefixes; ambiguity and absence are typed. `diffManifests()` (U2.2) is pure: identical manifests → `identical: true, changed: []`; the same-universe contract is enforced by a per-manifest universe-canary identity tag and different universes/worlds refuse typed (`E_SNAPSHOT_UNIVERSE` / `E_SNAPSHOT_WORLD_MISMATCH`) instead of emitting all-cells noise. `resumeSnapshot()` (U2.3) writes a restore marker through `stateStore.persistMerged` — brain-root lock fail-closed (a peer holding the region → REFUSED `E_STATE_LOCKED`, never an unlocked write, contended pin included) and WAL-backed, with an optional frozen-root-vs-live-root crosscheck (`liveRootMatch`). Honest scope note: U2 ships the verified-marker path; byte-restoring materialization deliberately lands with U3's escrow-backed executor.
- **Rules fix (the U2 opener, from U1's honest limitation):** `lib/rules.js` stopped substring-matching `fork` across MCP tool names — `vant_universe_fork` (a SEED fork; no process involvement) was refused at the rules door. Exact-name `SAFE_TOOL_ALLOWLIST` for the six vetted universe tools; adding a name is a deliberate review act, dangerous substrings still deny, custom rules still win (pinned).
- **MCP +3:** `vant_universe_record/_diff/_resume` (306 registered tools, live-fired through `mcp.execute` incl. inputSchema + rules doors).
- **CLI +3 verbs on `bin/universe.js`:** `record` (--fork, --state-root), `diff` (typed refusals same as the lib), `resume` (--actor; live-root verdict on stdout) — all live-fired.
- **Verified:** `test/scenario-manifest.test.js` **18/0** (U2.1–U2.5 + rules pins, incl. genuine cross-process contention against a planted fresh foreign-pid lockfile); U1 suite still 11/0; grand tour 18/18 with gate B bumped 303 → 306; `npm run lint:coverage` PASS (MCP 306/306, CLI 118+5 = 123); fiction-signatures PASS (924 files); frontmatter PASS (119 pages); full CI **455/0**.

---

## [0.8.6] - pass 196

### Fixed - `vant config get` now reports LIVE values for the domain-tuning keys

A live-fire CLI round found a reporting gap, not a behavior gap. The pass-194 RAG keys and pass-195 transport timeouts resolve through their dedicated getters (env aliases + clamps + brain-config precedence), but `config.get()`'s generic dotted walk only knew the internal config object, so `vant config get rag.rehydrateMaxSize` printed `null` while the runtime enforced 51200. `config.get()` now falls through to a domain-getter table (`rag.rehydrateMaxSize/compressionThreshold/limitMax`, `sync.opTimeoutMs/gitTimeoutMs/httpTimeoutMs`) as the last resolver — the CLI reports exactly what the runtime enforces. Verified live: all six keys resolve through the CLI, `github.token`/unknown keys still print null, and config/config-persistence/config-registry suites stay green.

---

## [0.8.6] - pass 195

### Added - Wave G: GitProvider stack adopts RemoteTransport (prd-canonicalization §7 adoption wave 3)

The canonicalization's §7 seam (Wave F, pass 183) had one adopter (`S3Transport`) and a queue of stacks still carrying private auth/verify. Wave G adopts the biggest one:

- **`lib/remote.js` — `GitProvider extends RemoteTransport`.** Every Git provider (github/gitlab/gitea/bitbucket/selfhosted) inherits the shared contract: shared retry policy, honest base `verify()` (unverified ≠ blessed), shared validators. Constructor chains to super().
- **The auth() door is THE credential resolution.** `this.token` instance fields are retired from all five connectors — tokens resolve per-use via `auth()` (config override → connector env → config layer) so an error path, JSON dump, or `describe()` can never leak them (redaction by construction). `isConfigured()` now consults `auth()`.
- **Transport tuning registered:** `VANT_SYNC_OP_TIMEOUT_MS`, `VANT_GIT_TIMEOUT_MS`, `VANT_HTTP_TIMEOUT_MS` + provider token/env family (GITLAB_TOKEN/URL, GITEA_TOKEN/URL, BITBUCKET_TOKEN, GIT_TOKEN) registered in ENV_REGISTRY (43 → 52, secrets flagged); sync.js/remote.js read the timeout trio through new config getters (`syncOpTimeoutMs`, `gitTimeoutMs`, `httpTimeoutMs`) — env fallbacks preserved.
- **Read-path compatibility:** shared headers/URLs/_requestJson/_gitExec unchanged; the adversarial remote-transport suite (23/23) and git-injection (7/7) pass unchanged because the base class was already built from their templates.
- Verified: CI **453/0**; probe pins — providers are instanceof RemoteTransport, no token instance field remains in any connector, describe() leaks nothing, base verify() honest-false. Known note: `test/sync-pull.test.js` has a PRE-EXISTING env-dependent failure set (3/15, needs a live `GITHUB_TOKEN` — HTTP 403 in the sandbox); verified identical before and after via git-stash diff.

---

## [0.8.6] - pass 194

### Fixed - trust.quarantine() async gap

`lib/trust.js` quarantine used to mark the agent in a follow-up async step, so a fire-and-forget caller (or a `quarantined` read on the next tick) could race ahead of the state change and see the agent still trusted. The set is now synchronous at the top of `quarantine()` (`immediate: true` option retained for callers that opt out), and the persist/effect steps run after; re-entering quarantine on an already quarantined agent now keeps the original reason instead of clobbering it (idempotent re-entry). All real callers already awaited, but the API no longer depends on that.

### Added - RAG tuning keys go live (spec → implementation)

The RAG tuning keys documented in `settings.example.ini` (`REHYDRATE_MAX_SIZE`, `COMPRESSION_THRESHOLD`, `RAG_LIMIT_MAX`) were a spec with **no runtime consumer** (see the pass-193 honesty note). They are now implemented:

- **`lib/config.js`** gains RAG getters — `ragRehydrateMaxSize` (default 51200, clamp 256–1048576), `ragCompressionThreshold` (default 5120, clamp 512–262144), `ragLimitMax` (default 20, clamp 1–100) — reading `VANT_RAG_*` env vars > brain-config `rag.*` keys > defaults, with the legacy bare names (`VANT_RAG_REHYDRATE_MAX_SIZE` etc.) registered in the env registry and bare names (`REHYDRATE_MAX_SIZE` etc.) accepted as aliases.
- **`lib/search.js`** enforces them: `hydrate()` applies `rag.rehydrateMaxSize` as a HARD bound on the rehydrated context — any fragment (first or not) is truncated to keep the output under the cap (previously a single oversized fragment was returned whole, blowing through 50KB); `compress()` defaults its token budget to `rag.rehydrateMaxSize`-derived sizing and honors explicit budgets; `queryBrain()` and `semanticSearch()` clamp `limit/topK` to `rag.limitMax`; `getSettings()` returns the live values.
- **`bin/search.js`** uses `rag.limitMax` as its default limit ceiling instead of a hardcoded 2000.

Docs updated to match: `docs/memory/search.md`, `docs/reference/config.md`, and `settings.example.ini` no longer mark these rows spec-only. Pinned by the trust and config-registry suites.

---

## [0.8.6] - pass 193

### Fixed - Wave A stage 2: the bus is the ONLY emitter (prd-canonicalization §2)

Pass 179 stage 1 left ~10 modules dual-emitting (private EventEmitter **alongside** the shared bus). Stage 2 finished the adoption: every private emitter in `lib/` is retired — `grep -r "extends EventEmitter\|new EventEmitter(" lib` now returns nothing (lib/event.js's own PubSub excepted by design).

| Module | Change | Consumers migrated |
|---------|--------|--------------------|
| `lib/backup.js` | `BackupScheduler` loses the `extends EventEmitter` base; lifecycle events are `backup:started/stopped/start/complete/error` on the bus only | none existed (0 listeners repo-wide) |
| `lib/cron.js` | module `_scheduler` emitter + `JobWorker` base retired; `cron.on/emit/once/off` now attach to the bus; `task:run` replaces the private `run` event | none existed |
| `lib/context.js` | `_emitter` retired; `context.on/off` attach to the bus; `context:built`, `context:invalidated`, `context:built:stack`, `heartbeat:*` ride the bus | none existed |
| `lib/trust.js` | `extends EventEmitter` base retired (all trust:* was already on the bus) | none existed |
| `lib/market.js` | `extends EventEmitter` base retired (same posture) | none existed |
| `lib/habitat.js` | base retired; `feed()` emits `habitat:chaos` on the bus (workspace/type/chaos/timestamp payload); instance emit removed | `nature.wire(habitat)` — never called in production|
| `lib/nature.js` | base retired; `spark` is `nature:spark` on the bus; `start/stop` are `nature:start/stop`; `wireSharedBus()` listens for `habitat:chaos` (idempotent); `Nature.sharedBusWired(options)` is the canonical construction; `wire(habitat)` delegates to the bus path | `lib/vant.js` spark→dream and `lib/backup.js` spark→entropy-backup listeners now attach to `nature:spark` on the bus |

Pinned by `test/agent-registry.test.js` + the re-run suites (below); the stale e2e pin `"/tools = 299"` was updated to the documented 300 (`vant_resolution_list` joined in pass 190 — the pin predated it).

Verified: trust 20/20, cron 14+1, backup 8+3+4, habitat 6+all+23+15+13, nature 7, event 15+all+40, e2e grand-tour 18/18, missing-modules 41, CI **453/0**, `npm run check` + `npm run lint:coverage` PASS.

### Changed - Registry decision: WIRED WIDER (agent-registry persistence + trust feed)

The registry absorbs config-adjacent "who is who" duty for real. Three wiring gaps closed in `lib/registry.js`:

- **Persistent** — the agent book hydrates from `models/private/<brain>/state/agent-registry.json` on first touch and writes through on every mutation via the shared `lib/state-store.js` (arch-A rules, WAL included) — same pattern as node-registry (pass 36) and trust (pass 172). Registered agents survive restarts; the state file is brain-scoped by construction. The tree-tier mirror rides `persistMerged` so the root hash is available for integrity checks.
- **Trust feed** — a successful registration now writes ONE positive cooperation record into trust's persisted ledger ("registered in agent registry"), so the address book and the trust ledger agree; the quarantine gate stays the deny path (pinned: quarantined → refused).
- **`registerBrainAgent` wired** — the pass-old `_brainRegistries` dead store (pushed to, never read, never persisted, zero callers) is retired; both `getBrainRegistry()`/`registerBrainAgent()` delegate to the real persistent singleton. `gatherState/restoreState` (horcrux backup surface, consumed by transform.js) now carry the real book and round-trip.
- Pin suite: `test/agent-registry.test.js` (11 pins — persist, trust feed, tree root, registerBrainAgent delegation, gather/restore round-trip, quarantine gate, seed baseline).

### Fixed - Config-doc honesty: settings.ini/mood.ini fiction retired (item-1 closeout)

The config-canonicalization sweep found two orphan template files with NOTHING reading them, while the docs kept instructing users to configure them:

- **`settings.example.ini` / `mood.example.ini`: zero runtime readers.** Grep across `lib/` and `bin/` proves neither `settings.ini` nor `mood.ini` (nor `REHYDRATE_MAX_SIZE`/`RAG_LIMIT_MAX`/ `COMPRESSION_THRESHOLD`) is read by any module. The only runtime-read `.ini` is `config.ini` (bin/sync.js parses GITHUB_REPO/GITHUB_BRANCH; bin/health.js checks it exists; lib/config.js's file peer is `vant.config.js`).
- **Docs reconciled to the truth:** `docs/reference/config.md` now labels both sections with passing notes ("documentation-only, no reader — configure via brain config / VANT_* env instead") and the Example Files table says which .ini files actually load. `docs/memory/search.md`'s rehydration table is likewise marked spec-only (no consumer yet). Template files stay at the root (they are intent/spec records and the format.js `.ini` parser pins test against them) — nothing was deleted.
- The config-precedence contract stands unchanged as landed in pass 188: runtime flags → brain config.json → global (env + vant.config.js) → built-in defaults; secrets through `lib/secret.js` (the one secrets door; env tolerated but not encouraged).

## [0.8.6] - 2026-08-29 - Axolotl "Nuclear Breaking" Refactor

> Branch `axolotl` — multibrain + dead-code bloat removal. Pinned at
> 0.8.6 (no version bump). 5 b-T commits (4ae316b → 9a2583b) + T15 fix
> (81ddedc). **No backward-compat shims, no test-only public APIs, no
> stubs.** Breaking changes are packed in now.

### Refactor - Multi-Brain (T1–T4)

- `pipeline.run` now caches module resolution and supports `async` execution with an options bag.
- "Secured" variants of the brain surface are exported for callers that need the locked-down VAF → QoS → Escrow chain.
- A second private brain ("axolotl") is loaded alongside the public template so multibrain callers can switch contexts.

### Refactor - Dead-Code Bloat Removal (T10b–T14b-r1, 5 commits)

The b-T round removed 30+ aliases, singletons, and legacy exports that accumulated during the v0.7.x → v0.8.x transition. Each removal is a hard break — callers must migrate to the canonical name.

| Removed | Use instead |
|---------|-------------|
| `lib/storage.js` `exists` | `has` |
| `lib/brain.js` `loadBrain`, `brainList` | `loadCorpus()` + per-name `read()` |
| `lib/shell.js`, `lib/search.js`, `lib/qos.js` dead-code compat exports | direct API only |
| `lib/cache.js` `defaultCache` singleton | `new Cache()` — consumers own their instance |
| `lib/config.js` `setFlag` | `set` |
| `lib/event.js` `EventBus`, `SimpleEventEmitter` | `EventEmitter` |
| `lib/api.js` `get mode()` | read-only property, no getter |
| `lib/vant.js` `Runtime` legacy class | top-level lazy getters |
| `lib/compute.js` `eval` | `evaluate` |

### Test - Stale Test Fixes (T15, 1 commit)

T15 swept all 110 test files and fixed 24 of the 35 pre-existing failures that the b-T round exposed. The remaining 11 failures (embed: 9, test-escrow: 4) predate the axolotl work and are deferred.

| Test file | Before | After | Net |
|-----------|--------|-------|-----|
| `test-integrations.js` | 10 fail | 0 fail | -10 |
| `test-vant.js` | 7 fail | 0 fail | -7 |
| `test-sandbox.js` | 3 fail | 0 fail (+4 new) | -3 |
| `test-compute.js` | 1 fail | 0 fail | -1 |
| `test-modules.js` | 1 fail | 0 fail | -1 |
| `test-trifecta.js` | broken import | deleted | -1 file |
| **Total** | **35 fail** | **11 fail** | **-24** |

Net test count: 1451 → 1478 passing (+27).

### Migration

See `labs/archives/docs/MIGRATING-0.8.6.md` for the cookbook (per-removed-API recipe with before/after snippets; archived there once brain-layout migration went automatic on `vant start`).

### Known Issues

- `test/embed.test.js` (9 fails): asserts an embedding abstraction (setEmbedder/getEmbedder/listEmbedders/embedStack/embedBatchStack) that was never implemented in `lib/embed.js`. Pre-existing.
- `test/test-escrow.js` (4 fails): canSpend/recordSpend/agent isolation/quota check. Likely related to the v0.7.x budget subsystem changes. Pre-existing.

Both files are deferred — not in the b-T scope.

## [0.8.6] - Future

### Added - Durable Docs-Coverage Gates: MCP 300/300 + CLI 122 (pass 192)

The pass-191 coverage crosschecks were one-off node snippets. Now durable gates in `scripts/`, wired as `npm run lint:coverage` (both PASS):

- **`scripts/check-mcp-coverage.js`** — every tool registered in `lib/mcp.js` must be mentioned in `docs/reference/mcp-tools.md` (word-boundary match so a similar name cannot cover a sibling) or explicitly dispositioned in the script's dispositions table (currently none — the catalog documents all 300). FAIL lists the missing tools inline with the fix instruction.
- **`scripts/check-cli-coverage.js`** — every `bin/*.js` must be documented in `docs/reference/cli.md` (accepts `vant <name>` rows, `bin/<name>.js` path mentions, or an explicit disposition). Initial run caught 5 real gaps: agent-spawner, bot, branch-manager, hybrid-sync, test-all were only referenced under their ROUTED names (vant spawn/telegram/hybrid/branch) or not at all. cli.md rows now name both the routed command AND the underlying bin; test-all got its table row. Dispositions: the dispatcher itself (vant), the reference- text bin (cli-standard), and the internal CI helpers (test-core, summary). Final tally: **117 documented + 5 dispositioned = 122**.
- Why "mentioned" (word match) is the right contract: the shape of a doc entry legitimately varies (param table row / code example / prose reference). The gate guarantees the question cannot regress - no registered tool or shipped bin can be absent from its reference page. Lying-while-mentioning is the fiction gates' job (check-fiction-signatures + spot-firing, both green).
- Verified: `npm run lint:coverage` PASS; all four doc gates re-run PASS; CI 453/0.

### Added - Docs Pass: Full MCP Catalog + CLI Coverage Closeout (docs pass 191)

- **MCP docs brought up to the CLI doc's standard.** Two MCP docs existed; the reference (`docs/reference/mcp-tools.md`, the catalog) and the runtime page (`docs/runtime/mcp.md`, how to connect). Both had fiction:
  - **reference:** covered ~60 of 300 tools. Now **300/300 coverage** — verified programmatically against the live registry (`mcp.methods`): prose + examples for the high-value groups (brain family, islands, configs, citations, compute, memory, geometry, boot, branches, agents, events, embed, network, remote, context, cron, recursion, lineage), complete param tables (required-first, copied from the registered inputSchema') for every remaining domain, and a "Remaining Tools" crosscheck table so nothing can silently drop out again. Return-shape conventions documented (typed not-blessed failures, verified-beats-declared RLS).
  - **runtime:** its "tool reference" tables were a stale fiction (`vant_stego_encode` params `text/input` vs the real `image/message/output`; `vant_audit_log` params `action/details`; res_track `id/outcome`; a 15-row error-code table whose codes are invented vs the real lib/error.js catalog). Deduplicated to the reference page: the core-9 table + a small sample table (kept true)
    + the real error contract (typed not-blessed results), with a link to the full catalog. Setup/connect/TLS/stdio sections were already real and stay.
- **CLI doc closeout** (`docs/reference/cli.md`): the 15 bins without a single mention triaged — real CLIs added to Ecosystem (events, qos, rate, nature, rules, mesh-status, islands-boot, connector, nodes), agent-spawner reflected as `vant spawn`, internal helpers (test-core/ cli-standard reference doc) left with notes. Fiction fixed in place: the theme section now shows the REAL verbs (show/status/set — the old list/apply/create recipe was fiction since the pass-188 rescope) and the passage had `vant consensus` duplicated 3× — now 1.
- Executable verification: doc examples spot-fired through `mcp.execute` (vant_help, vant_search_hybrid, vant_lock status, habitat_verifyToken honest-miss, config_get) — all OK. Doc gates: frontmatter PASS (119 pages), fiction-signatures PASS (909 files), docs-links PASS (119 files).

### Fixed - MCP Fiction Audit: canned tools routed to their real libs (pass 190)

- **The walk.** All 299 hand-registered MCP tools swept for handlers that return canned values instead of calling their lib (the pass-95/96 audits had already fixed config/audit/succession; this pass continues the same policy). Fiction found and fixed, each verified live through `mcp.execute`:
  - **vant_stego_encode / _decode** — `{status:'encoded'}` / `{message:''}` without touching anything. Now route through the REAL suite-pinned stego engine (`lib/stego.js`): encode(message, image, output[, password]), decode(image[, password]) — VAF path checks + password stay the lib's job; failures surface typed (`{encoded:false, error, code}`), never a silent bless.
  - **vant_resolution_track** — accepted (id, outcome) and returned `{status:'tracked'}`. Reshaped to the ledger's real record (`resolution.logDelta(file, change)`) + new `vant_resolution_list` over `getDeltas`.
  - **lib/resolution.js `logDelta` never PERSISTED** (MCP audit-caught lib bug): it mutated an in-memory copy and returned — every restart dropped the whole delta history, so all track-decision callers were writing to /dev/null. Now saves the same way the other ledger writers (addResolution/evictExpired) do; write failures return typed. Proven with a fresh-process read-back.
  - **vant_citations_list / _add / _format** — list called a method that doesn't exist (`listSources`, so it always returned []), add returned `{added:true}` writing nothing, format ignored the lib's context rule. All through the real module: getAll / addSource (merge-under-lock, lock failure = honest added:false) / verify + formatCitation.
  - **stream_watch** — returned `{watching}` for a callback-based lib API a one-shot MCP call cannot hold (a noop registration would have been another lie). Now reports the watchers state and the honest constraint with a pointer to event_tail / event_sink_enable.
  - **qos_withTimeout** — claimed 'Execute with timeout' and returned `{allowed:true}`; the real `qos.withTimeout(promise, ms)` races a PROMISE an MCP call cannot ship. Now tells the truth (enforcing:false + constraint + pointer to the real concurrency gate, qos_canProceed).
- **Handler-shape scan:** the remaining 134 auto-flagged handlers were triaged by eye — all are param-shaping wrappers over real lib calls (require/`_module.` present); no further canned bodies.
- **docs/reference/mcp-tools.md** updated: resolution_track's real params (file/change), stego's real params (image/message/output/password) + honest-failure shape, and a new citations tools section.
- Verified: mcp.test 6/6, mcp-schema 13/13, resolution 12/12, test-mcp green, CI **453/0**; fixed tools exercised via `mcp.execute` (citation add→list→format hit+miss, resolution track→list fresh-process persist proof, stego decode missing-file typed error).

### Fixed - CLI Walk: bin/nodes, registry, network, connector, cache + backup/brain stubs (pass 189)

- **The walk.** All 122 `bin/` CLIs swept for verbs that print canned strings or call their lib with the wrong shape. Six more CLIs had real gaps:
  - **bin/nodes.js** — `discover/ping/info/register` were pure canned strings; `metrics` read fields that don't exist (stats.count/active vs the real total/alive/joining/dead). All verbs now run the real node-registry lib (refresh-first list, heartbeat-ping, JSON info, real register with --id/--host/--port, both stats verbs). Verified live: register → info → ping → metrics → cleanup.
  - **bin/registry.js** — called the lib with wrong shapes (`register(key,value)` / awaited Map getters). Rewired to the real AGENT registry: register({name,type}) trust-gated, get/remove by name, count/summary real. Verified live (4 known agents + register/remove).
  - **bin/network.js** — `connect/disconnect` were strings for a P2P fantasy (this lib is fetch/whitelist/latency); `ping` printed and did nothing. Now: `ping <url>` runs the REAL measureLatency (whitelist-gated), `status` prints the flag view instantly (a 5s live probe raced the CI smoke watchdog in the first cut — the probe is its own `probe` verb, `latency`/`domains` expose the recorded stats). Fantasy peer verbs retired with a pointer to vant nodes / crew-bus.
  - **bin/connector.js** — fake catalog (elasticsearch/postgresql/redis/ slack/github — none exist); `connect` did nothing. Now lists exactly what getConnector() supports (pinecone|qdrant|weaviate), `status` instantiates + describes, `connect` runs the real async connect(), `disconnect` runs close(), `configs` prints per-brain connector configs. Unknown types exit 1.
  - **bin/cache.js** — the 0.8.6 T13b removal of the `defaultCache` singleton left the CLI calling `cache.get/set/clear` on a module that exports only the Cache class (broken since 0.8.6 in disguise). Fixes: one Cache per process, real stats(), and the compress/decompress pair now base64-round-trips (compress() returns a raw gzip Buffer — the old print made decompress impossible). Verified: set/get, stats, gzip round-trip.
  - **bin/backup.js `schedule`** — the pass-23 silent stub printed a cron recipe, but lib/backup.js GAINED a real BackupScheduler since (registers daily/weekly jobs with lib/cron.js + a nature entropy trigger). The verb drove it for the first time: start (with the process held open to run the jobs), stop, and a real status (jobs defined vs registered in this process).
  - **bin/brain.js `geo search`** — printed '(search not implemented)' while geoList() already returned the barcodes; now a real substring filter with hit counts (misses exit 1).
- **Julia live-fire verdict (the tracked "skipped" test):** the test is already honest — it self-skips with the reason when julia is not on PATH (exit 0; CI and foreign machines without the language are a supported configuration), and the wire contract it exercises live is pinned protocol-level in test/sidecar.test.js (8/8 green without julia). Nothing to fix in the test; CI's "1 skipped" isn't even this test — it is smoke:clean refusing a write under deny-by-default (a skip by design). Recorded so the number stops raising eyebrows.
- Sweep confirmed clean: no "not wired yet", "placeholder", "coming soon", or "not implemented" strings remain in bin/ outside documented behavior notes. Verified: node test/ci.js **453 passed, 0 failed** (the smoke failing cut was reverted by making status instant); direct live-fires green on all rewired CLIs.

### Fixed + Added - Placeholder CLI Verbs Wired + Config-Precedence Docs (pass 188)

- **Placeholder CLI verbs wired to their real libs.** Four verbs printed canned strings while their lib sat fully functional behind them:
  - `vant citations search` — matches commit hash OR context text (case-insensitive) through `lib/citations.js`; miss exits 1.
  - `vant citations export` — prints the citation file as JSON (version/exported/count/sources) via the gated `getAll()`.
  - `vant node-registry list|register|unregister|status` — all four route through `lib/node-registry.js` (the consensus vote-verification anchor): list refreshes + adopts peer processes' registrations; register honors `--id/--name/--host/--port` (quarantine gate failures exit 1); unregister tombstones (never re-hydrated); status prints getStats() counts + the state-spine tree root.
  - `vant theme` — the real lib is the CLI/MCP rendering surface, not a theme picker; verbs re-scoped to `show | status | set` (renders the live surface, prints per-brain theme configs on the stack, sets the current brain's config). The old fantasy verbs (list/apply/ create/preview/import) are gone.
  - `bin/auth.js` left alone — its fresh-process null bug was the pass-186 config getter fix; no placeholder verbs inside.
- **WHY they were placeholders:** each CLI was authored against a lib surface that either didn't exist at the time (citations search/export), or whose real shape was discovered only later (theme is a renderer, not skins; node-registry became the protocol anchor post-pass-36) — the CLIs were never revisited when the libs grew up.
- **Config-precedence docs landed** at the top of `docs/reference/config.md`: the four surfaces (runtime flags → brain config → global config → built-in defaults) with lifetimes, setters, and the `config.get()` resolution ladder as implemented; `ENV_REGISTRY` positioned as an inventory, not the rule.
- **`getStorage('repos')` ReferenceError fixed (CI-caught).** The Wave-D split renamed the binding to `ReposStorageImpl` but the 'repos' factory case still referenced the old bare name — bin/repos.js crashed on every invocation. Caught by `test/ci.js`'s smoke:repos; suite now 453/0.
- Verified: `node test/ci.js` **453 passed, 0 failed** (was 452/1); storage.test 40/40 re-run; all wired verbs exercised live (add→search→export round-trip, register→list→status→unregister tombstone, theme show/status/set).

### Added - State-Spine Documentation + Last steveframe Typo (docs pass 187)

- **New page: [docs/memory/state-spine.md](docs/memory/state-spine.md).** The `lib/state/` system from the WIRING passes (canonical #146, tree #145/147/148, seeds #158, spine #165, cellstore #150, anchor #152, checkpoint #151, hotset #153, brain-verify #166) had a ledger and test pins but NO user-facing doc. The page covers the one-paragraph mental model, the building blocks table, the two tiers (plain-JSON file tier with WAL + fail-closed locks, and the opt-in tree tier with rootHash + anchoring), full usage examples (hydrate/persist/persistMerged, StateTree mirror + diff + snapshot, SeedChain, AddressingSpine, the #150 rebate honesty primitive), equivalent CLI/API surfaces, and the design laws (typed absence, determinism, tamper detection, structural dedup, caches never lie).
- **Crosslinked into existing docs:** memory index (specialist-formats table), storage reference (pass-181 split + the StateStorage-vs-state-spine disambiguation), the architecture map (state-store.js / state/tree.js rows), and the operations storage page's Related list.
- **Last live `steveframe` typo fixed:** ROADMAP.md's horcrux-sharing todo pointed at `steveframe.creadev.org` — now `stegoframe`. Remaining mentions of `steveframe` in the repo are only fix-documentation (CHANGELOG, the pass- 186 test pin comment, WIRING ledger).
- Doc gates re-run green: frontmatter (now 119 pages) + fiction-signature scan.

### Fixed - Config Rogue Cleanup + Registry Completion (pass 186)

- **Duplicate `msg:` object key retired.** `config.load()` defined `msg:` twice — once for the encryption defaults, once for the publish-depth cap — and last-object-key-wins silently killed `msg.encrypted` / `msg.autoEncrypt`. One merged `msg` object now carries all three. (Grep-proved: the new merged shape is what `getAll()` returns.)
- **`steveframe` → `stegoframe` typo fixed.** The `_config` key was misspelled while `getStegoframe()` read the correct spelling — the getter returned `{url:null, version:null}` forever. The template URL is reachable again.
- **Stale getters wired through `load()`.** `getGithub()` and `getStegoframe()` read `_config` directly — null on any fresh caller that hadn't warmed the cache (bin/auth.js' session check was one). Both route through `load()` now.
- **`cfR2Bucket()` zombie removed.** Zero consumers (grep-proved + the neighboring comment said Cloudflare config was deleted in 0.8.6 — this getter outlived the feature).
- **ENV_REGISTRY Wave-B completion: 24 → 43 entries.** The 19 vars that `load()`/module getters already consumed but the registry omitted (VANT_MSG_*, VANT_PRUNE_*, VANT_CLEAN_*, VANT_STORAGE_PATH, VANT_SYNC_INTERVAL, VANT_BRAIN_PASSWORD_TIMEOUT, VANT_ESCROW_DEFAULT_BUDGET, VANT_AGENT_ID, VANT_QOS_MAX_PER_MINUTE/ PER_HOUR, VANT_WAL_ENABLED) are registered — `vant config list env` inventory is truthful. Per-domain `VANT_*` families (spine seeds, genesis mesh, sudo, s3 REMOTE_*) stay out with an explicit note: their domain modules are the reader of record.
- Pinned by `test/config-registry.test.js` (31 pins now, 8 new). Suites green: config 20, config-persistence 13, agents 17, agents-split 23.

### Added - Geometry Precision Wiring + Shim Retirement (pass 185)

- **Legacy `Math.imul` lattice shim retired.** `lib/geometry/lattice-keys.js` no longer carries the raw imul chain or `LATTICE_MULTIPLIER` — grep-proved zero live consumers (the fragmenter's `deriveLatticeKeys` delegates to the #155 sha256 PRF; the GitHub adapter rides the fragmenter). One derivation chain in the repo, completely now.
- **`lib/geometry/precision.js` (#157) is WIRED.** Quasicrystal store now quantizes the address-bearing metadata (position triple, theta/phi/depth) through the #157 deterministic quantizer (grid 1e-9): stored records carry EXACT integer grid values, so cross-engine last-ulp drift (the sidecar future) can never become two different cells, and re-derivation is byte- stable. Round-trip honesty unaffected.
- **Real engine-parity leg.** `quasicrystal.engineParity()` runs the SAME golden-angle rotation through two algebraically distinct evaluation orders (direct libm coefficients vs an angle-sum double-rotation path) and reports quantized mismatches — both agree at grid 1e-9; a genuinely different rotation IS caught (sensitivity pinned). julia-optional live policy unchanged (the wire stays tested separately).
- Pinned by `test/geometry-parity.test.js` (8 pins); suites green: geometry-engine, connector, engine-parity-spine 70, hash-canon 29, sidecar 8.
- **`lib/geometry/fold.js` (#154) stays a tested primitive** — the facet storage layout is now a design sketch (labs/SKETCH-facet-layout.md: compat read, refusal contract, /world space consumer) with implementation deferred until a real consumer exists.

### Added - Wiring Candidates Landed (pass 184 — hotset, universeSeed, transport verify)

- **HotSet (#153) backs the state spine's tree-read hot path.** `stateStore.treeFor()` re-parses a state file on every call — and `verifyStateRoot` + health's integrity pass re-call it for the same few files. `lib/state-store.js` now backs `treeFor` with a bounded `HotSet` (cap 64 — the ORPHAN #153 gets its first consumer) keyed by a CORRECTNESS fingerprint (`stateFile:mtime:size`
  + raw content): repeated reads of an UNCHANGED file reuse the parsed payload; any disk change — including external tamper — changes the fingerprint → miss → fresh honest read. Hot-set eviction touches only the cache (never durability, #153's own law). Metrics: `stateStore.treeHot.metrics()`.
- **`universeSeed` got its first WRITER (#158).** Genesis's `_writeTopology` (all four ceremony legs) now persists the per-brain config `universeSeed` override — derived from the SAME `resolveUniverse()` resolution the spine's SeedChain uses, never clobbering an existing pin, never overriding an explicit `VANT_UNIVERSE_SEED` env. The read path existed since pass 171; the durable override is now real for mesh installs.
- **Transport verify adoption (Wave F §7, wave 2).** `lib/sync.js` gains `verifyProvider(name)` / `verifyAllProviders()` — the GitProvider stack's explicit honest verify: reachable repo + branch probe + corpus snapshot; unreachable/not-found report `verified:false`, never silently blessed (the Wave F rule applied to the sync stacks). `lib/agora-sync.js`'s state keeper stamps its reply with the OWNER's locally re-derived `tallyHash`; the asker verifies its own post-merge re-tally against it — a forged or stale stamp is REPORTED (`verify.verified:false`), never blessed, and adopted ballots still survive on their own merge gates. Backward compatible: a reply without `tallyHash` → `verify:null`.
- Pinned by `test/wiring-184.test.js` (10 pins): hot cache hit + identical root, tamper-detection (no stale blessing), hydrate unaffected, typed absence; writer precedence + never-clobber + config↔explicit universe round-trip; provider verify honest matrix through the test-DI seam; agora stamp agree + forged-disagree legs. 14 consumer suites re-run green (state tiers, sync trio, consensus, spine parity, remote-transport).

### Added - RemoteTransport Seam (pass 183, prd-canonicalization Wave F)
- The five "send state elsewhere" stacks (sync, org-sync, agora-sync, mirror, connectors/s3) carried private auth lookup, retry classification, and verify steps. New `lib/remote-transport.js` is the shared seam, built from the git-connector argv-array hardening (the security template generalized):
  - `RemoteTransport` interface: `auth()` (the ONE credential door — tokens live in the closure, never instance fields), `push()`, `pull()`, `verify()`, plus the shared `_run()` ceremony (once-per- call auth, classify, exponential backoff from the GitProvider semantics).
  - Shared validators (`refLike`/`secretLike`/`payloadLike`) — the `_gitRef` fail-closed pattern made requirable.
  - Shared `classifyError`: only VantError's retryable flag is trusted for classified errors; message-string matching only as the non-VantError fallback; attempts beyond the ladder are a caller bug and return non-retryable (never an invented delay).
  - Base `verify()` returns false (honest: "not verified"), never a silent bless; unimplemented `push/pull/auth` throw loudly.
- First adopter: `lib/connectors/s3.js` gains `S3Transport` — SigV4 signing under the shared ceremony; `createClient` stays unchanged. Further stacks adopt per-stack (org-sync/agora-sync already align on the shared `classifyError` semantics through GitProvider).
- Pinned by `test/remote-transport.test.js` (23 pins): validators block traversal/absolute/space/dash/empty/non-string/too-long; ceremony (transient retries, auth-once, no backoff burn on hard fails, attempts-override, exhausted-throw); verify honesty; s3 adopter shape + secret-not-on-instance; describe() leaks no secrets. 10 consumer suites re-run green.

### Added - Messaging Trio Charters + Shared Envelope (pass 182, prd-canonicalization Wave E)
- The charter is law (labs/prd-canonicalization.md §6): **msg.js owns conversations** (persisted transcripts + in-process channel pub/sub), **stream.js owns the work queue** (durable rows, lease, escrow-gated), **crew-bus.js owns peer transport** (HMAC-signed HTTP, version + scope gates). Overlaps are banned — no dual-ownership channels; a record goes to msg OR stream, never both-as-truth; only crew-bus leaves the process.
- New `lib/messaging.js`: the ONE shared envelope — crew-bus's wire shape `{event:'crew.<type>', from, type, payload, ts, nonce, v:{major,minor}}` — now requirable without the network stack: `makeEnvelope/validateEnvelope/versionGate/signEnvelope/ verifyEnvelope/setReceiverVersion`. Crew-bus delegates `_validVersion` and `_setReceiverVersion` to it (single home; the pass-61 staging seam byte-identical; the unstamped-v1.0 sender tolerance preserved). Gate detail: a well-shaped `{major:0,x}` remains shape-valid but reports `past-major` (loud refuse) — matching the pass-61 receiver contract, while staging still throws on major<1.
- Pinned by `test/messaging-envelope.test.js` (32 pins): shape contract, version-gate matrix (garbage/unstamped/both-major- directions/minor-additive), sign/verify vs Encrypt on the same bytes, crew-bus parity (staging moves one object both layers read), and integration legs — a msg conversation snapshot and a stream work row both ride the envelope and round-trip with **zero semantic loss** (task object survives verbatim; the snapshot still merges).
- Consumer suites re-run green: crew-bus 20, stream, agents, forum, webhooks, msg, msg-sync 9, forum-msg-escrow, node-crew 9, grand-tour 18.

### Refactored - storage.js Split (pass 181, prd-canonicalization Wave D)
- The 2,391-line, 8-class monolith `lib/storage.js` is split into `lib/storage/` per-class files (`file`, `brain`, `vector`, `state`, `config`, `schema`, `island`, `remote`) with the security plumbing (sandbox/VAF/gates, metrics, events, WAL wiring, atomic write) single-sourced in `lib/storage/shared.js`.
- **`lib/storage.js` REMAINS THE IMPORT SURFACE** as the factory facade (2,391 → 275 lines): every existing `require('./storage')` consumer keeps its exact shape — `get(type)`, safe-by-default shortcuts (read/write/delete/has/list), the 0.8.6 raw bypass, used classes, `Wal`, `atomicWrite`/`atomicWriteFile`, metrics, multibrain stack helpers. **Zero consumer churn.**
- Ownership matrix landed in `labs/prd-canonicalization.md` appendix (every data kind → canonical store → backup/WAL/mirror/API).
- Structural gate updated for the split: the atomic-writes structural pin now whitelists the relocated single temp-writer in `lib/storage/shared.js` (the same one write, new canonical home).
- Suites green: storage 40, brain-strict 14, remote 13, storage-metrics 8, storage-mirror 10, wal 14, state-persistence 8, atomic-writes 13, grand-tour 18, missing-modules 41, canvas, test-storage 14.

### Refactored - One Hashing Module (pass 180, prd-canonicalization Wave C)
- New canonical surface `lib/hash.js`: `sha256(input)` (one-shot hex), `sha256H()` (incremental `Hasher` with the exact update()/digest() shape the migrated call sites used), `crc32(buf)` (unsigned, via core `zlib.crc32` — the stego PNG checksum's core call, made importable), `canonicalBytes(value)` (the #146 state/canonical encoder), `hash()` and default `hmac()`. No new algorithms — delegates to core crypto/zlib.
- Every direct `crypto.createHash('sha256')` call site in `lib/` now routes through it: audit (entry chain), wal (blob spam digests), vaf (hashIP), encrypt (sha256 + hybridRandom seed mix), s3 connector (SigV4 hex), habitat (token hash), storage (_hashToVector), and the full state/geometry spine (tree roots/scopes/snapshots, canonical, checkpoint ids, seeds universe/scope/int/child, spine cellAddress, raid shardHash, lattice-keys). Digests are **byte-identical** to the outgoing impls (same `update()` call shape preserved by the Hasher shim) — pinned, not assumed.
- Pinned by `test/hash-canon.test.js` (29 pins): byte-identity vectors vs direct crypto, `hash() === canonical.hash()`, golden vectors for the migrated contracts, `crc32 === zlib.crc32`, a fail-closed non-Buffer rejection, and a **grep gate** proving no lib module calls `crypto.createHash('sha256')` outside `lib/hash.js`.
- Migrated suites re-run green: audit, wal, state-wiring, engine-parity-spine, backbone, encrypt, vaf, geometry-engine, habitat-token, mesh-status, stego ×2, state-persistence.

### Added - Event Bus Observability + Wiring (pass 179, prd-canonicalization Wave A)
- The shared bus emitted 266 distinct event names with only 8 heard anywhere. New: opt-in JSONL session sink in `lib/event.js` (`event.sinkEnable/Tail/Stats`, OFF by default, ring-bounded, never breaks emission), `vant events` CLI (tail/enable/disable/stats, cross-process read of the most recent session), and MCP tools `event_tail` / `event_sink_enable` / `event_sink_stats`.
- `lib/event-wiring.js` (wired at boot): security denials (`vaf:blocked`, `rls:denied`, `trust:blocked`, `market:blocked`), `storage:error`, stego and secret lifecycle events → the hash-chained audit ledger (audit.log — the warn/info/error family is console-only); `sync:push/pull:failed` → surfaced in `vant health` as the `sync` check. Pinned by `test/event-observability.test.js` (40 pins).
- FIXED (pre-existing): `lib/health.js runChecks()` crashed on every call with `ReferenceError: _checkRead` (the sandbox read gate helper was removed in an earlier refactor; the call site survived). Restored with the stego/sandbox `_checkRead` shape.

### Added - Config Env Registry (pass 179, Wave B)
- `lib/config.js` now owns a 24-entry `ENV_REGISTRY` of every `VANT_*` env var the codebase consumes (server/mcp/webhook/health/runtime), with `envRegistry()`, `listEnvConfig({maskSecrets,includeUnset})` (typed coercion, masked secrets), and `unknownEnvVars()` (typo scan). `vant config list env` prints the resolved registry view.
- Straggler modules migrated off direct `process.env` reads: webhooks (port/bind/secret/url), health (port), via new config getters `webhookPort/Bind/Secret/Url`, `healthPort/Bind`, `agentsMax`. Health gains the `config-env` check flagging set VANT_* vars the registry does not know. Pinned by `test/config-registry.test.js` (23 pins).

### Fixed - Cross-Brain Privilege Leak via Boot Hydrate (axolotl pass 123)
- Boot's persisted operator-capability hydrate resolved the brain via `brain.getCurrentBrain()`, which ignores `VANT_BRAIN` — a VANT_BRAIN-scoped process hydrated the DEFAULT brain's caps (cross-brain privilege leak; surfaced in CI as a deny-by-default false negative). Hydrate now uses `config.currentBrainName()` (state-store semantics: VANT_BRAIN wins), matching where `vant org grant` and `config set` persist.
- Bare `vant org` defaulted to the `grant` subcommand — any side-effect-free invocation (including `test/ci.js`'s bin smoke) silently PERSISTED operator capabilities into the active brain. Default is now read-only `status`; granting is explicit. Pinned by `test/operator-caps.test.js` (10 gates: leak pin + bare-org read-only pin).

### Added - Brain Layout Migration (merge-safety, axolotl)
- `vant migrate` (lib/migrations.js, layout v3): imports pre-multibrain (old single-brain) layouts into `models/{public,private}/<name>/` and synthesizes the brain stack — old-style user brains stay readable after the axolotl merge. `vant start` auto-runs it; `--no-migrate` opts out.
- `--brain-name <name>` names BOTH imported scopes (default `vant`); hostile/invalid names fall back to the default (never a path).
- Detection is content-based and conservative; idempotent; failed imports withhold the v3 marker so the next start retries (exit 1 + warning).
- Alert surfaces: start banner (real imports only), `vant health`, `vant migrate --status`, MCP `brain_migration_status`.

### Fixed - Security & Robustness (axolotl QC waves)
- Git CLI injection closed across `lib/branch.js` and all four git connectors (github/gitlab/bitbucket/selfhosted): git ops are now argv-array only (no shell); hostile refs rejected via `_gitRef`. Pinned by `test/git-injection.test.js`.
- `lib/branch.js` crashed with `audit is not defined` on every CLI-path commit/checkout/merge (audit was called, never required).
- Commit messages are arbitrary text again: strict content patterns no longer reject quotes/backticks (argv-array made them inert).
- Migration import is existing-wins (never clobbers live multibrain files), skips symlinks, and one refused file can't abort an import.
- Brain circuit breaker (BRAIN_CIRCUIT_OPEN) on repeated load failures.

### Evolution - Temporal Learning System
- Session tracking: changes, insights per session
- Auto-start/end sessions
- Brain load tracking → attention boosting
- Memory integration: sessions persist for semantic search
- Islands integration: lazy-load evolution data
- MCP tools: brain_evolution_start, brain_evolution_end, brain_evolution_insight, brain_evolution_history, brain_evolution_status
- Dream integration: evolution insights consolidate to learnings

### Multi-Brain Architecture v0.9.0
- Stack-based multi-brain loading (pushBrain, popBrain, getStack)
- Brain switching (currentBrain, switchBrain)
- Brain modes: silo, shared, governance
- Brain types: public, private
- State persistence: stack saves to models/state.json

### Architecture - Areas to Address

> Architectural improvements identified for future versions.

#### Config Consolidation
- Current state: Fragmented config across multiple files
  - `lib/config.js` - Runtime config (env vars)
  - `settings.ini` - User personality/preferences
  - `settings.example.ini` - User settings template
  - `config.example.ini` - System config template
  - `models/private/_config.json` - Brain registry (new)
- Issue: No single source of truth for configuration
- Task: Unify into layered config system
  - Layer 1: Runtime defaults (lib/config.js)
  - Layer 2: System config (settings.ini)
  - Layer 3: User preferences (settings.ini)
  - Layer 4: Runtime overrides (env vars)
- Benefit: Easier to understand, configure, migrate

#### Boot Flow Modularization
- Current state: lib/boot.js loads layers sequentially
  - sudo → sandbox → qos → escrow → lock → audit → brain → islands
- Issue: Rigid order, hard to customize, hard to add new layers
- Task: Make boot more modular
  - Configurable boot order via config
  - Plugin hooks for boot stages
  - Conditional layer loading
  - Clear dependency chain
- Benefit: More flexible, easier to extend, better debugging

#### Plugin/Extension System
- Current state: No formal plugin system
- Vision: Runtime-extensible Vant
  - Plugins register via standard interface
  - Plugin can add: handlers, islands, tools, routes
  - Plugin lifecycle: init → register → start → stop
  - Plugin discovery: file-based or registry
- Tasks:
  - Define plugin interface (register, config, lifecycle)
  - Plugin loader in lib/boot.js
  - Plugin registry (which plugins active)
  - Sandboxed plugin execution
- Benefit: Ecosystem of shareable extensions

---

## [0.8.6] - 2026-06-30

### Feature - Headless Mode (v0.8.6 SCOPE)

> Cloudflare headless mode for agent canvas. MCP→API unified abstraction.

- **API System** (2026-06-30)
  - EXISTS: lib/api.js - Unified CLI/MCP/headless interface (HAS AUTH)
  - EXISTS: lib/mcp.js - JSON-RPC server (158 tools!) - NOW HAS AUTH
  - EXISTS: lib/vant.js - Main runtime, lazy-loads mcp
  - EXISTS: Mode detection (cli/mcp/headless)
  - EXISTS: vant.startFull() - starts MCP server
  - EXISTS: vant.mcp.execute() / listTools()
  - ADDED: MCP↔VANT tool parity (vant.executeTool routes to MCP)
  - ADDED: Auth handler for MCP (config.mcpRequireKey gates access)
  - ADDED: vant.authenticate() - common auth for headless

- **Auth & Pipeline Fixes** (2026-06-30)
  - FIXED: mcpRequireKey now checks config flags before env var
  - FIXED: QoS and Escrow now registered with brain pipeline
  - FIXED: Added execute() to Escrow class for pipeline integration
  - FIXED: Added execute() to QoS module for pipeline integration
  - FIXED: CLI help shows correct VANT_MCP_REQUIRE_KEY env var

- **Architecture** (2026-06-30)
  - Entry: lib/vant.js - Main runtime, 30+ lazy getters
  - Security: lib/framework.js - VAF → QoS → Escrow chain
  - Lifecycle: lib/runop.js - start→run→stop state machine
  - Server: lib/server.js - HTTP/TLS with security chain
  - Search: lib/search.js - query → rerank → hydrate

- **Agent System** (2026-06-30)
  - Max 4 agents (you + 3 coworkers)
  - spawn(), delegate(), delegateAsync(), fork(), join()
  - lib/agents.js with sandbox protection

- **Messaging** (2026-06-30)
  - lib/msg.js - Conversations (with history), Channels (IPC), Encryption
  - lib/stream.js - enqueue(), poll(), complete(), lease()

- **Cloudflare Integration** (2026-06-30)
  - TODO: CF Functions folder location
  - TODO: lib/connectors/cloudflare.js integration
  - TODO: KV/R2/Workers adapters

- **Admin UI** (2026-06-30)
  - TODO: MCP tool exposure for brain CRUD
  - TODO: Geometry storage tools (barcodes)
  - TODO: Canvas/sharing tools

- **Index Engine** (Roadmap)
  - TODO: High-performance index for geometry/semantic/flat storage
  - TODO: Nature-inspired indexing (math constants, golden ratio patterns)
  - TODO: Unified index across brain types (private/public/gov)
  - TODO: Efficient recall and assimilation system

- **Config System Consolidation** (Roadmap)
  - DONE: Per-brain JSON config with global fallback (v0.8.6)
  - TODO: Additional config utilities per brain

> Original intent: VANT gates all endpoints as OS functions
> - vant.execute(tool, args) wraps all operations
> - Security chain: VAF → Sandbox → QoS → Auth → Escrow

## [0.8.6] - 2026-05-30

### Feature - AI-First Runtime Interoperability (v0.8.6)

- **Event Wiring** (2026-05-30)
  - ADDED: Events emitted by core vant.js operations
    - agent:initialized - on vant.init() complete
    - think:complete - on vant.think() with insights count
    - learn:saved - on vant.learn() with key/category
    - module:discovered - when registry builds with module count
    - act:executing/completed/failed/blocked - operation lifecycle
  - Event system available via lib/event.js

- **Auto-Islands** (2026-05-30)
  - ADDED: Auto-hydrate islands in vant.init()
    - Detects agent identity + role
    - Calls islands.findTriggers() for context
    - Auto-hydrates relevant islands

- **Security Chain** (2026-05-30)
  - ADDED: Full security chain in vant.act()
    - VAF validation (input schema checking)
    - QoS rate limiting (1000 ops/min per type)
    - Escrow quota check (budget enforcement)
    - Lock serialization (concurrent safety)
  - Previously only had lock + audit

- **Discovery Registry** (2026-05-30)
  - ADDED: vant.buildRegistry() - auto-scan lib/*.js
  - ADDED: vant.discover({ capability: 'security' }) - filter by capability
  - ADDED: vant.findByCapability('memory') - list by type
  - Maps 63 modules across 10 capabilities:
    - memory, search, agency, security, compute
    - network, events, scheduling, observability, config
  - Auto-emits module:discovered event

- **System Dashboard** (2026-05-30)
  - EXTENDED: system.status() now returns:
    - boot: layer initialization state
    - events: listener count, uptime
    - discovery: modules, capabilities, byCapability
    - services: compute, embed, storage... (unchanged)
  - ADDED: getLayerStatus(), isOperationAllowed() framework interface

- **User Extensibility** (2026-05-30)
  - 3 ways to extend without touching core:
    1. Add .js file to lib/ (auto-discovered)
    2. Add connector to lib/connectors/ (auto-loaded)
    3. Subscribe to event system (no file needed)
  - Hook into: agent:initialized, think:complete, learn:saved, act:*, module:*

- **Batch 2: Memory Trio Interoperability** (2026-05-30)
  - ADDED: storage.js events
    - storage:saved - when file written with category/key/size
    - storage:loaded - when file read with path
    - storage:deleted - when file removed
    - storage:miss - when get() returns null
    - storage:checked - when has() returns true
    - storage:error - on sandbox denials
  - ADDED: search.js events
    - results:found - when query returns hits
    - search:empty - when LTC missing
    - pipeline:executed - when rerank+compress completes
  - ADDED: cache.js events
    - cache:set/onRemove/hit/miss/expired/evicted/cleared
    - cache:flushing/flushed - DUALITY bridge events

- **Batch 3: Config Centralization** (2026-05-30)
  - ADDED: config:changed event
    - Emits on setFlag() when value actually changes
    - Includes oldValue and newValue for observers

- **Batch 4: Boot System Visibility** (2026-05-30)
  - ADDED: boot events
    - boot:starting - on init() start with taskId/scopes
    - layer:loaded - each layer init with order/count
    - boot:complete - full stack ready with layers/uptime
  - FIXED: escrow require path ('./lib/escrow' → './escrow')
  - ADDED: boot.getBootState() - state exposed to system.js
  - ADDED: boot → system.status().boot now shows full layers

- **Batch 5: Duality Bridge** (2026-05-30)
  - ADDED: cache.flush() - returns entries for persistence
    - Clears memory cache, returns [{key, value, timestamp}]
    - Emits cache:flushed with entry list
    - Enables temp ↔ persist tiering
  - Storage listeners can subscribe and persist flushed data

- **Batch 6: Heartbeat Systems** (2026-05-30)
  - ADDED: cron.js events
    - task:scheduled/running/completed/failed
    - job:started/completed/failed (JobWorker)
  - ADDED: metrics.js events
    - metric:milestone - every 100 increments
    - metric:spike - gauge changes >50%
  - ADDED: islands.js events
    - island:hydrated/dehydrated/hydrate:failed
  
- **Batch 7: Coordination Systems** (2026-05-30)
  - ADDED: consensus.js events
    - vote:cast/quorum/consensus
  - ADDED: network.js events
    - network:checking/online/offline
    - network:blocked (capability/domain)
    - network:cache:hit/miss
    - network:request:start/success/error/timeout
  - FIXED: network.js checkOnline() URL parsing bug

- **Batch 8: API & Integration** (2026-05-30)
  - ADDED: api.js events
    - api:executing/executed/auth:failed/error
  - ADDED: sync.js events
    - sync:push:starting/complete/failed
    - sync:pull:starting/success/failed
  - ADDED: audit.js events
    - audit:info/warn/error
    
- **Batch 9: Compute & Embed** (2026-05-30)
  - ADDED: compute.js events
    - compute:invoking/invoked
    - compute:eval:starting/complete
    - compute:run:starting/complete
  - ADDED: embed.js events
    - embed:generating/generated
    - embed:batch:starting/complete

- **Batch 10: Infrastructure** (2026-05-30)
  - ADDED: theme.js events
    - theme:apply
  - ADDED: escrow.js events
    - escrow:budget:check
    - escrow:spend:recorded
    - escrow:execute:before/check/after
  - ADDED: branch.js events
    - branch:checked-out
    - branch:committed
  - ADDED: lock.js events
    - lock:acquired
    - lock:released

- **Batch 11: Core Systems** (2026-05-30)
  - ADDED: brain.js events - brain:cache:hit, brain:loading, brain:loaded
  - ADDED: auth.js events - auth:validated, auth:failed
  - ADDED: mcp.js events - mcp:request/response/error
  - ADDED: lineage.js events - lineage:recorded
  - ADDED: error.js events - error:retry/attempt/exhausted
  - ADDED: vaf.js events - vaf:blocked
  - ADDED: stego.js events - stego:encoded, stego:decoded
  - ADDED: agents.js events - agent:spawned, agent:delegating, agent:delegated

- **Batch 12: Utilities** (2026-05-30)
  - ADDED: format.js events - format:parsed
  - ADDED: update.js events - update:check
  - ADDED: canvas.js events - canvas:painted

- **Batch 13: Security + Infrastructure** (2026-05-30)
  - ADDED: encrypt.js events - encrypt:encrypted, encrypt:decrypted
  - ADDED: shell.js events - shell:exec
  - ADDED: security.js events (header)
  - ADDED: qos.js events - qos:rate-limit
  - ADDED: stream.js events - stream:enqueued, stream:polled, stream:completed
  - ADDED: sudo.js events - sudo:escalation

### Feature - Multi-Agent Orchestration (v0.8.6)
- **MCP Agent Tools** (2026-05-13)
  - ADDED: agent_spawn - Spawn new agent (quota = agents.maxAgents)
  - ADDED: agent_list - List active agents with IDs and states
  - ADDED: agent_kill - Kill agent by ID
  - MCP server now exposes /rpc endpoint with brain_* prefixed tools

- **Agent Quota** (2026-05-13)
  - ADDED: MAX_AGENTS = 4 limit enforced in spawn()
  - Returns error when quota reached

- **Orchestrator** (2026-05-13)
  - ADDED: agents.delegate(id, task) - Assign job to specific agent
  - ADDED: msg.send(channel, message) - Broadcast to channel
  - ADDED: Full vant↔brain↔agent↔msg loop wired

- **Agent-Brain Wiring** (2026-05-13)
  - agents.spawn() → brain.attend(name) tracks attention
  - agents.spawn(parent) → brain.fireSynapse(parent→child)
  - msg.post() → brain.attend(conversation)

### Feature - Git Provider Parity (v0.8.6)
- **Multi-Provider Support** (2026-05-10)
  - ADDED: GitLabProvider with full API (issues, MRs, pipelines)
  - ADDED: BitbucketProvider with full API (PRs, repo details)
  - ADDED: SelfHostedProvider with git CLI operations
  - ADDED: Unified getProvider() factory in lib/remotes.js
  - All providers share common API: issues, comments, PRs, repo, branches, status
  - Provider-specific features: GitHub Actions, GitLab Pipelines, Bitbucket Issues

- **Sandbox Refactor - Execution Keeper** (2026-05-10)
  - REFACTORED: sandbox.js - now delegates to qos, lock, network
  - ADDED: domain whitelist to network.js (isDomainAllowed, setAllowedDomains)
  - ADDED: network.fetch() domain checks
  - WIRED: sandbox into framework.js, vant.js, api.js (fully integrated)
  - REMOVED: duplicate quota/concurrency in sandbox (uses qos.RateLimiter)
  - REMOVED: direct lock usage (delegates to lock module)
  - Role: Agent/Node execution isolation "keeper"

- **Sandbox Keeper Features** (2026-05-10)
  - ADDED: budget delegation to escrow (getBudgetStatus, recordSpend)
  - ADDED: capability flags (canRead, canWrite, canNetwork, canSpawn, canCommit, etc.)
  - ADDED: operation scopes (read, write, network, spawn)
  - ADDED: getCapabilities(), setCapabilities(), can(cap)
  - ADDED: getScopes(), setScopes(), hasScope(scope)
  - ADDED: getOperationHistory(), getErrors()
  - ADDED: isolate() for untrusted sub-sandbox
  - Full keeper integration: agents now have proper guards/lanes

- **Runtime Gate Integration** (2026-05-10)
  - ADDED: capability gate to network.fetch() (checks canNetwork)
  - ADDED: capability gate to agents.spawn() (checks canSpawn)
  - ADDED: capability gate to msg.post() (checks canWrite)
  - ADDED: CircuitBreaker from qos (trips on failures)
  - All runtime operations now protected by sandbox
  - Full gate map: network → agents → msg → sandbox

### Breaking Changes (v0.8.6)
- **Consolidated Cache Module** (2026-05-09)
  - REMOVED: memoize.js, compression.js, pool.js, cache.js, cache-control.js
  - NEW: unified lib/cache.js (LRU cache + compression + buffer pool)
  - All consolidate into single cache module
  - No backward compatibility - v0.8.6 is breaking

- **Deleted Unused Search/Query Modules** (2026-05-09)
  - DELETE: rerank.js (in search.js already)
  - DELETE: search-hyde.js (in search.js)
  - DELETE: search-hybrid.js (in search.js)
  - DELETE: query-builder.js (unused)
  - DELETE: rate-limit.js (qos has it)
  - DELETE: pipeline.js (unused)

- **Unified Event Module** (2026-05-09)
  - NEW: lib/event.js (Event + PubSub + Queue + Job)
  - MERGED: event-bus.js, queue.js, job_worker.js, throttler.js, debouncer.js
  - Renamed class: Event (was EventBus)
  - Added: Queue + Job classes
  - Added: framework interface (getLayerStatus, isOperationAllowed)

- **Deleted Unused HTTP Modules** (2026-05-09)
  - MERGED: body-parser, cors, helmet, middleware-stack, session, session_store → server.js
  - integrated: BodyParser, CORS, Helmet, MiddlewareStack, Session, SessionStore

- **Unified QoS + Throttler + Debouncer** (2026-05-09)
  - MERGED: throttler.js, debouncer.js → qos.js
  - Added: Throttler, Debouncer classes
  - Added: QoS.throttle(), QoS.debounce()

- **JobWorker in Cron** (2026-05-09)
  - MERGED: job_worker.js → cron.js
  - Added: JobWorker class

- **Delete Deprecated Wrappers** (2026-05-09)
  - DELETE: audit-log.js, metrics.js, storage.js, buffer.js, entropy.js, serializer.js, load.js, horcrux.js, env.js
  - 9 deprecated wrappers removed

- **Sanitize + IPFilter in VAF** (2026-05-09)
  - MERGED: sanitize.js + ip-filter.js → vaf.js
  - Added: VAF.Sanitize, VAF.IPFilter classes

- **Hybrid-Sync in Sync** (2026-05-09)
  - MERGED: hybrid-sync.js → sync.js
  - Added: hybrid_getPrivacyConfig, hybrid_setPrivacy, hybrid_getPublicRepos, hybrid_getPrivateRepos

- **ErrorHandler in Errors** (2026-05-09)
  - MERGED: error-handler.js → errors.js
  - Added: errors.ErrorHandler class

### Added
- **Vant Class + Agent Runtime** (2026-05-09)
  - lib/runtime.js → lib/vant.js: Renamed main module
  - NEW: Vant class - ultimate agent with full system access
  - lazy-loads all core systems: brain, search, islands, config, memoize, lock, audit, compression
  - NEW: vector-store.js, cron.js, conversation.js modules added
  - OS features merged: encrypt shortcuts, QoS, stego, agents, ipc
  - getLayerStatus() + isOperationAllowed() - standard interface
  - framework.js, agents.js updated to use vant.js

### Changed
- **Runtime renamed to Vant** (2026-05-09)
  - runtime.js → vant.js
  - framework.js updated
  - agents.js updated

### Added
- **Core Modules for Vant Class** (2026-05-09)
  - lib/vector-store.js: Local embedding-based semantic memory
  - lib/cron.js: Task scheduling with setInterval
  - lib/conversation.js: Shared context between agents
  - Used by new Vant class runtime

## [0.8.6] - 2026-05-08
### Changed
- **Search Consolidation** (2026-05-08)
  - lib/search.js: Unified search + rerank + hybrid + hyde
  - lib/rerank.js, lib/search-hybrid.js, lib/search-hyde.js: Deleted
  - Consumers updated: bin/mcp.js, bin/search.js, bin/rerank.js
  - New exports: rerank, compress, pipeline, stripFluff
- **Config+Env Merge** (2026-05-08)
  - lib/config.js: Now exports all VANT_* envvars
  - lib/env.js: Deleted - all exports moved to config
  - Consumers updated: server.js, auth.js, api.js, bin/node.js, bin/mcp.js

- **Pool Consolidation** (2026-05-08)
  - lib/pool.js: Unified class for buffer + storage + resources
  - lib/buffer.js, lib/storage.js: Deleted - merged into pool
  - framework.js updated: require pool instead of buffer/storage

- **Audit Unification** (2026-05-08)
  - lib/audit.js: Unified audit + metrics + user tracking
  - lib/audit-log.js, lib/metrics.js: Deleted - merged into audit

### Deleted
- lib/env.js
- lib/buffer.js
- lib/storage.js
- lib/audit-log.js
- lib/metrics.js

### Fixed
- framework.js: _configFlag not defined
- test/coverage.js: horcrux require → stego

## [0.8.5] - 2026-05-07
### Added
- **Encrypt Class**
  - New lib/encrypt.js: Consolidated crypto handlers pool
  - All crypto operations now use Encrypt

### Changed
- **Search Consolidation** (2026-05-08)
  - lib/search.js: Unified search + rerank + hybrid + hyde
  - lib/rerank.js, lib/search-hybrid.js, lib/search-hyde.js: Deleted
  - Consumers updated: bin/mcp.js, bin/search.js, bin/rerank.js
  - New exports: rerank, compress, pipeline, stripFluff
- **HTTP Server Consolidation**
  - server.js: Merged Request, Response, Router, Static inner classes
