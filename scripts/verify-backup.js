#!/usr/bin/env node
/**
 * `vant backup verify` (vant#589) — a backup is verified by restoring it.
 *
 *   node scripts/verify-backup.js <artifact> [--password PW] [--json]
 *   node scripts/verify-backup.js --latest [--dir models/backup] [--json]
 *
 * Exit 0 only when the verdict is `restorable`. It never writes into the live
 * brain: the verifier materialises a copy under the OS temp directory and
 * removes it.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const { verifyArtifact } = require('../lib/restore-verify');

const USAGE = `usage: verify-backup <artifact|--latest> [--password PW] [--dir DIR] [--json]

  --latest          verify the newest .svg/.json artifact in --dir (default models/backup)
  --password PW     password for an encrypted .svg stone (default: VANT_BRAIN_PASSWORD)
  --json            print the whole verdict as JSON

Exit codes: 0 restorable · 1 refused · 2 usage error`;

function newestArtifact(dir) {
    const abs = path.resolve(dir);
    let names;
    try {
        names = fs.readdirSync(abs);
    } catch (e) {
        return null;
    }
    const candidates = names
        .filter((n) => /\.(svg|json)$/i.test(n))
        .map((n) => {
            const p = path.join(abs, n);
            try {
                const st = fs.statSync(p);
                return st.isFile() ? { path: p, mtime: st.mtimeMs } : null;
            } catch (e) {
                return null;
            }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtime - a.mtime);
    return candidates.length ? candidates[0].path : null;
}

async function main(argv) {
    const args = argv.slice(0);
    let target = null;
    let latest = false;
    let dir = 'models/backup';
    let password = process.env.VANT_BRAIN_PASSWORD;
    let json = false;

    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--latest') latest = true;
        else if (a === '--json') json = true;
        else if (a === '--password') { password = args[++i]; }
        else if (a === '--dir') { dir = args[++i]; }
        else if (a === '-h' || a === '--help') { console.log(USAGE); return 0; }
        else if (a.startsWith('-')) { console.error('unknown flag: ' + a + '\n' + USAGE); return 2; }
        else if (!target) target = a;
        else { console.error('one artifact at a time\n' + USAGE); return 2; }
    }

    if (latest) {
        const found = newestArtifact(dir);
        if (!found) {
            console.error('no .svg or .json artifact under ' + path.resolve(dir));
            return 1;
        }
        target = found;
    }
    if (!target) {
        console.error(USAGE);
        return 2;
    }

    const verdict = await verifyArtifact(target, { password });

    if (json) {
        console.log(JSON.stringify(verdict, null, 2));
    } else {
        console.log('\nRESTORE VERIFICATION — ' + verdict.schema);
        console.log('  artifact  ' + verdict.artifact.path);
        console.log('  bytes     ' + verdict.artifact.bytes + '  format ' + verdict.artifact.format +
            (verdict.artifact.encrypted ? ' (encrypted)' : ''));
        console.log('  verdict   ' + verdict.verdict.toUpperCase() +
            (verdict.ok ? '' : '  <- exists is not restorable'));
        console.log('  brains    ' + verdict.restored.brains.length + ' (' +
            verdict.restored.brains.map((b) => b.name + ':' + b.files.length).join(', ') + ')');
        console.log('  files     ' + verdict.restored.files + ' held, ' + verdict.checked.json + ' json parsed, ' +
            verdict.checked.chunks + ' chunk group(s), ' + verdict.checked.materialised + ' materialised, ' +
            verdict.restored.bytes + ' bytes');
        const c = verdict.checked.chain;
        console.log('  chain     ' + c.ledgers + ' ledger(s), ' + c.rows + ' rows, ' + c.digests + ' digests match, ' +
            c.linked + ' linked, ' + c.broken + ' broken');
        for (const w of verdict.warnings) console.log('  warning   [' + w.code + '] ' + w.where + ': ' + w.message);
        for (const f of verdict.failures) console.log('  FAIL      [' + f.code + '] ' + f.where + ': ' + f.message);
        console.log('');
    }

    return verdict.ok ? 0 : 1;
}

if (require.main === module) {
    main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((e) => {
        console.error('verify-backup failed: ' + ((e && e.message) || e));
        process.exitCode = 1;
    });
}

module.exports = { main, newestArtifact };
