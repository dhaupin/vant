---
version: 0.8.6
permalink: /reference/config
layout: default
title: Configuration
description: Configuration reference - config keys, defaults, and where they take effect.
nav_order: 112
---
# Configuration

Vant has one runtime config layer, per-brain config files, environment variables, and the operator's flat `config.ini`. `lib/config.js` reads the ini too, so `vant config get` and the runtime answer the same question about a key the operator set there.

## Config precedence

`lib/config.js` resolves keys in this order (highest first):

| # | Surface | Where it lives | Lifetime | Set via |
|---|---------|----------------|----------|---------|
| 1 | **Runtime flags** | in-process `_flags` map in `lib/config.js` | dies with the process | `config.setFlag()` inside a running runtime |
| 2 | **Exported env var** | `process.env` for a key in `ENV_REGISTRY` | process | `.env`, shell, container env |
| 3 | **Brain config** | `models/private/<brain>/config.json` | persists, per brain | `vant config set <key> <val>` |
| 4 | **Global config** | env-derived defaults plus `vant.config.js` | process | `vant.config.js` (path override: `VANT_CONFIG`) |
| 5 | **Declared env channel** | `process.env` for the key's own `ENV_REGISTRY` row | process | shell, container env |
| 6 | **`config.ini`** | the flat `KEY=VALUE` file in the project root | persists, per install | `vant init`, `vant setup`, by hand; path override `CONFIG_PATH` |
| 7 | **Built-in defaults** | the literals in `load()` and domain getters | - | - |

Rules that matter in practice:

1. A runtime flag wins over everything else.
2. The `vant` CLI loads a regular, non-symlink `.env` with mode `0600` or `0400` from the current directory before every command except `vant init`, which loads it after writing. Exported shell variables win over values in `.env`. Direct `node bin/<cmd>.js` runs and library imports do not load it (except `bin/health.js` and `bin/start.js`). See [Environment](/vant/security/environment).
3. For a key registered in `ENV_REGISTRY`, an exported env var wins over the persisted brain config. An unset env var gets no vote.
4. `get(key, defaultValue, { brain })` reads that named brain's config before falling through to global config.
5. `vant.config.js` is read as data in a null-prototype VM context with code generation disabled. It cannot `require` modules or reach the host process.
6. `vant config set` persists to the current brain's `config.json` and keeps the in-process flag round-trip. Dedicated accessors such as `mcpRequireKey()` follow the same ladder.
7. A domain getter (the clamped knobs: `rag.*`, `vector.*`, `sync.*TimeoutMs`, `wal.enabled`, `nature.*`) answers before the raw channels, because the getter owns the clamp: `vant config get rag.limitMax` reports the value the runtime enforces, not the raw env text.
8. **Documented exceptions.** Two families answer from somewhere other than the generic channel, and they are named here so the next change does not "fix" a working row. The domain getters in rule 7 are one. The other is the **bespoke-default rows**: a row whose dedicated accessor owns its default, so `get(key)` answers `null` while the accessor answers the value. Routing one of these through the generic channel would double-source the default - the round-394 defect ("a declared knob with no reader") in reverse. The list is data in `lib/config.js` (`config.bespokeDefaultRows()`) and a pin re-measures it, so adding or dropping a member without this page moving fails the wall: `keychain.enabled`, `webhook.port`, `webhook.bind`, `health.port`, `health.bind`, `brain.softBytes`, `brain.hardBytes`, `webhook.corsOrigins`, `server.corsOrigins`, `mcp.corsOrigins`, `webhook.replayTtlMs`, `webhook.tslessAllow`.
9. A declared key reads back whichever spelling the operator used. `github.repo` resolves `VANT_GITHUB_REPO`, then `GITHUB_REPO` in `config.ini`; `vant config get GITHUB_REPO` answers the same value, and `vant config get github` shows the section with the same leaves filled in.

## Config files and the `.ini` question

`lib/ini.js` is the one flat-ini reader. `lib/config.js`, `lib/sync-readiness.js` and `bin/sync.js` all read through it, so a key set in `config.ini` has one meaning.

