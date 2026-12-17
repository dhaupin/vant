#!/usr/bin/env node
/**
 * Provider failover posture (vant#636).
 *
 * THE DEFECT, measured on the tree before this change (a probe registered two
 * sync providers: a primary that HAS the #628 git reads but fails, and a
 * fallback that lacks them):
 *
 *   pullAny answered success: true, the fallback's row read
 *   remote.verdict: "unsupported", the fallback's pull ran, and nothing named
 *   which provider served. The remote-move guard was OFF and the answer looked
 *   healthy - "it kept working" replaced "it kept enforcing".
 *
 * THE FIX: lib/remote.js declares `capabilities()` per provider (derived from
 * which connector methods are actually implemented) and `failoverRefusal()`
 * refuses a fallback that drops a safety capability the primary held
 * (PROVIDER_CAPABILITY_MISSING). sync.pullAny applies the rule BEFORE calling a
 * fallback, records the serving provider as `servedBy` plus one
 * `sync:pull:served` audit row, and carries the refusals on the failure.
 *
 * DISCRIMINATION, stated honestly: F3 and F4 fail pre-fix (F3: the weak
 * fallback served and success was true; F4: servedBy was undefined and no
 * audit row existed). F1/F2 are shape pins on the declared capabilities and
 * the pure rule; F5 is the anti-over-tightening CONTROL - a solo provider is
 * never refused for being what it is, because nothing was downgraded.
 *
 * Run: node tests/provider-failover-posture.test.js
 */

'use strict';

require('./scratch-brain').scratchBrain('rb-failover-posture');

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const sync = require(path.join(ROOT, 'lib', 'sync'));
const remote = require(path.join(ROOT, 'lib', 'remote'));
const audit = require(path.join(ROOT, 'lib', 'audit'));
const errors = require(path.join(ROOT, 'lib', 'error'));

const CODE = errors.CODES.PROVIDER_CAPABILITY_MISSING;
let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 320) : '')); }
};

let calls = [];
function fake(name, { down = false, guard = true } = {}) {
    const p = {
        probes: { repoInfo: 0 },
        getType: () => name,
        isConfigured: () => true,
        async getRepoInfo() {
            p.probes.repoInfo++;
            if (down) throw new Error(name + ' is down');
            return { owner: 'test', repo: 'brain' };
        },
        async pull() { calls.push(name + ':pull'); return 'main'; },
        async push() { calls.push(name + ':push'); return 'main'; }
    };
    if (guard) {
        p.currentBranch = async () => 'main';
        p.fetchBranch = async (b) => b;
        p.remoteHead = async () => null;
        p.headSha = async () => null;
        p.isAncestor = async () => false;
    }
    return p;
}

