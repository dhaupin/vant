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

Pre-built agents live per-brain in `models/public/<brain>/agents/` (26 in the default `vant` brain):

```bash
# 26 agents
ls models/public/vant/agents/
```

To customize an agent:

```bash
# 1. Copy to your private brain
cp -r models/public/vant/agents/vant-agent-assistant models/private/vant/agents/my-assistant

# 2. Edit the definition in your editor
${EDITOR:-vi} models/private/vant/agents/my-assistant/AGENT.md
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

Pre-built skills live per-brain in `models/public/<brain>/skills/` (71 in the default `vant` brain):

```bash
# 71 skills
ls models/public/vant/skills/
```

To customize a skill:

```bash
# 1. Copy to your private brain
cp -r models/public/vant/skills/vant-skill-git models/private/vant/skills/my-git

# 2. Edit the definition in your editor
${EDITOR:-vi} models/private/vant/skills/my-git/SKILL.md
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
- aws, browser, css, deno, email, environment, graphql, hat-black, hat-grey, hat-white, help, island, json, kubernetes, linear, markdown, mcp, postgresql, react, redis, regex, sql, supabase, sync, tailwind, typescript, vite, yaml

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

When you create `models/private/vant/agents/my-agent/`, it takes precedence over `models/public/vant/agents/vant-agent-*`.

Same for skills: `models/private/vant/skills/my-skill/` -> `models/public/vant/skills/vant-skill-*`

This lets you:
- Extend Vant without forking
- Keep customizations separate
- Update Vant without losing changes

## Best Practices

1. **Copy, don't modify** - Start from public copies
2. **Keep private changes** - Store in your private brain
3. **Use descriptive names** - `vant-agent-fork` -> `my-custom-agent`

## Related

- [brain.md](/vant/memory/brain) - Brain system internals
- [islands.md](/vant/essential/islands) - Lazy-loading brain modules
- [multi-agent.md](/vant/multi-agent/agents) - Multi-agent coordination