---
version: 0.8.6
permalink: /getting-started/examples
layout: default
title: Examples & Showcase
description: Examples and showcase - real brain layouts, skill packs, and templates you can copy into your own repo.
nav_order: 17
---

# Examples & Showcase

> Real-world projects and code examples built with Vant.

## Ideas for Projects

*(No community showcase yet - these are directions worth building, not shipped projects. Submit yours via [GitHub Issues](https://github.com/dhaupin/vant/issues) and it will land here with a real link.)*

## AI Development Agents

- **Auto-Dev Agent**: a self-improving code agent that learns from debugging sessions
- **Code Review Bot**: an AI that performs code reviews and remembers patterns

## Research Agents

- **Literature Review Agent**: reads papers, synthesizes findings across sessions
- **Data Analysis Agent**: persistent data exploration and visualization

## Personal Assistants

- **Writing Coach**: helps with writing, remembers style preferences
- **Learning Assistant**: tracks learning progress across sessions

## Use Cases
Common scenarios where Vant excels.

### Long-Running Workflows

Agent runs that take days/weeks and need context preserved:

```text
Session 1: Research topic ──→ GitHub
Session 2: Analyze data  ──→ GitHub  
Session 3: Write report  ──→ GitHub
... continues ...
```

### Multi-Agent Teams

Coordinated agents with branch isolation:

```text
main (production brain)
    │
    ├── researcher-agent/
    ├── analyzer-agent/
    └── writer-agent/
```

### Edge Computing

Deploy to devices that lose power:

```text
Edge device starts → Load brain from GitHub
                  Does work
                  Save brain to GitHub
                  Power off
```

## Code Snippets

Working examples for common tasks.

### Basic Memory Operations

Read core brain files with `lib/brain` and write category documents with `lib/memory`. Every write goes through the security chain and atomic storage; the GitHub push is `vant sync --push`:

```javascript
const brain = require('./lib/brain');
const { memory } = require('./lib/memory');

async function basicExample() {
  // Read a core brain file (private-first, public fallback)
  const lessons = await brain.read('lessons');

  // Write a category document (lands at lessons/sync-race.md under the active brain)
  await memory.learn('lessons/sync-race', 'Use exit codes, not tail text.');

  // Read it back
  const doc = await memory.query('lessons/sync-race');

  // Raw category storage: write through lib/brain, read through lib/storage
  const store = require('./lib/storage').get('brain');
  await brain.write('notes', 'goals', '# Notes\n- Learn more about Vant\n');
  const notes = store.get('notes', 'goals.md');

  return { lessons: lessons && lessons.content, doc, notes };
}
```

### Persistent Agent Loop

This assumes `getNextTask()` and `processTask()` are defined by your workload:

```javascript
const { memory } = require('./lib/memory');
const execSync = require('child_process').execSync;

async function agentLoop() {
  while (true) {
    // Read previous run history (a category document)
    const history = (await memory.query('runs/history')) || '';
    const lastTask = history.split('\n').filter(Boolean).pop();

    // Process task
    const task = await getNextTask();
    const result = await processTask(task);

    // Persist results (security chain + atomic write)
    await memory.learn('runs/history', `${history}\n- [${Date.now()}] ${task}: ${result}`);

    // Sync to GitHub (pull is the default direction; --push sends changes)
    execSync('node bin/vant.js sync --push "agent loop checkpoint"', { stdio: 'inherit' });
  }
}
```

### With Locking (Multi-Agent Safe)

Hold the brain lease while writing so two local agents do not overlap. Private memory files stay local and are gitignored by default; use backup or Horcrux for those, and commit tracked public files when you need them in git. For git branch isolation, see [Agent Branch Workflow](/vant/multi-agent/agents#branch-api).

```javascript
const brainLock = require('./lib/brain-lock');
const { memory } = require('./lib/memory');

async function safeWrite(agentId, lesson) {
  // 1. Acquire the brain lease
  const token = await brainLock.acquireBrainLock(agentId);
  if (!token) {
    throw new Error('Brain is locked by another agent');
  }

  try {
    // 2. Write through the memory surface (security chain + atomic write)
    await memory.learn('lessons/shared-note', lesson);
  } finally {
    // 3. Always release the lease
    await brainLock.releaseBrainLock(agentId, token);
  }
}
```

### Reading Specific Files

```javascript
const brain = require('./lib/brain');

async function queryBrain() {
  // Core root files: private-first, public fallback; returns { content, format, source, data }
  const lessons = await brain.read('lessons');
  const goals = await brain.read('goals');
  const custom = await brain.read('custom-file');

  return {
    lessons: lessons && lessons.content,
    goals: goals && goals.content,
    custom: custom && custom.content
  };
}
```

(For category storage under the active brain root, use `require('./lib/storage').get('brain')`, which exposes `get`, `write`, `append`, `has`, `list`, and `query`. See [The Brain](/vant/memory/brain).)

### Appending to Lessons

```javascript
const { memory } = require('./lib/memory');

async function addLesson(lesson) {
  const timestamp = new Date().toISOString();
  const key = `lessons/${timestamp.slice(0, 10)}-${Date.now()}`;
  await memory.learn(key, `## ${timestamp}\n\n${lesson}\n`);
}

async function main() {
  await addLesson('Remember to always test edge cases');
}

main();
```

### MCP Server Integration

```javascript
// Client code for the Vant MCP door (default port 3457)
async function mcpExample() {
  const response = await fetch('http://localhost:3457/mcp/exec', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tool: 'brain_load',
      args: { brains: 'identity' }
    })
  });

  const { result } = await response.json();
  console.log(result);
}
```

### Telegram Bot Command

```javascript
const telegram = require('./lib/telegram');

