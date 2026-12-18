---
version: 0.8.6
permalink: /advanced/efficiency
layout: default
title: Efficiency
nav_order: 100
description: The real efficiency levers - rate budgets, caching, batch embedding, compression, and what startup does and does not do.
---

# Efficiency

Vant's state IS your files, so most efficiency work is about not doing needless work: budgeting calls, caching, batching, and compressing what lives in the brain. Every lever below is verified against the code.

## Rate budgets

- `vant rate` shows Vant's local QoS rate limiter, not GitHub's API quota; for GitHub's quota use `gh api rate_limit` (see [GitHub](/vant/integrations/github))
- The server layer rate limits per client: 60 requests/minute by default, tunable via `lib/qos.js` (`maxPerMinute`) - see [QoS](/vant/operations/qos)
- The MCP door has its own per-client limiter: 240 requests per 30 seconds by default, with `VANT_MCP_RATE_LIMIT` to override (see [MCP Server](/vant/runtime/mcp))

## Cache, don't refetch

`lib/cache.js` is the process-local cache with TTL semantics, and `lib/tmp.js` fronts it for scratch values:

```javascript
const tmp = require('./lib/tmp');

tmp.cacheSet('session', data, 3600000);  // 1 hour TTL; resolves to { cached: 'session' }
const val = tmp.cacheGet('session');     // { key, value } or { error: 'not found', code: 'NOT_FOUND' }
```

There is no automatic HTTP conditional-get layer in the connectors today: if a GitHub call is hot in your loop, cache its result yourself with the helper above rather than waiting on the rate budget.

## Batch the embedding work

`lib/embed.js` batches vectorization instead of one call per item, and stack-wide reindexing is a single call:

```javascript
const embed = require('./lib/embed');

await embed.generateBatch([textA, textB, textC]);  // one batch, embed:batch events
await embed.generateBatchStack(texts);            // batch across the whole brain stack
```

## Compress what you keep

- `vant compress <file_or_folder>` emits entropy-patched `.vpatch` files (see [Entropy Patching](/vant/reference/entropy))
- `vant rerank compress` squeezes brain memories down before they feed an LLM context (see [Rerank](/vant/advanced/rerank))
- `vant prune --force` drops stale and fluff files from a brain's prune category dirs (a plain `vant prune` is a preview unless `prune.autoClean` is true); the brain's own markdown is never a candidate (see [Pruning](/vant/memory/prune))

## Trim the context, not the data

- [Succession](/vant/multi-agent/succession) is the designed mechanism for handing only what the next run needs forward
- [Memory Store](/vant/memory/memory-store) keeps facts short-lived unless they are written into brain files

## Startup: what actually happens

`vant start` runs layout migration, the first-run brain seed, then the health check, then reports ready - and by design it does NOT sync automatically (pass 121 ruling):

- `--no-migrate` skips the layout migration check
- `--sync` opts INTO pulling (`vant sync pull`); pushing is always explicit via `vant sync --push`

So the cheapest startup is already the default: `vant start` skips sync, and `--no-migrate` skips the layout check when you know why.

---

## Related

- [QoS](/vant/operations/qos) - the per-client rate limiter and breaker
- [Entropy Patching](/vant/reference/entropy) - compression for brain files
- [Rerank](/vant/advanced/rerank) - context-result compression
- [Pruning](/vant/memory/prune) - retention and aging out
- [CLI](/vant/reference/cli) - the commands referenced above
