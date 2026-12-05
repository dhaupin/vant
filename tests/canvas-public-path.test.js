#!/usr/bin/env node
/**
 * Round 17 - the canvas public half wrote into the horcrux stone directory.
 *
 * `getCanvasPath(true)` resolved to `<public>/boot`: the directory that holds
 * the encrypted brain stones (tracked in the repo, hidden from search by
 * .ignore, and scanned by boot for `-p_<password>.svg`). So
 *   - `canvas.share()` / `save({public:true})` / `embed()` wrote USER art into
 *     the shipped template (untracked pollution of a tracked tree),
 *   - `list({public:true})` reported the brain's own backups as artwork, and
 *   - art named like a stone (`myart-p_pw.svg`) became a boot decrypt
 *     candidate.
 * The public half now has its own `canvas/` dir; `boot/` stays read-only
 * stones.
 *
 * Run: node tests/canvas-public-path.test.js
 */

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const results = { passed: 0, failed: 0 };

function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  ✗ ${name}: ${e.message}`); }
}
async function testAsync(name, fn) {
    try {
        const r = await fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) { results.failed++; console.log(`  ✗ ${name}: ${e.message}`); }
}
const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

const SCRATCH = require('./scratch-brain').scratchBrain('r17-canvas-' + Date.now().toString(36));
process.env.VANT_PUBLIC_PIN = '1';

const publicRoot = path.join(ROOT, 'models', 'public', SCRATCH);
const bootDir = path.join(publicRoot, 'boot');
const stone = path.join(bootDir, 'agent-p_secret.svg');

fs.mkdirSync(bootDir, { recursive: true });
fs.mkdirSync(path.join(ROOT, 'models', 'private', SCRATCH), { recursive: true });
fs.writeFileSync(stone, '<svg><!-- a horcrux stone --></svg>');

async function main() {
    console.log('\n🗿 ART IN THE STONE DIRECTORY\n');

    const canvas = require(path.join(ROOT, 'lib', 'canvas'));

    test('the public canvas path is not the stone directory', () => {
        const p = canvas.getCanvasPath(true);
        if (path.basename(p) === 'boot') return bad('public canvas resolves to the boot/stone dir: ' + p);
        if (path.basename(p) !== 'canvas') return bad('unexpected public canvas dir: ' + p);
        const priv = canvas.getCanvasPath(false);
        return path.basename(priv) === 'canvas' ? ok() : bad('private canvas dir moved: ' + priv);
    });

    await testAsync('share() writes beside the stones, never among them', async () => {
        const before = fs.readdirSync(bootDir).sort();
        await canvas.paintSpiral({ arms: 2 });
        const out = await canvas.share('r17-art');
        if (!out || !out.filePath) return bad('share did not name a file: ' + JSON.stringify(out));
        if (!fs.existsSync(path.join(ROOT, out.filePath))) return bad('artifact missing: ' + out.filePath);
        const after = fs.readdirSync(bootDir).sort();
        if (JSON.stringify(before) !== JSON.stringify(after)) {
            return bad('the boot dir changed: ' + JSON.stringify(after));
        }
        return /[\\/]canvas[\\/]/.test(out.filePath) ? ok() : bad('artifact landed outside canvas/: ' + out.filePath);
    });

    await testAsync('list({public:true}) reports art, not the brain\'s own backups', async () => {
        const listed = await canvas.list({ public: true });
        const names = listed.map((x) => x.name);
        if (names.includes('agent-p_secret')) return bad('a horcrux stone was listed as artwork: ' + names.join(','));
        return names.includes('r17-art') ? ok() : bad('the real artifact is missing from the list: ' + names.join(','));
    });

    await testAsync('control: a stone is still discoverable as a stone (boot convention intact)', async () => {
        if (!fs.existsSync(stone)) return bad('the fixture stone vanished');
        const files = fs.readdirSync(bootDir);
        return files.includes('agent-p_secret.svg') ? ok() : bad('boot dir lost the stone');
    });

    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    console.log(`  Total:   ${results.passed + results.failed}\n`);
    process.exit(results.failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error('harness error:', e); process.exit(1); });
