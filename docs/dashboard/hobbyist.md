---
version: 0.8.6
permalink: /dashboard/hobbyist
layout: default
title: Dashboard for Hobbyists
nav_order: 301
description: Run a Vant pod locally and connect the Bolete dashboard - pod door, direct address, guest token, operator seat, and first board.
---

# Dashboard for Hobbyists

This guide takes you from a local Vant install to a working Bolete board. It assumes one pod on your own machine and no email or Cloudflare setup. For production and team deployment, see [Enterprise guide](/vant/dashboard/enterprise).

## What you need

- Node 20.19 or newer, below 27 (`engines.node` is `>=20.19.0 <27.0.0`).
- A Vant install with the pod files. See [Installation](/vant/getting-started/install).
- A browser on the same machine, or on the same local network if you bind the pod door to that network.

## Step 1: start the pod door

The dashboard talks to the pod's MCP door. Start it from your Vant install. For the local Vite dashboard, set its exact origin before starting the door: `export VANT_MCP_CORS_ORIGINS=http://localhost:5173`.

```bash
vant mcp
```

The default door is `http://localhost:3457` (`127.0.0.1:3457`). The `vant headless` command starts the combined pod: the MCP door and the REST sidecar on port 3456 (`/health`, `POST /call` for any registered tool, and the registered routes; only `/tools` and `/brain` are retired, both 410). Use whichever fits your install. For door authentication, limits, and TLS guidance, see [MCP Server](/vant/runtime/mcp).

Check that the door is up before you open the dashboard:

```bash
curl -s http://127.0.0.1:3457/health
```

The health answer should report `ok`. If you set `VANT_MCP_REQUIRE_KEY=true`, `POST /mcp/exec` and `GET /mcp/events` need a credential. Set the shared key too: `export VANT_AUTH_KEY=<secret>` or `vant config set mcp.apiKey <secret>` before starting `vant mcp`. Without a key, those two endpoints answer `401` with `no_key_configured` and the key gate locks out callers. `GET /health` and `GET /mcp/tools` stay readable.

## Step 2: open the dashboard

