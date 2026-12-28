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
 *   2. NO PRIVATE OR BUILD RESIDUE in the declared file set: private brain
 *      data (`models/private`), env files, source maps, key material and
 *      node_modules must never ship. The public template (`models/public`)
 *      and the example env file (`.env.example`) are allowed.
 *
 *   3. NO UNLISTED FRONTEND SOURCE. The release ships the dashboard, relay
 *      and shared kit sources (`web/dashboard`, `web/relay`, `web/kit`) so an
 *      installed pod can serve the dashboard/relay and consumers can build
 *      them. Any other `web/` entry (bare `web/`, `web/home`, unknown apps) is
 *      a refusal (vant#782, T1019).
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
    { re: /^models(\/(?!public(\/|$))|$)/, code: 'PACK_SHIP_BRAIN', why: "the private brain is the operator's data; only models/public may ship" },
    { re: /(^|\/)\.env(?!\.example$)(\.|$)/, code: 'PACK_SHIP_ENV', why: 'env files carry credentials; only .env.example may ship' },
    { re: /\.map$/, code: 'PACK_SHIP_SOURCEMAP', why: 'source maps expose internal structure' },
    { re: /(^|\/)node_modules(\/|$)/, code: 'PACK_SHIP_MODULES', why: 'dependencies are not ours to vendor' },
    { re: /\.(pem|key|p12|pfx)$/i, code: 'PACK_SHIP_KEY', why: 'key material must never ship' }
];
const WEB_SHIP_ALLOWED = /^web\/(dashboard|relay|kit)\/?$/;

/** Normalize a `files` entry the way npm reads it: POSIX separators, no leading `./`. */
function normalizeEntry(entry) {
    return path.posix.normalize(String(entry).replace(/\\/g, '/')).replace(/^\.\//, '');
}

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
        const entries = files
            .filter((entry) => typeof entry === 'string' && !entry.startsWith('!'))
            .map((entry) => ({ raw: entry, norm: normalizeEntry(entry) }));
        for (const { raw, norm } of entries) {
            for (const rule of FORBIDDEN_FILE_PATTERNS) {
                if (rule.re.test(norm)) findings.push({ code: rule.code, entry: raw, why: rule.why });
            }
        }
        // (vant#782, T1019) Only the dashboard, relay and shared kit ship under
        // web/. Any other web app (web/home, an unknown app, or a bare web/
        // entry) is refused. Negations (`!web/...`) are skipped above: they
        // only ever subtract.
        const webEntry = entries.find((e) => /^web\/?$/.test(e.norm))
            || entries.find((e) => /^web\//.test(e.norm) && !WEB_SHIP_ALLOWED.test(e.norm));
        if (webEntry) {
            findings.push({
                code: 'PACK_SHIP_WEB',
                entry: webEntry.raw,
                why: 'only web/dashboard, web/relay and web/kit ship; other web apps deploy separately (vant#782, T1019)'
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
module.exports = { checkPkg, normalizeEntry, PUBLISHER_HOOKS, INSTALL_HOOKS, FORBIDDEN_FILE_PATTERNS };
