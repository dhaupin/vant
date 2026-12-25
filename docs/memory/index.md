---
version: 0.8.6
permalink: /memory/
layout: default
title: Memory
nav_order: 20
description: Vant memory systems - the brain files, the memory store, brain search with citations, horcrux, stego, RAG, the resume contract, the state spine, and geometry.
---

# Memory

> The reason Vant exists. Three systems, all in your repo.

Vant memory is not one thing. It is three systems with different jobs, plus specialist formats. All of them store data as files under `models/` in your repository.

| System | Job | Page |
|--------|-----|------|
| **The brain** | Markdown files the agent reads at wake and writes at sleep | [Brain](/vant/memory/brain) |
| **The memory store** | Key-value state and documents with TTL, sandbox-gated | [Memory store](/vant/memory/memory-store) |
| **Brain search** | Semantic retrieval over the corpus, with rerank and citations | [Brain search](/vant/memory/search) |

Specialist formats:

| Format | Job | Page |
|--------|-----|------|
| **Resume Contract** | Ordered first reads and the claims a resuming agent must re-derive | [Resume Contract](/vant/memory/resume-contract) |
| **State spine** | Content-addressed state tree, seeds, anchors, checkpoints - "same state?" is one string comparison | [State spine](/vant/memory/state-spine) |
| **Horcrux** | A whole brain embedded in an image, encrypted | [Horcrux](/vant/memory/horcrux) |
| **Stego** | Hide data or a whole brain in an image carrier, the mechanism behind horcrux | [Stego](/vant/memory/stego) |
| **RAG** | Tutorial for indexing, embedding, and reranking brain files for retrieval answers | [RAG tutorial](/vant/memory/rag) |
| **Geometry** | Quasicrystal addressing for spatial retrieval (experimental) | [Geometry](/vant/memory/geometry) |
| **memstruct** | The brain as a memstruct store - the one record grammar any memory system reads | [memstruct Interchange](/vant/memory/memstruct) |
| **Tempo** | The time-dilation keeper: agent attention sampled across an owner-stated wall-clock window | [Tempo](/vant/memory/tempo) |
| **Leisure** | The want-list keeper: play held between invocations, tied into the zen/dream/tempo loop | [Leisure](/vant/memory/leisure) |

Supporting surfaces: [pruning](/vant/memory/prune) keeps the corpus lean, [citations](/vant/memory/citations) ground agent claims in git-backed sources.

## The one-paragraph mental model

Wake: run `vant resume` to read the brain in order, then check migration status. Work: write facts into the memory store as they happen, search the corpus when context is missing. Sleep: write lessons into brain files, commit, push. Git history is the lineage; every generation of the agent inherits what the last one wrote. The full loop for agents is in [Agent Onboarding](/vant/getting-started/agent-onboarding).

## Related

- [The Brain](/vant/memory/brain) - the memory files and where they live
- [Memory store](/vant/memory/memory-store) - facts as they happen
- [Search](/vant/memory/search) - the RAG lane over the corpus
