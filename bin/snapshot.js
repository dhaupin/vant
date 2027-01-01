#!/usr/bin/env node
/**
 * Vant Brain Snapshot — create a verifiable stego-SVG horcrux of the
 * current vant brain state.
 *
 * Why this exists:
 *   The user wants a snapshot of the agent at the moment of the
 *   axolotl-branch cleanup work. The stego-SVG horcrux is the canonical
 *   format: the full brain state is encrypted with a password and
 *   embedded in an SVG using steganography.
 *
 * Convention (per models/public/vant/boot/README.md):
 *   Files in models/public/vant/boot/ named `<agent>-p_<password>.svg`
 *   are public brain horcruxes. The `p_` token signals "password-in-name",
 *   and the literal text after `p_` IS the decryption password. So the
 *   filename is self-describing: agent identity + decryption key in one.
 *   Example: nova-p_nova2026.svg is the nova brain encrypted with "nova2026".
 *
 *   The default snapshot path follows this convention. Pass --agent to
 *   override the agent name; a password is always required.
 *
 * Usage:
 *   vant snapshot                              # default: models/public/<brain>/boot/<brain>-p_<pw>.svg
 *                                              # password from --password, VANT_BRAIN_PASSWORD, or prompt
 *   vant snapshot --agent nova                 # nova-p_<pw>.svg
 *   vant snapshot --output <path>              # custom output path
 *   vant snapshot --password <pw>              # explicit (don't echo)
 *   vant snapshot --no-verify                  # skip round-trip check
 *
 * Side-effects (next to the .svg):
 *   - <file>.sha256 - integrity hash of the verified snapshot
 *   - <file>.manifest.json - timestamp, git context, format, size (--no-verify only)
 *
 * The .svg is gitignored (the existing nova-p_nova2026.svg is tracked
 * because it's part of the public brain template; new private snapshots
 * of live state should not be tracked because they may contain private
 * brain content).
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// The package root locates Vant's own modules. Brain content and snapshot
// outputs belong to the CALLER'S project (process.cwd()), the same tree the
// dispatcher keeps for every routed command. Anchoring project paths at the
// package checkout made a scratch-folder snapshot read and write the source
// repo's models/ tree instead of the scratch brain.
const REPO_ROOT = path.resolve(__dirname, '..');
const PROJECT_ROOT = process.cwd();
const fromRoot = (p) => (path.isAbsolute(p) ? p : path.join(PROJECT_ROOT, p));

// (1b) Capability gate — snapshot writes land in models/ + sidecar files
//
// Pass 18 bin sweep fix: this used to hard-refuse whenever canWrite() was
// false, which is every plain `vant snapshot` invocation (default sandbox
// ships canWrite:false). The command was advertised in help + docs but
// literally never worked standalone. Per lib/sandbox.js's own semantics, a
// FRESH default sandbox (not explicitly configured) is allow-with-warning —
// only an explicitly locked-down sandbox enforces denial. So: self-grant
// write on a fresh sandbox (same trust level as `vant org grant`, a direct
// user CLI invocation), and still refuse when a host has deliberately
// locked the sandbox down.
function _checkWrite() {
    // (round 63) lib/gate.js owns this policy. The pass-18 inline probe read
    // the STATIC verdict, self-granted by calling setCapabilities (flipping the
    // process into enforcement mode for every unlisted capability), swallowed
    // every non-"capability" failure so an unloadable sandbox read as ALLOW,
    // and refused with a bare Error carrying no code. The gate allows the
    // untouched default stub with one advisory and refuses a deliberately
    // locked-down host with CAPABILITY_NOT_ALLOWED.
    try {
        require('../lib/gate').requireCapability('canWrite', { scope: 'snapshot-cli', operation: 'snapshot' });
    } catch (e) {
        const code = (e && e.code) || 'CAPABILITY_NOT_ALLOWED';
        console.error('[snapshot] refused (' + code + '): ' + ((e && e.message) || e));
        process.exit(1);
    }
}

// No public default password and no fixed agent name: the password comes from
// --password, VANT_BRAIN_PASSWORD or an interactive prompt, and the default
// agent is the active brain the CLI resolver returns.

// (pass 23) The tmp→validate→rename backup-safety flow now lives in
// lib/horcrux-safe.js (shared with `vant horcrux refresh`). snapshot keeps
// only the plan-shaped summary for its output (usedTmp + absTarget for the
// sha sidecar, which hashes whatever file is the backup at the end).
function safeWritePlan(outputRel) {
    const absTarget = fromRoot(outputRel);
    return {
        usedTmp: fs.existsSync(absTarget),
        absTarget
    };
}

function help() {
    console.log(`
Vant Brain Snapshot - verifiable stego-SVG brain snapshot

Usage:
  vant snapshot [options]

Options:
  -o, --output <path>   Output file inside the repo (default: models/public/<brain>/boot/<agent>-p_<pw>.svg)
  -a, --agent <name>    Agent name in the default filename (default: the active brain)
  -p, --password <pw>   Explicit password (default: VANT_BRAIN_PASSWORD, then interactive prompt)
  --brain <name>        Brain for the default output path; also scopes the payload to that brain
  --brains <a,b>        Seal only these brains (use --brains all for every brain)
  --no-verify           Skip round-trip verification
  --force               Accept a guessed active brain on purpose
  -h, --help            Show this help

Writes <output>.sha256 beside the .svg on a verified run; --no-verify writes <output>.manifest.json instead.
By default the stone contains the active brain only; --brain also scopes the payload.
`);
}

function parseArgs(argv) {
    const args = {
        output: null,
        password: null,
        agent: null,
        verify: true
    };
    const needValue = (i, flag) => {
        const value = argv[i + 1];
        if (value === undefined || value === '' || String(value).startsWith('-')) {
            console.error(`Option ${flag} needs a value`);
            console.error('Usage: vant snapshot [--output <file>] [--agent <name>] [--brain <name>] [--brains a,b] [--password <pw>] [--no-verify] [--force]');
            process.exit(2);
        }
        return value;
    };
    for (let i = 2; i < argv.length; i++) {
        if (argv[i] === '--output' || argv[i] === '-o') { args.output = needValue(i, argv[i]); i++; }
        else if (argv[i] === '--password' || argv[i] === '-p') { args.password = needValue(i, argv[i]); i++; }
        else if (argv[i] === '--agent' || argv[i] === '-a') { args.agent = needValue(i, argv[i]); i++; }
        else if (argv[i] === '--no-verify') args.verify = false;
        else if (argv[i] === '--brain') { args.brain = needValue(i, argv[i]); i++; }
        // (vant#765) the deliberate escape for a guessed brain (see deriveOutput)
        else if (argv[i] === '--force') args.force = true;
        // (issue #219) THE PAYLOAD FILTER: --brains <a,b> scopes the stone to
        // those brains (the output --brain only moves the file). No filter =
        // full-install capture today's behavior; a multi-brain capture warns.
        else if (argv[i] === '--brains') {
            const raw = needValue(i, argv[i]);
            args.brains = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
            i++;
        }
        else if (argv[i] === '-h' || argv[i] === '--help' || argv[i] === 'help') {
            help();
            process.exit(0);
        }
        else args.unknown = args.unknown || argv[i];
    }
    if (args.unknown) {
        // A flag-only CLI that ignores a stray positional TAKES A SNAPSHOT for
        // it: `vant snapshot zzz-bogus` wrote a stone and exited 0.
        console.error(`Unknown argument: ${args.unknown}`);
        console.error('Usage: vant snapshot [--output <file>] [--agent <name>] [--brain <name>] [--brains a,b] [--password <pw>] [--no-verify] [--force]');
        process.exit(2);
    }
    return args;
}

function deriveOutput(args, password) {
    // Keep paths REPO-RELATIVE (O-9 fix): vaf.checkPathTraversal blocks
    // absolute paths under /home/... as sensitive system paths, which made
    // every snapshot output "Path traversal blocked" (see labs/tasks/log/ R-5).
    // Validate the RELATIVE path; toHorcrux/atomicWrite resolve from cwd.

    if (args.output) {
        const rel = path.relative(PROJECT_ROOT, path.resolve(args.output));
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
            throw new Error('--output must stay inside the project (got: ' + args.output + ')');
        }
        const vaf = require(path.join(REPO_ROOT, 'lib', 'vaf'));
        const check = vaf.checkPathTraversal(rel);
        if (check.blocked) throw new Error('Output path blocked: ' + check.reason);
        return rel;
    }
    // (vant#765) The default sink is the ACTIVE brain's boot dir. When
    // models/state.json is absent that brain is a guess: the stone would land
    // under a brain nobody named, and `horcrux list`/boot scans would file it
    // there. Same decision table as `horcrux create` — refuse only when the
    // guess CAN be wrong, and name both escapes.
    if (!args.brain) {
        const { activeBrainVerdict } = require(path.join(REPO_ROOT, 'lib', 'brain-path-cli'));
        const verdict = activeBrainVerdict({ force: args.force === true, op: 'snapshot' });
        if (!verdict.allowed) {
            console.error('\u274c ' + verdict.message);
            console.error('   [' + verdict.code + ']');
            console.error('   Escape without naming a brain: --output <file> (an explicit sink needs no guess).');
            process.exit(1);
        }
    }
    // (pass 22) Convention: <agent>-p_<password>.svg in the CURRENT BRAIN's
    // boot dir (models/public/<brain>/boot/), resolved from state.json via
    // lib/brain — NOT the hardcoded models/public/vant/boot/ the old default
    // used, which only matched the 'vant' brain by coincidence.
    const brain = safeName(args.brain || _currentBrainName(), 'brain name');
    const agent = safeName(args.agent || brain, 'agent name');
    const pw = safeName(password, 'password');
    return path.join('models', 'public', brain, 'boot', `${agent}-p_${pw}.svg`);
}

async function getPassword(args) {
    if (args.password) return args.password;
    if (process.env.VANT_BRAIN_PASSWORD) return process.env.VANT_BRAIN_PASSWORD;
    if (!process.stdin.isTTY) {
        throw new Error(
            'Password required: no password was given and stdin is not a terminal. ' +
            'Pass --password <pw>, set VANT_BRAIN_PASSWORD, or run in a terminal to be prompted.'
        );
    }
    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    process.stderr.write('Brain password: ');
    const answer = await new Promise((resolve) => {
        rl.question('', (line) => {
            rl.close();
            process.stderr.write('\n');
            resolve(String(line || '').trim());
        });
    });
    if (answer) return answer;
    throw new Error(
        'Password required: pass --password <pw>, set VANT_BRAIN_PASSWORD, ' +
        'or run in a terminal to be prompted.'
    );
}

// (vant#765) Current brain name for the default output path.
//
// The RESOLVER decides (VANT_BRAIN / --brain > models/state.json > default).
// `brain.getCurrentBrain()` is the module-load pointer: it freezes when
// brain.js loads, so a process pinned with `--brain=alpha` (the dispatcher
// turns that into VANT_BRAIN) still answered the operator's default and put
// the stone in `models/public/vant/boot/` - the wrong brain's boot dir, with
// nothing erroring. lib/brain-path-cli.js exists for exactly this; it was
// never adopted here.
function _currentBrainName() {
    try {
        const { resolveBrainName } = require(path.join(REPO_ROOT, 'lib', 'brain-path-cli'));
        const name = resolveBrainName();
        if (typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) return name;
    } catch (e) { /* fall through */ }
    try {
        const state = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'models', 'state.json'), 'utf8'));
        if (typeof state.currentBrain === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(state.currentBrain)) return state.currentBrain;
        if (Array.isArray(state.stack) && state.stack.length > 0) return state.stack[0];
    } catch (e) { /* fall through */ }
    return 'vant';
}

