---
version: 0.8.6
permalink: /getting-started/quick-start
layout: default
title: Quick Start
nav_order: 11
description: Install Vant, configure GitHub sync, and run your first start in about five minutes.
---
# Quick Start

> Get Vant running in 5 minutes

## 1. Install

Install from npm once it is published. The package is named `vant-os`, and it installs the `vant` command. The npm package named `vant` is an unrelated Vue UI library; do not install that one. The 0.8.6 package is not published on npm yet, so `npm install -g vant-os` answers 404 today; until it is published, use the source checkout below or a packed tarball. For a packed tarball, install it in an empty folder with `npm install ./vant-os-0.8.6.tgz` and use `npx vant` for the commands below.

```bash
npm install -g vant-os
vant --version    # prints 0.8.6
```

Prefer a container? Docker Hub currently serves `latest`, `v0.8.4`, and `v0.8.2`; pull a published tag such as `dhaupin/vant:v0.8.4` today. The `v0.8.6` tag will publish `dhaupin/vant:0.8.6` (no leading `v`) when the release is cut, so that tag is not pullable yet. See [Docker](/vant/integrations/docker) for the run command. The steps below assume npm or a source checkout. To work from a source checkout instead:

```bash
git clone https://github.com/dhaupin/vant.git
cd vant
npm ci
npm link        # puts the `vant` command on your PATH
```

## 2. Configure: the first five minutes

```bash
vant init
```

On a fresh install, the wizard writes `config.ini`, a 0600 `.env` with generated keys and the encryption posture, and the operator grant; it collects no secrets. See [Setup](/vant/getting-started/setup#quick-setup) for the exact keys, `.env` loading rules, and environment variables. Existing plaintext installs stay plaintext until `vant init --encrypt-existing`. Put `GITHUB_TOKEN` (repo scope) in `.env` or export it in your shell when you are ready to sync.

With no terminal attached (an agent, a pipe, CI), `vant init` runs those same defaults instead of waiting on prompts you cannot answer:

```bash
vant init --yes                    # or simply: vant init < /dev/null
vant init --repo you/your-brain    # the same defaults, and records the sync repo
```

A piped stdin does the same thing. `--repo <owner/name>` (or `--repo=owner/name`) writes `GITHUB_REPO` into `config.ini`, which is the one value `vant sync` reads from it; without the flag that line stays empty for a hand edit. `--repo` also selects the non-interactive defaults, so `vant init --repo you/your-brain` is the whole first run in one command, and on an existing install it updates just that line and leaves the rest of `config.ini` alone.

`vant setup` is an interactive-only wizard for sync and transport values: it prompts for the GitHub repo and optional stegoframe values, then writes `config.ini` only and does not create `.env` or the operator grant. It needs a terminal: with no TTY attached it refuses (exit 2) and names `vant init --yes --repo you/your-brain` instead of printing a prompt it cannot read, and it writes nothing.

`vant sync` is git-backed: it reads `GITHUB_REPO` from `config.ini` and `GITHUB_TOKEN` (repo scope) from `.env` or your shell, and it refuses outside a git checkout (an npm install is not one).

## 3. Start

Start Vant to load your brain and begin:

```bash
vant start             # Layout check, first-run seed, health check
vant health            # Verify system setup
vant load              # Load active brain files from models/private/<brain>
```

`vant start` seeds the starter brain on a fresh install: `identity.md`, `start.md`, `goals.md`, and `lessons.md`.

To open the dashboard, there is no CLI command. In a repository checkout, run `cd web/dashboard && npm ci && npm run dev` and open `http://localhost:5173/`. In a packed install, run `cd node_modules/vant-os/web/dashboard && npm ci && npm run dev` from the project that installed it and open the same address. The package ships sources only, never a built `dist/`; to build and serve the dashboard from the pod door instead, run `npm ci && npm run build` in `node_modules/vant-os/web/dashboard`, then run `VANT_MCP_SERVE_WEB=node_modules/vant-os/web/dashboard npx vant headless` from the project root and open `http://localhost:3457/`. A global `npm install -g vant-os` has no project `node_modules/vant-os` path; use a source checkout at `web/dashboard` for the dashboard instead. See [Setup](/vant/getting-started/setup#run-the-dashboard-locally) for details.

## 4. Prove it works

```bash
vant qc
```

Nine end-to-end round-trips (memory, sync status, governance, forum, encrypt, horcrux, universe, escrow, config), each in a fresh process. The sync check is skipped outside a git checkout, so that run prints `8 passed, 0 failed, 1 skipped`. Run `vant qc` after `vant start` so the starter brain is seeded first. `9 passed, 0 failed` means the install is wired correctly; anything else names the door that is not.

## 5. Sync (optional)

`vant sync` is git-backed: it needs a `.git` directory with a configured remote, plus `GITHUB_REPO` in `config.ini` and `GITHUB_TOKEN` in the environment or `.env`. A fresh `vant init` directory is not a git repository, and `vant sync` exits 1 there.

```bash
vant sync --push "msg" # Commit and push tracked brain changes from a git checkout after sync setup
```

## Next

- [Agent Onboarding](/vant/getting-started/agent-onboarding) - the wake, work, sleep loop for agents
- [The Brain](/vant/memory/brain) - what the memory files are and where they live
- [MCP Server](/vant/runtime/mcp) - connect any MCP client
- [CLI Reference](/vant/reference/cli) - all commands
- [Ailment Checker](https://vant.creadev.org/ailments) - paste any CLI output here (or `curl 'https://vant.creadev.org/api/ailments/check?q=...'`) and get the known-issue rows back: what it means, how bad it is, where it is tracked