#!/usr/bin/env node
/**
 * Vant Key Escrow CLI (vant#629)
 *
 * At-rest encryption makes the storage key the single point of failure. These
 * two verbs are the recovery path:
 *
 *   vant key split --shares 5 --threshold 3 --out ./shares
 *       Split VANT_STORAGE_KEY (or --key-file) into 5 shares; any 3 rebuild it.
 *       Put the shares in 3+ DIFFERENT places.
 *
 *   vant key recover --share a.key --share c.key --share e.key --out key.txt
 *       Rebuild the key from a quorum. The recovery is written to the audit
 *       chain as `key:recover`; if that row cannot land, no key is released.
 *
 * The share files are mode 0600 and carry no key material on their own.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const escrow = require('../lib/key-escrow');

function usage() {
    console.log(`
Vant key escrow - recover a lost at-rest key (vant#629)

Usage:
  vant key split [--shares 5] [--threshold 3] --out <dir> [--key-file <path>]
  vant key split [--shares 5] [--threshold 3] --generate --out <dir>
  vant key recover --share <path> [--share <path> ...] [--out <path>]

Key source for split, in order: --key-file, then VANT_STORAGE_KEY.
  --generate mints a NEW random 32-byte key instead (print it once, keep it).
  recover writes the key to --out (mode 0600) or prints ENCRYPT_KEY=... 
  A below-threshold set is refused and reveals nothing.
`);
}

function parseFlags(argv) {
    const out = { _: [], share: [] };
    const wholeNumber = (flag, raw) => {
        const text = String(raw).trim();
        if (!/^\d+$/.test(text)) throw new Error(flag + ' must be a whole number between 2 and 255');
        const n = Number(text);
        if (!Number.isSafeInteger(n) || n < 2 || n > 255) throw new Error(flag + ' must be a whole number between 2 and 255');
        return n;
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const value = () => {
            const v = argv[++i];
            if (v === undefined || (typeof v === 'string' && v.startsWith('-'))) throw new Error(a + ' needs a value');
            return v;
        };
        if (a === '-h' || a === '--help') out.help = true;
        else if (a === '--share') out.share.push(value());
        else if (a === '--out') out.out = value();
        else if (a === '--shares') out.shares = wholeNumber(a, value());
        else if (a === '--threshold') out.threshold = wholeNumber(a, value());
        else if (a === '--key-file') out.keyFile = value();
        else if (a === '--generate') out.generate = true;
        else if (a.startsWith('-')) throw new Error('unknown flag ' + a);
        else out._.push(a);
    }
    return out;
}

function readKeyFile(file) {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) throw new Error('key file is empty: ' + file);
    const m = raw.match(/^(?:VANT_STORAGE_KEY|ENCRYPT_KEY)=(.+)$/);
    return (m ? m[1] : raw).trim();
}

function fail(e) {
    const code = (e && e.code) ? e.code + ': ' : '';
    console.error('\u2717 ' + code + ((e && e.message) || String(e)));
    process.exit(1);
}

const args = process.argv.slice(2);
let flags;
try {
    flags = parseFlags(args);
} catch (e) {
    console.error(String(e.message));
    usage();
    process.exit(2);
}
if (flags.help) { usage(); process.exit(0); }

const subcmd = flags._[0];

function usageRefusal(message) {
    console.error(message);
    usage();
    process.exit(2);
}

if (subcmd === 'split') {
    if (!flags.out) {
        console.error('Refused: --out <dir> is required. Shares must go to separate operator-chosen places.');
        process.exit(2);
    }
    if (flags._.length > 1) usageRefusal('vant key split takes no extra arguments (got ' + flags._[1] + ')');
    if (flags.share.length > 0) usageRefusal('--share is only valid for vant key recover');
    if (flags.generate && flags.keyFile) usageRefusal('choose either --generate or --key-file, not both');
    const total = flags.shares === undefined ? 5 : flags.shares;
    const threshold = flags.threshold === undefined ? 3 : flags.threshold;
    if (threshold > total) usageRefusal('--threshold cannot exceed --shares');
    try {
        let material;
        if (flags.generate) {
            material = require('crypto').randomBytes(32);
        } else if (flags.keyFile) {
            material = readKeyFile(flags.keyFile);
        } else if (process.env.VANT_STORAGE_KEY) {
            material = process.env.VANT_STORAGE_KEY;
        } else {
            console.error('Refused: no key to split. Set VANT_STORAGE_KEY, pass --key-file, or use --generate.');
            process.exit(2);
        }

        const result = escrow.split(material, { shares: flags.shares, threshold: flags.threshold });
        fs.mkdirSync(flags.out, { recursive: true, mode: 0o700 });
        const written = [];
        for (const share of result.shares) {
            const parsed = escrow.parseShare(share);
            const file = path.join(flags.out, 'share-' + parsed.index + '.key');
            // (T1033) a SECRET SHARE: a kill between writeFileSync's
            // truncate and its write leaves a partial share, and a share that
            // does not parse is a key nobody can ever reassemble. mode is passed
            // through, because the primitive creates the temp file 0600.
            require('../lib/primitives').atomicWriteFile(file, share + '\n', { mode: 0o600 });
            fs.chmodSync(file, 0o600);
            written.push(file);
        }

        console.log('\u2713 split ' + result.setId + ': ' + result.total + ' shares, threshold ' + result.threshold);
        for (const file of written) console.log('  ' + file);
        console.log('  Put any ' + result.threshold + ' in DIFFERENT places. Any ' +
            (result.threshold - 1) + ' reveal nothing.');
        if (result.keyBytes) console.log('  Key length: ' + result.keyBytes + ' bytes (not printed).');
    } catch (e) {
        fail(e);
    }
} else if (subcmd === 'recover') {
    if (flags.generate || flags.keyFile || flags.shares !== undefined || flags.threshold !== undefined) {
        usageRefusal('vant key recover only accepts --share, --out and share paths');
    }
    const files = flags.share.concat(flags._.slice(1));
    if (files.length === 0) {
        console.error('Refused: give at least one --share <path>.');
        process.exit(2);
    }
    try {
        const shares = files.map((file) => {
            const text = fs.readFileSync(file, 'utf8').trim();
            if (!text) throw new Error('share file is empty: ' + file);
            return text;
        });
        const result = escrow.recover(shares, { actor: 'cli' });
        console.log('\u2713 recovered ' + result.setId + ' from ' + result.used.length +
            ' of ' + result.total + ' shares (threshold ' + result.threshold + ')');
        if (flags.out) {
            fs.mkdirSync(path.dirname(path.resolve(flags.out)), { recursive: true });
            // (T1033) same law: a truncated key file is a lost key
            require('../lib/primitives').atomicWriteFile(flags.out, result.keyHex + '\n', { mode: 0o600 });
            fs.chmodSync(flags.out, 0o600);
            console.log('  key: ' + flags.out + ' (mode 0600)');
        } else {
            console.log('ENCRYPT_KEY=' + result.keyHex);
        }
        console.log('  audited: ' + (result.audited ? 'yes (key:recover)' : 'no'));
    } catch (e) {
        fail(e);
    }
} else {
    usage();
    process.exit(subcmd ? 2 : 0);
}
