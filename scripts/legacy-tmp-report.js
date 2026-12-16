#!/usr/bin/env node
/**
 * Report (and optionally clean) legacy tmp-space directories left beside the
 * unified handoff space.
 *
 * Legacy dirs: models/tmp-space/{myStuff,yourStuff,dropbox,tmp}
 * Target:      models/tmp-space/shared/<name>
 *
 * Dry-run is the default. `--clean` moves only regular files whose target name
 * does not already exist in shared. Existing files, directories, symlinks, and
 * anything unreadable are reported and left untouched.
 *
 * Usage:
 *   node scripts/legacy-tmp-report.js [--root <models-dir>] [--json]
 *   node scripts/legacy-tmp-report.js [--root <models-dir>] --clean [--json]
 */

'use strict';

const fs = require('fs');
const path = require('path');

const LEGACY_DIRS = ['myStuff', 'yourStuff', 'dropbox', 'tmp'];

function parseArgs(argv) {
    const out = { root: path.resolve(process.cwd(), 'models'), clean: false, json: false, help: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--root') {
            const value = argv[++i];
            if (!value) throw new Error('--root needs a directory path');
            out.root = path.resolve(value);
        } else if (a === '--clean') {
            out.clean = true;
        } else if (a === '--dry-run' || a === '--dryRun') {
            out.clean = false;
        } else if (a === '--json') {
            out.json = true;
        } else if (a === '-h' || a === '--help') {
            out.help = true;
        } else {
            throw new Error('Unknown argument: ' + a);
        }
    }
    return out;
}

function listDir(absDir) {
    const files = [];
    const skipped = [];
    for (const name of fs.readdirSync(absDir).sort()) {
        const full = path.join(absDir, name);
        let st = null;
        try { st = fs.lstatSync(full); } catch (e) {
            skipped.push({ name, reason: 'unreadable' });
            continue;
        }
        if (st.isSymbolicLink()) {
            skipped.push({ name, reason: 'symlink' });
        } else if (st.isDirectory()) {
            skipped.push({ name, reason: 'directory' });
        } else if (!st.isFile()) {
            skipped.push({ name, reason: 'not-file' });
        } else {
            files.push({ name, bytes: st.size });
        }
    }
    return { files, skipped };
}

