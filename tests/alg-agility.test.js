#!/usr/bin/env node
/**
 * Record algorithms: an id on every record, dispatch on verify, fail closed
 * (lib/record-alg.js — vant#595, vant#578)
 *
 * THE DEFECT, measured on the pre-fix tree:
 *
 *   every signed record (crew envelope, traveler landing, team roster) named
 *   its KEY but not its ALGORITHM. The verifier had to assume ed25519, so an
 *   unknown algorithm, a stripped stamp or a downgrade could not even be
 *   expressed - let alone refused - and any future migration would have to
 *   invalidate every historical record at once.
 *
 * THE LAW these pins hold:
 *   - a record carries `alg` and `kid`, and the signature covers both, so
 *     neither can be edited or stripped without failing verification;
 *   - the verifier dispatches on `alg`; unknown -> `E_ALG_UNKNOWN` (nothing is
 *     verified), unsupported -> `E_ALG_UNAVAILABLE`, deprecated -> accepted
 *     only inside the transition window;
 *   - a record with NO `alg` (written before this change) verifies only
 *     inside the documented legacy window, and an unparseable window date
 *     CLOSES it;
 *   - `ml-dsa-65` (vant#578) is a registered id with no provider in this
 *     build: a record claiming it is refused, never checked as ed25519. The
 *     hybrid id verifies only when BOTH halves verify.
 *
 * Run: node tests/alg-agility.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const scratch = require('./scratch-brain').scratchBrain('alg-agil-' + Date.now().toString(36));

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const hash = require(path.join(ROOT, 'lib', 'hash'));
const agentKeys = require(path.join(ROOT, 'lib', 'agent-keys'));
const alg = require(path.join(ROOT, 'lib', 'record-alg'));
const teamSnapshot = require(path.join(ROOT, 'lib', 'team-snapshot'));
const T = require(path.join(ROOT, 'lib', 'traveler'));

let passed = 0;
let failed = 0;
function ok(name, cond, detail) {
    if (cond) { passed++; console.log('  \u2713 ' + name); }
    else { failed++; console.log('  \u2717 ' + name + (detail ? ': ' + String(detail).slice(0, 300) : '')); }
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

function throwsCode(fn, code) {
    try { fn(); } catch (e) { return e && e.code === code ? e.code : 'wrong:' + (e && e.code); }
    return 'no-throw';
}

const BODY = { kind: 'vant-test-record', topic: 'agility', seq: 1 };
const PAST = '2020-01-01';
const FUTURE = '2099-12-31';

console.log('\n\u{1F511} RECORD ALGORITHM AGILITY\n');

// ---------------------------------------------------------------- A1 ---
{
    const reg = alg.describe();
    const byId = {};
    for (const r of reg) byId[r.id] = r;
    ok('A1 ed25519 is a current signature algorithm',
        byId.ed25519 && byId.ed25519.kind === 'signature' && byId.ed25519.status === 'current');
    ok('A1b ml-dsa-65 is registered but unsupported (no provider in this build)',
        byId['ml-dsa-65'] && byId['ml-dsa-65'].status === 'unsupported');
    ok('A1c the hybrid id is unsupported until its second half has a provider',
        byId['ed25519+ml-dsa-65'] && byId['ed25519+ml-dsa-65'].status === 'unsupported');
    ok('A1d hs256 and aes-256-gcm are registered with their kind',
        byId.hs256 && byId.hs256.kind === 'mac' && byId['aes-256-gcm'] && byId['aes-256-gcm'].kind === 'aead');
    ok('A1e an unknown id has no status but is named unknown', alg.statusOf('rsa-2048') === 'unknown');
}

// ---------------------------------------------------------------- A2 ---
{
    const sealed = alg.seal('alg-a', BODY);
    const pem = agentKeys.publicKeyFor('alg-a');
    ok('A2 seal() names the algorithm and the key id', sealed.alg === 'ed25519' && sealed.kid === alg.keyId(pem),
        JSON.stringify({ alg: sealed.alg, kid: sealed.kid }));
    ok('A2b the key id is a digest, not key material', /^sha256:[0-9a-f]{16}$/.test(sealed.kid), sealed.kid);
    const v = alg.verifySealed({ record: sealed, body: BODY, pem });
    ok('A2c a sealed record verifies', v.ok === true && v.alg === 'ed25519' && v.legacy === false, JSON.stringify(v));
    const tampered = alg.verifySealed({ record: sealed, body: Object.assign({}, BODY, { seq: 2 }), pem });
    ok('A2d a tampered body fails verification', tampered.ok === false && tampered.reason === 'bad-signature');
    const swapped = alg.verifySealed({ record: Object.assign({}, sealed, { kid: 'sha256:0000000000000000' }), body: BODY, pem });
    ok('A2e the signature covers `kid`: a swapped kid fails verification',
        swapped.ok === false && swapped.reason === 'bad-kid', JSON.stringify(swapped));
    const downgraded = alg.verifySealed({ record: Object.assign({}, sealed, { alg: undefined }), body: BODY, pem });
    ok('A2f the signature covers `alg`: stripping it is a tamper, not a legacy pass',
        downgraded.ok === false && downgraded.reason === 'bad-signature', JSON.stringify(downgraded));
}

// ---------------------------------------------------------------- A3 ---
{
    const sealed = alg.seal('alg-a', BODY);
    const otherPem = agentKeys.ensure('alg-b').publicKey;
    const v = alg.verifySealed({ record: sealed, body: BODY, pem: otherPem });
    ok('A3 a record checked against the WRONG pinned key refuses with E_ALG_KID_MISMATCH',
        v.ok === false && v.code === 'E_ALG_KID_MISMATCH', JSON.stringify(v));
    ok('A3b a record with no key refuses before any crypto runs',
        alg.verifySealed({ record: sealed, body: BODY, pem: null }).code === 'E_ALG_NO_KEY');
}

// ---------------------------------------------------------------- A4 ---
{
    const sealed = alg.seal('alg-a', BODY);
    const pem = agentKeys.publicKeyFor('alg-a');
    const forged = Object.assign({}, sealed, { alg: 'rsa-2048-sha256' });
    const v = alg.verifySealed({ record: forged, body: BODY, pem });
    ok('A4 an unknown algorithm is refused typed, never checked as ed25519',
        v.ok === false && v.code === 'E_ALG_UNKNOWN' && v.reason === 'unknown-alg', JSON.stringify(v));
    ok('A4b sealing with an unknown algorithm is refused',
        throwsCode(() => alg.seal('alg-a', BODY, { alg: 'rsa-2048-sha256' }), 'E_ALG_UNKNOWN') === 'E_ALG_UNKNOWN');
    ok('A4c sealing with ml-dsa-65 (no provider) is refused, not silently ed25519',
        throwsCode(() => alg.seal('alg-a', BODY, { alg: 'ml-dsa-65' }), 'E_ALG_UNAVAILABLE') === 'E_ALG_UNAVAILABLE');
    const mac = alg.verifySealed({ record: Object.assign({}, sealed, { alg: 'hs256' }), body: BODY, pem });
    ok('A4d a MAC id on a signature record is refused as a kind mismatch', mac.code === 'E_ALG_KIND', JSON.stringify(mac));
}

// ---------------------------------------------------------------- A5 ---
{
    const pem = agentKeys.publicKeyFor('alg-a');
    // A row written before the stamp existed: a plain agent-keys signature.
    const legacySig = agentKeys.sign('alg-a', BODY);
    const legacy = { sig: legacySig };
    withEnv('VANT_ALG_LEGACY_UNTIL', FUTURE, () => {
        const v = alg.verifySealed({ record: legacy, body: BODY, pem });
        ok('A5 a record with no `alg` verifies inside the legacy window, and says so',
            v.ok === true && v.legacy === true && v.alg === null, JSON.stringify(v));
    });
    withEnv('VANT_ALG_LEGACY_UNTIL', PAST, () => {
        const v = alg.verifySealed({ record: legacy, body: BODY, pem });
        ok('A5b after the window closes the same record refuses E_ALG_REQUIRED',
            v.ok === false && v.code === 'E_ALG_REQUIRED', JSON.stringify(v));
    });
    withEnv('VANT_ALG_LEGACY_UNTIL', 'not-a-date', () => {
        const v = alg.verifySealed({ record: legacy, body: BODY, pem });
        ok('A5c an unparseable window date CLOSES the window (a typo cannot reopen the past)',
            v.ok === false && v.code === 'E_ALG_REQUIRED', JSON.stringify(v));
    });
    withEnv('VANT_ALG_LEGACY_UNTIL', FUTURE, () => {
        const v = alg.verifySealed({ record: legacy, body: BODY, pem, allowLegacy: false });
        ok('A5d a caller can refuse the legacy path outright (allowLegacy:false)',
            v.ok === false && v.code === 'E_ALG_REQUIRED');
    });
    const w = alg.legacyWindow();
    ok('A5e the default window is documented and open today',
        w.default === true && w.until === alg.DEFAULT_LEGACY_UNTIL && w.open === true, JSON.stringify(w));
}

// ---------------------------------------------------------------- A6 ---
{
    const pem = agentKeys.publicKeyFor('alg-a');
    ok('A6 deprecating a known id succeeds and an unknown one refuses', alg.deprecate('ed25519') === true && alg.deprecate('nope') === false);
    try {
        withEnv('VANT_ALG_LEGACY_UNTIL', FUTURE, () => {
            const sealed = alg.seal('alg-a', BODY);
            ok('A6b a deprecated id still VERIFIES inside the transition window',
                alg.verifySealed({ record: sealed, body: BODY, pem }).ok === true);
            withEnv('VANT_ALG_LEGACY_UNTIL', PAST, () => {
                const v = alg.verifySealed({ record: sealed, body: BODY, pem });
                ok('A6c after the window a deprecated id refuses E_ALG_DEPRECATED',
                    v.ok === false && v.code === 'E_ALG_DEPRECATED', JSON.stringify(v));
                ok('A6d and it is never minted after the window',
                    throwsCode(() => alg.seal('alg-a', BODY), 'E_ALG_DEPRECATED') === 'E_ALG_DEPRECATED');
            });
        });
    } finally { alg.undeprecate('ed25519'); }
}

// ---------------------------------------------------------------- A7 ---
{
    agentKeys.ensure('roster-host');
    const rec = teamSnapshot.build({ team: 'crew-a', members: ['roster-host', 'roster-peer'], generation: 1, signer: 'roster-host' });
    ok('A7 a team roster carries alg + kid', !!rec && rec.alg === 'ed25519' && /^sha256:/.test(rec.kid), rec && JSON.stringify({ alg: rec.alg, kid: rec.kid }));
    agentKeys.enroll('roster-host', agentKeys.publicKeyFor('roster-host'));
    const v = teamSnapshot.verify(rec, { signer: 'roster-host' });
    ok('A7b the stamped roster verifies', v.ok === true, JSON.stringify(v));
    const downgraded = teamSnapshot.verify(Object.assign({}, rec, { alg: 'rsa-2048' }), { signer: 'roster-host' });
    ok('A7c a roster with an unknown algorithm is refused, not checked as ed25519',
        downgraded.ok === false && downgraded.reason === 'unknown-alg', JSON.stringify(downgraded));
    const stripped = teamSnapshot.verify(Object.assign({}, rec, { alg: undefined }), { signer: 'roster-host' });
    ok('A7d a roster whose stamp was stripped after signing is refused as a tamper',
        stripped.ok === false && stripped.reason === 'bad-signature', JSON.stringify(stripped));
    withEnv('VANT_ALG_LEGACY_UNTIL', PAST, () => {
        const refusal = teamSnapshot.verify(Object.assign({}, rec, { alg: undefined }), { signer: 'roster-host' });
        ok('A7e once the legacy window is closed, a record with no stamp cannot even reach the signature check',
            refusal.ok === false, JSON.stringify(refusal));
    });
}

// ---------------------------------------------------------------- A8 ---
{
    const t = T.mint({ from: 'station-a', slots: { title: 'agility' }, now: 1765000000000, signer: 'station-a' });
    const row = t.steps[0];
    ok('A8 a traveler landing row carries alg + kid', row.alg === 'ed25519' && /^sha256:/.test(row.kid),
        JSON.stringify({ alg: row.alg, kid: row.kid }));
    agentKeys.enroll('station-a', agentKeys.publicKeyFor('station-a'));
    ok('A8b the stamped landing verifies', T.verifyLandings(t).ok === true, JSON.stringify(T.verifyLandings(t)));
    const downgraded = JSON.parse(JSON.stringify(t));
    downgraded.steps[0].alg = 'rsa-2048';
    const verdict = T.verifyLandings(downgraded);
    ok('A8c a landing row with an unknown algorithm is not credited (fail closed)',
        verdict.ok === false && JSON.stringify(verdict.badSignature) === '[1]', JSON.stringify(verdict));
}

// ---------------------------------------------------------------- A9 ---
{
    // Every direct agent-keys sign/verify call site must route through
    // record-alg. The two exceptions are named, dated and owned; a NEW site
    // fails this pin, and a stale exception fails it too.
    const PENDING = {
        'lib/consensus.js': 'ballot signing is owned by the resync lane this round (#533); the alg stamp lands with its visit',
        'lib/agora-sync.js': 'agora vote signing is owned by the resync lane this round (#533); the alg stamp lands with its visit'
    };
    const direct = /require\('\.\/agent-keys'\)\.(?:sign|verify)\(|agentKeys\.(?:sign|verify)\(/;
    const found = [];
    for (const name of fs.readdirSync(path.join(ROOT, 'lib'))) {
        if (!name.endsWith('.js')) continue;
        const rel = 'lib/' + name;
        // record-alg IS the routing layer: its own calls are the dispatch.
        if (rel === 'lib/record-alg.js') continue;
        const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        if (direct.test(src)) found.push(rel);
    }
    const unexpected = found.filter((f) => !PENDING[f]);
    const stale = Object.keys(PENDING).filter((f) => found.indexOf(f) === -1);
    ok('A9 no lib module signs or verifies directly outside the named pending set',
        unexpected.length === 0, JSON.stringify(unexpected));
    ok('A9b no pending entry is stale (a converted module leaves the list)',
        stale.length === 0, JSON.stringify(stale));
    const routed = ['lib/crew-bus.js', 'lib/traveler.js', 'lib/team-snapshot.js', 'lib/round-manifest.js'].filter((rel) =>
        fs.readFileSync(path.join(ROOT, rel), 'utf8').includes("require('./record-alg')"));
    ok('A9c the four converted producers actually reference record-alg', routed.length === 4, JSON.stringify(routed));
}

// --------------------------------------------------------------- A12 ---
// Round manifests (vant#533) take the same stamp. Before this block the rows
// were signed by lib/agent-keys directly, so the last named pending sat here.
{
    const manifests = require(path.join(ROOT, 'lib', 'round-manifest'));
    const topic = 'alg-manifest-' + Date.now().toString(36);
    agentKeys.ensure('alg-a');
    agentKeys.enroll('alg-a', agentKeys.publicKeyFor('alg-a'));

    const out = manifests.mint(topic, {
        node: 'alg-a', round: 1, prev: null, digest: manifests.digestOf({ topic, round: 1 })
    });
    ok('A12 a round manifest carries alg + kid',
        !out.error && out.manifest.alg === 'ed25519' && /^sha256:[0-9a-f]{16}$/.test(out.manifest.kid),
        JSON.stringify(out.error || { alg: out.manifest && out.manifest.alg, kid: out.manifest && out.manifest.kid }));
    ok('A12b the stamped manifest verifies', manifests.verify(out.manifest) === 'valid', manifests.verify(out.manifest));

    const stripped = Object.assign({}, out.manifest, { alg: undefined, kid: undefined });
    ok('A12c a manifest whose stamp was stripped after signing is refused as a tamper',
        manifests.verify(stripped) === 'invalid', manifests.verify(stripped));
    const downgraded = Object.assign({}, out.manifest, { alg: 'rsa-2048-sha256' });
    ok('A12d a manifest naming an unknown algorithm is refused, never checked as ed25519',
        manifests.verify(downgraded) === 'invalid', manifests.verify(downgraded));
    const swappedKid = Object.assign({}, out.manifest, { kid: 'sha256:0000000000000000' });
    ok('A12e a manifest with a swapped kid is refused',
        manifests.verify(swappedKid) === 'invalid', manifests.verify(swappedKid));

    // A row written before the stamp existed: the signature is over the body
    // with no alg/kid, exactly what lib/agent-keys signed.
    const legacyBody = {
        kind: manifests.KIND, topic, round: 2, prev: out.manifest.digest,
        digest: manifests.digestOf({ topic, round: 2 }), ts: Date.now(), node: 'alg-a'
    };
    const legacy = Object.assign({}, legacyBody, { signature: agentKeys.sign('alg-a', legacyBody) });
    withEnv('VANT_ALG_LEGACY_UNTIL', FUTURE, () => {
        ok('A12f an unstamped manifest still verifies inside the legacy window',
            manifests.verify(legacy) === 'valid', manifests.verify(legacy));
    });
    withEnv('VANT_ALG_LEGACY_UNTIL', PAST, () => {
        ok('A12g once the window closes the unstamped manifest is refused',
            manifests.verify(legacy) === 'invalid', manifests.verify(legacy));
    });
}

// ---------------------------------------------------------------- A10 ---
{
    const body = { kind: 'vant-test-record', pq: true };
    const pem = agentKeys.publicKeyFor('alg-a');
    ok('A10 the hybrid id is unsupported with no provider', alg.statusOf('ed25519+ml-dsa-65') === 'unsupported');
    ok('A10b sealing a hybrid record without a provider refuses E_ALG_UNAVAILABLE',
        throwsCode(() => alg.seal('alg-a', body, { alg: 'ed25519+ml-dsa-65' }), 'E_ALG_UNAVAILABLE') === 'E_ALG_UNAVAILABLE');
    const handMade = { alg: 'ed25519+ml-dsa-65', kid: alg.keyId(pem), sig: { ed25519: 'x', 'ml-dsa-65': 'y' } };
    const v = alg.verifySealed({ record: handMade, body, pem });
    ok('A10c a hybrid record is refused, never half-checked', v.ok === false && v.code === 'E_ALG_UNAVAILABLE', JSON.stringify(v));

    // A deterministic stand-in provider proves the DUAL-VERIFY path itself.
    const pqSign = (ctx) => 'pq:' + hash.sha256(hash.canonicalBytes(ctx.body));
    alg.registerAlgorithm('ml-dsa-65', {
        sign: pqSign,
        verify: (ctx) => ctx.sig === pqSign({ body: ctx.body })
    });
    try {
        ok('A10d registering a provider makes the hybrid id current', alg.statusOf('ed25519+ml-dsa-65') === 'current');
        ok('A10e hybrid signing needs the operator flag',
            throwsCode(() => alg.seal('alg-a', body, { alg: 'ed25519+ml-dsa-65' }), 'E_ALG_DISABLED') === 'E_ALG_DISABLED');
        const sealed = withEnv('VANT_ALG_HYBRID', '1', () => alg.seal('alg-a', body, { alg: 'ed25519+ml-dsa-65' }));
        ok('A10f a hybrid record carries both halves',
            sealed.alg === 'ed25519+ml-dsa-65' && typeof sealed.sig.ed25519 === 'string' && /^pq:/.test(sealed.sig['ml-dsa-65']));
        ok('A10g both halves verifying is what accepts the record',
            alg.verifySealed({ record: sealed, body, pem }).ok === true);
        const missing = Object.assign({}, sealed, { sig: { ed25519: sealed.sig.ed25519 } });
        const vMissing = alg.verifySealed({ record: missing, body, pem });
        ok('A10h a missing PQ half is refused, never accepted on ed25519 alone',
            vMissing.ok === false && vMissing.reason === 'hybrid-half-missing', JSON.stringify(vMissing));
        const forgedPq = Object.assign({}, sealed, { sig: Object.assign({}, sealed.sig, { 'ml-dsa-65': 'pq:forged' }) });
        const vForged = alg.verifySealed({ record: forgedPq, body, pem });
        ok('A10i a bad PQ half refuses even when the ed25519 half is genuine',
            vForged.ok === false && vForged.reason === 'bad-signature-pq', JSON.stringify(vForged));
    } finally {
        alg.unregisterAlgorithm('ml-dsa-65');
    }
    ok('A10j unregistering the provider returns the id to unsupported (fail closed)',
        alg.statusOf('ed25519+ml-dsa-65') === 'unsupported');
}

// ---------------------------------------------------------------- A11 ---
{
    ok('A11 no signature record type is silently unsigned by this module',
        throwsCode(() => alg.seal('no-such-principal-!', BODY), 'E_ALG_NO_KEY') === 'E_ALG_NO_KEY');
}

// ---------------------------------------------------------------- A13 ---
// (vant#773) An id that is NOT an own key of the registry must be UNKNOWN, not
// a truthy inherited value. `ALGORITHMS['__proto__']` answers Object.prototype,
// so a bare index made `statusOf` return `undefined` (outside its own
// vocabulary) and `seal` MINT a record stamped with an id no verifier accepts.
{
    const INHERITED = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf'];
    let allUnknown = true;
    let allNull = true;
    const minted = [];
    for (const id of INHERITED) {
        if (alg.statusOf(id) !== 'unknown') allUnknown = false;
        if (alg.algorithm(id) !== null) allNull = false;
        try { alg.seal('proto-probe', BODY, { alg: id }); minted.push(id); } catch (e) { /* refused is the point */ }
    }
    ok('A13a an inherited object key is an UNKNOWN algorithm id (never a status of undefined)', allUnknown);
    ok('A13b algorithm() answers null for an inherited key, never a bogus descriptor', allNull);
    ok('A13c seal() refuses an inherited-key id instead of minting an unverifiable record', minted.length === 0);
    ok('A13d deprecate() refuses an inherited key', alg.deprecate('__proto__') === false);
    const v = alg.verifySealed({ record: { alg: 'constructor', sig: 'x' }, body: BODY, pem: 'nope' });
    ok('A13e verifySealed refuses an inherited-key id (fail closed)', v.ok === false);
}

console.log('\n  ' + passed + ' passed, ' + failed + ' failed\n');
process.exitCode = failed ? 1 : 0;
