---
version: 0.8.6
permalink: /essential/onboard
layout: default
title: Knowledge Base Browser
description: vant onboard - read-only browser and search over every brain file, plus install status and wake briefings.
nav_order: 39
---

# Knowledge Base Browser

`vant onboard` is the read-only command-line browser over your Vant brain. It reports the install state, lists brain files, reads one file, searches file content, and prints a wake briefing. It does not prompt interactively. On a fresh install, run `vant start` once first; it seeds `identity.md`, `goals.md`, `lessons.md` and `start.md`. Until then `vant onboard files` is empty and `vant onboard read identity.md` exits 1 and names the missing file.

## Commands

The routed `onboard` command exposes a small fixed verb set:

```bash
# Install state + next steps (the wake-loop anchor)
vant onboard status

# Start-of-session ceremony: install status + brain summary
vant onboard wake

# One-screen session stats (bare `vant onboard` prints the same summary)
vant onboard summary

# List and read brain files
vant onboard files
vant onboard read identity.md

# Full-text search across the brain (matches file content)
vant onboard search goals

# Diagnostics and help
vant onboard system
vant onboard help
```

## Core files

Start with these brain files when waking up:

| File | Importance | What It Tells You |
|------|------------|-------------------|
| identity.md | Critical | Who you are |
| goals.md | Critical | What to do |
| lessons.md | High | What you've learned |
| preferences.md | Medium | How you like to work |
| boundaries.md | High | What you won't do |

Additional files cover decisions, style, and system state. Use `vant onboard files` for the live list in the active brain, and `vant onboard system` for internal system files.

## Search

`vant onboard search <term>` matches file content without scoring embeddings. It returns matching files with their titles and a preview.

```bash
vant onboard search "authentication"
vant onboard search "python"
```

For scored BM25 or hybrid retrieval, use `vant search` instead (see [Brain Search](/vant/memory/search)).

## Use cases

When a session opens, check the install state and print the brain summary:

```bash
vant onboard status
vant onboard wake
```

To find a past learning without loading a large prompt, search the brain first:

```bash
vant onboard search "python"
```

Review the brain directly:

```bash
vant onboard read lessons.md
```

## Related

- [Brain](/vant/memory/brain) - Brain structure and file layout
- [Getting Started](/vant/getting-started/) - First install and setup
- [Hybrid Sync](/vant/integrations/hybrid) - Public/private brain split sync
- [Islands](/vant/essential/islands) - Lazy-loading integrations

## Next

- [Islands](/vant/essential/islands) - Lazy-loading integrations
