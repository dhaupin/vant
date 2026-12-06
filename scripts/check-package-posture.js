#!/usr/bin/env node
/**
 * Package posture gate (security #642, #643).
 *
 * Whatever is in the tarball is published, permanently, to every consumer.
 * Two properties are cheap to check and expensive to get wrong:
 *
 *   1. NO CONSUMER-SIDE INSTALL SCRIPTS. `preinstall`/`install`/`postinstall`
 *      run on a stranger's machine before any review. Publisher-side hooks
 *      (`prepack`, `prepare`, `prepublishOnly`) are allowed: they run on the
 *      publisher's machine and in CI, never on a consumer's install.
 *   2. NO PRIVATE OR BUILD RESIDUE in the declared file set: the brain
 *      (`models/`), env files, source maps, key material and node_modules must
 *      never ship.
 *
 * `web/` is reported, not refused: the frontends deploy separately, but
 * dropping them from the tarball is a release decision, not a hygiene fix.
 *
 * Usage:
 *   node scripts/check-package-posture.js            # gate (exit 1 on a finding)
 *   node scripts/check-package-posture.js --json     # machine output
 *   node scripts/check-package-posture.js --pkg f.json
 */

'use strict';

const fs = require('fs');
const path = require('path');

// Publisher-side: run on `npm pack` / `npm publish` on the publisher's machine.
const PUBLISHER_HOOKS = new Set(['prepack', 'prepare', 'prepublishOnly']);
// Consumer-side: run on someone else's `npm install`.
const INSTALL_HOOKS = ['preinstall', 'install', 'postinstall', 'prepublish'];

const FORBIDDEN_FILE_PATTERNS = [
    { re: /^models\/?/, code: 'PACK_SHIP_BRAIN', why: "the brain is the operator's private data" },
    { re: /(^|\/)\.env(\.|$)/, code: 'PACK_SHIP_ENV', why: 'env files carry credentials' },
    { re: /\.map$/, code: 'PACK_SHIP_SOURCEMAP', why: 'source maps expose internal structure' },
    { re: /(^|\/)node_modules(\/|$)/, code: 'PACK_SHIP_MODULES', why: 'dependencies are not ours to vendor' },
    { re: /\.(pem|key|p12|pfx)$/i, code: 'PACK_SHIP_KEY', why: 'key material must never ship' }
];

function checkPkg(pkg) {
    const findings = [];
    const warnings = [];
    const scripts = (pkg && pkg.scripts) || {};

    for (const hook of INSTALL_HOOKS) {
        if (scripts[hook]) {
            findings.push({
                code: 'PACK_INSTALL_SCRIPT',
                hook,
                why: '`' + hook + '` runs on a consumer\'s install; only ' + [...PUBLISHER_HOOKS].join(', ') + ' are allowed'
            });
        }
    }

    const files = Array.isArray(pkg && pkg.files) ? pkg.files : null;
    if (!files) {
        findings.push({ code: 'PACK_NO_FILES', why: 'no `files` whitelist: npm would ship the whole working tree' });
    } else {
        for (const entry of files) {
            if (typeof entry !== 'string' || entry.startsWith('!')) continue;
            for (const rule of FORBIDDEN_FILE_PATTERNS) {
                if (rule.re.test(entry)) findings.push({ code: rule.code, entry, why: rule.why });
            }
        }
        if (files.some((f) => typeof f === 'string' && /^web\/?$/.test(f))) {
            warnings.push({
                code: 'PACK_SHIP_WEB',
                entry: 'web/',
                why: 'every frontend ships in the tarball; the frontends deploy separately (web/<app>), so this is a size and surface decision - not a refusal'
            });
        }
    }
    return { ok: findings.length === 0, findings, warnings };
}

function main(argv) {
    const json = argv.includes('--json');
    const pkgIdx = argv.indexOf('--pkg');
    const file = pkgIdx >= 0 ? argv[pkgIdx + 1] : path.resolve(__dirname, '..', 'package.json');
    let pkg;
    try {
        pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        console.error('PACK_POSTURE: cannot read ' + file + ': ' + e.message);
        return 2;
    }
    const res = checkPkg(pkg);
    if (json) {
        console.log(JSON.stringify({ file, ...res }, null, 2));
        return res.ok ? 0 : 1;
    }
    // Human output goes to STDERR: this runs as `prepack`, and `npm pack --json`
    // parses stdout (a stray line there breaks every consumer of the JSON).
    for (const w of res.warnings) console.error('PACK_POSTURE warn: ' + w.code + ' (' + w.entry + ') - ' + w.why);
    for (const f of res.findings) {
        const where = f.entry ? ' (' + f.entry + ')' : (f.hook ? ' (' + f.hook + ')' : '');
        console.error('PACK_POSTURE FAIL: ' + f.code + where + ' - ' + f.why);
    }
    if (res.ok) {
        console.error('PACK_POSTURE: ok (' + ((pkg && pkg.files) || []).length + ' file entries, no consumer-side install scripts, no private residue)');
        return 0;
    }
    return 1;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { checkPkg, PUBLISHER_HOOKS, INSTALL_HOOKS, FORBIDDEN_FILE_PATTERNS };
