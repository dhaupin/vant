---
version: 0.8.6
permalink: /getting-started/
layout: default
title: Getting Started
nav_order: 10
description: Install Vant, run setup, and get an agent wake-sleep loop working in minutes.
---

# Getting Started

> Install, set up, first run. Everything here assumes nothing.

| Page | Job |
|------|-----|
| [Quick Start](/vant/getting-started/quick-start) | The 5-minute path |
| [Vibe Coding](/vant/getting-started/vibe-coders) | One-liner memory for hobbyists |
| [Install](/vant/getting-started/install) | npm, Docker, source, and Node requirements |
| [Setup](/vant/getting-started/setup) | Configuration and first-run wizard |
| [Deploy](/vant/getting-started/deploy) | Local, Docker, VPS, and the port map (canonical guide: repo DEPLOY.md) |
| [Agent Onboarding](/vant/getting-started/agent-onboarding) | The wake-work-sleep loop for agents |
| [Migration Guide](/vant/getting-started/migration) | Upgrading a legacy single-brain install |
| [Examples](/vant/getting-started/examples) | Copy-paste usage examples |
| [FAQ](/vant/getting-started/faq) | Common questions |
| [Contributing](/vant/getting-started/contributing) | PRs, style, and repo conventions |

## The path

Humans: [Install](/vant/getting-started/install), then [Quick Start](/vant/getting-started/quick-start). Just vibing on a weekend project: [Vibe Coding with Vant](/vant/getting-started/vibe-coders) has the one-liners. Agents (or humans onboarding agents): [Agent Onboarding](/vant/getting-started/agent-onboarding), then the [Migration Guide](/vant/getting-started/migration) if an old install is involved.

## One command to remember

After `npm install -g vant-os` (or `npm link` in a source checkout):

```bash
vant init    # first-run setup; creates config, 0600 .env with keys + encryption, operator grant
```

## Related

- [Quick start](/vant/getting-started/quick-start) - the five-minute path
- [Install guide](/vant/getting-started/install) - every install posture in depth
- [FAQ](/vant/getting-started/faq) - the answers most installs need first
