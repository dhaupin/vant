#!/usr/bin/env node
/**
 * Vant Horcrux CLI
 * Horcrux management - inspect, restore, create, refresh
 * 
 * Usage:
 *   vant horcrux inspect [path] [password]  # Preview horcrux
 *   vant horcrux restore [path] [password]  # Restore from horcrux
 *   vant horcrux create [path] [password]   # Create horcrux from current state
 *   vant horcrux refresh [password]         # Regenerate boot horcrux in place
 */

// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const _pos = require('../lib/cli-args').positionals;

/** Positional arguments after the subcommand, skipping values of value-taking flags. */
function _positionals(args, valueFlags) {
    const values = new Set(valueFlags || []);
    const out = [];
    for (let i = 1; i < args.length; i++) {
        const a = args[i];
        if (typeof a !== 'string' || a === '--') continue;
        if (a.startsWith('-')) {
            if (values.has(a)) i++;
            continue;
        }
        out.push(a);
    }
    return out;
}
const args = process.argv.slice(2);
const subcmd = args[0] || 'help';

const path = require('path');
const fs = require('fs');
// (resolver lane) The CLI's brain-path resolver: VANT_BRAIN > models/state.json
// > default, with the legacy path escapes honoured only when they do not
// contradict an ambient pin. The anchor/verify branches used a private
// `MODEL_PATH || VANT_BRAIN_PATH || getBrainPath()` list, so under a
// VANT_BRAIN pin they anchored a tree no read consults.
const { resolveBrainPath, resolveBrainName } = require('../lib/brain-path-cli');

// A legacy escape the libraries do NOT follow is a configuration conflict,
// not a preference: name both values on stderr (the report is not JSON).
function reportConflicts(resolved) {
    for (const c of resolved.conflicts) {
        console.error('\u26a0\ufe0f  CONFLICT: ' + c.key + '=' + c.value + ' disagrees with the resolved brain '
            + resolved.path + ' \u2014 the libraries follow ' + resolved.source + ', not ' + c.key + '.');
    }
}

// (vant#457 census finding) A bare invocation defaulted to the literal word
// 'help', which no branch handled: it printed "Unknown command: help" while
// --help worked. The default action names the command, never a phantom one.
if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(`
Vant Horcrux CLI - Brain backup/restore

Multibrain-aware: if no path is given, scans the brain stack
(from models/state.json) and uses the first <agent>-p_*.svg
found in models/public/<brain>/boot/.

A fresh install ships no boot stone. Create your own with 'create',
or restore a stone you fetched by passing its path to 'restore'.
Filename convention (per models/public/vant/boot/README.md):
  <agent>-p_<password>.svg  → the literal text after p_ is the
                              decryption key.

Usage:
  vant horcrux inspect [path] [password] Preview horcrux contents
  vant horcrux restore [path] [password] Restore from horcrux
  vant horcrux create [path] [password]  Create horcrux from current state
                                         (path may be absolute - a mounted
                                         drive, $HOME or /tmp - while '..'
                                         and system dirs are refused)
                                         Every stone is encrypted. A .svg path
                                         hides the payload in an image; any
                                         other suffix writes an encrypted
                                         JSON stone (AES-256-GCM) under the
                                         same password. Legacy plaintext JSON
                                         stones stay readable.
                                         Default path:
                                         models/public/<brain>/boot/<brain>-horcrux.svg
                                         Payload scope is explicit (#792):
                                         --brains <a,b> seals those brains,
                                         --brains all seals the whole install.
                                         In a tree holding more than one brain,
                                         no --brains is a refusal, not a sweep.
                                         Refuses to replace an EXISTING stone:
                                         use 'refresh' to re-seal it in place.
                                         A new path is always allowed.
                                         --force overrides on purpose.
  vant horcrux refresh [password]        Regenerate the discovered boot stone
                                         in place (fresh brain snapshot, same
                                         path — without this, point-in-time
                                         boot backups go stale forever).
                                         Discovers the first <agent>-p_*.svg
                                         in models/public/<brain>/boot/.
  vant horcrux drift <stone>             Compare the state a stone records
                                         (repo, commit, branch, version) to
                                         this tree. Exit 0 current, 1 drifted,
                                         2 unclaimed/foreign/unreadable/unknown.
  vant horcrux verify [stone]            Verify a STONE (#792): recompute the
                                         carrier digest, the plaintext brain
                                         digest and the brain count, and compare
                                         them to the claim recorded at create.
                                         Exit 0 verified, 1 mismatch/unreadable,
                                         2 no claim (a stone minted before it).
  vant horcrux verify                    Verify the CURRENT brain against the
                                         last anchor (#166 tier): recompute the
                                         content root, compare to the anchor
                                         ledger. Exit 0 verified, 1 divergence,
                                         2 no anchor yet.
  vant horcrux anchor [cause]            Record a new anchor for the current brain
                                         after an intentional change.
  vant horcrux drill [stone]             REHEARSE a restore (#792 req 1):
                                         mint (or take) a stone, verify both
                                         digests, compare the payload to the
                                         brain, restore into a throwaway brain
                                         and compare what landed. Exit 0 pass,
                                         1 any step broke. --brain <name>,
                                         --allow-secrets, --keep, --json.

Password resolution:
  restore/inspect: positional arg, boot-convention p_<password> filename,
                   VANT_BRAIN_PASSWORD env var, interactive prompt
  create:          positional arg, VANT_BRAIN_PASSWORD env var, interactive prompt
  refresh:         positional arg, VANT_BRAIN_PASSWORD env var, interactive
                   prompt, then a boot-convention p_<password> filename
  drift/verify:    boot-convention p_<password> filename, or VANT_BRAIN_PASSWORD

Examples:
  vant horcrux create models/public/vant/boot/vant-horcrux.svg
  vant horcrux inspect models/public/vant/boot/vant-horcrux.svg
  vant horcrux restore models/public/vant/boot/vant-horcrux.svg
  vant horcrux refresh
`);
    process.exit(0);
}

/**
 * Read the brain stack from models/state.json. Falls back to
 * a single-element stack with 'vant' (the canonical default).
 */
