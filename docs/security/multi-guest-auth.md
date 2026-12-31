---
version: 0.8.6
permalink: /security/multi-guest-auth
layout: default
title: Multi-Guest Auth
nav_order: 70
description: Per-identity guest access to the MCP door - token records, roles, door gates, budgets, operator seats, pairing, and revocation.
---

# Multi-Guest Auth

Per-identity guest access to the MCP door. It is issued on top of the existing permission model: `lib/scope.js` owner refs, `lib/sandbox.js` capabilities, and `lib/trust.js` trust levels. One install can serve many non-interfering clients.

## Guests are not habitat tokens

Habitat tokens (`vant_...`) mint per agent identity and resolve to that agent's registry-verified RLS subject. Holding one makes the caller that agent. A guest dashboard with an agent token is impersonation, not multi-tenancy.

Guest tokens give external clients their own identity.

| Property | Habitat token | Guest token |
|----------|---------------|-------------|
| Resolves to | an existing agent's RLS subject | its own `guest:<id>` identity |
| Format | `vant_...` HMAC pair | `vguest_<id>_<secret>` random |
| Revocable | yes, by deleting the agent record | yes, by a denylist record |
| Carries | the agent's workspace roles | role capability map, scope owner, trust level, optional tool allowlist |

## The record

The guest ledger is `models/private/<brain>/.guests.json`. It is brain-scoped, written atomically at mode 0600, and sealed (AES-256-GCM) whenever the install encrypts at rest, like the audit ledger beside it. It is gitignored with the private tree. The brain segment is the canonical brain name with case and dots preserved (`TeamA`, `my.brain`), so two valid brains never share a roster; an invalid brain name refuses typed. The ledger allows at most 100 guest identities by default (`VANT_GUESTS_MAX`).

```json
{
  "id": "k3f9p2",
  "name": "rook-dashboard",
  "role": "human",
  "scopeOwner": "team:backend",
  "trustLevel": "medium",
  "tokenHash": "<sha256>",
  "createdAt": 1760000000000,
  "expiresAt": 1760600000000,
  "lastSeenAt": 1760000100000,
  "revokedAt": null
}
```

- Tokens are hashed at rest with SHA-256. The raw secret exists only at issue time.
- Verification recomputes the hash and compares timing-safely.
- Expiry is optional (`--expires 7d`). `revokedAt` denies access immediately and permanently in every later process.
- `lastSeenAt` updates on every verified call.

## Roles and trust

Roles map to the sandbox capability vocabulary:

| Role | Capabilities | Meant for |
|------|--------------|-----------|
| `observer` | `canRead`, `canLoad`, `canList` | read-only watcher |
| `human` | read, load, list, `canWrite`, `canSpawn` | operator dashboard that assigns and spawns work |
| `agent` | read, load, list, write, `canExec`, `canSpawn` | working peer agent |

`scopeOwner` is a `lib/scope.js` owner ref (`org:`, `dept:`, `team:`, `agent:`). Unknown kinds refuse. It anchors tenant filtering.

`trustLevel` is a `lib/trust.js` level and can only restrict the role:

- `high` and `medium` keep the role grants.
- `low` also strips `canExec` and `canSpawn`.
- `none` also strips `canWrite`.

An optional `--tools a,b` list narrows what the role already permits. It is checked before the role grant and can never widen it.

## The door gate

On every `POST /mcp/exec`:

1. A Bearer token starting `vguest_` goes to `guests.verify()`. The request carries `userId: 'guest:<id>'` for the whole execution. An unknown, expired, or revoked token returns 401.
2. `guests.authorize(tool, guest)` runs before dispatch. Admin-class tools are refused to every guest, including guest management, sudo and habitat authority verbs, trust and team writes, pairing voucher generation, and security report generation.
3. Unknown tool classes count as write and are denied to observers.
4. The tool tier gate runs on the resolved tool. `vant_call` pivots are resolved before both the guest gate and the tier gate. `vant_call` is one hop only: a nested `vant_call` is refused with `MCP_INPUT_INVALID`, and the handoff re-runs the guest gate.
5. When `mcp.requireKey` is on, a valid guest token satisfies the boundary like a habitat token. Shared `x-api-key` auth also satisfies the boundary; an explicit guest token in the `Authorization` header is still verified and enforces its guest policy.
6. Every tool call can be narrowed by the guest's tool allowlist, read or write budget, and response cap.

