#!/usr/bin/env node
/**
 * Cryptography inventory drift pins (vant#669)
 *
 * `docs/security/crypto-export.md` states parameter values and an export
 * posture. A statement about crypto is only worth reading if it cannot drift
 * away from the code, so this suite reads the cited modules and refuses when a
 * stated value is no longer there.
 *
 *   C1   every `lib/...js:NNN` path cited by the page exists
 *   C2   AES-256-GCM is the only message cipher (encrypt and decrypt)
 *   C3   the WRITE KDF is scrypt with the tested floor, a legacy record keeps
 *        its PBKDF2-SHA-256 100,000 read path, and the page says both
 *        (vant#598 - the old pin graded the pre-fix PBKDF2 write path)
 *   C4   salt 16 bytes and random per message
 *   C5   nonce 12 bytes modern, 16 bytes legacy
 *   C6   the pinned-salt nonce budget is 1,048,576 (1 << 20)
 *   C7   the password hash is PBKDF2 with a 64-byte output
 *   C8   token signing is HMAC-SHA-256 over the base64 payload, clamp 1s to 7d
 *   C9   RSA floor 2048 bits, OAEP with SHA-256
 *   C10  Ed25519 is the signature algorithm, private key file mode 0600
 *   C11  one sha256 surface (lib/hash) and CRC32 from zlib
 *   C12  the three HMAC call sites named by the page keep their call shape
 *   C13  the audit head MAC argument order named as a defect is still present
 *        (a fix must update the page, which this pin forces)
 *   C14  the audit secret floor is 16 characters
 *   C15  the password-hash docstring and the code AGREE (PBKDF2-SHA256, 100k,
 *        64-byte output) - the old "says scrypt" disagreement is fixed
 *   C16  the ciphertext record keeps four fields, and field 0 NAMES the KDF
 *        and its parameters (vant#598) - except the relay wire, which asks for
 *        the frozen salt-first shape by name
 *   C17  the page names no algorithm the code does not use
 *
 * Run: node tests/crypto-inventory.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DOC_REL = 'docs/security/crypto-export.md';

const results = { passed: 0, failed: 0 };

function report(name, ok, detail) {
    if (ok) {
        results.passed++;
        console.log('  ok ' + name);
    } else {
        results.failed++;
        console.log('  FAIL ' + name + (detail === undefined ? '' : ': ' + detail));
    }
}

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const doc = read(DOC_REL);
const encrypt = read('lib/encrypt.js');
const hash = read('lib/hash.js');
const agentKeys = read('lib/agent-keys.js');
const crewBus = read('lib/crew-bus.js');
const messaging = read('lib/messaging.js');
const webhooks = read('lib/webhooks.js');
const audit = read('lib/audit.js');

console.log('\nCRYPTO INVENTORY (docs/security/crypto-export.md vs lib/)\n');

// ---------------------------------------------------------------- C1 ---
// Every path the page cites must exist. A renamed module makes the page a lie.
const cited = new Set((doc.match(/lib\/[a-z0-9/_-]+\.js/g) || []));
let missing = [];
for (const rel of cited) {
    if (!fs.existsSync(path.join(ROOT, rel))) missing.push(rel);
}
report('C1 every cited lib path exists (' + cited.size + ' cited)',
    missing.length === 0, missing.join(', '));

// ---------------------------------------------------------------- C2 ---
const gcmSites = (encrypt.match(/aes-256-gcm/g) || []).length;
report('C2 AES-256-GCM is the message cipher at encrypt and decrypt',
    gcmSites === 3
        && encrypt.includes("const _ALGORITHM = 'aes-256-gcm';")
        && encrypt.includes("const algorithm = 'aes-256-gcm';")
        && doc.includes('AES-256-GCM'),
    'sites=' + gcmSites);

// ---------------------------------------------------------------- C3 ---
report('C3 the write KDF is scrypt with the floor, and the legacy PBKDF2 record still reads',
    /name: 'scrypt'/.test(encrypt)
        && /N: 16384/.test(encrypt)
        && /LEGACY_KDF = Object.freeze\(\{ name: 'pbkdf2-sha256', iterations: 100000/.test(encrypt)
        && encrypt.includes("pbkdf2Sync(key, salt, 100000, KEY_LEN, 'sha256')")
        && encrypt.includes('const KEY_LEN = 32;')
        && doc.includes('scrypt (N=16384, r=8, p=1)')
        && doc.includes('100,000')
        && doc.includes('32 bytes'),
    'encrypt.js derivation (scrypt write path + legacy read path)');

// ---------------------------------------------------------------- C4 ---
report('C4 salt is 16 bytes and random per message',
    encrypt.includes('const SALT_LEN = 16;')
        && encrypt.includes('hasPinnedSalt ? _normalizeSalt(opts.salt) : crypto.randomBytes(SALT_LEN)')
        && doc.includes('16 bytes, random per message'),
    'salt');

// ---------------------------------------------------------------- C5 ---
report('C5 nonce is 12 bytes modern, 16 bytes legacy',
    encrypt.includes('const IV_LEN_MODERN = 12;')
        && encrypt.includes('const IV_LEN_LEGACY = 16;')
        && encrypt.includes('const iv = crypto.randomBytes(ivLen);')
        && doc.includes('12 bytes, or 16 bytes for a legacy record'),
    'iv length');

// ---------------------------------------------------------------- C6 ---
report('C6 pinned-salt nonce budget is 1,048,576',
    encrypt.includes('const NONCE_BUDGET_DEFAULT = 1 << 20;')
        && doc.includes('1,048,576'),
    'budget');

// ---------------------------------------------------------------- C7 ---
report('C7 password hash is PBKDF2 with a 64-byte output',
    encrypt.includes("pbkdf2Sync(data, salt, 100000, 64, 'sha256')")
        && doc.includes('64-byte output'),
    'hash output');

// ---------------------------------------------------------------- C8 ---
report('C8 token signing is HMAC-SHA-256 with a 1s to 7d clamp',
    encrypt.includes("crypto.createHmac('sha256', secret).update(encoded)")
        && encrypt.includes('Math.max(1000, Math.min(7 * 24 * 60 * 60 * 1000')
        && doc.includes('1000 ms to 7 days'),
    'token');

// ---------------------------------------------------------------- C9 ---
report('C9 RSA floor 2048 bits, OAEP with SHA-256',
    encrypt.includes('if (bits < 2048)')
        && encrypt.includes("oaepHash: 'sha256'")
        && encrypt.includes('RSA_PKCS1_OAEP_PADDING')
        && doc.includes('2048 bits'),
    'rsa');

// ---------------------------------------------------------------- C10 ---
report('C10 Ed25519 signatures and a 0600 private key file',
    agentKeys.includes("crypto.generateKeyPairSync('ed25519')")
        && agentKeys.includes("mode: 0o600")
        && agentKeys.includes("'vant-key-rotation'")
        && doc.includes('Ed25519'),
    'ed25519');

// ---------------------------------------------------------------- C11 ---
report('C11 one sha256 surface (lib/hash) and CRC32 from zlib',
    hash.includes("crypto.createHash('sha256')")
        && hash.includes("crypto.createHmac('sha256', secret)")
        && hash.includes('zlib.crc32(buf) >>> 0')
        && doc.includes('`lib/hash.js:56`')
        && doc.includes('CRC32'),
    'hash');

// ---------------------------------------------------------------- C12 ---
report('C12 the named HMAC call sites keep their shape',
    crewBus.includes('Encrypt.hmacSign(body, node.secret)')
        && messaging.includes("require('./encrypt').hmacSign(bytes, secret)")
        && webhooks.includes('Encrypt.hmacVerify(payload, secret, signature)'),
    'hmac call sites');

// ---------------------------------------------------------------- C13 ---
// (round 78) The page described this as a live defect. It is fixed now: the MAC
// is keyed by the secret, no swapped call remains, a legacy record is still
// accepted, and the page says all three. A change to any of them fails here.
const auditAnchorSrc = read('lib/audit-anchor.js');
const correct = audit.includes('hmacSign(JSON.stringify(payload), secret)')
    && auditAnchorSrc.includes('hmacSign(JSON.stringify(payload), secret)');
const noSwapped = !audit.includes('hmacSign(secret, JSON.stringify(payload))')
    && !auditAnchorSrc.includes('hmacSign(secret, JSON.stringify(payload))');
const legacyAccepted = audit.includes('hmacVerify(secret, body, rec.mac)')
    && auditAnchorSrc.includes('hmacVerify(secret, body, rec.mac)');
report('C13 the audit head MAC is keyed by the secret and a legacy record is still accepted',
    encrypt.includes('static hmacSign(data, key)')
        && correct && noSwapped && legacyAccepted
        && doc.includes('keyed on the public payload')
        && doc.includes('still ACCEPT a record written the old way'),
    'correct=' + correct + ' noSwapped=' + noSwapped + ' legacyAccepted=' + legacyAccepted);

// ---------------------------------------------------------------- C14 ---
report('C14 the audit head secret floor is 16 characters',
    audit.includes('s.length >= 16')
        && doc.includes('16 characters'),
    'secret floor');

// ---------------------------------------------------------------- C15 ---
report('C15 the password-hash docstring and the code now agree (PBKDF2-SHA256, 100k, 64-byte)',
    encrypt.includes('PBKDF2-SHA256, 100000 iterations, 64-byte digest')
        && encrypt.includes("pbkdf2Sync(data, salt, 100000, 64, 'sha256')")
        && !encrypt.includes('Hash data with optional salt (scrypt)'),
    'docstring');

// ---------------------------------------------------------------- C16 ---
// (vant#699) Field 0 now carries an OPTIONAL trailing `nonce-ctr-<n>` for the
// ordered lanes; the record is still four `:` fields, and the legacy relay
// wire still asks for the bare-salt shape by name. The pin reads the shape,
// not one line of it.
report('C16 the ciphertext record keeps four fields and field 0 names the KDF and its cost',
    /const field0 = wireEnvelope\s*\?\s*salt\.toString\('hex'\)\s*:/.test(encrypt)
        && encrypt.includes('_kdfHeader(salt)')
        && encrypt.includes("const result = field0 + ':' + iv.toString('hex') + ':' + authTag + ':' + encrypted")
        && encrypt.includes("const KDF_HEADER = 'vant-kdf-v2';")
        && doc.includes('four fields'),
    'record shape');

// ---------------------------------------------------------------- C17 ---
// The page lists algorithms. A name that is not in the code would be a
// statement about code that does not exist.
const claimed = ['SHA-256', 'HMAC-SHA-256', 'AES-256-GCM', 'PBKDF2', 'Ed25519', 'RSA-OAEP-SHA-256', 'CRC32'];
const absent = claimed.filter((name) => !doc.includes(name));
report('C17 every algorithm the page claims is named in the page inventory',
    absent.length === 0, absent.join(', '));

// ------------------------------------------------------------- summary ---
const total = results.passed + results.failed;
console.log('\n' + (results.failed === 0 ? 'PASS' : 'FAIL') + ': ' + results.passed + '/' + total + ' pins\n');
process.exit(results.failed === 0 ? 0 : 1);
