#!/usr/bin/env node
// Load .env before lib/vaf hydrates config, storage and the encryption posture.
require('../lib/primitives').loadEnvFile();
const vaf = require("../lib/vaf");
// VAF: No user input - fixed --sync flag only
/**
 * Vant Start
 * Full startup: migrate → health → sync → ready
 *
 * NOTE: Does NOT auto-sync. User must run vant sync manually
 * to comply with GitHub TOS.
 *
 * Migration auto-run: brain layout migrations (lib/migrations.js) are
 * idempotent, content-detected, and dry-runnable — running them on start
 * means a pre-multibrain (old single-public-brain) user's brain is imported
 * automatically instead of silently invisible. Opt out: --no-migrate.
 *
 * Usage: vant start [--sync] [--no-migrate] [--no-seed] [--seed-starter] [--brain-name <name>]
 *
 * (pass 121) Seeding happens AFTER the migrate child closes (never before:
 * the starter placeholder must never shadow a legacy import), and the
 * imported brain is named by migrate.js in the same order the seed's brain
 * resolver already uses: --brain-name flag, then VANT_BRAIN, then 'vant'.
 */

const { spawn } = require('child_process');
const { parseVerdictLine } = require('../lib/health-verdict');
const path = require('path');
const fs = require('fs');
const readline = require('readline');

const BIN_DIR = __dirname;

// (round 40) Test seams: the verdict of `vant start` is defined by the exit
// codes of the two children it spawns, and pinning that must not require a
// real (slow, environment-dependent) health or sync run. Env is process-local
// and trusted — these only choose WHICH script runs, never what is reported.
const HEALTH_BIN = process.env.VANT_START_HEALTH_BIN || path.join(BIN_DIR, 'health.js');
const SYNC_BIN = process.env.VANT_START_SYNC_BIN || path.join(BIN_DIR, 'sync.js');

// (round 14) Canon: lib/brain.js isValidBrainName. This pattern accepted
// SPACES while every backup/restore lane (transform._safeBrainName) refuses
// them, so `vant start --brain-name "my brain"` seeded a brain that could
// never be backed up — and its own rejection message promised otherwise.
const BRAIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * First-run brain seed.
 *
 * A brand-new project gets an empty models/ tree, which makes `vant start`
 * a silent no-op: the agent wakes with no identity, no goals, nothing to
 * read (smoke-tested: a fresh dir produced only orgchart/escrow.json).
 * Seed a minimal starter brain (private side) when there is nothing to
 * load. Idempotent: never touches a brain that already has any .md file.
 *
 * Resolved against process.cwd() - the brain runtime (lib/brain.js) reads
 * CWD-relative models/ paths, so seeding must match that root.
 *
 * (issues #257/#297) The seed used to be a silent side effect that always
 * wrote a brain named "vant" into whatever directory you were standing in.
 * On a first run with an interactive terminal it now ASKS for the brain
 * name (with a here-and-now consent line) before writing anything. The
 * non-interactive and scripted paths are unchanged and explicit:
 *   --brain-name <name>  pin the name (no prompt)
 *   --seed-starter       seed without prompting (explicit opt-in)
 *   --no-seed            never seed (explicit opt-out)
 *   VANT_BRAIN=<name>    pin the name
 *   VANT_SEED=off        never seed
 * A non-TTY stdin (pipes, CI, tests) keeps the legacy silent seed so every
 * existing fresh-boot pin still holds.
 */

/** Should we seed at all? Env + flags are the escape hatch; TTY asks. */
function _seedDecision(args) {
    if (args.includes('--no-seed')) return 'never';
    if (process.env.VANT_SEED === 'off' || process.env.VANT_SEED === '0') return 'never';
    if (args.includes('--seed-starter')) return 'seed';
    return 'ask';
}

/**
 * ONE measurement of where brain content lives on this tree
 * (`lib/migrations.brainPresence`): the brain dirs on either side, the flat
 * pre-multibrain sides, and the models ROOT.
 *
 * This file used to answer "is there a brain here?" with three separate
 * predicates, and the models root was in none of them - so a hand-copied
 * `models/identity.md` was invisible, `vant start` seeded a starter brain, and
 * every read answered the starter text while the user's own files sat one
 * directory away. A measurement failure must never brick start: a throw answers
 * null and the caller behaves as it did before the measurement existed.
 */
function _presence() {
    try {
        return require('../lib/migrations').brainPresence();
    } catch (e) {
        return null;
    }
}

/** Which side of the tree holds .md content for this brain name, if any. */
function _brainContentSide(name) {
    const presence = _presence();
    if (!presence) return null;
    const hit = presence.brainDirs.find((b) => b.brain === name);
    return hit ? hit.side : null;
}

/** Is there ANY brain with .md content? If so, never seed. */
function _anyBrainWithContent() {
    const presence = _presence();
    return presence ? presence.brainDirs.length > 0 : false;
}

/**
 * Resolve the brain to seed: flags/env pin the name; otherwise `ask` runs
 * when an interactive terminal should consent. Returns { name } or null
 * when the operator declined at the prompt.
 */
async function _resolveSeedTarget(args, ask, defaultName = 'vant') {
    const flagIdx = args.indexOf('--brain-name');
    const flagName = flagIdx !== -1 ? args[flagIdx + 1] : null;
    const candidate = flagName || process.env.VANT_BRAIN || null;
    if (candidate) {
        if (BRAIN_NAME_RE.test(candidate)) return { name: candidate };
        console.log(`[Start] Ignoring invalid brain name "${candidate}" (use letters, digits, . _ -).`);
    }
    if (ask) {
        const answer = (await ask(
            '\n[Start] No brain found here. Create a starter brain in models/private/?\n' +
            `        Name it [${defaultName}] (or "no" to skip): `
        )).trim();
        if (/^(no|n|skip|nope)$/i.test(answer)) return null;
        if (!answer) return { name: defaultName };
        if (BRAIN_NAME_RE.test(answer)) return { name: answer };
        console.log(`[Start] "${answer}" is not a valid brain name (letters, digits, . _ -) — using "${defaultName}".`);
    }
    return { name: defaultName };
}

/** One-shot readline prompt (resolves the trimmed answer). */
function _askUser(question) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((resolve) => rl.question(question, (a) => { rl.close(); resolve(a); }));
}

