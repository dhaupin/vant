---
version: 0.8.6
permalink: /reference/rls
layout: default
title: RLS (Row-Level Security)
nav_order: 138
description: Habitat, Vant's row-level security layer - workspaces, roles, boundary policies, and filter/mask transforms.
---

# RLS (Row-Level Security)

Habitat is Vant's RLS layer: workspaces (isolated containers), roles, boundary policies, and row-level filter/mask transforms. The single source of truth is `lib/habitat.js`; `lib/rls.js` is the middleware wrapper and `sandbox.generateCaps()` turns RLS decisions into capability flags.

## The policy model

A **boundary policy** is attached to a resource key:

```json
{
  "readableBy": ["public"],
  "writableBy": ["role:admin"],
  "container": "default",
  "filter": ["ssn"],
  "mask": ["token"]
}
```

Resources without an explicit policy get the default: readable by `public`, writable by `role:admin`, container `default`.

## Rule strings

`readableBy` / `writableBy` are arrays of rule strings evaluated by `habitat._matches()`:

| Rule | Matches when |
|------|--------------|
| `public` | always (anyone) |
| `container:<ws>` | context workspace equals `<ws>` |
| `role:<r>` | context roles include `<r>` |
| `user:<id>` | context userId equals `<id>` |
| `team:<t>` | context team equals `<t>` |
| `brain:<name>` | context brain equals `<name>` |

An empty rules array admits everyone. A context that matches no rule is denied - fail closed.

## Enforcement chain

1. **Container isolation first.** If the context's workspace differs from the policy's `container` (and the container is not `public`), access is denied before any rule is evaluated.
2. **Rule match** against `readableBy` (read) or `writableBy` (write).
3. **Row-level transform** (on `evaluate()`): `filter` strips fields, `mask` replaces field values with `[masked]`. Both accept either an array of field names or a function `(data) => data`.

### APIs on the habitat

| Method | Returns | Throws |
|--------|---------|--------|
| `can(userCtx, resource, mode)` | boolean | never |
| `check(userCtx, resource, mode)` | true | `RLS_DENIED` VantError |
| `evaluate(userCtx, resource, mode, data)` | `{ allowed, data }` | never |
| `containerAdmits(userCtx, resource)` | boolean (sync) | never |

The same denial contract is exposed by `lib/rls.js` (`checkRead` / `checkWrite` throw `RLS_DENIED`) and by the MCP tool `vant_habitat_check` (denial surfaces as a thrown coded error).

### Capability generation

`sandbox.generateCaps(userCtx, baseCaps)` maps workspace roles to capability flags:

| Role | Caps |
|------|------|
| `viewer` | canRead |
| `editor` | canRead, canWrite |
| `admin` | canRead, canWrite, canAdmin, canDelete |

Fail-closed tenancy: a context claiming a workspace the habitat has never heard of gets zero capabilities - caps are minted only for workspaces that exist in the habitat registry.

## Agent identity

Spawned agents are RLS subjects. `agents.spawn()` calls `habitat.provisionAgent()` automatically:

- **team agents** land in an `org-<team>` workspace
- **roleless agents** land in the default workspace as `editor`
- provisioning is idempotent (safe on every respawn/reboot)
- the agent that first provisions a workspace becomes its owner (admin), matching `createWorkspace`'s owner contract

The RLS subject for an agent is built by `habitat.agentContext(agentId)` (also `agents.agentContext()`):

```json
{
  "userId": "agent_abc123",
  "agentId": "agent_abc123",
  "name": "worker",
  "workspace": "org-acme",
  "roles": ["editor"],
  "team": "acme",
  "brain": "vant"
}
```

## Surfaces

- **MCP tools**: `vant_habitat_status`, `vant_habitat_listWorkspaces`, `vant_habitat_createWorkspace`, `vant_habitat_setWorkspace`, `vant_habitat_addRole`, `vant_habitat_getUserRoles`, `vant_habitat_setPolicy`, `vant_habitat_getBoundaries`, `vant_habitat_can`, `vant_habitat_check`, `vant_habitat_agentContext`, `vant_habitat_mintToken`, `vant_habitat_verifyToken`, `vant_habitat_revokeToken` (see [MCP tools](/vant/reference/mcp-tools)).
- **CLI**: `vant habitat status|list|init|use|roles|grant|policy|boundaries|can|identity|token` and `vant rls init|workspace|get-workspace|context|allow|habitats` (see [CLI](/vant/reference/cli)).

## Resource scopes at the doors (vant#902 review)

A **scope** is the who-can-see-this stamp a resource carries. The rule lives in `lib/scope.js` (`canAccess`, `explain`, `assertOwner`), and a gate that never receives an identity cannot apply it - so the two doors that read a scope (the market tools and the traveler landing) were where the rule actually broke.

### The object and its vocabulary

```json
{ "owner": "team:team_ab12", "visibility": "scope" }
```

