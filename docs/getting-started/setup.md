---
version: 0.8.6
permalink: /getting-started/setup
layout: default
title: Setup Guide
description: Configure Vant - config.ini, environment variables, TLS, and the setup wizard.
nav_order: 14
---
# Setup Guide

> AI-first guide for setting up Vant environment

## Quick Setup

Use `vant init` for the first five minutes. On a fresh install it writes `config.ini`, a 0600 `.env` with generated `VANT_TOKEN_SECRET`, `VANT_STORAGE_KEY` and `VANT_AUDIT_HEAD_SECRET` keys, `VANT_STORAGE_ENCRYPT=required`, `VANT_AUDIT_HEAD_REQUIRE_DEDICATED=1` when the dedicated audit-head key is distinct, persists the operator grant, and runs non-interactively when stdin is not a terminal. Existing plaintext installs stay plaintext until `vant init --encrypt-existing`:

```bash
vant init
```

`vant setup` remains the interactive wizard for config.ini details (sync; Stegoframe fields are stored only):

```bash
vant setup
```

If `vant` is not on your PATH yet, install it with `npm install -g vant-os`, run the same commands inside `dhaupin/vant:0.8.6`, or run `node bin/vant.js init` and `node bin/vant.js setup` from a source checkout. The npm package named `vant` is an unrelated Vue UI library.

## Dashboard Onboarding

Open the dashboard and follow its `/onboarding` page to connect a pod:

1. Choose **This site's connection** when the hosting project already attaches a pod, or choose **Direct pod address** and enter `http://localhost:3457` after running `vant mcp`.
2. Add a guest seat. Create one with `vant guest issue --name dashboard` and paste the `vguest_` token. Admins can bind a short-lived operator seat in `/settings` with `vant guest seat --name dashboard`.
3. Open the live board.

The onboarding page works signed out too. You can paste a tab-only guest token before you sign in, or sign in from the home page to save the seat on the server.

If another device shows a pairing code, redeem it on `/pairing`; that returns the guest token and links the profile encryption key in one step. `/status` checks the site connection, pod health, and pod actions.

The account menu in the top bar shows your role, your pod seat, and links to Settings and Connect. Use **Sign out** to end the account session, or **Forget tab token** to remove a token that lives in this tab only. On the live board, the first connected visit opens a short tour of the stream status, **Pod today** cards, event filters, and event rows. Use **Tour** in the board header, **Replay the live board tour** in Settings, or open `/?tour=1` to run it again.

**Pod today** appears for every connected seat. A guest seat sees only cards that are read-class for that seat. A card that needs an operator seat says so and does not call the pod. Use **Pause** on the live board to hold the list while you read, then **Resume** to catch up with the count of new events. While paused, the browser tab title shows the unread count. Search by text, pick a status, or choose an event type to narrow the list. Those choices stay in the page link as `?event=<family>`, `?status=<value>`, and `?q=<text>`. **Copy link** copies that view link. **Save view** keeps the filter set for this property and seat in the browser. Open **Details** on a row to read the full event in a side drawer, and **Pin** to keep an event at the top. If the stream stops, use **Reconnect**. The Audit page also lets admins search the app inbox and lets ledgers be searched, filtered, saved, and exported as CSV or JSON. Settings has **Reset remembered view** to clear the remembered category and page for the active pod.

## Upgrading an old (single-brain) install

Vant (the axolotl line, v0.8.6) stores brains in per-brain directories (`models/public/<brain>/`, `models/private/<brain>/`) plus a brain stack in `models/state.json`. If your install predates this (files sitting flat in `models/public/`), **`vant start` migrates you automatically** on first run and shows a confirmation banner, your brain name defaults to `vant`.

Manual control:

```bash
vant migrate --status                       # what's pending / layout version
vant migrate --dry-run                      # preview the moves, touch nothing
vant migrate --apply --brain-name mybrain   # apply and choose the imported brain's name
vant migrate --apply                        # apply (import name: --brain-name > VANT_BRAIN > "vant")
```

Detection is content-based and idempotent, safe to run any time, no-op on already-multi-brain trees. `vant start --no-migrate` skips the auto-import. MCP clients can check via the `brain_migration_status` tool. The full contract, naming rules, and troubleshooting are in the [Migration Guide](/vant/getting-started/migration).

## Environment Variables

This page lists the vars most installs touch. The full registry (every `VANT_*` var mapped to its config key, including RAG, prune, marking, webhook, and QoS knobs) lives in the [Config Reference](/vant/reference/config): `config.get` and the env registry are the same source of truth.

