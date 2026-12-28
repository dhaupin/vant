---
version: 0.8.6
permalink: /essential/islands
layout: default
title: Islands - Lazy-loading
description: Islands - lazy-loaded brain modules keyed off triggers, corpus- and storage-backed.
nav_order: 36
---

# Vant Islands

Vant's island system splits the brain into lazy-loadable components. Static islands always load from the brain corpus; lazy islands load on demand when their triggers match.

## Default islands

Default definitions live in `lib/islands.js` (`DEFAULT_ISLANDS`). `models/private/islands.json` is merged over them at load time.

| Island | Type | Source | Triggers |
|--------|------|--------|----------|
| identity | static | corpus | always loaded |
| learnings | static | corpus | always loaded |
| decisions | static | corpus | always loaded |
| github | lazy | storage | github, pr, issue, push, repo, commit, branch |
| gitlab | lazy | storage | gitlab, merge, mr |
| bitbucket | lazy | declared slot (loads null) | bitbucket |
| linear | lazy | declared slot (loads null) | linear, project, issue, tracker |
| trust | lazy | runtime (`lib/trust`) | trust, reputation, score |
| market | lazy | runtime (`lib/market`) | market, trade, listing, bid |
| evolution | lazy | runtime slot with no module (loads null) | evolution, session, insight, learning |

A definition may name one of the closed source list (`corpus`, `storage`, `runtime`), or no source at all for a declared slot with nothing wired. An unknown source refuses with `E_ISLAND_SOURCE_UNKNOWN`; an unlisted runtime name refuses with `E_ISLAND_RUNTIME_UNKNOWN`.

## Function surface

All functions are exported by `lib/islands.js`:

| Function | What |
|----------|------|
| `load(name, options)` | Load one island (async) |
| `loadVerdict(name, options)` | Load with a structured verdict |
| `save(name, data)` | Save data into an island's storage slot |
| `hydrate(name, options)` | Load and record an island as hydrated (async) |
| `dehydrate(name)` | Remove an island from the hydrated set |
| `findTriggers(prompt)` | Return island names whose triggers match the prompt |
| `autoHydrate(prompt, options)` | Find matching islands and hydrate them (async) |
| `getAvailable(userCtx)` | List available islands |
| `getHydrated()` | List currently hydrated islands |
| `getManifest()` | Read the merged manifest (async) |
| `status(name)` | Report one island's status |
| `createIsland(name, options)` | Add a validated island definition |
| `updateTriggers(name, triggers)` | Replace an island's triggers |
| `deleteIsland(name)` | Remove an island definition |
| `enableIsland(name)` / `disableIsland(name)` | Toggle an island |
| `bulkCreate(islands)` / `bulkDelete(names)` | Apply create or delete to a list |
| `islandTaxonomy(name, def)` | Validate a definition's declared source |

## CLI Usage

The routed `vant islands` command exposes the runtime wrapper. `vant islands-boot` runs the boot-oriented helper.

```bash
# List islands
vant islands list

# Create a static corpus island with triggers (use islands.createIsland for lazy/runtime options)
vant islands create herbalism --triggers herb,plant,medicine

# Find triggers for a prompt
vant islands trigger "fix github pr"

# Load one island
vant islands load github

# List RLS-gated islands
vant islands boundaries

# Componentized boot: list, auto-hydrate, or hydrate one island
vant islands-boot --list
vant islands-boot --prompt "fix github pr"
vant islands-boot --island identity
```

`--island <name>` hydrates one island. A static island such as `identity` works on a fresh install; a lazy island with no stored data, such as `github`, exits 1 with `Hydrate failed: github`.

## API Usage

```javascript
const islands = require('./lib/islands');

// Find islands that match a trigger (substring match; more than one can match)
const found = islands.findTriggers('fix github pr');
// ['github']

// A bare "issue" matches both the github and linear triggers
const issueMatch = islands.findTriggers('github issue');
// ['github', 'linear']

// Auto-hydrate matching lazy islands (async); returns hydrated island names
const hydrated = await islands.autoHydrate('fix github pr');
// Hydrates matching islands with data; static islands are always available

// Hydrate one island
await islands.hydrate('identity');

// Inspect the merged manifest
const manifest = await islands.getManifest();
```

## Manifest and state

Island definitions and data are brain data. The manifest write path is `models/private/islands.json`; reads also honor the legacy `models/public/<brain>/islands.json` fallback. Static islands live as brain files in the active brain directory (`models/private/<brain>/<name>.md`). `createIsland` validates the name, stores the definition, and creates a starter file for a corpus-backed island.

## Custom Islands

Create an island without editing the module:

```javascript
const islands = require('./lib/islands');

islands.createIsland('herbalism', {
    type: 'lazy',
    source: 'storage',
    triggers: ['herb', 'plant', 'medicine']
});

islands.updateTriggers('herbalism', ['herb', 'plant', 'medicine', 'tea']);
```

See [Tutorial: Custom Islands](/vant/essential/custom-island) for the full walkthrough.

## Files

- `lib/islands.js` - Island registry, manifest, taxonomy, and lazy loader
- `bin/islands.js` - Routed `vant islands` CLI
- `bin/islands-boot.js` - Boot-oriented island CLI

---

## Related

- [Brain](/vant/memory/brain) - Public/private brain split and island definitions as data
- [Custom Islands](/vant/essential/custom-island) - Create your own island
- [Runtime](/vant/runtime/runtime) - Runtime API
