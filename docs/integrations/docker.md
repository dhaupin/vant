---
version: 0.8.6
permalink: /integrations/docker
layout: default
title: Docker
description: Vant in Docker - the image, Compose, volumes, ports, environment, and hardening.
nav_order: 84
---

# Docker

Run Vant in containers. The image's default command is `node bin/vant.js all`, which starts the REST server and the MCP door in one process.

| Port | Service | Where |
|------|---------|-------|
| 3456 | REST server and `/health` | `lib/server.js`, `VANT_SERVER_PORT` |
| 3457 | MCP HTTP JSON tool door (`GET /mcp/tools`, `POST /mcp/exec`); `GET /mcp` and `POST /mcp` return 404; MCP JSON-RPC is only on `--stdio` | `lib/mcp.js`, `VANT_MCP_PORT` |
| 3467 | Webhook receiver when enabled | `lib/webhooks.js`, `VANT_WEBHOOK_PORT` |
| 3468 | Metrics/health HTTP when started | `lib/health.js`, `VANT_HEALTH_PORT` |

The image declares `EXPOSE 3456 3457`. Publish only the ports you need.

## Quick start

```bash
# Pull the current image (`latest` tracks main; a pinned `0.8.6` appears at the
# 0.8.6 release cut - see Image tags below)
docker pull dhaupin/vant:latest

# For sync, create config.ini with GITHUB_REPO=owner/repo first.
# Basic run: REST on host loopback 3456, MCP on host loopback 3457
docker run -d --name vant \
  -p 127.0.0.1:3456:3456 \
  -p 127.0.0.1:3457:3457 \
  -e GITHUB_TOKEN=xxx \
  -v "$(pwd)/config.ini:/app/config.ini:ro" \
  -v vant-models:/app/models \
  dhaupin/vant:latest
```

