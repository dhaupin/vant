#!/usr/bin/env node
/**
 * Round 18 - the secret-art functions read and wrote a different side of the
 * brain than everything else.
 *
 * `save()` / `load()` / `list()` all default to the brain's PRIVATE tree, but
 * `embed()` / `reveal()` / `unwrap()` defaulted to `public: true`. Two costs:
 *   - the documented flow (save -> embed -> reveal) failed at step two with
 *     `STORAGE_NOT_FOUND`, because embed looked for art on the public side;
 *   - a secret embedded with default options landed in the PUBLIC tree, the
 *     half meant for demos and sharing.
 * And `unwrap()` returned `{ chain: [] }` for art it could not decode - the
 * same shape as "this art carries no chain", so a caller could not tell a
 * refusal from an empty result.
 *
 * Run: node tests/canvas-secret-sides.test.js
 */

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

async function testAsync(name, fn) {
    try {
        const r = await fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  ✗ ${name}: ${e.message}`); }
}
const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

const SCRATCH = require('./scratch-brain').scratchBrain('r18-canvas-' + Date.now().toString(36));
process.env.VANT_PUBLIC_PIN = '1';

const publicCanvas = path.join(ROOT, 'models', 'public', SCRATCH, 'canvas');
const privateCanvas = path.join(ROOT, 'models', 'private', SCRATCH, 'canvas');
fs.mkdirSync(path.join(ROOT, 'models', 'private', SCRATCH), { recursive: true });
fs.mkdirSync(path.join(ROOT, 'models', 'public', SCRATCH), { recursive: true });

async function main() {
    console.log('\n🔐 WHICH SIDE OF THE BRAIN\n');

    const canvas = require(path.join(ROOT, 'lib', 'canvas'));
    await canvas.paintSpiral({ arms: 2 });

    // ---------- R18-1: the defaults agree ----------
    await testAsync('save -> embed -> reveal works with NO options', async () => {
        const saved = await canvas.save('r18-art');
        if (!saved || !saved.filePath) return bad('save failed: ' + JSON.stringify(saved));
        const emb = await canvas.embed('r18-art', 'the-secret', 'pw');
        if (!emb || !emb.embedded) return bad('embed failed: ' + JSON.stringify(emb));
        const rev = await canvas.reveal('r18-art', 'pw');
        if (!rev || rev.message !== 'the-secret') return bad('reveal answered ' + JSON.stringify(rev));
        return ok();
    });

    await testAsync('the default flow keeps the secret on the private side', async () => {
        const publicFiles = fs.existsSync(publicCanvas) ? fs.readdirSync(publicCanvas) : [];
        if (publicFiles.some((f) => f.startsWith('r18-art'))) {
            return bad('the embedded artifact landed in the PUBLIC tree: ' + publicFiles.join(','));
        }
        const priv = path.join(privateCanvas, 'r18-art.svg');
        if (!fs.existsSync(priv)) return bad('no private artifact at ' + path.relative(ROOT, priv));
        return ok();
    });

    // ---------- R18-2: unwrap names why it stopped ----------
    await testAsync('unwrap names an undecodable stop instead of an empty chain', async () => {
        const out = await canvas.unwrap('r18-art');
        if (!out || !Array.isArray(out.chain)) return bad('no chain array');
        if (out.chain.length) return bad('decoded a chain without the filename convention');
        return out.reason === 'undecodable' ? ok() : bad('stop reason was ' + JSON.stringify(out.reason));
    });

    await testAsync('unwrap names a missing artifact', async () => {
        const out = await canvas.unwrap('r18-no-such-art');
        return out && out.reason === 'not_found' ? ok() : bad('stop reason was ' + JSON.stringify(out && out.reason));
    });

    await testAsync('control: an art named with the p_ convention still unwraps', async () => {
        await canvas.save('p_pw');
        await canvas.embed('p_pw', 'chained-secret', 'pw');
        const out = await canvas.unwrap('p_pw');
        if (!out || !out.chain || out.chain.length !== 1) return bad('chain: ' + JSON.stringify(out));
        if (out.chain[0].message !== 'chained-secret') return bad('message: ' + JSON.stringify(out.chain[0]));
        return ok();
    });

    // ---------- control: the explicit public side still works ----------
    await testAsync('control: {public:true} still round-trips on the public side', async () => {
        await canvas.save('r18-pub', { public: true });
        await canvas.embed('r18-pub', 'public-secret', 'pw', { public: true });
        const rev = await canvas.reveal('r18-pub', 'pw', { public: true });
        if (!rev || rev.message !== 'public-secret') return bad('public reveal: ' + JSON.stringify(rev));
        const files = fs.readdirSync(publicCanvas);
        return files.includes('r18-pub.svg') ? ok() : bad('nothing on the public side: ' + files.join(','));
    });

    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}\n`);
    process.exit(results.failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error('harness error:', e); process.exit(1); });
