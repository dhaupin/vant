#!/usr/bin/env node
/**
 * Shipped-secret census pins - `node tests/shipped-secrets.test.js`
 *
 * THE FINDING this suite exists for (measured on a `npm pack` install, not on
 * the checkout): the boot stones are public BY DESIGN - the password is in the
 * filename and the shipped README prints it in a table - and their PAYLOAD
 * still carries values the dev tree used:
 *
 *   models/public/vant/boot/axolotl-p_axolotl-os-2026.svg   (18 brains, 993 files)
 *     axolotl/config.json               relay.gateKey  64 hex
 *     pairing-ride-pilot/config.json    relay.gateKey  64 hex  (the SAME value)
 *   models/public/vant/boot/axolotl-p_axolotl2026.svg       (20 brains, 258 files)
 *     vant/state/agent-keys.json        mesh-coord, mesh-coordinator PRIVATE keys
 *     meshid-debug-<n>/state/agent-keys.json  ring-host, wire-member-a private keys
 *     config.json.universeSeed + 23 universe-manifests seeds
 *
 * `relay.gateKey` is the relay's inbound HMAC secret and the "shared at pairing"
 * gate (`lib/api.js` reads it as `secret` and as a `sealKeys` entry), so a
 * stranger who opens the stone holds the key that gates that deployment's rides.
 * The agent private keys sign as those principals on any peer that pinned them.
 *
 * WHAT THIS SUITE DOES NOT DO: it does not delete the stones or rotate anything.
 * A stone is a shipped artifact and its contents are the maintainer's call, so
 * the census records today's findings in `labs/shipped-secrets-baseline.json`
 * with the decision each one waits on, and fails on a NEW one.
 *
 * DISCRIMINATION: the census script is new, so a pin calling it cannot fail
 * against a pre-fix tree - there is nothing to fail against. What S2-S5 prove is
 * that each verdict can FLIP in a real tree: a fake provider token in a fixture
 * is a finding, a redacted one is not, a PEM header constant is not a secret but
 * a PEM block is, and a baseline entry that stops reproducing fails as stale.
 * S1 grades the tree's own receipt: the baseline equals what the tree produces.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const census = require('../scripts/shipped-secret-census');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'shipped-secret-census.js');
const BASELINE = path.join(ROOT, 'labs', 'shipped-secrets-baseline.json');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 400) : '')); }
}

function fixtureTree(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-shipped-'));
    for (const [rel, content] of Object.entries(files)) {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content);
    }
    return dir;
}

async function main() {
    // ---- S1: the tree's own receipt -------------------------------------
    const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
    const ids = baseline.findings.map((f) => f.id).sort();
    ok('S1 baseline records the stone findings by name',
        ids.includes('models/public/vant/boot/axolotl-p_axolotl-os-2026.svg:stone-gatekey') &&
        ids.includes('models/public/vant/boot/axolotl-p_axolotl2026.svg:stone-privatekey'),
        JSON.stringify(ids));
    ok('S1b every baseline row names the decision it waits on',
        baseline.findings.every((f) => typeof f.decision === 'string' && f.decision.length > 20));
    ok('S1c the gate-key finding is a 64-hex value in two brains',
        baseline.findings.some((f) => f.rule === 'stone-gatekey' && f.shape === 'hex64' && f.count >= 2),
        JSON.stringify(baseline.findings.find((f) => f.rule === 'stone-gatekey')));

    // ---- S2: a real credential in shipped text is a finding --------------
    const dirty = fixtureTree({
        'lib/leak.js': 'const cfg = { apiKey: "9f8e7d6c5b4a39281706f5e4d3c2b1a0" };\n',
        'README.md': 'token = "ghp_' + 'B'.repeat(30) + '"\n',
    });
    const dirtyFindings = await census.census({ root: dirty, usePackList: false });
    fs.rmSync(dirty, { recursive: true, force: true });
    ok('S2 a provider token in a shipped file is a finding',
        dirtyFindings.some((f) => f.rule === 'github-token' && f.file === 'README.md'),
        JSON.stringify(dirtyFindings.map((f) => f.rule + ':' + f.file)));
    ok('S2b an assignment of a hex value to a secret-named key is a finding',
        dirtyFindings.some((f) => f.rule === 'secret-assignment' && f.file === 'lib/leak.js'),
        JSON.stringify(dirtyFindings.map((f) => f.rule)));

    // ---- S3: the exemptions are shape-specific, not file-wide ------------
    const clean = fixtureTree({
        'lib/env-ref.js': 'const cfg = { token: "VANT_TOKEN_SECRET" };\n',
        'lib/placeholder.js': 'apiKey = "${VANT_API_KEY}"\n',
        'lib/pem-constant.js': "const HEADER = '-----BEGIN PRIVATE KEY-----';\n",
        'docs/note.md': 'Set `VANT_RELAY_GATE_KEY` in the environment.\n',
    });
    const cleanFindings = await census.census({ root: clean, usePackList: false });
    fs.rmSync(clean, { recursive: true, force: true });
    ok('S3 an env var NAME is a reference, not a credential', cleanFindings.length === 0,
        JSON.stringify(cleanFindings.map((f) => f.rule + ':' + f.file)));
    const pemBlock = census.scanText('lib/k.pem', '-----BEGIN PRIVATE KEY-----\n' + 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC' + '\n-----END PRIVATE KEY-----\n');
    ok('S3b a PEM BLOCK with a body is still a finding', pemBlock.some((f) => f.rule === 'pem-private-key'),
        JSON.stringify(pemBlock.map((f) => f.rule)));

    // ---- S4: the payload scanner reaches into a file-shaped string -------
    const payload = {
        brainStorage: {
            brains: {
                demo: {
                    files: [
                        { path: 'config.json', content: JSON.stringify({ relay: { gateKey: 'a'.repeat(64) } }) },
                        { path: 'state/agent-keys.json', content: JSON.stringify({ keys: { me: { privateKey: '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----' } } }) },
                        { path: 'state/quiet.json', content: JSON.stringify({ relay: { gateKey: '${VANT_RELAY_GATE_KEY}' } }) },
                    ],
                },
            },
        },
    };
    const payloadFindings = census.scanPayload(payload, 'demo.svg');
    ok('S4 a gate key inside a brain file is a finding, labelled by that file',
        payloadFindings.some((f) => f.rule === 'stone-gatekey' && /config\.json\.relay\.gateKey$/.test(f.where)),
        JSON.stringify(payloadFindings.map((f) => f.where)));
    ok('S4b a private key inside a brain file is a finding',
        payloadFindings.some((f) => f.rule === 'stone-privatekey'), JSON.stringify(payloadFindings.map((f) => f.rule)));
    ok('S4c a placeholder in the same shape is not a finding',
        !payloadFindings.some((f) => /quiet\.json/.test(f.where || '')),
        JSON.stringify(payloadFindings.map((f) => f.where)));

    // ---- S5: the CLI verdict flips on new and on stale -------------------
    const cliBaseline = path.join(os.tmpdir(), 'vant-shipped-baseline-' + process.pid + '.json');
    const tree = fixtureTree({ 'lib/ok.js': 'module.exports = 1;\n' });
    const run = (extra) => spawnSync(process.execPath, [SCRIPT, '--root', tree, '--baseline', cliBaseline, ...extra], {
        encoding: 'utf8', timeout: 60000,
    });
    const wrote = run(['--write']);
    const cleanRun = run([]);
    ok('S5 a clean tree passes against its own baseline', cleanRun.status === 0, cleanRun.stdout + cleanRun.stderr);
    fs.writeFileSync(path.join(tree, 'lib', 'leak.js'), 'secret = "abcdef0123456789abcdef0123456789"\n');
    const dirtyRun = run([]);
    ok('S5b a NEW credential fails the check and names the file',
        dirtyRun.status === 1 && /lib\/leak\.js/.test(dirtyRun.stdout), dirtyRun.stdout + dirtyRun.stderr);
    const reWrite = run(['--write']);
    fs.rmSync(path.join(tree, 'lib', 'leak.js'));
    const staleRun = run([]);
    ok('S5c a baseline entry that no longer reproduces fails as STALE (both directions)',
        wrote.status === 0 && reWrite.status === 0 && staleRun.status === 1 && /STALE/.test(staleRun.stdout),
        staleRun.stdout + staleRun.stderr);
    fs.rmSync(tree, { recursive: true, force: true });

    // ---- S6: the REAL stones decode with the default gate posture --------
    // S1-S5 grade the rules on fixtures. None of them touches a shipped stone,
    // so a decoder or gate-posture change made the real scan report both stones
    // as "undecodable" while this suite stayed green (measured 2026-12-31: two
    // NEW findings, seven STALE, on a clean checkout). The child runs with
    // VANT_GATE_STRICT deleted, which is the posture an operator has: the scan
    // must declare its own read-only posture, not inherit one from the harness.
    const realEnv = { ...process.env };
    delete realEnv.VANT_GATE_STRICT;
    const realRun = spawnSync(process.execPath, [SCRIPT, '--json'], { encoding: 'utf8', timeout: 240000, env: realEnv });
    let real = null;
    try { real = JSON.parse(realRun.stdout); } catch (e) { /* reported below */ }
    ok('S6 the shipped stones decode under the default gate posture (fresh 0, stale 0)',
        realRun.status === 0 && real && real.fresh.length === 0 && real.stale.length === 0 && real.known.length > 0,
        (realRun.stdout || '').slice(0, 300) + (realRun.stderr || '').slice(0, 300));
    ok('S6c a stone the scan cannot decode is a named failure, never a baseline row',
        (() => {
            const blindTree = fixtureTree({
                'models/public/vant/boot/x-p_pw.svg': '<svg><rect/></svg>\n',
                'labs/x.txt': 'nothing to see\n',
            });
            const blindBaseline = path.join(os.tmpdir(), 'vant-blind-baseline-' + process.pid + '.json');
            const blind = spawnSync(process.execPath, [SCRIPT, '--root', blindTree, '--baseline', blindBaseline, '--write'], {
                encoding: 'utf8', timeout: 60000,
            });
            const refused = blind.status === 2
                && /refusing --write/.test(blind.stderr || '')
                && /undecodable/i.test(blind.stderr || '')
                && !fs.existsSync(blindBaseline);
            fs.rmSync(blindTree, { recursive: true, force: true });
            fs.rmSync(blindBaseline, { force: true });
            return refused;
        })(), 'a blind scan must refuse to record; see stderr');
    ok('S6b the decoded stone still names the relay gate key it carries',
        !!(real && real.findings || []).some && (real.findings || []).some((f) => f.rule === 'stone-gatekey'),
        JSON.stringify((real && real.findings || []).map((f) => f.rule)));
    fs.rmSync(cliBaseline, { force: true });

    // ---- R: the owner runbook is a receipt, and its citations resolve -----
    const RUNBOOK = path.join(ROOT, 'docs', 'operations', 'shipped-stone-remint.md');
    const runbook = fs.existsSync(RUNBOOK) ? fs.readFileSync(RUNBOOK, 'utf8') : '';
    ok('R1 the re-mint runbook ships with frontmatter', /^---\nversion: [0-9.]+\npermalink: /m.test(runbook), runbook.slice(0, 60));
    ok('R2 it names every baseline row it exists to close',
        baseline.findings.every((f) => {
            const cls = f.rule;
            return new RegExp(cls.replace(/[-]/g, '\\-')).test(runbook);
        }), JSON.stringify(baseline.findings.map((f) => f.rule)));
    ok('R3 it carries the mint, the proof and the forbidden shortcut',
        /horcrux create .*--brains/.test(runbook) &&
        /shipped-secret-census\.js --write/.test(runbook) &&
        /[Dd]o not pass `--allow-secrets`/.test(runbook));
    ok('R4 it states which first-run path restores and which seeds',
        /vant start/.test(runbook) && /vant headless/.test(runbook) &&
        /seeds a starter brain/.test(runbook) && /restores the shipped stone/.test(runbook));
    // Every `file.ext:LINE` citation must land on a real, non-blank line - a
    // doc that cites the wrong line is the class the threat-model pin exists for.
    const cites = [...runbook.matchAll(/`?((?:lib|bin|scripts|web)\/[A-Za-z0-9_./-]+\.(?:js|ts|cjs|mjs)):(\d+)(?:-(\d+))?`?/g)];
    const bad = [];
    for (const m of cites) {
        const abs = path.join(ROOT, m[1]);
        if (!fs.existsSync(abs)) { bad.push(m[1] + ' (missing)'); continue; }
        const lines = fs.readFileSync(abs, 'utf8').split('\n');
        const from = Number(m[2]), to = Number(m[3] || m[2]);
        if (!lines[from - 1] || !lines[from - 1].trim() || !lines[to - 1]) bad.push(m[1] + ':' + m[2]);
    }
    ok('R5 every file:line citation in the runbook resolves to a real line', cites.length >= 8 && bad.length === 0,
        cites.length + ' cites, bad=' + JSON.stringify(bad));

    console.log(`\n  Passed:  ${pass}`);
    console.log(`  Failed:  ${fail}`);
    process.exitCode = fail === 0 ? 0 : 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
