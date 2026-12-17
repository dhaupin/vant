---
version: 0.8.6
permalink: /advanced/search-architecture
layout: default
title: Search Architecture
description: The search architecture - indexers, embeddings, and the hybrid ranking stack.
nav_order: 91
---

> **v0.8.6+**: How search connects your memory islands.

## The Problem

Your brain lives in `models/private/<brain>/` - files with learnings, decisions, and context. When you search, it has to scan all of them. The LTC index and lazy loading keep that scan cheap.

**Without optimization:**
```text
Query "python"
→ Scan 1000s files
→ Parse each for relevance
→ Re-hydrate full content
→ Return results
= SLOW (seconds)
```

## Solution: 3-Layer Speed

| Layer | What | Speed |
|-------|------|-------|
| **LTC index** | Pre-built Long-Term-Core index over the corpus | Fast first hop |
| **Compact** | Accepted flag, NOT wired: no re-hydration skipping, no summaries | - |
| **Lazy Load** | Defer heavy module loading | Fast boot |

### Layer 1: The LTC Index

Search hits the LTC (Long Term Core) index instead of scanning raw files. Rebuild or refresh it with `freshLTC()`; read it with `getLTC()` (both real exports of lib/search.js).

### Layer 2: Compact Mode (accepted, not wired)

**There is no compact mode yet.** `lib/search.js` has no `compact` key at all: `search.query('python', { compact: true })` returns exactly the same results and the same re-hydrated context as `search.query('python')`, and `vant search --compact` prints its own notice ("Accepted for compatibility; rehydration skipping is not wired yet"). Do not rely on it to shorten an answer - pass a smaller `limit`/`maxTokens` instead.

```javascript
// Full search + rehydrate (rehydrateMaxSize: 51200 bytes default)
const { results, context } = await search.query('python');

// Accepted for compatibility, NOT read: the answer is identical to the call above.
const same = await search.query('python', { compact: true });
```

Re-hydration sketching (short summaries instead of full bodies) is a planned layer, not a current feature.

### Layer 3: Lazy Load

Heavy modules slow boot? Load on-demand.

**Lazy load delays heavy module loading until first use. Fast boot.**

```javascript
// Load the search module only on the path that needs it
const search = require('./lib/search');
```

The search module loads on first use; `vant.search` is a lazy accessor over `lib/search.js`.

## Islands Architecture

**Concept**: Your memories are **islands of context**. Search connects them.

```text
Query → Find islands → Re-hydrate context
    ↓        ↓              ↓
  Bridge  Discovery    Full content
```

Each brain file in `models/private/<brain>/` (and the public fallback in `models/public/<brain>/`) is an island:
- Contains specific learnings
- Connected to other islands via topics
- Discoverable via search

**Why it scales:**

| Memories | Traditional | Islands |
|----------|-------------|---------|
| 100 | ~1s | ~100ms |
| 1000 | ~10s | ~200ms |
| 10000 | timeout | ~500ms |

The LTC (Long Term Core) index is the "map". Git history is the "archive". Search uses the map to find islands, then re-hydrates from the archive.

## API

**Search module exposes all methods.**

```javascript
const search = require('./lib/search');

// Index access
search.getLTC();        // current LTC index
await search.freshLTC(); // rebuild it

// Search modes
search.query('python');                       // RAG: search + rehydrate
search.query('python', { compact: true });    // Accepted, NOT read (see Layer 2)
search.hybrid('python');                      // keyword BM25 + resolved vector lane
search.semantic('python', { limit: 10 });     // embedding-powered
search.getSettings();  // { compressionThreshold: 5120, rehydrateMaxSize: 51200, ragLimitMax: 20, ragTokenLimit: 3000 }
```

(The `getCacheStats`/`clearCache`/`searchLTC` surface was fiction - there is no query-result cache in lib/search.js and the text hop is `getLTC`.)

Every door says whether there was anything to search. An empty corpus answers `reason: 'no_corpus'` + `code: 'E_SEARCH_NO_CORPUS'` and `corpus: 0` from `queryBrain` (aliased `query`/`search`), `hybrid`, `hyde`, `semantic` and `stackSearch`; a populated corpus whose search found nothing carries no reason, so the two answers are distinguishable. `hyde` additionally reports `generated` (rows it synthesised for the prompt) and counts only corpus hits in `total`. `stackSearch` returns its results array with a non-enumerable, frozen `verdict` (`{ brains, corpus, total, truncated, reason?, code? }`) rather than adding shape keys to the rows.

```bash
# CLI
vant search python -l 3
vant search python --mode rag -l 3   # --compact is accepted but does nothing yet
```

**MCP tool available as `vant_search`** - call it with `{ "query": "python" }` (schema: `query` + `limit`; compact is a CLI option, not part of the registered tool schema).

## Security

Unchanged limits (lib/search.js getSettings + VAF check):
- Query: 500 chars max (VAF-validated)
- Re-hydrate: 51200 bytes max (`rehydrateMaxSize`)
- Compression threshold: 5120 (`compressionThreshold`)
- RAG limits: 20 results, 3000 tokens

## Related

- [Hybrid Sync](/vant/integrations/hybrid) - public/private brain split sync
- [Brain](/vant/memory/brain) - Memory islands
- [CLI](/vant/reference/cli) - Search command
- [MCP](/vant/runtime/mcp) - Search tool