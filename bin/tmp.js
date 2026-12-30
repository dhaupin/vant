#!/usr/bin/env node
/**
 * Vant Tmp CLI
 * Temp file management
 * 
 * Usage:
 *   vant tmp list                  # List temp files
 *   vant tmp clean                 # Clean temp files
 *   vant tmp create <content>      # Create temp file
 */

const args = process.argv.slice(2);
const subcmd = args[0] || 'list';

if (args.includes('-h') || args.includes('--help') || subcmd === 'help') {
    console.log(`
Vant Tmp CLI - Temp file management

Usage:
  vant tmp list                     List temp files
  vant tmp clean                    Clean temp files
  vant tmp create <content>         Create temp file
  vant tmp stats                    Show temp stats
`);
    process.exit(0);
}

// Validate the whole argv BEFORE boot/space access: `tmp clean --help` and
// `tmp clean --bogus` used to delete files, and `tmp create` with no body
// silently stored the word "temp". A refusal must touch no temp file.
const TMP_COMMANDS = new Set(['list', 'ls', 'all', 'clean', 'clear', 'wipe', 'create', 'new', 'init', 'stats', 'info', 'status']);
const tmpRest = args.slice(1);
function tmpUsageError(message) {
    if (message) console.error(message);
    console.error('Usage: vant tmp <list|clean|create <content>|stats>');
    process.exit(2);
}
if (!TMP_COMMANDS.has(subcmd)) {
    tmpUsageError('Unknown tmp command: ' + subcmd);
}
const tmpFlag = tmpRest.find((token) => typeof token === 'string' && token.startsWith('-'));
if (tmpFlag) {
    tmpUsageError('Unknown option: ' + tmpFlag);
}
const createMode = subcmd === 'create' || subcmd === 'new' || subcmd === 'init';
if (createMode) {
    if (!tmpRest.join(' ').trim()) {
        tmpUsageError('Missing content: vant tmp create needs content to store.');
    }
} else if (tmpRest.length > 0) {
    tmpUsageError('vant tmp ' + subcmd + ' takes no arguments');
}

async function run() {
    const tmp = require('../lib/tmp');
    const boot = require('../lib/boot');

    // CLI boot (pass 19 bin sweep): TmpSpace is sudo-secured, so a bare CLI
    // process (taskId 'default', never registered) got EPERM on EVERY
    // operation — the command was advertised but never worked standalone.
    // boot.init() creates the task with CLI scopes (same trust level as
    // `vant org grant`). (pass 107, F6) no global._lock wiring needed anymore —
    // lib/tmp.js requires brain-lock directly.
    // (round 52) 'delete' was missing, so `vant tmp clean` was advertised but
    // every delete refused EPERM - the count it printed was always 0 (or the
    // command exited 1 on a refusal it could never satisfy).
    try {
        await boot.init({ taskId: 'vant-cli', scopes: ['read', 'write', 'delete', 'exec'] });
    } catch (e) {
        console.error('[tmp] boot failed:', e.message);
        process.exit(1);
    }
    
    if (subcmd === 'list' || subcmd === 'ls' || subcmd === 'all') {
        const files = await tmp.list('workspace');
        if (files && files.files) {
            console.log('Temp files (' + files.space + '):', files.files.length);
            for (const f of files.files) console.log('  -', f.name);
        } else {
            console.log('Temp files:', JSON.stringify(files));
        }
    } else if (subcmd === 'clean' || subcmd === 'clear' || subcmd === 'wipe') {
        // (round 15) TmpSpace.clear() discarded delete()'s verdict and this
        // printed 'Temp files cleaned' unconditionally — even when the space
        // did not exist or every delete was refused. It now reports counts.
        const cleared = await tmp.clear('workspace');
        const removed = cleared && Number.isFinite(cleared.removed) ? cleared.removed : 0;
        const refused = cleared && Number.isFinite(cleared.refused) ? cleared.refused : 0;
        if (refused > 0) {
            console.error(`✗ ${refused} temp file(s) could NOT be removed (${removed} removed)`);
            process.exit(1);
        }
        console.log(`Temp files cleaned (${removed} removed)`);
    } else if (createMode) {
        const content = tmpRest.join(' ');
        const key = await tmp.put('workspace', 'tmp-' + Date.now().toString(36), content);
        console.log('Created temp file:', JSON.stringify(key));
    } else if (subcmd === 'stats' || subcmd === 'info' || subcmd === 'status') {
        const files = await tmp.list('workspace');
        console.log('Temp stats:');
        console.log('  Files:', files && files.files ? files.files.length : JSON.stringify(files));
        console.log('  Task:', tmp.getTaskId());
    }
}

// (round 15) `catch(console.error)` was the last line: EVERY failure in this
// CLI logged a stack and exited 0, so a script or an agent tool loop read a
// failed write as success (measured: ENOTDIR on the space dir, rc=0).
run().catch((e) => {
    console.error(e && e.message ? e.message : e);
    process.exit(1);
});
