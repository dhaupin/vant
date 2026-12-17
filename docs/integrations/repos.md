---
version: 0.8.6
permalink: /integrations/repos
layout: default
title: External Repos
description: Register external git repositories, mount them in Vant's registry, and pull local checkouts on demand.
nav_order: 89
---

# External Repos

The repos storage keeps a small registry of external git repositories. It lives under the active brain root (`models/private/<brain>/repos/config.json` by default) and stores each registration and the list of mounted names.

This surface is a registry and a local-checkout puller. It does not clone a remote URL, and it does not auto-load skills from a repository. Use [Agent Skills](/vant/integrations/agent-skills) for skill packages and [Sync](/vant/operations/sync) for brain sync.

## API

```javascript
const Storage = require('vant-os').storage;
const repos = Storage.get('repos');

// Register a repository, optionally naming a local checkout
repos.register('my-skills', 'https://github.com/user/skills-repo', {
    localPath: '/srv/checkouts/skills-repo'
});

// Mark it mounted
await repos.mount('my-skills');

// Check registration
repos.has('my-skills'); // true once registered

// Pull local checkouts that are mounted
const result = await repos.pull('my-skills');
// { pulled: ['my-skills'], skipped: [], failed: [] }

// Remove the registration and mount
repos.forget('my-skills');
```

### Methods

| Method | Behavior |
|--------|----------|
| `register(name, url, options)` | Stores `{ url, ...options }` under `name`. Returns `false` for an empty name or URL. `options.localPath` names an existing local checkout |
| `mount(name)` | Adds `name` to the mounted list. Idempotent. Returns the registration or `null` if unknown |
| `unmount(name)` | Removes `name` from the mounted list. Keeps the registration |
| `forget(name)` | Removes both the mount and the registration. Returns `{ removed, name, wasRegistered, wasMounted }` or `{ removed: false, reason }` |
| `has(name)` | Returns true when the name is registered |
| `list()` | Returns registered names |
| `pull(name?)` | Pulls one mounted repo or all mounted repos that have a local checkout. See below |

### Pull requirements

`pull()` is gated by `storage.autoSync`. Without it, the call throws a typed error:

```bash
vant config set storage.autoSync true
```

For each selected repo, Vant runs `git -C <localPath> pull --ff-only` with a timeout and no interactive prompt. The result reports:

- `pulled`: names whose pull succeeded.
- `skipped`: repos without a `localPath`, with the reason.
- `failed`: repos whose pull failed, with the git error.

A registration without a local checkout is never reported as pulled.

## CLI

```bash
vant repos --list
vant repos --register my-skills https://github.com/user/skills-repo
vant repos --mount my-skills
vant repos --unmount my-skills
vant repos --pull
```

`vant repos --unmount <name>` calls `forget()`, so it removes the registration as well as the mount. `vant repos --pull` requires `storage.autoSync=true`. The CLI `--register` verb stores only the name and URL, so its entries have no `localPath` and are skipped by `--pull`. To make a repo pullable, register it through the API with `localPath` or edit the registration through the API.

## Related

- [Agent Skills](/vant/integrations/agent-skills) - skill package layout and installation
- [Sync](/vant/operations/sync) - brain sync and provider failover
- [Storage](/vant/operations/storage) - the storage facade
