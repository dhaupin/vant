---
version: 0.8.6
permalink: /integrations/providers
layout: default
title: Multi-Git Provider Support
description: Multi-git provider support - GitHub, GitLab, Gitea, Bitbucket, and self-hosted doors.
nav_order: 86
---

# Multi-Git Provider Support

Vant now supports multiple git providers through a universal abstraction layer. This enables branching, commit, and PR operations across GitHub, GitLab, Bitbucket, and self-hosted git instances.

## Supported Providers

| Provider | Token Env Var | PR Type |
|----------|--------------|---------|
| GitHub | `GITHUB_TOKEN` | Pull Request |
| GitLab | `GITLAB_TOKEN` | Merge Request |
| Gitea | `GITEA_TOKEN` | Pull Request |
| Bitbucket | `BITBUCKET_TOKEN` | Pull Request |
| Self-Hosted | Generic git CLI | N/A |

## Auto-Detection

Vant automatically detects which provider to use based on your git remote URL:

```bash
# GitHub
git remote add origin https://github.com/owner/repo

# GitLab  
git remote add origin https://gitlab.com/owner/repo

# Bitbucket
git remote add origin https://bitbucket.org/owner/repo
```

## Configuration

### GitHub

```bash
# Provider layer environment for library calls:
export GITHUB_TOKEN=ghp_xxx
export GITHUB_REPO=owner/repo

# The `vant sync` CLI reads GITHUB_REPO from config.ini instead.
```

### GitLab

```bash
export GITLAB_TOKEN=glpat_xxx
export GITLAB_REPO=owner/repo
```

### Bitbucket

```bash
export BITBUCKET_TOKEN=xxx
export BITBUCKET_WORKSPACE=workspace
export BITBUCKET_REPO=repo
```

### Gitea

```bash
export GITEA_URL=https://gitea.example.com
export GITEA_REPO=owner/repo
export GITEA_TOKEN=xxx
```

The repository variables above configure the provider API and branch operations. The `vant sync` CLI reads `GITHUB_REPO` from `config.ini` instead.

## Usage in Code

```javascript
const { getProvider } = require('./lib/remote');

// Auto-detect provider (or pass a type: getProvider('github'))
const provider = getProvider();

// Check if configured
if (provider.isConfigured()) {
  // Use provider API
  await provider.checkout('agents/my-agent');
  await provider.commit('Made changes');
  await provider.push();
  
  // Create PR
  const pr = await provider.createPR({
    source: 'agents/my-agent',
    target: 'main',
    title: 'My PR Title',
    body: 'Description'
  });
}
```

## Branch Module Integration

The `lib/branch.js` module now automatically uses providers:

```javascript
const branch = require('./lib/branch');

const status = await branch.status();
console.log(status.provider); // 'github', 'gitlab', 'bitbucket', or 'cli'

const pr = await branch.createPR({
  source: 'agents/my-agent',
  target: 'main',
  title: 'Feature PR'
});
```

## API Reference

### GitProvider Methods

| Method | Description |
|-------|-------------|
| `getType()` | Returns provider name |
| `isConfigured()` | Check if token is set |
| `checkout(branch, options)` | Switch/create branch |
| `commit(message, options)` | Commit changes |
| `push(branch)` | Push to remote |
| `pull(branch)` | Pull from remote |
| `listBranches()` | List all branches |
| `currentBranch()` | Get current branch |
| `createPR(options)` | Create PR/MR |
| `getPRStatus(id)` | Get PR status |
| `getRepoInfo()` | Get repo info |
| `updateAvatar(path)` | Update profile picture |

## Fallback Behavior

If no provider token is configured, Vant falls back to generic git CLI commands. All operations work the same way - providers are used when available, CLI when not.

## Failover and the safety posture (vant#636)

`sync.pullAny()` walks the configured providers in order (the `provider` option moves one to the front) and stops at the first that works. That is a posture decision: the remote-move guard (`vant#628`) needs three git reads, and a provider that lacks them answers **`unsupported`** - the pull proceeds and the rewrite protection is gone.

So a provider DECLARES what it can guarantee. The declaration is derived, not hand-listed: a connector that implements a method has the capability, and one that inherits the base refusal does not.

```javascript
const remote = require('./lib/remote');

const provider = remote.getProvider('github');
provider.capabilities();
// { push: true, pull: true, prCreate: true, remoteMoveGuard: true, verify: false }

// Would this fallback downgrade the posture? null = allowed.
remote.failoverRefusal(primary, fallback);
// { ok: false, code: 'PROVIDER_CAPABILITY_MISSING', provider: 'weak',
//   required: ['remoteMoveGuard'], missing: ['remoteMoveGuard'], message: '...' }
```

The rule is **a fallback may not drop a safety capability the primary held**. The primary (after an explicit preference) is the baseline. A single provider is never refused for being what it is - nothing was downgraded.

When a fallback is refused, `pullAny()`:

- never calls it, and records `{success:false, code:'PROVIDER_CAPABILITY_MISSING', missing:[...]}` in its per-provider result;
- names it in the thrown failure's `refusedFallbacks`, not only in the log;
- returns `servedBy` and `servedFallback` on success, and appends one `sync:pull:served` audit row naming the provider that actually served.

The capability matrix, read from `capabilities()` on this tree:

| Provider | push | pull | prCreate | remoteMoveGuard | verify |
|---|---|---|---|---|---|
| GitHub | yes | yes | yes | yes | no |
| GitLab | yes | yes | yes | yes | no |
| Bitbucket | yes | yes | yes | yes | no |
| Gitea | no | no | no | yes | no |
| Self-hosted | yes | yes | yes | yes | no |
| Any test double / bare connector | method shape | method shape | method shape | three git reads | method shape |

Read the Gitea row as the derivation working, not as a policy: its connector implements the HTTP surface (`createPullRequest`, file APIs) but not the git-CLI `push`/`pull`/`createPR` methods, so a sync through it fails loudly at the operation. `verify` is `false` everywhere because no git connector implements it; `RemoteTransport.verify()` says so honestly rather than answering a pass it cannot prove.

**Scope.** This matrix is the git/sync failover. The tree has no model-provider failover today: `lib/embedders/openai.js` is the one live model path, so a `strictToolSchema` / `maxContext` / `moderation` downgrade has no second provider to select. When a model failover lands, it must declare those capabilities the same way and pass through `failoverRefusal()` - the rule is not specific to git.

## Related

- [GitHub](/vant/integrations/github) - GitHub provider
- [Sync](/vant/operations/sync) - Sync operations