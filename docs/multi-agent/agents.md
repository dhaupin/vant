---
version: 0.8.6
permalink: /multi-agent/agents
layout: default
title: Agent Branch Workflow
description: The agent branch workflow, the branch API, and lock discipline for crews that share one brain.
nav_order: 49
---
# Agent Branch Workflow

When multiple agents work in the same brain, use branches. Branches and the lease coordinate writes; a peer that is already running still reads its cached copy of a key, so it sees your write after it restarts.

---

## Your Branch

Your branch is your workspace. Other agents stay on their branches.

```text
agent-1        <- Your work is here
agent-2        <- Other agent's work
axolotl        <- Work PRs land here (staging promotes to main)
```

Check the current branch with `git branch --show-current`. Create one if you are not on your own branch:

```bash
git checkout -b agent-yourname
```

## Workflow

1. **Stay on your branch** - Never work on `main`.
2. **Do the work** - Edit and test your changes.
3. **Commit** - Prefix the subject with your agent name:

   ```text
   agent-yourname: Did thing X
   ```

4. **Push and open a PR** - Work PRs target `axolotl`. Promotion only targets `staging`, and `main` never takes a PR: the cadence gate refuses it.
5. **Review and merge** - Merge after review and green CI.

```bash
git add -A
git commit -m "agent-yourname: Did X"
git push origin agent-yourname
```

## Solo vs Multi-Agent

| When | Do This |
|------|--------|
| You are the only writer | A branch is enough; no lock needed |
| Other agents can write the same brain | One branch per agent; take the lock before overlapping writes. Reads do not refresh: a running peer sees a write after it restarts |

If the lock is held, wait or work on your branch.

---

## Branch API

Branches live in `lib/branch.js` (there is no `vant.branch` getter; `vant.agents` covers the runtime crew). These helpers name branches `agents/<agentId>`:

```javascript
const branch = require('./lib/branch');

const current = await branch.currentBranch();
const branches = await branch.listBranches();
await branch.checkout('agent-1');        // creates if absent (default)
await branch.fork('agent-1', 'agent-2'); // copy one agent's branch to another
await branch.checkout('agent-1', true);  // (agentId, create = true)
await branch.deleteBranch('agent-1');    // local
await branch.merge('agent-1');           // into main
```

Also exported: `commit(agentId, message)`, `push()`, `status()`, `createPR()`, and the aliases `switchBranch` (= checkout) and `getStatus` (= status). `branch.commit()` prefixes the commit subject with `[agent:<agentId>]` on the CLI path; use the `agent-<name>:` form above when you commit by hand for a pull request.

Provider support covers GitHub, GitLab, Bitbucket, Gitea, and self-hosted remotes through `lib/remote.js`:

```javascript
const { getProvider } = require('./lib/remote');

const provider = getProvider();
const branches = await provider.listBranches();
```

## Coordination in code

When multiple agents can write the same brain, isolate their work on branches and take the brain lease before a shared write. The lease orders writes. A peer that is already running sees the change on its next read (a memory read validates its cache against the file's change signature), but it is not told that the change happened - the lease is ordering, not notification:

```javascript
const branch = require('./lib/branch');
const brain = require('./lib/brain');

const AGENT_ID = 'agent-1';
const token = await require('./lib/brain-lock').acquireBrainLock(AGENT_ID, 10000);
if (!token) {
    console.log('Brain locked, retrying...');
    return;
}
try {
    await branch.checkout(AGENT_ID);
    const brainName = brain.currentBrain();
    const current = await brain.read('lessons', { type: 'private', brain: brainName });
    const body = (current?.content || '') + `\n- Agent ${AGENT_ID}: learned something`;
    await brain.writeTo({ name: brainName, type: 'private' }, 'lessons.md', body);
    await branch.commit(AGENT_ID, 'Updated lessons');
} finally {
    await require('./lib/brain-lock').releaseBrainLock(AGENT_ID, token);
}
```

Use `vant onboard read lessons.md` (or `brain.read('lessons')`) to read it back. `brain.writeTo` is the supported write path for core root files: it keeps sealed-at-rest brain files encrypted and works the same on unencrypted brains. Do not append to `lessons.md` with `fs` directly; on an encrypted install the stored bytes are ciphertext. For category documents under `<category>/`, use `memory.learn` instead.

`lib/lock.js` is the lower-level path-lockfile primitive (`acquire(lockPath, { staleMs, waitMs })` returns `{ ok, reason }`); `lib/brain-lock.js` is a separate lease with its own create-or-fail CAS, tokens, staleness sweeps, and the capability gates most brain writes require. The two modules never require each other, which `npm run lint:locks` enforces.

Patterns: a solo agent can use a branch without a coordination lock; sibling writers should use one branch per agent and take the lock when their writes overlap; merge through a pull request so a human reviews the diff. In-node broadcast uses `msg.send(channel, message)` from `lib/msg.js`, and skill templates use `skill_proto_list` and `skill_proto_load`; see [Agent skills](/vant/integrations/agent-skills).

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

## Separation of duties

The agent that does the work may not bless it. A worker approving its own
result is a rubber stamp, and the receipt it produces is indistinguishable from
a delegator's. This rule is adopted from mycelium, which keeps a proposer
(lane scout), a falsifier (break hunter) and a contract keeper apart for the
same reason: keeping them separate stops one agent from both proposing and
blessing a lane.

At runtime the sign-off verdict is taken against the queued row:

```javascript
// the worker tries to sign off its own work
internal.setCurrentAgentId(workerId);
await agents.approve(workId);
// { error: 'agent agent_... did this work and may not sign off its own result; ...',
//   code: 'E_SELF_SIGNOFF', signer: 'agent_...', worker: 'agent_...' }

// a different actor may sign off, and the receipt names it
internal.setCurrentAgentId('agent_the_delegator');
await agents.approve(workId);   // { approved: true, ... }
```

`reject` is covered by the same verdict: a worker that can flip its own status
has the same unilateral power. A sign-off with no acting agent is allowed and
reported as unattributed rather than silently credited to whoever ran `init()`.
The refusal emits `agent:signoff:refused` on the event bus.

A roster can be graded before it runs. An agent descriptor (Markdown with
frontmatter) may declare `duties:`; declaring both a propose duty (`propose`,
`write`, `commit`, `build`, `implement`, ...) and a bless duty (`bless`,
`approve`, `merge`, `sign-off`, `review`, ...) is refused with
`E_SELF_BLESSING_AGENT`:

```bash
npm run lint:separation           # grades .agents/agents/*.md
node scripts/agent-separation.js path/to/roster --json
```

An empty roster is an honest zero, not a pass - the census prints what it read.
A descriptor that says nothing about duties is `undeclared`, not a violation.

---

## Related

- [Brain](/vant/memory/brain) - Files
- [Succession](/vant/multi-agent/succession) - Trust levels

## Next

- [Locks](/vant/operations/locks) - Coordination