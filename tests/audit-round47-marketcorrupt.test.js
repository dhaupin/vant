#!/usr/bin/env node
/**
 * (round 47) Market corruption is not absence.
 *
 * Measured before the fix: a torn `state/market.json` holding
 * `trades:[{id:'t9',settledAt:1}]` hydrated as an EMPTY market —
 * `stats()` answered `{listings:0,bids:0,trades:0}`, `getTrade('t9')` answered
 * null, `getBids()` answered [] — with only a console warn. `stateStore.hydrate`
 * names the verdict (`reason:'corrupt'`), the merged write refuses
 * `disk-corrupt`, but the RUNNING process served "no such trade" over a ledger
 * it could not read. On a money surface that is the worst available answer.
 *
 * The fix: `_hydrate()` keeps the verdict, reads refuse with
 * `E_MARKET_CORRUPT` (naming the reason and the untouched state file), writes
 * refuse before mutating, `stateHealth()` reports it as data, and the bytes are
 * left for inspection. Resolution is `clearState()` (delete the torn file) or a
 * horcrux `restoreState()` (wholesale replace) — never a silent write over
 * evidence.
 *
 * Run: node tests/audit-round47-marketcorrupt.test.js
 * (scratch brain r47-market, wiped before and after)
 */

'use strict';

const { runNode } = require('./_child');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BRAIN = 'r47-market-corrupt';
const DIR = path.join(ROOT, 'models', 'private', BRAIN);
const STATE = path.join(DIR, 'state', 'market.json');

const TORN = '{"kind":"vant-protocol-state","module":"market","listings":[],"trades":[{"id":"t9","settledAt":1}';

const results = { passed: 0, failed: 0 };
function report(name, ok, err) {
    if (ok) { results.passed++; console.log(`  ✓ ${name}`); }
    else { results.failed++; console.log(`  ✗ ${name}: ${err || 'assertion failed'}`); }
}

function wipe() { fs.rmSync(DIR, { recursive: true, force: true }); }
function seedTorn() {
    wipe();
    fs.mkdirSync(path.dirname(STATE), { recursive: true });
    fs.writeFileSync(STATE, TORN);
}
function sha(p) { try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } catch (e) { return null; } }
function jsonLine(out, key) {
    const m = out.match(new RegExp(key + '=([^\\n]+)'));
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch (e) { return m[1]; }
}

const PRELUDE = `
const boot = require('./lib/boot');
boot.init({ taskId: 'r47-market', scopes: ['read', 'write', 'spawn', 'execute'], debug: false });
require('./lib/sandbox').defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true });
const market = require('./lib/market');
`;

function runChild(script) {
    return runNode(PRELUDE + script, {
        cwd: ROOT,
        env: { ...process.env, VANT_BRAIN: BRAIN },
        timeoutMs: 60000
    });
}

