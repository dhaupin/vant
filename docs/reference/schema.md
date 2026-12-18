---
version: 0.8.6
permalink: /reference/schema
layout: default
title: Brain Schema
description: The brain schema - every markdown and JSON file the store knows, what writes them, and what reads them.
nav_order: 130
---
# Brain Schema

> **Note:** Brain content lives per-brain under `models/public/<brain>/`
> and `models/private/<brain>/` (multibrain layout); `MODEL_PATH` (env var)
> points at the models root. See [Configuration](/vant/reference/config).

Files in your brain folder (default: the `vant` brain):

## Core Identity

| File | Description |
|------|------------|
| `identity.md` | Who I am - name, role, personality |
| `ego.md` | Self-image, strengths, weaknesses |
| `fears.md` | Worries, anxieties |
| `anger.md` | Frustrations, pet peeves |
| `joy.md` | Happy moments, likes |

## Values

| File | Description |
|------|------------|
| `manifesto.md` | Core beliefs, principles |
| `creed.md` | Core beliefs, principles |
| `goals.md` | Short/long term goals |
| `preferences.md` | Preferences, style |

## Learnings

| File | Description |
|------|------------|
| `lessons.md` | Lessons learned |
| `qc.md` | Quality control notes |
| `security.md` | Security notes |

## Operations

| File | Description |
|------|------------|
| `audit.md` | Audit trail |
| `errors.md` | Mistakes, fixes |
| `keepers.md` | Important memories |

## Humanity

| File | Description |
|------|------------|
| `curiosity.md` | Questions, wonders |
| `humility.md` | Humbling moments |
| `empathy.md` | Understanding others |
| `gratitude.md` | Thanks, appreciation |

## Meta

| File | Description |
|------|-------------|
| `_succession.json` | Serialized succession state (trust levels, registry); the private brain's copy is authoritative, the public one a read-only fallback |
| `insights.json` | Generated insights |
| `islands.json` | Island registry state (`models/private/islands.json`; a manifest beside a brain still loads as a legacy fallback) |

## Version & State

| File | Description |
|------|-------------|
| `succession.md` | Version history, changelog |
| `schedule.md` | Task schedule, reminders |

## Runtime State

Runtime state lives in code (config cache, memory store, locks under `models/private/<brain>/.locks/`), not in a `states/active/` folder. Rate limiting state is per-process (lib/qos, lib/escrow).

## Schema / Cargo

Internal schema in `models/public/<brain>/schema/` (shipped template: `models/public/vant/schema/`):

| File | Description |
|------|-------------|
| `memory-files.md` | Required + optional cargo definition |
| `transport-protocol.md` | Instance transport protocol |

### Required Cargo

These MUST exist in every Vant instance:

| File | Description |
|------|-------------|
| `identity.md` | Self-definition, identity |
| `ego.md` | Self-worth, what makes me valuable |
| `fears.md` | What scares me |
| `anger.md` | What frustrates me |
| `joy.md` | What delights me |

### Optional Cargo

Recommended files transported between instances:

| File | Description |
|------|-------------|
| `manifesto.md` | Self-definition |
| `goals.md` | Objectives |
| `humility.md` | Limitations |
| `creed.md` | Core beliefs |
| `lessons.md` | Hard lessons |
| `preferences.md` | Likes/dislikes |
| `schedule.md` | Time-based tasks |
| `security.md` | Access rules |
| `curiosity.md` | Questions |
| `empathy.md` | Human relations |
| `audit.md` | Change trail |
| `keepers.md` | Preserve across versions |
| `succession.md` | Version management |
| `qc.md` | Quality standards |
| `gratitude.md` | Appreciation |
| `errors.md` | Mistakes, fixes |
| `verbosity.ini` | Logging configuration |
| `meta.json` | Model metadata |
| `_succession.json` | Version history, trust levels |

---

## Related

- [Storage](/vant/reference/storage) - where archived boxes are stored
- [Multi-Agent Crews](/vant/multi-agent/agents) - who shares a schema