function _seedStarterBrain(brainName) {
    const brainDir = path.join('models', 'private', brainName);

    // Never seed over a brain that already has content on EITHER side: a
    // private starter file would shadow an imported public one on every read.
    // Same rule for a brain waiting at a location the importer has not claimed
    // yet (the flat sides below its threshold, or the models root).
    if (_brainContentSide(brainName)) return false;
    const presence = _presence();
    const shapedDirs = presence ? (presence.rootDirs || []).filter((d) => d.brainShaped) : [];
    if (presence && (presence.root.length || shapedDirs.length || presence.flat.public.length || presence.flat.private.length)) return false;

    try {
        // (known-gaps encryption-at-rest) The seed used to write four plaintext
        // files with fs.writeFileSync even when VANT_STORAGE_ENCRYPT=1, so a
        // fresh encrypted install started with a plaintext identity. Seal the
        // starter files when the posture asks for it; brainEncryptionConfig()
        // refuses typed when encryption is on without a key (the seed is then
        // skipped loudly, never written in the clear).
        const shared = require('../lib/storage/shared');
        const enc = shared.brainEncryptionConfig();
        const atomicWriteFile = require('../lib/primitives').atomicWriteFile;
        const writeSeed = (fileName, body) => atomicWriteFile(
            path.join(brainDir, fileName),
            enc.enabled ? shared.sealBrainContent(body, enc.key) : body
        );
        fs.mkdirSync(brainDir, { recursive: true });
        writeSeed('identity.md',
`# identity.md

NAME: ${brainName}
ROLE: Persistent Memory Agent

## About
- Fresh brain, seeded by "vant start".
- Replace this file with your own identity as you learn.
`);
        writeSeed('goals.md',
`# goals.md

## Current
- (empty) Write what you are working on here.
`);
        writeSeed('start.md',
`# start.md

Quick start for agents waking here:

1. Read identity.md, goals.md, lessons.md in this directory.
2. Work on whatever goals.md points at.
3. Keep what matters: "vant learn <key> <insight>" writes a lesson.
4. Search your own memory: "vant search <query>".

Full guide: https://docs.creadev.org/vant/getting-started/agent-onboarding
`);
        writeSeed('lessons.md',
`# lessons.md

## Learned
- (empty) Lessons land here via "vant learn <key> <content>".
`);
        console.log(`[Start] Seeded starter brain: models/private/${brainName}/ (start, identity, goals, lessons).`);
        if (enc.enabled) console.log('        Files are sealed at rest — read them with `vant onboard read identity.md`; write through the brain API.');
        else console.log('        Edit them freely — they are yours.');
        return true;
    } catch (e) {
        // Seeding is a convenience, never a hard failure.
        console.log(`[Start] Starter brain seed skipped: ${e.message}`);
        return false;
    }
}

