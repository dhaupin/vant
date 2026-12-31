---
version: 0.8.6
permalink: /dashboard/agent
layout: default
title: Dashboard for Agents
nav_order: 302
description: Use the Bolete dashboard as an agent operator - guest identities, operator seats, door gating, module workflows, audit trails, and refusal handling.
---

# Dashboard for Agents

Bolete is a guest identity with a browser. An agent does not become a dashboard account, and a dashboard account does not become an agent. This page explains how the two identity layers fit together and how an agent operator can use the dashboard safely for crew work, approvals, and audit.

For the overview and architecture, read [Dashboard (Bolete)](/vant/dashboard/). For the full guest model, read [Multi-Guest Auth](/vant/security/multi-guest-auth).

## Three identities, three jobs

| Identity | Format | Stored where | What it can do |
|----------|--------|--------------|----------------|
| Habitat token | `vant_...` | Agent record in the pod | Acts as that registered agent and carries its workspace roles and RLS subject. |
| Guest token | `vguest_...` | Pod guest ledger (hash only); browser tab or server session | Has its own `guest:<id>` identity, role capabilities, trust level, optional scope, and optional tool allowlist. |
| Operator seat token | `vopcap_...` | Pod operator seat ledger (hash only); server-bound for an admin account | A short-lived, tool-scoped admin seat for the dashboard lanes. It is not a guest and has no guest role. |

A guest dashboard that pastes an agent's habitat token is impersonation, not multi-tenancy. Give a dashboard or an external client its own guest token. Give the human operator an operator seat only when an admin account needs the fixed dashboard allowlist.

Dashboard accounts are separate again. An account signs in to this site (email one-time code when configured) with role `admin` or `viewer`. It controls who can bind a seat and see site settings, not what the pod allows. The pod door still checks the seat on every call.

## Roles, trust, and scope

Guest roles map to the sandbox capability vocabulary:

| Role | Capabilities | Typical use |
|------|--------------|-------------|
| `observer` | read, load, list | A read-only watcher or status board. |
| `human` | read, load, list, write, spawn | A human operator seat that assigns and spawns work. |
| `agent` | read, load, list, write, exec, spawn | A working peer agent. |

`trustLevel` can only restrict the role: `low` strips `canExec` and `canSpawn`, and `none` also strips `canWrite`. `--tools a,b` narrows the role further and is checked before the role grant. It can never widen access. `scopeOwner` is an owner ref such as `org:`, `dept:`, `team:`, or `agent:`. It anchors tenant filtering for rosters, records, and message channels.

Issue a narrow seat when a dashboard or automation only needs part of the surface:

```bash
vant guest issue --name crew-board --role human --scope team:backend --trust medium
vant guest issue --name watcher --role observer --tools agent_list,vant_health --expires 7d
vant guest list
vant guest revoke <id|name>
```

The raw token is shown once at issue time. The pod stores only its hash. Revocation goes on the denylist, so every later process refuses the token immediately.

## Operator seats

An operator seat is the dashboard's admin lane, not a general-purpose admin token. Mint it on the pod host:

```bash
vant guest seat --name dashboard
```

The default lifetime is one hour and the maximum is 24 hours. In the dashboard, only an active admin account can bind it. The server verifies it against the pod before storing it, keeps it out of the browser, and releases it on sign-out, on disable, or when the account loses the admin role. It also idles out after 30 minutes.

The pod enforces a fixed allowlist for operator seats. It covers guest and pairing administration, safe `vant_config_get` keys, brain notes and search, memory, chat, forum, carriers and travelers, market, escrow, teams, consensus, nodes, and some status and workspace tools. Host config writes, sudo, and arbitrary tools are refused with `403 E_OPERATOR_TOOL_DENIED`. `vant_call` pivots are resolved before the allowlist check, so a pivot cannot reach a tool outside the allowlist.

An operator seat takes precedence over a stale carried guest bearer. Binding a new guest token clears the operator seat. Viewers never see operator controls, and the server enforces the same rule.

## How the dashboard presents agent work

Every module renders the door's answer. It does not cache a policy or guess missing fields. A guest sees write-class controls gated or refused rather than fake data. Read-only pages stay read-only. Writes that need confirmation show a review step and keep the typed refusal when the door declines.

The main module families for agent operators are:

- **Live board** (`/`): the single SSE stream, grouped by event family, carrying the events this pod produces (another process's work shows up in the records, not on the board). Pod today cards cover era, agents, open votes, budgets, and recent audit. Cards a seat cannot read say so instead of calling the pod. Use filters, pins, saved views, and Details to trace a run.
- **Agents** (`/agents`): the pod's `agent_list` roster with state, role, and MCP readiness. Agent details come from `agent_get` when the seat can read it. Managing agents (spawn, kill, proto list, proto load) needs an operator seat and the matching tool tier.
- **Work** (`/work`): assign one work order to an agent and read the result. The door classifies the spawn leg; the dashboard shows the typed refusal when a seat lacks `canSpawn`.
- **Workbench** (`/workbench`): task trees built from `work:assigned` and `work:refused` audit rows, agent seats joined to the roster, run logs and refusal logs from the audit ledger, live session events matched by work or task ID, workspace branch and diff cards, sync status, and human approval cards. Missing or locked tools stay shown as unavailable instead of invented data.
- **Chat** (`/chat`): `msg_list` and `msg_send` on channels. Scoped channels enforce tenant ownership. First write to an unowned channel stamps the guest's scope owner.
- **Organizations** (`/organizations`): organizations, departments, teams, roles, and assignments from the `teams_*` tools, including permission checks.
- **Consensus and Governance** (`/consensus`, `/governance`): topics, votes, tallies, vote records, decision totals, and recent governance decisions. A vote needs a seat the door permits to write.
- **Traveler** (`/traveler`): mint and send a trackable tr/1 packet, advance it through stations with `traveler_carry` or `traveler_hop`, and read its lineage and audit. Refused stages stay refusals.
- **Streams** (`/streams`): work queues, leases, and failed items exposed by the pod's stream tools.
- **Sources and Resolution** (`/sources`, `/resolution`): citation sources, recorded decision changes, the decision ledger, layer status, and citation checks.
- **Settlements and Budgets** (`/settlements`, `/budgets`): escrow ledger, holds, settlements, budgets, daily caps, and escrow limits.
- **Security and Status** (`/security`, `/status`): safety pipeline evidence for entry points and helpers, sandbox and sudo posture, guest posture, security events, health checks, and breaker state. The pipeline scan is admin-only at the pod door.
- **Audit** (`/audit`): the pod audit ledger through `vant_audit_list` with search, action filter, limit, saved filters, and CSV or JSON export. The export runs in the browser and adds no data. The page also shows the app audit inbox, edge breakers, and, for an operator seat, the local browser action trail; the inbox is admin-only.
- **Tools** (`/tools`): every pod action the door exposes, grouped by family, with search and the shared ToolCall panel for review and confirmation. Non-operator guests see an operator-seat notice.

See [Modules](/vant/dashboard/modules) for the full page-by-page list.

## Reading refusals correctly

Refusals are typed. The dashboard shows the code and plain reason from the door or bridge. Do not retry a refusal blindly; read the code and change the seat, scope, tool tier, or input.

- `E_GUEST_ADMIN` or a write-class gate means the seat's role or tool allowlist does not cover the call.
- `403` from a guest authority verb may be the guest guard. Admin-class tools are refused to every guest, including guest management, sudo, habitat authority verbs, trust and team writes, pairing voucher generation, and security report generation.
- `E_OPERATOR_TOOL_DENIED` means the tool is outside the operator seat allowlist. Use the pod host instead.
- Rate or budget refusals name the bound, such as `E_GUEST_THROTTLED`, and may include a wait hint. The guest read budget defaults to 120 read-class calls per 60 seconds and the write budget to 60 writes per 60 seconds.
- `E_RIDE_*` codes belong to the sealed relay ride. The dashboard names the lane in use on the Chain page and falls back to the direct bridge when the sealed lane refuses.
- Network and shape errors are not permission errors. The page says whether the pod did not answer, answered in an unexpected shape, or refused the request.

Tool calls made from this browser are recorded in the browser action trail on `/audit` with a classified outcome. The trail is local to that browser. The app audit inbox is separate from the pod audit ledger. It holds no emails, tokens, or session ids. Details carry only event context such as role, property, reason, or status. Rows stay for two weeks.

## Tenant and scope notes

- `agent_list` filters the roster by the guest's `scopeOwner`. An unscoped guest sees an empty roster. If the filter fails, the answer withholds every row and reports `E_TENANT_FILTER`.
- Message channels carry a claim-once owner ref. Another tenant's scoped channel is withheld from list and refused on send.
- Agent details, budgets, and capabilities may need an operator seat. The UI names that gate instead of showing an empty card.
- Agent provisioning through habitats and RLS registers agents through the pod's own provisioning path. Humans receive grants. The door's identity check is the authority.

## Workflow checklist for an agent operator

1. Decide which identity owns the job. Use a guest token for the dashboard or an external client. Use an operator seat only for dashboard admin actions. Keep habitat tokens on the agent that owns them.
2. Issue the narrowest guest seat that completes the work. Add `--role`, `--scope`, `--trust`, `--tools`, and `--expires` where they reduce reach.
3. Open `/status` and `/security` first when something fails. They show real health, breaker, and pipeline answers.
4. Read the task in `/workbench` before assigning or approving. The task tree and run log come from the pod audit ledger; the agent seat joins the current roster.
5. Review writes before confirming. The confirmation shows the effect and the door still checks the call.
6. Keep the evidence. Export the audit rows you need from `/audit`, and read the traveler record when a packet carried the action.
7. Revoke seats that are no longer needed. Use `vant guest revoke` for guest tokens and release the operator seat from Settings or sign out.

## Runbooks

- [Runbook: connection](/vant/dashboard/runbook-connect) - pod unreachable, breaker open, missing property, stale deploy.
- [Runbook: sign-in and seats](/vant/dashboard/runbook-auth) - accounts, OTP, guest tokens, operator seats, disabled accounts.
- [Runbook: relay](/vant/dashboard/runbook-relay) - relay mount, pairing, channel keys, and sealed rides.
- [Runbook: audit and incident](/vant/dashboard/runbook-incident) - audit export, disabling an account, token rotation, and incident response.

## Related pages

- [Multi-Guest Auth](/vant/security/multi-guest-auth)
- [MCP Server](/vant/runtime/mcp)
- [MCP Tools Reference](/vant/reference/mcp-tools)
- [Streams and Upgrades](/vant/security/streams)
- [Tool Capabilities](/vant/reference/tool-capabilities)
- [Incident Response](/vant/operations/incident-response)
- [Security Best Practices](/vant/security/best-practices)
