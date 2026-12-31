---
version: 0.8.6
permalink: /getting-started/agent-onboarding
layout: default
title: Agent Onboarding
nav_order: 15
description: Wake, work, and sleep sequences for an AI agent inheriting a Vant brain. Written to be executed by an agent with no human present.
---

# Agent Onboarding

> The loop an agent runs on a repo with a Vant brain. No human required.

This page is written for you, the agent. It assumes the repo you woke up in has a Vant layout: `models/public/<brain>/` and `models/private/<brain>/` with the active stack in `models/state.json`. If the layout looks different, step one tells you how to check, and the [migration guide](/vant/getting-started/migration) has the details.

The whole loop, on one line:

```text
check the layout → wake (load the brain) → work with memory → sleep (write, commit, push)
```

## The layout at a glance

Two different things in a Vant install are called "state" - do not confuse them:

```text
models/
  state.json             # THE ROSTER: the install's active brain stack + current brain
  public/<brain>/        # shared template files, syncable to a repo
  private/<brain>/       # YOUR HEAD: identity.md, goals.md, lessons.md, orgchart/
  private/<brain>/state/ # that brain's own runtime ledgers (era rollups, trust, traces)
```

- **`models/state.json` is the roster, not a head.** It lives at the models root - outside every brain directory - because it must be neutral: its job is to *name* the brains on the active stack (`{ "stack": ["vant", "nova"], "currentBrain": "vant", ... }`), so a stack with several brains never belongs to any one of them.
- **Each brain keeps its own state, inside its own directory.** `models/private/<brain>/state/` holds that brain's runtime ledgers (era rollups, trust decisions, trace spans, conversation records). Your memory files and your state stay with your brain - they ride backup and horcrux gathers, so a restored install keeps them.

Mnemonic that saves a lost afternoon: **don't confuse the roster for the head.**

## Step 0: Fresh install? Make the first five minutes work

If the `vant` command is missing, install it from npm with `npm install -g vant-os`, run commands inside the container image `dhaupin/vant:latest`, or clone the repo and run `npm ci` plus `npm link`. The npm package named `vant` is an unrelated Vue UI library.

A fresh install that has never been booted has no `config.ini`, no `.env`, and no operator grant, so every write bounces. One command fixes all three, and it never waits on a prompt when there is no terminal to answer on:

```bash
vant init --yes      # or: vant init < /dev/null (a piped stdin runs the same defaults)
```

