#!/usr/bin/env node
/**
 * Audit round 27 pins - islands + lineage capability gate.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round27-islandgate.test.js
 *
 *   R27-1  a STOCK (untouched) sandbox performs a scoped island read and a
 *          lineage write, with at most ONE "sandbox not configured" advisory.
 *          Pre-fix the scoped read threw `ReferenceError: _getSandbox is not
 *          defined` (the helper was never defined in lib/islands.js).
 *                                                          [discriminating]
 *   R27-2  an EXPLICITLY configured canRead:false refuses both island reads
 *          with the typed CAPABILITY_NOT_ALLOWED shape.    [discriminating]
 *   R27-3  an EXPLICITLY configured canWrite:false refuses lineage.record and
 *          records NOTHING. Pre-fix the helpers existed but were never
 *          called, so the deny silently did not apply.    [discriminating]
 *   R27-4  CONTROL: a permitted sandbox's island read and lineage
 *          record -> trace round-trip are unchanged.
 */

'use strict';

// Throwaway brain (reaped on exit); islands/lineage read this brain only.
require('./scratch-brain').scratchBrain('r27island' + Date.now().toString(36));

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

function assert(cond, msg) { if (!cond) throw new Error(msg); }

function codeOf(fn) {
    try { fn(); } catch (e) { return e.code || e.constructor.name; }
    return null;
}

(async () => {
    const islands = require('../lib/islands');
    const lineage = require('../lib/lineage');
    const sandbox = require('../lib/sandbox');
    const errors = require('../lib/error');
    const sb = sandbox.defaultSandbox;
    assert(sb, 'no default sandbox in this process');

    const DENIED = errors.CODES.CAPABILITY_NOT_ALLOWED;
    const ctx = { subject: 'r27-user', workspace: 'r27-ws' };

    await check('R27-1 a stock sandbox reads islands and writes lineage, at most one advisory', async () => {
        assert(sb._explicitlyConfigured !== true,
            'sandbox was already explicitly configured before this pin; stock posture cannot be graded');

        const warns = [];
        const origWarn = console.warn;
        console.warn = (...a) => { warns.push(a.map(String).join(' ')); };
        let available, summary;
        try {
            available = islands.getAvailable(ctx);
            summary = islands.getSummary(ctx);
            // second round: the advisory must not repeat within the interval
            islands.getAvailable(ctx);
        } finally {
            console.warn = origWarn;
        }

        assert(Array.isArray(available) && available.length > 0,
            'stock sandbox returned no islands: ' + JSON.stringify(available));
        assert(summary && typeof summary.count === 'number' && Number.isFinite(summary.count),
            'summary.count is not a finite number: ' + JSON.stringify(summary));

        const advisories = warns.filter(w => /Sandbox not configured/i.test(w));
        // The gate latches per message for 60s, and the [config] advisory at
        // require time shares the sentence — so the contract graded here is
        // "never more than one per read window", not "exactly one".
        assert(advisories.length <= 1,
            'the advisory repeated ' + advisories.length + ' times: ' + advisories.join(' | '));
    });

    await check('R27-1b a stock sandbox records lineage', async () => {
        const id = 'r27-doc-stock';
        const entry = lineage.record(id, { source: 'audit27', type: 'note' });
        assert(entry && entry.id === id, 'record() did not return the entry');
        const t = lineage.trace(id);
        assert(t && t.entry && t.entry.id === id, 'trace() did not return the recorded entry');
    });

    await check('R27-2 explicit canRead:false refuses island reads with the typed code', async () => {
        sb.setCapabilities({ canRead: false });

        const a = codeOf(() => islands.getAvailable(ctx));
        assert(a === DENIED, 'getAvailable did not refuse with ' + DENIED + ' (got ' + a + ')');

        const b = codeOf(() => islands.getSummary(ctx));
        assert(b === DENIED, 'getSummary did not refuse with ' + DENIED + ' (got ' + b + ')');

        // No-context reads stay the documented un-gated path (pre-84 contract).
        const plain = islands.getAvailable();
        assert(Array.isArray(plain) && plain.length > 0,
            'a context-free read should still list islands');
    });

    await check('R27-3 explicit canWrite:false refuses lineage and records nothing', async () => {
        // Read stays permitted so the "nothing landed" check can look.
        sb.setCapabilities({ canRead: true, canWrite: false });
        const before = lineage.getStats().total;

        const c = codeOf(() => lineage.record('r27-doc-denied', { source: 'audit27', type: 'note' }));
        assert(c === DENIED, 'record() did not refuse with ' + DENIED + ' (got ' + c + ')');

        const after = lineage.getStats().total;
        assert(after === before,
            'a refused lineage write landed anyway (' + before + ' -> ' + after + ')');
        assert(lineage.trace('r27-doc-denied') === null,
            'the refused row is readable');
    });

    await check('R27-4 CONTROL: a permitted sandbox round-trips islands and lineage', async () => {
        sb.setCapabilities({ canRead: true, canWrite: true });

        const available = islands.getAvailable(ctx);
        assert(Array.isArray(available) && available.length > 0, 'permitted read returned nothing');

        const id = 'r27-doc-permitted';
        const entry = lineage.record(id, { source: 'audit27', type: 'note', metadata: { k: 1 } });
        assert(entry.id === id && entry.type === 'note' && entry.metadata.k === 1,
            'record() shape changed: ' + JSON.stringify(entry));
        const t = lineage.trace(id);
        assert(t && t.entry.id === id, 'trace() lost the entry');
        assert(Array.isArray(t.ancestors), 'trace().ancestors is not an array');
    });

    console.log('\n' + (failed === 0 ? 'PASS' : 'FAIL') + ': ' + passed + '/' + (passed + failed));
    if (failed) { console.log(failures.join('\n')); process.exit(1); }
})();