function readBrainStack(repoRoot) {
    // (R-6/O-9) stack entries become path segments (models/public/<brain>/boot)
    const safe = (n) => typeof n === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(n) && !n.includes('..');
    // The ACTIVE brain wins the scan order (the docstring's promise). The
    // resolver is env-aware, so a VANT_BRAIN pin is discovered first even when
    // models/state.json still names the operator's default — otherwise
    // inspect/restore/refresh searched a stack the pinned process never reads.
    let active = null;
    try { active = require('../lib/state-store').currentBrain(); } catch (e) { /* no store */ }
    try {
        const statePath = path.join(repoRoot, 'models', 'state.json');
        if (!fs.existsSync(statePath)) return safe(active) ? [active] : ['vant'];
        const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        const ordered = (names) => {
            const valid = names.filter(safe);
            if (safe(active)) {
                const i = valid.indexOf(active);
                if (i > 0) { valid.splice(i, 1); valid.unshift(active); }
                else if (i < 0) valid.unshift(active);
            }
            return valid.length > 0 ? valid : ['vant'];
        };
        if (Array.isArray(state.stack) && state.stack.length > 0) return ordered(state.stack);
        if (safe(state.currentBrain)) return ordered([state.currentBrain]);
        return safe(active) ? [active] : ['vant'];
    } catch (e) {
        return safe(active) ? [active] : ['vant'];
    }
}

/**
 * Find the default horcrux by scanning the brain stack in order.
 * Multibrain-aware: tries models/public/<stack-entry>/boot/*.svg
 * for any file containing the p_ password-in-name token.
 * Returns the first match (current brain wins) or null.
 */
function findDefaultHorcrux(repoRoot) {
    const stack = readBrainStack(repoRoot);
    for (const brain of stack) {
        const bootDir = path.join(repoRoot, 'models', 'public', brain, 'boot');
        if (!fs.existsSync(bootDir)) continue;
        try {
            const entries = fs.readdirSync(bootDir);
            for (const f of entries) {
                // (pass 23) skip safe-write tmp files (crashed runs)
                if (f.endsWith('.tmp.svg')) continue;
                if (f.endsWith('.svg') && f.includes('p_')) {
                    return path.join(bootDir, f);
                }
            }
        } catch (e) { /* skip unreadable */ }
    }
    return null;
}

/** (vant#716) A live brain is CONTENT, not a directory name: `vant start`
 *  creates models/private/<brain> early, so existence alone would call an
 *  empty clone a brain and let `create` mint over its stone. The walk stops at
 *  the first file (the answer, not a census) and never follows links. */
function brainHasContent(dir) {
    const stack = [path.resolve(String(dir || '.'))];
    let seen = 0;
    while (stack.length && seen < 20000) {
        const at = stack.pop();
        let entries;
        try { entries = fs.readdirSync(at, { withFileTypes: true }); } catch (e) { continue; }
        for (const ent of entries) {
            seen++;
            const full = path.join(at, ent.name);
            if (ent.isSymbolicLink()) continue;
            if (ent.isDirectory()) stack.push(full);
            else if (ent.isFile()) return true;
        }
    }
    return false;
}

// A usage error exits 2 BEFORE any brain/state refusal. `create --brains` with no
// value reached the guessed-brain guard first and exited 1, so a typo read as an
// ambiguous install (T1275-VANT-DVBHY, caught by the wave-v22 bad-input audit on a
// tree with no models/state.json).
function _requireFlagValues(args, flags, usage) {
    for (const flag of flags) {
        const i = args.indexOf(flag);
        if (i < 0) continue;
        const next = args[i + 1];
        if (!next || next.startsWith('-')) {
            console.error('\u274c ' + flag + ' needs a value');
            console.error('Usage: ' + usage);
            process.exit(2);
        }
    }
}

// An unknown flag is a usage error, not a password: `create --brins` fell through to
// the brain guard and exited 1 (T1275-VANT-DVBHY).
function _rejectUnknownFlags(args, known, usage) {
    const allowed = new Set(known);
    for (const a of args.slice(1)) {
        if (!a.startsWith('-') || a === '-' || a === '-h' || a === '--help') continue;
        const name = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
        if (allowed.has(name)) continue;
        console.error('\u274c unknown option: ' + name);
        console.error('Usage: ' + usage);
        process.exit(2);
    }
}

