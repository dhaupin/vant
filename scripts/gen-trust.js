#!/usr/bin/env node
/**
 * Trust page generator (vant#573).
 *
 * THE GAP: the docs make strong claims - deny by default, fail closed,
 * adversarial live-fire - and a reader cannot click through to the test, the
 * gate or the record. "Trust us" is the posture of a small project; "check us"
 * is the posture of infrastructure, and the difference is one page whose every
 * row resolves.
 *
 * THE RULE: the page is not written by hand. `scripts/trust-claims.json` holds
 * one row per claim, and a row resolves only when all of this is true:
 *
 *   mechanism  the file that enforces the claim exists
 *   test       the test file exists and declares every pin the row names
 *              (the same exact/suffix/prefixed/range resolution the claims
 *              gate uses, so the page and `lint:claimtests` agree)
 *   gate       the command that runs that test is real: an npm script in
 *              package.json, or a file under tests/ or scripts/
 *   proof      a docs permalink that resolves, a repo path that exists, or an
 *              https URL under the project's own hosts
 *
 * A broken row is a finding, and a finding means the page is not written.
 * `--check` fails when the committed page differs from what the registry
 * renders, so a renamed test or a deleted pin turns the next run red instead
 * of leaving a claim that nothing grades.
 *
 *   node scripts/gen-trust.js            # write docs/security/trust.md
 *   node scripts/gen-trust.js --check    # fail when the page is stale
 *   node scripts/gen-trust.js --json     # one machine shape
 *   node scripts/gen-trust.js --registry /tmp/x.json --root /tmp/tree --out /tmp/p.md
 *
 * Exit 0: every row resolves and (with --check) the page is current.
 * Exit 1: a finding, or a stale page.
 * Exit 2: the registry or the page cannot be read - never reported as a pass.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const claimTests = require('./check-claims-tests');

const ROOT = path.resolve(__dirname, '..');
const REGISTRY = path.join(ROOT, 'scripts', 'trust-claims.json');
const SCHEMA = 'vant.trust-claims/1';
const PROOF_HOSTS = ['github.com/dhaupin/vant', 'docs.creadev.org/vant'];
const GATE_PREFIXES = ['npm run ', 'node tests/', 'node scripts/'];

function readJson(file) {
    const raw = fs.readFileSync(file, 'utf8');
    const doc = JSON.parse(raw);
    if (!doc || !Array.isArray(doc.rows)) throw new Error('registry: expected { rows: [...] }');
    return doc;
}

/** Every `permalink:` a docs page declares, as /path -> relative file path. */
function permalinkIndex(root) {
    const index = new Map();
    const docs = path.join(root, 'docs');
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const abs = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (entry.name.startsWith('_') || entry.name === 'node_modules') continue;
                walk(abs);
                continue;
            }
            if (!entry.name.endsWith('.md')) continue;
            const text = fs.readFileSync(abs, 'utf8');
            const m = text.match(/^permalink:\s*(\S+)/m);
            if (m) index.set(m[1], path.relative(root, abs).split(path.sep).join('/'));
        }
    };
    walk(docs);
    return index;
}

function npmScripts(root) {
    try {
        return new Set(Object.keys(require(path.join(root, 'package.json')).scripts || {}));
    } catch (e) {
        return new Set();
    }
}

/** A link from the page to a repo file, in the separator the page needs. */
function pageLink(page, root, rel) {
    let out = path.relative(path.dirname(path.join(root, page)), path.join(root, rel));
    out = out.split(path.sep).join('/');
    return out.startsWith('.') ? out : './' + out;
}

function gateResolves(command, root, scripts) {
    if (typeof command !== 'string' || !command.trim()) return false;
    const cmd = command.trim();
    if (!GATE_PREFIXES.some((p) => cmd.startsWith(p))) return false;
    if (cmd.startsWith('npm run ')) {
        return scripts.has(cmd.slice('npm run '.length).split(/\s+/)[0]);
    }
    const target = cmd.split(/\s+/)[1];
    return Boolean(target) && fs.existsSync(path.join(root, target));
}

/**
 * Validate one registry. Pure: no writes, no exit, so the pin can hand it a
 * mutated copy and watch it refuse.
 * @param {object} registry
 * @param {string} root
 * @returns {{schema: string, rows: Array, findings: Array, ok: boolean}}
 */