/**
 * The seed gate. Never clobbers a brain with content; honors --no-seed /
 * VANT_SEED; and on a genuine first run (no private brain anywhere) with an
 * interactive terminal, ASKS for consent + the brain name. A pinned
 * VANT_BRAIN / --brain-name seeds that brain silently (the pass-93 env-brain
 * path), and a non-TTY stdin keeps the legacy silent seed for pipes / CI.
 */
async function _maybeSeed(args) {
    if (_seedDecision(args) === 'never') {
        console.log('[Start] Seeding disabled (--no-seed / VANT_SEED=off).');
        return false;
    }

    let defaultName = 'vant';
    try {
        const stateStore = require('../lib/state-store');
        defaultName = stateStore.currentBrain() || 'vant';
    } catch (e) { /* no state yet - default name */ }

    const firstRun = !_anyBrainWithContent();
    const interactive = process.stdin.isTTY && process.stdout.isTTY;
    const ask = (firstRun && _seedDecision(args) !== 'seed' && interactive) ? _askUser : null;

    const target = await _resolveSeedTarget(args, ask, defaultName);
    if (!target) {
        console.log('[Start] Skipped starter brain seed (run "vant start" again anytime).');
        return false;
    }
    // A brain at a location nothing has claimed yet comes first, so a stray
    // root-level brain is always named - whatever else the tree holds. Say what
    // was found, say what was NOT done, and name the command that imports it.
    const found = _presence() || { flat: { public: [], private: [] }, root: [], rootDirs: [] };
    const shaped = (found.rootDirs || []).filter((d) => d.brainShaped);
    if (shaped.length) {
        const shown = shaped.slice(0, 3).map((d) => d.dir).join(', ');
        const more = shaped.length > 3 ? ', …' : '';
        console.log(`[Start] Found ${shaped.length} brain director${shaped.length === 1 ? 'y' : 'ies'} at the models root (${shown}${more}) — not seeding a starter brain. Run \`vant migrate --apply\` to import it${shaped.length === 1 ? '' : 's'}.`);
        return false;
    }
    if (found.root.length) {
        const shown = found.root.slice(0, 3).map((f) => `models/${f}`).join(', ');
        const more = found.root.length > 3 ? ', …' : '';
        console.log(`[Start] Found ${found.root.length} brain file(s) at the models root (${shown}${more}) — not seeding a starter brain. Run \`vant migrate --apply\` to import them.`);
        return false;
    }
    // Say it plainly: a brain with content is never seeded over, and the
    // operator is told which side holds it.
    const existingSide = _brainContentSide(target.name);
    if (existingSide) {
        console.log(`[Start] Brain "${target.name}" already has content (models/${existingSide}/${target.name}) — not seeding a starter brain.`);
        return false;
    }
    const flat = found.flat.public.length + found.flat.private.length;
    if (flat > 0) {
        console.log(`[Start] Found ${flat} old-style brain file(s) at models/public or models/private root — not seeding a starter brain. Run \`vant migrate --apply\` to import them.`);
        return false;
    }
    const seeded = _seedStarterBrain(target.name); // idempotent: no-ops on a brain with content

    // (round 442) A models-root directory that holds .md but none of the brain's
    // own files is not something the import may claim — but it is never silent
    // either: the operator sees the path here and `vant migrate --status` names
    // it in `leftBehind`.
    const looseDirs = (found.rootDirs || []).filter((d) => !d.brainShaped);
    if (looseDirs.length) {
        const shown = looseDirs.slice(0, 3).map((d) => `${d.dir} (${d.files} .md)`).join(', ');
        const more = looseDirs.length > 3 ? ', …' : '';
        console.log(`[Start] Left in place (not a brain): ${shown}${more} — \`vant migrate --status\` names them.`);
    }

    // A brand-new brain with a NON-default name must become the pointer, or
    // the runtime would seed <name> and then read the template/default brain
    // (the #297 split, reintroduced by the name choice). VANT_BRAIN resolves
    // by env and needs no state write; an interactive name must persist.
    if (seeded && !process.env.VANT_BRAIN && target.name !== defaultName) {
        try {
            const brain = require('../lib/brain');
            brain.switchBrain(target.name, 'private');
            if (brain.flushStateSave) await brain.flushStateSave();
            console.log(`[Start] Brain "${target.name}" is now current (models/state.json).`);
        } catch (e) {
            console.log(`[Start] Could not set "${target.name}" current: ${e.message.split('\n')[0]}`);
        }
    }
    return !!seeded;
}

