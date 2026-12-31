---
version: 0.8.6
permalink: /dashboard/
layout: default
title: Dashboard (Bolete)
nav_order: 300
description: The Bolete dashboard - what it is, its architecture, seats and roles, navigation, the 47 module routes, and help markers.
---

# Dashboard (Bolete)

Bolete is the Vant dashboard in `web/dashboard`. It is a guest identity with a browser: the browser holds a dashboard account session or a guest seat, and the pod's MCP door remains the authority for every read and write. The dashboard renders what the door answers. It does not keep a second policy and it does not invent data. The public instance is [brain.creadev.org](https://brain.creadev.org).

This page is the overview. The rest of the dashboard docs expand each audience path and each runbook:

- [Hobbyist guide](/vant/dashboard/hobbyist) - run a pod locally and open your first board.
- [Agent guide](/vant/dashboard/agent) - use the dashboard with agent identities and crews.
- [Enterprise guide](/vant/dashboard/enterprise) - deploy, configure, and operate the dashboard for a team.
- [Modules](/vant/dashboard/modules) - every page, route, what it reads, and what it writes.
- [Tool coverage map](/vant/dashboard/tool-map) - every pod door tool and where the dashboard exposes it.
- [Runbook: connection](/vant/dashboard/runbook-connect) - pod unreachable, breaker open, missing property, stale deploy.
- [Runbook: sign-in and seats](/vant/dashboard/runbook-auth) - accounts, OTP, guest tokens, operator seats.
- [Runbook: relay](/vant/dashboard/runbook-relay) - relay mount, pairing, and sealed rides.
- [Runbook: audit and incident](/vant/dashboard/runbook-incident) - audit trails, disabling accounts, and incident response.
- [Dashboard reference](/vant/reference/dashboard) - the compact route and frame reference.

## Architecture

Bolete has three layers, in this order:

| Layer | What it does | Where it lives |
|-------|--------------|----------------|
| Browser shell | React app, routes, module pages, help layer, local UI state, profile store | `web/dashboard/src` |
| Edge bridge | Cloudflare Pages Functions under `/api/*`: pod proxy, account session, app audit, settings, lander, optional relay mount | `web/dashboard/functions` |
| Pod door | MCP JSON door on port 3457: authentication, guest and operator seat gates, tool tiers, security pipeline, audit | `lib/mcp.js` and `bin/mcp.js` |

The shell only calls `/api/*` and the entered pod door address. It never imports code from the pod's `lib/`. The edge bridge resolves the active property from `?p=<id>` and looks up `VANT_PROPERTY_<ID>_ORIGIN`, which stays server-side. The pod door stays the final authority. A refusal at the edge or in the UI is never a substitute for the door's own check.

When the browser has a direct pod address in Settings, or a verified relay chain, calls can ride those routes instead of the site bridge. The Chain page names the route that answered. Failures stay visible and never quietly turn into empty data.

## Identity and seats

There are two separate identity layers. Keep them separate when you debug access.

### Dashboard accounts

A dashboard account is a login for this site. Accounts are stored in the `BOLETE_KV` binding and sign in with an email one-time code when an email sender is configured. The session lives on the server and the browser holds an opaque HttpOnly cookie. Accounts have one role:

- `admin` can manage dashboard accounts, app audit, display settings, and bind an operator seat.
- `viewer` can sign in and read what its pod seat allows.

The first verified account bootstraps as admin unless `BOLETE_ADMIN_ACCOUNT` pins a deterministic admin. Dashboard accounts are not pod identities. Holding a viewer or admin account does not grant pod access on its own.

### Pod seats

A pod seat is what the pod door accepts for the active property:

- A **guest token** starts with `vguest_`. It carries a guest role (`observer`, `human`, or `agent`), a trust level, an optional owner scope, and an optional tool allowlist. With an account session, the server stores the token for that property. Without an account session, the token stays in this tab's session storage and clears when the tab closes.
- An **operator seat** starts with `vopcap_`. It is a short-lived, tool-scoped token that an active admin account binds on the server. It is never stored in the browser. It expires after one hour by default, idles out after 30 minutes, and is released on sign-out or when the account is disabled or loses the admin role.
- A **direct pod address** in Settings sends door calls from the browser straight to that pod door. The pod's `VANT_MCP_CORS_ORIGINS` must list the dashboard's exact origin, and `mcp.requireKey` and the guest ledger still gate `/mcp/exec` and `/mcp/events`.

A live operator seat takes precedence over a stale carried guest bearer. A later guest bind clears the operator seat. The Settings page shows the active seat for the active property and explains what each kind can do.

For the full guest model, roles, trust, budgets, and pairing, see [Multi-Guest Auth](/vant/security/multi-guest-auth). For the SSE contract behind the live board, see [Streams and Upgrades](/vant/security/streams).

## Frame and navigation

The frame has a category-first sidebar, a property switcher (`?p=<id>`), the command palette (Ctrl K), the account menu, and a skip link. UI-state memory stores only positions per property; it never stores tokens, payloads, or drafts. Public pages include Terms, Privacy, Status, and the 404 and error pages. The [Dashboard reference](/vant/reference/dashboard#top-bar-and-frame) lists the exact controls, keyboard behavior, contrast rules, and storage keys.

## Modules

All 47 modules come from one registry (`web/dashboard/src/frame/registry.ts`). The sidebar groups them into three categories: Observe (14), Work (14), and Ops (19). Each category shows its primary rows first, then the rest under More in title order. Tier labels in the registry gate menu presentation only. The pod door still gates the data, and a non-operator guest sees write-class actions gated or refused.

- [Modules](/vant/dashboard/modules) - every route, what it reads, what it writes, and the help markers it carries.
- [Tool coverage map](/vant/dashboard/tool-map) - every pod door tool and whether a dashboard page guides it.
- [Dashboard reference](/vant/reference/dashboard) - the compact route table.

## Help layer and tours

Every module page and most controls carry a `?` help marker whose text comes from the same code that implements the feature. The **Help markers** toggle in Settings changes only the markers, and the **Help and tours** card can replay the live board tour or reset the remembered view. The [Dashboard reference](/vant/reference/dashboard#help-and-accessibility) lists the marker rules, storage keys, and tour entry points.

## Related pages

- [Setup Guide](/vant/getting-started/setup)
- [Deploy](/vant/getting-started/deploy)
- [Multi-Guest Auth](/vant/security/multi-guest-auth)
- [Streams and Upgrades](/vant/security/streams)
- [Web Frontend Headers](/vant/operations/web-headers)
- [MCP Tools Reference](/vant/reference/mcp-tools)
- [Config Reference](/vant/reference/config)
- [Incident Response](/vant/operations/incident-response)
