---
version: 0.8.6
permalink: /essential/custom-island
layout: default
title: Custom Islands
description: Write your own island - the load-trigger contract for lazily-loaded brain modules.
nav_order: 41
---

# Tutorial: Create Custom Islands

> 10-minute tutorial to create custom islands for your brain

## What You'll Build

Custom islands that load on-demand when triggered.

## Why Islands?

Islands let you lazy-load brain components:
- Only load what's needed
- Reduce memory usage
- Organize by topic/skill

## Default Islands

Vant comes with built-in islands (`DEFAULT_ISLANDS` in `lib/islands.js`):

| Island | Type | Triggers |
|--------|------|---------|
| identity | static (always) | - |
| learnings | static (always) | - |
| decisions | static (always) | - |
| github | lazy | "github", "pr", "issue", "push", "repo", "commit", "branch" |
| gitlab | lazy | "gitlab", "merge", "mr" |
| bitbucket | lazy | "bitbucket" |
| linear | lazy | "linear", "project", "issue", "tracker" |
| trust | lazy | "trust", "reputation", "score" |
| market | lazy | "market", "trade", "listing", "bid" |
| evolution | lazy | "evolution", "session", "insight", "learning" |

## Create Custom Island

### Step 1: Extend Islands

The no-fork path is `islands.createIsland(name, { type, triggers, content })` from `lib/islands.js` (shown under [Island Manifest](#island-manifest) below); editing `DEFAULT_ISLANDS` in `lib/islands.js` is the fork-and-ship alternative. The manifest stores `source: 'corpus'` for a static island and `source: 'storage'` for a lazy island. For a lazy island, pass `source: 'storage'` so no starter brain file is written. This tutorial uses a static corpus island so its content lives in a brain file:

```javascript
const DEFAULT_ISLANDS = {
    // ... existing islands ...
    herbalism: { 
        name: 'Herbalism', 
        type: 'static',
        source: 'corpus',
        triggers: ['herb', 'plant', 'medicine'] 
    },
    // Add more...
};
```

**Runtime API**

```javascript
const islands = require('./lib/islands');

// Get available islands
const available = islands.getAvailable();
// [{ key: 'identity', name: 'Identity', type: 'static' }, ...]

// Find islands whose triggers match the prompt
const matches = islands.findTriggers('What herbs help with sleep?');
// ['herbalism'] once an herbalism island is registered

// Auto-hydrate from prompt
await islands.autoHydrate('I need to work with GitHub PRs');
```

### Step 2: Add Content

A static island loads `<name>.md` from the active brain root. Create the island with `islands.createIsland(...)` (shown under [Island Manifest](#island-manifest) below) or write its content through the brain API:

```javascript
const brain = require('./lib/brain');
await brain.writeTo(
    { name: brain.currentBrain(), type: 'private' },
    'herbalism.md',
    '# Herbalism\n\n## Teas\n- Chamomile: sleep, anxiety\n'
);
```

The content can look like:

```markdown
# herbalism.md

## Teas
- Chamomile: sleep, anxiety
- Peppermint: digestion, headaches
- Ginger: nausea, inflammation

## Tinctures
- Echinacea: immune support
- Valerian: sleep
```

Read it back with `vant onboard read herbalism.md`. `brain.writeTo` keeps sealed-at-rest brain files encrypted and works the same on unencrypted brains; do not create or edit `models/private/<brain>/herbalism.md` directly when Vant manages the brain or the files are sealed.

### Step 3: Trigger Usage

```javascript
const vant = require('./lib/vant');
const islands = require('./lib/islands');

// Think about herbs - the runtime can auto-hydrate a matching island
await islands.autoHydrate('What herbs help with sleep?');
const result = await vant.think('What herbs help with sleep?');

// Check hydrated islands
console.log(islands.getHydrated());
// ['identity', 'learnings', 'decisions', ...]
```

## Programmatic Load

```javascript
const islands = require('./lib/islands');

// Load specific island (get data)
const data = await islands.load('github');

// Load + track as hydrated
await islands.hydrate('github');

// Get all available islands
const all = islands.getAvailable();
```

## Island Manifest

Islands live in a manifest (`models/private/islands.json`) merged over `DEFAULT_ISLANDS` at load time. Reads keep a legacy fallback to a manifest sitting beside the brain (`models/public/<brain>/islands.json`); writes always land in `models/private/islands.json`, so a runtime write cannot dirty the shipped template. The public way to add one is `createIsland` - it validates, registers the definition, and stamps a brain file for static islands:

```javascript
const islands = require('./lib/islands');

islands.createIsland('herbalism', {
    type: 'static',
    source: 'corpus',
    triggers: ['herb', 'plant']
});
// -> { name: 'herbalism', type: 'static', source: 'corpus', triggers: ['herb', 'plant'] }

// Triggers are adjustable later
islands.updateTriggers('herbalism', ['herb', 'plant', 'medicine']);
```

A lazy island uses `source: 'storage'` and stores JSON data with `islands.save(name, data)`; a runtime island reads live state from a named module in `RUNTIME_ISLANDS`. There is no exported `saveManifest` - `save(name, data)` persists island DATA into the registered island's storage slot.

## Use Cases

### Skills Island

```text
models/private/vant/python.md
models/private/vant/javascript.md
models/private/vant/docker.md
```

Tools you've learned, triggers on tool names:

```javascript
const result = await vant.think('How do I use Docker?');
// → Loads python island, then docker island
```

### Project Island

```text
models/private/vant/myapp.md
```

Project context, triggers on project name:

```javascript
const result = await vant.think('Update myapp');
// → Loads myapp project island
```

### Client Island

```text
models/private/vant/acme.md
```

Client context, triggers on client name:

```javascript
const result = await vant.think('Contact acme about invoice');
// → Loads acme client island
```

---

## Related

- [Islands Guide](/vant/essential/islands)
- [Runtime API](/vant/runtime/runtime)
- [Search](/vant/memory/search)