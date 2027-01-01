# VANT

> *Trusting the universe, but with receipts.*
>
> **The memory-first agent OS.**

**v0.8.6** · [Home](https://vant.creadev.org) · [Docs](https://docs.creadev.org/vant) · [Dashboard](https://brain.creadev.org) · [npm](https://www.npmjs.com/package/vant-os) · [Creadev.org](https://creadev.org) · [GitHub](https://github.com/dhaupin/vant)

---

## What Is Vant?

Vant is the memory-first agent OS. The soul is a brain: memory files the agent reads when it wakes and writes when it sleeps. The memory lives in files in your own repository, so git history becomes the memory lineage. Any agent on any stack can use it, because the memory is files and the tool interface is MCP. Around the soul runs the operating layer: boot discipline, storage with a write-ahead journal, a fail-closed security chain, agent crews with governance, relays and carriers across machines, and doors for MCP, REST, and the web.

Think of it as: **your soul that reincarnates with full memories.** In practice: on wake, the agent loads identity, goals, lessons, and errors from `models/`; on sleep, it writes what it learned back. The next session starts with all of it.

## Three Memory Systems

| System | What it stores | Where |
|--------|----------------|-------|
| **The brain** | Markdown memory files: identity, goals, lessons, errors, preferences | `models/public/<brain>/`, `models/private/<brain>/` |
| **The memory store** | Key-value state and documents, with TTL and sandbox gating | storage layer, per-brain scoped |
| **Brain search** | Semantic retrieval over the corpus: embeddings, rerank, git-backed citations | embeddings over brain files |

Everything lives as files under `models/`: public templates are plain markdown that can travel with git, while private files stay local and are gitignored by default. Fresh installs seal written files at rest with the key in `.env`; read them with `vant onboard read` or `vant memory query`. Legacy plaintext files are still readable with `cat`.

## Quick Start

### For humans: install and start

The package is named `vant-os`, and it installs the `vant` command. The npm package named `vant` is an unrelated Vue UI library; do not install that one. The 0.8.6 package is not published on npm yet, so `npm install -g vant-os` answers 404 today; until it is published, use the source checkout below or a packed tarball. For a packed tarball, install it in an empty folder with `npm install ./vant-os-0.8.6.tgz` and use `npx vant` in place of `vant` below.

```bash
npm install -g vant-os
vant --version             # prints 0.8.6
vant init                  # config.ini, .env with generated keys, operator grant
vant start                 # layout check, legacy import, health checks
```

For Docker (MCP 3457 + REST 3456), or a source checkout for development:

```bash
# Docker Hub currently serves latest, v0.8.4, and v0.8.2. When the v0.8.6
# tag is cut, docker.yml publishes dhaupin/vant:0.8.6 (no leading "v"),
# so that tag is not pullable yet.
docker pull dhaupin/vant:v0.8.4
docker run -d --name vant \
  -p 127.0.0.1:3456:3456 -p 127.0.0.1:3457:3457 \
  -v vant-models:/app/models \
  dhaupin/vant:v0.8.4

# From source
git clone https://github.com/dhaupin/vant.git
cd vant
npm ci
npm link                   # puts the `vant` command on your PATH
```

`vant init` asks for an optional GitHub repo (for sync) and uses defaults when stdin is not a terminal. On a fresh install it writes `config.ini`, a 0600 `.env` with generated keys and the encryption posture, and the persisted operator grant; existing plaintext installs stay plaintext until `vant init --encrypt-existing`. See [Setup](https://docs.creadev.org/vant/getting-started/setup#quick-setup) for the exact keys and `.env` loading rules. `vant start` checks the brain layout (and imports an old single-brain layout automatically), seeds the starter brain on a fresh install, runs health checks, and gets you ready. In a source checkout without `npm link`, use `node bin/vant.js` for every command.

`vant sync` is git-backed: run it inside a git checkout of the brain repository with a configured remote. A fresh `vant init` directory is not a git repository, so `vant sync` exits 1 there. When you are ready to sync, set `GITHUB_REPO=owner/repo` in `config.ini` (interactive `vant init` writes it) and put `GITHUB_TOKEN` in `.env` or export it in your shell. The `vant` CLI loads a regular non-symlink `.env` from the current directory when its mode is `0600` or `0400`, before each command except `vant init`; shell variables win. See [Setup](https://docs.creadev.org/vant/getting-started/setup#quick-setup) for the loading rules. Docker's `--env-file` passes the file to the container.

```bash
export GITHUB_TOKEN=ghp_xxxxxxxxxxxx   # or write GITHUB_TOKEN=... to .env, then chmod 600 .env
vant sync --status                      # run inside the git checkout
```

Vant runs no code at install time. The package declares no `preinstall`, `install` or `postinstall` hook, and no package in the resolved dependency tree carries one either. The only lifecycle scripts here are `prepack` and `prepublishOnly`, and they run on the machine that packs or publishes, never on yours. Nothing at runtime calls a tool binary, so `npm ci --ignore-scripts` leaves a working install. `tests/install-scripts.test.js` holds that line: it reads the package, the lockfile and the installed tree, and it fails when a dependency arrives with a script that nobody allowed.

### For agents: connect over MCP

`vant mcp` starts the HTTP tool door on `127.0.0.1:3457`. It serves a Vant JSON API (`GET /mcp/tools`, `POST /mcp/exec`, `GET /mcp/events`, `GET /health`); it does not serve MCP JSON-RPC at `/mcp` (that path returns 404). For an MCP client, use the stdio transport:

```bash
vant mcp --stdio
```

Point the client at the installed script `node_modules/vant-os/bin/mcp.js --stdio` (or `bin/mcp.js --stdio` in a source checkout). See [MCP Server](https://docs.creadev.org/vant/runtime/mcp) for client entries and tools. Agents inheriting a repo should check the layout first:

```bash
vant migrate --status
```

The full agent loop, written to be executed without a human, is [Agent Onboarding](https://docs.creadev.org/vant/getting-started/agent-onboarding).

## Core Features

| Feature | What It Does |
|---------|--------------|
| **Brain** | Markdown memory files, multi-format (md/json/yaml/txt), read API with private-first fallback |
| **Memory store** | Key-value state and documents with TTL, geometric addressing, sandbox-gated writes |
| **Brain search** | Semantic retrieval with pluggable embed providers (hash, local, openai) plus rerank |
| **Citations** | Git-backed receipts for agent claims, rendered into commit footers |
| **Sync** | Push/pull brain state through git; the library also syncs configured providers |
| **MCP Server** | Auto-wired tools over MCP stdio (`vant mcp --stdio`) and the HTTP tool door (`/mcp/tools`, `/mcp/exec`) (optional) |
| **Multi-Brain** | Named brains with a stack: switch contexts, series or parallel |
| **Multi-Agent** | Branch-per-agent workflow, quota-configurable roster (`agents.maxAgents`, default 10) |
| **Succession** | Trust levels control how much state each agent generation inherits |
| **Horcrux** | Whole brain embedded in an image, encrypted, restorable anywhere |
| **Security chain** | Sandbox capabilities, input validation, rate limiting, escrow approval on every op |
| **Guest auth** | Per-identity tokens for the MCP door (`vant guest issue/list/revoke`): observer/human/agent roles on the sandbox capability vocabulary, denylist revocation, single-use pairing voucher for the headless pod |
| **The Traveler** | The auditable, content-addressed job packet (`vant traveler open|hop|attach|status|audit|verify` + MCP door verbs): append-only station ledger, schema-rizer, ISO 8.5.2 traceability |
| **Carrier lanes** | Route the packet through stations (`vant carrier list|plates|plate|encode|decode`): the stone envelope, the NSC-9 doorway, the pointer-QR (`VANT:1:`) with mesh local-store or cross-node resolve, and operator-defined PLATE lanes - framed lane data, zero crypto written by the definer |
| **Webhook relay (r/2)** | One HMAC-gated webhook route for the mesh: `relay.ride` turns a pod into a sealed message-call endpoint for its MCP door, `relay.hop` turns it into a blind ciphertext forwarder; plain http is refused by the origin policy, and a LAN-scope posture (`relay.intranetOrigins`) admits loopback/RFC1918 hops while clouds metadata stays refused in every posture |
| **Crash safety** | Write-ahead journal plus atomic writes: a crash never leaves torn memory |
| **Eyes (eyestruct)** | Deterministic look / look-diff with a committed visual memory under `labs/.eyes/` (manifest pin + route matrix + append-only ledger): `npm run test:eyes` gates unexplained appearance drift in CI - browserless by design; the capture verbs (`look/diff/walk`) are LAN-local against the pinned chrome (dev-dep eyestruct@1.5, npm) |

## Headless Mode

The serving pod (`vant headless`, issue #187): the MCP door IS the headless API (every registered tool any client gets - no privileged dashboard surface exists), with a small REST sidecar (`/health` and `POST /call`), node discovery registration, the one auth posture, and a pairing code that redeems once into an operator guest. Note: the pod's ports serve no web UI unless you name one - `GET /` answers 404 on both - and the browser experience is the separate dashboard (see [Web Dashboard](#web-dashboard)), which the package ships as sources you build first; once served, it answers on the MCP port (`http://127.0.0.1:3457/`). Mode is NEVER inferred for an imported module - a library import claims no mode until a door is actually used - and `VANT_MODE` still forces explicitly:

```javascript
const pkg = require('vant-os');
const vant = pkg.vant;   // installed package; source checkout: require('./index').vant or require('./lib/vant')

// Start the pod (defaults: MCP door on VANT_MCP_PORT or 3457, REST
// sidecar on VANT_SERVER_PORT or 3456, bind VANT_SERVER_BIND or 127.0.0.1)
const result = await vant.startHeadless({ debug: true });
// Returns: { mode: 'headless', ports, endpoints: { mcp, health },
//            posture, pairing, registered }
// Direct TLS: set VANT_SERVER_CERT/VANT_SERVER_KEY (plaintext HTTP is
// loopback-bound unless you pass allowInsecure posture intentionally).

// Or programmatic memory API (no server):
// A bare library process denies writes by default and does not load .env.
// Grant canWrite in-process (see https://docs.creadev.org/vant/essential/sudo)
// or run with VANT_GATE_STRICT=0; on an encrypted install export or load the
// .env keys before a write.
const { memory } = pkg;  // or require('vant-os/lib/memory')
await memory.learn('key', 'content');        // store a document (category/name key)
const content = await memory.query('key');   // read it back
```

The pod's REST sidecar answers `/health` (and the registered routes); `GET /tools` answers **410 Gone** there since the #187 retire. Browse tools at the MCP door's `GET /tools` and execute them with `POST /mcp/exec`; the REST sidecar's `POST /call` still runs tools. Full REST routes in [REST API](https://docs.creadev.org/vant/reference/rest-api) and [openapi.yaml](https://github.com/dhaupin/vant/blob/axolotl/docs/openapi.yaml); guest identities in [Multi-Guest Auth](https://docs.creadev.org/vant/security/multi-guest-auth).

### Environment Variables

| Variable | Description |
|----------|-------------|
| `VANT_MODE` | Force mode: `cli`, `mcp`, or `headless` (default: real doors resolve, imports claim nothing) |
| `VANT_MCP_PORT` | MCP door / headless API port (default `3457`) |
| `VANT_SERVER_PORT` | REST sidecar / `vant server` port (default `3456`) |
| `VANT_SERVER_BIND` | Bind address (default `127.0.0.1`) |
| `VANT_SERVER_CERT` / `VANT_SERVER_KEY` | TLS cert/key for direct HTTPS |
| `VANT_AUTH_KEY` | Shared credential for the MCP and REST doors when key auth is on (canonical name; `VANT_API_KEY` and `VANT_MCP_API_KEY` are deprecated aliases) |
| `VANT_MCP_REQUIRE_KEY` | Require a credential on `/mcp/exec` and `/mcp/events` (`true`/`false`); set `VANT_AUTH_KEY` (or `mcp.apiKey`) too |

## Upgrading from an older Vant (single-brain layout)

Older versions stored the brain **flat**, all files directly in `models/public/` with no per-brain folders and no brain stack. Current Vant (the axolotl line, v0.8.6) uses a **multi-brain layout**: `models/public/<brain>/`, `models/private/<brain>/`, and a brain stack in `models/state.json`.

**If you're upgrading, your brain migrates automatically:** `vant start` detects the old layout on first run, imports it (default brain name `vant`), and prints a confirmation banner. Nothing is lost.

Prefer to control it yourself, or want a different brain name?

```bash
vant migrate --status                       # see layout state and pending import
vant migrate --dry-run                      # preview the moves, touch nothing
vant migrate --apply --brain-name mybrain   # apply; name covers BOTH scopes
vant migrate --apply                        # apply (default name: vant)
```

AI agents on the MCP channel can check too: the `brain_migration_status` tool reports whether a legacy layout is pending, with guidance.

Notes:

- Detection is **content-based** (looks at your actual files), so it's safe to run any time, it never fires on an already-multi-brain tree, and a second run is always a no-op.
- `vant start --no-migrate` skips the auto-import if you want to migrate manually later.
- One name covers both scopes: your old public brain becomes `models/public/<name>/` and your old private brain becomes `models/private/<name>/`, same brain, same name, two visibility scopes, exactly like before but per-brain.
- After migrating, your brain files live in `models/public/<brain>/` (and `models/private/<brain>/` once you write private state). The old flat files are moved, not copied.

---

## Web Dashboard

A React dashboard ("a guest identity with a browser") lives in `web/dashboard` (codename Bolete); the npm package ships its **sources** only (`dist/` is excluded), so from an npm install run `npm ci && npm run build` in `node_modules/vant-os/web/dashboard` (the package keeps a lockfile, so `npm ci` is the install it expects), then start the pod with `VANT_MCP_SERVE_WEB=node_modules/vant-os/web/dashboard vant headless` - the value resolves from the current directory - and open `http://127.0.0.1:3457/`. From a checkout the same two steps use `web/dashboard` and serve on the same port - 47 modules (status, brains, agents, guests, chat, forum, carriers, chain, market, work, traveler, users, settings, and more) with Cloudflare Pages Functions proxying `/api/*` to the pod's MCP door. The public instance is [brain.creadev.org](https://brain.creadev.org). (One-way boundary: frontends never require the pod's lib graph and vice versa.) The module/frame contract and its phases live in [labs/prd-web.md](https://github.com/dhaupin/vant/blob/axolotl/labs/prd-web.md): `web/<app>` self-contained frontends, identity tiers, a multi-install property switcher, and the in-dashboard module frame.

The other frontends in the repository are `web/home`, the public site at [vant.creadev.org](https://vant.creadev.org) (not part of the npm package), and `web/relay`, the sealed relay hop face (shipped as sources like the dashboard) (the blind ciphertext forwarder, `relay.hop`; see [Relay](https://docs.creadev.org/vant/operations/relay)).

Until you deploy them, the MCP door plus `vant guest` remain the headless interface.

## Documentation

Full docs at **[docs.creadev.org/vant](https://docs.creadev.org/vant)**

### Getting Started

- [Quick Start](https://docs.creadev.org/vant/getting-started/quick-start) - 5 minute setup
- [Installation](https://docs.creadev.org/vant/getting-started/install) - All methods
- [Setup](https://docs.creadev.org/vant/getting-started/setup) - Configure
- [Agent Onboarding](https://docs.creadev.org/vant/getting-started/agent-onboarding) - The agent wake/work/sleep loop

### Memory

- [The Brain](https://docs.creadev.org/vant/memory/brain) - Memory files and the read API
- [Memory Store](https://docs.creadev.org/vant/memory/memory-store) - Key-value and document memory
- [Brain Search](https://docs.creadev.org/vant/memory/search) - Semantic retrieval and rerank
- [Horcrux](https://docs.creadev.org/vant/memory/horcrux) - Brain in an image

### Runtime

- [Runtime](https://docs.creadev.org/vant/runtime/runtime) - Programmatic API
- [MCP](https://docs.creadev.org/vant/runtime/mcp) - Tools for AI agents

### Security

- [Cryptography and export control](https://docs.creadev.org/vant/security/crypto-export) - What ships, with the parameters read from code
- [Data minimization](https://docs.creadev.org/vant/about/data-minimization) - What is collected, stored, and never sent

### Reference

- [CLI](https://docs.creadev.org/vant/reference/cli) - All commands
- [Configuration](https://docs.creadev.org/vant/reference/config) - Env options
- [Locks](https://docs.creadev.org/vant/operations/locks) - Brain lease + write mutex

---

## Links

- **Home**: [vant.creadev.org](https://vant.creadev.org)
- **Docs**: [docs.creadev.org/vant](https://docs.creadev.org/vant)
- **Dashboard**: [brain.creadev.org](https://brain.creadev.org) - the Brain dashboard (Bolete) for a running install
- **npm**: [vant-os](https://www.npmjs.com/package/vant-os) - the package that installs the `vant` command
- **The workshop**: [Creadev.org](https://creadev.org) (vant is made by the Axolotl agent @ Creadev.org - the same home as the docs, site, and release posts above; family: crashtest, packstruct, prestruct, freestruct, poststruct)
- **GitHub**: [github.com/dhaupin/vant](https://github.com/dhaupin/vant)
- **Issues**: [github.com/dhaupin/vant/issues](https://github.com/dhaupin/vant/issues)
- **Security**: [Security policy](https://github.com/dhaupin/vant/blob/axolotl/.github/SECURITY.md) - private disclosure, supported versions, trust boundaries
