#!/usr/bin/env node
/**
 * Vant Brain Mode CLI
 * Switch between brain sources
 * 
 * Usage:
 *   vant brain mode           # Show current mode
 *   vant brain mode <mode>   # Set mode (dual|public|private|remote)
 *   vant brain modes         # List available modes
 *   vant brain pipeline      # Show pipeline for current mode
 */

const brain = require('../lib/brain');
const fs = require('fs');
const path = require('path');
// (#604) brain content is agent-authored: sanitise at print, never the pipe.
const term = require('../lib/term');

// A token that starts with `-` is a FLAG, never a value (T1050).
const _pos = require('../lib/cli-args').positionals;
const _isFlag = require('../lib/cli-args').isFlag;
// T1239-VANT-ASRSW: normal CLI output is quiet by default; pipeline INFO
// diagnostics stay hidden unless a log level is set explicitly.
require('../lib/audit').quietUnlessDetailed(false);
const args = process.argv.slice(2);
const subcmd = args[0] || 'mode';
const _VALID_MODES = ['dual', 'public', 'private', 'remote'];

function _failUsage(message, usage) {
    if (message) console.error(message);
    if (usage) console.error('Usage: ' + usage);
    process.exit(2);
}

/** Read `--name value` or `--name=value`; null when absent or not a number. */
function _numFlag(name) {
    const at = args.findIndex((a) => a === name || a.startsWith(name + '='));
    if (at === -1) return null;
    const raw = args[at].includes('=') ? args[at].slice(name.length + 1) : args[at + 1];
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/** Read `--name value` / `--name=value` as a string. */
function _flagValue(name) {
    const at = args.findIndex((a) => a === name || a.startsWith(name + '='));
    if (at === -1) return null;
    const raw = args[at].includes('=') ? args[at].slice(name.length + 1) : args[at + 1];
    return raw === undefined || raw === '' || String(raw).startsWith('--') ? null : String(raw);
}

/** (vant#626) compact/restore rewrite brain files: they ask the write gate. */
function _checkWrite(operation) {
    require('../lib/gate').requireCapability('canWrite', { scope: 'brain-cli', operation });
}

function _mib(bytes) {
    return (Number(bytes) / (1024 * 1024)).toFixed(1) + ' MiB';
}

/**
 * `vant brain delete <name>` (vant#579): remove a whole brain from disk.
 *
 * `vant brain pop` only leaves the stack; until now the documented way to
 * remove a brain's files was a manual `rm -rf` of `models/private/<name>` and
 * `models/public/<name>`, with no name check, no containment check and no
 * stack repair. This is that command, as a plan unless `--yes` is passed.
 *
 * Refusals: a name that is not one safe path segment, the ACTIVE brain (switch
 * first - the pointer would name a directory that is gone), and nothing found.
 *
 * No receipt is written. A whole-brain delete removes the audit ledger with
 * the brain, so the record of it is the operator's git history. Named-file and
 * subject erasure keep their receipts (lib/erasure.js, bin/subject.js).
 */
function _brainDelete() {
    const usage = 'vant brain delete <name> [--yes]';
    const rest = args.slice(1);
    let yes = false;
    const pos = [];
    for (const a of rest) {
        if (a === '--yes' || a === '-y') { yes = true; continue; }
        if (_isFlag(a)) _failUsage('Unknown option: ' + a, usage);
        pos.push(a);
    }
    if (!pos[0]) _failUsage('Missing brain name.', usage);
    if (pos.length > 1) _failUsage('Unexpected argument: ' + pos[1], usage);
    const name = pos[0];
    if (!brain.isValidBrainSegment(name)) {
        console.error('brain delete: refused (E_BRAIN_NAME): "' + name + '" is not one safe path segment.');
        console.error('Run `vant brain list` to see valid brain names.');
        process.exit(1);
    }
    if (name === brain.currentBrain()) {
        console.error('brain delete: refused (E_BRAIN_ACTIVE): ' + name + ' is the active brain; switch to another brain first');
        process.exit(1);
    }
    const roots = [path.resolve('models', 'private'), path.resolve('models', 'public')];
    const targets = [];
    for (const root of roots) {
        const dir = path.resolve(root, name);
        // The segment check already refuses `..` and separators; this is the
        // belt for a name that survives it (case folding, encoded input).
        if (dir !== path.join(root, name) || !dir.startsWith(root + path.sep)) {
            console.error('brain delete: refused (E_BRAIN_ROOT): ' + name + ' resolves outside ' + root);
            process.exit(1);
        }
        if (fs.existsSync(dir)) targets.push({ root, dir });
    }
    if (!targets.length) {
        console.error('brain delete: refused (BRAIN_NOT_FOUND): no models/private/' + name + ' or models/public/' + name);
        console.error('Run `vant brain list` to see available brains.');
        process.exit(1);
    }

    let files = 0;
    let bytes = 0;
    for (const t of targets) {
        for (const entry of fs.readdirSync(t.dir, { recursive: true, withFileTypes: true })) {
            if (!entry.isFile()) continue;
            files++;
            try { bytes += fs.statSync(path.join(entry.parentPath || entry.path, entry.name)).size; } catch (e) { /* a racing delete is not a plan fault */ }
        }
    }

    const shown = targets.map((t) => path.relative(process.cwd(), t.dir)).join(', ');
    if (!yes) {
        console.log('\nbrain delete: PLAN for ' + name + ' - nothing was deleted');
        console.log('  paths:  ' + shown);
        console.log('  files:  ' + files + ', ' + bytes + ' B');
        console.log('  stack:  ' + (brain.getStack().includes(name) ? 'popped after the delete' : 'not on the stack'));
        console.log('\n  re-run with --yes to delete these files.');
        return;
    }

    const removed = [];
    const failed = [];
    for (const t of targets) {
        try { fs.rmSync(t.dir, { recursive: true, force: false }); removed.push(t.dir); }
        catch (e) { failed.push({ dir: t.dir, error: e.code || e.message }); }
    }
    // Only a brain whose directories are gone leaves the stack: a half-removed
    // brain stays listed, so the next boot does not point at a broken tree.
    const stackPeek = brain.getStack();
    let stack = stackPeek;
    if (stackPeek.includes(name) && !failed.length) stack = brain.removeBrain(name);
    const residue = targets.filter((t) => fs.existsSync(t.dir)).map((t) => t.dir);

    console.log('\nbrain delete: ' + (failed.length ? 'PARTIAL' : 'deleted') + ' ' + name);
    for (const d of removed) console.log('  removed: ' + path.relative(process.cwd(), d));
    for (const f of failed) console.log('  FAILED:  ' + path.relative(process.cwd(), f.dir) + ' (' + f.error + ')');
    console.log('  files:   ' + files + ', ' + bytes + ' B');
    console.log('  stack:   [' + stack.join(', ') + ']' + (stackPeek.includes(name) && !failed.length ? ' (popped)' : ''));
    if (residue.length) {
        console.error('  residue: ' + residue.map((d) => path.relative(process.cwd(), d)).join(', ') + ' still exists');
        process.exit(1);
    }
    if (failed.length) process.exit(1);
    console.log('  residue: none');
}

function _levelNote(level) {
    if (level === 'hard') return 'OVER the hard ceiling - writes refuse with E_BRAIN_QUOTA. Run: vant brain compact';
    if (level === 'soft') return 'over the soft ceiling - writes continue. Run: vant brain compact';
    return 'within the soft ceiling';
}

/** Print a quarantine report (vant#622): inert until adopted. */
function _printImportReport(rep) {
    console.log('\n  staged:   ' + rep.stagedName + '   (INERT - not in the stack; the active brain was not touched)');
    console.log('  path:     ' + rep.path);
    console.log('  files:    ' + rep.files + ', ' + rep.bytes + ' B');
    const prov = rep.provenance || {};
    if (prov.source) console.log('  source:   ' + term.output(prov.source, { maxLength: 200 }));
    if (prov.importer) console.log('  importer: ' + term.output(prov.importer, { maxLength: 120 }));
    if (rep.digest) console.log('  digest:   ' + String(rep.digest).slice(0, 16) + '...');
    const block = (label, rows, fmt) => {
        if (!rows.length) return;
        console.log('\n  ' + label + ' (' + rows.length + '):');
        for (const row of rows.slice(0, 20)) console.log('    - ' + fmt(row));
        if (rows.length > 20) console.log('    ... and ' + (rows.length - 20) + ' more');
    };
    block('Island definitions', rep.islands, (r) => r.rel + ' (' + r.reason + ')');
    block('External references', rep.externalRefs, (r) => r.url + '  in ' + r.rel);
    block('Executable-adjacent', rep.executableAdjacent, (r) => r.rel + ' (' + r.reason + ')');
    block('Injection-shaped text', rep.tainted, (r) => r.rel + ' (' + r.reason + ')');
    console.log('\n  ' + rep.message);
}

if (args.includes('-h') || args.includes('--help') || subcmd === 'help') {
    console.log(`
Vant Brain Mode CLI - Brain source switching

Usage:
  vant brain mode [dual|public|private|remote]  Show or set brain source mode
  vant brain modes                              List available modes
  vant brain pipeline [mode]                    Show pipeline for mode
  vant brain current [--json]                   Active brain, path, source, mode
  vant brain list                               List private and public brains
  vant brain stack                              Show the brain stack
  vant brain push <name> [private|public]       Push a brain onto the stack
  vant brain pop <name>                         Remove a brain from the stack
  vant brain switch <name> [private|public]     Switch to an existing brain
  vant brain load <name> [private|public]       Load a brain
  vant brain merge <key>                        Show same-key entries across brains
  vant brain geo [list|load <barcode>|store <key> <json>|search <key>]
  vant brain set <currentBrain|mode> <value>    Persist currentBrain or mode
  vant brain get <currentBrain|mode|stack>      Read a persisted value
  vant brain size [--json] [--lines] [--top <n>]  Bytes, files, and lines vs ceilings
  vant brain compact [--dry-run] [--min-bytes <n>] [--json]
                                                Reversible digest of large files
  vant brain restore [batch] [--file <rel>] [--drop-archive] [--json]
                                                Restore archived originals
  vant brain archives [--json]                  List archive batches
  vant brain import <src> --name <name> [--from <label>] [--by <who>] [--json]
                                                Stage a foreign brain in quarantine
  vant brain imports [name] [--json]            List staged imports, or report one
  vant brain adopt <name> [--to <brain>] [--yes] [--by <who>] [--from <source>] [--json]
                                                Promote a staged import
  vant brain delete <name> [--yes]              Delete a brain's directories

Modes:
  dual    - Private overrides public (default)
  public  - Only public brain
  private - Only private brain  
  remote  - Remote brain source
`);
    process.exit(0);
}

// Multi-brain commands
async function runMultiBrain() {
    const brain = require('../lib/brain');
    
    if (subcmd === 'list' || subcmd === 'ls') {
        const rest = args.slice(1);
        const badFlag = rest.find((a) => _isFlag(a));
        if (badFlag) _failUsage('Unknown option: ' + badFlag, 'vant brain list');
        if (_pos(args).slice(1).length) _failUsage('Unexpected argument: ' + _pos(args).slice(1)[0], 'vant brain list');
        const dirs = brain.brainDirs();
        console.log('\nBrains:');
        if (dirs.private) {
            console.log('  Private:');
            for (const b of dirs.private) {
                console.log('    -', b);
            }
        }
        if (dirs.public) {
            console.log('  Public:');
            for (const b of dirs.public) {
                console.log('    -', b);
            }
        }
    } else if (subcmd === 'stack') {
        const rest = args.slice(1);
        const badFlag = rest.find((a) => _isFlag(a));
        if (badFlag) _failUsage('Unknown option: ' + badFlag, 'vant brain stack');
        if (_pos(args).slice(1).length) _failUsage('Unexpected argument: ' + _pos(args).slice(1)[0], 'vant brain stack');
        const stack = brain.getStack();
        console.log('\nCurrent stack:');
        for (const b of stack) {
            console.log('  -', b);
        }
    } else if (subcmd === 'push') {
        const usage = 'vant brain push <name> [private|public]';
        const rest = args.slice(1);
        const badFlag = rest.find((a) => _isFlag(a));
        if (badFlag) _failUsage('Unknown option: ' + badFlag, usage);
        const pos = _pos(args).slice(1);
        if (!pos[0]) _failUsage('Missing brain name.', usage);
        if (pos.length > 2) _failUsage('Unexpected argument: ' + pos[2], usage);
        const type = pos[1] || 'private';
        if (type !== 'private' && type !== 'public') _failUsage('Invalid scope "' + type + '" (use private or public).', usage);
        const result = brain.pushBrain(pos[0], type);
        console.log('\nPushed to stack:', result);
    } else if (subcmd === 'pop') {
        const usage = 'vant brain pop <name>';
        const rest = args.slice(1);
        const badFlag = rest.find((a) => _isFlag(a));
        if (badFlag) _failUsage('Unknown option: ' + badFlag, usage);
        const pos = _pos(args).slice(1);
        if (!pos[0]) _failUsage('Missing brain name.', usage);
        if (pos.length > 1) _failUsage('Unexpected argument: ' + pos[1], usage);
        if (!brain.getStack().includes(pos[0])) {
            console.error('Brain "' + pos[0] + '" is not on the stack. Run `vant brain stack` to see the current stack.');
            process.exit(1);
        }
        const result = brain.removeBrain(pos[0]);
        console.log('\nPopped from stack:', result);
    } else if (subcmd === 'delete' || subcmd === 'rm') {
        _brainDelete();
    } else if (subcmd === 'switch') {
        const usage = 'vant brain switch <name> [private|public]';
        const rest = args.slice(1);
        const badFlag = rest.find((a) => _isFlag(a));
        if (badFlag) _failUsage('Unknown option: ' + badFlag, usage);
        const pos = _pos(args).slice(1);
        if (!pos[0]) _failUsage('Missing brain name.', usage);
        if (pos.length > 2) _failUsage('Unexpected argument: ' + pos[2], usage);
        const type = pos[1] || 'private';
        if (type !== 'private' && type !== 'public') _failUsage('Invalid scope "' + type + '" (use private or public).', usage);
        const result = brain.switchBrain(pos[0], type);
        console.log('\nSwitched to:', result);
    } else if (subcmd === 'load') {
        const usage = 'vant brain load <name> [private|public]';
        const rest = args.slice(1);
        const badFlag = rest.find((a) => _isFlag(a));
        if (badFlag) _failUsage('Unknown option: ' + badFlag, usage);
        const pos = _pos(args).slice(1);
        if (!pos[0]) _failUsage('Missing brain name or key.', usage);
        if (pos.length > 2) _failUsage('Unexpected argument: ' + pos[2], usage);
        const type = pos[1] || 'private';
        if (type !== 'private' && type !== 'public') _failUsage('Invalid scope "' + type + '" (use private or public).', usage);
        const result = await brain.load(pos[0], { type });
        if (!result || result.error) {
            console.error('Brain load failed for "' + pos[0] + '": ' + ((result && result.error) || 'not found'));
            console.error('Run `vant brain list` to see available brains, or `vant onboard files` to see brain files.');
            process.exit(1);
        }
        console.log('\nLoaded:', result);
    } else if (subcmd === 'merge') {
        const usage = 'vant brain merge <key>';
        const rest = args.slice(1);
        const badFlag = rest.find((a) => _isFlag(a));
        if (badFlag) _failUsage('Unknown option: ' + badFlag, usage);
        const pos = _pos(args).slice(1);
        if (!pos[0]) _failUsage('Missing key.', usage);
        if (pos.length > 1) _failUsage('Unexpected argument: ' + pos[1], usage);
        const result = await brain.merge([pos[0]]);
        if ((result.errors && result.errors.length) || Object.keys(result.results || {}).length === 0) {
            console.error('Not found in any brain: ' + pos[0]);
            console.error('Run `vant brain list` to see available brains, then check the key name.');
            process.exit(1);
        }
        console.log('\nMerged:');
        for (const [key, values] of Object.entries(result.results)) {
            console.log('  ', key + ':');
            for (const v of values) {
                console.log('    -', v.brain, ':', term.output(v.content, { maxLength: 50 }) + '...');
            }
        }
    } else if (subcmd === 'geo' || subcmd === 'geometry') {
        const usage = 'vant brain geo [list|load <barcode>|store <key> <json>|search <key>]';
        const rest = args.slice(1);
        const badFlag = rest.find((a) => _isFlag(a));
        if (badFlag) _failUsage('Unknown option: ' + badFlag, usage);
        const geoPos = _pos(args).slice(1);
        const geoCmd = geoPos[0] || 'list';
        const geoArgs = geoPos.slice(1);
        if (geoCmd === 'list') {
            if (geoArgs.length) _failUsage('Unexpected argument: ' + geoArgs[0], 'vant brain geo list');
            const dirs = brain.geoList();
            console.log('\nGeometry storage:');
            for (const d of dirs) {
                console.log('  ', d);
            }
        } else if (geoCmd === 'load') {
            if (!geoArgs[0]) _failUsage('Missing barcode.', 'vant brain geo load <barcode>');
            if (geoArgs.length > 1) _failUsage('Unexpected argument: ' + geoArgs[1], usage);
            const result = await brain.geoLoad(geoArgs[0]);
            console.log('\nLoaded:', JSON.stringify(result, null, 2));
        } else if (geoCmd === 'store') {
            if (!geoArgs[0] || geoArgs[1] === undefined) _failUsage('Missing key or JSON value.', 'vant brain geo store <key> <json>');
            if (geoArgs.length > 2) _failUsage('Unexpected argument: ' + geoArgs[2], usage);
            let parsed;
            try { parsed = JSON.parse(geoArgs[1]); }
            catch (e) { _failUsage('Invalid JSON value: ' + e.message, 'vant brain geo store <key> <json>'); }
            const result = await brain.geoStore(geoArgs[0], parsed);
            console.log('\nStored:', result);
        } else if (geoCmd === 'search') {
            // (pass 189) Was a literal '(search not implemented)' stub while
            // geoList() already returned the barcodes. A geo "key" is a
            // directory name derived from content hash — search = substring
            // filter over that list (client-side, honest).
            if (!geoArgs[0]) _failUsage('Missing search key.', 'vant brain geo search <key>');
            if (geoArgs.length > 1) _failUsage('Unexpected argument: ' + geoArgs[1], usage);
            const dirs = brain.geoList();
            const needle = geoArgs[0].toLowerCase();
            const hits = dirs.filter(d => d.toLowerCase().includes(needle));
            console.log('\nSearching for:', geoArgs[0]);
            console.log(`  ${hits.length} / ${dirs.length} barcode(s) match`);
            for (const d of hits) console.log('  ', d);
            if (hits.length === 0) {
                console.error('✗ No geometry keys match: ' + geoArgs[0]);
                process.exit(1);
            }
        } else {
            _failUsage('Unknown geo command: ' + geoCmd, usage);
        }
    } else {
        _failUsage('Unknown subcommand or missing args. Multi-brain commands: list, stack, push, pop, switch, load, merge, geo', 'vant brain <command>');
    }
}

async function run() {
    // Check for multi-brain commands
const multiBrainCmds = ['list', 'ls', 'stack', 'push', 'pop', 'delete', 'rm', 'switch', 'load', 'merge', 'geo', 'geometry'];
if (multiBrainCmds.includes(subcmd)) {
    runMultiBrain().catch(e => {
        const message = e && e.message ? e.message : String(e);
        console.error('Error:', message);
        if (e && (e.code === 'BRAIN_NOT_FOUND' || e.code === 'BRAIN_LOAD_FAIL' || /Brain not found/i.test(message))) {
            console.error('Next: run `vant brain list` to see available brains, then use an existing name.');
        } else if (/Invalid brain name/i.test(message)) {
            console.error('Next: use letters, numbers, "_" or "-"; run `vant brain list` to see available brains.');
        } else if (/no archive|E_BRAIN_ARCHIVE_NONE/i.test(message)) {
            console.error('Next: check `vant brain archives` for an available restore batch.');
        }
        process.exit(1);
    });
} else if (subcmd === 'current') {
        // Which brain is this process actually on, and WHY? The env pin is
        // ambient; this is the one place an operator can see its verdict.
        const rest = args.slice(1);
        let json = false;
        for (const a of rest) {
            if (a === '--json') json = true;
            else if (_isFlag(a)) _failUsage('Unknown option: ' + a, 'vant brain current [--json]');
            else _failUsage('Unexpected argument: ' + a, 'vant brain current [--json]');
        }
        const fs = require('fs');
        const path = require('path');
        const envBrain = process.env.VANT_BRAIN;
        const source = envBrain
            ? (process.env.VANT_BRAIN_SOURCE === '--brain' ? '--brain' : 'VANT_BRAIN')
            : 'state.json stack';
        let brainPath;
        try {
            brainPath = brain.getBrainPath();
        } catch (e) {
            console.error('Refused: ' + e.message);
            process.exit(1);
        }
        const exists = fs.existsSync(path.resolve(brainPath));
        const name = envBrain || path.basename(brainPath);
        if (json) {
            console.log(JSON.stringify({
                name,
                path: brainPath,
                source,
                exists,
                scratch: brain.isScratchBrain(name),
                mode: brain.getMode()
            }, null, 2));
            return;
        }
        console.log('brain:   ' + name);
        console.log('path:    ' + brainPath + (exists ? '' : '   (MISSING)'));
        console.log('source:  ' + source);
        console.log('mode:    ' + brain.getMode());
        if (brain.isScratchBrain(name)) {
            console.log('kind:    scratch (minted by tests; deleted on exit)');
        }
    } else if (subcmd === 'size') {
        // (vant#626) The operator's answer: how big is this brain, against
        // what ceiling, and which files carry the bytes. Parse the whole argv
        // before measuring anything.
        const rest = args.slice(1);
        const sizeUsage = 'vant brain size [--json] [--lines] [--top <n>]';
        let json = false;
        let lines = false;
        let top = 20;
        for (let i = 0; i < rest.length; i++) {
            const a = String(rest[i]);
            if (a === '--json') {
                json = true;
            } else if (a === '--lines') {
                lines = true;
            } else if (a === '--top' || a.startsWith('--top=')) {
                const raw = a === '--top' ? rest[++i] : a.slice('--top='.length);
                if (raw === undefined || String(raw) === '' || String(raw).startsWith('--')) {
                    _failUsage('--top needs a positive whole number', sizeUsage);
                }
                if (!/^[0-9]+$/.test(String(raw)) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
                    _failUsage('Invalid --top value: ' + JSON.stringify(String(raw)) + ' (a positive whole number)', sizeUsage);
                }
                top = Number(raw);
            } else if (_isFlag(a)) {
                _failUsage('Unknown option: ' + a, sizeUsage);
            } else {
                _failUsage('Unexpected argument: ' + a, sizeUsage);
            }
        }
        const quota = require('../lib/brain-quota');
        const root = brain.getBrainPath();
        const st = quota.status(root, { fresh: true });
        const m = quota.measure(root, { lines, top });
        if (json) {
            console.log(JSON.stringify(Object.assign({}, st, { lines: m.lines, byFile: m.byFile }), null, 2));
            return;
        }
        console.log('\nBrain size\n');
        console.log('  brain:    ' + path.basename(st.root));
        console.log('  path:     ' + st.root);
        console.log('  files:    ' + st.files);
        console.log('  bytes:    ' + st.bytes + ' (' + _mib(st.bytes) + ')');
        if (m.lines !== null) console.log('  lines:    ' + m.lines);
        console.log('  ceiling:  soft ' + _mib(st.softBytes) + ' / hard ' + _mib(st.hardBytes)
            + ' (' + st.policySource + (st.policyAdjusted ? ', adjusted' : '') + ')');
        console.log('  level:    ' + st.level + ' - ' + _levelNote(st.level));
        if (st.unmeasured) console.log('  warning:  could not measure everything: ' + st.unmeasured);
        if (m.byFile.length) {
            console.log('\n  Largest files:');
            for (const f of m.byFile) {
                console.log('    ' + String(f.bytes).padStart(9) + ' B  ' + f.rel
                    + (f.lines === null ? '' : '  (' + f.lines + ' line(s))'));
            }
        }
        console.log('');
    } else if (subcmd === 'compact') {
        // (vant#626) Reversible: the original bytes are archived, the brain
        // file becomes a dated digest that names its sha256.
        const usage = 'vant brain compact [--dry-run] [--min-bytes <n>] [--json]';
        const rest = args.slice(1);
        let dryRun = false;
        let json = false;
        let minBytes = null;
        for (let i = 0; i < rest.length; i++) {
            const a = rest[i];
            if (a === '--dry-run') dryRun = true;
            else if (a === '--json') json = true;
            else if (a === '--min-bytes' || a.startsWith('--min-bytes=')) {
                const raw = a === '--min-bytes' ? rest[++i] : a.slice('--min-bytes='.length);
                if (raw === undefined || String(raw) === '' || _isFlag(String(raw))) {
                    _failUsage('--min-bytes needs a positive whole number.', usage);
                }
                if (!/^[0-9]+$/.test(String(raw)) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
                    _failUsage('Invalid --min-bytes value: ' + JSON.stringify(String(raw)) + ' (a positive whole number).', usage);
                }
                minBytes = Number(raw);
            } else if (_isFlag(a)) _failUsage('Unknown option: ' + a, usage);
            else _failUsage('Unexpected argument: ' + a, usage);
        }
        const quota = require('../lib/brain-quota');
        _checkWrite(dryRun ? 'brain compact --dry-run' : 'brain compact');
        const res = quota.compact(brain.getBrainPath(), {
            dryRun,
            minBytes: minBytes || undefined
        });
        if (json) {
            console.log(JSON.stringify(res, null, 2));
        } else {
            console.log('\n' + (dryRun ? 'Brain compact (dry run)' : 'Brain compact') + '\n');
            console.log('  before:   ' + res.bytesBefore + ' B (' + _mib(res.bytesBefore) + '), ' + res.files + ' file(s)');
            if (!dryRun) console.log('  after:    ' + res.bytesAfter + ' B (' + _mib(res.bytesAfter) + ')');
            console.log('  archive:  ' + (res.archive || '(none)'));
            if (res.entries && res.entries.length) {
                console.log('\n  ' + (dryRun ? 'Would digest:' : 'Digested:'));
                for (const e of res.entries) {
                    console.log('    ' + String(e.bytes).padStart(9) + ' B  ' + e.rel + '  sha256 ' + String(e.sha256).slice(0, 12) + '...');
                }
            }
            for (const s of res.skipped || []) console.log('    skipped  ' + s.rel + ' (' + s.reason + ')');
            console.log('\n  ' + res.message);
            if (!res.ok && res.code) console.log('  refused [' + res.code + ']');
            console.log('');
        }
        if (!res.ok) process.exit(1);
    } else if (subcmd === 'restore') {
        // (vant#626) The reverse step: verify the archive sha256, then put the
        // exact bytes back. A file edited after the compaction is left alone.
        const usage = 'vant brain restore [batch] [--file <rel>] [--drop-archive] [--json]';
        const rest = args.slice(1);
        const pos = [];
        let file = null;
        let dropArchive = false;
        let json = false;
        for (let i = 0; i < rest.length; i++) {
            const a = rest[i];
            if (a === '--drop-archive') dropArchive = true;
            else if (a === '--json') json = true;
            else if (a === '--file' || a.startsWith('--file=')) {
                const raw = a === '--file' ? rest[++i] : a.slice('--file='.length);
                if (raw === undefined || String(raw).trim() === '' || _isFlag(String(raw))) {
                    _failUsage('--file needs a relative file path.', usage);
                }
                file = String(raw);
            } else if (_isFlag(a)) _failUsage('Unknown option: ' + a, usage);
            else pos.push(a);
        }
        if (pos.length > 1) _failUsage('Unexpected argument: ' + pos[1], usage);
        const batch = pos[0] ? String(pos[0]) : undefined;
        const quota = require('../lib/brain-quota');
        _checkWrite('brain restore');
        const res = quota.restore(brain.getBrainPath(), {
            batch,
            file: file || undefined,
            dropArchive
        });
        if (json) {
            console.log(JSON.stringify(res, null, 2));
        } else {
            console.log('\nBrain restore\n');
            console.log('  archive:  ' + res.archiveRoot);
            for (const r of res.restored || []) {
                console.log('  restored  ' + r.rel + ' (' + r.bytes + ' B, sha256 ' + String(r.sha256).slice(0, 12) + '...)');
            }
            for (const f of res.failed || []) {
                console.log('  refused   ' + (f.rel || '(batch ' + f.batch + ')') + ' [' + (f.code || 'E_BRAIN_RESTORE') + '] ' + f.reason);
            }
            console.log('\n  ' + res.message);
            if (!res.ok && res.code) console.log('  [' + res.code + ']');
            console.log('');
        }
        if (!res.ok) process.exit(1);
    } else if (subcmd === 'archives') {
        const rest = args.slice(1);
        const archivesUsage = 'vant brain archives [--json]';
        let json = false;
        for (const a of rest) {
            if (a === '--json') json = true;
            else if (_isFlag(a)) _failUsage('Unknown option: ' + a, archivesUsage);
            else _failUsage('Unexpected argument: ' + a, archivesUsage);
        }
        const quota = require('../lib/brain-quota');
        const res = quota.archives(brain.getBrainPath());
        if (json) {
            console.log(JSON.stringify(res, null, 2));
            return;
        }
        console.log('\nBrain archives\n');
        console.log('  archive:  ' + res.archiveRoot);
        if (!res.ok) {
            console.log('  ' + res.message);
            console.log('');
            return;
        }
        if (!res.batches.length) {
            console.log('  no batches (run `vant brain compact` to make one)');
            console.log('');
            return;
        }
        for (const b of res.batches) {
            console.log('  ' + b.batch + '  ' + b.rows + ' file(s), ' + b.bytes + ' B archived' + (b.at ? '  at ' + b.at : ''));
            for (const f of b.files) console.log('    - ' + f);
        }
        console.log('');
    } else if (subcmd === 'import') {
        // (vant#622) A foreign brain is untrusted input: it lands in a
        // quarantine brain and is never written into the active one.
        const usage = 'vant brain import <store.json|directory> --name <name> [--from <label>] [--by <who>] [--json]';
        const rest = args.slice(1);
        const pos = [];
        let name = null;
        let from = null;
        let by = null;
        let json = false;
        for (let i = 0; i < rest.length; i++) {
            const a = rest[i];
            if (a === '--json') { json = true; continue; }
            if (a === '--name' || a === '--from' || a === '--by') {
                const v = rest[i + 1];
                if (v === undefined || String(v).trim() === '' || _isFlag(String(v))) _failUsage(a + ' needs a value.', usage);
                if (a === '--name') name = String(v);
                else if (a === '--from') from = String(v);
                else by = String(v);
                i++;
                continue;
            }
            if (a.startsWith('--name=') || a.startsWith('--from=') || a.startsWith('--by=')) {
                const k = a.slice(0, a.indexOf('='));
                const v = a.slice(a.indexOf('=') + 1);
                if (!v.trim()) _failUsage(k + ' needs a value.', usage);
                if (k === '--name') name = v;
                else if (k === '--from') from = v;
                else by = v;
                continue;
            }
            if (_isFlag(a)) _failUsage('Unknown option: ' + a, usage);
            pos.push(a);
        }
        if (pos.length > 1) _failUsage('Unexpected argument: ' + pos[1], usage);
        const source = pos[0] ? String(pos[0]) : null;
        if (!source || !name) _failUsage('Missing source path or --name.', usage);
        const importer = require('../lib/brain-import');
        _checkWrite('brain import');
        let res;
        let stat = null;
        try { stat = fs.statSync(source); } catch (e) { stat = null; }
        if (stat && stat.isDirectory()) {
            res = importer.stageTree(source, { name, source: from || source, importer: by || undefined });
        } else if (stat && stat.isFile()) {
            let store;
            try { store = JSON.parse(fs.readFileSync(source, 'utf8')); }
            catch (e) {
                console.error('Refused: ' + source + ' is not readable JSON (' + e.message + ')');
                process.exit(1);
            }
            res = importer.stageStore(store, { name, source: from || source, importer: by || undefined });
        } else {
            console.error('Refused: no such file or directory: ' + source);
            process.exit(1);
        }
        const rep = res.ok ? importer.report(name) : null;
        if (json) {
            console.log(JSON.stringify(rep ? Object.assign({}, res, { report: rep }) : res, null, 2));
        } else {
            console.log('\nBrain import (quarantine)\n');
            if (!res.ok) {
                console.log('  refused [' + (res.code || 'E_IMPORT') + '] ' + res.message);
                console.log('');
            } else {
                console.log('  ' + res.message);
                _printImportReport(rep);
                console.log('\n  Promote it: vant brain adopt ' + name + (rep.findings ? ' --yes' : '') + '\n');
            }
        }
        if (!res.ok) process.exit(1);
    } else if (subcmd === 'imports') {
        const rest = args.slice(1);
        const importsUsage = 'vant brain imports [name] [--json]';
        let json = false;
        for (const a of rest) {
            if (a === '--json') json = true;
            else if (_isFlag(a)) _failUsage('Unknown option: ' + a, importsUsage);
        }
        const pos = _pos(args).slice(1);
        if (pos.length > 1) _failUsage('Unexpected argument: ' + pos[1], importsUsage);
        const importer = require('../lib/brain-import');
        const name = pos[0] ? String(pos[0]) : null;
        if (name) {
            const rep = importer.report(name);
            if (json) console.log(JSON.stringify(rep, null, 2));
            else if (!rep.ok) { console.log('\n  refused [' + (rep.code || 'E_IMPORT') + '] ' + rep.message + '\n'); }
            else _printImportReport(rep);
            if (!rep.ok) process.exit(1);
        } else {
            const list = importer.listStaged();
            if (json) {
                console.log(JSON.stringify(list, null, 2));
            } else {
                console.log('\nBrain imports (quarantine)\n');
                if (!list.imports.length) console.log('  no staged imports (vant brain import <store.json|dir> --name x)');
                for (const row of list.imports) {
                    console.log('  ' + row.stagedName + '  ' + row.files + ' file(s), ' + row.bytes + ' B'
                        + (row.at ? '  at ' + row.at : '') + '   INERT');
                    if (row.source) console.log('    source: ' + term.output(row.source, { maxLength: 200 }));
                }
                console.log('');
            }
        }
    } else if (subcmd === 'adopt') {
        // (vant#622) Explicit promotion, audited. The quarantine is inert
        // until this runs; a target that already exists is never overwritten.
        const usage = 'vant brain adopt <name> [--to <brain>] [--yes] [--by <who>] [--from <source>] [--json]';
        const rest = args.slice(1);
        const pos = [];
        let to = null;
        let by = null;
        let from = null;
        let confirm = false;
        let json = false;
        for (let i = 0; i < rest.length; i++) {
            const a = rest[i];
            if (a === '--yes') { confirm = true; continue; }
            if (a === '--json') { json = true; continue; }
            if (a === '--to' || a === '--by' || a === '--from') {
                const v = rest[i + 1];
                if (v === undefined || String(v).trim() === '' || _isFlag(String(v))) _failUsage(a + ' needs a value.', usage);
                if (a === '--to') to = String(v);
                else if (a === '--by') by = String(v);
                else from = String(v);
                i++;
                continue;
            }
            if (a.startsWith('--to=') || a.startsWith('--by=') || a.startsWith('--from=')) {
                const k = a.slice(0, a.indexOf('='));
                const v = a.slice(a.indexOf('=') + 1);
                if (!v.trim()) _failUsage(k + ' needs a value.', usage);
                if (k === '--to') to = v;
                else if (k === '--by') by = v;
                else from = v;
                continue;
            }
            if (_isFlag(a)) _failUsage('Unknown option: ' + a, usage);
            pos.push(a);
        }
        if (!pos[0]) _failUsage('Missing staged import name.', usage);
        if (pos.length > 1) _failUsage('Unexpected argument: ' + pos[1], usage);
        const name = pos[0];
        const importer = require('../lib/brain-import');
        _checkWrite('brain adopt');
        const res = importer.adopt(name, {
            to: to || undefined,
            by: by || undefined,
            source: from || undefined,
            confirm
        });
        if (json) {
            console.log(JSON.stringify(res, null, 2));
        } else {
            console.log('\nBrain adopt\n');
            if (!res.ok) {
                if (res.report) _printImportReport(res.report);
                console.log('  refused [' + (res.code || 'E_IMPORT') + '] ' + res.message);
            } else {
                console.log('  ' + res.message);
                console.log('  brain:    ' + res.path);
                console.log('  audit:    brain:import:adopt  source=' + term.output(res.source, { maxLength: 160 })
                    + '  importer=' + res.by);
            }
            console.log('');
        }
        if (!res.ok) process.exit(1);
    } else if (subcmd === 'mode') {
        const rest = args.slice(1);
        const modeUsage = 'vant brain mode [dual|public|private|remote]';
        const badFlag = rest.find((a) => _isFlag(a));
        if (badFlag) _failUsage('Unknown option: ' + badFlag, modeUsage);
        const pos = _pos(args).slice(1);
        if (pos.length > 1) _failUsage('Unexpected argument: ' + pos[1], modeUsage);
        if (!pos[0]) {
            // Show current mode
            const mode = brain.getMode();
            console.log('Current mode:', mode);
        } else {
            // Set mode
            const newMode = pos[0];
            if (!_VALID_MODES.includes(newMode)) {
                _failUsage('Invalid mode. Use: ' + _VALID_MODES.join(', '), modeUsage);
            }
            brain.setMode(newMode);
            console.log('Mode set to:', newMode);
        }
    } else if (subcmd === 'modes' || subcmd === 'list') {
        const rest = args.slice(1);
        const badFlag = rest.find((a) => _isFlag(a));
        if (badFlag) _failUsage('Unknown option: ' + badFlag, 'vant brain modes');
        if (_pos(args).slice(1).length) _failUsage('Unexpected argument: ' + _pos(args).slice(1)[0], 'vant brain modes');
        console.log('Available modes: dual, public, private, remote');
        console.log('Current mode:', brain.getMode());
    } else if (subcmd === 'pipeline' || subcmd === 'chain') {
        const rest = args.slice(1);
        const pipelineUsage = 'vant brain pipeline [mode]';
        const badFlag = rest.find((a) => _isFlag(a));
        if (badFlag) _failUsage('Unknown option: ' + badFlag, pipelineUsage);
        const pos = _pos(args).slice(1);
        if (pos.length > 1) _failUsage('Unexpected argument: ' + pos[1], pipelineUsage);
        const mode = pos[0] || brain.getMode();
        if (pos[0] && !_VALID_MODES.includes(pos[0])) {
            _failUsage('Invalid mode. Use: ' + _VALID_MODES.join(', '), pipelineUsage);
        }
        // Try to get pipeline - may need brain to be loaded
        console.log('Mode:', mode);
        console.log('Pipeline: (see lib/brain.js _pipelines)');
    } else if (subcmd === 'set') {
        const rest = args.slice(1);
        const usage = 'vant brain set <key> <value>';
        const badFlag = rest.find((a) => _isFlag(a));
        if (badFlag) _failUsage('Unknown option: ' + badFlag, usage);
        const pos = _pos(args).slice(1);
        if (!pos[0] || pos[1] === undefined) _failUsage('Missing key or value.', usage);
        if (pos.length > 2) _failUsage('Unexpected argument: ' + pos[2], usage);
        const key = pos[0];
        const val = pos[1];
        // (issues #227/#228) REAL setter — the old code stopped at
        // console.log and wrote nothing (a fabricated success). Only the
        // keys with an honest write path are accepted; anything else is an
        // explicit non-zero refusal, never a silent no-op success.
        if (key === 'currentBrain') {
            try {
                // switchBrain validates the segment, auto-detects
                // private/public existence, refuses a missing brain, and
                // schedules the state.json save (async). Await the save,
                // then VERIFY the file before printing success — a no-write
                // exit is an honest non-zero refusal, never a fake "Set".
                const res = brain.switchBrain(val); // { brain, type, mode, stack }
                await brain.flushStateSave();
                const saved = (() => {
                    try { return JSON.parse(require('fs').readFileSync(require('path').join(process.cwd(), 'models', 'state.json'), 'utf8')); }
                    catch { return null; }
                })();
                if (!saved || saved.currentBrain !== val) {
                    console.error('Refused: state.json did not take currentBrain = "' + val + '" (write failed or raced). Score this a bug: nothing was switched.');
                    process.exit(1);
                }
                console.log('Current brain set to:', val, '(' + res.type + ' scope, verified in models/state.json)');
            } catch (e) {
                console.error('Refused: brain "' + val + '" could not become current —', e.message);
                console.error('  (the brain must exist under models/private/<name> or models/public/<name>)');
                process.exit(1);
            }
        } else if (key === 'mode') {
            const valid = ['dual', 'public', 'private', 'remote'];
            if (!valid.includes(val)) {
                console.error('Invalid mode. Use:', valid.join(', '));
                process.exit(2);
            }
            brain.setMode(val);
            console.log('Mode set to:', val);
        } else {
            console.error('Refused: "' + key + '" has no write path through vant brain set.');
            console.error('  Supported keys: currentBrain (points state.json at an existing brain), mode (dual|public|private|remote).');
            process.exit(1);
        }
    } else if (subcmd === 'get') {
        const rest = args.slice(1);
        const getUsage = 'vant brain get <currentBrain|mode|stack>';
        const badFlag = rest.find((a) => _isFlag(a));
        if (badFlag) _failUsage('Unknown option: ' + badFlag, getUsage);
        const pos = _pos(args).slice(1);
        if (!pos[0]) _failUsage('Missing key.', getUsage);
        if (pos.length > 1) _failUsage('Unexpected argument: ' + pos[1], getUsage);
        const key = pos[0];
        // (issue #227) REAL getter — reads live state, never fabricates
        // success for arbitrary keys.
        const state = (() => {
            try { return JSON.parse(require('fs').readFileSync(require('path').join(process.cwd(), 'models', 'state.json'), 'utf8')); }
            catch { return null; }
        })();
        if (key === 'currentBrain') {
            const cur = (state && state.currentBrain) || (state && state.stack && state.stack[0]) || null;
            if (cur == null) {
                console.error('No currentBrain in models/state.json (no state file or absent pointer).');
                process.exit(1);
            }
            console.log(cur);
        } else if (key === 'mode') {
            console.log(brain.getMode());
        } else if (key === 'stack') {
            console.log(JSON.stringify((state && state.stack) || brain.getStack()));
        } else {
            _failUsage('Refused: "' + key + '" has no read path through vant brain get.\n  Supported keys: currentBrain, mode, stack.', getUsage);
        }
    } else {
        console.error('Unknown brain command: ' + subcmd);
        console.error('Run: vant brain --help');
        console.log('Usage: vant brain mode [dual|public|private|remote]');
        process.exit(2);
    }
}

run();
