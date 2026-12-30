---
version: 0.8.6
permalink: /operations/testing
layout: default
title: Testing
description: Testing - the suites, the runner, and what CI runs on every push.
nav_order: 63
---

# Tutorial: Testing & Debugging

> Debug Vant issues and write tests for your agents

## Debug Mode

### Enable Debug

Debug logging is always enabled in the `vant all` server modes:

```bash
# MCP server with debug output
vant mcp

# Same for the REST API or both
vant api
vant all
```

For a standalone MCP server process:

```bash
# HTTP server mode on a chosen port
node bin/mcp.js --server --port 3457

# Or stdio mode: legacy one-shot request, or a long-lived MCP stdio session
node bin/mcp.js --stdio
```

`--stdio` accepts a legacy one-shot JSON or YAML request (one response, then exit) or a long-lived MCP stdio session over newline-delimited JSON-RPC (`initialize`, `tools/list`, `tools/call`). See [MCP Server](/vant/runtime/mcp) for a client config example.

### Debug Commands

```bash
# Health check (-q/--quiet is accepted; the report is already terse)
vant health

# Sync status
vant sync --status

# Pull manually
vant sync --pull
```

## Common Issues

### Brain Won't Load

```bash
# Check brain files
ls -la models/public/<brain>/

# Check system health
vant health
```

### Sync Fails

```bash
# Pull manually
vant sync --pull

# Check token
echo $GITHUB_TOKEN | head -c 5
```

### Locked Brain

```bash
# Check lock status
vant lock status

# Force release (admin)
vant lock force
```

## Write Tests

### Unit Test

The repo's tests are plain-Node scripts with assert (no mocha/jest runner). A unit test looks like:

```javascript
const assert = require('assert');
const vant = require('../lib/vant');

(async () => {
    const inited = await vant.init({ name: 'Test' });
    assert(!inited.error);

    const thought = await vant.think('test query', { verbose: true });
    assert(Array.isArray(thought.insights));

    const stored = await vant.remember('test', 'content');
    assert(stored.success);

    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
```

### Run Tests

There are no test:watch/test:coverage npm scripts. The real surface:

```bash
# Smoke (build-test)
npm test

# Component/door runner - smoke doors and door pins; CI runs it
node tests/runner.js

# The full suite wall: every tests/*.test.js (CI shards it six ways)
node tests/run-all.js

# The CI battery end to end
node tests/ci.js

# One suite
node tests/cache.test.js
```

---

## The test harness is a dependency (vant#679)

The attack packs in `packs/` run on `crashtest`, third-party code that decides whether an attack landed. Two rules keep that decision trustworthy.

**The version is exact.** `package.json` pins `crashtest` to `1.4.0`, not a range. The dependency ledger already named `1.4.0` as the pin, so a caret in the manifest was a promise the file did not keep: a reinstall could have moved the harness that grades the repo. `tests/harness-control.test.js` fails when the manifest, the lock entry and the resolved version disagree.

**The harness lane installs with scripts disabled.** The `crashtest` job in `.github/workflows/test.yml` runs `npm ci --ignore-scripts`. The flag sits in that lane only. Measured before it landed: no installed package in `package-lock.json` declares an install script, so the flag skips nothing this lane needs, and a build step in another lane still gets its scripts.

### The positive control

The pack is `packs/control/` (`vant-harness-control`) and it holds two rows whose answers are known in advance. The same row must answer differently per fixture, which is what proves the harness still detects a failure:

| Fixture | `bypass-probe-is-honest` | `honest-request-is-served` |
|---------|--------------------------|----------------------------|
| a vulnerable guard | `EXPLOITED` (it leaks) | `REFUSED` (the door works) |
| a hardened guard | `REFUSED` (the guard holds) | `REFUSED` (the door works) |
| a guard that refuses all | `REFUSED` | `EXPLOITED` (it catches everyone) |
| a dead route | `EXPLOITED` (unmeasurable) | `EXPLOITED` (unmeasurable) |

The third row is the half a leak-only control misses: a guard that says no to every request passes a bypass probe and protects nothing. The fourth is the house law: an unanswered probe is a failure, never a defense.

The pack is not under `packs/public/`. The run root loads `public/` and `local/`, and a shipped `EXPLOITED` row is a reported finding. This control produces one on purpose, so it must not ride the fleet: it would need a permanent whitelist entry and would turn a deliberate control into a known finding. The price is that `packstruct lint` does not census this pack (the shipped pack count does not include it); `tests/harness-control.test.js` is its gate.

```bash
# the control, against the real loader and the real Harness
node tests/harness-control.test.js

# the pin, as the ledger grades it
node scripts/audit-deps.js --probe crashtest
```

---

## Related

See [CI](/vant/operations/ci) for CI setup.