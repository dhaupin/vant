#!/usr/bin/env node
/**
 * Audit round 29 pins - the two static-verdict sites that rounds 26-28
 * deliberately left for a DECISION. Both decisions came back INTENTIONAL;
 * these pins grade the boundary so a later "consistency" pass cannot flip
 * either one.
 *
 *   R29-N1  `network.fetch` on an UNTOUCHED sandbox refuses a user-space
 *           request with NETWORK_BLOCKED / reason 'capability', BEFORE the
 *           domain allowlist or any DNS/transport step (deny-by-default
 *           canNetwork, documented in docs/security/sandbox.md).
 *   R29-N2  an explicit `canNetwork: true` lets the request PAST the gate —
 *           it then fails on the domain allowlist (reason 'domain'), proving
 *           the grant is honoured and N1 was the deny default, not a broken
 *           guard.
 *   R29-N3  `system: true` is the documented opt-out: on an explicitly
 *           DENYING sandbox the capability gate is skipped and the request
 *           again reaches the domain check.
 *   R29-N4  the runChain side of the same posture: an untouched stub allows a
 *           read chain (safe-by-default) and an explicit canWrite:false
 *           refuses a write chain with CAPABILITY_NOT_ALLOWED. runChain is
 *           the enforcement point; runtimeRun is a diagnostic.
 *   R29-P1  `runtimeRun` has no in-tree caller (lib/ + bin/): it is the
 *           layer-diagnostic entry point, which is WHY its sandbox line is a
 *           report rather than a gate.
 *   R29-P2  both decisions stay documented in source (a regression guard
 *           against silently reverting the comments and re-filing them).
 *
 * No real network: every request is refused locally at the capability or
 * domain step before any transport runs, and the domain step is forced with an
 * explicit allowlist (never a live DNS lookup).
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { scratchBrain } = require('./scratch-brain');
scratchBrain('r29net-' + Date.now().toString(36));

const network = require('../lib/network');
const sandbox = require('../lib/sandbox');
const pipeline = require('../lib/pipeline');
const ev = require('../lib/event');

const sb = sandbox.defaultSandbox;
const TARGET = 'https://r29-blocked.invalid/x';

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

/** Attempt a fetch and normalize the refusal so a pin can grade its REASON. */
async function attempt(opts) {
    try {
        const body = await network.fetch(TARGET, opts);
        return { ok: true, body };
    } catch (e) {
        return {
            ok: false,
            code: e && e.code,
            // The refusal carries `reason` on the ERROR itself (details holds
            // url/ip); accept either shape so the pin grades the verdict, not
            // the envelope's spelling.
            reason: (e && e.reason) || (e && e.details && e.details.reason),
            message: (e && e.message) || ''
        };
    }
}

