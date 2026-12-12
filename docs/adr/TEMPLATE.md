---
version: 0.8.6
permalink: /adr/template
layout: default
title: ADR template
description: The shape a decision record takes in this tree, with the six sections and the evidence rule that the pin enforces.
nav_order: 152
---

# ADR template

Copy this file to `docs/adr/NNNN-short-slug.md`, with the next free four digits.
The headings are required: `tests/adr-index.test.js` fails when one is missing.

A record is required when a change makes or changes a security decision: a
capability gate, key material, a wall or a filter, taint, the audit chain, a
freshness rule or the quarantine policy. A change that only repairs a defect
inside an existing decision does not need one.

```markdown
---
version: 0.8.6
permalink: /adr/NNNN-short-slug
layout: default
title: "ADR NNNN: One sentence that states the decision"
description: One sentence on what the record decides and what it costs.
nav_order: NNN
---

# ADR NNNN: One sentence that states the decision

## Status

Accepted, or superseded by NNNN, with one line on where it holds.

## Context

What was true before, and why the old shape was a defect or a risk. Cite the
measurement or the failure, not an opinion.

## Decision

The rules this tree now follows, as short bullets. State any exception in the
same list, so a reader cannot mistake it for an oversight.

## Consequences

What the decision buys, and what it costs. A record with no cost is a press
release.

## Alternatives rejected

Each alternative and the reason it lost. This is the section a future reader
needs most.

## Evidence

- `path/to/file.js` line N: what this line proves.
- `path/to/test.test.js`: the pin that fails when the decision is undone.

Every bullet starts with a backticked path that exists on disk. The pin resolves
each one, so a record cannot cite code that was renamed or deleted.
```

## Rules the pin enforces

| Rule | Pin |
|---|---|
| A unique four-digit number, matching the file name and the heading | A2 |
| All six sections present | A3 |
| Every cited evidence path resolves on disk | A4 |
| No em dash and no en dash | A5 |
| The frontmatter fields, and an `/adr` permalink | A6 |
| A row in `docs/adr/README.md` for every record | A7 |

## What a record is not

A record is not a roadmap. An open gap belongs in an issue. If the gap is worth
naming beside the decision, name it in `Consequences` and link the issue, the way
records 0007 and 0009 do.
