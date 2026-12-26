#!/usr/bin/env node
/**
 * Load a TypeScript browser mirror on ANY supported node.
 *
 * Importing a `.ts` file (or spawning a child with `--experimental-strip-types`)
 * relies on node's type stripping, which arrived in 22.18. The floor lane runs
 * the FULL wall on the declared floor node (20.19), so those suites died there
 * with `Unknown file extension ".ts"` and the floor stayed red while every
 * other lane was green.
 *
 * The tree already carries `typescript` (a devDependency, and the floor job
 * runs a full `npm ci`), so the honest fix is to transpile instead of skipping:
 * the pins keep measuring the mirror on the OLDEST node, not only the newest.
 *
 * Relative imports are the trap. A mirror does `from "./error-status.ts"`, and
 * the moment the file moves to a temp dir that specifier resolves to nothing.
 * So `emit()` rewrites every relative specifier: a `.ts` sibling is emitted
 * recursively beside it (including an extensionless import that resolves to
 * a `.ts` file or a folder `index.ts`), anything else (a `.cjs` helper, a
 * `.js` module) is rewritten to an absolute `file://` URL so it resolves
 * from anywhere.
 *
 * When `typescript` is absent (a bare tree with no devDeps) both helpers fall
 * back to the runtime's own stripping, which is what a modern node does anyway.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');

function loadCompiler() {
    try {
        return require('typescript');
    } catch (e) {
        return null;
    }
}

const SPECIFIER = /(from\s+['"]|import\s+['"])(\.{1,2}\/[^'"]+)(['"])/g;

/**
 * Transpile `entry` and its relative `.ts` imports into a temp dir.
 * Returns `{ url, cleanup }`; `cleanup()` removes the temp dir.
 */
function stageTypeScript(entry) {
    const ts = loadCompiler();
    if (!ts) return { url: pathToFileURL(entry).href, cleanup() {} };

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-ts-'));
    const emitted = new Map();

    const emit = (abs) => {
        if (emitted.has(abs)) return emitted.get(abs);
        const outName = path.basename(abs).replace(/\.ts$/, '') + '.mjs';
        emitted.set(abs, outName);
        const compiled = ts.transpileModule(fs.readFileSync(abs, 'utf8'), {
            fileName: abs,
            compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
        }).outputText;
        const rewritten = compiled.replace(SPECIFIER, (m, pre, spec, post) => {
            const target = path.resolve(path.dirname(abs), spec);
            if (/\.ts$/.test(target)) return pre + './' + emit(target) + post;
            if (!/\.[cm]?[jt]s$/.test(target)) {
                if (fs.existsSync(target + '.ts')) return pre + './' + emit(target + '.ts') + post;
                if (fs.existsSync(path.join(target, 'index.ts'))) return pre + './' + emit(path.join(target, 'index.ts')) + post;
            }
            return pre + pathToFileURL(target).href + post;
        });
        fs.writeFileSync(path.join(dir, outName), rewritten);
        return outName;
    };

    const outName = emit(entry);
    return {
        url: pathToFileURL(path.join(dir, outName)).href,
        cleanup() {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
        }
    };
}

/** Import a `.ts` module in this process, on any supported node. */
async function importTypeScript(entry) {
    const staged = stageTypeScript(entry);
    try {
        return await import(staged.url);
    } finally {
        staged.cleanup();
    }
}

module.exports = { importTypeScript, stageTypeScript, fileURLToPath };