(async () => {
    console.log('\n\ud83d\udd01 PROVIDER FAILOVER POSTURE (#636)\n');

    // ---------------------------------------------------------------- F1 ---
    // The declaration is DERIVED, not hand-listed.
    const base = new remote.GitProvider({ type: 'base' });
    const baseCaps = base.capabilities();
    const guarded = remote.capabilitiesOf(fake('guarded'));
    const weakCaps = remote.capabilitiesOf(fake('weak', { guard: false }));
    ok('F1a the base GitProvider declares the move guard it inherits and no push/pull it never implemented',
        baseCaps.remoteMoveGuard === true && baseCaps.push === false && baseCaps.pull === false
        && baseCaps.prCreate === false && baseCaps.verify === false,
        JSON.stringify(baseCaps));
    ok('F1b capabilitiesOf() probes a plain provider by method shape (a fake cannot claim a guard it lacks)',
        guarded.remoteMoveGuard === true && guarded.pull === true
        && weakCaps.remoteMoveGuard === false && weakCaps.pull === true,
        JSON.stringify({ guarded, weakCaps }));

    // ---------------------------------------------------------------- F2 ---
    // The pure rule: a fallback may not drop what the primary held.
    const strong = fake('strong');
    const weak = fake('weak', { guard: false });
    const refusal = remote.failoverRefusal(strong, weak);
    ok('F2a a guard-less fallback behind a guarded primary is refused, naming the capability',
        !!refusal && refusal.code === CODE && refusal.provider === 'weak'
        && refusal.missing.includes('remoteMoveGuard') && /may not downgrade/.test(refusal.message),
        JSON.stringify(refusal));
    ok('F2b control: a matching fallback is allowed, and a guard-less primary sets no baseline',
        remote.failoverRefusal(strong, fake('backup')) === null
        && remote.failoverRefusal(weak, fake('other', { guard: false })) === null);
    // The primary is named explicitly here: a list that STARTS with the primary
    // answers the primary by design, so the skip case needs the primary passed
    // in as the baseline (which is how a caller with a preferred provider uses it).
    const selected = remote.selectFailover([weak, fake('backup')], { primary: strong });
    ok('F2c selectFailover() skips the refused candidate and answers the next eligible one',
        selected.ok === true && selected.servedBy === 'backup' && selected.fallback === true
        && selected.refused.length === 1 && selected.refused[0].provider === 'weak',
        JSON.stringify(selected));

    // ---------------------------------------------------------------- F3 ---
    // THE BEHAVIOURAL PIN (fails pre-fix): the weak fallback is not called.
    calls = [];
    sync._clearTestProviders();
    sync._setTestProvider('strong', fake('strong', { down: true }));
    sync._setTestProvider('weak', weak);
    let threw = null;
    try { await sync.pullAny({}); } catch (e) { threw = e; }
    const weakRow = threw && threw.results && threw.results.weak;
    ok('F3a a failing primary hands over to the refused fallback: the pull THROWS instead of downgrading',
        !!threw && threw.code === 'GITHUB_SYNC_FAIL', threw ? threw.code + ': ' + threw.message : 'did not throw');
    ok('F3b the weak fallback was never called', calls.length === 0, JSON.stringify(calls));
    ok('F3c the refusal row names PROVIDER_CAPABILITY_MISSING and the missing capability',
        !!weakRow && weakRow.success === false && weakRow.code === CODE
        && weakRow.capabilityRefused === true && weakRow.missing.includes('remoteMoveGuard'),
        JSON.stringify(weakRow));
    ok('F3d the failure carries the refusal and names it in the message',
        !!threw && Array.isArray(threw.refusedFallbacks) && threw.refusedFallbacks[0].provider === 'weak'
        && /refused fallback\(s\): weak lacks remoteMoveGuard/.test(threw.message),
        threw ? threw.message : 'no throw');
    ok('F3e the refused fallback was never PROBED (refusal precedes getRepoInfo)',
        weak.probes.repoInfo === 0, JSON.stringify(weak.probes));

    // ---------------------------------------------------------------- F4 ---
    // A MATCHING fallback still serves, and the serving provider is recorded.
    calls = [];
    sync._clearTestProviders();
    sync._setTestProvider('strong', fake('strong', { down: true }));
    sync._setTestProvider('backup', fake('backup'));
    const served = await sync.pullAny({});
    const servedRows = audit.getLedger().entries.filter((e) => e.action === 'sync:pull:served');
    ok('F4a a matching fallback serves the pull and keeps a real guard verdict',
        served.success === true && calls.includes('backup:pull')
        && served.results.backup.remote
        && served.results.backup.remote.verdict === 'first',
        JSON.stringify({ calls, remote: served.results.backup.remote }));
    ok('F4b the answer names the serving provider and that it was a fallback',
        served.servedBy === 'backup' && served.servedFallback === true,
        JSON.stringify({ servedBy: served.servedBy, servedFallback: served.servedFallback }));
    ok('F4c one audit row records which provider served',
        servedRows.length === 1 && servedRows[0].data
        && servedRows[0].data.provider === 'backup' && servedRows[0].data.fallback === true,
        JSON.stringify(servedRows.map((r) => r.data)));

    // ---------------------------------------------------------------- F5 ---
    // CONTROL: no downgrade happened, so a solo provider is allowed. This is
    // what keeps every existing single-fake sync suite working.
    calls = [];
    sync._clearTestProviders();
    const soloProvider = fake('weak', { guard: false });
    sync._setTestProvider('weak', soloProvider);
    const servedBefore = audit.getLedger().entries.filter((e) => e.action === 'sync:pull:served').length;
    const solo = await sync.pullAny({});
    ok('F5 a solo provider without the guard still serves (honest verdict, nothing was downgraded)',
        solo.success === true && solo.servedBy === 'weak'
        && solo.results.weak.remote && solo.results.weak.remote.verdict === 'unsupported',
        JSON.stringify({ servedBy: solo.servedBy, remote: solo.results.weak.remote }));
    const soloRows = audit.getLedger().entries.filter((e) => e.action === 'sync:pull:served');
    const soloRow = soloRows[soloRows.length - 1];
    ok('F5b the SOLO path records the serving provider too (fallback:false)',
        soloRows.length === servedBefore + 1 && soloRow && soloRow.data
        && soloRow.data.provider === 'weak' && soloRow.data.fallback === false,
        JSON.stringify({ added: soloRows.length - servedBefore, row: soloRow && soloRow.data }));

    sync._clearTestProviders();
    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);
    process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
    console.log('  \u2717 suite crashed :: ' + (e && e.stack || e));
    console.log('\n--- RESULTS ---');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + (fail + 1));
    sync._clearTestProviders();
    process.exit(1);
});
