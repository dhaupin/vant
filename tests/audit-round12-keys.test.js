#!/usr/bin/env node
/**
 * Audit Round 12 — the key-material pass (lib/scope.js + lib/encrypt.js).
 *
 * Every finding pin here FAILS against the pre-fix code and PASSES after it
 * (verified by `git checkout -- lib/scope.js lib/encrypt.js`).
 *
 * K1 (MEDIUM): `scope.canAccess` had no branch for the documented third
 * visibility tier. Both surviving branches returned `members.has(agentId)`,
 * so an entity that NAMED an owner and published itself (`visibility:
 * 'public'`) was invisible to every non-member. prd-agora §7.1 states the
 * rule outright — a scoped loop is "invisible to non-members, visible when
 * 'public'" — and market listings inherit it ("public listings anyone can
 * trade"), so a team's published listing could not be read or traded by the
 * very audience 'public' names. Deny-first is unchanged: every malformed
 * shape still refuses above the new branch, and the two member tiers are
 * untouched (K2/K3 are the both-ways controls).
 *
 * K5 (LOW-MEDIUM): `Encrypt.rsaVerify` was not TOTAL. A non-string signature
 * threw ERR_INVALID_ARG_TYPE and an unparseable public key threw
 * `DECODER routines::unsupported` out of the caller. The house law for a
 * verifier is explicit (hmacVerify R4-10, verifyToken R4-9, Encrypt.verify
 * #188-A1 all answer false), and this was the module's last verifier that
 * could crash on hostile input.
 *
 * K6 (LOW): the same untyped-crash class on the module's other exported
 * helpers — `hash(null)` (reached through the exported
 * `auth.hashPassword`), `sha256({})` (reached from the consensus ledger
 * builders), and the three rsa helpers with a missing key. All now refuse
 * with a coded VantError instead of a raw TypeError.
 *
 * K9 is the change-detector control: the digest, hashes and a real signature
 * still behave byte-identically, so the guards cannot be "fixed" by refusing
 * something a legitimate caller passes.
 *
 * Run: node tests/audit-round12-keys.test.js
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const scope = require(path.join(ROOT, 'lib', 'scope'));
const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));
const errors = require(path.join(ROOT, 'lib', 'error'));

const results = { passed: 0, failed: 0 };
function test(name, fn) {
    try {
        const why = fn();
        if (why === true || why === undefined) { results.passed++; console.log('  \u2713 ' + name); }
        else { results.failed++; console.log('  \u2717 ' + name + ': ' + why); }
    } catch (e) {
        results.failed++; console.log('  \u2717 ' + name + ': threw ' + e.message);
    }
}
/** assert(cond, why) — returns true or the reason it failed. */
function assert(cond, why) { if (!cond) return why || 'assertion failed'; return true; }
/** The typed-code of a throw, or 'no-throw'. */
function codeOf(fn) {
    try { fn(); return 'no-throw'; } catch (e) { return e.code || e.constructor.name; }
}

// ==================== scope: the missing 'public' tier ====================
console.log('\nscope: the third visibility tier');

test('K1a public + a team owner is visible to an outsider', () => {
    const entity = { scope: { owner: 'team:backend', visibility: 'public' } };
    return assert(scope.canAccess(entity, 'outsider') === true,
        'a published entity must be readable by a non-member (prd-agora §7.1)');
});

test('K1b public + an agent owner is visible to an outsider', () => {
    const entity = { scope: { owner: 'agent:aria', visibility: 'public' } };
    return assert(scope.canAccess(entity, 'stranger') === true,
        'owner kind must not matter once the entity is published');
});

test('K2a scope + an agent owner still admits the member', () => {
    const entity = { scope: { owner: 'agent:aria', visibility: 'scope' } };
    return assert(scope.canAccess(entity, 'aria') === true, 'the owner must still read its own entity');
});

test('K2b private + an agent owner still admits the member', () => {
    const entity = { scope: { owner: 'agent:aria', visibility: 'private' } };
    return assert(scope.canAccess(entity, 'aria') === true, 'a private entity is readable by its owner');
});

test('K3a scope still denies a non-member (no widening)', () => {
    const entity = { scope: { owner: 'team:backend', visibility: 'scope' } };
    return assert(scope.canAccess(entity, 'outsider') === false, 'scope must stay member-only');
});

test('K3b private still denies a non-member (no widening)', () => {
    const entity = { scope: { owner: 'agent:aria', visibility: 'private' } };
    return assert(scope.canAccess(entity, 'outsider') === false, 'private must stay owner-only');
});

