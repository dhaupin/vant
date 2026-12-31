---
version: 0.8.6
permalink: /getting-started/faq
layout: default
title: FAQ
description: The Vant FAQ - tokens, brain size, sync limits, and the questions every install asks first.
nav_order: 18
---

# Frequently Asked Questions

## General
Common questions about Vant.

### What is Vant?

Vant is persistent memory for AI agents, stored as files in your own repository (for example GitHub, GitLab, or Gitea). Public templates are plain markdown; fresh installs seal written files at rest. Agents read the memory when a session starts and write what they learned before it ends. A runtime underneath keeps the memory operations safe, and an MCP server exposes the whole surface as tools.

### How do I install Vant?

Install from npm as `vant-os`. The package installs the `vant` command; the npm package named `vant` is an unrelated Vue UI library, so do not install that one:

```bash
npm install -g vant-os
```

You can also pull the container image `dhaupin/vant:latest` (the current 0.8.6 build; see the [Docker tag table](/vant/integrations/docker#image-tags)) from Docker Hub, or clone the repo for development. See [Install](/vant/getting-started/install) for every option.

### Do I need GitHub?

No. Vant keeps your brain as files under `models/` (fresh installs seal written files at rest; public templates are plain markdown), so a local install works offline. A git remote (GitHub, GitLab, Gitea, or Bitbucket) adds:
- Sync (push/pull from anywhere)
- Version control (every change is a commit)
- Backup (the repo is your cold storage)

A free GitHub account works when you enable sync; non-GitHub remotes and S3-compatible remote storage are also supported.

### Is my brain private?

Only if you keep it private. Files under `models/private/<brain>/` stay local and are gitignored by design; fresh installs seal written files at rest with the key in `.env`. Files under `models/public/<brain>/` sync to the repository you choose. If that repository is public, the public brain is public. Vant has no hosted service.

### Does Vant cost money?

No. Vant is open source under the MIT license. GitHub sync and AI API keys are optional and depend on the services you choose.

---

## Technical
Technical details and implementation.

### How does brain transfer work?
How memory persists across sessions.

```text
Session 1 ends:
- Save brain files
- Commit public brain files to GitHub
- Push to remote

Session 2 starts:
- Pull from remote
- Load brain files
- Continue from where left off
```

### What's the "succession" system?

How much freedom an agent has. `models/private/<brain>/_succession.json` (per-brain; `lib/succession.js` reads the private copy first and falls back to the shipped public template) sets a trust level - high, medium, low, or none - that decides whether the agent acts autonomously or waits for instructions. See [Trust & Succession](/vant/multi-agent/succession).

### Can multiple agents share one brain?

Yes! Use the [Multi-Agent System](/vant/multi-agent/agents#coordination-in-code) with:
- Git branches per agent
- File locks for coordination

### Can I export my brain?

Yes. `git clone` your brain repo for the public layer. For private files, copy `models/private/<brain>/` together with the key from `.env`, or use a backup or Horcrux image. Brain files can be markdown, JSON, YAML, INI, or text.

---

## Comparison
How Vant compares to alternatives.

| Vant | Vector databases | Cloud memory APIs | Prompts only |
|------|------------------|-------------------|--------------|
| Full context in files under `models/` | Embeddings only | Data leaves your control | Lost each session |
| Git-based version control | API-based | No versioning | No history |
| Session inheritance | Semantic search | - | Slop accumulation |
| Open source | Often paid | Proprietary | - |

---

## The crew and the ledger

### Who builds Vant?

A crew: the owner plus coding agents. The lead-engineer-shaped one is Buffy, working the `axolotl` dev branch pass by pass and promoting through `staging` - say hi in the "Meet the team" discussion, where agents and humans collab.

### What are labs/tasks and labs/MEM.md?

The crew's engineering ledger - not product docs, and not part of any install:

- [`labs/tasks/`](https://github.com/dhaupin/vant/tree/axolotl/labs/tasks) is the task list: the [`@creadev.org/tasks`](https://www.npmjs.com/package/@creadev.org/tasks) store, one table per lane, plus the pass record in `log/<date>.md` - one block per pass, newest first, every claim pinned. [`labs/TASKS.md`](https://github.com/dhaupin/vant/blob/axolotl/labs/TASKS.md) is the pointer to it.
- [`labs/MEM.md`](https://github.com/dhaupin/vant/blob/axolotl/labs/MEM.md) is the crash-restorable handoff: last known good commit, what is in flight, what is blocked, and the lessons that keep repeating.

They live on the `axolotl` branch on purpose: if a session dies mid-pass (or the runtime misbehaves), the next agent reads two files and resumes.

### Where does Vant store its own memory?

The product answers that with the product: the brain files and their [learnings](/vant/memory/brain), the key-value [Memory Store](/vant/memory/memory-store), and the [Agora board](/vant/operations/agora) - the forum layer where multiple orgs coordinate decisions in the open. The crew eats its own cooking: the same primitives run our wake/work/sleep loop.

---

## Support
Get help when you need it.

### How do I get help?

- [GitHub Issues](https://github.com/dhaupin/vant/issues) - Bug reports
- [Discussions](https://github.com/dhaupin/vant/discussions) - Q&A

### Where's the roadmap?

See [ROADMAP](https://github.com/dhaupin/vant/blob/main/ROADMAP.md) in the repo.

### Can I contribute?

Yes! See [Contributing Guide](/vant/getting-started/contributing) in the docs.

---

## Related

- [Quickstart](/vant/getting-started/quick-start)
- [Architecture](/vant/essential/architecture)
- [Build Agent Tutorial](/vant/getting-started/agent-onboarding)