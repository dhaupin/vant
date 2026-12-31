#!/usr/bin/env node
/**
 * Vant Export CLI — Provenance / Compliance Bundle (Wave U5, prd-universe.md)
 *
 * Usage:
 *   vant export bundle --out <dir> [--label <text>] [--no-horcrux] [--password <pw>] [--json]
 *       Assemble a self-verifying bundle:
 *         manifest.json        registry export (point-in-time who-is-who)
 *         citations.json       citation ledger (provenance of knowledge)
 *         audit-excerpt.json   audit ledger excerpt (scoped, default last 100)
 *         provenance.json      model pins + drift rows and prompt template digests
 *         horcrux.svg          encrypted brain snapshot (password-gated)
 *         content-manifest.json — L-hashed running hash chain over the files
 *         bundle.json          one-file handle (names the chain digest)
 *
 *   vant export verify <dir> [--json]
 *       Recompute the hash chain, fail-closed on tamper (E_BUNDLE_TAMPERED).
 *
 * The L-hash is a RUNNING list: entry i folds the previous entry's digest
 * (sha256(prev + file + ":" + fileHash)), so any byte change, deletion,
 * insertion, or reordering breaks the terminal digest. Every hash rides
 * lib/hash.js — one hash source.
 *
 * Exit codes: 0 ok; 1 typed lib error (code on stderr); 2 usage error.
 *
 * Password note: --password goes in through argv (shell history exposure is
 * the operator's environment choice); omit it and lib/secret.js resolves the
 * brain secret instead. Horcrux can be omitted entirely with --no-horcrux
 * (the bundle still verifies — it just carries no brain snapshot).
 */
const args = process.argv.slice(2);
const jsonOut = args.includes('--json');

function flagValue(flag) {
    const i = args.indexOf(flag);
    return i !== -1 && args[i + 1] !== undefined && !args[i + 1].startsWith('--') ? args[i + 1] : undefined;
}

const _wantsHelp = args.includes('-h') || args.includes('--help') || args[0] === 'help';
const positionals = [];
const flagsUsed = [];
if (!_wantsHelp) {
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (['--out', '--label', '--password'].includes(a)) {
            const v = args[i + 1];
            if (v === undefined || v === '' || String(v).startsWith('-')) {
                console.error('Option ' + a + ' needs a value');
                console.error('Usage: vant export bundle --out <dir> [--label <text>] [--no-horcrux] [--password <pw>] [--json]');
                console.error('Run `vant export --help` for usage.');
                process.exit(2);
            }
            flagsUsed.push(a);
            i++;
            continue;
        }
        if (a === '--json' || a === '--no-horcrux') { flagsUsed.push(a); continue; }
        if (String(a).startsWith('-') && a !== '-') {
            console.error('Unknown option: ' + a);
            console.error('Usage: vant export bundle --out <dir> [--label <text>] [--no-horcrux] [--password <pw>] [--json]\n       vant export verify <dir> [--json]');
            console.error('Run `vant export --help` for usage.');
            process.exit(2);
        }
        positionals.push(a);
    }
}
if (_wantsHelp || positionals.length === 0) {
    const usage = `Vant Export CLI - Provenance / Compliance Bundle (Wave U5, prd-universe.md)

Usage:
  vant export bundle --out <dir> [--label <text>] [--no-horcrux] [--password <pw>] [--json]
        Assemble a self-verifying bundle (registry manifest, citations, audit
        excerpt, encrypted horcrux snapshot, L-hashed running content manifest)

  vant export verify <dir> [--json]
        Recompute the hash chain over the actual bytes. Tamper or byte drift
        FAILS CLOSED (E_BUNDLE_TAMPERED), never a warning.

Paths and password:
  --out must be a relative path inside the current working tree. Absolute
  paths, traversal and symlink escapes are refused (E_BUNDLE_OUT). Files are
  written mode 0600 inside a 0700 directory. Without --password, the brain
  secret is resolved from VANT_BRAIN_PASSWORD or a prompt; use --no-horcrux to
  omit horcrux.svg and write no brain snapshot.

What a bundle contains:
  manifest.json          registry export (point-in-time)
  citations.json         citation ledger
  audit-excerpt.json     audit ledger excerpt (scoped, default last 100)
  provenance.json        model declaration: pins + model:drift rows (vant#631)
                         and every prompt template digest (vant#632)
  horcrux.svg            encrypted brain snapshot (password-gated)
  content-manifest.json  L-hashed running chain (lib/hash.js only)
  bundle.json            handle: names the chain's terminal digest

The chain is a RUNNING list: entry i folds entry i-1's digest, so any
byte change, delete, insert, or reorder breaks the terminal digest.

Exit codes: 0 ok | 1 typed lib error (code on stderr) | 2 usage error
`;
    // (T1060) A machine-output request that cannot be honoured is a USAGE ERROR,
    // not a success: `--json` with no verb used to print this banner on stdout
    // and exit 0, so `vant <verb> --json | jq` parsed prose and a script read
    // the failure as success. `-h`/`--help` still answers on stdout with 0.
    if (jsonOut && !_wantsHelp) { console.error(usage); process.exit(2); }
    console.log(usage);
    process.exit(0);
}

