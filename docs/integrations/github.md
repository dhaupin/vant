---
version: 0.8.6
permalink: /integrations/github
layout: default
title: GitHub Integration
description: The GitHub integration - repository setup, tokens, explicit sync, rate limits, and branch safety.
nav_order: 81
---

# GitHub Integration

Vant uses GitHub as one possible brain storage and sync backend. The brain is a set of files in a git repository, so a clone is a complete copy of the memory.

## Required setup

### 1. Create the repository

```bash
gh repo create vant-brain --private
```

Or create it in the GitHub web UI.

### 2. Generate a token

1. Go to https://github.com/settings/tokens.
2. Create a classic token with the `repo` scope, or create a fine-grained token with read and write access to the contents of the brain repository.
3. Copy the token into your environment or secret store.

### 3. Configure

Put the repository in `config.ini` (this is where `vant sync` reads it):

```ini
GITHUB_REPO=your-username/vant-brain
```

Then export the token:

```bash
export GITHUB_TOKEN=ghp_xxxxxxxxxxxx
```


`vant sync` reads `GITHUB_REPO` from `config.ini`, not from the environment. The GitHub provider connector also accepts `GITHUB_REPO` in the environment; `vant sync` does not.

Set the repository remote too:

```bash
git remote add origin https://github.com/your-username/vant-brain.git
```

Vant never writes the token into config files or git helpers.

## Token scopes

| Scope | Required | Description |
|-------|----------|-------------|
| `repo` | Yes for a classic token on a private repository | Full repository access, including contents and pull requests |
| Fine-grained contents read/write | Alternative to `repo` | Scoped to the brain repository |
| `read:user` | No | Read the user profile |
| `delete_repo` | No | Delete a repository |

For a private brain repository, the token must be able to read and write repository contents.

## Rate limits

GitHub API limits depend on the token and endpoint. Typical REST limits are 5,000 requests per hour for an authenticated user and 60 per hour unauthenticated. Git operations over HTTPS have separate limits.

`vant rate` shows Vant's local QoS rate limiter, not GitHub's API quota. To check GitHub's quota, use GitHub's rate-limit endpoint or GitHub CLI:

```bash
gh api rate_limit
```

`vant rate reset <clientId>` clears one local rate-limiter client. It does not reset a GitHub limit.

## Best practices

- Batch changes and push deliberately. `vant sync --push` commits the current changes and pushes the current branch.
- Do not schedule auto-commits or tight polling loops. GitHub's terms discourage using repositories as a database, and repeated polling spends API quota.
- Keep the repository private unless you intend to publish the brain.
- Rotate tokens after a suspected exposure and keep `.env` out of version control.

## Sync strategies

`vant sync` is git-based and explicit. Its default action is a fast-forward pull.

```bash
# Pull the current branch (default, fast-forward only)
vant sync

# Pull explicitly
vant sync --pull

# Commit and push the current branch
vant sync --push "brain update"

# Show git status
vant sync --status
```

Branch behavior:

- Sync works on the current branch. It never switches to a hard-coded branch.
- `main` and `master` are protected. A pull that targets one of them is refused unless you pass `--branch <name>` explicitly, even when you are already on that branch.
- `--reset` is the explicit destructive option that hard-resets the current branch to `origin/<branch>` and discards local changes. `--force` is accepted as an alias for `--reset`; neither is the default.
- Multi-provider push and pull are library calls in `lib/sync.js`. See [Sync](/vant/operations/sync).

## Branching strategy

Keep the production brain on `main` and use short-lived branches for experiments or agent work.

```bash
git checkout -b experiment-feature
# Make changes.
git push -u origin experiment-feature
# Open a PR and merge when ready.
```

For agent work, use an `agent-<name>` branch and commit with the `agent-<name>:` prefix. See [Multi-Agent](/vant/multi-agent/agents).

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| `403 Forbidden` | Check the token scopes and that the token is not expired |
| `404 Not Found` | Verify `GITHUB_REPO` in `config.ini`, the remote URL, and repository access |
| Rate limit exceeded | Wait for the reset or use a different token or provider |
| Merge conflict | Pull the latest branch and resolve conflicts manually before pushing |
| Protected branch refused | Work on a feature branch or pass `--branch <name>` deliberately |

## Security

| Practice | Description |
|----------|-------------|
| Never commit `.env` | Add `.env` to `.gitignore` |
| Use a private repository | Keep brain contents private unless publication is intended |
| Rotate tokens | Refresh tokens after exposure or staff changes |
| Use fine-grained tokens | Restrict the token to the brain repository when possible |

## Related

- [Troubleshooting](/vant/advanced/troubleshooting) - problem solving
- [Multi-Agent](/vant/multi-agent/agents) - branch workflow
- [Providers](/vant/integrations/providers) - GitLab, Bitbucket, Gitea, and failover
- [CLI Reference](/vant/reference/cli) - all commands
