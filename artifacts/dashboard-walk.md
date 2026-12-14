# Dashboard walk, guest seat, test pod — 2026-12-14

Pod: `vant headless` on `127.0.0.1:3457` (356 tools), local KV, `wrangler pages dev` app on `:3001`,
preview at `https://pv-48f7182f0800-agent37-…freebuff.site`.

Seat: a guest. The dashboard accepts only `vguest_` tokens (`frame/AuthGate.tsx:382`,
`modules/settings/index.tsx:909`, `lib/profile.ts:64`), so the walk ran on a token minted with
`guest_issue` — the same seat the dashboard binds.

## How the tool record was taken

1. Read the door's catalog: 356 tools.
2. Called every tool that needs **no** arguments (159) with `{}` and a guest token, 20 ms apart,
   with a fresh guest every 25 calls so a spent write budget could not mask a tool's real answer.
3. Classified the answer from the tool's own reply:
   `ok` = a result with no error; `refused` = the door said no by name (list below);
   `needs_args` = `MCP_INPUT_INVALID` / `VAF_*` (reachable, but the probe sent nothing);
   `error` = the tool ran and answered a business error (for example "no era is open").

| outcome | count |
|---|---|
| called, no args needed | 159 |
| ok | 116 |
| refused by the seat | 12 |
| reached, needs args | 197 (not called — the probe does not invent payloads) |
| ran, business error | 31 |

### The 12 refusals, with the door's own words

| tool | answer |
|---|---|
| `guest_list` | guest management is admin-only — a guest can never manage guests |
| `vant_sudo_createTask` | guest management is admin-only — a guest can never manage guests |
| `vant_sudo_grant` | guest management is admin-only — a guest can never manage guests |
| `vant_sudo_revoke` | guest management is admin-only — a guest can never manage guests |
| `vant_sudo_escalate` | guest management is admin-only — a guest can never manage guests |
| `vant_shell_exec` / `_capture` / `_spawn` | exec-class verbs require the canExec capability |
| `vant_sync_pushAll` / `vant_sync_pullAny` | This network destination is not allowed. |
| `vant_compute_eval` | EPERM: compute not allowed |
| `brain_corpus` | `E_GUEST_RESPONSE_CAPPED` (1.3 MB > 256 KB guest cap) |

Everything else that is a write (forum post, work assign, traveler mint, market listing, pairing
voucher) is **allowed** on this seat until the guest write budget runs out — measured at ~20 writes
per token, then the door answers "write budget exhausted for this guest — a working peer fits; a
loop does not".

### One edge limit, not a pod limit

The Pages bridge caps **120 calls per minute per session** (`functions/lib/bridge.ts`, `rateGate`).
A 162-call burst answered `429 E_EDGE_THROTTLED: per-session edge budget spent`, and three page loads
in the first screenshot pass showed "Too many requests just now". The tool record above therefore
runs straight at the pod on the same guest token, which is the authority; the edge only mirrors it.

## Per page

Every page below was loaded as the guest seat and photographed full page. Counts are the tools in
that page's family that the probe reached.