async function run() {
    const path = require('path');
    // Brain and boot artifacts live in the CALLER'S project (cwd-anchored),
    // not in the package checkout that contains this bin (lib/anchor.js).
    const PROJECT_ROOT = path.resolve(process.cwd());
    const defaultPath = findDefaultHorcrux(PROJECT_ROOT);

    // The defaultPath helper handles multibrain scanning below. Keeping
    // the variable so the inspect/restore branches stay readable.    
    if (subcmd === 'inspect') {
        if (args[1] === '-h' || args[1] === '--help') {
            console.log(`vant horcrux inspect [path] [password]

  path      stone to inspect (default: first discovered <agent>-p_*.svg boot stone)
  password  the decryption key; env VANT_BRAIN_PASSWORD or a boot-convention p_<password> filename

Prints the format, version, timestamp and a contents preview. Reads only; never restores.
-h/--help prints this text and exits 0.`);
            process.exit(0);
        }
        const horcruxPath = _pos(args)[1] || defaultPath;
        const positionalPw = _pos(args)[2];

        if (!horcruxPath) {
            console.error('❌ No horcrux found.');
            console.error('   Searched models/public/<stack>/boot/ for <agent>-p_*.svg');
            console.error('   Pass a path explicitly: vant horcrux inspect <path>');
            process.exit(1);
        }

        console.log('Inspecting:', horcruxPath);

        const transform = require('../lib/transform');
        // Pass empty options when no positional pw: transform.inspectHorcrux
        // falls through to p_<pw> filename, env, then secret.js.
        const opts = positionalPw ? { password: positionalPw } : {};
        const result = await transform.inspectHorcrux(horcruxPath, opts);

        if (!result.valid) {
            console.log('\n❌ Invalid horcrux:', result.error);
            if (result.passwordRequired) {
                console.log('   Password required — supply one of:');
                console.log('     • positional arg:    vant horcrux inspect <path> <password>');
                console.log('     • env var:            VANT_BRAIN_PASSWORD=...');
                console.log('     • p_<password> in the filename (boot-convention paths resolve by default; others: VANT_ALLOW_FILENAME_PW=true)');
            }
            process.exit(1);
        }
        
        console.log('\n✅ Valid Horcrux');
        console.log('Format:', result.format);
        console.log('Version:', result.version);
        console.log('Created:', new Date(result.timestamp));
        console.log('\n--- Contents Preview ---');
        console.log('Brains:', result.preview.brainCount);
        console.log('Agents (registered roster):', result.preview.agentCount);
        if (result.preview.delegationCount) console.log('Delegation records:', result.preview.delegationCount);
        console.log('Islands:', result.preview.islandCount);
        console.log('Corpus:', result.preview.corpusCount);
        console.log('Config:', result.preview.hasConfig ? 'Yes' : 'No');
        console.log('Runtime:', result.preview.hasRuntime ? 'Yes' : 'No');
        console.log('Consensus:', result.preview.hasConsensus ? result.preview.consensusCount + ' ledgers' : 'No');
        console.log('Escrow:', result.preview.hasEscrow ? result.preview.escrowCount + ' budgets' : 'No');
        console.log('Msg:', result.preview.hasMsg ? result.preview.msgCount + ' conversations' : 'No');
        console.log('Market:', result.preview.hasMarket ? result.preview.marketCount + ' listings' : 'No');
        console.log('Teams/Orgs:', result.preview.hasTeams ? `${result.preview.orgCount} orgs, ${result.preview.teams2Count} teams` : 'No');
        if (result.teamsError) {
            console.log('⚠️ Teams error:', result.teamsError);
        }
        if (result.legacyBrainData) {
            console.log('⚠️ Legacy brain data detected. Convert before restoring:');
            console.log('   const { converted } = require("vant/lib/transform").migrateLegacyBrainStorage(data);');
        }

        // (K5, 2026-10-25) INSPECT GAINS CENSUS SEMANTICS — brains are
        // entries, not mass. The kernel-gated brain-level census rides this
        // run (registration + verb wiring only): every brain dir on the
        // tree becomes a named entry classified real vs carcass. Additive,
        // best-effort, NEVER destructive — the retire door (stale stones)
        // is wired in lib/horcrux-census.js and its call site is the
        // decommission run, not this display.
        try {
            const census = require('../lib/horcrux-census').censusBrains({});
            const realN = census.real.length;
            const carcassN = census.carcass.length;
            console.log(`\n--- Brain Census (kernel-dated, seq ${census.journalSeq}) ---`);
            console.log(`Real: ${realN} · Carcass: ${carcassN}`);
            for (const e of census.all.slice(0, 24)) {
                const name = e.id.split('/').pop() + ' (' + e.id.split('/')[0] + ')';
                console.log(`  ${e.kind === 'brain' ? '●' : '○'} ${name}${e.kind === 'brain-carcass' ? '  [carcass]' : ''}`);
            }
            if (census.all.length > 24) console.log(`  … +${census.all.length - 24} more`);
        } catch (censusErr) {
            console.log('⚠️ Brain census unavailable: ' + (censusErr.code ? censusErr.code + ' ' : '') + String(censusErr.message || censusErr).slice(0, 100));
        }
        
    } else if (subcmd === 'restore') {
        if (args[1] === '-h' || args[1] === '--help') {
            console.log(`vant horcrux restore [path] [password]

  path      stone to restore from (default: first discovered boot stone)
  password  the decryption key; env VANT_BRAIN_PASSWORD or p_<password> in the filename

Restores into the current project's models/ tree. -h/--help prints this text and exits 0.`);
            process.exit(0);
        }
        const horcruxPath = _pos(args)[1] || defaultPath;
        const positionalPw = _pos(args)[2];

        if (!horcruxPath) {
            console.error('❌ No horcrux found to restore from.');
            console.error('   Searched models/public/<stack>/boot/ for <agent>-p_*.svg');
            console.error('   Pass a path explicitly: vant horcrux restore <path>');
            process.exit(1);
        }

        console.log('Restoring from:', horcruxPath);

        const boot = require('../lib/boot');
        const opts = positionalPw ? { password: positionalPw } : {};
        const result = await boot.restoreFromHorcrux(horcruxPath, opts);
        console.log('Version:', result.version);
        console.log('Timestamp:', new Date(result.timestamp));
        // (round 42) `restored` is a label list; transform now also answers the
        // verdict and the files it REFUSED. Printing labels alone let a restore
        // with 0 files on disk look finished.
        console.log('Restored:', (result.restored || []).join(', ') || '(nothing)');
        const refused = result.refused || [];
        if (refused.length > 0) {
            console.log(`Refused ${refused.length} brain file(s) (NOT restored):`);
            for (const r of refused.slice(0, 10)) {
                console.log('  ✗', r.path ? `${r.brain || '?'}/${r.path}` : (r.brain || '?'), '-', r.error);
            }
            if (refused.length > 10) console.log(`  … +${refused.length - 10} more`);
        }
        if (result.brainFiles) {
            const f = result.brainFiles;
            console.log(`Brain files: ${f.landed}/${f.declared} landed, ${f.refused} refused`);
        }
        const verdict = result.verdict || 'unknown';
        if (!result.complete) {
            const n = (result.errors || []).length;
            console.log(`❌ Restore ${String(verdict).toUpperCase()} — not a clean restore${n ? ` (${n} error(s))` : ''}`);
            process.exit(1);
        }
        console.log('✅ Restore complete');
        
    } else if (subcmd === 'create') {
        // A subcommand-level --help must print usage, not become the output path.
        if (args[1] === '-h' || args[1] === '--help') {
            console.log(`vant horcrux create [path] [password]

  path      where to write the stone (default: models/public/<brain>/boot/<brain>-horcrux.svg)
  password  the decryption key; or set VANT_BRAIN_PASSWORD

Every stone is encrypted. A .svg path hides the payload in an image; any other
suffix writes an encrypted JSON stone (AES-256-GCM) under the same password.
Legacy plaintext JSON stones stay readable. To be discovered by refresh and by
pathless restore/inspect, name the stone <agent>-p_<password>.svg inside a boot/
directory and pass that path explicitly on create.

Options:
  --brains <a,b>|all   payload scope (required when the tree holds more than one brain)
  --force, --overwrite replace an existing stone on purpose
  --allow-secrets      permit a stone that carries a credential
  --art <pack>         carrier art pack
  --add-to-ignore      add the stone's folder to .ignore for search tools

Non-interactive: pass the password as the second argument or set VANT_BRAIN_PASSWORD.
When stdin is not a terminal and no password is given, create refuses instead of waiting.`);
            process.exit(0);
        }
        _requireFlagValues(args, ['--brains', '--art'], 'vant horcrux create [path] [password] [--brains <names>|all]');
        _rejectUnknownFlags(args, ['--brains', '--art', '--force', '--overwrite', '--allow-secrets', '--add-to-ignore'], 'vant horcrux create [path] [password] [--brains <names>|all]');
        // (pass 21) Default lands in the CURRENT BRAIN's boot dir with the
        // p_<password> naming convention, so boot-time discovery can find it.
        // The old default (models/public/boot/brain-<ts>.svg) was outside
        // every brain's boot/ dir — undetectable by _discoverBootHorcruxes().
        // Resolved through the resolver, not `brain.getCurrentBrain()`: that
        // pointer is frozen at module load, so a VANT_BRAIN-pinned create
        // minted the stone in the DEFAULT brain's boot dir.
        const currentBrain = (() => {
            try {
                const name = resolveBrainName();
                if (typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) return name;
            } catch (e) { /* fall through */ }
            const stack = readBrainStack(PROJECT_ROOT);
            return stack[0] || 'vant';
        })();
        // (vant#716) THE MINT VERB IS NOT THE OVERWRITE VERB BY DEFAULT.
        // `refresh` re-seals a stone in place; `create` mints a snapshot, and
        // in a tree that already carries a stone it replaces the only copy
        // with a fresh (often empty) one - silently, because the stone stays
        // valid. The guard runs BEFORE the password prompt: an operator who
        // typed the wrong verb should not have to authenticate first.
        // (vant#765) Positionals are the arguments that are NOT flags. Reading
        // them by index made `create --brain=vant <path>` pass <path> as the
        // PASSWORD, and `create --force <path>` ignore the path entirely.
        const positionals = _positionals(args, ['--brains', '--art']);
        const explicitPath = positionals[0] || null;
        const outputPath = explicitPath || path.join(PROJECT_ROOT, 'models', 'public', currentBrain, 'boot', `${currentBrain}-horcrux.svg`);
        const force = args.includes('--force') || args.includes('--overwrite');

        // (vant#765) A guessed brain is only acceptable when the guess cannot be
        // wrong. Runs before the password prompt and before the overwrite guard:
        // an operator should not authenticate to learn the target is ambiguous.
        try {
            // `--brain=<name>` is the dispatcher's global channel: bin/vant.js
            // validates it and sets VANT_BRAIN, which the guard reads as a pin.
            const { activeBrainVerdict } = require('../lib/brain-path-cli');
            const brainVerdict = activeBrainVerdict({ force, op: 'horcrux create' });
            if (!brainVerdict.allowed) {
                console.error('\u274c ' + brainVerdict.message);
                console.error('   [' + brainVerdict.code + ']');
                process.exit(1);
            }
        } catch (e) {
            console.error('\u274c horcrux create refused: the brain guard could not answer (' + e.message + ')');
            process.exit(1);
        }

        const brainPath = (() => {
            try {
                const resolved = resolveBrainPath();
                if (resolved && typeof resolved.path === 'string' && resolved.path) return resolved.path;
            } catch (e) { /* fall through to the default layout */ }
            return path.join(PROJECT_ROOT, 'models', 'private', currentBrain);
        })();
        let createVerdict;
        try {
            createVerdict = require('../lib/horcrux-safe').createOverwriteVerdict({
                targetPath: outputPath,
                discoveredStone: defaultPath,
                hasBrain: brainHasContent(brainPath),
                brainPath,
                force
            });
        } catch (e) {
            console.error('❌ horcrux create refused: the overwrite guard could not answer (' + e.message + ')');
            process.exit(1);
        }
        if (!createVerdict.allowed) {
            console.error('❌ ' + createVerdict.message);
            console.error('   [' + createVerdict.code + ']');
            process.exit(1);
        }
        if (force) console.error('⚠️  --force: an existing stone may be replaced.');

        // (pass 71, issue #93) Resolve the password BEFORE the default-path
        // template and before the guard below. (pass 246, issue #201) The
        // chain is arg -> env ONLY: the old p_-filename guess was a secret
        // disclosure (a filename is world-readable metadata). A non-TTY
        // run with no password now REFUSES with guidance instead of
        // guessing; interactive runs get a terminal-hidden prompt.
        const positionalPw = positionals[1];
        let password = positionalPw || process.env.VANT_BRAIN_PASSWORD || null;
        if (positionalPw) {
            console.error('⚠️  Passing the brain password as a CLI argument is DEPRECATED (it is readable in ps/cmdline).');
            console.error('    Preferred: VANT_BRAIN_PASSWORD env var, or omit it to be prompted.');
        }
        if (!password && process.stdin.isTTY) {
            const readline = require('readline');
            if (!process.stdin.isTTY) {
                console.error('vant horcrux create: a password is required and stdin is not a terminal.');
                console.error('Pass it as the second argument: vant horcrux create <path> <password>');
                process.exit(1);
            }
            const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
            process.stderr.write('Brain password: ');
            password = await new Promise((resolve) => {
                rl.question('', (answer) => {
                    rl.close();
                    process.stderr.write('\n');
                    resolve(String(answer || '').trim() || null);
                });
            });
        }
        if (!password) {
            if (!process.stdin.isTTY) {
                console.error('vant horcrux create: no password and stdin is not a terminal, so there is nobody to prompt.');
            }
            console.log('❌ Password required');
            console.log('Usage: vant horcrux create <path> <password>');
            console.log('   Or set VANT_BRAIN_PASSWORD env var');
            process.exit(2);
        }
        
        // (round 57) The path here is the operator's own destination, not
        // untrusted data: `trustedOutputPath` lets an absolute target outside
        // the workspace work (a mounted drive, $HOME, /tmp) while the library
        // keeps the full VAF wall for every other caller. Say the path we will
        // actually write, so a relative arg is not mistaken for a repo path.
        console.log('Creating horcrux:', path.resolve(outputPath));
        
        const transform = require('../lib/transform');
        // (#195, pass 207) Optional carrier art pack: `vant horcrux create <path> <pw> --art backup|stone|comms|airgap|crest`.
        // Default = the transform fallback's AMBER-DEEP backup pack (seeded
        // from the active brain name). Unknown pack → refuse before gather.
        const artFlagIdx = args.indexOf('--art');
        const templateStyle = artFlagIdx >= 0 && args[artFlagIdx + 1] && !args[artFlagIdx + 1].startsWith('-')
            ? args[artFlagIdx + 1] : null;
        if (artFlagIdx >= 0) {
            const reserved = require('../lib/art-packs').PACKS;
            if (!templateStyle || !reserved.includes(templateStyle)) {
                console.error('❌ Unknown art pack: ' + (args[artFlagIdx + 1] || '(none)'));
                console.error('   Reserved packs: ' + reserved.join(', '));
                process.exit(1);
            }
            console.log('Art pack:', templateStyle);
        }
        // (#792) PAYLOAD SCOPE IS EXPLICIT. A stone is a brain backup, and a
        // multi-brain stone is a full-install archive wearing that name - a
        // restore then writes every unrelated project back. So: no --brains in
        // a tree that holds more than one brain is a refusal, not a sweep.
        // `--brains all` is the opt-in for the old full-install behavior.
        const _brainsIdx = args.indexOf('--brains');
        const scopeArg = _brainsIdx >= 0 ? args[_brainsIdx + 1] : null;
        if (_brainsIdx >= 0 && (!scopeArg || scopeArg.startsWith('-'))) {
            console.error('❌ --brains needs a value: <names> or all');
            process.exit(2);
        }
        let scope;
        try {
            scope = transform.resolveStoneScope(scopeArg);
        } catch (e) {
            console.error('❌ ' + e.message);
            process.exit(1);
        }
        const brainsFilter = scope.brains;
        if (scope.scope === 'all') {
            console.log('Payload scope: every brain (' + scope.available.length + ')');
        } else if (scope.scope === 'list') {
            console.log('Payload scope: only ' + scope.brains.join(', '));
        } else {
            console.log('Payload scope: ' + scope.brains.join(', ')
                + ' (the only brain here; --brains all captures every brain)');
        }
        // (#792 req 5) a stone is a memory, not a keyring: the plaintext is
        // scanned before sealing and a live credential refuses the mint.
        const allowSecrets = args.includes('--allow-secrets');
        if (allowSecrets) {
            console.error('⚠️  --allow-secrets: a credential will be sealed into this stone.');
            console.error('    Only do this for a PRIVATE stone. A stone in a repo is published.');
        }
        let result;
        try {
            result = await transform.toHorcrux(outputPath, { password, templateStyle, brains: brainsFilter, allowSecrets, trustedOutputPath: true });
        } catch (e) {
            if (e && e.code === 'HORCRUX_SECRET_DETECTED') {
                console.error('❌ ' + e.message);
                process.exit(1);
            }
            throw e;
        }
        
        console.log('\n✅ Created!');
        console.log('Path:', result.path);
        console.log('Size:', result.size);
        console.log('Format:', result.format || 'steganography');

        // (pass 89 — prime #100) Search hygiene: stones are one huge line of
        // ciphertext; a repo-wide match echoes the whole wall. Auto-ensure a
        // repo-root .ignore covers the stone's directory (ripgrep honors it,
        // git does NOT — the stone stays tracked for disaster recovery).
        // (pass 91 — prime #113) The .ignore must live at the WORKSPACE root
        // (where the caller runs vant / where rg walks), NOT the install
        // root: REPO_ROOT is __dirname/.., so when vant runs from a global
        // install or a cwd unrelated to the install tree, path.relative
        // produced '../../..' escape chains and the file landed nowhere
        // (mounted sandbox roots). Resolve the workspace from the caller's
        // cwd — nearest ancestor (inclusive) holding .git or models/ — and
        // write workspace-root-relative globs. Stone outside the workspace
        // → skip with a hint instead of silently writing the wrong tree;
        // no ancestor marker at all → fall back to the stone's own dir
        // (rg applies the nearest .ignore, so a sibling .ignore still works).
        try {
            // (Issue #176 QC) The old behavior MUTATED `.ignore` on every
            // create without asking — on installs where .ignore is a tracked
            // file (Rook's tree) a backup verb dirtied the working tree
            // silently. Search hygiene is now OPT-IN: the flag appends, the
            // default only prints the hint (the repo's checked-in .ignore
            // already covers models/public/*/boot/*.svg stones).
            if (!args.includes('--add-to-ignore')) {
                console.log('Search hygiene hint: stones are search-hostile (one ~800KB base64 line).');
                console.log('  Add an entry to .ignore for tools that honor it: pass --add-to-ignore next time.');
            } else {
                const fs = require('fs');
                let wsRoot = path.resolve(process.cwd());
                while (true) {
                    if (fs.existsSync(path.join(wsRoot, '.git')) || fs.existsSync(path.join(wsRoot, 'models'))) break;
                    const parent = path.dirname(wsRoot);
                    if (parent === wsRoot) { wsRoot = null; break; }
                    wsRoot = parent;
                }
                const stoneAbs = path.resolve(result.path || outputPath);
                if (!wsRoot) wsRoot = path.dirname(stoneAbs);
                const relStone = path.relative(wsRoot, stoneAbs);
                if (relStone.startsWith('..') || path.isAbsolute(relStone)) {
                    console.log('Search hygiene skipped: stone is outside the workspace root (' + wsRoot + ').');
                } else {
                    const dirPattern = path.dirname(relStone).split(path.sep).join('/') + '/*.svg';
                    const ignorePath = path.join(wsRoot, '.ignore');
                    let ignore = '';
                    if (fs.existsSync(ignorePath)) ignore = fs.readFileSync(ignorePath, 'utf8');
                    if (!ignore.split(/\r?\n/).some(l => l.trim() === dirPattern)) {
                        const note = ignore.trimEnd()
                            + '\n\n# horcrux stone (auto-added by vant horcrux create, prime #100):\n'
                            + '# one ~800KB+ base64 line per stone — search tools: skip, git: keep tracking.\n'
                            + dirPattern + '\n';
                        fs.writeFileSync(ignorePath, note);
                        console.log('Search hygiene: added ' + dirPattern + ' to ' + ignorePath + ' (stones stay git-tracked).');
                    }
                }
            }
        } catch (e) { /* non-fatal — hint only */ }

    } else if (subcmd === 'refresh') {
        if (args[1] === '-h' || args[1] === '--help') {
            console.log(`vant horcrux refresh [password]

Regenerates the discovered boot stone in place: same path, fresh brain snapshot,
round-trip validated before the old stone is replaced. Discovers the first
<agent>-p_*.svg in models/public/<brain>/boot/ (active brain first).

  --brains <a,b>|all   payload scope (required when the tree holds more than one brain)
  --allow-secrets      permit a stone that carries a credential
  --art <pack>         carrier art pack

Password order: positional arg, VANT_BRAIN_PASSWORD, interactive prompt, then a
boot-convention p_<password> filename. -h/--help prints this text and exits 0.`);
            process.exit(0);
        }
        _requireFlagValues(args, ['--brains', '--art'], 'vant horcrux refresh [password] [--brains <names>|all]');
        _rejectUnknownFlags(args, ['--brains', '--art', '--allow-secrets'], 'vant horcrux refresh [password] [--brains <names>|all]');
        // (pass 21) Boot horcruxes are point-in-time snapshots that ONLY ever
        // get restored, never regenerated — the backup drifts further from the
        // live brain every session. refresh regenerates the discovered boot
        // horcrux in place: fresh gather, same path, same password (from the
        // filename convention / env / arg), written to a temp file first and
        // renamed only after a successful encode, so a failed gather can never
        // destroy the only backup.
        const positionalPw = _positionals(args, ['--brains', '--art'])[0];
        const target = defaultPath;
        if (!target) {
            console.error('❌ No boot horcrux to refresh.');
            console.error('   Searched models/public/<stack>/boot/ for <agent>-p_*.svg');
            console.error('   Create one first: vant horcrux create models/public/<brain>/boot/<agent>-p_<pw>.svg <pw>');
            process.exit(1);
        }

        // (pass 246, issue #201 / pass 290, issue #223) Resolve password by
        // the chain arg → env → secret store → boot-convention filename →
        // prompt. The boot convention (<agent>-p_<pw>.svg inside a boot dir,
        // and refresh's target IS one) resolvess by default now; any other
        // p_-filename needs VANT_ALLOW_FILENAME_PW=true, and explicit
        // VANT_ALLOW_FILENAME_PW=false turns the filename off entirely.
        let password = positionalPw || process.env.VANT_BRAIN_PASSWORD || null;
        if (positionalPw) {
            console.error('⚠️  Passing the brain password as a CLI argument is DEPRECATED (it is readable in ps/cmdline).');
            console.error('    Preferred: VANT_BRAIN_PASSWORD env var.');
        }
        if (!password) {
            try {
                const secret = require('../lib/secret');
                password = await secret.get('brain');
            } catch (e) { /* fall through to filename below */ }
        }
        if (!password) {
            const secret = require('../lib/secret');
            password = secret.resolveFilenamePassword ? secret.resolveFilenamePassword(target) : null;
        }
        if (!password) {
            console.error('❌ Password required (refresh must re-encrypt with the same key):');
            console.error('     • env var:        VANT_BRAIN_PASSWORD=...');
            console.error('     • boot-convention <agent>-p_<pw>.svg filenames resolve by default; others: VANT_ALLOW_FILENAME_PW=true');
            process.exit(1);
        }

        // (#195, pass 207) Optional carrier art pack: `vant horcrux refresh <pw> --art backup|stone|comms|airgap|crest`.
        const _artIdx = args.indexOf('--art');
        let _artPack = null;
        if (_artIdx >= 0) {
            _artPack = args[_artIdx + 1] && !args[_artIdx + 1].startsWith('-') ? args[_artIdx + 1] : null;
            const _reserved = require('../lib/art-packs').PACKS;
            if (!_artPack || !_reserved.includes(_artPack)) {
                console.error('❌ Unknown art pack: ' + (args[_artIdx + 1] || '(none)'));
                console.error('   Reserved packs: ' + _reserved.join(', '));
                process.exit(1);
            }
            console.log('Art pack:', _artPack);
        }

        const transform = require('../lib/transform');
        // (#792) refresh RE-GATHERS the live brain, so it carries the same
        // payload-scope law as create: an unscoped refresh in a multi-brain
        // tree is a refusal, and --brains all is the explicit full sweep.
        const _brainsIdx2 = args.indexOf('--brains');
        const _scopeArg2 = _brainsIdx2 >= 0 ? args[_brainsIdx2 + 1] : null;
        if (_brainsIdx2 >= 0 && (!_scopeArg2 || _scopeArg2.startsWith('-'))) {
            console.error('❌ --brains needs a value: <names> or all');
            process.exit(2);
        }
        let scope2;
        try {
            scope2 = transform.resolveStoneScope(_scopeArg2);
        } catch (e) {
            console.error('❌ ' + e.message);
            process.exit(1);
        }
        const brainsFilter = scope2.brains;
        if (scope2.scope === 'all') {
            console.log('Payload scope: every brain (' + scope2.available.length + ')');
        } else if (scope2.scope === 'list') {
            console.log('Payload scope: only ' + scope2.brains.join(', '));
        } else {
            console.log('Payload scope: ' + scope2.brains.join(', ')
                + ' (the only brain here; --brains all captures every brain)');
        }
        const allowSecrets2 = args.includes('--allow-secrets');
        if (allowSecrets2) {
            console.error('⚠️  --allow-secrets: a credential will be sealed into this stone.');
            console.error('    Only do this for a PRIVATE stone. A stone in a repo is published.');
        }
        // (pass 23) Shared safe-write flow via lib/horcrux-safe.js:
        // tmp → round-trip validate → rename. Also cwd-safe: the helper
        // resolves every path against VANT_REPO_ROOT/install root, so a
        // refresh invoked through the dispatcher from a foreign cwd no
        // longer depends on process.cwd() being the repo (the pass-21
        // version was cwd-fragile).
        // (pass 21) vaf.checkPathTraversal blocks ABSOLUTE paths (toHorcrux
        // runs it on its input), so encode/decode always receive
        // REPO-RELATIVE tmp paths from the helper.
        const { safeWriteHorcrux } = require('../lib/horcrux-safe');
        console.log('Refreshing boot horcrux:', target);

        await safeWriteHorcrux(path.relative(PROJECT_ROOT, target), {
            anchorRoot: PROJECT_ROOT,
            label: 'horcrux',
            log: (m) => console.log(m.replace(/^ {3}/, '  ')),
            password,
            templateStyle: _artPack,
            brains: brainsFilter,
            // (#195) Optional art pack carried through for the encode step.
            allowSecrets: allowSecrets2,
            encode: (rel, o) => transform.toHorcrux(rel, { password: o.password, templateStyle: o.templateStyle || null, brains: o.brains, allowSecrets: o.allowSecrets === true }),
            decode: (rel, o) => transform.validateHorcruxFile(rel, { password: o.password }),
            validate: (check) => (check && check.valid !== false)
                ? true
                : { valid: false, errors: [check && check.error || 'unknown'] }
        });
        console.log('\n✅ Refreshed!');
        console.log('Path:', target);
        console.log('Timestamp:', new Date(Date.now()).toISOString());
    } else if (subcmd === 'drill') {
        // (#792 req 1) Minting is not continuity: a stone that has never been
        // restored is a hope. This rehearses the whole ceremony and names the
        // step that broke.
        if (args[1] === '-h' || args[1] === '--help') {
            console.log(`vant horcrux drill [stone] [--brain <name>] [--allow-secrets] [--keep] [--json]

  Mint (or take) a stone, verify its two claims, compare the payload to the
  brain it describes, restore it into a throwaway brain and compare what landed.
  Exit 0 pass, 1 any step broke.

  --brain <name>    mint from this brain (default: the active one)
  --allow-secrets   permit a stone carrying a credential (req 5 otherwise refuses)
  --keep            keep the scratch stone and the scratch brain
  --json            machine-readable receipt, for a host repo's CI`);
            process.exit(0);
        }
        const drillArgs = args.slice(1);
        const flag = (name) => {
            const i = drillArgs.indexOf(name);
            if (i === -1) return null;
            const value = drillArgs[i + 1];
            return value && !value.startsWith('--') ? value : true;
        };
        const wantJson = drillArgs.includes('--json');
        const stoneArg = drillArgs.find((a) => !a.startsWith('--') && drillArgs[drillArgs.indexOf(a) - 1] !== '--brain');
        const drillOpts = {
            stone: stoneArg || null,
            brain: typeof flag('--brain') === 'string' ? flag('--brain') : null,
            allowSecrets: drillArgs.includes('--allow-secrets'),
            keep: drillArgs.includes('--keep')
        };
        if (process.env.VANT_BRAIN_PASSWORD) drillOpts.password = process.env.VANT_BRAIN_PASSWORD;
        const drillMod = require('../lib/horcrux-drill');
        let receipt;
        try {
            receipt = await drillMod.drill(drillOpts);
        } catch (e) {
            console.error('\u274c Drill crashed: ' + ((e && e.message) || e));
            process.exit(1);
        }
        if (wantJson) {
            console.log(JSON.stringify(receipt, null, 2));
        } else {
            console.log('\n\u23f1  HORCRUX RESTORE DRILL\n');
            for (const step of receipt.steps) {
                const mark = step.ok ? '\u2713' : '\u2717';
                const detail = step.detail ? '  ' + JSON.stringify(step.detail) : '';
                console.log('  ' + mark + ' ' + step.step + detail);
            }
            console.log('');
            if (receipt.drill === 'pass') {
                console.log('\u2705 Drill PASS \u2014 ' + receipt.files + ' file(s) of brain ' +
                    receipt.brain + ' round-tripped through ' + receipt.restored + ' restored file(s)');
                console.log('   carrier ' + String(receipt.carrier).slice(0, 16) + '\u2026  plaintext ' +
                    String(receipt.digest).slice(0, 16) + '\u2026');
            } else {
                console.log('\u274c Drill FAIL \u2014 ' + (receipt.code || 'unknown'));
                for (const f of receipt.failures) console.log('   ' + f.code + ': ' + f.message);
            }
        }
        process.exit(receipt.drill === 'pass' ? 0 : 1);

    } else if (subcmd === 'drift') {
        // (#792 req 3) The stone records the state it describes (repo, commit,
        // branch, version) and this gate compares it to the tree reading it. A
        // stone is point-in-time; without this check nothing tells you the tree
        // moved 40 commits or a version bump shipped without a re-seal.
        // Exit codes: 0 current, 1 drifted, 2 unclaimed/foreign/unreadable.
        if (!args[1] || args[1] === '-h' || args[1] === '--help') {
            console.log(`vant horcrux drift <stone> [--max-behind N] [--json]

  Compares the state a stone records (repo, commit, branch, version) to this tree.
  Exit 0 current, 1 drifted, 2 unclaimed/foreign/unreadable/unknown.

  --max-behind N   how many commits behind HEAD is tolerated (default 0)
  --json           machine-readable verdict, for a host repo's CI`);
            process.exit(args[1] === '-h' || args[1] === '--help' ? 0 : 2);
        }
        const stonePath = _pos(args)[1];
        let password = process.env.VANT_BRAIN_PASSWORD || null;
        if (!password) {
            const secret = require('../lib/secret');
            password = secret.resolveFilenamePassword ? secret.resolveFilenamePassword(stonePath) : null;
        }
        const mbIdx = args.indexOf('--max-behind');
        const maxBehind = mbIdx >= 0 ? parseInt(args[mbIdx + 1], 10) : 0;
        const drift = require('../lib/stone-drift');
        const d = drift.driftStone(stonePath, {
            password,
            maxBehind: Number.isFinite(maxBehind) ? maxBehind : 0
        });

        if (args.includes('--json')) {
            console.log(JSON.stringify(d, null, 2));
        } else {
            console.log('Stone drift: ' + d.status.toUpperCase());
            if (d.recorded) {
                console.log('   recorded: ' + [d.recorded.repo, d.recorded.branch, d.recorded.commit ? d.recorded.commit.slice(0, 12) : null, d.recorded.version].filter(Boolean).join(' '));
            }
            console.log('   live:     ' + [d.live.repo, d.live.branch, d.live.commit ? d.live.commit.slice(0, 12) : null, d.live.version].filter(Boolean).join(' '));
            if (d.behind !== null) console.log('   behind:   ' + d.behind + ' commit(s)');
            for (const reason of d.reasons) console.log('   - ' + reason);
            if (d.status === 'current') console.log('   The stone describes this tree.');
            if (d.status === 'drifted') console.log('   Re-seal it: vant horcrux refresh --brains <names>');
            if (d.status === 'unclaimed') console.log('   Re-seal it to record the state it describes.');
            if (d.status === 'foreign') console.log('   This stone belongs to another repo.');
            if (d.status === 'unknown') console.log('   Run this from a checkout (or a clone of it): with no git state the stone cannot be compared.');
            if (d.error) console.error('   ' + d.error);
        }

        if (d.status === 'current') process.exit(0);
        if (d.status === 'drifted') process.exit(1);
        process.exit(2);

    } else if (subcmd === 'verify') {
        if (args[1] === '-h' || args[1] === '--help') {
            console.log(`vant horcrux verify [stone]

With <stone>: verify a stone against the claim recorded at create: carrier
digest, plaintext brain digest, brain count and file count.
  Exit 0 verified, 1 mismatch or unreadable, 2 no claim recorded.
  Password: positional arg, boot-convention p_<password> filename,
  VANT_BRAIN_PASSWORD, or an interactive prompt.

With no stone: verify the current brain against its last anchor.
  Exit 0 verified, 1 divergence or unreadable, 2 no anchor yet.
  Run vant horcrux anchor [cause] to record or update the anchor.`);
            process.exit(0);
        }
        // (#792) `verify <stone>` grades a STONE: the carrier digest, the
        // plaintext brain digest and the brain count, against the claim the
        // stone recorded at create. A stone that has never been verified is a
        // backup that has never been restored. Exit codes mirror the brain
        // mode below: 0 verified, 1 mismatch/unreadable, 2 no claim recorded
        // (a stone minted before the claim existed - nothing to compare,
        // which is not a pass).
        if (_pos(args)[1]) {
            const stonePath = _pos(args)[1];
            let password = process.env.VANT_BRAIN_PASSWORD || null;
            if (!password) {
                const secret = require('../lib/secret');
                password = secret.resolveFilenamePassword ? secret.resolveFilenamePassword(stonePath) : null;
            }
            const verify = require('../lib/horcrux-verify');
            const v = verify.verifyStone(stonePath, { password });

            if (v.status === 'verified') {
                console.log('✅ Stone verified: the plaintext brain matches the claim recorded at create.');
                console.log('   carrier:  sha256:' + v.carrier);
                console.log('   content:  sha256:' + v.digest + '  (claimed ' + v.claim + ')');
                console.log('   brains:   ' + v.brains + (v.claimBrains === null ? '' : ' (claimed ' + v.claimBrains + ')'));
                console.log('   files:    ' + v.files);
                if (v.timestamp) console.log('   minted:   ' + new Date(v.timestamp).toISOString());
                process.exit(0);
            }
            if (v.status === 'unclaimed') {
                console.log('⚠️  Stone carries no plaintext digest — it predates the claim.');
                console.log('   carrier:  sha256:' + v.carrier);
                console.log('   content:  sha256:' + v.digest + '  (recomputed, nothing to compare)');
                console.log('   brains:   ' + v.brains + ', files: ' + v.files);
                console.log('   Re-seal it to attach the claim: vant horcrux refresh');
                process.exit(2);
            }
            if (v.status === 'unreadable') {
                console.error('❌ Stone unreadable: ' + v.error);
                if (v.carrier) console.error('   carrier:  sha256:' + v.carrier);
                process.exit(1);
            }
            console.error('❌ Stone MISMATCH: ' + v.error);
            console.error('   carrier:  sha256:' + v.carrier);
            console.error('   content:  sha256:' + v.digest);
            console.error('   claimed:  sha256:' + v.claim);
            console.error('   brains:   ' + v.brains + ' (claimed ' + v.claimBrains + '), files: ' + v.files);
            console.error('   The stone moved under its claim: re-mint it, do not trust this copy.');
            process.exit(1);
        }
        // (pass 176) #166 acceptance as a command: recompute the current
        // brain root, compare to the last anchor in the anchor ledger.
        // CI-safe exit codes: 0 verified, 1 diverged/unreadable, 2 no
        // anchor yet (fresh install — anchor it first with the printed
        // command; deliberately NOT an error exit so cron/CI can
        // distinguish "integrity failure" from "no baseline").
        const resolved = resolveBrainPath();
        reportConflicts(resolved);
        const brainPath = resolved.path;
        const { BrainVerifier } = require('../lib/state/brain-verify');
        const bv = new BrainVerifier(brainPath);
        const v = bv.verify();
        if (v.ok) {
            console.log('✅ Brain verified: current root matches the last anchor.');
            console.log('   root: ' + v.current);
            console.log('   anchored: ' + new Date(v.lastAnchored.timestamp).toISOString()
                + ' (' + (v.lastAnchored.cause || 'unspecified') + ')');
            process.exit(0);
        }
        if (v.lastAnchored === null) {
            console.log('⚠️  No anchors recorded yet for ' + brainPath + ' — nothing to verify against.');
            console.log('   Anchor a baseline first:');
            console.log('     vant horcrux anchor');
            process.exit(2);
        }
        console.log('❌ Brain DIVERGED from the last anchor.');
        console.log('   ' + v.divergence);
        console.log('   current:  ' + v.current);
        console.log('   anchored: ' + v.lastAnchored.root_hash);
        console.log('   If the change was intentional, re-anchor: vant horcrux anchor');
        process.exit(1);
    } else if (subcmd === 'anchor') {
        if (args[1] === '-h' || args[1] === '--help') {
            console.log(`vant horcrux anchor [cause]

Record a new anchor for the current brain after an intentional change.
cause is an optional label stored with the anchor.
-h/--help prints this text and exits 0.`);
            process.exit(0);
        }
        // (pass 176) re-anchor after an intentional change (the escape hatch
        // verify's divergence message points at). Not silent: prints what
        // got anchored so an accidental re-anchor is visible in logs.
        const resolved = resolveBrainPath();
        reportConflicts(resolved);
        const brainPath = resolved.path;
        const { BrainVerifier } = require('../lib/state/brain-verify');
        const bv = new BrainVerifier(brainPath);
        const cause = _pos(args)[1] || 'manual re-anchor (vant horcrux anchor)';
        const entry = bv.anchorNow(cause);
        console.log('✅ Anchored.');
        console.log('   root: ' + entry.root_hash);
        console.log('   cause: ' + entry.cause);
        process.exit(0);
    } else {
        console.error('Unknown command: ' + subcmd);
        console.error('Run "vant horcrux --help" for usage');
        process.exit(2);
    }
}

run().catch(e => {
    console.error('Error:', e.message);
    process.exit(1);
});
