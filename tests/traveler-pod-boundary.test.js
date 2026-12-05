#!/usr/bin/env node
/**
 * Traveler across a POD boundary — two distinct brain roots, through the real
 * CLI file handoff (`bin/traveler.js finger --file <packet>`).
 *
 * The design intent names pods as a carrier: a station mints and advances a
 * traveler in brain A, hands the packet to a different install whose active
 * brain is B, and B LANDS it in B's own append-only pin ledger. The boundary
 * that must hold: B's landing writes B's ledger/body (never A's, never the
 * repo's models/), and a tampered packet is refused at the landing with a
 * typed error (E_TRAVELER_ADDRESS) rather than crashing or landing silently.
 *
 * This drives the CLI as a child in a throwaway tree with its own
 * models/private/{A,B}, so the operator's brain is never touched.
 *
 * Run: node tests/traveler-pod-boundary.test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { runBin, spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'traveler.js');

const results = { passed: 0, failed: 0 };

async function test(name, fn) {
    try {
        const r = await fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  ✗ ${name}: ${e.message.split('\n')[0]}`); }
}
const ok = () => ({ success: true });
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

function envFor(brain) {
    const env = { ...process.env, VANT_BRAIN: brain, VANT_BRAIN_QUIET: '1' };
    delete env.VANT_BRAIN_STRICT;
    delete env.VANT_PUBLIC_PIN;
    return env;
}

const brainDir = (tree, name) => path.join(tree, 'models', 'private', name);
const stateDir = (tree, name) => path.join(brainDir(tree, name), 'state');
const ledgerPath = (tree, name) => path.join(stateDir(tree, name), 'traveler-ledger.json');
const bodiesDir = (tree, name) => path.join(stateDir(tree, name), 'travelers');
const currentPath = (tree, name) => path.join(stateDir(tree, name), 'traveler-current.json');

function ledgerIds(tree, name) {
    try { return (JSON.parse(fs.readFileSync(ledgerPath(tree, name), 'utf8')).travelers || []).map((r) => r.id); }
    catch (e) { return []; }
}
function bodyCount(tree, name) {
    try { return fs.readdirSync(bodiesDir(tree, name)).length; }
    catch (e) { return 0; }
}
function hasBody(tree, name, id) {
    return fs.existsSync(path.join(bodiesDir(tree, name), id + '.json'));
}

async function main() {
    console.log('\n🧳 TRAVELER POD-BOUNDARY PINS (two brain roots, real CLI)\n');

    const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-traveler-pod-'));
    fs.mkdirSync(brainDir(tree, 'A'), { recursive: true });
    fs.mkdirSync(brainDir(tree, 'B'), { recursive: true });
    const handoff = path.join(tree, 'handoff.json');
    const bent = path.join(tree, 'handoff-bent.json');

    try {
        // SETUP — mint + hop in A (the sending pod), then hand the packet out.
        await runBin(BIN, ['open', '--from', 'station-a', '--title', 'pod handoff', '--data', 'job=J-1'],
            { cwd: tree, env: envFor('A'), timeoutMs: 20000, label: 'traveler open' });
        await runBin(BIN, ['hop', '--op', 'inspect', '--by', 'station-a2', '--detail', 'note=checked'],
            { cwd: tree, env: envFor('A'), timeoutMs: 20000, label: 'traveler hop' });
        const seq2 = JSON.parse(fs.readFileSync(currentPath(tree, 'A'), 'utf8'));
        fs.copyFileSync(currentPath(tree, 'A'), handoff);

        await test('a traveler minted in A lands in B\'s own brain root (finger --file)', async () => {
            assert(ledgerIds(tree, 'A').includes(seq2.id), 'setup: A never persisted the advanced packet');
            assert(!fs.existsSync(ledgerPath(tree, 'B')), 'setup: B already had a ledger');

            const out = await runBin(BIN, ['finger', '--file', handoff],
                { cwd: tree, env: envFor('B'), timeoutMs: 20000, label: 'traveler finger' });
            assert(/landed/.test(out), 'B did not report a landing: ' + out.trim());

            assert(ledgerIds(tree, 'B').includes(seq2.id), 'B ledger is missing the landed id');
            assert(hasBody(tree, 'B', seq2.id), 'B kept no body for the landed packet');
            assert(fs.existsSync(currentPath(tree, 'B')), 'B did not record a current traveler');
            assert(fs.existsSync(ledgerPath(tree, 'B') + '.sha256'), 'B did not write the ledger pin');
            return ok();
        });

        await test('B\'s own next hop stays in B (no leak back into A)', async () => {
            const out = await runBin(BIN, ['hop', '--op', 'receive', '--by', 'station-b'],
                { cwd: tree, env: envFor('B'), timeoutMs: 20000, label: 'traveler hop B' });
            const m = out.match(/new id: ([a-f0-9]{64})/);
            assert(m, 'B hop printed no new id: ' + out.trim());
            const seq3 = m[1];
            assert(hasBody(tree, 'B', seq3), 'B did not persist its own seq-3 body');
            assert(!hasBody(tree, 'A', seq3), 'B leaked its seq-3 body back into A');
            assert(!ledgerIds(tree, 'A').includes(seq3), 'B leaked its seq-3 ledger row back into A');
            return ok();
        });

        await test('a one-byte tamper is refused at the B landing (typed), and lands nothing', async () => {
            const tampered = JSON.parse(fs.readFileSync(handoff, 'utf8'));
            const t = String(tampered.slots.title);
            tampered.slots.title = t.slice(0, -1) + (t.slice(-1) === 'X' ? 'Y' : 'X');
            fs.writeFileSync(bent, JSON.stringify(tampered, null, 2));

            const beforeBodies = bodyCount(tree, 'B');
            const beforeRows = ledgerIds(tree, 'B').length;
            let refusal = null;
            try {
                await spawnCollect(process.execPath, [BIN, 'finger', '--file', bent],
                    { cwd: tree, env: envFor('B'), timeoutMs: 20000, label: 'traveler finger bent' });
            } catch (e) { refusal = e; }
            assert(refusal, 'the B-side landing ACCEPTED a tampered packet');
            assert(refusal.code === 1, 'tamper refusal exit code was ' + refusal.code + ', expected 1');
            assert(/E_TRAVELER_ADDRESS/.test(String(refusal.stderr)), 'refusal was not typed E_TRAVELER_ADDRESS: ' + String(refusal.stderr).trim());
            assert(bodyCount(tree, 'B') === beforeBodies, 'a tampered packet added a body to B');
            assert(ledgerIds(tree, 'B').length === beforeRows, 'a tampered packet appended a ledger row to B');
            return ok();
        });

        await test('finger with no --file prints a one-line fingerprint (control)', async () => {
            const out = await runBin(BIN, ['finger'],
                { cwd: tree, env: envFor('B'), timeoutMs: 20000, label: 'traveler finger current' });
            assert(/seq=\d+/.test(out), 'finger did not print a one-line summary: ' + out.trim());
            assert(/verified/.test(out), 'finger did not verify the current traveler: ' + out.trim());
            return ok();
        });
    } finally {
        fs.rmSync(tree, { recursive: true, force: true });
    }

    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}\n`);
    process.exit(results.failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error('harness error:', e); process.exit(1); });