The `vant` CLI loads `.env` from the current directory automatically before each command except `vant init`, which loads it after writing. The file must be a regular `0600` file, not a symlink; exported shell variables win. Direct `node bin/<cmd>.js` runs and library imports do not load it (except `vant start` and `vant health`). Docker's `--env-file` injects the file for a container.

### Required for sync

| Variable | Description | How to Get |
|----------|------------|------------|
| `GITHUB_TOKEN` | GitHub API token for `vant sync` (export it, or put it in a `0600` `.env`; the `vant` CLI loads `.env` automatically) | [Create token](https://github.com/settings/tokens) |

`GITHUB_TOKEN` is only required when you use sync / the GitHub API. A local, sync-less install runs fine with no token at all. `vant sync` reads the repository from `GITHUB_REPO` in `config.ini`; `VANT_GITHUB_TOKEN` is accepted by the wider config layer and connectors, not by `vant sync`.

### Optional - Server

| Variable | Description | Default |
|----------|------------|---------|
| `VANT_SERVER_PORT` | Server port | 3456 |
| `VANT_SERVER_BIND` | Bind address | 127.0.0.1 |
| `VANT_SERVER_CERT` | TLS certificate | - |
| `VANT_SERVER_KEY` | TLS key | - |
| `VANT_SERVER_INSECURE` | Allow plaintext HTTP off loopback explicitly | false |
| `VANT_SERVER_AUTH_REQUIRED` | Require auth | false |
| `VANT_HEALTH_PORT` / `VANT_HEALTH_BIND` | Health check endpoint | 3468 / 127.0.0.1 |
| `VANT_WEBHOOK_PORT` / `VANT_WEBHOOK_BIND` | Webhook surface | 3467 / 127.0.0.1 |
| `VANT_WEBHOOK_SECRET` | Webhook signing secret | - |

### Optional - Authentication

| Variable | Description |
|----------|------------|
| `VANT_AUTH_KEY` | API key for the REST/MCP doors (the canonical secret; `VANT_API_KEY` and `VANT_MCP_API_KEY` still work as deprecated aliases) |
| `VANT_TOKEN_SECRET` | Signing key for auth tokens and signed audit/delete receipts; without it, tokens are ephemeral per process and do not survive a restart. `vant init` mints one into `.env`, along with `VANT_STORAGE_KEY` and `VANT_AUDIT_HEAD_SECRET`. |
| `VANT_MCP_REQUIRE_KEY` | `true` forces key auth on MCP POSTs |
| `VANT_MODE` | Force `cli`, `mcp`, or `headless` mode |
| `VANT_API_KEY` | Deprecated alias for `VANT_AUTH_KEY` |

### Optional - AI

| Variable | Description | Default |
|----------|------------|---------|
| `OPENAI_API_KEY` | OpenAI embeddings/rerank key | - |
| `ANTHROPIC_API_KEY` | Anthropic API key | - |
| `PINECONE_API_KEY` / `_ENV` / `_INDEX` | Optional remote vector index | - |

### Optional - Storage & Brain

| Variable | Description | Default |
|----------|------------|---------|
| `MODEL_PATH` / `VANT_BRAIN_PATH` | Legacy brain path overrides read by a few CLI paths; libraries resolve the active brain through `VANT_BRAIN` and `models/state.json` instead | `models/private` from `vant init`; otherwise the active brain |
| `VANT_BRAIN` | Active brain name (also the `vant migrate --apply` import fallback) | `vant` |
| `VANT_STORAGE_PATH` | State-store path | models/private |
| `VANT_STORAGE_ENCRYPT` / `VANT_STORAGE_KEY` | At-rest encryption for the file store. Fresh `vant init` sets `required` and mints `VANT_STORAGE_KEY`; legacy plaintext stays unset until `vant init --encrypt-existing` | required on fresh init / minted |
| `VANT_AUDIT_HEAD_REQUIRE_DEDICATED` | Strict audit-head policy: `1`/`true` refuses the shared `VANT_TOKEN_SECRET` fallback; fresh `vant init` writes `1` when `VANT_AUDIT_HEAD_SECRET` is distinct | `1` on fresh init; legacy stays unset |
| `VANT_MCP_PORT` / `VANT_MCP_BIND` | MCP server port / bind | 3457 / 127.0.0.1 |

### Optional - Git Providers & Mesh

| Variable | Description | Default |
|----------|------------|---------|
| `VANT_GITHUB_REPO` | Config-layer/connector GitHub repo (not read by `vant sync`) | dhaupin/vant |
| `GITLAB_TOKEN` + `_URL` / `GITEA_TOKEN` + `_URL` / `BITBUCKET_TOKEN` | Sync credentials per non-GitHub host (provider auto-detected from the remote URL) | - |
| `VANT_REMOTE_PROVIDER` (+ `VANT_REMOTE_*` family) | S3-compatible remote store (S3, R2, MinIO, B2); CLI `vant s3` | - |
| `VANT_MESH_SECRET` | Sealed-carrier mesh secret for distributed installs | - |

For `vant sync`, put `GITHUB_REPO=owner/repo` in `config.ini` (interactive `vant init` or `vant setup` asks for it). `vant sync` targets the current git branch unless you pass `--branch <name>`.

## TLS Setup

### Generate Self-Signed Certificate (Development)

```bash
# Generate certificate (non-interactive, localhost)
openssl req -x509 -newkey rsa:4096 -keyout key.pem -out cert.pem -days 365 -nodes -subj "/CN=localhost"

# Start server with certificate
vant server --cert cert.pem --key key.pem
```

### Production Certificate

1. Use Let's Encrypt:

```bash
certbot certonly --standalone -d yourdomain.com
```

2. Configure server:

```bash
vant server --cert /etc/letsencrypt/live/yourdomain.com/fullchain.pem \
  --key /etc/letsencrypt/live/yourdomain.com/privkey.pem
```

`vant server --cert` and `--key` (or `VANT_SERVER_CERT` and `VANT_SERVER_KEY`) enable TLS on the REST sidecar only. The MCP door has no TLS listener. It serves plaintext HTTP when bound off loopback and does not refuse a non-loopback bind. For remote MCP access, keep the bind on loopback and put a TLS reverse proxy in front, enable `mcp.requireKey`, or use an SSH tunnel. See [MCP TLS](/vant/runtime/mcp#tls).

## Docker Setup

Pull the published image (`docker pull dhaupin/vant:0.8.6`) or use the repo `Dockerfile` directly. The image pins Node 26 Alpine, installs production dependencies with `npm ci --omit=dev`, runs as a non-root `vant` user, exposes ports 3456 and 3457, and starts `node bin/vant.js all`.

The shipped compose file starts the same runtime:

```bash
docker compose up -d
```

Inside the image the binds default to `0.0.0.0` so Docker port mapping works. Restrict exposure at the host edge by publishing on `127.0.0.1` or putting a TLS reverse proxy in front. The authoritative image contract is the [Deploy guide](/vant/getting-started/deploy) and repo `DEPLOY.md`. The default container command is `node bin/vant.js all`, which does not run the layout migration; on a legacy `models/` volume, run `docker exec vant node bin/vant.js migrate --apply` once.

## Security Checklist

- [ ] Set `GITHUB_TOKEN` (only if you sync) and export it in the shell
- [ ] Use TLS in production (REST sidecar native; MCP door through a TLS reverse proxy or tunnel)
- [ ] Set `VANT_AUTH_KEY` for server auth (`VANT_API_KEY` is a deprecated alias)
- [ ] Bind to localhost in development
- [ ] Review firewall rules
- [ ] Enable rate limiting (`export VANT_MCP_RATE_LIMIT=240`; `0` disables)

## Troubleshooting

### "API rate limit exceeded"

Set `GITHUB_TOKEN` and inspect the remaining budget:

```bash
export GITHUB_TOKEN=ghp_xxxxxxxxxxxx   # or write it to a 0600 .env
curl -sS -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com/rate_limit
```

### "Connection refused"

Check the server process and port; `vant health` reports local state, not whether a server process is listening.

```bash
vant server --port 3456           # start the REST sidecar
curl -sS http://127.0.0.1:3456/health
```

### "TLS certificate error"

Set up TLS certificates (see [TLS Setup](#tls-setup) above) and start the server with them; the dev server also accepts `VANT_SERVER_INSECURE=1` for plain HTTP.

```bash
vant server --cert cert.pem --key key.pem
VANT_SERVER_INSECURE=1 vant server   # dev only, plain HTTP
```

---

## Related

- [Install](/vant/getting-started/install) - installation methods and requirements
- [Quick Start](/vant/getting-started/quick-start) - the fastest path from install to a working brain
- [Troubleshooting](/vant/advanced/troubleshooting) - the deeper error playbook