The Docker Hub repository is [dhaupin/vant](https://hub.docker.com/r/dhaupin/vant).

`vant sync` reads `GITHUB_REPO` from `config.ini`, not from the environment.

The image has no `vant` executable on `PATH`. Run a CLI command through Node:

```bash
docker run --rm -v vant-models:/app/models dhaupin/vant:latest \
  node bin/vant.js health
```

Inside the container, `VANT_SERVER_BIND` and `VANT_MCP_BIND` default to `0.0.0.0`, because Docker port forwarding reaches the container IP. Exposure is controlled at the host edge. Publish to `127.0.0.1` as shown, or put a TLS reverse proxy in front of the published port.

## Docker Compose

The repository ships `docker-compose.yml` with two services:

- `app`: runs `node bin/vant.js all` and publishes 3456 and 3457 on host loopback.
- `bot`: runs `node bin/bot.js` with the same brain volume. Remove it or omit its environment if you do not use the Telegram bot.

```bash
# Start both services
docker compose up -d

# Start only the pod
docker compose up -d app
```

The app service mounts `vant-models:/app/models` and mounts `./config.ini` at `/app/config.ini` read-only; set `GITHUB_REPO=owner/repo` in that file for sync. For a hardened container, layer the override:

```bash
docker compose -f docker-compose.yml -f docker-compose.hardened.yml up -d
```

See [Docker Hardening](/vant/operations/docker-hardening) for the flags and writable path census.

## Building the image

```bash
# Local build
docker build -t vant:local .

# Multi-arch build and push
docker buildx build --platform linux/amd64,linux/arm64 -t dhaupin/vant --push .
```

## Image tags

| Tag | Built from | Use for |
|-----|------------|---------|
| `latest` | current `main`, and the legacy `release/v0.8.2` branch | Local use or a moving deployment (today: the 0.8.6 build) |
| `X.Y.Z` | any `vX.Y.Z` release tag | Pinned production version (no leading `v`; `0.8.6` appears at the 0.8.6 cut) |
| `checkpoint-<label>` | a `checkpoint-*` tag | Mid-flight snapshot |
| `v0.8.2`, `v0.8.4` | the corresponding release branch | Legacy release lines (`v0.8.2` also updates `:latest`) |

The Docker workflow (`docker.yml`) pushes signed images on eligible refs. A `v0.8.6` tag builds and pushes `dhaupin/vant:0.8.6`, signs the image digest with cosign, and writes SLSA provenance. A push to `main` updates `dhaupin/vant:latest`, and a push to the legacy `release/v0.8.2` branch also updates `:latest`. The names come from the workflow's own `if/elif` chain on the exact ref (`refs/tags/v*` strips the `v`, so the cut publishes `0.8.6`, while the two legacy release branches keep `v0.8.4` and `v0.8.2`). Measured on the Hub 2026-12-31: three tags exist, `latest` (version label `0.8.6`), `v0.8.4` and `v0.8.2`, all `linux/amd64`; `0.8.6` appears when the release tag is cut. See [Release Signing](/vant/operations/release-signing).

## Volumes

| Path | Purpose | Persists |
|------|---------|----------|
| `/app/models` | Brain files, state, snapshots, and runtime data | Yes |
| `/app/config.ini` | Optional bind-mounted config file | Host file, read-only in the Compose example |

The image does not write a log file or a `/app/logs` directory. Process output goes to stdout and stderr, so capture it with Docker or your supervisor.

```bash
docker volume create vant-models
```

## Upgrading an existing volume (pre-multi-brain layout)

If your volume predates the multi-brain layout (brain files flat in `models/public/`), the first `vant start` on the axolotl line (v0.8.6) imports it automatically with the default brain name `vant` and a confirmation banner. `vant boot` and the default `all` command do not run this import. Skip with `--no-migrate` on `start`, or run the migration manually:

```bash
docker run --rm -v vant-models:/app/models dhaupin/vant:latest \
  node bin/vant.js migrate --status
docker run --rm -v vant-models:/app/models dhaupin/vant:latest \
  node bin/vant.js migrate --dry-run
docker run --rm -v vant-models:/app/models dhaupin/vant:latest \
  node bin/vant.js migrate --apply --brain-name mybrain
docker run --rm -v vant-models:/app/models dhaupin/vant:latest \
  node bin/vant.js migrate --apply
```

Detection is content-based and idempotent. Repeat runs are no-ops.

## Environment variables

| Variable | Required | What |
|----------|----------|------|
| `GITHUB_TOKEN` | For GitHub sync | GitHub API token; never bake it into the image |
| `GITHUB_REPO` | No (for sync, use `config.ini`) | Read by the GitHub provider connector from the environment; `vant sync` reads `GITHUB_REPO` from `/app/config.ini` |
| `VANT_SERVER_PORT` | No | REST/health port (default 3456) |
| `VANT_MCP_PORT` | No | MCP port (default 3457) |
| `VANT_SERVER_BIND` | No | REST bind address. Image default is `0.0.0.0`; use `127.0.0.1` with host networking if you want loopback |
| `VANT_MCP_BIND` | No | MCP bind address. Image default is `0.0.0.0` |
| `VANT_WEBHOOK_PORT` | No | Webhook receiver port (default 3467) |
| `VANT_HEALTH_PORT` | No | Metrics/health HTTP port (default 3468) |
| `VANT_MCP_REQUIRE_KEY` | No | Require MCP authentication (`true`/`false`) |
| `VANT_AUTH_KEY` | No | Canonical transport auth key |
| `VANT_SERVER_CERT`, `VANT_SERVER_KEY` | No | TLS certificate and key paths for direct HTTPS |
| `TELEGRAM_BOT_TOKEN` | For `bot` service | Telegram bot token |

Secrets can be passed as environment variables or secret files. Do not commit them into a compose file or image layer. `GITHUB_REPO` is not an environment variable for `vant sync`; set it in `config.ini` and mount that file at `/app/config.ini`.

## What the Dockerfile does

The Dockerfile in the repository root is the source of truth. Its current shape:

- Base image `node:26-alpine` pinned by digest. On arm64 it adds `python3`, `make` and `g++` for native builds.
- Installs production dependencies with `npm ci --omit=dev`.
- Copies `bin/`, `lib/`, `models/public/`, `index.js`, `README.md`, the example config files, and `docs/security/known-gaps.md`.
- Creates a non-root `vant` user and makes `/app` owned by it.
- Creates `/app/models/private` and `/app/models/state.json` as a file, not a directory.
- Sets `VANT_VERSION`, `NODE_ENV=production`, `VANT_SERVER_PORT=3456`, `VANT_MCP_PORT=3457`, `VANT_WEBHOOK_PORT=3467`, `VANT_HEALTH_PORT=3468`, and binds `0.0.0.0` for REST and MCP.
- Declares a `HEALTHCHECK` against `http://127.0.0.1:3456/health`.
- Defaults to `CMD ["node", "bin/vant.js", "all"]`.

The CI `verify` job builds the image and boots it under read-only and capability-dropped flags on pull requests, pushes to `axolotl` and `staging`, and manual dispatches. See `docker.yml` for the exact checks.

## Kubernetes

The image works as a normal non-root container. A minimal Deployment and PVC look like this:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: vant
spec:
  replicas: 1
  selector:
    matchLabels:
      app: vant
  template:
    metadata:
      labels:
        app: vant
    spec:
      containers:
        - name: vant
          image: dhaupin/vant:latest
          env:
            - name: GITHUB_TOKEN
              valueFrom:
                secretKeyRef:
                  name: vant-secrets
                  key: github-token
          ports:
            - containerPort: 3456
            - containerPort: 3457
          readinessProbe:
            httpGet:
              path: /health
              port: 3456
          volumeMounts:
            - name: brain
              mountPath: /app/models
      volumes:
        - name: brain
          persistentVolumeClaim:
            claimName: vant-brain
```

A single replica with a ReadWriteOnce volume is the default shape. Multiple replicas need a shared filesystem and external coordination, which Vant does not provide out of the box. For sync, mount a `config.ini` containing `GITHUB_REPO=owner/repo` at `/app/config.ini`; the environment variable is not read by `vant sync`.

## Health check

```bash
curl http://127.0.0.1:3456/health
# {"face":"server","version":"0.8.6","status":"ok","uptime":3600}
```

The `face` field names the HTTP face that answered. The deep report is at `GET /health?deep=1` when auth permits it. See [Health](/vant/operations/health).

## Related

- [Docker Hardening](/vant/operations/docker-hardening) - read-only root, dropped capabilities, writable paths
- [Deployment](/vant/getting-started/deploy) - general deployment guidance
- [REST API](/vant/reference/rest-api) - HTTP server
- [Security](/vant/security/) - VAF and sandbox
