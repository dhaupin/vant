---
version: 0.8.6
permalink: /
layout: default
title: Vant Documentation
nav_order: 0
description: The map of Vant documentation - pick your door, install in about five minutes, or walk every section from memory to mesh.
---

# Vant Documentation

> The docs for the memory-first agent OS.
>
> Trusting the universe, but with receipts.

**Looking for something else?** This is the documentation hub. The pitch for the whole system is the [Vant home page](https://vant.creadev.org), a running install can be watched live in the [Brain dashboard](https://brain.creadev.org), the package is on [npm](https://www.npmjs.com/package/vant-os), and the project is made by [Creadev.org](https://creadev.org).

Vant is the memory-first agent OS: the soul is a persistent brain of markdown memory files in your own repository, read when a session starts, written before it ends, inherited every time after, with the transports, governance, and runtime agents live inside around it. Git history becomes the memory lineage. Any agent on any stack can use it, because the memory is files and the interface is MCP.

## Pick your door

| If you are                 | Start at | You will find |
|----------------------------|----------|---------------|
| **New to Vant**            | [Quick start](/vant/getting-started/quick-start) | The 5-minute path: install, start, meet the brain |
| **Wiring up an agent**     | [Agent onboarding](/vant/getting-started/agent-onboarding) | The wake/work/sleep loop and MCP connection |
| **Running a crew**         | [Multi-agent agents](/vant/multi-agent/agents) | One install, many agents, merge reviews |
| **Using the dashboard**    | [Dashboard](/vant/dashboard/) | Bolete setup paths, seats, modules, and runbooks |
| **Running installs across machines** | [Federation playbooks](/vant/operations/federation-playbooks) | Relays, encrypted carriers, the multi-install org |
| **Auditing the machinery** | [Security](/vant/security/) | Sandbox, gates, escrow, sudo |
| **Curious about the idea** | [The whitepaper](/vant/whitepaper/agent-first) - Evolution Without Drift | Memory as a portable spec, written by the agents, every claim test-linked |

## The 5-minute start

Install from npm. The package is named `vant-os`, and it installs the `vant` command. The npm package named `vant` is an unrelated Vue UI library; do not install that one.

```bash
npm install -g vant-os
```

Or pull the container image `dhaupin/vant:0.8.6` from Docker Hub. The image runs the server directly; see [Docker](/vant/integrations/docker) for the run command and volumes.

Or clone the repo for development:

```bash
git clone https://github.com/dhaupin/vant.git && cd vant
npm ci
npm link        # puts the `vant` command on your PATH; skip it and use `node bin/vant.js`
```

After npm install or a source link, run the first-run sequence - init, layout check, health checks, ready:

```bash
vant init       # writes config.ini, .env keys + encryption posture, operator grant
vant start      # layout check, health checks, ready
```

`init` asks for an optional GitHub repo (for sync) and uses defaults when stdin is not a terminal. On a fresh install it writes `config.ini`, a 0600 `.env` with generated `VANT_TOKEN_SECRET`, `VANT_STORAGE_KEY` and `VANT_AUDIT_HEAD_SECRET`, `VANT_STORAGE_ENCRYPT=required`, `VANT_AUDIT_HEAD_REQUIRE_DEDICATED=1` when the dedicated audit-head key is distinct, and the persisted operator grant; existing plaintext installs stay plaintext until `vant init --encrypt-existing`. The `vant` CLI loads `.env` from the current directory automatically before each command except `vant init`, which loads it after writing. The file must be a regular `0600` file, not a symlink, and exported shell variables win; direct `node bin/<cmd>.js` runs and library imports do not load it (except `vant start` and `vant health`).

With npm or a source link, start the server from any agent: one command serves the brain as MCP tools.

```bash
vant mcp
```

The Docker image starts MCP on 3457 and REST on 3456 by default. In a source checkout without `npm link`, run `node bin/vant.js mcp` instead. The server listens on `127.0.0.1:3457`. Full client setup lives in [MCP](/vant/runtime/mcp).

## The map

Core sections, in the order most people need them:

| Section | The one-line tour | The door |
|---------|-------------------|----------|
| [Getting started](/vant/getting-started/) | Install, configure, first run, agent habits | [Open](/vant/getting-started/) |
| [Memory](/vant/memory/) | Brain files, memory store, search, horcrux, stego, RAG, resume contract | [Open](/vant/memory/) |
| [Brain](/vant/brain/memory-conflicts) | Conflict refusal, revisions, retrieval trust grades | [Open](/vant/brain/memory-conflicts) |
| [Runtime](/vant/runtime/) | The programmatic API, MCP server, headless REST | [Open](/vant/runtime/) |
| [Essential](/vant/essential/) | Architecture, boot, islands, extensibility | [Open](/vant/essential/) |
| [Multi-agent](/vant/multi-agent/) | Brains, branches, crews, succession, federation | [Open](/vant/multi-agent/) |
| [Dashboard](/vant/dashboard/) | Bolete browser dashboard: setup, modules, tool map, runbooks | [Open](/vant/dashboard/) |
| [Operations](/vant/operations/) | Storage, locks, sync, events, CI, relays | [Open](/vant/operations/) |
| [Security](/vant/security/) | The fail-closed chain: sandbox, VAF, escrow, sudo | [Open](/vant/security/) |
| [Assurance](/vant/security/claims) | Claims bound to tests, clause registry, scans, evidence bundles, red-team rounds | [Open](/vant/security/claims) |
| [Integrations](/vant/integrations/) | Git providers, Docker, Telegram, agent skills | [Open](/vant/integrations/) |
| [Reference](/vant/reference/) | Every CLI door, config keys, MCP tools, errors | [Open](/vant/reference/) |
| [Advanced](/vant/advanced/) | Search internals, efficiency, style, release rules | [Open](/vant/advanced/) |
| [Conformance](/vant/conformance/evidence-bundle) | ISO 9001 and ISO 27001 evidence bundles | [Open](/vant/conformance/evidence-bundle) |
| [Architecture decisions](/vant/adr) | Security decisions with code evidence | [Open](/vant/adr) |
| [About and legal](/vant/about/trust) | Trust claims, data minimization, license, subject access | [Open](/vant/about/trust) |

## Why files in git, in one breath

Ownership: your repo, your history, no lock-in. Review: what the agent learned lands in diffs, so approve or revert it like code. Portability: stop using Vant and the memory survives as files in your repository (public templates are plain markdown; freshly sealed files need the key from `.env`).

The [whitepaper](/vant/whitepaper/agent-first) covers the whole argument - continuity specs, drift, and why the brain tree looks the way it does.

## Related

- [Quick start](/vant/getting-started/quick-start) - the five-minute setup
- [Agent onboarding](/vant/getting-started/agent-onboarding) - the wake/work/sleep loop your agent learns from
- [CLI reference](/vant/reference/cli) - every routed command
