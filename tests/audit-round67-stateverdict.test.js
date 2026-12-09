#!/usr/bin/env node
/**
 * Round 67 lane 5 - the state layer's "corruption read as absence".
 *
 * Two surfaces in `lib/state/` answered a damage question with an absence
 * answer:
 *
 *   L5-1  `lib/state/genesis-snapshot.js` `_loadRegistry()` swallowed
 *         hydrate()'s `{ applied:false, reason:'corrupt'|'unmarked' }`, so a
 *         damaged manifest registry became `{ manifests:{} }`. `loadSnapshot`
 *         then answered "no stored manifest matches <id>"
 *         (`E_SNAPSHOT_ABSENT`) - a corrupted history read as "nothing was
 *         ever recorded".
 *
 *   L5-2  Both cell-value write paths hydrated inside `catch {}` and kept the
 *         default `{}`/`{cells:{}}`, then persisted over the whole store:
 *         `recordSnapshot` wrote ONLY the new manifest's row, and
 *         `resumeSnapshot({materialize:true})` did the same after the escrow
 *         draw had already been charged. Every other manifest's recorded
 *         values were dropped, and the caller was told `ok:true`.
 *
 *   L5-3  `lib/state/seeds.js` `resolveUniverse({configPath})` wrapped the
 *         read AND the parse in one catch that fell through to the fixed
 *         default universe constant. A corrupt or unreadable config therefore
 *         derived a DIFFERENT universe - and every address derived from it -
 *         so facts written under the real universe read as ABSENT.
 *
 * Pins that fail on the pre-fix tree: T1, T2, T3, T4. T5/T6 are the controls
 * (a genuinely missing config still takes the default; a healthy store keeps
 * both manifest rows).
 *
 * Each pin runs in its own child process with cwd = a fresh temp dir, so the
 * brain-scoped `models/private/vant/state/` it writes belongs to the pin.
 *
 * Run: node tests/audit-round67-stateverdict.test.js
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const GS = JSON.stringify(path.join(ROOT, 'lib', 'state', 'genesis-snapshot.js'));
const SEEDS = JSON.stringify(path.join(ROOT, 'lib', 'state', 'seeds.js'));

const results = { passed: 0, failed: 0 };

function runChild(body) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r67-l5-'));
    try {
        const script =
            'const fs = require("fs"); const path = require("path");\n' +
            'const out = {};\n' +
            '(async () => {\n' + body + '\n})().then(() => { console.log("RESULT " + JSON.stringify(out)); })\n' +
            '  .catch((e) => { console.log("RESULT " + JSON.stringify({ thrown: true, message: e && e.message, code: e && e.code })); });\n';
        const r = spawnSync(process.execPath, ['-e', script], {
            cwd: dir,
            encoding: 'utf8',
            timeout: 30000,
            env: {
                ...process.env,
                VANT_BRAIN: '',
                VANT_GATE_QUIET: '1',
                VANT_TMP_ROOT: path.join(dir, 'tmp-space'),
                LANG: 'C'
            }
        });
        const m = /RESULT (\{.*\})/.exec(String(r.stdout || ''));
        if (!m) return { error: 'child: ' + String(r.stdout || '').slice(-200) + ' ' + String(r.stderr || '').slice(0, 400) };
        return JSON.parse(m[1]);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function test(name, fn) {
    try {
        const r = fn();
        if (r && r.success) { results.passed++; console.log('  \u2713 ' + name); }
        else { results.failed++; console.log('  \u2717 ' + name + ': ' + ((r && r.error) || 'assertion failed')); }
    } catch (e) {
        results.failed++;
        console.log('  \u2717 ' + name + ': ' + e.message);
    }
}

const ok = () => ({ success: true });
const bad = (m) => ({ success: false, error: m });

console.log('\n\ud83d\uddc3  THE STATE LAYER DISTINGUISHES DAMAGE FROM ABSENCE\n');

// ---- L5-1: a corrupt manifest registry is a DENIAL, not "no such manifest" ----
test('R67-L5-T1 a corrupt manifest registry refuses E_STATE_READ (not "no manifest matches")', () => {
    const o = runChild([
        'fs.mkdirSync("models/private/vant/state", { recursive: true });',
        'fs.writeFileSync("models/private/vant/state/universe-manifests.json", "{ this is not json");',
        'const gs = require(' + GS + ');',
        'out.result = gs.loadSnapshot({ id: "deadbeef" });'
    ].join('\n'));
    if (o.error) return bad(o.error);
    if (!o.result) return bad('no result: ' + JSON.stringify(o));
    if (o.result.code !== 'E_STATE_READ') return bad('code ' + o.result.code + ': ' + o.result.error);
    if (!/damaged|corrupt|unreadable/i.test(o.result.error || '')) return bad('cause not named: ' + o.result.error);
    return ok();
});

// ---- L5-2a: recording over a damaged cell store must not overwrite it ----
test('R67-L5-T2 recordSnapshot refuses a damaged cell store instead of writing one row over it', () => {
    const o = runChild([
        'const gs = require(' + GS + ');',
        'const snap = gs.genesisSnapshot({ name: "probe-l5" });',
        'fs.mkdirSync("models/private/vant/state", { recursive: true });',
        'fs.writeFileSync("models/private/vant/state/universe-cells.json", "not-json-at-all");',
        'const values = {}; values[snap.cells[0]] = "keep-me";',
        'out.result = gs.recordSnapshot({ name: "probe-l5", values });',
        'out.cellBytes = fs.readFileSync("models/private/vant/state/universe-cells.json", "utf8");'
    ].join('\n'));
    if (o.error) return bad(o.error);
    if (!o.result) return bad('no result: ' + JSON.stringify(o));
    if (o.result.ok !== false) return bad('reported success over a corrupt store: ' + JSON.stringify(o.result));
    if (o.result.code !== 'E_STATE_READ') return bad('code ' + o.result.code + ': ' + o.result.error);
    if (o.cellBytes !== 'not-json-at-all') return bad('the corrupt store was overwritten: ' + String(o.cellBytes).slice(0, 80));
    return ok();
});

// ---- L5-2b: a resume over a damaged cell store names the damage ----
test('R67-L5-T3 resumeSnapshot(materialize) on a damaged cell store says damaged, not "no values"', () => {
    const o = runChild([
        'const gs = require(' + GS + ');',
        'const fs2 = require("fs");',
        'const snap = gs.genesisSnapshot({ name: "probe-l5r" });',
        'const values = {}; values[snap.cells[0]] = "abc";',
        'const rec = gs.recordSnapshot({ name: "probe-l5r", values });',
        'out.recorded = rec.ok === true;',
        'out.manifestId = rec.manifestId;',
        'fs2.writeFileSync("models/private/vant/state/universe-cells.json", "{ damaged");',
        'out.result = await gs.resumeSnapshot({ id: rec.manifestId, materialize: true });'
    ].join('\n'));
    if (o.error) return bad(o.error);
    if (!o.recorded) return bad('setup: the manifest was not recorded');
    if (!o.result) return bad('no result: ' + JSON.stringify(o));
    if (o.result.ok !== false) return bad('resume reported success over a damaged store');
    if (o.result.code !== 'E_STATE_READ') return bad('code ' + o.result.code + ': ' + o.result.error);
    if (/no recorded cell values/i.test(o.result.error || '')) return bad('damage was reported as absence: ' + o.result.error);
    return ok();
});

// ---- L5-3: a corrupt universe config does not silently change the universe ----
test('R67-L5-T4 a corrupt universe config refuses instead of falling back to the default universe', () => {
    const o = runChild([
        'const seeds = require(' + SEEDS + ');',
        'fs.writeFileSync("universe.json", "{ corrupt");',
        'out.defaultHex = seeds.resolveUniverse({}).toString("hex");',
        'try {',
        '  const u = seeds.resolveUniverse({ configPath: path.join(process.cwd(), "universe.json") });',
        '  out.got = u.toString("hex");',
        '} catch (e) { out.code = e.code; out.message = e.message; }'
    ].join('\n'));
    if (o.error) return bad(o.error);
    if (o.code !== 'E_SEED_CONFIG') return bad('no typed refusal (got=' + String(o.got).slice(0, 16) + ' default=' + String(o.defaultHex).slice(0, 16) + ')');
    return ok();
});

// ---- CONTROLS ----
test('R67-L5-T5 CONTROL: a missing universe config still takes the documented default', () => {
    const o = runChild([
        'const seeds = require(' + SEEDS + ');',
        'out.defaultHex = seeds.resolveUniverse({}).toString("hex");',
        'out.missingHex = seeds.resolveUniverse({ configPath: path.join(process.cwd(), "no-such-config.json") }).toString("hex");',
        'fs.writeFileSync("universe.json", JSON.stringify({ universeSeed: "explicit-seed" }));',
        'out.explicitHex = seeds.resolveUniverse({ configPath: path.join(process.cwd(), "universe.json") }).toString("hex");'
    ].join('\n'));
    if (o.error) return bad(o.error);
    if (o.missingHex !== o.defaultHex) return bad('a missing config changed the universe');
    if (o.explicitHex === o.defaultHex) return bad('a VALID config was ignored');
    return ok();
});

test('R67-L5-T6 CONTROL: a healthy cell store keeps every manifest row it already had', () => {
    const o = runChild([
        'const gs = require(' + GS + ');',
        'const a = gs.genesisSnapshot({ name: "keep-a" });',
        'const va = {}; va[a.cells[0]] = "A";',
        'const ra = gs.recordSnapshot({ name: "keep-a", values: va });',
        'const b = gs.genesisSnapshot({ name: "keep-b" });',
        'const vb = {}; vb[b.cells[0]] = "B";',
        'const rb = gs.recordSnapshot({ name: "keep-b", values: vb });',
        'out.a = ra.ok === true; out.b = rb.ok === true;',
        'out.cells = JSON.parse(fs.readFileSync("models/private/vant/state/universe-cells.json", "utf8")).cells;',
        'out.ids = Object.keys(out.cells || {});'
    ].join('\n'));
    if (o.error) return bad(o.error);
    if (!o.a || !o.b) return bad('a healthy record refused');
    if (!Array.isArray(o.ids) || o.ids.length !== 2) return bad('expected both manifest rows, got ' + JSON.stringify(o.ids));
    return ok();
});

console.log('\n' + results.passed + ' passed, ' + results.failed + ' failed');
process.exit(results.failed ? 1 : 0);
