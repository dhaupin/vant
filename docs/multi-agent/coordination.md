---
version: 0.8.6
permalink: /multi-agent/coordination
layout: default
title: Multi-Agent Coordination
description: Multi-agent coordination - channels, delegation, and the crew bus between sibling agents.
nav_order: 50
---

# Multi-Agent Coordination

> Build a team of AI agents that work together without conflicts

## The Problem

When multiple agents access the same brain:
- Agent A writes to `lessons.md`
- Agent B writes to `lessons.md` at the same time
- One overwrites the other!

## The Solution: Branch + Lock

Vant uses **Git branches** for isolation + **file locks** for coordination.

```text
main branch (production)
    │
    ├── agent-1/          # Agent 1's brain
    ├── agent-2/          # Agent 2's brain  
    └── experiment-alpha/   # Experimental branch
```

## Setup
Configure for your environment.

```bash
# Each agent gets own repo branch via plain git (or let the
# brain-branch manager drive it: `vant branch auto` creates a
# branch from dirty brain changes; `vant branch status/push/pr`)
git checkout -b agent-1
git checkout -b agent-2
```

## Agent Code
Build a working agent using Vant's lib modules:

```javascript
const branch = require('./lib/branch');
const fs = require('fs');

const AGENT_ID = 'agent-1';

async function work() {
  // 1. Acquire the brain lock - resolves to the TOKEN STRING (or null)
  const token = await require('./lib/brain-lock')
      .acquireBrainLock(AGENT_ID, 10000);
  if (!token) {
    console.log('Brain locked, retrying...');
    return;
  }

  try {
    // 2. Switch to your branch
    await branch.checkout(AGENT_ID);

    // 3. Do work on your brain...
    const lessonsPath = `models/private/${AGENT_ID}/lessons.md`;
    fs.appendFileSync(lessonsPath, `\n- Agent ${AGENT_ID}: learned something`);

    // 4. Commit changes
    await branch.commit(AGENT_ID, 'Updated lessons');
  } finally {
    // 5. Release the lock (same agent id + the token you got back)
    await require('./lib/brain-lock')
        .releaseBrainLock(AGENT_ID, token);
  }
}
```

`lib/lock.js` is the lower-level path-lockfile primitive (`acquire(lockPath, {staleMs, waitMs})` returns `{ok, reason}`); `lib/brain-lock.js` is a separate lease (its own create-or-fail CAS, plus tokens, staleness sweeps and the capability gates most brain writes require). The two modules never require each other, which `npm run lint:locks` enforces.

## Workflow
Multi-agent workflow steps.

```text
┌─────────────────┐
│  Agent A wants   │
│     to work     │
└────────┬────────┘
         │
         ▼
┌─────────────────┐
│  Acquire Lock   │◄────────┐
└────────┬────────┘         │
         │                │
    ┌────┴────┐         │
    │         │         │
    ▼ SUCCESS │ FAILED  │       
    │         │         │
    ▼         ▼         │
┌─────────┴─────────┐  │
│ Checkout branch   │  │
│ Do work          │  │
│ Commit          │  │
│ Release lock   │──┘
└─────────────────┘
```

## Multi-Agent Patterns
Coordinate multiple AI agents with Vant.

### Pattern 1: Solo Agent (Safe)
A single writer can work on its own branch without a coordination lock. Keep main for reviewed merges.
```javascript
await branch.checkout('agent-solo');
await branch.commit('agent-solo', 'Updated memory');
```

### Pattern 2: Branch Isolation
Each agent works on its own branch, so sibling writers do not edit the same checkout.
```javascript
await branch.checkout('agent-1');
// ... work ...
await branch.commit('agent-1', 'Work complete');
```

### Pattern 3: Merge via PR
Open a pull request and let a human review before merging to the integration branch.
```javascript
// Don't auto-merge. A human reviews the diff first.
// This keeps unreviewed writes out of main.
```

## Best Practices

1. **Acquire the lock when writers overlap** - More than one process can write the same brain? Take the lock. A single writer does not need a second lock wrapper.
2. **Branch per agent** - `agent-1`, `agent-2`, etc.
3. **Commit frequently** - Small commits easier to review
4. **Merge via PR** - Don't auto-merge to main

## Related

- [Multi-Agent Guide](/vant/multi-agent/agents) - Full guide
- [Locking](/vant/operations/locks) - the lock module deep-dive
- [Branches](/vant/multi-agent/branches) - the branch API deep-dive