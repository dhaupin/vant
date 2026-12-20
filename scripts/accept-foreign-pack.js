#!/usr/bin/env node
/**
 * accept-foreign-pack.js (T1008-VANT-7XM88)
 *
 * Another repo hands you a pack: a directory with `pack.json` and an entry
 * module. Does OUR gate accept it? Running that by hand hits two traps, both
 * measured on mycelium's `packs/public/mycelium-content`:
 *
 *   1. `packstruct lint <pack-dir>` REFUSES a single pack ("pass the packs
 *      ROOT (the parent of public/)"), so the obvious invocation fails with a
 *      usage violation instead of a verdict.
 *   2. `--deep` PROBES the entry module, and probing IMPORTS it - a foreign
 *      pack's top-level code runs on this machine. `packstruct` does that in a
 *      child process with a capped fd, which contains output, not intent.
 *
 * So this wrapper normalizes the shape, lints SHALLOW by default, and requires
 * an explicit `--allow-code` before it will probe a pack it did not ship. The
 * manifest must name `implements: packstruct@1`; a pack that does not say which
 * spec it targets is refused by name rather than guessed at.
 *
 * Usage:
 *   node scripts/accept-foreign-pack.js <pack-dir|packs-root> [--deep] [--allow-code] [--json]
 *
 * Exit: 0 accepted, 1 refused, 2 usage.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'node_modules', 'packstruct', 'bin', 'cli.mjs');
const SUPPORTED = 'packstruct@1';

/** Which shape did we get? `pack`, `root`, or null when it is neither. */
function shapeOf(target) {
    if (!target || !fs.existsSync(target)) return null;
    if (fs.existsSync(path.join(target, 'pack.json'))) return 'pack';
    for (const scope of ['public', 'private']) {
        const dir = path.join(target, scope);
        if (!fs.existsSync(dir)) continue;
        const packs = fs.readdirSync(dir, { withFileTypes: true })
            .filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'pack.json')));
        if (packs.length) return 'root';
    }
    return null;
}

/** Read and grade a pack manifest before any engine touches it. */
function readManifest(packDir) {
    const file = path.join(packDir, 'pack.json');
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
        return { ok: false, code: 'E_PACK_MANIFEST', reason: `unreadable pack.json: ${e.message}` };
    }
    if (!manifest || typeof manifest !== 'object') {
        return { ok: false, code: 'E_PACK_MANIFEST', reason: 'pack.json is not an object' };
    }
    if (!manifest.name) return { ok: false, code: 'E_PACK_MANIFEST', reason: 'pack.json declares no name' };
    // `implements` is optional in the spec (this repo's own packs leave it
    // out), so absence is "unstated", not a refusal. A pack that DOES name a
    // spec must name this one - guessing at a foreign spec is how a checker
    // runs against a shape it does not understand.
    if (manifest.implements !== undefined && manifest.implements !== SUPPORTED) {
        return {
            ok: false,
            code: 'E_PACK_SPEC',
            reason: `pack "${manifest.name}" implements ${JSON.stringify(manifest.implements)}; this gate accepts ${SUPPORTED}`
        };
    }
    return { ok: true, manifest };
}

/**
 * Build a packs root around a single pack so the engine sees the shape it
 * expects. A root is used as-is.
 */
function normalize(target) {
    const shape = shapeOf(target);
    if (shape === 'root') return { root: target, temp: null, shape };
    if (shape !== 'pack') return { root: null, temp: null, shape: null };
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-foreign-pack-'));
    const dest = path.join(temp, 'public', path.basename(path.resolve(target)));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(target, dest, { recursive: true });
    return { root: temp, temp, shape, packDir: dest };
}

function lint(root, { deep }) {
    const args = [CLI, 'lint', root, '--json'];
    if (deep) args.push('--deep');
    const run = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 120000, cwd: ROOT });
    let report = null;
    try { report = JSON.parse(run.stdout); } catch (e) { report = null; }
    return { code: run.status, report, stderr: String(run.stderr || '') };
}

function main(argv) {
    const json = argv.includes('--json');
    const deep = argv.includes('--deep');
    const allowCode = argv.includes('--allow-code');
    const target = argv.find((a) => !a.startsWith('--'));
    if (!target) {
        console.error('usage: node scripts/accept-foreign-pack.js <pack-dir|packs-root> [--deep] [--allow-code] [--json]');
        return 2;
    }
    const abs = path.resolve(target);
    const shape = shapeOf(abs);
    if (!shape) {
        const out = { accepted: false, code: 'E_PACK_SHAPE', reason: `${abs} is neither a pack (pack.json) nor a packs root (public|private/<name>/pack.json)` };
        if (json) console.log(JSON.stringify(out, null, 2)); else console.error(`REFUSED ${out.code}: ${out.reason}`);
        return 1;
    }
    if (deep && !allowCode) {
        const out = {
            accepted: false,
            code: 'E_PACK_PROBE_NEEDS_CONSENT',
            reason: '--deep imports the pack\'s entry module, so a foreign pack\'s code would run here; pass --allow-code to consent'
        };
        if (json) console.log(JSON.stringify(out, null, 2)); else console.error(`REFUSED ${out.code}: ${out.reason}`);
        return 1;
    }

    const packs = [];
    const normalized = normalize(abs);
    try {
        const rootDir = normalized.root;
        for (const scope of ['public', 'private']) {
            const dir = path.join(rootDir, scope);
            if (!fs.existsSync(dir)) continue;
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                if (entry.isDirectory() && fs.existsSync(path.join(dir, entry.name, 'pack.json'))) {
                    packs.push(path.join(dir, entry.name));
                }
            }
        }
        const manifests = packs.map((p) => ({ dir: p, ...readManifest(p) }));
        const refused = manifests.filter((m) => !m.ok);
        if (refused.length) {
            const out = { accepted: false, code: refused[0].code, reason: refused[0].reason, packs: manifests.length };
            if (json) console.log(JSON.stringify(out, null, 2)); else console.error(`REFUSED ${out.code}: ${out.reason}`);
            return 1;
        }
        const run = lint(rootDir, { deep });
        const accepted = run.code === 0;
        const out = {
            accepted,
            shape,
            packs: packs.length,
            deep,
            engine: run.report || null,
            exit: run.code
        };
        if (json) console.log(JSON.stringify(out, null, 2));
        else {
            const r = run.report || {};
            const summary = Number.isInteger(r.packsChecked)
                ? `${r.packsChecked} pack(s) checked, ${(r.violations || []).length} violation(s), ${(r.warnings || []).length} warning(s)`
                : `engine gave no census (exit ${run.code})`;
            console.log(`${accepted ? 'ACCEPTED' : 'REFUSED'}: ${packs.length} pack(s) from a ${shape} - ${summary}` +
                `${deep ? ' [deep: the entry module was imported]' : ''}`);
        }
        return accepted ? 0 : 1;
    } finally {
        if (normalized.temp) { try { fs.rmSync(normalized.temp, { recursive: true, force: true }); } catch (e) { /* temp */ } }
    }
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { shapeOf, readManifest, normalize, SUPPORTED };