Use the hosted dashboard ([Brain Dashboard](https://brain.creadev.org)) if it is available to you, or run the dashboard locally. From a repository checkout, run these commands inside `web/dashboard`:

```bash
cd web/dashboard
npm ci
npm run dev
```

For a local npm install, run the same commands from the project that installed the package, in `node_modules/vant-os/web/dashboard`:

```bash
cd node_modules/vant-os/web/dashboard
npm ci
npm run dev
```

`npm ci` installs the exact pins from `package.json` and `package-lock.json`. Do not use `npm install` for this app. Vite prints the local address, usually `http://localhost:5173`.

To build the dashboard and serve it from the pod door instead, stop the standalone `vant mcp` from Step 1 and run these commands from the project that installed the package:

```bash
cd node_modules/vant-os/web/dashboard
npm ci
npm run build
cd ../../../..
VANT_MCP_SERVE_WEB=node_modules/vant-os/web/dashboard npx vant headless
```

Open `http://localhost:3457/`. The built dashboard and the door share an origin, so that page needs no `VANT_MCP_CORS_ORIGINS` entry. The package ships sources only, never a prebuilt `dist/`. A global `npm install -g vant-os` has no project `node_modules/vant-os` path; use a source checkout at `web/dashboard` for the dashboard instead.

The hosted dashboard is a Cloudflare Pages project with a server-side bridge. The local Vite server has no bridge by default, so direct pod calls and tab-only seats are the useful path for local development. The app shows honest offline states when the bridge is missing.

## Step 3: connect to your pod

Open `/onboarding`. It works before sign-in and has three steps:

1. **Connect to your pod.** Choose **Direct pod address** and enter `http://localhost:3457`. The page checks `<origin>/health` and `<origin>/mcp/tools` from your browser. Before the browser checks can pass, set `VANT_MCP_CORS_ORIGINS` on the pod host to this dashboard's exact origin (for the local Vite dashboard, `export VANT_MCP_CORS_ORIGINS=http://localhost:5173`), comma-separated for more than one origin; unset or empty means no browser origin may call the door. Restart `vant mcp` after setting it. The address is saved only after both checks pass. If the hosting site already has a pod attached by its owner, use **This site's connection** instead.
2. **Add a guest token.** Create a token on the pod host and paste it:

   ```bash
   vant guest issue --name dashboard
   ```

   The command prints the `vguest_` token once. The pod stores only its hash, so copy the token now. The default role is `human`, which can read and write within the guest policy and can ask to spawn agents. Use `--role observer` for a read-only seat or `--role agent` for a working peer.
3. **Open your board.** Once the connection and seat are ready, open the live board at `/`.

If you sign in with a dashboard account, the server stores the guest token for the active property. If you stay signed out, the token lives in this tab's session storage and clears when the tab closes. It is never written to local storage.

The same seat controls are in Settings under **Pod access**. Settings also holds the direct pod address, theme, help markers, relay controls, profile backup, and the help and tours card.

## Step 4: bind an operator seat (optional)

Some admin actions on the dashboard need more than a guest token. Examples are managing dashboard accounts, editing display settings, and running operator-only reads and writes. An operator seat is a short-lived, tool-scoped token bound to an active admin account.

On the pod host, mint one:

```bash
vant guest seat --name dashboard
```

The command prints a `vopcap_` token once. The default lifetime is one hour. In the dashboard, sign in with an admin account, open Settings, and bind the seat. The server verifies the token against the pod before saving it. The token is never stored in the browser.

An operator seat has a fixed allowlist. It covers dashboard lanes such as guest and pairing administration, safe config reads, brain notes and search, memory, chat, forum, carriers and travelers, market, escrow, teams, consensus, nodes, and some status and workspace tools. Host config writes, sudo, and arbitrary tools are refused. See [Multi-Guest Auth](/vant/security/multi-guest-auth) for the allowlist and lifetimes.

## Keep health green after guest commands

On a fresh encrypted install, `vant guest issue` and `vant guest seat` write `.guests.json` and `operator-seats.json` inside the active brain. The files are sealed at rest, and the brain-anchor integrity check sees the new files. `vant health`, `vant doctor`, and `vant start` can then report `brain-integrity` failures (or `brain-at-rest` on a plaintext install) until you seal and re-anchor:

```bash
vant init --encrypt-existing                          # seal any plaintext brain files
vant horcrux anchor "brain changed after guest setup" # refresh the brain anchor
```

After those two commands, `vant health` and `vant doctor` pass again. The 0.8.6 CLI has no dedicated guest-ledger seal or re-anchor verb; this is a known gap tracked separately.

## Your first board

The live board at `/` is the home page. It shows the events this pod produces; work another process does (a CLI command, a second pod) appears in the records, not here. It has:

- **Pod today** cards for the current era, agents, open votes, budgets, and recent audit. Cards that need an operator seat say so instead of calling the pod.
- **Pause** and **Resume**. Pause holds the visible list while events keep arriving. The browser tab title shows the unread count while paused.
- **Filters** for event group, status, and search text. The chosen view stays in the page link as `?event=<family>`, `?status=<value>`, and `?q=<text>`. **Copy link** copies that view link.
- **Saved views** for the current property and seat, kept in browser storage only.
- **Details** and **Pin**. Details opens the full event in a side drawer. Pins keep events at the top when filters change.
- **Reconnect** when the stream stops. Switching property clears the old pod's events, pins, and drawer before the new stream starts.
- **The tour**, which opens on the first connected visit. Replay it from **Tour** in the board header, **Replay the live board tour** in Settings, or `/?tour=1`.

The sidebar starts with three categories: Observe, Work, and Ops. Open a category to see its modules and use the back arrow to return to the category list. **Search** (Ctrl K) opens the command palette for pages, common actions, and door tools.

## Help markers

Bolete ships a help layer. Small `?` markers sit beside fields, filters, summaries, and action buttons. Hover a marker on desktop, or tap it on a touch screen, to read what the control does and what its answer means.

The **Help markers** switch in Settings turns the markers on and off. The switch itself is a personal display preference and is saved in the browser. Turning markers off does not remove page copy or refusal messages. If a marker is missing on a page you use, report it as a documentation bug so the help copy can be added.

Every module page also has a **Docs for this page** link at the top right of the main column. It opens the matching module section in the docs.

## Safe local defaults

- Keep the pod door on loopback (`127.0.0.1`) unless you need another device to reach it. If you bind it wider, put a TLS reverse proxy in front and set the door key. Browser-direct calls need the dashboard's exact origin in `VANT_MCP_CORS_ORIGINS`, comma-separated for more than one origin, before starting `vant mcp`; an unset or empty list means no browser origin may call the door.
- Do not commit `config.ini`, `.env`, guest tokens, operator seat tokens, or channel keys. The dashboard never writes tokens to local storage.
- Use `--role observer` for a read-only browser seat. Use a `--tools a,b` allowlist to narrow a guest further; the allowlist can only narrow the role, never widen it.
- Revoke a lost or retired token with `vant guest revoke <id|name>`. Revocation is immediate and durable across processes.
- Use **Forget tab token** in the account menu or Settings to clear a tab-only token. Use **Sign out** to end a server session and release its bound seats.

## Common early problems

### The dashboard says it is not connected

The page has no usable seat for the active property. Open `/onboarding` or Settings and paste a fresh `vguest_` token. If the token expired or was revoked, issue or bind a new one.

### The pod address check fails

Check that `vant mcp` is running and that `curl http://127.0.0.1:3457/health` answers. The dashboard checks both `/health` and `/mcp/tools`. `mcp.requireKey` does not block this check: the tool list stays readable without a credential, and the key gate applies to `/mcp/exec` and `/mcp/events` only. If `/health` answers but `/mcp/tools` does not load in the browser, set `VANT_MCP_CORS_ORIGINS` on the pod host to the dashboard's exact origin before starting `vant mcp` and try again. Set `VANT_AUTH_KEY` (or `mcp.apiKey`) before you enable the gate, or those two endpoints answer `401 no_key_configured`. Other calls still need a valid seat. An `https` page can reach `http://localhost` in most browsers but cannot reach another plain `http` address on your network.

### The site connection shows a missing property

The hosted bridge has no `VANT_PROPERTY_<ID>_ORIGIN` for the active property. Set it in the Pages project settings, or use Direct pod address for local work. See [Runbook: connection](/vant/dashboard/runbook-connect).

### A write is refused or gated

A guest seat follows guest rules, and the door classifies every tool as read, write, or admin. Read-class tools work for an observer where the module allows. Write-class actions need a suitable seat and are confirmed before they run. Operator-only actions need an admin account with a live operator seat. The refusal names the code and reason. See [Runbook: sign-in and seats](/vant/dashboard/runbook-auth).

### The page says it is out of date

The shell and the bridge are from different deploys. Reload the page to load a matching pair. This usually means a CDN cached one half of a deploy. See [Runbook: connection](/vant/dashboard/runbook-connect).

## Next steps

- [Dashboard overview](/vant/dashboard/) - architecture, seats, and frame behavior.
- [Modules](/vant/dashboard/modules) - what each page reads and writes.
- [Setup Guide](/vant/getting-started/setup)
- [Multi-Guest Auth](/vant/security/multi-guest-auth)
- [MCP Server](/vant/runtime/mcp)
