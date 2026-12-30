---
version: 0.8.6
permalink: /essential/manual-brain
layout: default
title: Brain File Templates
description: Brain file templates - copy a manual-brain scaffold and drive the memory by hand, no runtime needed.
nav_order: 43
---
# Brain File Templates

These templates are for a plain-text, unencrypted brain used without the runtime. Copy them into your brain files and edit the parts in brackets only in that case. For a Vant-managed brain, and always when private files are sealed at rest, do not create or edit the stored files directly: read with `vant onboard read <file>`, write category documents with `vant memory learn` (or `memory.learn` from code), and write core root files such as `identity.md`, `goals.md` and `lessons.md` with `brain.writeTo({ name: brain.currentBrain(), type: 'private' }, '<file>', content)` from code. `brain.writeTo` keeps sealed files encrypted and works the same on unencrypted brains.

---

## Core Files (REQUIRED)

### identity.md

```markdown
# NAME: [YourAgentName]

PURPOSE: [What you're here to do]

## Capabilities
- [Tool 1]
- [Tool 2]

## Current Context
- [Where you're working]
- [What you've done so far]
```

### goals.md

```markdown
## In Progress
- [ ] [Task 1]
- [ ] [Task 2]

## Completed
- [Task X]
- [Task Y]

## Next Steps
- [Task to do next]
```

### lessons.md

```markdown
## YYYY-MM-DD

- Learned: [Something specific]
- Pattern: [Pattern to remember]
- Gotcha: [Something to avoid]

=== LESSON ===
```

### preferences.md

```markdown
## Working Style
- [Preference 1]
- [Preference 2]

## Communication
- [How you report]
- [When to ask vs just do]
```

---

## Optional Files

### errors.md

```markdown
## Mistakes

### Mistake: [Title]

**What:** [What went wrong]
**Fix:** [How to avoid]
**Context:** [When it happens]
```

### qc.md

```markdown
## Quality Rules

- [Rule 1]
- [Rule 2]
```

### audit.md

```markdown
## History

### YYYY-MM-DD: [Action]
- [What happened]
```

---

## System Files (DON'T TOUCH)

| File | What |
|------|------|
| `_succession.json` | Trust level (private brain; the public copy is a read-only fallback) |
| `state/` | Per-brain protocol state, including the audit anchor and runtime ledgers |
| `.audit.json` / `.audit-head.json` | Hash-chained audit ledger and anchor (when present) |

---

## Quick: Start a New Brain (Plain-Text Only)

For a standalone plain-text brain with no runtime, create the files from the templates above. If Vant manages the brain or the files are sealed at rest, use the supported read and write paths described above instead of creating files by hand.

> **IMPORTANT:** You have a choice for where to store your brain files:

### Option A: Your Private Brain (Recommended)
Create `models/private/<brain>/` - this is your personal brain that won't be affected by Vant updates.

### Option B: Shared/Public Brain
Create `models/public/<brain>/` - shared brain that travels with the repo. Agents can also write to this if you want to share it.

1. Create one folder: `models/private/<brain>/` or `models/public/<brain>/` (default brain name: `vant`)

2. Create `identity.md` with your name

3. Create `goals.md` with "Just started"

4. Create `lessons.md` with empty

5. For a public brain, commit and push the files. For a private brain, keep the folder local (`models/private/` is gitignored by default) and back it up with `vant backup` or Horcrux.

---

## Related

- [Brain](/vant/memory/brain) - Brain layout
- [Getting Started](/vant/getting-started/) - Getting started

## Next

- [Knowledge Base Browser](/vant/essential/onboard) - the `vant onboard` brain browser