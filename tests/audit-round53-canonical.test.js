#!/usr/bin/env node
'use strict';
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
require('./scratch-brain').scratchBrain('rb-audit-r53-canon');

/**
 * Audit round 53 — the market ledger that could never be saved.
 *
 * Measured before the fix (round 51/52 restore runs):
 *   [market] Persist failed: canonical.encode: unsupported value type undefined
 *   [market] Merged persist refused (write-failed): canonical.encode: unsupported value type undefined
 *
 * The JSON file would simply omit an undefined field (JSON semantics), but the
 * tree tier's canonical encoder REFUSES it — so a single undefined field (a
 * restored listing's absent optional key, a hot-state artifact) made every
 * market persist refuse and the whole ledger memory-only.
 *
 * The fix belongs at market's serialization boundary (the canonical encoder is
 * deliberately strict: silently dropping a value would make two different
 * states hash the same and poison dedupe). These pins hold both halves:
 * the ledger becomes durable, and canonical keeps refusing what it refused.
 *
 *   C1  a restored listing carrying an undefined field is durable
 *   C2  a nested undefined is dropped, an undefined array slot becomes null
 *   C3  CONTROL: canonical still refuses undefined and exotic values
 *   C4  a fresh process hydrates the sanitized listing
 *
 * Run: node tests/audit-round53-canonical.test.js
 */

const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const market = require(path.join(ROOT, 'lib', 'market'));
const canonical = require(path.join(ROOT, 'lib', 'state', 'canonical'));
const stateStore = require(path.join(ROOT, 'lib', 'state-store'));

const MARKET_STATE_FILE = 'state/market.json';

let passed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

const killer = setTimeout(() => {
    console.error('\nTIMEOUT: audit-round53-canonical exceeded 90s');
    process.exit(1);
}, 90000);

function diskState() {
    const { store, file } = stateStore.getStore(MARKET_STATE_FILE);
    if (!store.has(file)) return null;
    return JSON.parse(store.read(file));
}

function diskListing(id) {
    const disk = diskState();
    const rows = (disk && Array.isArray(disk.listings)) ? disk.listings : [];
    return rows.find((l) => l && l.id === id) || null;
}

(async () => {
    console.log('\n\ud83d\udd17 AUDIT ROUND 53 (market canonical durability) PINS\n');

    // ---------------------------------------------------------------- C1
    await check('C1: a restored listing carrying an undefined field is durable', async () => {
        const verdict = market.restoreState({
            listings: [['lst_r53_undef', {
                id: 'lst_r53_undef',
                type: 'knowledge',
                title: 'undefined-free by the time it lands',
                seller: 'r53-seller',
                price: 1,
                supply: null,
                surplus: undefined // the field that used to make every persist refuse
            }]],
            bids: [],
            trades: []
        });
        assert(verdict.restored === true && verdict.installed === 1, 'restore did not install the row: ' + JSON.stringify(verdict));
        assert(verdict.settled && typeof verdict.settled.then === 'function',
            'restore has no settled promise for its durable half: ' + JSON.stringify(Object.keys(verdict)));
        const settled = await verdict.settled;
        assert(settled && settled.persisted === true,
            'the restore refused to persist a listing with an undefined field: ' + JSON.stringify(settled));
        const row = diskListing('lst_r53_undef');
        assert(row, 'the listing never reached the disk ledger (memory-only restore reported as landed)');
        assert(!Object.prototype.hasOwnProperty.call(row, 'surplus'),
            'an undefined field was serialized into the ledger row: ' + JSON.stringify(row));
    });

    // ---------------------------------------------------------------- C2
    await check('C2: nested undefined is dropped, an undefined array slot becomes null', async () => {
        const verdict = market.restoreState({
            listings: [['lst_r53_nested', {
                id: 'lst_r53_nested',
                type: 'knowledge',
                title: 'nested',
                seller: 'r53-seller',
                price: 1,
                supply: null,
                meta: { keep: 'yes', drop: undefined },
                tags: [undefined, 'kept']
            }]],
            bids: [],
            trades: []
        });
        const settled = verdict.settled ? await verdict.settled : null;
        assert(settled && settled.persisted === true,
            'nested undefined refused the persist: ' + JSON.stringify(settled));
        const row = diskListing('lst_r53_nested');
        assert(row, 'the nested listing never reached the disk ledger');
        assert(row.meta && row.meta.keep === 'yes' && !Object.prototype.hasOwnProperty.call(row.meta, 'drop'),
            'the nested undefined field survived serialization: ' + JSON.stringify(row.meta));
        assert(Array.isArray(row.tags) && row.tags.length === 2 && row.tags[0] === null && row.tags[1] === 'kept',
            'an undefined array slot did not become null (JSON parity): ' + JSON.stringify(row.tags));
    });

    // ---------------------------------------------------------------- C3
    await check('C3 CONTROL: canonical still refuses undefined and exotic values', () => {
        let undef = null;
        try { canonical.encode({ a: undefined }); } catch (e) { undef = e; }
        assert(undef && undef.code === 'E_CANONICAL_TYPE',
            'canonical.encode accepted a top-level undefined (the contract was loosened)');
        let exotic = null;
        try { canonical.encode({ when: new Date(0) }); } catch (e) { exotic = e; }
        assert(exotic && exotic.code === 'E_CANONICAL_TYPE',
            'canonical.encode accepted a non-plain object (the contract was loosened)');
    });

    // ---------------------------------------------------------------- C4
    await check('C4: a fresh process hydrates the sanitized listing', () => {
        const script = `
            const market = require(${JSON.stringify(path.join(ROOT, 'lib', 'market'))});
            (async () => {
                const l = await market.get('lst_r53_undef');
                console.log('C4:' + JSON.stringify(l || null));
                process.exit(0);
            })().catch((e) => { console.log('C4-ERROR:' + (e && e.message)); process.exit(1); });
        `;
        const env = { ...process.env, VANT_GATE_QUIET: '1' };
        const run = spawnSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8', timeout: 60000, env });
        const out = String(run.stdout || '');
        const line = out.split('\n').find((l) => l.startsWith('C4:'));
        assert(line, 'child hydrate failed: ' + (String(run.stderr || '').split('\n').slice(-2).join(' | ') || 'no output'));
        const listing = JSON.parse(line.slice('C4:'.length));
        assert(listing && listing.id === 'lst_r53_undef',
            'a fresh process did not hydrate the listing from disk: ' + JSON.stringify(listing));
        assert(!Object.prototype.hasOwnProperty.call(listing, 'surplus'),
            'the hydrated listing gained a phantom field: ' + JSON.stringify(Object.keys(listing)));
    });

    clearTimeout(killer);
    console.log('\n=== round 53 market canonical: ' + passed + ' passed, ' + failures.length + ' failed ===\n');
    if (failures.length) {
        for (const f of failures) console.log('  FAILED ' + f);
        process.exit(1);
    }
    process.exit(0);
})().catch((e) => {
    clearTimeout(killer);
    console.error('SUITE ERROR: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
