---
version: 0.8.6
permalink: /advanced/search-architecture
layout: default
title: Search Architecture
description: The search architecture - corpus loading, embeddings, and the hybrid ranking stack.
nav_order: 91
---

# Search Architecture

> **v0.8.6+**: How search connects your memory islands.

## The Problem

Your brain lives in `models/private/<brain>/` - files with learnings, decisions, and context. When you search, Vant loads that corpus and filters it by query terms. The LTC text and lazy loading keep the path light.

**Without optimization:**
```text
Query "python"
→ Scan 1000s files
→ Parse each for relevance
→ Re-hydrate full content
→ Return results
= SLOW (seconds)
```

## How a search runs

| Layer | What | Effect |
|-------|------|--------|
| **Corpus search** | Query terms matched against the loaded brain corpus | Keyword retrieval |
| **Compact** | Accepted flag, NOT wired: no re-hydration skipping, no summaries | - |
| **Lazy Load** | Defer heavy module loading | Fast boot |

### Layer 1: Corpus search and the LTC

Search loads the brain corpus through `loadCorpus()` and matches query terms against it. The LTC (Long Term Core) is optional context, not a lookup index: async `getLTC()` reads the active brain's `start.md` (private first, public fallback), or joins the first three corpus documents when `start.md` is absent. `queryBrain()` puts that text in the context ahead of the labelled hits. `freshLTC()` is an exported async alias that calls `getLTC()`; there is no index cache to rebuild.

### Layer 2: Compact Mode (accepted, not wired)

**There is no compact mode yet.** `lib/search.js` has no `compact` key at all: `search.query('python', { compact: true })` returns exactly the same results and the same re-hydrated context as `search.query('python')`, and `vant search --help` labels `--compact` as accepted for compatibility and says rehydration skipping is not wired yet. Do not rely on it to shorten an answer - pass a smaller `limit`/`maxTokens` instead.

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

The LTC is the short wake-up context (`start.md` or the corpus head), not a lookup map. Git history is the archive. Search matches query terms across the loaded corpus and re-hydrates bounded context from the hits.

## API

**Search module exposes all methods.**

```javascript
const search = require('./lib/search');

// LTC access
await search.getLTC();        // read start.md or the first three corpus docs
await search.freshLTC();      // alias for getLTC()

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