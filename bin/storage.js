#!/usr/bin/env node
/**
 * Vant Storage CLI - storage status and point-in-time snapshots
 *
 * (2026-12-04, door-truth round 2) This file used to PRINT the work it did not
 * do: `set k1 v1` answered "Setting: k1 = v1" and wrote nothing, `delete` and
 * `clear` the same; `keys` and `stats` died with `ReferenceError: storage is not
 * defined` (rc=1) although docs/reference/cli.md promises `vant storage` as
 * "Storage status and stats"; and `list` named three backends ("brain",
 * "public", "private") that lib/storage does not export. Measured on the
 * pre-fix tree: `vant storage set k1 v1` -> rc 0, "Setting: k1 = v1", no file
 * written anywhere; `vant storage keys` -> rc 1, "Error: storage is not
 * defined".
 *
 * WHY THE KEY-VALUE VERBS ARE CLOSED RATHER THAN WIRED: lib/storage's
 * module-level KV factory defaults to `basePath = process.cwd()` ("file"), so a
 * `vant storage set` wired straight to it would scatter `./<key>` beside the
 * user's own files with no store behind it, and `clear` would delete them. A
 * door that writes into an unconfigured root is worse than one that names the
 * missing configuration, so those verbs refuse with exit 2 and point at the API.
 * `status`/`stats`, `list` and the snapshot verbs are real, and the snapshot
 * verbs measure and capture the RESOLVED models root (see below).
 *
 * Usage:
 *   vant storage [status]           Active brain, path, files, bytes
 *   vant storage stats              Same, with the storage module's version
 *   vant storage list               Backends lib/storage actually exports
 *   vant storage snapshot <label>   Capture the models tree (id printed)
 *   vant storage snapshots          List snapshots
 *   vant storage restore <id>       Restore tree to a snapshot
 *   vant storage unsnapshot <id>    Delete a snapshot
 */

const args = process.argv.slice(2);
const subcmd = args[0] || 'status';
const fs = require('fs');
const path = require('path');

if (args.includes('-h') || args.includes('--help') || subcmd === 'help') {
    console.log(`
Vant Storage CLI - storage status and snapshots

Usage:
  vant storage [status]         Active brain, its path, files and bytes
  vant storage stats            Status plus the storage module's version
  vant storage list             Backends lib/storage actually exports
  vant storage snapshot <label> Capture the models tree (id printed)
  vant storage snapshots        List snapshots
  vant storage restore <id>     Restore the tree to a snapshot
  vant storage unsnapshot <id>  Delete a snapshot

Point-in-time snapshots capture the models tree (the brain data git does not
track). The root used is the one the active brain resolves to, printed with
every snapshot.

Key-value verbs (get/set/delete/keys/clear) are NOT exposed by this CLI: there
is no configured store base, and lib/storage's default factory store is
process.cwd(). Use it directly:

  const { FileStorage } = require('./lib/storage');
  const store = new FileStorage({ basePath: '/path/to/your/store' });
  store.write('key', value); store.read('key'); store.delete('key');
`);
    process.exit(0);
}

/** The active brain, resolved the way every read resolves it. */
function _resolved() {
    const { resolveBrainPath } = require('../lib/brain-path-cli');
    return resolveBrainPath();
}

/** <models>/<private|public>/<brain> -> <models>; a bare path -> its parent. */
function _modelsRoot(brainPath) {
    const abs = path.resolve(brainPath); // the resolver answers cwd-relative
    const side = path.basename(path.dirname(abs));
    if (side === 'private' || side === 'public') return path.dirname(path.dirname(abs));
    return path.dirname(abs);
}

function _treeStats(root) {
    let files = 0;
    let bytes = 0;
    const walk = (dir) => {
        let ents;
        try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
        for (const ent of ents) {
            const p = path.join(dir, ent.name);
            if (ent.isDirectory()) { walk(p); continue; }
            let st;
            try { st = fs.statSync(p); } catch (e) { continue; }
            if (!st.isFile()) continue;
            files += 1;
            bytes += st.size;
        }
    };
    walk(root);
    return { files, bytes };
}

function _snapshotStore() {
    const { FileStorage } = require('../lib/storage');
    return new FileStorage({ basePath: _modelsRoot(_resolved().path) });
}

const NOT_A_STORE =
    'this CLI has no configured store, and lib/storage\'s module-level KV defaults ' +
    'to basePath = process.cwd() (writing ./<key> beside your files is not a store)';

