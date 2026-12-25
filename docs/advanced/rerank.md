---
version: 0.8.6
permalink: /advanced/rerank
layout: default
title: Rerank (RAG)
description: Rerank - second-stage scoring for better retrieval answers.
nav_order: 92
---

# Rerank (RAG)

> RAG-powered memory reranking and compression for LLM context.

## Overview

Vant's rerank module provides **Retrieval-Augmented Generation** capabilities:
- **Rerank** memories by keyword relevance to query
- **Compress** content to fit token budgets
- **Refine** mode runs both in sequence

This is distinct from search (keyword BM25 by default, embeddings via the semantic tool) - rerank does keyword matching on results.

## CLI Usage

```bash
# Rerank memories against query
vant rerank "lessons learned"
vant rerank "security fixes" -k 10

# Compress memories to a token budget
vant rerank compress -t 2000

# Refine: rerank + compress
vant rerank refine "security fixes" -k 10 -t 2000

# Stats
vant rerank -s
```

(There is no `vant rerank pipeline` CLI verb or `pipeline` export; the combined shape is `vant rerank refine` / `rerank.refine`. `compress` takes no file path - it loads the brain's note files (`lessons.md`, `errors.md`, `goals.md`, `fears.md`, `identity.md`, `creed.md`) - and a `-t|--max-tokens` budget, default 2000.)

### Options

| Flag | Description | Default |
|------|-------------|---------|
| `-k <n>` / `--top-k=<n>` | Top K results | 5 |
| `-t <n>` / `--max-tokens=<n>` | Max tokens for compression | 2000 |
| `-s, --stats` | Show rerank statistics | - |
| `-v, --verbose` | Verbose output | - |

The long options use the `=` form (`--top-k=10`, `--max-tokens=2000`); the short options take the value as the next argument.

## MCP Tools

The registered `vant_rerank` tool takes `{ query, docs }` and reranks the docs array. Each doc should be an object with `title` and/or `content`, plus optional `tags` and `date`. The handler turns a plain string into `{ content: doc }`, so plain strings still score on their text.

```javascript
await mcp.call('vant_rerank', {
    query: 'lessons learned',
    docs: [
        { title: 'Security', content: 'security fixes' },
        { title: 'Lessons', content: 'lessons learned' }
    ]
});
// { query, results } - reranked docs
```

(The `mode`/`topK`/`maxTokens` parameter surface was fiction - the registered schema is exactly `query` + `docs`; compression is the lib's `compress` function.)

## Programmatic Usage

Rerank lives in lib/search.js (there is no `vant.rerank` getter):

```javascript
const rerank = require('./lib/search');

// Get memories from brain
const memories = [
    { id: '1', title: 'Security', content: '...', date: '2026-01-01' },
    { id: '2', title: 'Lessons', content: '...', date: '2026-01-02' }
];

// Rerank against query
const results = rerank.rerank(memories, 'security fixes', 5);

// Compress to token budget
const compressed = rerank.compress(results, 2000);

// Refine: rerank + compress
const refined = rerank.refine(memories, 'security', { topK: 10, maxTokens: 4000 });
```

(The `pipeline` export name was fiction; the combined operation is `refine`.)

## How It Works

### Rerank

1. Extract query terms (words longer than 2 characters)
2. Score each memory from its `title`, `content`, optional `tags`, and optional `date`:
   - Exact query substring in `content` or `title`: +0.5
   - Share of query terms found in `content` or `title`: up to +0.3 (matched terms / total terms * 0.3)
   - Each query term found in `tags`: +0.2
   - Recency: `max(0, 1 - days / 365) * 0.1`; an unparseable date adds nothing
3. Sort by score descending and return the top K, with each row annotated for provenance

### Compress

1. Estimate each memory at 4 characters per token
2. Keep memories that fit the remaining token budget; truncate a memory that crosses it and mark it `truncated`
3. Count any memory that cannot fit in `dropped`; the returned array carries `dropped` and `truncated` properties
4. `stripFluff()` is a separate helper that removes link syntax and emphasis characters; `compress()` does not call it

### Pipeline

`refine()` runs rerank then compress in sequence and returns `{ memories, stats: { input, output, estimatedTokens } }`.

## Integration

Rerank is separate from search. Use it to:
- Re-rank search results after retrieval
- Prepare memories for LLM context
- Optimize token usage

Search already hooks into rerank: `vant search <query> -r` reranks and compresses results (live since pass 134's search verification).

## Related

- [Search](/vant/memory/search)
- [Hybrid Search](/vant/advanced/search-architecture)
- [Entropy](/vant/reference/entropy)
- [CLI Reference](/vant/reference/cli)