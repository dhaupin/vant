---
version: 0.8.6
permalink: /memory/citations
layout: default
title: Citations
nav_order: 24
description: Git-backed grounding for agent claims - sources, formatted citations, and commit footers.
---

# Citations

> Claims in brain files get receipts. Receipts are git-backed.

When an agent writes a lesson or a decision, citations record where the claim came from. The sources ride along in the brain and can be rendered into commit footers, so memory and evidence travel together.

## Record a source

```javascript
const citations = require('./lib/citations');
citations.addSource('abc1234', 'lessons.md#sync-race');
```

The first argument is the commit hash the claim came from; the second is any context string your convention agrees on (a file, a file and anchor, a note). Recording is lock-protected, so concurrent writers cannot drop each other's rows.

## Render

List everything recorded:

```javascript
citations.getAll();
```

Format a single citation:

```javascript
citations.formatCitation(source);
```

Get the footer block for a commit message:

```javascript
citations.getCommitFooter();
```

Appending that footer to `git commit -m` puts the evidence trail directly into history, where `git blame` finds it again.

## Verify and clean up

Check citations across the whole brain stack:

```javascript
citations.getStackCitations();
```

Verify a commit has been cited (takes a commit hash):

```javascript
citations.verify('abc1234');   // true when that commit is in the ledger
```

Clear the current set:

```javascript
citations.clear();
```

## Relationship to the brain

Citations are metadata about brain content, not a memory system of their own. They live with the claims they support, and pruning the corpus does not silently orphan them: render a receipt block before a prune if you want a point-in-time record. `generateReceipts()` returns a string; write it to a file yourself if you need one:

```javascript
// Pass an array of { commit, path } rows, such as search results
citations.generateReceipts(results);
```

## Related

- [Brain Search](/vant/memory/search) - the retrieval layer receipts answer for
- [The Brain](/vant/memory/brain) - what receipts ground their claims in
- [Memory](/vant/memory/) - the section overview