async function run() {
    // Validate the whole argv before any snapshot/restore action. Unknown
    // flags and extra positionals used to be ignored: `storage snapshots
    // --bogus` still answered, `storage snapshot --bogus` created a snapshot
    // labelled "--bogus", and `storage restore <id> stray` still restored.
    const rest = args.slice(1);
    const unknown = rest.find((a) => typeof a === 'string' && a.startsWith('-'));
    if (unknown) {
        console.error('vant storage ' + subcmd + ': unknown option ' + unknown);
        console.error('Run: vant storage --help');
        process.exit(2);
    }
    const NO_ARG = new Set(['status', 'info', 'stats', 'list', 'ls', 'backends', 'snapshots', 'snapshot-list']);
    if (NO_ARG.has(subcmd) && rest.length > 0) {
        console.error('vant storage ' + subcmd + ' takes no arguments');
        process.exit(2);
    }
    if (subcmd === 'snapshot' && rest.length > 1) {
        console.error('Usage: vant storage snapshot [label]');
        process.exit(2);
    }
    if ((subcmd === 'restore' || subcmd === 'unsnapshot' || subcmd === 'snapshot-delete') && rest.length > 1) {
        console.error('Usage: vant storage ' + subcmd + ' <id>');
        process.exit(2);
    }
    try {
        if (subcmd === 'status' || subcmd === 'info' || subcmd === 'stats') {
            const resolved = _resolved();
            const root = _modelsRoot(resolved.path);
            const stats = _treeStats(resolved.path);
            console.log('Storage status:');
            console.log('  active brain:', path.basename(resolved.path));
            console.log('  resolved by:', resolved.source + (resolved.detail ? ' (' + resolved.detail + ')' : ''));
            console.log('  path:', path.resolve(resolved.path));
            console.log('  files:', stats.files, 'bytes:', stats.bytes);
            console.log('  models root:', root);
            for (const c of (resolved.conflicts || [])) {
                console.log('  ⚠ ' + c.key + '=' + c.value + ' disagrees with the resolved brain (not obeyed while VANT_BRAIN is set)');
            }
            if (subcmd === 'stats') {
                const storage = require('../lib/storage');
                console.log('  storage module:', storage.version || '(unversioned)');
                let snaps = 0;
                try { snaps = _snapshotStore().listSnapshots().length; } catch (e) { snaps = 0; }
                console.log('  snapshots:', snaps);
            }
        } else if (subcmd === 'list' || subcmd === 'ls' || subcmd === 'backends') {
            const storage = require('../lib/storage');
            const backends = Object.keys(storage).filter((k) => /Storage$/.test(k));
            console.log('Storage backends (exports of lib/storage):');
            for (const b of backends) console.log('  - ' + b);
            console.log('  - file (factory: getStorage("file"), basePath defaults to process.cwd())');
            console.log('  ' + NOT_A_STORE + '.');
        } else if (subcmd === 'snapshot') {
            const label = args[1] || 'manual';
            const store = _snapshotStore();
            const snap = store.snapshot(label);
            console.log(`✓ Snapshot ${snap.id}`);
            console.log(`  models root: ${store.basePath}`);
            console.log(`  files: ${snap.files}, bytes: ${snap.bytes}` + (snap.pruned ? `, pruned oldest: ${snap.pruned}` : ''));
        } else if (subcmd === 'snapshots' || subcmd === 'snapshot-list') {
            const store = _snapshotStore();
            const list = store.listSnapshots();
            if (list.length === 0) {
                console.log('No snapshots. Create one: vant storage snapshot <label>');
            } else {
                console.log('Snapshots (oldest first) from ' + store.basePath + ':');
                for (const s of list) {
                    console.log(`  ${s.id}  label=${s.label} files=${s.files}`);
                }
            }
        } else if (subcmd === 'restore') {
            const id = args[1];
            if (!id) {
                console.error('Usage: vant storage restore <id>   (list ids: vant storage snapshots)');
                process.exit(2);
            }
            const store = _snapshotStore();
            const r = store.restoreSnapshot(id);
            console.log(`✓ Restored ${r.id}: ${r.restored} file(s) written, ${r.removed} post-snapshot file(s) removed`);
            console.log(`  models root: ${store.basePath}`);
        } else if (subcmd === 'unsnapshot' || subcmd === 'snapshot-delete') {
            const id = args[1];
            if (!id) {
                console.error('Usage: vant storage unsnapshot <id>');
                process.exit(2);
            }
            const store = _snapshotStore();
            // (round 15) deleteSnapshot() returned a tautology (`removed >= 0`),
            // so a refused per-file delete still printed this ✓. It now answers
            // {ok, removed, total} and the door reads it.
            const v = store.deleteSnapshot(id);
            if (!v || v.ok !== true) {
                console.error(`✗ Snapshot ${id} NOT fully deleted (${v && v.removed}/${v && v.total} files removed)`);
                process.exit(1);
            }
            console.log(`✓ Snapshot deleted: ${id}`);
        } else if (subcmd === 'get' || subcmd === 'set' || subcmd === 'put'
            || subcmd === 'delete' || subcmd === 'rm' || subcmd === 'remove'
            || subcmd === 'keys' || subcmd === 'clear' || subcmd === 'reset' || subcmd === 'wipe') {
            // (2026-12-04) These printed their success and did nothing; see the
            // header for why they refuse instead of being wired to a cwd store.
            console.error('vant storage ' + subcmd + ': refused - ' + NOT_A_STORE + '.');
            console.error('  Use lib/storage directly: new FileStorage({ basePath }).write(key, value).');
            process.exit(2);
        } else {
            console.error('Usage: vant storage <command>   (see: vant storage --help)');
            process.exit(2);
        }
    } catch (e) {
        console.error('Error:', e.message);
        process.exit(1);
    }
}

run();
