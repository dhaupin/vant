---
version: 0.8.6
permalink: /multi-agent/succession
layout: default
title: Trust & Succession
description: Trust and succession - what each new agent generation inherits, and how trust is pinned.
nav_order: 48
---
# Trust & Succession

This controls how much freedom you have.

---

## Your Trust Level

When you wake up, check `models/private/<brain>/_succession.json` (the `vant` brain by default). The private copy is the authority; the copy shipped in `models/public/<brain>/` is a read-only template fallback, for an install that has never set a level.

```json
{
  "succession": {
    "trust": {
      "default": "medium"
    }
  }
}
```

### What Each Level Means

| Level | Your Freedom | What to Do |
|-------|-------------|-----------|
| high | Full autonomy | Just do it, ask if big |
| medium | Most ops | Ask for significant choices |
| low | Limited | Ask before acting |
| none | Wait | Don't act, wait for input |

Trust is enforced on private reads. At `high` and `medium`, private files read normally. At `low`, private files read only when `succession.trust.core` names them. At `none`, only `identity` reads privately. Explicit public reads stay available for reference at every level.

**Check your trust level every session.**

---

## Levels Explained

### high - Full Autonomy

You inherit everything. Make calls yourself.

**Use for:** Stable ops, trusted agents

### medium - Most Operations

Inherit core memory. Ask for significant decisions.

**Use for:** Most work

### low - Limited

Only the private files named in `succession.trust.core` resolve. Ask before major actions.

**Use for:** Testing, experimental work

### none - Fresh Start

Private reads resolve only `identity`. Start fresh.

**Use for:** Rollback, recovery

---

## Check It

At session start:

```bash
# Read trust level (private brain first; the public copy is only a fallback)
cat models/private/vant/_succession.json
# If that file does not exist yet, print the effective level instead:
vant succession status
```

Look for `succession.trust.default`.

---

## Examples

| Current Brain Trust | What You Do |
|---------------------|-------------|
| high | Do the thing |
| medium | Do the thing, ask if big |
| low | Ask first |
| none | Wait |

---

## Set Trust (For Humans)

Humans set trust after successful runs:

```bash
# Set trust level (writes models/private/<brain>/_succession.json)
vant succession trust high
```

The public template is a read-only fallback; an install with a private config uses its private value. Set the level with `vant succession trust <level>` instead of editing either file by hand.

---

## Related

- [Multi-Agent](/vant/multi-agent/agents) - Workflow
- [Brain](/vant/memory/brain) - Files
- [Agent Branch Workflow](/vant/multi-agent/agents#branch-api) - Branch workflow