const cmd = positionals[0];
const EXPORT_USAGE = 'Usage: vant export bundle --out <dir> [--label <text>] [--no-horcrux] [--password <pw>] [--json]\n       vant export verify <dir> [--json]';
if (cmd !== 'bundle' && cmd !== 'verify') {
    console.error('Unknown subcommand: ' + cmd);
    console.error(EXPORT_USAGE);
    console.error('Run `vant export --help` for usage.');
    process.exit(2);
}
const _allowedFlags = {
    bundle: new Set(['--out', '--label', '--password', '--no-horcrux', '--json']),
    verify: new Set(['--json'])
};
if (_allowedFlags[cmd]) {
    const badFlag = flagsUsed.find((f) => !_allowedFlags[cmd].has(f));
    if (badFlag) {
        console.error('Unknown option: ' + badFlag);
        console.error(EXPORT_USAGE);
        console.error('Run `vant export --help` for usage.');
        process.exit(2);
    }
}
if (cmd === 'bundle' && positionals.length > 1) {
    console.error('Unexpected argument: ' + positionals[1]);
    console.error(EXPORT_USAGE);
    console.error('Run `vant export --help` for usage.');
    process.exit(2);
}
if (cmd === 'verify' && positionals.length > 2) {
    console.error('Unexpected argument: ' + positionals[2]);
    console.error(EXPORT_USAGE);
    console.error('Run `vant export --help` for usage.');
    process.exit(2);
}

(async () => {
    try {
        const eb = require('../lib/export-bundle');
        if (cmd === 'bundle') {
            const out = flagValue('--out');
            if (!out) { console.error('Missing --out <dir>.'); console.error(EXPORT_USAGE); console.error('Run `vant export --help` for usage.'); process.exit(2); }
            if (out.length > 200) { console.error('Invalid --out: too long (max 200)'); console.error(EXPORT_USAGE); console.error('Run `vant export --help` for usage.'); process.exit(2); }
            const label = flagValue('--label');
            const password = flagValue('--password');
            const r = await eb.exportBundle({
                out,
                label,
                horcruxPassword: password,
                includeHorcrux: !args.includes('--no-horcrux')
            });
            if (!r.ok) { console.error('export bundle: ' + r.error + (r.code ? ' [' + r.code + ']' : '')); process.exit(1); }
            if (jsonOut) { console.log(JSON.stringify(r, null, 2)); }
            else {
                console.log(`\nBundle exported: ${r.dir}`);
                console.log(`  digest:        ${r.digest}`);
                console.log(`  files hashed:  ${r.files.length} (L-hashed running chain)`);
                console.log(`  registry:      ${r.registry} registered agent(s)`);
                console.log(`  citations:     ${r.citations} source(s)`);
                console.log(`  audit excerpt: ${r.auditEntries} entr(y|ies)`);
                if (r.provenance && r.provenance.templates !== undefined) {
                    console.log(`  templates:     ${r.provenance.templates} prompt digest(s) (provenance.json)`);
                }
                console.log(`  horcrux:       ${r.files.includes('horcrux.svg') ? 'encrypted brain snapshot included' : 'omitted (--no-horcrux)'}`);
                console.log('\nVerify any time: vant export verify ' + r.dir);
            }
            process.exit(0);
        }

        if (cmd === 'verify') {
            const dir = positionals[1];
            if (!dir) { console.error('Missing <bundle-dir>.'); console.error(EXPORT_USAGE); console.error('Run `vant export --help` for usage.'); process.exit(2); }
            if (dir.length > 200) { console.error('Invalid bundle dir: too long (max 200)'); console.error(EXPORT_USAGE); console.error('Run `vant export --help` for usage.'); process.exit(2); }
            const r = eb.verifyBundle({ dir });
            if (jsonOut) { console.log(JSON.stringify(r, null, 2)); process.exit(r.ok ? 0 : 1); }
            if (!r.ok) {
                console.error('\n✗ Bundle verification FAILED: ' + r.error);
                console.error('  code: ' + (r.code || 'E_BUNDLE'));
                process.exit(1);
            }
            console.log(`\n✓ Bundle verified: ${dir}`);
            console.log(`  digest:  ${r.digest}`);
            console.log(`  files:   ${r.verified.length} L-hashed (${r.verified.join(', ')})`);
            console.log(`  horcrux: ${r.includesHorcrux ? 'included in the chain' : 'omitted'}  ·  label: ${r.label || '(none)'}`);
            process.exit(0);
        }

        console.error('Unknown subcommand: ' + cmd + ' (try: vant export --help)');
        process.exit(2);
    } catch (e) {
        console.error('export: ' + e.message + (e.code ? ' [' + e.code + ']' : ''));
        process.exit(1);
    }
})();