The REST-face `/mcp/exec` route started by `api.startMCP()` is a separate server. When `mcp.requireKey` is on, it requires the shared API key (`x-api-key` or `Authorization: Bearer`) and refuses identity tokens, including guest tokens, because that face has no guest role, seat allowlist, or RLS subject binding. Use the MCP door for guest tokens.

The guest enumeration throttle is per identity, not per IP. The default read budget is 120 read-class calls per 60 seconds, and the write budget is 60 writes per 60 seconds. Exhaustion answers 429 with `E_GUEST_THROTTLED` and `retryAfterMs`. `VANT_GUESTS_READ_BUDGET`, `VANT_GUESTS_WRITE_BUDGET`, and `VANT_GUESTS_MAX_RESPONSE_BYTES` tune these bounds; `0` disables the matching bound. `VANT_GUESTS_READ_WINDOW_MS` sets the fixed window in milliseconds for both budgets (default 60000).

The response cap defaults to 262144 bytes. Over the cap, the body is replaced with `{ truncated: true, code: 'E_GUEST_RESPONSE_CAPPED', bytes, maxBytes, preview }`, never streamed and then trimmed. An answer that cannot be measured returns `E_GUEST_RESPONSE_UNMEASURABLE` instead of passing through.

## Pairing

`vant headless` prints a pairing code and persists its hash in the guest ledger as `pendingPairing`. Any process can redeem it once:

```bash
vant guest pair --code vhpair-...
```

Redemption consumes the code, marks the pod's pairing spent, and creates a `human` guest. The raw `vguest_` token is shown once. The pending code expires after 24 hours. The code is a bootstrapping voucher, not a standing credential.

## CLI and MCP surface

```bash
vant guest issue --name tester --role observer --expires 7d
vant guest list                  # roster; raw tokens are never shown
vant guest revoke tester         # denylist: dead at once, in every future process
vant guest pair --code vhpair-...   # redeem a headless pairing code
vant guest seat --name seat1 --expires 1h   # mint a short-lived operator seat token
```

`--role` accepts `human`, `agent` or `observer`; `--tools` takes a comma-separated list; `--scope` takes a scope such as `team:backend`; `--trust` sets a trust level (default `medium`); `--expires` takes a duration such as `7d` or `1h`; `--brain` names another brain. `vant guest revoke` accepts an id or a name.

Admin-class MCP tools are refused to guest tokens. This includes `guest_issue`, `guest_list`, `guest_revoke`, `pairing_voucher_generate`, `security_pipeline_report`, and the authority verbs. The door tool list (`GET /tools` or `/mcp/tools`) shows only exposed tiers, so admin and extended tools are hidden unless the tier includes them (the default is `core`). Use `vant tools list --tier` to see the current tier for every tool.

Identity headers are cross-checked: a guest or seat token in `Authorization` or `x-habitat-token` binds as that identity. Conflicting identity tokens answer 401, and an invalid explicit guest token answers 401 instead of falling back to another credential. The admin-class surface also includes `vant_config_set`, the branch and brain switch/commit/push/remove verbs, escrow workspace budget and member limits, and `vant_audit_log`.

## Operator seat tokens

`vant guest seat --name <name>` mints a short-lived, tool-scoped token for the dashboard admin seat: `vopcap_<hex id>_<hex secret>`. The default lifetime is one hour and the maximum is 24 hours. Only the SHA-256 hash is stored, in the brain-scoped `operator-seats.json` ledger. The ledger allows at most 100 active seats.