function validate(registry, root) {
    const findings = [];
    const perms = permalinkIndex(root);
    const scripts = npmScripts(root);
    const rows = [];
    const seen = new Set();
    const list = Array.isArray(registry && registry.rows) ? registry.rows : [];

    for (const row of list) {
        const id = row && row.id ? String(row.id) : '(unidentified)';
        const push = (code, detail) => findings.push({ code, id, detail });

        if (!row || typeof row !== 'object') { push('BAD-ROW', 'a row is not an object'); continue; }
        if (seen.has(id)) push('DUPLICATE-ID', id + ' is used twice');
        seen.add(id);
        if (!row.claim || !String(row.claim).trim()) push('NO-CLAIM', 'the row states no claim');

        if (!row.mechanism || !fs.existsSync(path.join(root, row.mechanism))) {
            push('MECHANISM-MISSING', String(row.mechanism || '(none)') + ' does not exist');
        }

        const pins = Array.isArray(row.pins) ? row.pins.map(String) : [];
        if (!row.test || !fs.existsSync(path.join(root, row.test))) {
            push('TEST-MISSING', String(row.test || '(none)') + ' does not exist');
        } else {
            if (!pins.length) push('NO-PINS', 'the row names no pin, so nothing binds the claim');
            const declared = claimTests.pinsIn(path.join(root, row.test));
            for (const pin of pins) {
                if (!claimTests.resolves(pin, declared)) {
                    push('PIN-MISSING', pin + ' is not declared in ' + row.test);
                }
            }
        }

        if (!gateResolves(row.gate, root, scripts)) {
            push('GATE-MISSING', String(row.gate || '(none)') + ' is not a real command');
        }

        const proof = row.proof && typeof row.proof === 'object' ? row.proof : null;
        const kinds = proof ? Object.keys(proof) : [];
        if (!proof || kinds.length !== 1) {
            push('PROOF-SHAPE', 'proof must state exactly one of page, path or url');
        } else if (kinds[0] === 'page') {
            if (!perms.has(String(proof.page))) push('PROOF-MISSING', String(proof.page) + ' is not a docs permalink');
        } else if (kinds[0] === 'path') {
            if (!fs.existsSync(path.join(root, String(proof.path)))) push('PROOF-MISSING', String(proof.path) + ' does not exist');
        } else if (kinds[0] === 'url') {
            const url = String(proof.url);
            const ok = /^https:\/\//.test(url) && PROOF_HOSTS.some((h) => url.startsWith('https://' + h + '/'));
            if (!ok) push('PROOF-UNVERIFIED', url + ' is not on the project\'s own hosts');
        } else {
            push('PROOF-SHAPE', 'unknown proof kind: ' + kinds[0]);
        }

        rows.push({ id, row, findings });
    }

    return { schema: SCHEMA, rows, findings, ok: findings.length === 0 };
}

function proofCell(page, root, rowProof) {
    if (!rowProof) return '(none)';
    if (rowProof.page) return '[the page](' + '/vant' + rowProof.page + ')';
    if (rowProof.path) return '[the record](' + pageLink(page, root, rowProof.path) + ')';
    return '[the live run](' + rowProof.url + ')';
}

/** The page, byte for byte, from a validated registry. */
function render(registry, root) {
    const page = registry.page || 'docs/security/trust.md';
    const lines = [];
    lines.push('---');
    lines.push('version: ' + (registry.version_label || '0.8.6'));
    lines.push('permalink: ' + registry.permalink);
    lines.push('layout: default');
    lines.push('title: ' + registry.title);
    lines.push('description: ' + registry.description);
    lines.push('nav_order: ' + registry.nav_order);
    lines.push('---');
    lines.push('');
    lines.push('# ' + registry.title);
    lines.push('');
    lines.push('> Every claim here resolves to a mechanism in this tree, a test that');
    lines.push('> grades it, and the gate command that checks it. A claim that stops');
    lines.push('> resolving fails the build.');
    lines.push('');
    lines.push('This page is generated from `scripts/trust-claims.json` by');
    lines.push('`scripts/gen-trust.js`. Do not edit it by hand: edit the registry and run');
    lines.push('`node scripts/gen-trust.js`. `node scripts/gen-trust.js --check` fails when');
    lines.push('the committed page no longer matches the registry, which is how a renamed');
    lines.push('test or a deleted pin turns into a red build instead of a claim that');
    lines.push('nothing grades.');
    lines.push('');
    lines.push('| # | Claim | Mechanism | Test (and the pins it declares) | Gate | Record |');
    lines.push('|---|---|---|---|---|---|');
    for (const r of registry.rows) {
        const mech = '[' + r.mechanism + '](' + pageLink(page, root, r.mechanism) + ')';
        const test = '[' + r.test + '](' + pageLink(page, root, r.test) + ') (' + (r.pins || []).join(', ') + ')';
        lines.push('| ' + [
            r.id,
            r.claim,
            mech,
            test,
            '`' + r.gate + '`',
            proofCell(page, root, r.proof)
        ].join(' | ') + ' |');
    }
    lines.push('');
    lines.push('## Pin bindings');
    lines.push('');
    lines.push('Each row binds its claim to the pins its test declares. The claims gate');
    lines.push('reads these lines, so a pin that is renamed or removed fails');
    lines.push('`npm run lint:claimtests` before it can sit on this page:');
    lines.push('');
    for (const r of registry.rows) {
        lines.push('- **' + r.id + '** `' + r.test + '` (' + (r.pins || []).join(', ') + ')');
    }
    lines.push('');
    lines.push('## What the gate column means');
    lines.push('');
    lines.push('The gate column names the command this repository runs. On a pull');
    lines.push('request the same suites run in the');
    lines.push('[CI workflow](https://github.com/dhaupin/vant/actions/workflows/test.yml),');
    lines.push('so the live result for a row is one click away from the workflow run, not');
    lines.push('a number copied onto this page. A committed page cannot read CI state, and');
    lines.push('a copied result would age the moment it was written.');
    lines.push('');
    lines.push('The pin list is not decoration: `npm run lint:claimtests` grades every');
    lines.push('backticked test path on this page, so a row here binds the same promise');
    lines.push('the rest of the docs bind.');
    lines.push('');
    lines.push('## What this page does not claim');
    lines.push('');
    lines.push('- **A green gate on this tree is not a proof of your install.** The');
    lines.push('  mechanism links point at the code; which code your install runs is');
    lines.push('  answered by its version and its release record.');
    lines.push('- **A test that grades a refusal does not prove nothing else is');
    lines.push('  bypassable.** The [Known Gaps](/vant/security/known-gaps) page states');
    lines.push('  the limits honestly, and the [Red-team log](/vant/security/red-team-log)');
    lines.push('  publishes the rounds.');
    lines.push('- **The registry is self-assessed.** An outside review is tracked as');
    lines.push('  issue #576; until it lands, every row here was chosen by the people who');
    lines.push('  wrote the code.');
    lines.push('');
    return lines.join('\n');
}

