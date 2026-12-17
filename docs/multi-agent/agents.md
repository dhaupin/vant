---
version: 0.8.6
permalink: /multi-agent/agents
layout: default
title: Agent Branch Workflow
description: The agent branch workflow - create your branch, commit with your prefix, and push your brain's history.
nav_order: 49
---
# Agent Branch Workflow

When multiple agents work in the same brain, use branches.

---

## Your Branch

Your branch is your workspace. Other agents stay on their branches.

```text
agent-1        ← Your work is here
agent-2        ← Other agent's work
main           ← Human reviews here
```

### Find Your Branch

Shows which branch you're currently on.

```bash
git branch --show-current
```

If you're on main and there's no branch with your name, create one.

### Create Your Branch

Creates a new branch and switches to it. Use your name as the branch name.

```bash
git checkout -b agent-yourname
```

---

## Workflow

1. **Check your branch** - Don't work on main
2. **Do work** - Edit files in your branch
3. **Commit** - Save with prefix: `agent-yourname: message`
4. **Push** - Send to GitHub

---

## Commit Format

Always prefix your commits so humans can trace work:

```text
agent-yourname: Did thing X
agent-yourname: Updated lessons
```

---

## Solo vs Multi-Agent

### Solo Agent
- Work on your own branch; keep main for reviewed merges
- A lock is optional when you are the only writer

### Multi-Agent
- Each agent has their own branch
- Lock recommended to prevent conflicts

---

## Lock?

| When | Do This |
|------|--------|
| You're alone | No lock needed |
| Others working | Get lock first |

If lock is held, wait or create your branch.

---

## Merging

When done, open a PR to main (or your repository's integration branch):

1. Push your branch
2. Create PR on GitHub
3. Human reviews
4. Merge

---

## Best Practices

- **One branch per agent** - Don't share
- **Commit small** - Easy to review
- **Prefix commits** - agent-name:
- **Check branch first** - Before work

---

## Quick: Start Working

Five-step workflow to start working in your own branch:

```bash
# 1. Find your branch
git branch

# 2. Create if needed
git checkout -b agent-yourname

# 3. Do work
# Edit files...

# 4. Commit
git add -A
git commit -m "agent-yourname: Did X"

# 5. Push
git push origin agent-yourname
```

---

## Runtime budget per agent

An agent can loop on cheap calls forever. Spend budgets, process throttles
and the recursion wall do not stop that: none of them counts one agent's
steps. Every dispatch to an agent is now charged against that agent's budget
before the work runs, and the refusal is returned with the numbers:

| Ceiling | Default | What it stops |
|---------|---------|---------------|
| `agents.maxSteps` | 1000 | a loop, however cheap each call is |
| `agents.maxWallMs` | 1800000 (30 min) | an agent that keeps working past its time |
| `agents.maxToolCallsPerMin` | 0 (off) | a burst; bursts are often legitimate |

A ceiling of `0` is off. A per-agent limit may only **narrow** the installed
one, never widen it, and a wider request is refused with
`E_AGENT_BUDGET_WIDEN`. The refusal itself is `E_AGENT_BUDGET`: it names the
limit, the used count and the ceiling, it returns a partial result instead of
throwing, and it writes an `agent:budget:refused` row to the audit ledger, so
an exhausted agent never looks merely idle.

```javascript
const agents = vant.agents();
agents.budget.set(id, { maxSteps: 50 });   // narrow only
agents.budget.get(id);                     // steps, elapsedMs, remainingSteps
agents.budget.reset(id);                   // a new round of work
```

What this does not cover: a tool called directly on the agent's MCP surface
(not through `delegate`/`delegateAsync`) is not charged, and `vant agents` does
not print the remaining budget yet.

---

## Related

- [Coordination](/vant/multi-agent/coordination) - Locks in practice
- [Brain](/vant/memory/brain) - Files
- [Succession](/vant/multi-agent/succession) - Trust levels

## Next

- [Branches](/vant/multi-agent/branches) - Git branch isolation
- [Locks](/vant/operations/locks) - Coordination