/**
 * Main
 */
function main() {
    // (fix) slice(2), not slice(3): the dispatcher (bin/vant.js) spawns this
    // script WITHOUT the `start` verb — argv is [node, start.js, ...flags] — so
    // slice(3) ate the first flag after the verb (`--brain-name <x>` arrived as
    // just `['<x>']`) and the seed silently fell back to the default brain.
    // Every sibling bin script already uses slice(2).
    const args = process.argv.slice(2);
    const doSync = args.includes('--sync');
    const doMigrate = !args.includes('--no-migrate');

    // (round 40) --help used to be ignored entirely: `vant start --help` ran
    // the full startup (migrate, seed, health, sync) and could print `Ready!`
    // over a failing health check. House contract: help is 0 and does nothing.
    if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
        console.log('\nUsage: vant start [--sync] [--no-migrate] [--no-seed] [--seed-starter] [--brain-name <name>]');
        console.log('');
        console.log('Full startup: layout migration → brain seed (first run) → health check → ready.');
        console.log('  --sync            also run `vant sync pull` after the health check');
        console.log('  --no-migrate      skip the brain-layout migration step');
        console.log('  --no-seed         never seed a starter brain');
        console.log('  --seed-starter    seed a starter brain without asking');
        console.log('  --brain-name <n>  name the seeded brain');
        console.log('');
        console.log('Exit status is 0 only when every step that ran reported OK.');
        console.log('');
        return;
    }

    // (T1246-VANT-9Y099) Validate the whole argv before any migration, seed,
    // state write or health child runs.
    {
        const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
        const usage = 'Usage: vant start [--sync] [--no-migrate] [--no-seed] [--seed-starter] [--brain-name <name>]';
        const hint = 'Run `vant start --help` for usage.';
        rejectUnknownFlags(args, ['--sync', '--no-migrate', '--no-seed', '--seed-starter', '--brain-name'], usage, hint);
        for (let i = 0; i < args.length; i++) {
            const a = args[i];
            if (a === '--brain-name') {
                const v = args[++i];
                if (!v || String(v).startsWith('-')) refuseUsage('--brain-name needs a brain name.', usage, hint);
                if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(String(v))) {
                    refuseUsage('Invalid brain name: ' + v + ' (letters, digits, . _ -).', usage, hint);
                }
            } else if (String(a).startsWith('--brain-name=')) {
                const v = String(a).slice('--brain-name='.length);
                if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v)) {
                    refuseUsage('Invalid brain name: ' + (v || '(empty)') + ' (letters, digits, . _ -).', usage, hint);
                }
            } else if (String(a).includes('=')) {
                refuseUsage('Unknown option: ' + a, usage, hint);
            } else if (!String(a).startsWith('-')) {
                refuseUsage('Unexpected argument: ' + a, usage, hint);
            }
        }
    }

    // (known-gaps encryption-required) A strict encryption posture refuses a
    // missing key before any banner, migration, seed or state write.
    try {
        require('../lib/storage/shared').assertStorageEncryptionReady();
    } catch (e) {
        console.error('[Start] ' + (e && e.code ? e.code + ': ' : '') + ((e && e.message) || String(e)));
        console.error('[Start] Exit status 1 — startup did not complete cleanly.');
        process.exitCode = 1;
        return;
    }

    console.log(`
╔═══════════════════════════════════════╗
║         Vant Starting             ║
╚═══════════════════════════════════════╝
`);

    // (pass 120) Seed AFTER the migration step completes (mig.on('close')
    // below, and immediately in the --no-migrate branch). Seeding BEFORE the
    // legacy import let the starter placeholder shadow the user's real flat
    // brain files (existing-wins skipped identity.md/lessons.md, stranding
    // them at the private root with the tree still detected legacy) and
    // nested the seeded default dir inside a --brain-name import.
    // Post-migration the seed resolves the imported brain from the
    // synthesized stack and stays a no-op there.

    /**
     * (round 40) The verdict and the exit status are the same answer now.
     * `Ready!` used to print unconditionally and the process always exited 0,
     * so `vant start && deploy` proceeded on a failing health check (measured:
     * a FAIL health still printed `Ready!` and exited 0). A step that ran and
     * did not answer 0 makes the process exit 1; a step that could not be RUN
     * (spawn error) is treated as failed, never as success.
     */
    // A fresh install has no models/state.json, and NOTHING on the boot path
    // wrote one - so every later command printed "[brain] state.json missing
    // (fresh install) ... will be created on first save" again, forever, and
    // the install never recorded which brain it booted. Boot is the command
    // that owns the baseline (the round-397 law): record it here, once, and
    // only when there is no file to clobber. A VANT_BRAIN pin is the machine
    // channel, not a fact about the install, so a pinned boot records nothing.
    const recordFreshState = () => {
        try {
            if (process.env.VANT_BRAIN) return false;
            if (fs.existsSync(path.join(process.cwd(), 'models', 'state.json'))) return false;
            const brain = require('../lib/brain');
            const stack = (typeof brain.getStack === 'function' && brain.getStack().length)
                ? brain.getStack() : ['vant'];
            brain.loadStack(stack);
            return true;
        } catch (e) { return false; }
    };

    const finish = (ready, detail) => {
        if (ready) {
            if (recordFreshState()) {
                console.log('[Start] Recorded the active brain in models/state.json (fresh install).');
            }
            console.log('\n[Start] Ready!');
            if (!doSync) {
                // Only advise a command that can run: `vant sync pull` refuses
                // without GITHUB_REPO + GITHUB_TOKEN, and on a fresh install both
                // are absent, so the old line sent a first-runner to a refusal.
                // (T1278) The line names ONLY the half that is missing and only
                // that half's fix: telling an operator to set the repo they set
                // is how a correct install reads as broken.
                const { syncConfigured, syncAdvice } = require('../lib/sync-readiness');
                console.log(syncAdvice(syncConfigured()));
            }
            console.log('');
            process.exitCode = 0;
            return;
        }
        console.log(`\n[Start] Not ready: ${detail}.`);
        console.log('[Start] Fix the warnings above, then re-run "vant start".');
        console.log('[Start] Exit status 1 — startup did not complete cleanly.');
        console.log('');
        process.exitCode = 1;
    };

    const runHealth = () => {
        // Run health check
        console.log('\n[Start] Running health check...');
        // Health streams its report, and start ECHOES the verdict health
        // actually reached. Reading the exit code alone said "OK" for a WARN
        // (warn is exit 0 by design, round 74), so a fresh boot printed
        // `Health: WARN - backup, sandbox` and then `[Start] Health: OK` on the
        // next line - two verdicts for one check, disagreeing.
        const health = spawn('node', [HEALTH_BIN], {
            stdio: ['ignore', 'pipe', 'inherit']
        });
        let healthText = '';
        health.stdout.on('data', (chunk) => {
            process.stdout.write(chunk);            // stream it as it arrives
            healthText += String(chunk);
        });
        let healthVerdict = 'unknown';
        let healthDone = false;
        const afterHealth = (healthCode) => {
            if (healthDone) return;
            healthDone = true;
            const said = parseVerdictLine(healthText);
            const text = said ? said.line
                : (healthCode === 0 ? 'OK (exit 0)' : 'FAILED (exit ' + healthCode + ')');
            // The verdict health REACHED, for every later line that names it.
            // The exit code still decides readiness (warn is non-fatal by
            // design; `--strict` is the fatal mode), but no line may CALL a
            // warn "OK".
            healthVerdict = said ? said.status : (healthCode === 0 ? 'ok' : 'fail');
            console.log(`\n[Start] Health: ${text}`);
            if (!said || said.status !== 'ok') {
                console.log('[Start] Health reported warnings above; "vant health --strict" fails on them.');
            }
            // A read-only brain is a WARN, never a silent success: the install
            // could not record its state, so name the consequence here, where
            // the boot that would have written it just finished.
            try {
                const posture = require('../lib/sandbox').capabilityPosture();
                const denied = Array.isArray(posture.declaredDeny) ? posture.declaredDeny : [];
                if (denied.length) {
                    console.log('\n[Start] Read-only grant: ' + denied.join(', ')
                        + ' declared false in this brain\'s operator grant (orgchart.operatorCapabilities).');
                    console.log('[Start] This install cannot record its brain state or seed brain files, and every');
                    console.log('[Start] gated CLI write refuses until the grant changes. Lift it with:');
                    console.log('[Start]   vant org config --set-operator-caps canRead,' + denied.join(','));
                }
            } catch (e) { /* a posture read that fails is health's to report, not start's to invent */ }

            if (doSync) {
                console.log('\n[Start] Syncing...');
                const sync = spawn('node', [SYNC_BIN, 'pull'], {
                    stdio: 'inherit'
                });
                let syncDone = false;
                const afterSync = (syncCode) => {
                    if (syncDone) return;
                    syncDone = true;
                    const syncOk = syncCode === 0;
                    console.log(`\n[Start] Sync: ${syncOk ? 'OK' : 'FAILED'}`);
                    finish(healthCode === 0 && syncOk,
                        `health=${healthVerdict}, sync=${syncOk ? 'OK' : 'FAILED'}`);
                };
                sync.on('close', (code) => afterSync(Number.isInteger(code) ? code : 1));
                sync.on('error', () => afterSync(1));
            } else {
                finish(healthCode === 0, `health reported ${healthVerdict} (exit ${healthCode})`);
            }
        };
        health.on('close', (code) => afterHealth(Number.isInteger(code) ? code : 1));
        health.on('error', () => afterHealth(1));
    };

    // (pass 35) Install state via the onboard hub (lib/onboard) — one honest
    // "where am I" line instead of ad-hoc state guessing in bin/. Computed
    // AFTER seeding/migration so a freshly seeded or just-migrated tree
    // reports its real state. Cosmetic: never blocks or fails startup.
    const showInstallState = async () => {
        try {
            const onboard = require('../lib/onboard');
            const install = await onboard.getInstallStatus();
            const icons = { fresh: '🌱', legacy: '⏳', current: '🧠' };
            console.log(`[Start] Install: ${icons[install.state] || '•'} ${install.state} — brain: ${install.brain.files} files`);
            if (install.state === 'legacy') {
                console.log('        Run "vant migrate --apply" - your brain is on the old layout and invisible to the loader.');
            }
        } catch (e) { /* install status is cosmetic; startup continues */ }
    };

    const proceed = () => showInstallState().then(runHealth);
    const boot = async () => {
        const seeded = await _maybeSeed(args);
        if (seeded) {
            // The seed just wrote the starter brain, so the integrity baseline
            // health took earlier no longer matches and the first `vant health`
            // a new user ran opened with DIVERGED. The command that wrote owns
            // the baseline (a seed only fires on an empty brain, so this can
            // never bless a pre-existing change).
            try {
                const brainPath = require('../lib/brain').getBrainPath();
                new (require('../lib/state/brain-verify').BrainVerifier)(brainPath).anchorNow('vant start seed');
            } catch (e) { /* an anchor is a bonus; startup never fails over it */ }
        }
        await proceed();
    };

    if (!doMigrate) {
        boot();
        return;
    }

    // Brain layout migration (idempotent; no-op when layout is current).
    // stdio pipe (not inherit) so we can detect whether the import actually
    // moved anything and give legacy users a clear, friendly alert.
    console.log('[Start] Checking brain layout...');
    // (vant#655) Boot names the write intent explicitly: `vant migrate` bare is
    // a preview now, so start asks for the apply it actually wants - and the
    // snapshot migrate takes is what makes a boot-time migration recoverable
    // (`vant migrate --rollback`).
    const mig = spawn('node', [path.join(BIN_DIR, 'migrate.js'), '--apply'], {
        stdio: ['ignore', 'pipe', 'inherit']
    });

    let migOut = '';
    mig.stdout.on('data', d => { migOut += d; process.stdout.write(d); });

    mig.on('close', (code) => {
        if (code === 0) {
            console.log('[Start] Brain layout OK.');
            // Legacy import happened? Tell the user what changed, warmly.
            // Requires a NON-ZERO file count — a 0-file import is a no-op,
            // not a migration worth banner space.
            // (upgrade walk) The step result carries nested objects (leftBehind),
            // so match to END OF LINE and parse the whole object: a `[^}]*` body
            // stopped at the first inner brace and silently dropped the banner.
            const m = migOut.match(/legacy\.multibrain-import[^{]*(\{.*\})[ \t]*$/m);
            if (m) {
                let imported = null, brainName = 'vant';
                try {
                    const parsed = JSON.parse(m[1]);
                    imported = parsed.imported;
                    brainName = parsed.brain || brainName;
                } catch (e) { /* cosmetic only */ }
                if (imported > 0) {
                    console.log('');
                    console.log('╔═══════════════════════════════════════════════════╗');
                    console.log('║  🧠 BRAIN MIGRATED to the multi-brain layout      ║');
                    console.log('╚═══════════════════════════════════════════════════╝');
                    console.log(`  Your old-style brain was imported${imported != null ? ` (${imported} files)` : ''} as brain "${brainName}".`);
                    console.log(`  Files now live in models/public/${brainName}/ and models/private/${brainName}/.`);
                    const left = (() => {
                        try { return require('../lib/migrations').status().leftBehind || []; }
                        catch (e) { return []; }
                    })();
                    if (left.length) {
                        console.log('  ⚠  NOT everything was imported. Still on disk, not readable through the brain:');
                        for (const row of left) console.log('     - ' + row.dir + ' (' + row.files + ' files)');
                        console.log('     A pre-0.8.5 brain lives in models/v<version>/ and the import cannot read that');
                        console.log('     shape. Copy what you need into models/private/' + brainName + '/ by hand, then');
                        console.log('     remove the directory. See docs/getting-started/migration.md.');
                    } else {
                        console.log('  Nothing was lost - verify with: vant migrate --status');
                    }
                    console.log('');
                }
            } else if (/could not verify/.test(migOut)) {
                console.log('');
                console.log('⚠  Brain layout migration ran but could NOT verify your brain is readable.');
                console.log('   Your files were moved but the layout was not marked migrated.');
                console.log('   Inspect models/{public,private}/ and re-run `vant migrate --apply`.');
                console.log('');
            }
        } else {
            // Migrate exits 1 on real failures; layout problems should be
            // visible, not fatal — health check reports the state next.
            console.log(`[Start] Brain layout migration exited ${code} — continuing (see output above).`);
        }
        // (pass 120) Seed after migration: on a fresh tree the no-op migrate
        // leaves models/private empty and the seed creates the starter
        // brain; on a legacy tree the import owns the brain dir and the
        // seed skips (never shadows imported content).
        boot();
    });

    mig.on('error', () => {
        console.log('[Start] Could not run layout migration — continuing.');
        boot();
    });
}

main();