test('K3c a malformed owner is still DENY even when it says public', () => {
    const entity = { scope: { owner: 'bogus:x', visibility: 'public' } };
    return assert(scope.canAccess(entity, 'anyone') === false, 'an unparseable owner must fail closed before the tier branch');
});

test('K3d malformed visibility is still DENY', () => {
    const entity = { scope: { owner: 'team:backend', visibility: 'everyone' } };
    return assert(scope.canAccess(entity, 'anyone') === false, 'only the three known tiers exist');
});

test('K3e unscoped entities are still public (lenient read rule)', () => {
    return assert(scope.canAccess({}, 'anyone') === true && scope.canAccess({ title: 'legacy' }, 'anyone') === true,
        'a legacy/unscoped entity must stay public');
});

// ==================== encrypt: the verifier that threw ====================
console.log('\nencrypt: verifier totality and typed refusals');

test('K5a rsaVerify answers false for an unparseable public key', () => {
    return assert(Encrypt.rsaVerify('payload', 'AAAA', 'not a pem') === false,
        'a garbage key is not a key that signed anything');
});

test('K5b rsaVerify answers false for a missing/hostile signature', () => {
    const { publicKey } = Encrypt.rsaKeyPair(2048);
    const bad = [
        Encrypt.rsaVerify('payload', undefined, publicKey),
        Encrypt.rsaVerify('payload', null, publicKey),
        Encrypt.rsaVerify('payload', 'not-base64!!', publicKey),
        Encrypt.rsaVerify('payload', 12345, publicKey)
    ];
    return assert(bad.every((v) => v === false), 'every hostile signature must answer false, got ' + JSON.stringify(bad));
});

test('K5c rsaVerify answers false for a well-formed but wrong signature', () => {
    const kp = Encrypt.rsaKeyPair(2048);
    const other = Encrypt.rsaKeyPair(2048);
    const sig = Encrypt.rsaSign('payload', other.privateKey);
    return assert(Encrypt.rsaVerify('payload', sig, kp.publicKey) === false, 'a foreign signature must not verify');
});

test('K6a rsaVerify still accepts a real signature (control)', () => {
    const kp = Encrypt.rsaKeyPair(2048);
    const sig = Encrypt.rsaSign('payload', kp.privateKey);
    return assert(Encrypt.rsaVerify('payload', sig, kp.publicKey) === true, 'a genuine signature must verify');
});

test('K7a hash(null) refuses typed instead of crashing', () => {
    return assert(codeOf(() => Encrypt.hash(null)) === 'ENCRYPT_INPUT_INVALID',
        'a non-string password must be a coded refusal, got ' + codeOf(() => Encrypt.hash(null)));
});

test('K7b sha256({}) refuses typed instead of crashing', () => {
    return assert(codeOf(() => Encrypt.sha256({ a: 1 })) === 'ENCRYPT_INPUT_INVALID',
        'an object digest input must be a coded refusal, got ' + codeOf(() => Encrypt.sha256({ a: 1 })));
});

test('K7c the rsa helpers refuse a missing key typed', () => {
    const got = [codeOf(() => Encrypt.rsaEncrypt('x', null)), codeOf(() => Encrypt.rsaSign('x', ''))];
    return assert(got.every((c) => c === 'ENCRYPT_KEY_REQUIRED'), 'expected ENCRYPT_KEY_REQUIRED, got ' + JSON.stringify(got));
});

test('K8 controls: the digest and hash surfaces are unchanged', () => {
    const h = Encrypt.hash('correct horse');
    const ok = Encrypt.verify('correct horse', h) === true
        && Encrypt.verify('wrong horse', h) === false
        && /^[0-9a-f]{64}$/.test(Encrypt.sha256('x'))
        && /^[0-9a-f]{64}$/.test(Encrypt.sha256(Buffer.from('x')))
        && Encrypt.sha256('x') === Encrypt.sha256(Buffer.from('x'));
    return assert(ok, 'hash/verify/sha256 must answer byte-identically for legitimate input');
});

test('K9 typed refusals are VantErrors, not bare Errors', () => {
    let caught = null;
    try { Encrypt.hash(null); } catch (e) { caught = e; }
    return assert(caught instanceof errors.VantError, 'the refusal must be a VantError');
});

// ==================== summary ====================
console.log('\n=== audit-round12-keys: ' + results.passed + ' passed, ' + results.failed + ' failed ===');
process.exit(results.failed === 0 ? 0 : 1);