// (pass 22) Overwrite plan for the in-flight snapshot. Module-scope so the
// summary/sidecar code knows which file ended up as the backup. (pass 23:
// cleanup lives inside lib/horcrux-safe.js; no tmp files escape to here.)
let plan = { usedTmp: false, absTarget: null };

function getGitContext() {
    try {
        const { execSync } = require('child_process');
        const commit = execSync('git rev-parse HEAD', { cwd: PROJECT_ROOT, encoding: 'utf8' }).trim();
        const branch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: PROJECT_ROOT, encoding: 'utf8' }).trim();
        const dirty = execSync('git status --porcelain', { cwd: PROJECT_ROOT, encoding: 'utf8' }).trim();
        return { commit, branch, dirty: dirty.length > 0 };
    } catch (e) {
        return { commit: 'unknown', branch: 'unknown', dirty: false, error: e.message };
    }
}

function safeName(s, label) {
    const str = String(s || '');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(str)) {
        throw new Error(`${label} contains invalid characters: ${str.slice(0, 40)}`);
    }
    return str;
};

async function run() {
    const args = parseArgs(process.argv);
    // (1b) capability gate AFTER arg parse so --help/usage stays available
    // and smoke runs see output; refusal still precedes ANY file write.
    _checkWrite();
    const password = await getPassword(args);
    const output = deriveOutput(args, password);
    // Project paths resolve from the caller's cwd (PROJECT_ROOT). Do not
    // chdir to the package checkout: lib/transform gathers models/ relative
    // to cwd, and a scratch-folder snapshot must seal the scratch brain.
    const git = getGitContext();
    // (pass 22) Backup-safety plan: overwrite an existing horcrux via the
    // tmp→validate→rename flow (inside lib/horcrux-safe.js since pass 23);
    // new targets write directly. Assigned to the module-scope `plan` so the
    // summary/sidecar code knows which file is the backup.
    plan = safeWritePlan(output);

    // (issue #226) `--brain <name>` names the STONE — but an operator
    // reasonably assumes it also scopes the payload. From now on it DOES:
    // --brain X implies --brains X unless an explicit --brains was given.
    // Escape hatch stays explicit: --brains all = unscoped full capture.
    // The effective scope is printed on EVERY snapshot either way, and a
    // single-brain stone whose embedded shared state points elsewhere
    // gets a loud currentBrain mismatch notice instead of a later
    // "vant health shows the wrong brain" surprise.
    if (args.brains && args.brains.length === 1 && String(args.brains[0]).toLowerCase() === 'all') {
        args.brains = null;
    } else if (args.brain && !args.brains) {
        args.brains = [args.brain];
    } else if (!args.brains) {
        // (T1037 follow-up) A bare `vant snapshot` used to capture EVERY
        // brain in the tree ("ALL minds + shared state") and file the result in
        // the brain's boot dir - `models/public/<brain>/boot/`, which is the
        // TRACKED OS template and a publicly-known password. The smoke battery
        // runs every bin, so one `node tests/ci.js` on a developer's machine
        // sealed 23 brains (their memory, escrow books, 16 msg conversations)
        // into a tracked file that the next `git add -A` shipped. Measured on
        // this workspace: the committed stone decoded to "Brains: 23".
        //
        // A stone filed under brain B now CONTAINS brain B, the same rule
        // `--brain X implies --brains X` already states. An unscoped capture is
        // still available, but it must be asked for: `--brains all`.
        const scope = safeName(args.brain || _currentBrainName(), 'brain name');
        args.brains = [scope];
        console.log('Payload scope:', 'only ' + scope,
            '(default: a stone contains the brain it is filed under; --brains all captures every mind)');
    }

    // (issue #219) the filter rides into the gather via safeWriteHorcrux's
    // opts — the encode closure below must forward it.
    if (args.brains) {
        if (args.brains.length === 0) {
            console.error('❌ --brains resolved to zero names');
            process.exit(1);
        }
        console.log('Payload scope:', 'only ' + args.brains.join(', '),
            args.brain && args.brains.length === 1 && args.brains[0] === args.brain ? '(implied by --brain; --brains all escapes)' : '');
    } else {
        console.log('Payload scope:', 'ALL minds + shared state (no filter)');
    }
    if (args.brains && args.brains.length === 1) {
        try {
            const state = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'models', 'state.json'), 'utf8'));
            const liveCurrent = state.currentBrain || (state.stack && state.stack[0]) || null;
            if (liveCurrent && liveCurrent !== args.brains[0]) {
                console.log(`   ⚠ embedded shared state wakes currentBrain=${liveCurrent} on this ${args.brains[0]}-scoped stone;`);
                console.log(`     point the sealing install at the target brain first (\`vant brain set currentBrain ${args.brains[0]}\`) or destine the operator for that brain.`);
            }
        } catch (e) { /* no state file → nothing to warn about */ }
    }

    // Make sure the target directory exists (resolved from the caller project)
    fs.mkdirSync(path.dirname(fromRoot(output)), { recursive: true });

    console.log('=== Vant Brain Snapshot ===');
    console.log('Agent:  ', args.agent);
    console.log('Output: ', output);
    if (plan.usedTmp) console.log('Mode:   ', 'existing backup — tmp-write, validate, then replace');
    console.log('Branch: ', git.branch);
    console.log('Commit: ', git.commit);
    console.log('Dirty:  ', git.dirty);

    // Create the horcrux (full payload: agents, teams, islands, brainStorage, etc.)
    const transform = require(path.join(REPO_ROOT, 'lib', 'transform'));
    const { safeWriteHorcrux } = require(path.join(REPO_ROOT, 'lib', 'horcrux-safe'));
    console.log('\n1. Creating stego-SVG horcrux...');
    // (pass 23) Shared safe-write flow: existing targets go through
    // tmp → validate → rename; new targets write directly. The helper
    // returns the decoded+validated payload so the contents summary
    // doesn't re-read the file.
    const outcome = await safeWriteHorcrux(output, {
        anchorRoot: PROJECT_ROOT,
        label: 'snapshot',
        log: (m) => console.log(m),
        password: password,
        brains: args.brains && args.brains.length ? args.brains : null,
        // A snapshot is a local, private copy of the install: agent keys ride it.
        encode: (rel, o) => transform.toHorcrux(rel, { password: o.password, brains: o.brains, allowSecrets: true }),
        decode: (rel, o) => transform.fromHorcrux(rel, { password: o.password }),
        validate: (data) => transform.validateHorcruxData(data)
    });
    const result = outcome.result;
    const data = outcome.data;
    console.log('   Path:  ', outcome.absTarget);
    console.log('   Size:  ', (outcome.size || result.size), 'bytes');
    console.log('   Format:', result.format || 'steganography');
    console.log('   Version: ', data.version);
    console.log('   Type:    ', data.type);

    // Write a sidecar manifest (NOT encrypted, but gitignored). (pass 22)
    // Written AFTER verification so it never describes a backup that failed
    // validation and was discarded; it is written before the replace so a
    // crash between rename and final output still documents what landed.
    const writeManifest = () => {
        // Sidecars resolve from PROJECT_ROOT — the project-relative `output`
        // string must never be handed to writeFileSync bare.
        const manifestPath = fromRoot(output + '.manifest.json');
        const manifest = {
            created: new Date().toISOString(),
            format: result.format,
            // (pass 23) true final size — the stat of the tmp file, not the
            // encode result's string length (they differ for stego).
            size: outcome.size || result.size,
            git,
            passwordSet: !!password,
            replacedExisting: outcome.replaced
        };
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
        console.log('   Manifest:', manifestPath);
    };

    if (!args.verify) {
        // (pass 22/23) --no-verify on an EXISTING backup is impossible now:
        // the shared helper validates+replaces before returning, so reaching
        // this point means either a new target (skip freely) or an existing
        // one that ALREADY validated and was replaced. Keep the guard for
        // intent clarity; it is unreachable by construction.
        if (plan.usedTmp) {
            console.error('\n❌ --no-verify is not allowed when overwriting an existing horcrux');
            process.exit(1);
        }
        writeManifest();
        console.log('\n=== Done (verification skipped) ===');
        return;
    }

    console.log('   Validation: OK (round-trip, inside safe-write helper)');

    // Smoke-restore into a sandbox path so we don't clobber the live brain.
    // Use lib/transform.restore with merge:true so it doesn't destroy state.
    // We don't actually write anywhere — we just call the function with a
    // dryRun flag if available. Otherwise, do a structural diff.
    const stats = {
        agentCount: data.agents?.agents?.agents?.length || 0,
        brainCount: data.brainStorage?.brains ? Object.keys(data.brainStorage.brains).length : 0,
        fileCount: data.brainStorage?.count || 0,
        corpusLoaded: data.corpus?.loaded,
        teamsOrgs: data.teams?.orgs?.length || 0,
        teamsDepts: data.teams?.depts?.length || 0,
        teamsTeams: data.teams?.teams?.length || 0,
        islands: data.islands?.available?.length || 0
    };
    console.log('\n3. Snapshot contents:');
    for (const [k, v] of Object.entries(stats)) console.log(`   ${k}: ${v}`);

    // (issue #219) the honest create-time flag: a stone that bundles
    // multiple brains is a FULL-INSTALL backup, not a brain backup — say so
    // when no explicit filter was given, so 'why is my stone giant / why is
    // the template brain inside' is answerable at create time.
    if (stats.brainCount > 1 && !(args.brains && args.brains.length)) {
        console.log(`   ⚠ full-install capture: ${stats.brainCount} brains in this stone (no --brains filter was given)`);
    }

    // Hash for the sidecar (to detect later changes) — hash the file that is
    // now the backup.
    const fileBuf = fs.readFileSync(plan.absTarget);
    const sha = crypto.createHash('sha256').update(fileBuf).digest('hex');
    const shaPath = fromRoot(output + '.sha256');
    fs.writeFileSync(
        shaPath,
        `${sha}  ${path.basename(output)}\n`
    );
    console.log('\n   SHA-256:', sha);
    console.log('   Stored:  ', output + '.sha256');

    console.log('\n=== Snapshot complete ===');
    console.log('To restore: vant horcrux restore', output);
}

run().catch(e => {
    // Refusal reasons (capability gates) print to stdout so smoke/usage
    // output is visible; unexpected errors keep the ❌ stderr treatment.
    if (/capability/i.test(e.message)) {
        console.log('❌ Snapshot refused:', e.message);
        process.exit(1);
    }
    console.error('\n❌ Snapshot failed:', e.message);
    if (process.env.DEBUG) console.error(e.stack);
    // (pass 22) Never leave the tmp orphan, never touch the original on failure.
    if (plan && plan.absTmp) { try { fs.rmSync(plan.absTmp, { force: true }); } catch (e2) {} }
    process.exit(1);
});