(async () => {
    // ---- R29-N1: untouched install refuses at the capability step ----------
    await check('R29-N1 stock install refuses user-space fetch at the capability gate', async () => {
        assert.strictEqual(sb._explicitlyConfigured, false,
            'setup: the default sandbox must be untouched for the stock arm');
        const blocked = [];
        const capture = (d) => blocked.push(d);
        ev.on('network:blocked', capture);
        let r;
        try {
            r = await attempt({});
        } finally {
            ev.off('network:blocked', capture);
        }
        assert.strictEqual(r.ok, false, 'a stock install ALLOWED a user-space fetch');
        assert.strictEqual(r.code, 'NETWORK_BLOCKED', 'refused with ' + r.code);
        assert.strictEqual(r.reason, 'capability',
            'refused for reason ' + r.reason + ', expected capability (before domain/DNS)');
        assert.ok(/canNetwork/.test(r.message),
            'the refusal does not name the capability: ' + r.message);
        assert.ok(blocked.some((d) => d && d.reason === 'capability'),
            'no network:blocked receipt with reason capability: ' + JSON.stringify(blocked.slice(-2)));
    });

    // ---- R29-N4 (stock half): runChain is safe-by-default ------------------
    await check('R29-N4a an untouched stub allows a read chain (safe-by-default enforcement point)', async () => {
        assert.strictEqual(sb._explicitlyConfigured, false, 'setup: still untouched');
        let threw = null;
        try {
            await pipeline.runChain('read', { type: 'read', scope: 'r29' });
        } catch (e) {
            threw = e;
        }
        assert.strictEqual(threw, null,
            'runChain refused a read on an untouched stub: ' + (threw && threw.code));
    });

    // ---- R29-N2: an explicit grant past the capability gate ----------------
    await check('R29-N2 an explicit canNetwork:true passes the gate, then the domain allowlist refuses', async () => {
        network.setAllowedDomains(['r29-allowed.example']);
        sb.setCapabilities({ canNetwork: true });
        assert.strictEqual(sb._explicitlyConfigured, true,
            'setup: setCapabilities must mark the sandbox explicitly configured');
        const r = await attempt({});
        assert.strictEqual(r.ok, false, 'the granted fetch unexpectedly succeeded');
        assert.notStrictEqual(r.reason, 'capability',
            'the capability gate still refused after an explicit canNetwork:true: ' + r.message);
        assert.strictEqual(r.reason, 'domain',
            'expected the domain step next, got reason ' + r.reason + ' (' + r.message + ')');
    });

    // ---- R29-N3: system:true is the documented opt-out --------------------
    await check('R29-N3 system:true skips the per-call gate even on an explicit deny', async () => {
        sb.setCapabilities({ canNetwork: false, canRead: true, canWrite: false });
        assert.strictEqual(sb.can('canNetwork'), false, 'setup: canNetwork must be denied');
        const r = await attempt({ system: true });
        assert.strictEqual(r.ok, false, 'the system fetch unexpectedly succeeded');
        assert.notStrictEqual(r.reason, 'capability',
            'system:true did NOT opt out of the capability gate: ' + r.message);
        assert.strictEqual(r.reason, 'domain',
            'expected the domain step, got reason ' + r.reason + ' (' + r.message + ')');
    });

    // ---- R29-N4 (deny half) ----------------------------------------------
    await check('R29-N4b an explicit canWrite:false refuses a write chain typed', async () => {
        let threw = null;
        try {
            await pipeline.runChain('write', {
                type: 'write', category: 'r29', key: 'n', content: 'pin-body', scope: 'r29'
            });
        } catch (e) {
            threw = e;
        }
        assert.ok(threw, 'an explicit canWrite:false allowed a write chain');
        assert.strictEqual(threw.code, 'CAPABILITY_NOT_ALLOWED',
            'write chain refused with ' + threw.code);
    });

    // ---- R29-P1: runtimeRun has no in-tree caller --------------------------
    await check('R29-P1 runtimeRun is reachable only as an export (no lib/bin caller)', async () => {
        const hits = [];
        const walk = (dir) => {
            let entries = [];
            try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
            for (const ent of entries) {
                const p = path.join(dir, ent.name);
                if (ent.isDirectory()) { walk(p); continue; }
                if (!ent.name.endsWith('.js')) continue;
                if (path.resolve(p) === path.resolve(ROOT, 'lib', 'pipeline.js')) continue;
                const body = fs.readFileSync(p, 'utf8');
                if (/runtimeRun\s*\(/.test(body)) hits.push(path.relative(ROOT, p));
            }
        };
        walk(path.join(ROOT, 'lib'));
        walk(path.join(ROOT, 'bin'));
        assert.deepStrictEqual(hits, [],
            'runtimeRun gained in-tree caller(s): ' + JSON.stringify(hits) +
            ' — re-read the round-29 decision before wiring it');
        assert.strictEqual(typeof pipeline.runtimeRun, 'function',
            'runtimeRun is no longer exported for embedders');
    });

    // ---- R29-P2: the decisions stay documented ----------------------------
    await check('R29-P2 both decisions stay documented in source', async () => {
        const net = fs.readFileSync(path.join(ROOT, 'lib', 'network.js'), 'utf8');
        assert.ok(/DECISION \(round 29\)/.test(net),
            'the network capability decision lost its comment');
        assert.ok(/deny-by-default/.test(net) && /docs\/security\/sandbox\.md/.test(net),
            'the network comment no longer names the deny-by-default evidence');
        assert.ok(/\|\|system/.test(net) || /!system &&/.test(net),
            'the system opt-out is gone from the network gate');

        const pipe = fs.readFileSync(path.join(ROOT, 'lib', 'pipeline.js'), 'utf8');
        assert.ok(/DECISION \(round 29\)/.test(pipe),
            'the pipeline runtimeRun decision lost its comment');
        assert.ok(/gate\.requireCapability/.test(pipe),
            'runChain no longer uses the shared gate — the enforcement point moved');
        assert.ok(/_state\.layers\.sandbox\?\.can && !_state\.layers\.sandbox\.can\(operation\)/.test(pipe),
            'the runtimeRun report line changed shape without updating the decision');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
