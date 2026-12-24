---
version: 0.8.6
permalink: /reference/embed
layout: default
title: Embed API
description: The embed API - turn brain files into vectors for the retrieval lane.
nav_order: 124
---

# Embed API

Vector embeddings for brain search and similarity.

Three providers are shipped: `hash` (default, always works, no network), `local` (optional `@xenova/transformers`), and `openai` (needs `OPENAI_API_KEY`). There is no Anthropic embedding provider in this module.

## Functions

| Function | What |
|----------|------|
| `generate(text, options)` | Generate embedding vector |
| `generateBatch(texts[], options)` | Batch generate |
| `generateStack(text)` / `generateBatchStack(texts)` | Multibrain stack forms |
| `cosineSimilarity(a, b)` | Similarity score |
| `setProvider(name)` | Set active provider |
| `listProviders()` | List available |
| `getProviderInfo()` | Active provider info |

Also exported: `getProvider()`, `getStatus()`, `project2d(vectors, seed?)` (the seeded Johnson-Lindenstrauss 2D projection the dashboard semantic map consumes; default seed `9`; returns `{ dims: 2, seed, points }`), and the `EMBED_DIM: 384` constant.

## Usage

```javascript
const embed = require('vant-os/lib/embed');

// Single embedding
const vec = await embed.generate('natural language query');

// Similarity (sync)
const sim = embed.cosineSimilarity(vec1, vec2);
// -> -1.0 to 1.0 score (0.0-1.0 for the non-negative hash/local vectors)

// Batch
const vecs = await embed.generateBatch(['query1', 'query2']);
```

Providers (`hash`, `local`, `openai`) are managed with `setProvider` / `listProviders` - the CLI surface is `vant embed set/list/info/generate` (see the CLI Reference).

## Events

| Event | When |
|-------|------|
| `embed:generated` | After one text is embedded (`provider`, `textLength`, `dimensions`) |
| `embed:batch` | After a batch finishes (`provider`, `count`) |

---

## Related

- [Search Architecture](/vant/advanced/search-architecture) - where embeddings feed
- [CLI](/vant/reference/cli) - the `vant embed` commands