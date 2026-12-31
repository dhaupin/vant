---
version: 0.8.6
permalink: /essential/sudo
layout: default
title: Sudo & Escalation
description: Sudo - privilege elevation inside Vant, its policies, and how escalation is audited.
nav_order: 44
---

# Sudo & Escalation

The static capability table and an explicitly configured sandbox are deny-by-default. Dangerous capabilities (write, network, exec, spawn) are refused until a **time-bounded, audited escalation** grants them. An untouched or absent standalone library sandbox is denied by default; Vant's own `bin/` operator entrypoints allow with one advisory until configured unless `VANT_GATE_STRICT=1`, and explicit `VANT_GATE_STRICT=0` restores the legacy advisory posture for library callers. Sandbox capability checks (`sandbox.can('canWrite')`, or the equivalent `canWrite()` helpers) consult sudo when a task exists, so grants apply everywhere consistently, lib and CLI alike.

## The model

```text
sandbox.can(cap) ──task exists in sudo?──► sudo.can(taskId, scope)   (TTL verdict)
        │                                        │
        └─ no task ──► static capabilities map   └─ expires automatically
```

- **Static capabilities** are the floor (deny-by-default).
- **Escalations** are TTL grants recorded per task, per scope, with the requesting service attached. They expire exactly at `expiresAt`, no grace window, and can be revalidated only if the service policy allows.

## Service-tagged escalation

Every escalation names the service requesting it. The service determines the policy: which scopes may be requested, the max TTL, and whether a human callback is required.

| Service | Allowed scopes | Max TTL | Auto-approve | Callback required |
|---------|----------------|---------|--------------|-------------------|
| `boot`    | write, network, spawn, exec | 5 min | write, network | exec, spawn |
| `network` | network                     | 10 min | network        | none |
| `storage` | write                       | 5 min | write          | none |
| `mcp`     | read, write, network, exec  | 3 min | read           | write, network, exec |
| `agents`  | spawn, write                | 5 min | none           | spawn, write |
| `trust`   | write                       | 5 min | write          | none |

Untagged requests fall to the `default` policy: no scopes, 1 minute max. **Always pass `service`.** Example from the storage layer:

```js
await sudo.escalate(taskId, 'write', { service: 'storage', reason: 'brain write' });
```

## Operator grant (CLI)

Scripted and CLI flows need a standing grant, not a per-call escalation. `vant org grant` (prd-org-teams D-3) grants operator scopes + capabilities to the current process and creates a sudo task so scope-level verdicts apply:

```bash
vant org grant                                    # default operator scopes
vant org grant --scopes read,write,spawn,execute  # custom scopes
vant org grant --capabilities canWrite,canSpawn   # custom capabilities
vant org config --set-operator-caps canRead,canWrite=false   # declare a deny (enforced)
vant org status                                   # inspect current state
vant org config --set-operator-scopes read,write  # persist defaults
```

By default the grant ALSO persists (pass 88): operator scopes and capabilities are written into the active brain's config (`--session-only` keeps it process-local), and boot hydrates the persisted capabilities into every fresh process, widen-only, so a persisted grant can never narrow a host's authority. Bare `vant org` is read-only `status`; granting is always an explicit subcommand (pass 123: a side-effect-free invocation must never persist a grant). Boot itself still grants `['read']` scopes only.

There is a second, DURABLE tier (issue #162, audit round 4): `vant org grant --persist` writes each capability into the active brain's append-only grants ledger (`lib/persistent-grants.js`), so the grant survives with brain protocol state rather than brain config; boot hydrates it through the #162 reader. Default `vant org grant` is unchanged - the durable tier is opt-in.

### Revocation (append-only ledger)

`grants.revoke({ capability, scope, actor })` does not delete from the ledger - it APPENDS a revoke record, and every booted process honors it at its NEXT capability check (the ledger tail is re-read with a 2s cache; an unreadable ledger DENIES rather than passing). The `actor` is not optional: omitting it throws typed `E_GRANTS_ACTOR`, so a revocation is always attributable.

Tombstone coverage is FAIL-CLOSED in both directions (audit round 4, R4-3; pins in `tests/audit-round4.test.js`): a wildcard revoke (`scope: '*'`) tombstones EVERY grant of that capability, and a scoped revoke (e.g. `scope: 'exec'`) also covers a wildcard grant of the same capability - the old exact-key compare let `revoke({ capability: 'canExec', scope: 'exec' })` leave a `scope: '*'` grant silently LIVE. A later explicit grant restores the capability (end of replay wins; otherwise a revoked capability could never come back), unrelated capabilities are untouched, and `grants.list({ capability, activeOnly: true })` shows exactly what survives.

## CLI write gates

CLIs that perform destructive or write operations check write capability before acting (`vant clean`, `vant snapshot`, `vant compress <file> --adaptive`, `vant succession log`, `vant bump --yes`). Vant's operator entrypoints allow with one advisory while the sandbox is untouched and `VANT_GATE_STRICT` is unset; standalone library callers are denied by default unless `VANT_GATE_STRICT=0`. An explicitly locked-down sandbox refuses with `CAPABILITY_NOT_ALLOWED`. Dry-run modes stay ungated.

## Audit trail

Escalations emit events on the shared bus:

- `sudo:escalation_requested`, every ask (granted or not)
- `sudo:escalation_granted`, `{ taskId, scope, service, ttl, auto, expiresAt }`
- `sudo:escalation_denied`, `{ reason: not_in_whitelist | callback_denied | ... }`
- `sudo:escalation_revalidated`, TTL extensions with revalidation count

See [Audit](/vant/advanced/audit) for event capture, and the sudo PRD (`labs/prd-sudo.md`) for the full policy design.

---

## Related

- [Sudo API](/vant/reference/sudo) - the exact function signatures
- [Audit](/vant/advanced/audit) - how sudo captures its decisions
- [Best Practices](/vant/security/best-practices) - the request-approval pattern this rides on