A seat token is not a guest identity and has no guest role. The pod accepts it on `/mcp/exec` and `/mcp/events` even when `VANT_MCP_REQUIRE_KEY=true`, and enforces the fixed allowlist in `lib/operator-seat.js`. The allowlist covers the dashboard lanes: guest and pairing administration, safe `vant_config_get` keys, brain notes and search, memory, chat, forum, carriers and travelers, market, escrow, teams, consensus, nodes, and a few status and workspace tools. Host config writes, the sudo and habitat authority verbs (`vant_sudo_createTask`, `vant_sudo_grant`, `vant_sudo_revoke`, `vant_sudo_escalate`, `vant_habitat_createWorkspace`, `vant_habitat_setWorkspace`, `vant_habitat_addRole`, `vant_habitat_setPolicy`, `vant_habitat_mintToken`, `vant_habitat_revokeToken`), and arbitrary tools are refused with 403 `E_OPERATOR_TOOL_DENIED`. Sudo and habitat reads (status, `can`, task lists, `suggest`, `getUserRoles`, `verifyToken`, `check`) stay allowed. A seat token therefore cannot mint a `vant_` habitat bearer that would bypass the seat allowlist, cannot change workspace roles or policies, and cannot widen sudo scopes. The seat ledger `operator-seats.json` follows the same canonical brain-name rule as the guest ledger.

`vant_call` pivots are resolved before the seat allowlist check, so a pivot cannot reach a tool outside the allowlist. Nested `vant_call` chains are refused with `MCP_INPUT_INVALID`. `vant_config_get` is limited to the fixed non-secret keys used by the dashboard Config panel.

The dashboard binds a seat only for a live active admin account. It verifies the token against the pod with a safe `guest_list` call before storing it server-side and records bind, refusal, and release events in the app audit ledger. A seat inherits the one-hour TTL, idles out after 30 minutes, and is released by `DELETE /api/session?p=<id>`. It also clears when the account is disabled or loses the admin role. A live operator seat takes precedence over a stale carried guest Bearer.

## Dashboard guest labels

`GET /tools` and `GET /mcp/tools` include `guestClass` (`read`, `write`, or `admin`) for every tool from `guests.classifyTool`. A missing `guestClass` fails closed for non-operators.

The dashboard hides or gates write-class actions for guests across its modules. Read-class tools remain usable by guests where the module allows it. Operator seats keep the full action view with review and confirmation.

## Tenant isolation

- `agent_list` filters the roster by the guest's `scopeOwner`. An unscoped guest sees an empty roster. Another tenant's rows are withheld.
- If the filter throws, the answer withholds every row and reports `tenantFilter: { applied: true, failed: true, code: 'E_TENANT_FILTER' }`.
- A general matcher, `guests.tenantVisible`, applies the same rule to records that carry an owner ref: unscoped records are public, and a scoped row is visible only to its own tenant or an ancestor container.
- Message channels carry a claim-once owner ref. `msg_list` withholds another tenant's scoped channel. `msg_send` refuses it with `E_TENANT_CHANNEL` before writing. A first guest write to an unowned channel stamps the guest's `scopeOwner`. Unscoped channels stay public.

## Spawn and work assignment

The spawn leg of `work_assign` uses the full sandbox chain. The door classifies spawn-class verbs, `lib/agents/core.js` checks `canSpawn` through the sudo-aware capability gate, and the dashboard shows the typed refusal when a guest's trust level strips spawn.

The host can grant spawn authority with `vant org grant`, sudo escalation, or an `agent`-role guest at `medium` or `high` trust. The pod never widens `canSpawn` for a guest connection by default.

## Revocation

`Auth.revokeToken()` routes `vguest_` tokens to `guests.revoke()`. Guest revocation is immediate and durable across processes. Habitat tokens and shared keys keep their existing stateless semantics. `auth.checkPermission()` also routes guest keys to the guest policy.

## Current boundaries

- One process serves one install and one brain stack. Guest isolation is not a substitute for per-tenant processes.
- Guest roles never grant admin-class or authority tools.
- Transport security is unchanged: use loopback binds, TLS, and `mcp.requireKey` according to [MCP Server](/vant/runtime/mcp).
- QR pairing and the pairing voucher tools are live. The separate P6b key-binding rung on the relay lane remains in the relay PRD.

## Related

- [MCP Server](/vant/runtime/mcp) - the door the guest auth rides on
- [VAF](/vant/security/vaf) - input validation at the door
- [Defaults](/vant/security/defaults) - default budgets and caps
- [SECURITY.md](https://github.com/dhaupin/vant/blob/axolotl/.github/SECURITY.md) - reporting a gate bypass
