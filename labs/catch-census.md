# Empty-catch census (2026-12-04)

A swallow-shaped `catch (e) {}` (including a comment-only body) is how this repo hid
several real bugs: the capability refusals in `onboard`/`config`, the `ReferenceError`
in `brain.js` evolution, and the r10 family of dead gates. This is the measured map,
and `tests/catch-census.test.js` keeps it from growing silently.

## Counts

| bucket | count |
|---|---|
| swallow-shaped catches in `lib/` + `bin/` | 572 |
| documented in place, or a require/parse probe | 540 |
| **undocumented** (`catch {}` with no comment and no probe/parse shape) | **32** |

Guard: `C2` fails if the undocumented count exceeds 32, so a new swallow has to
either explain itself or be a deliberate census change.

## Fixed this pass

- `lib/memory.js` `state()` — a failed durable write returned `{success:true}`; it now returns
  `persisted:false` and audits `memory_state_persist_failed`.
- `lib/memory.js` `forget()` — the tombstone IS the delete's receipt; a failed write now returns
  `persisted:false` and audits `memory_forget_persist_failed`.

Pins: `tests/catch-census.test.js` M1/M2 (they fail against the pre-fix memory.js).

## High-risk survivors (awaited write in the try, no in-place comment)

| site | disposition |
|---|---|
| `lib/pipeline.js` `runtimeStop` → `mcp.stop()` | allowlisted: shutdown must proceed; the layer is discarded next line |
| `lib/forum.js` invite persistence | allowlisted: the invites map + `event.emit` are live; the brain row is a recovery copy — add an audit line next pass |
| `lib/memory.js` read path (`brain.load`) | allowlisted: read misses return `null` by contract |
| the remaining six (`connectors/github`, `habitat` ×2, `memory` ×2, `nature` ×2, `vant`) | documented above or probe/parse shape; see C1's printed list |

## Undocumented sites (the list the next pass should not re-derive)


### `lib/brain-lock.js`

- line 371 — `fs.closeSync(fd);`

### `lib/brain.js`

- line 3190 — `brain[id] = { content, source, format };`
- line 3234 — `brain[id] = { content, source, format };`
- line 3629 — `if (!_evolutionSession) startEvolutionSession('auto-' + Date.now());`

### `lib/connectors/gitea.js`

- line 18 — `const { execSync } = require('child_process'); const remoteUrl = execSync('git r`

### `lib/connectors/github.js`

- line 18 — `const { execSync } = require('child_process'); const remoteUrl = execSync('git r`

### `lib/connectors/gitlab.js`

- line 16 — `const { execSync } = require('child_process'); const remoteUrl = execSync('git r`

### `lib/event-wiring.js`

- line 70 — `_audit()?.log?.('event-wiring:stego:decoded', { imagePath: data?.imagePath, leng`

### `lib/event.js`

- line 387 — `size = _fsEv.statSync(_sinkFile).size;`

### `lib/forum.js`

- line 108 — `event.emit('forum:tenancy_denied', { ...detail, timestamp: Date.now() });`
- line 475 — `msg.send('forum', { type: 'forum:publish', barcode, title: publication.title, au`
- line 479 — `if (msg.create) msg.create({ id: convId, encryption: false });`
- line 482 — `if (msg.post) msg.post(convId, 'forum: ' + publication.title + ' published by ' `
- line 894 — `await brain.write('forum:invite:' + barcode, invite);`
- line 950 — `await gov.isAllowed('forum_publish', { requiresConsent: false, benefitScore: 0.7`
- line 1064 — `stream.enqueue('forum:pub', publication);`
- line 1353 — `const state = await vant.islands.load('forum:' + name); if (state) { this.inSpac`
- line 1470 — `const state = await brain.read('forum:state:' + forumId); if (state) { this.foru`

### `lib/mcp.js`

- line 4462 — `return lib[fn](args);`

### `lib/memory.js`

- line 332 — `const ev = _getEvent(); if (ev && ev.emit) ev.emit(event, data);`
- line 342 — `const audit = _getAudit(); if (audit && audit.log) audit.log({ type: action, ...`
- line 522 — `let data; // brain.load APPENDS '.md' itself — hand it the key WITHOUT the // ex`
- line 769 — `content: unwrapped, expiresAt: Date.now() + 86400000 // 1 day soft TTL; disk row`

### `lib/msg.js`

- line 888 — `audit.error('Handler error:', e.message);`

### `lib/nature.js`

- line 219 — `require('./event').emit('nature:start', { threshold: this.threshold, tickInterva`

### `lib/node-registry.js`

- line 54 — ``

### `lib/pipeline.js`

- line 534 — `await _state.layers.mcp.stop();`

### `lib/shell.js`

- line 177 — `audit?.log?.({ component: 'shell', op, data, time: Date.now() });`

### `lib/skills.js`

- line 170 — `const content = _getStore().read(rel); if (content) { const result = await forma`
- line 421 — `fs.readdirSync(dir) .filter(d => d.startsWith('vant-skill-')) .forEach(d => s.ad`
- line 444 — `const content = _getStore().read(_rel(folderPath)); if (content !== null) { cons`

### `lib/teams.js`

- line 444 — `_getAudit().info('[teams] Hydrated ' + (_orgs.size + _depts.size + _teams.size) `
