---
version: 0.8.6
permalink: /memory/resume-contract
layout: default
title: Resume Contract
nav_order: 26
description: What a resuming agent reads first, in order, and what it must re-derive rather than trust.
---

# Resume Contract

> A brain is a point-in-time copy. The contract is what makes the copy usable.

Memory survives a session. What does not survive on its own is the *order*: which file an agent should read first, and which of its memories are claims that need checking. Tonight that order lives in one agent's head, the next agent chooses differently, and continuity quietly becomes archaeology.

So the order lives in the runtime.

```bash
vant resume
```

## The order

| Step | Read | Why |
|---|---|---|
| 1 | `identity.md` | who you are and what you can do |
| 2 | `start.md` | where to begin |
| 3 | `goals.md` | what is open |
| 4 | `lessons.md` | what bit whom |
| 5 | `preferences.md` | how this install likes to work |
| 6 | `errors.md` | mistakes not to repeat |
| 7 | the proof | the canonical stone in the brain, graded |

Reads follow dual mode: the brain's own copy wins, and the public template answers when the brain has none. `vant resume` prints the resolved path for each step and marks the ones that fall back to the public template.

Step 7 is the difference between a memory and a hope. `vant resume` picks the canonical stone in the brain and verifies it: a stone under `boot/` or `horcrux/` wins, then a root stone. The briefing says whether the artifact you would restore from still matches the claim recorded when it was sealed.

## What to re-derive rather than trust

| Re-derive | Why |
|---|---|
| git `HEAD`, branch, and the diff since the stone | the brain describes a tree, and the tree moves |
| that the tests actually pass | a green claim with no run behind it is a memory of a run |
| the open ledger rows | the brain remembers what it was told, not what is true now |

The same list is printed by `vant resume`, with the command for each. `vant horcrux drift` answers the git half for a specific stone.

## Never trust without a check

- a stone that has never been verified: run `vant horcrux verify <stone>`
- a green claim with no run behind it: run the wall
- a file path remembered from a previous session: check it exists

## When a read is there but not readable

A file can exist and still refuse: wrong mode, a torn symlink, a directory where a file belongs. That is not the same as missing, and the briefing says so.

```text
Missing canonical reads: lessons.md
Unreadable canonical reads (present, not readable): identity.md [EACCES]
```

An unreadable read fails `--check` exactly like a missing one, and the error code travels with it. Reporting it as missing would send the next agent to recreate a file that is sitting right there.

## A stone that cannot be graded

A stone in the brain that the decoder cannot parse is listed under `Images not graded as a stone`, with the reason. It is not a pass, and it is not silence either: the briefing names the file so the next agent knows the artifact exists and needs a look.

## As a gate

```bash
vant resume --check
```

Exit 1 unless every canonical read exists and is readable, and the canonical stone verifies. This is the CI form: a brain that lost its `lessons.md`, or a stone that stopped matching its claim, fails the build rather than quietly weakening the next session.

`--brain` takes a plain brain name. A name with a path separator, or `..`, is a usage error rather than a path to resolve.

`vant resume --json` answers the same contract as data, for a tool that wants to grade a brain without parsing prose.

## Related

- [Brain](/vant/memory/brain) - the memory files themselves
- [Horcrux](/vant/memory/horcrux) - the stone the proof step grades
- [Memory](/vant/memory/) - the section overview
