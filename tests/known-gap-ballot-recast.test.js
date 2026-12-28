#!/usr/bin/env node
/**
 * Known-gap residual: legacy ballot re-cast tooling (T1197-VANT-GHH1B).
 *
 * `lib/consensus.js` refuses legacy string and pre-stamp ballots outside the
 * record-alg legacy window. Stored ledgers still need an operator migration
 * path, so this suite pins the inventory and re-cast API/CLI:
 *   M1  legacyBallots() lists string and pre-stamp ballots deterministically
 *       with outcome, ts and current window state
 *   M2  recastLegacyBallot() stamps a legacy ballot under the owning agent's
 *       enrolled key (outcome preserved, pre-stamp ts preserved, string ballot
 *       stamped at migration time) and it verifies after the window closes
 *   M3  the re-cast carries alg/kid/sig (and the signature alias), re-derives
 *       the tally/hash, emits the event and appends a secret-free audit row
 *   M4  re-cast ballots survive a fresh-process hydrate and a fresh-peer merge
 *   M5  refusals leave the ledger unchanged: unknown topic/agent, already
 *       stamped, no enrolled key, no local key, local/enrolled kid mismatch
 *   M6  recastLegacyBallots() filters and reports scanned/recasted/failed
 *   M7  `vant consensus legacy` and `vant consensus recast` exit codes/JSON,
 *       including idempotent refusal on a stamped ballot and usage errors
 */

'use strict';

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { runNode, runBin } = require('./_child');
require('./scratch-brain').scratchBrain('ballot-recast-' + process.pid.toString(36));

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const consensus = require(path.join(ROOT, 'lib', 'consensus'));
const agentKeys = require(path.join(ROOT, 'lib', 'agent-keys'));
const recordAlg = require(path.join(ROOT, 'lib', 'record-alg'));
const audit = require(path.join(ROOT, 'lib', 'audit'));
const event = require(path.join(ROOT, 'lib', 'event'));

let passed = 0;
let failed = 0;
function ok(name, cond, detail) {
    if (cond) { passed++; console.log('  \u2713 ' + name); }
    else { failed++; console.log('  \u2717 ' + name + (detail ? ': ' + String(detail).slice(0, 400) : '')); }
}

function withEnv(name, value, fn) {
    const prev = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    try { return fn(); } finally {
        if (prev === undefined) delete process.env[name];
        else process.env[name] = prev;
    }
}