| Field | Accepted |
|-------|----------|
| `owner` | `org:<id>`, `dept:<id>`, `team:<id>`, `agent:<id>`, or `null` (public). One `kind:id`, id characters `A-Za-z0-9_-` up to 64, no nested `/` path |
| `visibility` | `private` (the owner entity only), `scope` (the owner and its members), `public` (every agent) |

A malformed scope is **refused, not widened** (`scope.refusal(input)`), and the refusal names the facts:

```json
{ "code": "E_SCOPE", "field": "scope.visibility", "value": "owner",
  "accepted": "private|scope|public",
  "error": "scope.visibility \"owner\" is not a visibility: accepted values are private|scope|public (private = the owner entity only, scope = the owner and its members, public = every agent)" }
```

The vocabulary comes from the module (`VISIBILITIES`, `OWNER_FORMS`), never from a copy at the caller: a second "accepted forms" table drifts the first time the canon moves.

### The identity shapes a gate accepts

`scope.resolveActor(actor)` resolves, in the org model's own order:

1. an **assignment id** (the id `teams.assign` recorded),
2. an **agent id** (the roster),
3. a **unique agent name**.

An ambiguous name refuses with the candidate ids rather than picking one, and an unresolved value refuses saying so. `matchedBy` reports which dialect matched, so a caller that passed a name can see the id it resolved to.

### Market: the door passes the caller's identity

- `market_get` reads the caller as the **verified request subject** (habitat/RLS `verifiedCtx`), or `context.agentId` when the door has none. A scoped listing answers its owner and members, and `NOT_FOUND` to everyone else - byte-identically to a missing id, so a scope is not a discovery oracle. A caller with no identity sees public listings only.
- `market_list` declares `scope` and carries the same identity into the seller of record.
- A **guest seat never inherits a declared id**. A guest has an identity of its own (`guest:<id>`) and no `agentId`, so the declared path is refused for that seat: otherwise the seat with the least authority could read any tenant's scoped listing by naming its agent. A keyed/operator request or an in-process caller may state who it acts as (the door's existing `_requestCtx` posture); an unauthenticated request gets no identity and sees public listings only.

### Traveler: an access denial is a permission verdict

