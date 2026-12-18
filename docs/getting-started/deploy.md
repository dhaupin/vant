---
layout: default
title: Deploy
permalink: /getting-started/deploy
nav_order: 5
description: Full deployment rundown - local, Docker, cloud, edge. The repo DEPLOY.md is the canonical guide.
version: 0.8.6
---

# Deploying Vant

The **canonical, code-verified deployment guide lives in the repo: [DEPLOY.md](https://github.com/dhaupin/vant/blob/main/DEPLOY.md)**. It covers local install, remote/Docker, cloud, edge, the port map, security hardening, monitoring, and backup/restore (backup, horcrux, transform).

This page is the signpost plus the two facts people ask for most.

## Port Map

The four primary listeners all bind loopback by default and are env-overridable. The ports avoid common co-tenants on a shared host: 3000 (Grafana, Gitea, Next dev), 3100 (Loki), 5432 (postgres), 6379 (redis), 8080 (generic HTTP). The mesh crew bus and the headless pod use the same map.

| Service | Port | Env override | Bind env |
|---------|------|--------------|----------|
| REST server (`vant server`) | 3456 | `VANT_SERVER_PORT` | `VANT_SERVER_BIND` |
| MCP server (`vant mcp`) | 3457 | `VANT_MCP_PORT` | `VANT_MCP_BIND` |
| Webhook receiver (`lib/webhooks.js`) | 3467 | `VANT_WEBHOOK_PORT` | `VANT_WEBHOOK_BIND` |
| Metrics/health HTTP (`lib/health.js`) | 3468 | `VANT_HEALTH_PORT` | `VANT_HEALTH_BIND` |
| Mesh crew bus (`lib/genesis.js`) | 4890-4892 | per-call `port` opt | - |
| Headless pod | MCP 3457 + REST 3456 | `VANT_MCP_PORT` / `VANT_SERVER_PORT` | `VANT_SERVER_BIND` |

## Docker Quickstart

The repo `Dockerfile` installs runtime deps, runs as non-root, and defaults to the full runtime (`bin/vant.js all`: MCP 3457 + REST 3456 in one process) with a `HEALTHCHECK` on `GET /health`.

```bash
docker run -d --name vant \
  -p 127.0.0.1:3456:3456 -p 127.0.0.1:3457:3457 \
  -e GITHUB_TOKEN \
  -v vant-models:/app/models \
  --restart unless-stopped \
  dhaupin/vant:latest
```

The default command serves without sync. To enable `vant sync`, mount a `config.ini` with `GITHUB_REPO=owner/repo` at `/app/config.ini`. The image binds all interfaces inside the container (`VANT_SERVER_BIND=0.0.0.0` and `VANT_MCP_BIND=0.0.0.0` - docker `-p` forwards to the container IP, so loopback binds inside would be unreachable); the example publishes on host loopback. Put a TLS reverse proxy in front for remote access.

The default container command is `node bin/vant.js all`, which does not run the layout migration. On a mounted `models/` volume from an older release, run `docker exec vant node bin/vant.js migrate --apply` once (see the [Migration Guide](/vant/getting-started/migration)).

## Related

- [Setup](/vant/getting-started/setup) - config.ini (sync target) and tokens
- [Docker](/vant/integrations/docker) - container specifics
- [Security](/vant/security/sandbox) - the deny-by-default chain
- Repo [DEPLOY.md](https://github.com/dhaupin/vant/blob/main/DEPLOY.md) - everything above, in depth

If this page and the repo DEPLOY.md ever disagree, the repo file wins: it is verified against the code every pass.