function report(result, pagePath) {
    const lines = [];
    lines.push('TRUST PAGE (' + result.schema + ')');
    lines.push('  claims            ' + result.rows.length);
    if (result.findings.length) {
        lines.push('  UNREVIEWED        ' + result.findings.length);
        for (const f of result.findings) lines.push('    x ' + f.id + ' ' + f.code + ' - ' + f.detail);
    }
    lines.push(result.findings.length
        ? 'TRUST PAGE: FAIL (' + result.findings.length + ' resolving issue(s))'
        : 'TRUST PAGE: PASS (' + result.rows.length + ' claims resolve -> ' + pagePath + ')');
    return lines.join('\n');
}

function main(argv) {
    const args = Array.isArray(argv) ? argv : [];
    const argOf = (name, fallback) => {
        const at = args.indexOf(name);
        return at !== -1 && args[at + 1] ? args[at + 1] : fallback;
    };
    const root = path.resolve(argOf('--root', ROOT));
    const registryPath = path.resolve(argOf('--registry', path.join(root, 'scripts', 'trust-claims.json')));
    const asJson = args.includes('--json');
    const check = args.includes('--check');

    let registry;
    try {
        registry = readJson(registryPath);
    } catch (e) {
        console.error('gen-trust: cannot read ' + registryPath + ': ' + (e && e.message ? e.message : e) + ' - nothing measured (not a pass)');
        return 2;
    }
    if (!registry.page || !registry.permalink) {
        console.error('gen-trust: the registry states no page or no permalink - nothing measured (not a pass)');
        return 2;
    }

    const result = validate(registry, root);
    const pagePath = path.resolve(argOf('--out', path.join(root, registry.page)));
    if (asJson) {
        console.log(JSON.stringify({
            schema: SCHEMA,
            page: path.relative(root, pagePath).split(path.sep).join('/'),
            claims: result.rows.length,
            findings: result.findings,
            exitCode: result.ok ? 0 : 1
        }));
        return result.ok ? 0 : 1;
    }
    if (!result.ok) {
        console.log(report(result, path.relative(root, pagePath).split(path.sep).join('/')));
        return 1;
    }

    const body = render(registry, root);
    if (check) {
        let current = null;
        try { current = fs.readFileSync(pagePath, 'utf8'); } catch (e) { current = null; }
        if (current === null) {
            console.log('gen-trust: the page at ' + pagePath + ' is missing; run node scripts/gen-trust.js');
            return 1;
        }
        if (current !== body) {
            console.log('gen-trust: the page at ' + pagePath + ' is stale; run node scripts/gen-trust.js');
            return 1;
        }
        console.log('TRUST PAGE: PASS (' + result.rows.length + ' claims resolve, page current)');
        return 0;
    }

    fs.writeFileSync(pagePath, body);
    console.log(report(result, path.relative(root, pagePath).split(path.sep).join('/')));
    return 0;
}

if (require.main === module) {
    try {
        process.exitCode = main(process.argv.slice(2));
    } catch (e) {
        console.error('gen-trust: ' + (e && e.message ? e.message : String(e)));
        process.exitCode = 2;
    }
}

module.exports = { validate, render, readJson, permalinkIndex, gateResolves, SCHEMA, REGISTRY, ROOT };
