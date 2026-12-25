---
version: 0.8.6
permalink: /essential/extensibility
layout: default
title: Extensibility
description: How to extend Vant with custom agents and skills
nav_order: 40
---

# Extensibility

Vant's brain system follows a **public/private pattern** - defaults live in `models/public/<brain>/`, your customizations go in `models/private/<brain>/`.

## Brain Locations

| Path | Purpose |
|------|---------|
| `models/public/<brain>/` | Vant's default brain files |
| `models/private/<brain>/` | Your customizations (overrides public) |

When loading, Vant checks **private first** -> falls back to **public**.

## Agents

Pre-built agents live per-brain in `models/public/<brain>/agents/` (26 agent directories in the default `vant` brain, plus `templates.json` for digest pins):

```bash
# 26 agent directories
ls -d models/public/vant/agents/vant-agent-*
```

To add a custom agent, copy a shipped one and keep the `vant-agent-` folder prefix so the loader finds it under the id after that prefix:

```bash
# 1. Copy to your private brain as a new agent id
cp -r models/public/vant/agents/vant-agent-assistant models/private/vant/agents/vant-agent-my-assistant

# 2. Edit the definition in your editor
${EDITOR:-vi} models/private/vant/agents/vant-agent-my-assistant/AGENT.md
```

### Included Agents

| Agent | Purpose |
|-------|---------|
| vant-agent-assistant | General-purpose helper |
| vant-agent-engineer | Code writing & editing |
| vant-agent-architect | System design |
| vant-agent-qc | Quality control |
| vant-agent-ci | CI/CD pipeline |
| vant-agent-debug | Debugging & troubleshooting |
| vant-agent-tester | Test writing |
| vant-agent-docs | Documentation |

And more: api, backend, content, designer, emergency, frontend, general, grep, help, integration, iterate, ops, qos, reliability, security, sed, seo, wut

## Skills

Pre-built skill packages live per-brain in `models/public/<brain>/skills/` (71 directories in the default `vant` brain). They use the Agent Skills layout and can be copied into an agent's own skills directory (see [Agent Skills](/vant/integrations/agent-skills)).

```bash
# 71 shipped skill directories
ls -d models/public/vant/skills/vant-skill-*
```

Vant's own `lib/skills.js` loader does not read the per-brain folder. It reads `models/private/skills/vant-skill-<name>/SKILL.md` first, then `models/public/skills/vant-skill-<name>/SKILL.md`, with a flat `<name>.md` fallback. To override a skill there:

```bash
# 1. Copy into the loader's private root, keeping the vant-skill- prefix
mkdir -p models/private/skills
cp -r models/public/vant/skills/vant-skill-git models/private/skills/vant-skill-git

# 2. Edit the definition in your editor
${EDITOR:-vi} models/private/skills/vant-skill-git/SKILL.md
```

### Included Skills

**Core:**
- api, git, github, shell, docker, npm, python, debugger

**Auditing:**
- audit-ci, audit-deploy, audit-general, audit-ops, audit-qc, audit-qos, audit-reliability, audit-security, audit-seo

**Testing:**
- test-unit, test-e2e, test-integration, test-contract, test-load, test-fuzz, test-chaos, test-regression, test-smoke, test-snapshot, test-pen

**Chain Skills:**
- chain-ci, chain-deploy, chain-pen, chain-qc, chain-security, chain-team, chain-test, chain-full-audit

**Reviews:**
- review-code, review-docs, review-efficiency, review-performance, review-seo

**Other:**
- aws, browser, css, deno, email, environment, graphql, hat-black, hat-grey, hat-white, help, island, json, kubernetes, linear, markdown, mcp, postgresql, proposal-agentskills-chaining, react, redis, regex, rest, sql, supabase, sync, tailwind, typescript, vite, yaml

## Chaining Skills

Chain skills compose multiple skills into workflows:

```yaml
---
name: chain-ci
description: Run CI pipeline
skills:
  - audit-ci
  - test-unit
  - security
...
```

Use them to build multi-step workflows.

## Override Priority

An agent id is resolved from the private brain before the public brain. A private folder named `models/private/vant/agents/vant-agent-<id>/AGENT.md` therefore wins over the shipped `vant-agent-<id>` entry; a new id such as `my-assistant` adds an agent without shadowing one. Shipped prompt templates are digest-pinned in `models/public/vant/agents/templates.json`; see [Prompt templates](/vant/security/prompt-templates) for the override contract.

For skills loaded through `lib/skills.js`, the private root `models/private/skills/vant-skill-<name>/SKILL.md` wins over `models/public/skills/vant-skill-<name>/SKILL.md`.

This lets you:
- Extend Vant without forking
- Keep customizations separate
- Update Vant without losing changes

## Best Practices

1. **Copy, don't modify** - Start from public copies
2. **Keep private changes** - Store in your private brain
3. **Use descriptive names** - the folder `vant-agent-my-custom-agent` has agent id `my-custom-agent`

## Related

- [brain.md](/vant/memory/brain) - Brain system internals
- [islands.md](/vant/essential/islands) - Lazy-loading brain modules
- [multi-agent.md](/vant/multi-agent/agents) - Multi-agent coordination