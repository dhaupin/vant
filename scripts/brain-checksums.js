#!/usr/bin/env node
/**
 * Brain checksums CLI (vant#594).
 *
 *   node scripts/brain-checksums.js write  [tree] [--manifest <file>]
 *   node scripts/brain-checksums.js verify [tree] [--json] [--manifest <file>]
 *   node scripts/brain-checksums.js skip   [--json]
 *
 * Default tree: `models/public/vant` when it exists, else the argument is
 * required. `write` is the ONLY command that changes anything, and it only
 * writes the manifest - it never touches a brain file.
 *
 * Exit codes: 0 match, 1 divergence (missing/changed/extra/unchecked), 2 usage
 * or an unreadable tree or manifest.
 *
 * This is a report, not a gate, until someone wires it: see
 * `docs/operations/brain-integrity.md`.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
    const args = { cmd: argv[0], tree: null, json: false, manifest: null };
    const rest = argv.slice(1);
    for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === '--json') args.json = true;
        else if (a === '--manifest') {
            const value = rest[++i];
            if (!value || String(value).startsWith('-')) throw new Error('--manifest needs a file path');
            args.manifest = value;
        } else if (a.startsWith('--')) throw new Error('unknown flag: ' + a);
        else if (!args.tree) args.tree = a;
        else throw new Error('unexpected argument: ' + a);
    }
    return args;
}

function defaultTree() {
    const shipped = path.join(ROOT, 'models', 'public', 'vant');
    return fs.existsSync(shipped) ? shipped : null;
}

function usage() {
    console.error([
        'Usage:',
        '  node scripts/brain-checksums.js write  [tree] [--manifest <file>]',
        '  node scripts/brain-checksums.js verify [tree] [--json] [--manifest <file>]',
        '  node scripts/brain-checksums.js skip   [--json]',
        '',
        'Exit: 0 match, 1 divergence, 2 usage or unreadable input.'
    ].join('\n'));
    return 2;
}

function main(argv) {
    let args;
    try {
        args = parseArgs(argv);
    } catch (e) {
        console.error('brain-checksums: ' + e.message);
        return usage();
    }
    const bc = require(path.join(ROOT, 'lib', 'brain-checksums'));

    if (!args.cmd || args.cmd === 'help' || args.cmd === '--help' || args.cmd === '-h') return usage();

    if (args.cmd === 'skip') {
        if (args.tree || args.manifest) {
            console.error('brain-checksums: skip takes no tree or --manifest');
            return usage();
        }
        const list = bc.skipList();
        if (args.json) { console.log(JSON.stringify(list, null, 2)); return 0; }
        console.log('Skipped directories:');
        for (const d of list.dirs) console.log('  ' + d.name + ' - ' + d.reason);
        console.log('Skipped files:');
        for (const f of list.files) console.log('  ' + f.name + ' - ' + f.reason);
        console.log('Rule: ' + list.dotRule);
        return 0;
    }

    const tree = args.tree ? path.resolve(args.tree) : defaultTree();
    if (!tree) {
        console.error('brain-checksums: no tree given and models/public/vant does not exist');
        return usage();
    }
    if (!fs.existsSync(tree)) {
        console.error('brain-checksums: no such tree: ' + tree);
        return 2;
    }

    try {
        if (args.cmd === 'write') {
            const out = bc.writeManifest(tree, { file: args.manifest || undefined });
            const digest = bc.manifestDigest(out.manifest);
            if (args.json) {
                console.log(JSON.stringify({
                    schema: out.manifest.schema,
                    manifest: path.relative(process.cwd(), out.path),
                    rows: out.manifest.files.length,
                    digest
                }, null, 2));
                return 0;
            }
            console.log('WROTE ' + path.relative(process.cwd(), out.path));
            console.log('  rows   ' + out.manifest.files.length);
            console.log('  digest ' + digest);
            return 0;
        }

        if (args.cmd === 'verify') {
            const manifestFile = args.manifest || bc.manifestPath(tree);
            const manifest = bc.readManifest(manifestFile);
            const report = bc.verify(tree, manifest);
            if (args.json) {
                console.log(JSON.stringify(Object.assign({
                    tree: path.relative(process.cwd(), tree),
                    manifest: path.relative(process.cwd(), manifestFile)
                }, report), null, 2));
                return report.ok ? 0 : 1;
            }
            console.log('BRAIN CHECKSUMS ' + (report.ok ? 'MATCH' : 'DIVERGED'));
            console.log('  tree    ' + path.relative(process.cwd(), tree));
            console.log('  rows    ' + report.counts.rows);
            console.log('  missing ' + report.counts.missing);
            console.log('  changed ' + report.counts.changed);
            console.log('  extra   ' + report.counts.extra);
            console.log('  unread  ' + report.counts.unchecked);
            for (const rel of report.missing) console.log('  - MISSING ' + rel);
            for (const c of report.changed) console.log('  - CHANGED ' + c.relpath + ' (expected ' + c.expected.slice(0, 12) + ', actual ' + c.actual.slice(0, 12) + ')');
            for (const rel of report.extra) console.log('  - EXTRA   ' + rel);
            for (const u of report.unchecked) console.log('  - UNREAD  ' + u.relpath + ' (' + u.reason + ')');
            return report.ok ? 0 : 1;
        }
    } catch (e) {
        console.error('brain-checksums: ' + (e && e.message ? e.message : e));
        return 2;
    }
    console.error('brain-checksums: unknown command: ' + args.cmd);
    return usage();
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { main };