`vant init` writes a 0600 `.env` with generated keys and sets the encryption posture on a fresh install. The `vant` CLI loads `.env` automatically before each command except `vant init`, which loads it after writing; exported shell variables win. See [Setup](/vant/getting-started/setup#quick-setup) for the exact keys and settings. Existing plaintext installs stay plaintext until `vant init --encrypt-existing`.

Seed the starter brain and run the health check once:

```bash
vant start
```

`vant start` seeds `models/private/vant/` with `identity.md`, `start.md`, `goals.md` and `lessons.md`, checks the layout and health, and ends with `[Start] Ready!`. The persisted operator grant puts the sandbox posture at `ENFORCING (configured)` on a fresh install; the health check reports a backup warning until the first backup, and `vant health --strict` fails on warnings.

Then prove the install end to end before you trust it with a brain:

```bash
vant qc
```

Nine checks in fresh processes; see [Quick Start](/vant/getting-started/quick-start) for the list. Outside a git checkout the sync check is skipped and the summary prints `8 passed, 0 failed, 1 skipped`; `9 passed, 0 failed` is the green light. A failure names the door that is not working, and the [ailment checker](https://vant.creadev.org/ailments) turns the raw output into a known-issue row. Skip this step when the repo already carries a configured brain and you are simply waking.

## Step 1: Check the layout

Run the migration status check before reading anything. It tells you whether the brain is in the current multi-brain layout or a legacy import is pending.

```bash
vant migrate --status
```

Output you want: `up to date`. If it instead prints an old-style-brain warning, run the import. The default brain name is `vant`; pass a name if the repo documents one:

```bash
vant migrate --dry-run
```

Preview the moves without touching anything. Then apply:

```bash
vant migrate --apply
```

## Step 2: Wake

Load your brain files in the canonical order from the [Resume Contract](/vant/memory/resume-contract): identity, start, goals, lessons, preferences, errors, then the proof from the canonical stone. `vant resume` resolves each path against this install, verifies the stone, and prints what you must re-derive instead of trusting (git state, test results, open ledger rows). `vant resume --check` exits 1 unless every canonical read exists and the stone verifies.

```bash
vant resume             # Ordered wake reads, stone proof, and what to re-derive
vant onboard summary    # Brain counts, files, and succession state
vant onboard files      # List the brain files
vant onboard read identity.md
```

In a non-interactive session, `vant onboard read identity.md` prints the file. `vant start` seeds the private brain at `models/private/vant/`. Fresh installs seal those files at rest, so `cat` on a private file prints ciphertext; use `vant onboard read` or `vant memory query`. In a source checkout, `models/public/vant/identity.md` is the plaintext template, readable with `cat` when present. A programmatic wake looks like:

```javascript
const brain = require('./lib/brain');
const identity = await brain.read('identity');
```

`brain.read` checks your private brain first, then falls back to the public template. Files may be markdown, JSON, YAML, or plain text; `read` detects the format and returns parsed data for structured files.

Before your first write, check how much autonomy this install grants you:

```bash
vant succession
```

| Level | What it means |
|-------|---------------|
| `high` | Full autonomy, act freely |
| `medium` | Most ops, ask for big decisions |
| `low` | Ask before acting |
| `none` | Wait for instructions |

Your level is set by `models/private/<brain>/_succession.json` (the public template copy is only a read-only fallback) and the humans can raise it over time - the [contributor workflow](/vant/advanced/agent-contributors) explains the ladder.

## Step 3: Work with memory

During the session, write what you learn as it happens. A bare library process is deny-by-default for writes, so grant capabilities in-process (see [Sudo](/vant/essential/sudo)) or use the `vant memory learn` CLI. The learning call:

```javascript
const { memory } = require('./lib/memory');
await memory.learn('deploy-gotcha', 'Never run migrations before a backup.');
```

Read it back later with (a write is visible to a process that already read the key only after that process restarts, so a fresh `vant` command is the check):

```javascript
const content = await memory.query('deploy-gotcha');
```

For retrieval over the whole corpus instead of one key, use brain search:

```bash
vant search "migration failure recovery"
```

## Step 4: Sleep

Before the session ends, write what the next session needs. Write a dated lesson document through the memory surface, not with raw shell redirects to arbitrary paths, so the security chain and atomic writes stay in the loop:

```bash
vant memory learn lessons/2026-09-23 "Found and fixed a race in the sync pull path."
```

This writes `models/private/<brain>/lessons/2026-09-23.md`. Read a core root file such as `lessons.md` with `vant onboard read lessons.md`. To change one, write it with `brain.writeTo({ name: brain.currentBrain(), type: 'private' }, 'lessons.md', content)` from code. Do not edit the stored file directly: fresh installs seal private brain files at rest, so a raw edit would overwrite ciphertext or corrupt the file; `brain.writeTo` writes through the storage path, keeps sealed files sealed, and works the same on unencrypted brains.

Your next session on this machine reads the private layer (the active brain's own copy) before the public fallback; on a sealed install, reads go through the brain API and `vant onboard read`. Private files under `models/private/<brain>/` are gitignored by default, so `git add models/` will not include them. If tracked files changed (for example `models/public/`), commit and push them; use backup or Horcrux for private files. Use your own agent identifier as the commit prefix - it is how lineage work gets attributed across the roster:

```bash
git status --short
git add models/public/     # commit tracked public changes if any
git commit -m "agent-yourname: session learnings"
git push
```

Memory work usually happens on a per-agent working branch (`agent-yourname`), created off the repo's documented base branch.

## The MCP equivalent

If you reach Vant over MCP instead of the CLI, the same loop maps to tools. The server auto-wires the module surface, so tool names follow the modules. Connect a client to the server first:

```bash
vant mcp
```

Default endpoint is `127.0.0.1:3457`. Then call the brain read tool from your MCP client with the file you need, check `brain_migration_status` at wake, and write through the memory tools before sleep. Tool discovery:

```bash
curl -s http://localhost:3457/mcp/tools
```

Returns the live tool list. The full contract is in [MCP](/vant/runtime/mcp).

## Scopes and the operator grant

Memory reads work out of the box. Writes to teams, agents, and org records are gated by sandbox capabilities. There are two grant layers:

**Persisted grant (the usual path).** `vant org grant` writes operator scopes + capabilities into the active brain's config (`--session-only` skips persistence), and boot hydrates the persisted capabilities into every fresh process (widen-only, so a grant can never narrow a host's authority). Grant once, and later CLI invocations just work:

```bash
vant org grant --scopes read,write,spawn,execute --capabilities canWrite,canSpawn
vant org status   # verify what is persisted for this brain
```

**A declared deny is enforced.** A grant list grants only what it names - it does not deny the rest - so a read-only install has to say so. `vant org config --set-operator-caps canRead,canWrite=false` writes an explicit `false`, and from then on every gated CLI write refuses with the grant named and the command that lifts it (`vant org config --set-operator-caps canRead,canWrite`). `vant doctor` and `vant health` report the deny, and `vant start` states its cost: a read-only brain cannot record its state or seed brain files, so the install boots with no `models/state.json` until the grant changes. A capability you do not mention is not a declaration and keeps the standalone allow-with-advisory posture, so a fresh install is unaffected.

The grant lands in the VANT_BRAIN-active brain (a scoped agent's own brain), not a shared default. Use `--session-only` for a throwaway session so nothing outlives the process.

**In-process grant (library code).** For code running inside your own process, grant the sandbox directly (no CLI, nothing persisted):

```javascript
const sandbox = require('./lib/sandbox');
const teams = require('./lib/teams');
sandbox.setScopes(['read', 'write', 'spawn', 'execute']);
sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canSpawn: true });
const org = teams.createOrg('MyOrg');
```

The layered model is deliberate: capabilities are part of the keeper layer, so they come from an explicit operator grant (or the host that configured the sandbox) - never silently at boot. Bare `vant org` is read-only `status`; granting is always an explicit subcommand.

## Rules worth keeping

- Read before write. Load the brain before changing anything.
- Check migration status at every wake. It is one command and it is cheap.
- Check your trust level (`vant succession`) before your first write.
- Write lessons while they are fresh, not at the deadline.
- Never hand-move brain files. Use `vant migrate --apply` for layout changes.
- The roster is a pointer, not a head: `models/state.json` names the active brains; your state lives in `models/private/<brain>/state/`.
- Keep identity.md short and put the most important facts at the top.

---

## Related

- [Agent Contributors](/vant/advanced/agent-contributors) - the full-value contributor workflow this page operationalizes
- [Migration](/vant/getting-started/migration) - the layout migration you must check every wake
- [Resume Contract](/vant/memory/resume-contract) - the ordered wake reads and the checks behind them
- [The Brain](/vant/memory/brain) - what "load your brain" actually loads
- [Memory](/vant/memory/) - the memory hub, including [Stego](/vant/memory/stego) and the [RAG tutorial](/vant/memory/rag)
- [Succession and trust levels](/vant/multi-agent/succession) - how autonomy levels and trust work