The dialect is flat `KEY=VALUE` lines, `#` or `;` comments, blank lines skipped, the first `=` splits. Sections are not part of it. A value that is only a placeholder (`${VAR}`, or the example's `your-username/your-repo`) reads as NOT SET to the sync readiness check, while `vant config get` still prints the literal, because that is what the file says.

| Path | Owner | What it does |
|------|-------|--------------|
| `models/private/<brain>/config.json` | `lib/config.js` | Per-brain persisted settings, mode `0600` when written by Vant. `vant config get/set` reads and writes this file. |
| `vant.config.js` | `lib/config.js` | Optional JS object exported as data; path override `VANT_CONFIG`. |
| `config.ini` | `lib/ini.js` via `lib/config.js`, `bin/sync.js`, `bin/setup.js`, `bin/init.js` | `vant setup` and `vant init` write it as an install record. `vant config get <key>` reads the declared keys from it, and `bin/sync.js` reads `GITHUB_REPO` from it (override path with `CONFIG_PATH`). |
| `config.example.ini`, `settings.example.ini` | - | Reference cards for key names. No runtime module reads `settings.ini` or `mood.ini`. |

Persist runtime settings with `vant config set <key> <value>` or an environment variable. Do not put secrets in `config.ini`; `GITHUB_TOKEN` is read from the environment, and the auth resolver reads `VANT_AUTH_KEY`, the optional OS keychain (`VANT_KEYCHAIN`), its deprecated aliases (`VANT_API_KEY`, `VANT_MCP_API_KEY`), or persisted `mcp.apiKey`.

## Environment variable inventory

`lib/config.js` registers two inventories:

- `ENV_REGISTRY`: 96 general runtime env vars, with key mapping, type, fallback, and secret flag. This powers `vant config list env`, `vant config get`, and typo detection.
- `PER_DOMAIN_ENV`: 96 module-owned vars (for example `VANT_SUDO_*`, `VANT_STORAGE_*`, `VANT_MESH_*`, and `VANT_AUDIT_*`). The owning module is the reader of record.

`vant config list env` prints the live resolved values (secrets masked by default). The counts above describe this release; the command output is the source of truth for an installed tree.

### GitHub sync

`vant sync` is manual and explicit. On GitHub.com, do not poll; sync by hand.

| Variable | Required | Description |
|----------|----------|-------------|
| `GITHUB_TOKEN` | For sync | GitHub PAT with repo scope. Read from env only; never written to `config.ini`. |
| `GITHUB_REPO` | For sync | `owner/repo` read from `config.ini` by `bin/sync.js`, and by `vant config get github.repo` / `vant config get GITHUB_REPO`. The `VANT_GITHUB_REPO` env var is the same key's declared channel. |
| `GITHUB_BRANCH` | No | Template field in `config.ini` only; `vant sync` does not read it. Use `--branch <name>` or the current git branch. |
| `CONFIG_PATH` | No | Path `bin/sync.js` reads for `GITHUB_REPO` (default `config.ini`). |
| `VANT_GITHUB_TOKEN` | No | Registered alias for the GitHub token getter. `GITHUB_TOKEN` is the usual value. |

### Other git providers

Provider tokens are registered so `vant config list env` reports them as known vars. The provider modules keep their own readers of record.

| Variable | Required | Description |
|----------|----------|-------------|
| `GITLAB_TOKEN` | For GitLab | GitLab personal access token. |
| `GITLAB_URL` | No | GitLab instance URL (default `https://gitlab.com`). |
| `GITEA_TOKEN` | For Gitea | Gitea access token. |
| `GITEA_URL` | No | Gitea instance URL (default `https://gitea.com`). |
| `BITBUCKET_TOKEN` | For Bitbucket | Bitbucket access token. |
| `GIT_TOKEN` | No | Generic self-hosted git token. |

### MCP door

| Variable | Required | Description |
|----------|----------|-------------|
| `VANT_MCP_PORT` | No | MCP server port (default `3457`). |
| `VANT_MCP_BIND` | No | MCP bind address (default `127.0.0.1`). |
| `VANT_MCP_CORS_ORIGINS` | No | Comma-separated exact origins allowed to call the pod door from a browser; unset or empty means no browser origin may call the door. Set it in the pod environment or `.env`, or persist `mcp.corsOrigins` with `vant config set mcp.corsOrigins <origin>`, before starting `vant mcp` or `vant headless`. |
| `VANT_MCP_REQUIRE_KEY` | No | Require a credential on `/mcp/exec` and `/mcp/events` (`true`/`false`). Equivalent to brain config `mcp.requireKey`. |
| `VANT_MCP_API_KEY` | No | API key for MCP authentication (registered as `mcp.apiKey`); the door auth resolver also treats it as a deprecated alias for `VANT_AUTH_KEY`. |
| `VANT_MCP_SERVE_WEB` | No | Frontend directory containing `dist/index.html` for Mode B static serving (`mcp.serveWeb`). |
| `VANT_MCP_RATE_LIMIT` | No | Per-client MCP door rate limit: requests per 30-second window (default `240`; `0` disables). |
| `VANT_MCP_TRUST_PROXY` | No | Alias of `VANT_TRUST_PROXY` (kept for existing deployments). |
| `VANT_TRUST_PROXY` | No | Trust proxy forwarding headers for the client identity (rate limits, blocks). Unset: the socket peer. Set `1`/`true` ONLY behind a proxy that overwrites the header. |

### REST server and health

| Variable | Required | Description |
|----------|----------|-------------|
| `VANT_SERVER_PORT` | No | REST/server port (default `3456`). |
| `VANT_SERVER_BIND` | No | Bind address (default `127.0.0.1`). |
| `VANT_SERVER_CERT` | No | TLS certificate path. |
| `VANT_SERVER_KEY` | No | TLS key path. |
| `VANT_SERVER_INSECURE` | No | Set to `1` to allow plaintext HTTP off loopback explicitly. |
| `VANT_SERVER_AUTH_REQUIRED` | No | Set to `1` to require the server API key. |
| `VANT_SERVER_CORS_ORIGINS` | No | Comma-separated browser origins allowed to call the server. Empty means no cross-origin access. |
| `VANT_HEALTH_PORT` | No | Health/metrics HTTP port (default `3468`). |
| `VANT_HEALTH_BIND` | No | Health HTTP bind address (default `127.0.0.1`). |
| `VANT_AUTH_KEY` | No | Canonical transport API key. `VANT_API_KEY` and `VANT_MCP_API_KEY` remain accepted aliases. |
| `VANT_KEYCHAIN` | No | Set to `1` or `true` to read the auth key from the OS keychain after `VANT_AUTH_KEY` and before the deprecated aliases. |

### Brain, ports, and runtime

| Variable | Required | Description |
|----------|----------|-------------|
| `VANT_BRAIN` | No | Active brain name for this process. `--brain <name>` is the per-command form. |
| `MODEL_PATH` | No | Legacy brain path override. Multi-brain installs resolve through the active brain unless this is set. |
| `VANT_STORAGE_PATH` | No | Storage path key (`storage.path`), default `models/private`. |
| `VANT_AGENTS_MAX` | No | Agent roster quota (`agents.maxAgents`, default `10`). |
| `VANT_AGENT_ID` | No | Agent identifier for multi-agent runs. |
| `VANT_LOG_LEVEL` | No | Log level (default `info`). |
| `VANT_BRAIN_PASSWORD_TIMEOUT` | No | Brain-password cache TTL in milliseconds (default `900000`). |
| `VANT_BRAIN_SOFT_BYTES` | No | Soft brain growth ceiling in bytes (default `8388608`). |
| `VANT_BRAIN_HARD_BYTES` | No | Hard brain growth ceiling in bytes (default `67108864`). |
| `VANT_VECTOR_MODE` | No | Retrieval lane mode: `git`, `vector`, or `local` (default `local`). See [Vector Modes](/vant/reference/vector-modes). |
| `VANT_VECTOR_PATH` | No | Committed `MYCS3` base path for `git` mode. |
| `VANT_VECTOR_URL` | No | Vector service base URL for `vector` mode. |

### Webhooks

| Variable | Required | Description |
|----------|----------|-------------|
| `VANT_WEBHOOK_PORT` | No | Webhook receiver port (default `3467`). |
| `VANT_WEBHOOK_BIND` | No | Webhook bind address (default `127.0.0.1`). |
| `VANT_WEBHOOK_SECRET` | No | HMAC secret for outbound webhook signing. |
| `VANT_WEBHOOK_URL` | No | Outbound webhook URL. |
| `VANT_WEBHOOK_CORS_ORIGINS` | No | Comma-separated origins allowed to read `/info` cross-origin. Empty means none. |
| `VANT_WEBHOOK_REPLAY_LEDGER` | No | Explicit replay-dedupe ledger path. |
| `VANT_WEBHOOK_REPLAY_TTL_MS` | No | Retention for ts-less replay entries (default 24h). |
| `VANT_WEBHOOK_WATERMARK_LEDGER` | No | Replay-watermark ledger path. |
| `VANT_WEBHOOK_TSLESS_ALLOW` | No | Comma-separated route names (or `*`) allowed to omit a timestamp. |

### Relay posture (brain config keys, not env vars)

The r/2 relay face is composed from the webhook transport, the MCP door, and `lib/api.js`. There is no `lib/relay` module. Set these per brain with `vant config set`:

| Key | Required | Description |
|-----|----------|-------------|
| `relay.enabled` | No | Mount the relay face at `POST /relay` on the webhook transport when a gate secret is set (default `false`). |
| `relay.gateKey` | No | HMAC secret over raw body bytes (`X-Signature-256`). No key means fail-closed. `vant relay gate` generates one and shows it once. |
| `relay.channelKey` | No | AES-256-GCM pair key for rides. `vant relay channel` generates one and shows it once. |
| `relay.intranetOrigins` | No | Recommended LAN posture: admit plain-http hop origins only for loopback, RFC1918, and IPv6 ULA scopes. Cloud metadata stays refused. |
| `relay.allowPrivateOrigins` | No | Lab escape only: allow http anywhere and lift the private fetch wall. Never a default. |

Config reads (`vant config get`, `vant config list`, `vant_config_get`) mask `relay.gateKey` and `relay.channelKey`, including section reads. The MCP config write door refuses them as secret keys.

Recommended order: `vant config set relay.enabled true`, `vant relay gate`, `vant relay channel`, then start a serving pod (`vant headless` or `vant all`; bare `vant server` serves the built-ins only and does not mount the webhook relay). OFF is first-class: no route. ON without a gate secret binds nothing (fail-closed).

### Nature and entropy

| Variable | Required | Description |
|----------|----------|-------------|
| `VANT_ENTROPY_COSMIC` | No | Allow the spark timer to sample cosmic/solar entropy (`1`/`true`, default `false`). Brain key `entropy.cosmic`. |
| `VANT_NATURE_THRESHOLD` | No | Flywheel charge that arms a spark (`nature.threshold`, default `100`). `0` fires on every tick. |
| `VANT_NATURE_DECAY` | No | Momentum lost per tick (`nature.decay`, default `0.5`). `0` freezes the flywheel. |
| `VANT_NATURE_TICK_MS` | No | Clock beat in milliseconds (`nature.tickIntervalMs`, default `60000`). |

When cosmic entropy is ON, `lib/connectors/entropy.js` samples NOAA SWPC and NASA sunspot data through `lib/network` (fixed https allowlist, SSRF wall, circuit breaker, 5s timeout) and caches a sample for an hour. OFF is the default and does no network I/O. Nothing here is secret material.

### Security settings (config keys, not env vars)

`lib/vaf.js` reads these bare keys through `config.get()` from brain config or `vant.config.js`. Setting `MAX_BURST=20` in the environment does nothing. Use `vant config set <KEY> <value>`.

| Key | Default | Description |
|-----|---------|-------------|
| `MAX_STRING_LENGTH` | 100000 | Max input string length |
| `MAX_DEPTH` | 5 | Max nested object depth |
| `MAX_ARRAY_LENGTH` | 1000 | Max array items |
| `MAX_REQUESTS_PER_MINUTE` | 60 | Requests per minute |
| `MAX_REQUESTS_PER_HOUR` | 1000 | Requests per hour |
| `MAX_BURST` | 10 | Burst requests |
| `MAX_PATH_LENGTH` | 4096 | Max path length |
| `BLOCK_PATH_TRAVERSAL` | true | Block `..` in paths |
| `AUDIT_LOG` | true | Enable logging |
| `AUDIT_FILE` | `.audit.log` | Log file |

### Config commands

```bash
vant config get mcp.requireKey
vant config set mcp.requireKey true
vant config set mcp.apiKey "your-secret-key"
vant config list                 # merged view
vant config list env             # registered env vars, secrets masked
vant config egress redact openai # allow|redact|block, per provider
vant config egress block         # global egress.mode
```

MCP auth is optional on loopback. Set `mcp.requireKey true` and `mcp.apiKey` (or `VANT_MCP_REQUIRE_KEY=true` and `VANT_AUTH_KEY`) before exposing the MCP port beyond loopback. `VANT_API_KEY` and `VANT_MCP_API_KEY` are deprecated aliases for `VANT_AUTH_KEY`. Clients send `X-API-Key: <key>` or `Authorization: Bearer <key>`. `GET /mcp/tools`, `GET /tools`, and `GET /health` stay readable when the gate is on.

---

## Related

- [CLI](/vant/reference/cli) - the `vant config get/set` commands
- [Security Environment](/vant/security/environment) - rate limits and GitHub API posture
- [Relay](/vant/operations/relay) - the r/2 relay face in depth
- [Vector Modes](/vant/reference/vector-modes) - retrieval lane selection
