---
version: 0.8.6
permalink: /memory/prune
layout: default
title: Pruning
nav_order: 29
description: Keep the brain corpus lean - prune stale and fluff files from the brain's prune category dirs before sync.
---

# Pruning

> A brain that grows forever stops being read. Prune it.

Brains accumulate. Lessons repeat, goals go stale, files nobody reads slow down every corpus load and every embedding pass. The prune surface removes the weight on purpose.

## CLI

Preview what would go:

```bash
vant prune --dry-run
```

Apply it (bare `vant prune` is itself a dry run - deletion needs the force flag):

```bash
vant prune --force
```

More ways to look before you delete:

```bash
vant prune --list    # show prunable files
vant prune --stats   # prune statistics
```

Prune walks each brain's prune category directories (`learnings`, `memories`, `decisions`, `todos`) at the brain root, and the same directories under a legacy `v<version>/` subdirectory. A file there is a candidate when it is older than `prune.staleDays` or is fluff (too short or too thin to carry a fact). A brain's own markdown at its root is never a candidate, a brain directory is never deleted, and `models/public` is never in scope because it is the shipped OS template. Only the active brain is scanned by default; `--all-brains` adds every other private brain, and the CLI names the brains it skipped rather than leaving them out silently.

## Preview vs run

A plain `vant prune` is a **preview**: it reports what it would remove and deletes nothing. It still records the pass - a scan that finds candidates appends a `dryRun: true` row to the brain's `.prune_ledger.json`, so the ledger shows what was previewed and when. A scan that finds no candidates writes nothing at all and prints what it walked (roots, category dirs, skipped brains) instead of claiming a clean prune. `--force` runs for real, and `--dry-run` always wins over it (a run that says preview never deletes). Set `prune.autoClean = true` to make a plain run clean without asking.

## Loop mode

Runs pruning on an interval in the foreground (use `nohup` or a systemd unit to detach):

```bash
vant prune --daemon
vant prune --daemon --interval=21600000   # interval in ms (default: 24h)
```

Each loop tick runs a real prune pass under an internal admin context (`prune-daemon`), so `--stale-days=<n>` can override the age threshold there too.

## Tuning

```bash
vant prune --list --stale-days=30   # age threshold override (default: 90)
vant prune --list --no-fluff        # stale files only, skip fluff detection
vant prune --list --all-brains      # every other private brain too (default: the active one)
```

(`--no-fluff` is honored on the `--list` pass; the main prune pass always runs with fluff detection on.) The stale-days default comes from the `prune.staleDays` config key (`lib/prune.js` exports it as `DEFAULT_STALE_DAYS`), and `vant config set prune.staleDays 30` reaches it. `--stale-days=0` is a real threshold (everything older than today), not a missing value.

## Programmatic

```javascript
const prune = require('./lib/prune');
// NOTE: sandbox-gated - a userCtx is required (VAF fail-closed otherwise)
const result = await prune.prune({ dryRun: true, userCtx });
```

`prune()` takes `{ dryRun, staleDays, removeFluff, userCtx }`. The result reports what was found and what was removed before anything is deleted, so the dry-run result can be reviewed in automation. Related exports: `getStats()`, `listPrunable()`, `isFluff()`, `DEFAULT_STALE_DAYS`.

## Practice

Prune on a schedule, not on a feeling. The cron surface can drive it periodically:

```bash
vant cron list
```

Shows scheduled jobs; add a prune job through `vant cron`. Keep the interval honest: a monthly prune of an active brain is usually enough, and the dry-run result makes each pass reviewable before it is destructive.

## Related

- [Cron](/vant/operations/cron) - scheduling the prune pass
- [Tempo](/vant/memory/tempo) - the attention ledger prune respects
- [Memory](/vant/memory/) - the section overview