async function withEnvAsync(name, value, fn) {
    const prev = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    try { return await fn(); } finally {
        if (prev === undefined) delete process.env[name];
        else process.env[name] = prev;
    }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const payload = (topic, agentId, outcome, ts) => ({ kind: 'vant-vote', topic, agentId, outcome, ts });
const FUTURE = '2099-12-31';
const PAST = '2020-01-01';
const childEnv = (extra = {}) => Object.assign({}, process.env, extra);
const cliEnv = (extra = {}) => childEnv(Object.assign({ VANT_ALG_LEGACY_UNTIL: PAST }, extra));

function enroll(name) {
    const kp = agentKeys.ensure(name);
    agentKeys.enroll(name, kp.publicKey);
    return kp;
}

function wireSnapshot(topic, votes, overrides = {}) {
    const now = Date.now();
    return Object.assign({
        topic,
        votes,
        ballot: ['yes', 'no'],
        minQuorum: 1,
        threshold: 0.51,
        useTrustWeight: false,
        created: now - 1000,
        deadline: now + 3600000,
        from: 'wire-peer'
    }, overrides);
}

function parseJsonOutput(text) {
    const trimmed = String(text || '').trim();
    const startObject = trimmed.lastIndexOf('\n{');
    const startArray = trimmed.lastIndexOf('\n[');
    const start = Math.max(startObject, startArray);
    const body = start >= 0 ? trimmed.slice(start + 1) : trimmed;
    return JSON.parse(body);
}

(async () => {
    console.log('\n=== legacy ballot re-cast (T1197-VANT-GHH1B) ===\n');

    // ---- Setup: one topic with a string, a pre-stamp and a stamped ballot ----
    const kpString = agentKeys.ensure('rc-string'); // local key, enrolled only after adoption
    const kpPre = enroll('rc-pre');
    enroll('rc-stamped');
    const tsStamp = Date.now();
    const sealedStamped = recordAlg.seal('rc-stamped', payload('rc-mix', 'rc-stamped', 'yes', tsStamp));
    const tsPre = Date.now() - 5000;
    const sigPre = agentKeys.sign('rc-pre', payload('rc-mix', 'rc-pre', 'yes', tsPre));
    withEnv('VANT_ALG_LEGACY_UNTIL', FUTURE, () => {
        consensus.mergeTopic(wireSnapshot('rc-mix', {
            'rc-string': 'yes',
            'rc-pre': { outcome: 'yes', signature: sigPre, ts: tsPre },
            'rc-stamped': { outcome: 'yes', signature: sealedStamped.sig, alg: sealedStamped.alg, kid: sealedStamped.kid, sig: sealedStamped.sig, ts: tsStamp }
        }));
    });
    agentKeys.enroll('rc-string', kpString.publicKey);

    // ---- M1: deterministic inventory --------------------------------
    {
        const list = consensus.legacyBallots().filter((r) => r.topic === 'rc-mix');
        ok('M1a inventory lists exactly the string and pre-stamp ballots in topic/agent order',
            list.length === 2
            && list[0].topic === 'rc-mix' && list[0].agentId === 'rc-pre' && list[0].shape === 'pre-stamp'
            && list[1].agentId === 'rc-string' && list[1].shape === 'string',
            JSON.stringify(list));
        ok('M1b pre-stamp keeps its ts; string reports null ts; outcomes and window are honest',
            list[0].outcome === 'yes' && list[0].ts === tsPre && list[0].legacyWindowOpen === true
            && list[1].outcome === 'yes' && list[1].ts === null && list[1].legacyWindowOpen === true,
            JSON.stringify(list));
        const closed = withEnv('VANT_ALG_LEGACY_UNTIL', PAST, () => consensus.legacyBallots().filter((r) => r.topic === 'rc-mix'));
        ok('M1c legacyWindowOpen follows the configured window date', closed.length === 2 && closed.every((r) => r.legacyWindowOpen === false), JSON.stringify(closed));
    }

    // ---- M2/M3: re-cast after the legacy window closes --------------
    {
        const before = withEnv('VANT_ALG_LEGACY_UNTIL', PAST, () => consensus.tally('rc-mix'));
        ok('M2a closed window refuses the two legacy ballots before migration (only the stamped ballot counts)',
            before.totalVotes === 1 && before.legacyRefused === 2, JSON.stringify({ totalVotes: before.totalVotes, legacyRefused: before.legacyRefused }));

        const events = [];
        const listener = (e) => events.push(e);
        event.on('vote:recast', listener);

        const rPre = await withEnvAsync('VANT_ALG_LEGACY_UNTIL', PAST, () => consensus.recastLegacyBallot('rc-mix', 'rc-pre'));
        ok('M2b re-cast pre-stamp succeeds outside the window and preserves outcome and ts',
            rPre && rPre.recast === true && rPre.topic === 'rc-mix' && rPre.agentId === 'rc-pre'
            && rPre.outcome === 'yes' && rPre.fromShape === 'pre-stamp' && rPre.ts === tsPre
            && rPre.alg === 'ed25519' && rPre.kid === recordAlg.keyId(kpPre.publicKey) && rPre.verified === true,
            JSON.stringify(rPre));

        const recPre = consensus.exportTopic('rc-mix').votes['rc-pre'];
        const pemPre = agentKeys.enrolledKey('rc-pre');
        ok('M2c stored pre-stamp ballot is now a verified record-alg stamp with signature alias',
            recPre && recPre.alg === 'ed25519' && recPre.kid === recordAlg.keyId(pemPre)
            && typeof recPre.sig === 'string' && recPre.sig.length > 0 && recPre.signature === recPre.sig
            && recPre.ts === tsPre && recPre.outcome === 'yes' && recPre.verified === true
            && recordAlg.verifySealed({ record: recPre, body: payload('rc-mix', 'rc-pre', 'yes', tsPre), pem: pemPre }).ok === true,
            JSON.stringify(recPre));

        const t0 = Date.now();
        const rString = await withEnvAsync('VANT_ALG_LEGACY_UNTIL', PAST, () => consensus.recastLegacyBallot('rc-mix', 'rc-string'));
        const t1 = Date.now();
        ok('M2d re-cast string ballot stamps it at migration time with the enrolled kid',
            rString && rString.recast === true && rString.fromShape === 'string' && rString.outcome === 'yes'
            && rString.ts >= t0 && rString.ts <= t1 && rString.alg === 'ed25519'
            && rString.kid === recordAlg.keyId(kpString.publicKey) && rString.verified === true,
            JSON.stringify(rString));

        const recString = consensus.exportTopic('rc-mix').votes['rc-string'];
        const pemString = agentKeys.enrolledKey('rc-string');
        ok('M2e stored string ballot is an object record that verifies against the enrolled key',
            recString && typeof recString === 'object' && recString.outcome === 'yes'
            && recString.alg === 'ed25519' && recString.kid === recordAlg.keyId(pemString)
            && recordAlg.verifySealed({ record: recString, body: payload('rc-mix', 'rc-string', 'yes', recString.ts), pem: pemString }).ok === true,
            JSON.stringify(recString));

        const tallyAfter = withEnv('VANT_ALG_LEGACY_UNTIL', PAST, () => consensus.tally('rc-mix'));
        const verifyAfter = withEnv('VANT_ALG_LEGACY_UNTIL', PAST, () => consensus.verify('rc-mix'));
        ok('M3a tally and verify pass after both ballots are re-cast',
            tallyAfter.totalVotes === 3 && tallyAfter.legacyRefused === 0
            && verifyAfter.valid === true && verifyAfter.legacyRefused === 0,
            JSON.stringify({ totalVotes: tallyAfter.totalVotes, legacyRefused: tallyAfter.legacyRefused, verify: verifyAfter }));

        ok('M3b inventory is empty for the migrated topic and a recast event named the stamp (no signature leaked)',
            consensus.legacyBallots().filter((r) => r.topic === 'rc-mix').length === 0
            && events.length === 2
            && events[0].topic === 'rc-mix' && events[0].agentId === 'rc-pre' && events[0].alg === 'ed25519'
            && !Object.prototype.hasOwnProperty.call(events[0], 'sig') && !Object.prototype.hasOwnProperty.call(events[0], 'signature'),
            JSON.stringify(events));
        event.off('vote:recast', listener);

        let ledgerRows = [];
        try { ledgerRows = (audit.getLedger() || {}).entries || []; } catch (e) { ledgerRows = []; }
        const auditRow = ledgerRows.find((e) => e && e.action === 'consensus_recast' && e.data && e.data.topic === 'rc-mix' && e.data.agentId === 'rc-pre');
        ok('M3c audit chain records the re-cast with fromShape/alg/kid and no signature',
            !!auditRow && auditRow.data.fromShape === 'pre-stamp' && auditRow.data.alg === 'ed25519'
            && auditRow.data.kid === recordAlg.keyId(pemPre) && auditRow.data.ts === tsPre
            && !Object.prototype.hasOwnProperty.call(auditRow.data, 'signature') && !Object.prototype.hasOwnProperty.call(auditRow.data, 'sig'),
            JSON.stringify(auditRow));
    }

    // ---- M4: fresh-process hydrate and fresh-peer merge --------------
    {
        const childBrain = 'rc-child-' + process.pid.toString(36) + '-' + Date.now().toString(36);
        const snap = consensus.exportTopic('rc-mix');
        const script = [
            "const path = require('path');",
            "const ROOT = process.cwd();",
            "require(path.join(ROOT, 'tests', 'scratch-brain')).scratchBrain(process.env.RC_CHILD_BRAIN);",
            "require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true });",
            "const agentKeys = require(path.join(ROOT, 'lib', 'agent-keys'));",
            "agentKeys.enroll('rc-pre', process.env.RC_PEM_PRE);",
            "agentKeys.enroll('rc-string', process.env.RC_PEM_STRING);",
            "const consensus = require(path.join(ROOT, 'lib', 'consensus'));",
            "const snap = JSON.parse(process.env.RC_SNAP);",
            "const merged = consensus.mergeTopic(snap);",
            "const led = consensus.get(snap.topic);",
            "const v = consensus.verify(snap.topic);",
            "console.log(JSON.stringify({ merged, votes: led && led.votes, verify: v }));"
        ].join('\n');
        const out = await runNode(script, {
            env: childEnv({
                VANT_ALG_LEGACY_UNTIL: PAST,
                RC_CHILD_BRAIN: childBrain,
                RC_SNAP: JSON.stringify(snap),
                RC_PEM_PRE: agentKeys.enrolledKey('rc-pre'),
                RC_PEM_STRING: agentKeys.enrolledKey('rc-string')
            }),
            timeoutMs: 30000
        });
        const parsed = parseJsonOutput(out);
        ok('M4a fresh-process hydrate of the persisted brain verifies the re-cast ledger',
            parsed && parsed.votes && parsed.votes['rc-pre'] && parsed.votes['rc-pre'].alg === 'ed25519'
            && parsed.votes['rc-string'] && parsed.votes['rc-string'].alg === 'ed25519'
            && parsed.verify && parsed.verify.valid === true,
            JSON.stringify(parsed && { verify: parsed.verify, votes: parsed.votes }));

        // Fresh process against the SAME scratch brain (no snapshot).
        const loadScript = [
            "const path = require('path');",
            "const ROOT = process.cwd();",
            "require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true });",
            "const agentKeys = require(path.join(ROOT, 'lib', 'agent-keys'));",
            "agentKeys.enroll('rc-pre', process.env.RC_PEM_PRE);",
            "agentKeys.enroll('rc-string', process.env.RC_PEM_STRING);",
            "const consensus = require(path.join(ROOT, 'lib', 'consensus'));",
            "const led = consensus.get('rc-mix');",
            "const v = consensus.verify('rc-mix');",
            "console.log(JSON.stringify({ count: led && Object.keys(led.votes).length, verify: v }));"
        ].join('\n');
        const loadOut = await runNode(loadScript, {
            env: childEnv({
                VANT_ALG_LEGACY_UNTIL: PAST,
                RC_PEM_PRE: agentKeys.enrolledKey('rc-pre'),
                RC_PEM_STRING: agentKeys.enrolledKey('rc-string')
            }),
            timeoutMs: 30000
        });
        const loaded = parseJsonOutput(loadOut);
        ok('M4b the same brain hydrates the 3 stamped ballots after restart and verify() is valid',
            loaded && loaded.count === 3 && loaded.verify && loaded.verify.valid === true,
            JSON.stringify(loaded));
    }

    // ---- M5: refusals never mutate the ledger ------------------------
    {
        const kpOther = agentKeys.ensure('rc-other');
        const kpMismatchLocal = agentKeys.ensure('rc-mismatch'); // local B, enrolled key will be A
        // No enrolled key for rc-unenrolled; adopted as a pre-stamp ballot in the open window.
        const tsUnrolled = Date.now() - 3000;
        // rc-nolocal: enrolled with kpOther, local signing key absent; signature from kpOther verifies.
        agentKeys.enroll('rc-nolocal', kpOther.publicKey);
        const tsNoLocal = Date.now() - 2000;
        const sigNoLocal = agentKeys.sign('rc-other', payload('rc-refuse', 'rc-nolocal', 'no', tsNoLocal));
        withEnv('VANT_ALG_LEGACY_UNTIL', FUTURE, () => {
            consensus.mergeTopic(wireSnapshot('rc-refuse', {
                'rc-unenrolled': { outcome: 'yes', signature: 'bGVnYWN5', ts: tsUnrolled },
                'rc-nolocal': { outcome: 'no', signature: sigNoLocal, ts: tsNoLocal },
                'rc-mismatch': 'yes'
            }));
        });
        // Pin rc-mismatch to a DIFFERENT key than its local keypair.
        agentKeys.enroll('rc-mismatch', kpOther.publicKey);
        // Stamp one ballot so an already-stamped target exists in this topic too.
        enroll('rc-refuse-stamped');
        const tsS2 = Date.now();
        const sealed2 = recordAlg.seal('rc-refuse-stamped', payload('rc-refuse', 'rc-refuse-stamped', 'yes', tsS2));
        consensus.mergeTopic(wireSnapshot('rc-refuse', {
            'rc-refuse-stamped': { outcome: 'yes', signature: sealed2.sig, alg: sealed2.alg, kid: sealed2.kid, sig: sealed2.sig, ts: tsS2 }
        }), { allowLegacy: false });

        const rawBefore = JSON.stringify(consensus.exportTopic('rc-refuse'));
        const unknownTopic = await consensus.recastLegacyBallot('rc-no-topic', 'rc-pre');
        const unknownAgent = await consensus.recastLegacyBallot('rc-refuse', 'rc-ghost');
        const noEnroll = await consensus.recastLegacyBallot('rc-refuse', 'rc-unenrolled');
        const noLocal = await consensus.recastLegacyBallot('rc-refuse', 'rc-nolocal');
        const mismatch = await consensus.recastLegacyBallot('rc-refuse', 'rc-mismatch');
        const stamped = await consensus.recastLegacyBallot('rc-refuse', 'rc-refuse-stamped');
        const rawAfter = JSON.stringify(consensus.exportTopic('rc-refuse'));
        ok('M5a unknown topic is E_NOT_FOUND', unknownTopic && unknownTopic.recast === false && unknownTopic.code === 'E_NOT_FOUND', JSON.stringify(unknownTopic));
        ok('M5b unknown agent is E_NOT_FOUND', unknownAgent && unknownAgent.recast === false && unknownAgent.code === 'E_NOT_FOUND', JSON.stringify(unknownAgent));
        ok('M5c agent with no enrolled key is E_ALG_NO_KEY', noEnroll && noEnroll.recast === false && noEnroll.code === 'E_ALG_NO_KEY', JSON.stringify(noEnroll));
        ok('M5d enrolled agent with no local signing key is E_ALG_NO_KEY (no key is minted)',
            noLocal && noLocal.recast === false && noLocal.code === 'E_ALG_NO_KEY' && agentKeys.getKeyPair('rc-nolocal') === null,
            JSON.stringify({ noLocal, local: !!agentKeys.getKeyPair('rc-nolocal') }));
        ok('M5e local key that differs from the enrolled key is E_ALG_KID_MISMATCH',
            mismatch && mismatch.recast === false && mismatch.code === 'E_ALG_KID_MISMATCH' && !!kpMismatchLocal,
            JSON.stringify(mismatch));
        ok('M5f an already-stamped ballot is refused with CONFLICT',
            stamped && stamped.recast === false && stamped.code === 'CONFLICT', JSON.stringify(stamped));
        ok('M5g every refusal left the ledger byte-identical', rawBefore === rawAfter, 'ledger changed');

        const batch = await consensus.recastLegacyBallots({ topic: 'rc-refuse' });
        const batchCodes = batch.results.map((r) => r.code).sort();
        ok('M6 filtered batch reports scanned 3, recasted 0, failed 3 with per-ballot reasons',
            batch.scanned === 3 && batch.recasted === 0 && batch.failed === 3
            && batch.results.length === 3
            && batch.results.every((r) => r.recast === false)
            && batchCodes.join(',') === 'E_ALG_KID_MISMATCH,E_ALG_NO_KEY,E_ALG_NO_KEY',
            JSON.stringify(batch));
        ok('M6b filtered batch also left the ledger byte-identical', rawBefore === JSON.stringify(consensus.exportTopic('rc-refuse')));
    }

    // ---- M7: CLI legacy/recast --------------------------------------
    {
        const kpA = enroll('rc-cli-a');
        const kpB = enroll('rc-cli-b');
        const tsA = Date.now() - 2000;
        const tsB = Date.now() - 1000;
        const sigA = agentKeys.sign('rc-cli-a', payload('rc-cli', 'rc-cli-a', 'yes', tsA));
        const sigB = agentKeys.sign('rc-cli-b', payload('rc-cli', 'rc-cli-b', 'no', tsB));
        withEnv('VANT_ALG_LEGACY_UNTIL', FUTURE, () => {
            consensus.mergeTopic(wireSnapshot('rc-cli', {
                'rc-cli-a': { outcome: 'yes', signature: sigA, ts: tsA },
                'rc-cli-b': { outcome: 'no', signature: sigB, ts: tsB }
            }));
        });

        const legacyOut = await runBin(path.join(ROOT, 'bin', 'consensus.js'), ['legacy', '--json'], { env: cliEnv(), timeoutMs: 30000 });
        const legacyList = parseJsonOutput(legacyOut);
        const cliRows = legacyList.filter((r) => r.topic === 'rc-cli');
        ok('M7a CLI legacy --json lists the two pre-stamp ballots with window closed',
            cliRows.length === 2 && cliRows[0].agentId === 'rc-cli-a' && cliRows[0].shape === 'pre-stamp'
            && cliRows[1].agentId === 'rc-cli-b' && cliRows.every((r) => r.legacyWindowOpen === false),
            JSON.stringify(cliRows));

        const recastAOut = await runBin(path.join(ROOT, 'bin', 'consensus.js'), ['recast', 'rc-cli', 'rc-cli-a', '--json'], { env: cliEnv(), timeoutMs: 30000 });
        const recastA = parseJsonOutput(recastAOut);
        ok('M7b CLI recast succeeds for one ballot and prints JSON with stamp and preserved ts',
            recastA && recastA.recast === true && recastA.topic === 'rc-cli' && recastA.agentId === 'rc-cli-a'
            && recastA.alg === 'ed25519' && recastA.kid === recordAlg.keyId(kpA.publicKey)
            && recastA.ts === tsA && recastA.outcome === 'yes',
            JSON.stringify(recastA));

        const recastBOut = await runBin(path.join(ROOT, 'bin', 'consensus.js'), ['recast', 'rc-cli', 'rc-cli-b', '--json'], { env: cliEnv(), timeoutMs: 30000 });
        const recastB = parseJsonOutput(recastBOut);
        ok('M7c CLI recast succeeds for the second ballot with its distinct kid and outcome',
            recastB && recastB.recast === true && recastB.agentId === 'rc-cli-b'
            && recastB.alg === 'ed25519' && recastB.kid === recordAlg.keyId(kpB.publicKey)
            && recastB.ts === tsB && recastB.outcome === 'no',
            JSON.stringify(recastB));

        let againErr = null;
        try {
            await runBin(path.join(ROOT, 'bin', 'consensus.js'), ['recast', 'rc-cli', 'rc-cli-a', '--json'], { env: cliEnv(), timeoutMs: 30000 });
        } catch (e) { againErr = e; }
        let againJson = null;
        try { againJson = parseJsonOutput(againErr && againErr.stdout); } catch (e) { againJson = null; }
        ok('M7d CLI recasting an already-stamped ballot exits 1 with JSON CONFLICT',
            againErr && againErr.code === 1 && againJson && againJson.recast === false && againJson.code === 'CONFLICT',
            JSON.stringify({ code: againErr && againErr.code, json: againJson, err: againErr && againErr.message }));

        const afterOut = await runBin(path.join(ROOT, 'bin', 'consensus.js'), ['legacy', '--json'], { env: cliEnv(), timeoutMs: 30000 });
        const afterList = parseJsonOutput(afterOut);
        ok('M7e CLI legacy no longer lists rc-cli after both ballots are re-cast',
            !afterList.some((r) => r.topic === 'rc-cli'), JSON.stringify(afterList.filter((r) => r.topic === 'rc-cli')));

        let usageErr = null;
        try {
            await runBin(path.join(ROOT, 'bin', 'consensus.js'), ['recast'], { env: cliEnv(), timeoutMs: 30000 });
        } catch (e) { usageErr = e; }
        let bogusFlagErr = null;
        try {
            await runBin(path.join(ROOT, 'bin', 'consensus.js'), ['legacy', '--bogus'], { env: cliEnv(), timeoutMs: 30000 });
        } catch (e) { bogusFlagErr = e; }
        ok('M7f CLI usage errors (missing args, unknown flag) exit 2',
            usageErr && usageErr.code === 2 && bogusFlagErr && bogusFlagErr.code === 2,
            JSON.stringify({ usage: usageErr && usageErr.code, bogus: bogusFlagErr && bogusFlagErr.code }));

        let allErr = null;
        try {
            await runBin(path.join(ROOT, 'bin', 'consensus.js'), ['recast', '--all', '--json'], { env: cliEnv(), timeoutMs: 30000 });
        } catch (e) { allErr = e; }
        let allJson = null;
        try { allJson = parseJsonOutput(allErr && allErr.stdout); } catch (e) { allJson = null; }
        ok('M7g CLI recast --all reports only the remaining refused legacy ballots (rc-refuse x3) and exits 1',
            allErr && allErr.code === 1 && allJson && allJson.scanned === 3 && allJson.recasted === 0 && allJson.failed === 3,
            JSON.stringify({ code: allErr && allErr.code, json: allJson }));
    }

    await sleep(10);
    console.log('\n  ' + passed + ' passed, ' + failed + ' failed\n');
    process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error('suite error:', e && e.stack ? e.stack : e); process.exit(1); });
