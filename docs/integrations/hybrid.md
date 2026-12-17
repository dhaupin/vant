---
version: 0.8.6
permalink: /integrations/hybrid
layout: default
title: Hybrid Sync
description: Hybrid Sync - classify configured providers as public or private and push each group separately.
nav_order: 87
---

# Hybrid Sync

> Split sync by provider classification: public providers receive public pushes, private providers receive private pushes.

## What hybrid sync does

Hybrid sync classifies configured sync provider names, such as `github` or `gitlab`, as `public` or `private`. `pushPublic()` pushes only the providers classified as public. `pushPrivate()` pushes only the providers classified as private. The classification is stored in the brain's sync privacy config.

This is a provider-level split, not a per-file split. If you need separate brain content in separate repositories, use separate brains or separate installs.

## API

The functions live in `lib/sync.js`. The package root does not export `hybrid` in v0.8.6.

```javascript
const hybrid = require('./lib/sync');

// Classify providers
hybrid.setPrivacy('github', 'private');
hybrid.setPrivacy('gitlab', 'public');

// Push only one group
await hybrid.pushPublic();
await hybrid.pushPrivate();

// Push every configured provider
await hybrid.pushAll();

// Read the current classification
hybrid.getSummary();
// { name: 'Sync', type: 'sync', enabled: true, defaultPrivacy: 'private',
//   publicRepos: ['gitlab'], privateRepos: ['github'] }
```

`setPrivacy(repo, privacy)` accepts only `public` or `private`. The value is matched against a configured provider's `getType()` name when a push runs.

## CLI

The routed command is `vant hybrid` (the bin file is `bin/hybrid-sync.js`).

```bash
vant hybrid                       # Summary
vant hybrid --public              # Push to providers classified public
vant hybrid --private             # Push to providers classified private
vant hybrid --set github private  # Classify a provider
```

`vant hybrid --public` and `--private` fail with a config error when no provider is classified for that group or when the classified name is not a configured provider.

## Use cases

| Provider | Privacy | Why |
|----------|---------|-----|
| `github` | private | Private brain repository |
| `gitlab` | public | Public mirror or shared team repository |
| `gitea` | private | Self-hosted internal backup |

## Related

- [Sync](/vant/operations/sync) - multi-provider sync and rewrite protection
- [Providers](/vant/integrations/providers) - provider setup and capabilities
- [GitHub](/vant/integrations/github) - GitHub setup
- [Untrusted Remote](/vant/advanced/nsc9-spec) - the transport this trust model wraps