(async () => {
    console.log('\n🛒  MARKET CORRUPTION IS NOT ABSENCE (round 47)\n');
    wipe();

    // ============================================================
    // A. Reads on a torn ledger refuse by name
    // ============================================================
    try {
        seedTorn();
        const before = sha(STATE);
        const out = await runChild(`
(async () => {
    const probes = {};
    const sync = { stats: () => market.stats(), getTrade: () => market.getTrade('t9'),
        get: () => market.get('l9'), getBids: () => market.getBids() };
    for (const [k, fn] of Object.entries(sync)) {
        try { fn(); probes[k] = 'NO-THROW'; } catch (e) { probes[k] = (e.code || e.name) + '|' + (e.reason || ''); }
    }
    try { await market.search({}); probes.search = 'NO-THROW'; }
    catch (e) { probes.search = (e.code || e.name) + '|' + (e.reason || ''); }
    probes.health = market.stateHealth ? market.stateHealth() : null;
    console.log('PROBES=' + JSON.stringify(probes));
    process.exit(0);
})().catch(e => { console.error('child failed: ' + e.message); process.exit(1); });
`);
        const p = jsonLine(out, 'PROBES');
        const refused = (k) => p && typeof p[k] === 'string' && p[k].startsWith('E_MARKET_CORRUPT');
        report('a torn ledger never answers stats() as an empty market (typed refusal)',
            refused('stats'), JSON.stringify(p && p.stats));
        report('getTrade() never answers null for a row that may exist (typed refusal)',
            refused('getTrade'), JSON.stringify(p && p.getTrade));
        report('get()/getBids()/search() refuse the same way (no array of nothing)',
            refused('get') && refused('getBids') && refused('search'),
            JSON.stringify(p));
        report('the refusal names the reason and the state file it left alone',
            p && p.health && p.health.corrupt === true && p.health.reason === 'corrupt' &&
            p.health.stateFile === 'state/market.json' && p.health.code === 'E_MARKET_CORRUPT',
            JSON.stringify(p && p.health));
        report('the torn bytes are untouched after the refusals (no write over evidence)',
            sha(STATE) === before, `before=${before} after=${sha(STATE)}`);
    } catch (e) {
        report('A. corrupt reads refuse', false, e.message);
    }

    // ============================================================
    // B. Writes refuse before mutating
    // ============================================================
    try {
        seedTorn();
        const before = sha(STATE);
        const out = await runChild(`
(async () => {
    const codes = {};
    try { await market.list('knowledge', { title: 'x', summary: 'x', seller: 's', supply: 1, price: 1 }, { agentId: 's', consentGiven: true }); codes.list = 'NO-THROW'; }
    catch (e) { codes.list = e.code || e.name; }
    try { await market.trade('l9', 'b', { agentId: 'b', consentGiven: true }); codes.trade = 'NO-THROW'; }
    catch (e) { codes.trade = e.code || e.name; }
    try { await market.bid('wanted', { title: 'wanted', buyer: 'b' }, { agentId: 'b' }); codes.bid = 'NO-THROW'; }
    catch (e) { codes.bid = e.code || e.name; }
    try { market.cancelTrade('t9', 'b'); codes.cancel = 'NO-THROW'; }
    catch (e) { codes.cancel = e.code || e.name; }
    console.log('CODES=' + JSON.stringify(codes));
    process.exit(0);
})().catch(e => { console.error('child failed: ' + e.message); process.exit(1); });
`);
        const c = jsonLine(out, 'CODES');
        const has = (k) => c && c[k] === 'E_MARKET_CORRUPT';
        report('a listing write is refused typed on a corrupt ledger',
            has('list'), JSON.stringify(c));
        report('trade / bid / cancelTrade are refused typed too',
            has('trade') && has('bid') && has('cancel'), JSON.stringify(c));
        report('a refused write does not overwrite the torn evidence',
            sha(STATE) === before, `before=${before} after=${sha(STATE)}`);
    } catch (e) {
        report('B. corrupt writes refuse', false, e.message);
    }

    // ============================================================
    // C. Controls: a healthy ledger behaves exactly as before
    // ============================================================
    try {
        wipe();
        const out = await runChild(`
(async () => {
    const l = await market.list('knowledge', { title: 'h', summary: 'h', seller: 'sh', supply: 1, price: 1 }, { agentId: 'sh', consentGiven: true });
    const stats = market.stats();
    const back = market.get(l.id);
    const absentTrade = market.getTrade('nope-not-here');
    const bids = market.getBids();
    console.log('HEALTHY=' + JSON.stringify({
        id: l.id, listings: stats.listings, trades: stats.trades,
        sameTitle: back && back.title, absentTrade,
        bidsIsArray: Array.isArray(bids), health: market.stateHealth && market.stateHealth()
    }));
    process.exit(0);
})().catch(e => { console.error('child failed: ' + e.message); process.exit(1); });
`);
        const h = jsonLine(out, 'HEALTHY');
        report('a healthy market still lists, reads back and reports stats',
            h && h.listings === 1 && h.sameTitle === 'h' && h.bidsIsArray === true, JSON.stringify(h));
        report('getTrade() still answers null for a genuinely unknown id (absence is absence)',
            h && h.absentTrade === null, JSON.stringify(h && h.absentTrade));
        report('a healthy process reports no corruption',
            h && h.health && h.health.corrupt === false, JSON.stringify(h && h.health));
    } catch (e) {
        report('C. healthy control', false, e.message);
    }

    // ============================================================
    // D. Controls: an ABSENT store still initialises and serves
    // ============================================================
    try {
        wipe();
        fs.mkdirSync(DIR, { recursive: true });
        const out = await runChild(`
try {
    const stats = market.stats();
    const absent = market.getTrade('x');
    console.log('ABSENT=' + JSON.stringify({ listings: stats.listings, trades: stats.trades, absent, health: market.stateHealth && market.stateHealth() }));
    process.exit(0);
} catch (e) { console.error('child failed: ' + e.message); process.exit(1); }
`);
        const a = jsonLine(out, 'ABSENT');
        report('an absent store still serves a genuinely empty market (fresh install unchanged)',
            a && a.listings === 0 && a.trades === 0 && a.absent === null && a.health && a.health.corrupt === false,
            JSON.stringify(a));
    } catch (e) {
        report('D. absent control', false, e.message);
    }

    // ============================================================
    // E. The documented way out: clearState() resolves the verdict
    // ============================================================
    try {
        seedTorn();
        const out = await runChild(`
try {
    const before = market.stateHealth();
    let statsErr = null;
    try { market.stats(); } catch (e) { statsErr = e.code; }
    const cleared = market.clearState();
    const after = market.stateHealth();
    let stats = null;
    try { stats = market.stats(); } catch (e) { stats = { error: e.code }; }
    console.log('CLEARED=' + JSON.stringify({ before, statsErr, cleared, after, stats }));
    process.exit(0);
} catch (e) { console.error('child failed: ' + e.message); process.exit(1); }
`);
        const c = jsonLine(out, 'CLEARED');
        report('clearState() is the resolution path: the verdict lifts and reads answer again',
            c && c.statsErr === 'E_MARKET_CORRUPT' && c.cleared === true &&
            c.after && c.after.corrupt === false && c.stats && c.stats.listings === 0,
            JSON.stringify(c));
        report('the torn file is gone once the operator clears it (bytes released, not rewritten)',
            !fs.existsSync(STATE), `state still exists: ${STATE}`);
    } catch (e) {
        report('E. clearState resolution', false, e.message);
    }

    wipe();
    console.log(`\n${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed === 0 ? 0 : 1);
})().catch((e) => {
    console.error('suite failed: ' + (e && e.stack || e));
    try { wipe(); } catch (_) { }
    process.exit(1);
});