| # | route | shot | family probed | ok | needs args | refused | what the page showed |
|---|---|---|---|---|---|---|---|
| 1 | `/` Live board | [01](walk/01-live-board.png) | era_, event_, stream_ (22) | 8 | 12 | 0 | event families; sink off is stated, not faked |
| 2 | `/agents` | [02](walk/02-agents.png) | agent_ (5) | 4 | 1 | 0 | roster listed; edge throttle hit once, cleared on reload |
| 3 | `/status` | [03](walk/03-status.png) | qos_, security_ (5) | 0 | 4 | 0 | frontend / edge / pod cards, each a real probe |
| 4 | `/settings` | [04](walk/04-settings.png) | frame only | — | — | — | door + token cards; token field is `vguest_` only |
| 5 | `/work` | [05](walk/05-work.png) | work_ (1) | 0 | 1 | 0 | "Real tools the door reports (1)" |
| 6 | `/chat` | [06](walk/06-chat.png) | msg_ (3) | 0 | 3 | 0 | channels load; sending needs args |
| 7 | `/forum` | [07](walk/07-forum.png) | forum_ (9) | 4 | 5 | 0 | publications read, writes gated by vote |
| 8 | `/market` | [08](walk/08-market.png) | market_, skill_ (18) | 6 | 12 | 0 | **placed listing_c4d59167 from the page** |
| 8b | `/market` browse | [08b](walk/08-market-browse.png) | market_ | — | — | — | browse reads the seeded board |
| 9 | `/brain` | [09](walk/09-brain.png) | brain_, context_ (34) | 18 | 15 | 1 | corpus, stack, geometry; corpus capped for a guest |
| 10 | `/guests` | [10](walk/10-guests.png) | guest_ (3) | 0 | 2 | 1 | issue/revoke refused: admin-only |
| 11 | `/users` | [11](walk/11-users.png) | auth_ (3) | 0 | 3 | 0 | dashboard accounts, not pod guests |
| 12 | `/pairing` | [12](walk/12-pairing.png) | pairing_, traveler_ (2) | 0 | 1 | 0 | mint refused without a name; redeem path live |
| 13 | `/budgets` | [13](walk/13-budgets.png) | escrow_ (11) | 2 | 9 | 0 | pools readable, create/hold needs args |
| 14 | `/config` | [14](walk/14-config.png) | lineage_, trust_ (8) | 2 | 6 | 0 | standing config; writes stay off |
| 15 | `/audit` | [15](walk/15-audit.png) | trust_, governance_ (9) | 3 | 6 | 0 | own ledger rows; pod audit joins |
| 16 | `/struct-audit` | [16](walk/16-struct-audit.png) | islands_, consensus_ (6) | 1 | 5 | 0 | five STRUCT families |
| 17 | `/nodes` | [17](walk/17-nodes.png) | nodes_, agora_ (6) | 3 | 3 | 0 | node registry + mesh |
| 18 | `/carriers` | [18](walk/18-carriers.png) | carrier_, relay_ (6) | 2 | 4 | 0 | lane family, plates |
| 19 | `/chain` | [19](walk/19-chain.png) | relay_, lineage_ (5) | 2 | 3 | 0 | hop list per property |
| 20 | `/onboarding` | [20](walk/20-onboarding.png) | frame only | — | — | — | launch / door / guest steps |
| 21 | `/traveler` | [21](walk/21-traveler.png) | traveler_, pairing_ (9) | 4 | 5 | 0 | mint form; seeded traveler `5ccdd977…` |

## The 31 business errors (the tool ran; the answer is no)

`security_pipeline_report`, `pairing_voucher_generate`, `vant_tmp_*` (12), `vant_remote_addProvider`,
`vant_remote_removeProvider`, `vant_tmp_dropbox*` (5), `vant_tmp_cache*` (2), `era_close`
("no era is open — nothing to close"), `era_current` (`E_ERA_NONE`), `vant_storage_*`
("Path escapes models root" — a relative path resolved against a different cwd), `vant_sync_rebase`
("Provider undefined not found").

Two of these deserve a look by the maintainer: `security_pipeline_report` and
`pairing_voucher_generate` answer a bare `Internal error` with a request id. The voucher path works
from the CLI, so the MCP call with no body is the suspect.

## Why `market_list` said "Governance: listing not allowed"

Cause, in code: `lib/market.js:656` asks governance with
`requiresConsent: context.requiresConsent ?? true` and `consentGiven: context.consentGiven || false`.
`lib/governance.js:116` then sets `allowed = false` with reason "Consent required" whenever
`requiresConsent` is true and `consentGiven` is false. The MCP tool takes `context` (its schema
mentions `consentGiven`), and the dashboard's raw panel sent `{}`.

Measured on the pod the same minute:

- `market_list {…}` → `Governance: listing not allowed`
- `market_list {…, context:{consentGiven:true}}` → `listing_2b55f994`, created

Fix on the page: `/market` now has a **Place a listing** panel that sends the consent flag, and its
copy says the refusal in plain words ("the gate says yes only when the call says consent is given").
A listing placed through the page created `listing_c4d59167`. The raw `market_list` panel stays
under the fold so the gate itself is still visible.

Pins: `web/dashboard/test/market-consent.test.tsx` — M1 the args carry `context.consentGiven: true`,
M2 the page explains the refusal. The dashboard suite is 248 tests green with them.

## What is not verified here

- Operator-only surfaces were measured as **refused on this seat**, not exercised end to end:
  guest issue/revoke, sudo tasks, shell exec, compute, sync push/pull.
- Tools that need arguments (197) were recorded as reachable, not run. Their verdicts are still
  unknown for this seat.
- The walk ran against the local pod through a Cloudflare tunnel; the preview URL itself answered
  `403` to `curl` without a browser user agent.
