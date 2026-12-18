---
version: 0.8.6
permalink: /integrations/
layout: default
title: Integrations
nav_order: 80
description: Connecting Vant to external services - GitHub, Telegram, Docker, LLM providers, and skills.
---

# Integrations

Vant talks to the outside world through a small set of doors. Some have a full guide below. Others are config-only connectors that ship inside `lib/connectors/` and activate from `config.ini`, environment variables, or `config.get` keys.

## With a guide

| Page | Job |
|------|-----|
| [GitHub](/vant/integrations/github) | Brain repository setup, tokens, sync, and rate limits |
| [Repos](/vant/integrations/repos) | Registering external repositories and pulling local checkouts |
| [Telegram Bot](/vant/integrations/telegram-bot) | Running the bot and extending its handlers |
| [Providers](/vant/integrations/providers) | Git provider detection, capabilities, and failover posture |
| [Agents](/vant/integrations/agents) | Programmatic agent spawn, list, pause, and terminate |
| [Agent Skills](/vant/integrations/agent-skills) | Shipping skill packages to agent tools |
| [Hybrid Sync](/vant/integrations/hybrid) | Public/private repo split sync |
| [Git Vector Mode](/vant/integrations/git-vector-mode) | Keeping a vector store in git as a base plus mergeable delta |
| [Fleet Boundary](/vant/integrations/fleet-boundary) | What Vant takes from the struct family and how a connector adapts to railyard's contract |
| [Docker](/vant/integrations/docker) | Image, Compose, volumes, ports, and container operations |

Sync is not GitHub-only. The sync layer detects the host from the remote URL, so GitLab, Bitbucket, Gitea, and self-hosted Git work with the same provider interface. See [Sync](/vant/operations/sync) and [Providers](/vant/integrations/providers).

## Config-only connectors

These ship in the box and are enabled through configuration rather than a separate guide:

| Connector | Activates via | Notes |
|-----------|--------------|-------|
| GitLab / Bitbucket / Gitea / self-hosted Git | provider auto-detected from the remote URL; tokens: `GITLAB_TOKEN`, `GITEA_TOKEN`, `BITBUCKET_TOKEN` | Same provider and sync interface as GitHub; see [Providers](/vant/integrations/providers) |
| S3-compatible object storage (AWS S3, Cloudflare R2, MinIO, B2) | `getStorage('remote', { provider, bucket, ... })` or `VANT_REMOTE_*` environment variables; CLI `vant s3` | SigV4 client behind [RemoteStorage](/vant/reference/storage) |
| Pinecone vector store | `PINECONE_API_KEY` / `PINECONE_ENV` / `PINECONE_INDEX`; CLI `vant connector` | Optional remote vector index for [search](/vant/memory/search) |
| Language sidecars (rust, julia, python, go, ruby, php, node) | `vant compute` | See [Compute](/vant/reference/compute) |
| Hermes connector | `require('./lib/connectors').hermes(config)` | Read/write brain format for hermes-agent installs |
| CrewAI connector | `require('./lib/connectors').crewai(config)` | Multi-agent brain format interop |

The `qdrant` and `weaviate` factories exist in `lib/connectors/index.js`, but their backing modules are not shipped yet. Calling those factories fails until the modules land.

## Not integrated (on purpose, for now)

Linear is a manifest stub only. The `linear` key exists in `lib/islands.js` as a lazy slot, but no Linear client code ships: there is no connector, no `vant.linear` module, no MCP tools, and `islands.load('linear')` returns `null`. `linear.apiKey` is a masked placeholder with no consumer. To connect today, write a small script against the Linear GraphQL API and save the result to the brain. If you want this productized, open an issue with your workflow shape.

## Elsewhere in the docs

[MCP](/vant/runtime/mcp) is the tool surface for AI clients. [Embed](/vant/reference/embed) covers embedding providers. [Node Registry](/vant/reference/node-registry) covers peer discovery.

## Where to start

Storing your brain: [GitHub](/vant/integrations/github). Driving Vant from chat: [Telegram Bot](/vant/integrations/telegram-bot). Tool-calling agents: [MCP](/vant/runtime/mcp). Running in a container: [Docker](/vant/integrations/docker).

## One example

```bash
vant repos --register my-notes https://github.com/you/notes.git
vant repos --list
```

`vant repos --pull` needs a local checkout path on the registration and `storage.autoSync=true`. See [Repos](/vant/integrations/repos) for the full flow.

## Related

- [Agents API](/vant/integrations/agents) - the programmatic crew surface other stacks call
- [Telegram bot](/vant/integrations/telegram-bot) - command your install from chat
- [Hybrid Sync](/vant/integrations/hybrid) - split public and private repos
