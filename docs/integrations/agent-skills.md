---
version: 0.8.6
permalink: /integrations/agent-skills
layout: default
title: Agent Skills
nav_order: 82
description: Using Vant with the Agent Skills format (Claude Code, Codex, Cursor)
---

# Agent Skills

Vant ships skill packages in the [Agent Skills](https://agentskills.io) format. The format works with Claude Code, OpenAI Codex, Cursor, and other agents that read `SKILL.md` directories.

## Shipped skills

The skill packages live under `models/public/vant/skills/`. In v0.8.6 there are 71 directories, each with its own `SKILL.md`, for example:

```text
models/public/vant/skills/
├── vant-skill-api/SKILL.md
├── vant-skill-docker/SKILL.md
├── vant-skill-git/SKILL.md
├── vant-skill-github/SKILL.md
├── vant-skill-mcp/SKILL.md
└── ...
```

There is no top-level `models/public/vant/SKILL.md`. Each skill directory is a complete package.

## SKILL.md format

Each `SKILL.md` starts with YAML frontmatter. A shipped example:

```yaml
---
name: api
description: Application programming interface.
license: MIT
metadata:
  author: vant
  version: "1.0"
---
```

The body contains the skill instructions and examples.

## Installation

There is no routed CLI export command. Copy the skill directories you want into your agent's skills directory:

```bash
mkdir -p ~/.claude/skills

# Copy one skill
cp -r models/public/vant/skills/vant-skill-api ~/.claude/skills/vant-skill-api

# Or copy all shipped skills
cp -r models/public/vant/skills/* ~/.claude/skills/
```

`bin/skills-export.sh` is a legacy helper, not a routed command. It expects a `models/public/vant/SKILL.md` that this tree does not ship, so do not rely on it.

The `vant skills` CLI manages the separate `.agents/skills/` manifest. `vant skills list`, `info`, and `remove` work there. `vant skills search` and `vant skills add` refuse because no registry search or URL installer exists.

## When to use

Activate a skill when:

- Building AI agents that need persistent memory
- Coordinating multiple agents with the branch-per-agent workflow
- Optimizing context for long conversations
- Loading knowledge lazily through islands
- Moving brain data through steganography or carrier lanes

## Commands

| Command | Description |
|---------|-------------|
| `vant start` | Full startup: layout migration, first-run seed, health check, ready (add `--sync` to pull) |
| `vant sync` | Sync the brain with GitHub or another configured provider |
| `vant islands list` | Show available islands |
| `vant config set <key> <value>` | Set configuration |
| `vant skills list` | List skills in the `.agents/skills/` manifest |

## Islands

Islands are lazy-loadable brain components. The manifest in `lib/islands.js` declares static corpus islands such as `identity`, `learnings`, and `decisions`, plus lazy islands such as `github`, `gitlab`, `bitbucket`, `trust`, `market`, and `evolution`.

`linear` is declared as a lazy slot but has no data source wired. See [Integrations](/vant/integrations/#not-integrated-on-purpose-for-now). `stego` is not an island; steganography is a separate CLI and library surface.

## Context tips

- Keep `identity.md`, `goals.md`, and `lessons.md` short and current. Put the most important facts at the top.
- Put the current objective, blocker, and next step near the top of `identity.md` so they survive truncation.
- Use islands for detail that is only needed on some tasks.
- Prefer small, focused notes over one large file.

These are working practices, not a Vant API.

## Multi-agent coordination

### Branch-per-agent workflow

```bash
# Agent A starts work on its own branch
git checkout -b agent-a
vant sync --push "agent-a: session start"

# Agent B takes over the branch
git checkout agent-a
vant sync --pull
vant branch commit   # or: vant branch auto / status / push / pr
```

### Trust levels

| Level | Autonomy |
|-------|----------|
| high | Full |
| medium | Most decisions |
| low | Limited |
| none | Wait for instructions |

## Related

- [Getting Started](/vant/getting-started/quick-start)
- [MCP Integration](/vant/reference/mcp-tools)
- [Multi-Agent Guide](/vant/multi-agent/agents)
- [Islands](/vant/essential/islands)
