---
version: 0.8.6
permalink: /operations/sync
layout: default
title: Multi-Provider RAID Sync
description: Multi-provider RAID sync - git as the transport, providers pluggable, mirrors verifiable.
nav_order: 53
---

# Multi-Provider RAID 1 - Sync Manager

Sync Vant brain to multiple providers simultaneously for redundancy. If one provider fails, the agent automatically fails over to the next available provider.

## Why RAID?

- **Resilience**: No single point of failure
- **Throttle resistance**: If GitHub throttles, use GitLab
- **Geographic distribution**: Sync to global + self-hosted
- **Peace of mind**: Your agent is always backed up

## How It Works

```text
       ┌──────────┐
       │   Brain  │
       └────┬─────┘
            │
      ┌─────┴─────┬─────────┐
      ▼           ▼         ▼
  ┌───────┐ ┌───────┐ ┌───────┐
  │GitHub │ │GitLab │ │Self-  │
  │      │ │      │ │Hosted │
  └──┬───┘ └──┬───┘ └──┬───┘
     │        │        │
  └────┴──────┴──────┘
       Auto-failover
```

## Usage

```javascript
const sync = require('./lib/sync');

// Check RAID status
console.log('RAID:', sync.isRAID() ? 'ACTIVE' : 'inactive');
console.log('Providers:', sync.getProviderCount());

// Push to ALL configured providers
const result = await sync.pushAll({
    commitMessage: 'Vant sync update'
});

// Pull from first available (order = registry order)
const pulled = await sync.pullAny();

// Prefer a specific provider on pull
const fromGitlab = await sync.pullAny({ provider: 'gitlab' });

// Per-provider connectivity + branch counts
const status = await sync.getStatus();
// { providers: { github: { connected, branches, current }, ... } }
```

`pullAny` returns `{ success, results, errors, servedBy, servedFallback, refusedFallbacks }`; each successful provider row carries `applied` with the change set (`added`, `updated`, `removed`, `unchanged`, `total`). A provider that fails is skipped and the next is tried. Also exported: `rebase(provider)`, `diffCorpus()`, `scanConflictMarkers()`, `getConfiguredProviders()`, plus the round-trip verify seams `verifyProvider(name)` / `verifyAllProviders()`.

The `vant sync` CLI operates on the current git branch and the configured origin. The multi-provider `pushAll()` and `pullAny()` calls above are library calls over the configured provider tokens. See [GitHub](/vant/integrations/github) for the CLI flags.

## Remote history rewrites (vant#628)

A sync must tell "the remote advanced" from "the remote was rewritten". Each successful sync records the remote tip it accepted, per branch, in the active brain's `.providers.json`, under the provider's row (`tips`). The next sync fetches the branch and asks one question: is the last accepted tip an ancestor of the new one?

| Verdict | Meaning | Answer |
|---|---|---|
| `first` | no tip recorded (a new install or a new branch) | accept |
| `same` | the tip did not move | accept |
| `advance` | the old tip reaches the new one | accept |
| `rewind` | the new tip reaches the old one (history went backwards) | refuse |
| `rewrite` | neither reaches the other (a force-push) | refuse |

A refusal is typed `SYNC_CONFLICT` and names both tips; the pull or push is never reached, so nothing is applied and nothing is published. The push side also refuses a remote that advanced unseen (`pull before pushing`) before it commits.

The explicit override is `force: true` on `pullAny()`/`pushAll()` (the MCP tools take `force`), or `VANT_SYNC_ALLOW_REWRITE=1` in the environment. The answer marks it `remote.override: true`, so an accepted rewrite is visible in the result, never silent. `pullAny({ dryRun: true })` reports the same verdict without applying anything.

A provider that does not expose the three git reads (`remoteHead`, `fetchBranch`, `isAncestor`) is skipped by the guard, never guessed at.

## Configuration

A provider is configured when its token + repo resolve. Tokens come from config or env per provider class (`lib/connectors/`):

```bash
# GitHub
export GITHUB_TOKEN=ghp_xxx
# The `vant sync` CLI reads GITHUB_REPO from config.ini; the provider
# library reads GITHUB_REPO from the environment.

# GitLab
export GITLAB_TOKEN=glpat_xxx
export GITLAB_REPO=owner/repo        # optional; else detected from git remote

# Bitbucket
export BITBUCKET_TOKEN=xxx

# Gitea / self-hosted (git-over-HTTPS via CLI git)
```

## Provider Priority

On pull, providers are tried in order:

1. First configured provider
2. Second configured provider
3. ...and so on

Set preference (reorders the trial order):

```javascript
const pulled = await sync.pullAny({ provider: 'gitlab' });
```

## Results Structure

```javascript
{
    success: true,  // At least one succeeded
    results: {
        github: { success: true },
        gitlab: { success: false, error: 'rate limited' }
    },
    errors: [
        { provider: 'gitlab', error: 'rate limited' }
    ]
}
```

## Use Cases

1. **Multi-cloud backup**: GitHub + GitLab
2. **Enterprise + GitHub**: Internal + public
3. **Throttle protection**: Primary + fallback
4. **Migration**: Old + new provider

## Caveats

- All providers must have same repo structure
- Merge conflicts on divergence
- Rate limits still apply per-provider
- No atomic transactions (yet)

## Related

- [Hybrid Sync](/vant/integrations/hybrid) - Public/Private split
- [Citations](/vant/memory/citations) - Git-backed source tracking
- [Multi-Repo](/vant/integrations/repos) - External repos