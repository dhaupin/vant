#!/usr/bin/env node
'use strict';
/**
 * Refuse to run an app's checks when that app's own node_modules is absent.
 *
 * THE TRAP THIS CLOSES: every app under web/ owns its toolchain (react, vite,
 * vitest, prestruct) in its OWN node_modules, but the repo root carries
 * `typescript`. So `npm --prefix web/dashboard run typecheck` on a fresh
 * checkout resolves `tsc` from the root, RUNS, and reports
 *
 *     src/frame/AccountMenu.tsx(1,45): error TS2307: Cannot find module 'react'
 *
 * which reads as broken code rather than a missing install. The same shape
 * hides in `test` (a root-level runner) and `build` (tsc runs first).
 *
 * Usage (each app's package.json puts this in front of the check):
 *     node ../../scripts/require-app-deps.js [--quiet] [<appDir>]
 *
 * Exit codes: 0 = every declared dependency resolves, 1 = an install is
 * missing (the message names the command), 2 = usage (no package.json).
 *
 * It deliberately checks PRESENCE only. Version drift is `npm ci`'s job and
 * `scripts/audit-deps.js`'s; this script exists to stop a misleading report.
 */

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');

function _fail(lines) {
    process.stderr.write(lines.join('\n') + '\n');
    process.exitCode = 1;
}

function main(argv) {
    const args = argv.slice(2);
    const quiet = args.includes('--quiet');
    const target = args.filter((a) => !a.startsWith('-'))[0] || process.cwd();
    const dir = path.resolve(target);

    const manifestPath = path.join(dir, 'package.json');
    if (!fs.existsSync(manifestPath)) {
        process.stderr.write(`[require-app-deps] no package.json in ${dir}\n` +
            'Usage: node scripts/require-app-deps.js [--quiet] [<appDir>]\n');
        process.exitCode = 2;
        return;
    }

    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (e) {
        process.stderr.write(`[require-app-deps] ${manifestPath} is not valid JSON: ${e.message}\n`);
        process.exitCode = 2;
        return;
    }

    const declared = Object.keys({ ...(manifest.dependencies || {}), ...(manifest.devDependencies || {}) });
    if (declared.length === 0) return;

    const modulesDir = path.join(dir, 'node_modules');
    const missing = declared.filter((name) => !fs.existsSync(path.join(modulesDir, name)));
    if (missing.length === 0) return;

    const app = manifest.name || path.basename(dir);
    // Name the install directory the way an operator types it: relative to the
    // repo root, which is where `npm ci --prefix <app>` is run from.
    const installDir = path.relative(REPO_ROOT, dir) || '.';
    // The misleading example is a dependency the ROOT cannot supply either -
    // `typescript` lives at the root, so naming it for a missing relay install
    // would be a false claim about what tsc reports.
    const rootHas = (name) => fs.existsSync(path.join(REPO_ROOT, 'node_modules', name));
    const example = missing.find((name) => !rootHas(name));
    const shown = missing.slice(0, 5).join(', ');
    const more = missing.length > 5 ? `, +${missing.length - 5} more` : '';

    if (quiet) {
        process.stderr.write(`[require-app-deps] ${app}: ${missing.length} dependencies are not installed; run: npm ci --prefix ${installDir}\n`);
        process.exitCode = 1;
        return;
    }

    _fail([
        '',
        `[require-app-deps] ${app} cannot run its checks: ${missing.length} of ${declared.length} dependencies are not installed.`,
        `  missing: ${shown}${more}`,
        '',
        '  This is a missing install, NOT broken code. The app\'s toolchain lives in its own',
        '  node_modules and the repo root only carries `typescript`, so a check started from',
        ...(example
            ? [`  the root reports "Cannot find module '${example}'" (or a bare "<tool>: not found")`,
               '  instead of naming the missing install.']
            : ['  the root reports a module error (or a bare "<tool>: not found") instead of',
               '  naming the missing install.']),
        '',
        '  Install them (exact-pinned, in the app directory):',
        `      npm ci --prefix ${installDir}`,
        '',
        `  CI does this in the app's own lane; see docs/operations/ci.md.`
    ]);
}

main(process.argv);
