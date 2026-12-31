---
version: 0.8.6
permalink: /getting-started/vibe-coders
layout: default
title: Vibe Coding with Vant
nav_order: 12
description: One-liner memory for hobbyists and solo devs - copy, paste, and your project remembers. No config required.
---

# Vibe Coding with Vant

> The fastest way in: one command, and your project has memory. Every
> command on this page works with zero configuration - no tokens, no
> accounts, no YAML. When you want more, the deep docs are linked at
> the bottom.

## On this page

- [One minute: give your project a memory](#one-minute-give-your-project-a-memory)
- [Five minutes: notes that stick](#five-minutes-notes-that-stick)
- [Ask your notes](#ask-your-notes)
- [When you want sync](#when-you-want-sync)
- [A tiny agent habit](#a-tiny-agent-habit)
- [Where the deep docs live](#related)

## One minute: give your project a memory

Install once with `npm install -g vant-os`, or see [Install](/vant/getting-started/install) for Docker and source options. Then in your project folder:

```bash
vant memory learn todos/login-page "ship the login page, then the settings page"
```

That's it. The note lands in your project's brain on disk as a markdown document; `vant memory query` reads it back. After `vant init`, written files are sealed at rest with the key in `.env`; without init these commands write plaintext files. `vant memory query` reads either kind.

## Five minutes: notes that stick

The key is a `category/name` pair, and each key is its own markdown file under the brain, so different names do not overwrite each other:

```bash
vant memory learn decisions/postgres "chose Postgres over Mongo - team already knows SQL"
vant memory learn gotchas/api-rate-limit "the API rate-limits at 60 req/min - back off on 429s"
vant memory learn vibe/indentation "this project uses tabs, not spaces. deal with it."
```

Read one back:

```bash
vant memory query decisions/postgres
```

Short-term scratchpad values (they expire, unlike learned notes):

```bash
vant memory state session-id abc123
vant memory recall session-id
```

Read everything the brain holds (`vant onboard files` lists the files under `models/private/<brain>/`; after `vant init` the files are sealed at rest and need the key from `.env`, while plaintext files from a zero-config or legacy install can still be opened with `cat`):

```bash
vant memory list            # engine stats (semantic, state, and learn counts)
vant onboard files          # the actual brain files, by category
```

## Ask your notes

Search across everything you taught it:

```bash
vant search "why did we choose postgres"
vant search "rate limits" -l 3
```

Search runs keyword BM25 by default, so the words you stored match best; the `vant_search_semantic` tool adds embedding search when you only remember the meaning. (`--compact` is accepted for compatibility but does not shorten the answer yet. Use `-l`/`--limit` to cap results, or add `--rerank --max-tokens <N>` to cap reranked output.)

## When you want sync

Everything above works offline with zero accounts. When you want the public brain to travel with the repo, set `GITHUB_REPO=your-username/your-brain-repo` in `config.ini` (interactive `vant init` asks for it) and export `GITHUB_TOKEN` in your shell or put it in a `0600` `.env`. The `vant` CLI loads `.env` automatically; Docker can pass `--env-file`.

```bash
# config.ini: GITHUB_REPO=your-username/your-brain-repo
export GITHUB_TOKEN=ghp_xxxxxxxxxxxx

vant sync --push
vant sync --pull
```

This is the original premise: ship the public memory with the repo. Files in a git repo you own - never locked into a vendor. Private files stay local and are gitignored by default; use backup or Horcrux for those.

## A tiny agent habit

If you code with an AI agent (Copilot, Claude, Cursor, anything with a shell), teach it two sentences:

```text
Before we start, run: vant memory query decisions/postgres
When we decide something, run: vant memory learn decisions/<slug> "<what and why>"
```

Now every session starts with the context and ends with the lesson. That loop - remember, decide, record - is the whole methodology at hobbyist scale. When your project grows into a crew of agents, it is the same loop with more structure:

- The brain files an agent actually reads: [The Brain](/vant/memory/brain)
- The wake/work/sleep loop: [Agent Onboarding](/vant/getting-started/agent-onboarding)
- One install, many agents: [Multi-agent](/vant/multi-agent/)

## Related

| When you want... | Go to |
|------------------|-------|
| Real search, citations, RAG | [Brain Search](/vant/memory/search) |
| Multiple agents on one install | [Multi-Agent](/vant/multi-agent/) |
| Several installs working together | [Federation](/vant/multi-agent/federation) |
| Group decisions across orgs | [Steward Runbook](/vant/operations/steward-runbook) |
| Everything the CLI can do | [CLI Reference](/vant/reference/cli) |

One honest note: `vant health` may warn that `config.ini` or `.env` is missing when you skipped setup, and it does not test GitHub sync. That is fine - the memory commands on this page work without any of it. The health check is guarding the full enterprise setup, not the one-liners.