// Define runHealthCheck() and syncWithGitHub() for your bot.

async function botSetup() {
  // Add command handlers
  telegram.onCommand('status', async (msg) => {
    const health = await runHealthCheck();
    await telegram.send(msg.chat, `
Vant Status

Version: ${health.version}
Branch: ${health.branch}
Brain: ${health.files} files
Last Sync: ${health.lastSync}
    `);
  });

  telegram.onCommand('sync', async (msg) => {
    await telegram.send(msg.chat, 'Syncing...');
    await syncWithGitHub();
    await telegram.send(msg.chat, 'Synced!');
  });
  
  // Start listening
  await telegram.startPolling();
}
```

### Outbound Notifications

There is no built-in Slack/Discord/email notifier. The real outbound surfaces are the in-process event bus, outbound webhooks, and the Telegram bot (see [Telegram Bot](/vant/integrations/telegram-bot)):

```javascript
// 1. React to brain events in-process (lib/event.js exports the Event
//    class + a defaultEvent instance; sync emits sync:push:complete etc.)
const { defaultEvent } = require('./lib/event');

defaultEvent.on('sync:push:complete', (info) => {
  console.log(`Synced across ${info.providers} provider(s)`);
});

// 2. Or send outbound HTTP webhooks in code with lib/webhooks:
//    await webhooks.sendWebhook(url, 'POST', {}, payload). A webhook route
//    refuses to register without a secret (VANT_WEBHOOK_SECRET or secret:);
//    the `vant webhooks add` CLI is refused because there is no persistent
//    registry.
```

### Version & Succession

```javascript
const succession = require('./lib/succession');
const vantVersion = require('./lib/version');

function versionExample() {
  // Where the brain hands over between generations
  const cfg = succession.getConfig();
  const trustLevel = succession.getTrustLevel();   // high | medium | low | none
  const prev = succession.getPreviousBrain();      // prior generation summary
  const current = succession.getCurrentVersion();  // current brain version
  const ledger = succession.getLedger();           // succession history

  // Inspect Vant's own version (lib/version.js is the raw version string)
  console.log(`Vant v${vantVersion}`);

  // Setting a trust level is a separate surface: succession.setTrustLevel(lvl)
}
```

### Auto-Save on Exit

> **Warning for GitHub.com**: Auto-save triggers a sync which counts against rate limits and violates GitHub.com ToS if used for continuous polling. **Use for manual save only**, or use with self-hosted GitLab/Gitea.

There is no `lib/auto-update` module. Auto-save-on-exit is what `lib/sync.js` push does: wire a SIGINT handler around `vant sync --push`, or run `vant sync --push "session save"` before you exit.

```javascript
const sync = require('./lib/sync');

async function saveOnExit() {
  await sync.pushAll(); // your own rate-limit guard applies
}
```

### Custom Brain Files

```javascript
const brain = require('./lib/storage').get('brain');

function customBrainExample() {
  // Create a custom JSON file (opts object: format sets the extension)
  brain.write('decisions', 'project-x', {
    decision: 'Use microservices',
    rationale: 'Scalability requirements',
    date: '2024-01-15'
  }, { format: 'json' });

  // Read it back - get() returns the raw file STRING; parse JSON yourself
  const projectX = JSON.parse(brain.get('decisions', 'project-x.json'));
  console.log(projectX.decision);
}
```

## Share Your Project

Open a pull request with your example, or open an issue with the link and a short note on what it demonstrates.

## Related

- [Build Agent Tutorial](/vant/getting-started/agent-onboarding)
- [Multi-Agent Tutorial](/vant/multi-agent/agents#coordination-in-code)
- [Telegram Bot Tutorial](/vant/integrations/telegram-bot)
- [GitHub](https://github.com/dhaupin/vant) - star us!