The landing gate (`traveler.scopeCheck`, applied by `advance`) refuses with **`E_TRAVELER_SCOPE`** (403) - a permission code in the traveler family, not `E_TRAVELER_SHAPE`, which told a client the packet was malformed. The family prefix is deliberate: the shipped crashtest row grades `/^E_TRAVELER_/`, so the exam that has always graded this refusal keeps passing unchanged. The refusal names the actor, the scope, the visibility and the rule (`scope.explain`'s reason), plus the identity shapes that would be accepted. The WARN class keeps the shape the crashtest census has always graded (`<actor> outside <owner>/<visibility>`); the rule and the identity shape that matched ride the thrown message and the `traveler:refused` event, because a longer log line minted a census class per refusal and the base-grader lane grades the MERGE BASE's baseline.

### The operator's line keeps its identifiers

A refusal line is the operator's only diagnostic, so it names what it must: `lib/redact.line(level, msg, data, { identifiers })` restores identifiers the calling module vouches for, and it **scans each one first** - a value that matches a credential shape is not restored, stays masked, and the line says `identifier withheld`. The entropy heuristic alone does not disqualify an identifier: a 32+ character team or agent id is exactly that shape, and the ledger row path already made this call.

## Island boundaries (enforced at load)

Islands are RLS subjects under the resource key `_island:<name>` (the same convention lib/rls.js always documented). Enforcement lives in `lib/islands.js`:

- `load()`, `hydrate()`, and `save()` resolve an RLS subject (explicit `userCtx` option, else the current agent's habitat identity, else anonymous) and check the boundary policy BEFORE content moves.
- Row-level `filter`/`mask` policy fields apply to island DATA on load (storage/runtime islands; corpus content is a string and passes through untouched).
- Writes fail closed: an anonymous write to a gated island throws `E_ISLAND_WRITE_DENIED`; identified contexts need `writableBy`.
- **No policy = open island** (pre-84 behavior for all existing islands). Opt in per island with `vant habitat policy _island:<name> '<json>'` or the `vant_habitat_setPolicy` tool.
- Denials emit `island:denied` for the audit trail.

The MCP tools `islands_canAccess` (decision, resolving the current agent's identity when no context is passed) and `vant_island_status` (reports `boundary` info: gated, readableBy, writableBy, container) complete the surface. On the CLI, `vant islands boundaries` lists the gated islands and `vant islands load <name> --as <agentId>` loads one through a specific agent's habitat identity.

## Per-workspace memory namespacing

Memory state (`memory.state`/`memory.recall`) participates in the same subject chain. When a workspace resolves - explicit `workspace`/`userCtx` options, else the current agent's habitat identity - the key is scoped into a per-workspace namespace on disk: `ws<wsLen>.<ws>.<key>` (e.g. `ws4.acme.proj`). The length prefix + dot separators keep the namespace unambiguous in stored file names (bare concatenation stays collidable; key names the storage mapping cannot keep verbatim now carry a `~<hash>` suffix instead of being silently merged), and a 100-char composite budget fails closed with `VAF_INPUT_INVALID` instead of silently truncating.

- Namespaces are **isolating, not additive**: a resolved workspace reads only its own rows; anonymous callers never see scoped rows; flat keys keep working unchanged for anonymous callers.
- `workspace: null` (or `""`) pins a call **unscoped** - the escape hatch used by process-global state (habitat `_habitat`, nature `_flywheel`, context history) so persistence never fragments per workspace.
- Workspace names must match `[A-Za-z][A-Za-z0-9._-]{0,63}` (they become part of a filename).
- `vant_memory_state` / `vant_memory_recall` accept an optional `workspace` argument (omit = current agent identity when one exists; `""` = flat).

## Verified identity: habitat tokens (pass 86)

Spawned agents have habitat identities; MCP callers historically declared `userCtx` arguments instead - self-asserted. Habitat tokens make identity verified, not claimed:

- `vant habitat token mint <agentId>` (or `vant_habitat_mintToken`) anchors a bearer token to a spawned agent's habitat identity. The raw token is shown once; only its SHA-256 hash persists with the habitat state.
- Verification is registry-anchored: the token maps back to the agent's `agentContext()` subject at USE time, so roles granted or revoked after minting apply immediately - tokens carry authority, not a snapshot. Unknown/expired/revoked tokens and identities whose durable role rows are gone all fail closed (null).
- The MCP HTTP door (`POST /mcp/exec`) accepts the token as `Authorization: Bearer vant_...` (or `x-habitat-token`). A valid token satisfies the `mcp.requireKey` boundary by itself, and its registry-verified subject rides the whole request: for the wired tools (`vant_memory_state`, `vant_memory_recall`, `vant_habitat_can`, `vant_habitat_check`, `islands_canAccess`) the priority is **verified token > declared userCtx > current agent identity > anonymous** - a declared context never overrides the token. Money-admin tools (`escrow_setWorkspaceBudget`, `escrow_setWorkspaceMemberLimit`) accept the token's registry identity as the admin instead of a self-declared `adminId`.
- Revoke with `vant habitat token revoke` (persisted - dead in every future process). Tokens survive cold processes via the durable habitat role rows, not the memory-only agents registry.

## Agora tenancy (pass 87)

The forum is a COMMONS, not a vault - so its workspace semantics are the mirror image of the memory namespaces (which isolate):

- Workspaceless publications are GLOBAL: every caller, including anonymous, sees them. All pre-87 posts stay visible - nothing broke.
- Workspace-tagged publications are visible ONLY to their tenant and to subjects holding a registry role in that workspace (cross-tenant moderation). Anonymous callers never see tenant posts: fail closed, and `get()` answers `found: false` - the same shape as a miss, so existence is not leaked.
- The subject chain is the ONE shared with islands (pass 84) and memory (pass 85): explicit `userCtx` -> current agent's habitat identity -> anonymous. Over MCP it rides the pass-86 priority: verified token > declared `userCtx` > current agent identity > anonymous.
- `publish()` stamps `workspace` + `authorAgentId` from the resolved subject. An explicit `workspace` pin must equal the subject's own workspace or a registry role held there (`workspace_denied` otherwise); `workspace: ""` pins a global post; invalid names fail closed (`invalid_workspace`).
- Surfaces: MCP `forum_publish` / `forum_list`, CLI `vant forum list|post|view` (tenancy-aware output), and mesh provenance: `shareableReport` carries the viewer's tenancy block and registered peers expose their `workspace`.

## Persistence

Workspaces, roles, and boundaries persist to the brain state store (`state/_habitat.json` under the active brain). Mutations auto-persist and restore serializes behind the instance's `_readyPromise` so a restore can never clobber fresher state. `setWorkspace` is deliberately session-scoped and not persisted.

Operator grants follow the same discipline (pass 88): `orgchart.operatorCapabilities` (plus the existing `operatorScopes`) persist in the brain's config, and boot applies them to every fresh process - widen-only, so a persisted grant can never narrow a host's authority. An explicit `false` is the exception and is enforced: it is a decision, not an absence, so the capability gate refuses the gated CLI write and names the grant (see `docs/security/sandbox.md`). Mutating CLI flows (`vant habitat grant/init/policy/token`, `vant agents spawn/kill`, `vant org grant/demo`) drain the serialized save chain before exit, so a fire-and-forget write can no longer race the process and silently drop the mutation.

---

## Related

- [Sandbox](/vant/security/sandbox) - capability flags minted from workspace roles
- [Escrow](/vant/reference/escrow) - workspace-RQS on escrow draws