function buildReport(root, clean) {
    const tmpSpace = path.join(root, 'tmp-space');
    const sharedDir = path.join(tmpSpace, 'shared');
    const report = {
        root,
        tmpSpace,
        shared: sharedDir,
        dryRun: !clean,
        legacyDirs: [],
        sharedIsSafe: true,
        moved: [],
        conflicts: [],
        skipped: [],
        errors: []
    };

    let sharedSt = null;
    try { sharedSt = fs.lstatSync(sharedDir, { throwIfNoEntry: false }); } catch (e) { /* reported below */ }
    if (sharedSt && (sharedSt.isSymbolicLink() || !sharedSt.isDirectory())) {
        report.sharedIsSafe = false;
        report.errors.push('shared target is not a real directory: ' + sharedDir);
        return report;
    }

    for (const legacyName of LEGACY_DIRS) {
        const abs = path.join(tmpSpace, legacyName);
        const rel = path.join('tmp-space', legacyName);
        let st = null;
        try { st = fs.lstatSync(abs, { throwIfNoEntry: false }); } catch (e) {
            report.errors.push('cannot stat ' + rel + ': ' + (e && e.message ? e.message : String(e)));
            continue;
        }
        if (!st) continue;
        if (st.isSymbolicLink()) {
            report.legacyDirs.push({ name: legacyName, path: rel, files: [], skipped: [{ name: legacyName, reason: 'symlink' }] });
            report.skipped.push({ dir: rel, name: '', reason: 'symlink' });
            continue;
        }
        if (!st.isDirectory()) {
            report.skipped.push({ dir: rel, name: '', reason: 'not-directory' });
            continue;
        }
        const listed = listDir(abs);
        const row = { name: legacyName, path: rel, files: listed.files, skipped: listed.skipped };
        report.legacyDirs.push(row);
        for (const s of listed.skipped) report.skipped.push({ dir: rel, name: s.name, reason: s.reason });

        if (!clean) continue;

        if (!report.sharedIsSafe) continue;
        try { fs.mkdirSync(sharedDir, { recursive: true }); } catch (e) {
            report.errors.push('cannot create shared dir: ' + (e && e.message ? e.message : String(e)));
            break;
        }
        const sharedSt2 = fs.lstatSync(sharedDir, { throwIfNoEntry: false });
        if (!sharedSt2 || sharedSt2.isSymbolicLink() || !sharedSt2.isDirectory()) {
            report.sharedIsSafe = false;
            report.errors.push('shared target is not a real directory: ' + sharedDir);
            break;
        }

        for (const f of listed.files) {
            const from = path.join(abs, f.name);
            const to = path.join(sharedDir, f.name);
            let targetSt = null;
            try { targetSt = fs.lstatSync(to, { throwIfNoEntry: false }); } catch (e) { /* treat as conflict below */ }
            if (targetSt) {
                report.conflicts.push({ from: path.join(rel, f.name), to: path.join('tmp-space', 'shared', f.name) });
                continue;
            }
            let srcSt = null;
            try { srcSt = fs.lstatSync(from, { throwIfNoEntry: false }); } catch (e) { /* skip */ }
            if (!srcSt || !srcSt.isFile() || srcSt.isSymbolicLink()) {
                report.skipped.push({ dir: rel, name: f.name, reason: 'changed-before-move' });
                continue;
            }
            try {
                fs.renameSync(from, to);
                report.moved.push({ from: path.join(rel, f.name), to: path.join('tmp-space', 'shared', f.name) });
            } catch (e) {
                report.errors.push('cannot move ' + path.join(rel, f.name) + ': ' + (e && e.message ? e.message : String(e)));
            }
        }
        try {
            if (fs.readdirSync(abs).length === 0) fs.rmdirSync(abs);
        } catch (e) { /* non-empty or unreadable: leave it */ }
    }
    return report;
}

function printHuman(report) {
    console.log('Tmp legacy report (' + (report.dryRun ? 'dry-run' : 'clean') + ')');
    console.log('Root: ' + report.root);
    console.log('Shared: ' + report.shared);
    if (!report.legacyDirs.length) {
        console.log('No legacy tmp-space directories found.');
    } else {
        for (const d of report.legacyDirs) {
            console.log('- ' + d.path + ' (' + d.files.length + ' file' + (d.files.length === 1 ? '' : 's') + ')');
            for (const f of d.files) console.log('    ' + f.name + ' (' + f.bytes + ' B)');
            for (const s of d.skipped) console.log('    [skip] ' + s.name + ' (' + s.reason + ')');
        }
    }
    if (report.moved.length) {
        console.log('Moved to shared:');
        for (const m of report.moved) console.log('  ' + m.from + ' -> ' + m.to);
    }
    if (report.conflicts.length) {
        console.log('Conflicts (existing shared file wins; source left in place):');
        for (const c of report.conflicts) console.log('  ' + c.from + ' -> ' + c.to);
    }
    if (report.skipped.length) {
        console.log('Skipped entries: ' + report.skipped.length + ' (see --json for details)');
    }
    for (const e of report.errors) console.error('ERROR: ' + e);
    if (report.dryRun && report.legacyDirs.length) {
        console.log('Dry-run only. Re-run with --clean to move eligible files into shared.');
    }
}

function main() {
    let args;
    try { args = parseArgs(process.argv.slice(2)); } catch (e) {
        console.error(e.message);
        process.exit(2);
    }
    if (args.help) {
        console.log('Usage: node scripts/legacy-tmp-report.js [--root <models-dir>] [--clean] [--json]');
        console.log('Default is a dry-run report of legacy myStuff/yourStuff/dropbox/tmp dirs.');
        process.exit(0);
    }
    const report = buildReport(args.root, args.clean);
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else printHuman(report);
    process.exit(report.errors.length ? 1 : 0);
}

main();
