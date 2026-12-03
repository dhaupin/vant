#!/usr/bin/env node
const vaf = require("../lib/vaf");
const theme = require("../lib/theme");

/**
 * Vant Health Check
 * Checks system state and model integrity
 * 
 * Usage: vant health [-h|--help] [-q|--quiet]
 */

// -h/--help: show help and exit
const args = process.argv.slice(2);
if (args[0] === '-h' || args[0] === '--help') {
    console.log('Usage: vant health [-h|--help] [-q|--quiet]');
    console.log('');
    console.log('  -h, --help   Show this help');
    console.log('  -q, --quiet  Minimal output');
    console.log('  --sweep      Remove stranded write temps (debris janitor, pass 117)');
    process.exit(0);
}

// Parse: support both -q/--quiet, and --sweep (pass 117 debris janitor:
// operator intent to actually REMOVE stranded write temps, not just report)
const argsSet = new Set(args);
const quiet = argsSet.has('-q') || argsSet.has('--quiet');
const sweep = argsSet.has('--sweep');

const fs = require('fs');

// Lazy-load sandbox
let _sandbox = null;
function _getSandbox() {
    if (!_sandbox) { try { _sandbox = require("../lib/sandbox"); } catch (e) {} }
    return _sandbox;
}
// A fresh sandbox is allow-with-warning and an explicitly locked-down one
// is enforced - the same policy lib/gate.js applies to every lib write. The
// old inline probe read the STATIC verdict (canWrite is false by default),
// so every write CLI crashed with an uncaught "Write required" on a default
// install (bin/succession.js and bin/snapshot.js already special-cased it).
function _checkRead() { require('../lib/gate').requireCapability('canRead', { scope: 'health-cli' }); }
function _checkWrite() { require('../lib/gate').requireCapability('canWrite', { scope: 'health-cli' }); }
const path = require('path');

// (fs→storage migration) brain-file existence/reads go through FileStorage so
// the sandbox + vaf security chain gates every access. config.ini/.env checks
// and dir listings stay on fs (app-config + enumeration classes,
// prd-storage.md).
function _brainStore(brainPath) {
    const Storage = require('../lib/storage');
    return new Storage.FileStorage({ basePath: path.resolve(brainPath) });
}

// Check if file exists - tries .md first, falls back to .txt
function fileExists(file) {
    if (fs.existsSync(file)) return true;
    const base = file.replace('.md', '');
    return fs.existsSync(base + '.md') || fs.existsSync(base + '.txt');
}

function checkModel() {
    console.log('\n' + theme.label('📦 Model:'));
    
    // Try .md first, then .txt for backward compat
    const checks = [
        ['identity.md', 'identity.txt'],
        ['meta.json'],
        ['lessons.md', 'lessons.txt']
    ];
    
    const required = ['identity.md', 'identity.txt'];
    // Check the ACTIVE brain (pass 74, multibrain census): getBrainPath()
    // honors VANT_BRAIN env > currentBrain; MODEL_PATH / VANT_BRAIN_PATH /
    // VANT_STORAGE_PATH remain explicit escapes.
    let brainPath = process.env.MODEL_PATH || process.env.VANT_BRAIN_PATH || process.env.VANT_STORAGE_PATH || null;
    // An explicit MODEL_PATH/VANT_BRAIN_PATH escape pins the path AND opts out
    // of the #297 public starter-layer overlay: the caller named this exact
    // tree and wants it measured as-is (a genuinely empty dir stays "not
    // initialized" — the prime #111 pin).
    const pinnedPath = brainPath != null;
    if (!brainPath) {
        try { brainPath = require('../lib/brain').getBrainPath(); } catch (e) { brainPath = 'models/private'; }
    }
    const brainFs = _brainStore(brainPath);
    let markerFound = checks.some(pair => pair.some(f => brainFs.has(f)));
    // (pass 89 — prime #111) Template markers are NOT the definition of
    // "initialized": a brain grown by real use (orgchart/, state/, learned
    // docs) may never create identity.md/meta.json/lessons.md at its root,
    // and health contradicted itself — "not initialized" for a brain whose
    // very next section confirms the dir exists. Any content = initialized.
    const wantedMarkers = 'identity.md, meta.json, lessons.md';
    let contentCount = 0;
    try {
        const walk = (dir) => {
            for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                if (ent.isDirectory()) walk(path.join(dir, ent.name));
                else contentCount++;
            }
        };
        walk(brainPath);
    } catch (e) {
        // Missing/unreadable dir → no content → genuinely uninitialized
        contentCount = 0;
    }
    // (issue #297) Public-underneath: a FRESH private brain (no markers AND no
    // content of its own) reads as the shipped public template layered beneath
    // it. Read the template's markers so health reports the layered brain as
    // initialized and names the public source, instead of "not initialized".
    // The private dir stays the runtime pointer/write target. A brain with any
    // content of its own is NEVER overlaid (prime #111 stays intact).
    let layeredPublicPath = null;
    if (!pinnedPath && !markerFound && contentCount === 0) {
        try {
            const pub = require('../lib/brain').getPublicPath();
            if (pub && path.resolve(pub) !== path.resolve(brainPath) && fs.existsSync(pub)) {
                const pubFs = _brainStore(pub);
                if (checks.some(pair => pair.some(f => pubFs.has(f)))) {
                    markerFound = true;
                    layeredPublicPath = pub;
                }
            }
        } catch (e) { /* no public layer - stay honest */ }
    }
    const found = markerFound || contentCount > 0;

    if (found) {
        console.log('  ' + theme.status.ok('Brain exists at ' + brainPath));
        // Provenance: an ambient VANT_BRAIN is invisible otherwise, and the
        // wrong one is how an identity gets silently re-minted.
        try {
            const b = require('../lib/brain');
            const envBrain = process.env.VANT_BRAIN;
            if (envBrain) {
                const src = process.env.VANT_BRAIN_SOURCE === '--brain' ? '--brain' : 'VANT_BRAIN';
                console.log('  ' + theme.status.warn('Pinned by ' + src + ': ' + envBrain + (b.isScratchBrain(envBrain) ? ' (SCRATCH — throwaway brain)' : '')));
            }
        } catch (e) { /* provenance is a courtesy, never a failure */ }
        if (layeredPublicPath) {
            console.log('  ' + theme.status.ok('Starter content layered from public template ' + layeredPublicPath));
        } else if (!markerFound) {
            console.log('  ' + theme.status.warn('No template markers at root (wanted: ' + wantedMarkers + ') — brain is in use, scaffold skipped'));
        }

        // Try to read identity (private first, then the layered public template)
        const readRoot = (brainFs.has('identity.md') || brainFs.has('identity.txt'))
            ? brainFs : _brainStore(layeredPublicPath || brainPath);
        const identityRel = readRoot.has('identity.md')
            ? 'identity.md'
            : readRoot.has('identity.txt')
                ? 'identity.txt'
                : null;

        if (identityRel) {
            const content = readRoot.read(identityRel, 'utf8');
            const modelMatch = content.match(/MODEL:\s*(.+)/);
            if (modelMatch) {
                console.log('  → ' + theme.value(modelMatch[1]));
            }
        }
    } else {
        console.log('  ' + theme.status.fail('Private model not initialized at ' + brainPath + ' (run `vant start` once to seed a brain)'));
        console.log('  Wanted marker files: ' + wantedMarkers);
        console.log('  Use models/public templates for fresh install');
    }
    
    return true;
}

function checkConfig() {
    console.log('\n' + theme.label('⚙️  Config:'));
    if (fs.existsSync('config.ini')) {
        console.log('  ' + theme.status.ok('config.ini exists'));
    } else {
        console.log('  ' + theme.status.warn('config.ini not found (run `vant init` to write it)'));
    }
}

function checkEnv() {
    console.log('\n' + theme.label('🔐 Environment:'));
    if (fs.existsSync('.env')) {
        console.log('  ' + theme.status.ok('.env exists'));
    } else {
        console.log('  ' + theme.status.warn('.env not found (run `vant init` for the skeleton; secrets live there)'));
    }
}

function checkDirs() {
    console.log('\n' + theme.label('📁 Directories:'));
    // Check base dirs + the ACTIVE brain (pass 74: VANT_BRAIN-aware
    // resolution; explicit env escapes win)
    let brainPath = process.env.MODEL_PATH || process.env.VANT_BRAIN_PATH || null;
    if (!brainPath) {
        try { brainPath = require('../lib/brain').getBrainPath(); } catch (e) { brainPath = 'models/private'; }
    }
    // (pass 167) lib/ and bin/ live at the INSTALL root, not the user's
    // project — when vant runs from outside its own repo (the design:
    // dispatcher spawns in the caller's cwd), cwd-relative existsSync
    // false-FAILED them and trained users to ignore health's red output.
    // Resolve through lib/anchor (VANT_REPO_ROOT) per its stated purpose;
    // models/ + brain stay cwd-relative (the user's project IS the brain
    // home).
    let installRoot = '.';
    try { installRoot = require('../lib/anchor').getRepoRoot(); } catch (e) {}
    const dirs = ['models', 'models/private', brainPath];
    const installDirs = ['lib', 'bin'];
    dirs.forEach(d => {
        if (fs.existsSync(d)) {
            console.log('  ' + theme.status.ok(d + '/'));
        } else {
            console.log('  ' + theme.status.fail(d + '/ missing'));
        }
    });
    installDirs.forEach(d => {
        if (fs.existsSync(path.join(installRoot, d))) {
            console.log('  ' + theme.status.ok(d + '/ (install root)'));
        } else {
            console.log('  ' + theme.status.fail(d + '/ missing (install root: ' + installRoot + ')'));
        }
    });

    // State now in brain path
    if (_brainStore(brainPath).has('.state.json')) {
        console.log('  ' + theme.status.ok(brainPath + '/.state.json'));
    }
}

function checkMigration() {
    // Cheap, silent-when-happy alert surface: a legacy (pre-multibrain)
    // tree is reported here on every `vant health` until it's migrated.
    try {
        const migrations = require('../lib/migrations');
        const s = migrations.status();
        const legacy = s.pending.find(p => p.id === 'legacy.multibrain-import');
        if (legacy) {
            console.log('\n' + theme.label('🧠 Brain layout:'));
            console.log('  ' + theme.status.warn('OLD-STYLE BRAIN detected (pre-multi-brain layout)'));
            console.log('  Your brain is not visible to the current loader until migrated.');
            console.log('  Run: ' + theme.value('vant migrate') + '   (name it: vant migrate --brain-name <name>)');
        }
    } catch (e) { /* never fail health over the notice */ }
}

function checkLock() {
    // (pass 107, S3) `vant health` shows lock state. Reports the active brain's
    // authorization lease (who may write) and the leases held across the stack;
    // never fails health over a lock-probe error.
    console.log('\n' + theme.label('🔐 Lock:'));
    try {
        const brainLock = require('../lib/brain-lock');
        const layer = brainLock.getLayerStatus();
        console.log('  ' + theme.status.ok(layer.name + ' (' + layer.type + ') enabled=' + layer.enabled));
        const status = brainLock.brainLockStatus();
        if (status && status.valid) {
            console.log('  ' + theme.status.ok('Lease held by ' + status.agentId + ' (' + status.age + 'ms old)'));
        } else {
            console.log('  ' + theme.status.ok('No active lease (brain is free to write)'));
        }
        const held = brainLock.listStackLocks();
        console.log('  Held across stack: ' + held.length);
        // (pass 117, target #2) Observability counters: contention and
        // fail-closed refusals as facts, not just stderr lines. In-process
        // counters — deltas between polls are the intended read.
        const lockMod = require('../lib/lock');
        const m = lockMod.stats();
        // STATUS-FIELD-OK: held is a REAL lock.stats() field (acquire refused
        // because a live peer owns the file) — a mutex counter, not ledger data.
        console.log('  Mutex (this process): acquires=' + m.acquires + ' held=' + m.held // STATUS-FIELD-OK: real lock.stats() field
            + ' unavailable=' + m.unavailable + ' takeovers=' + m.takeovers
            + ' refusals=' + m.aborted + ' bodyErrors=' + m.bodyErrors
            + ' holdMaxMs=' + m.holdMsMax);
        const l = brainLock.leaseStats();
        console.log('  Lease (this process): granted=' + l.granted + ' refreshed=' + l.refreshed
            + ' denied=' + l.denied + ' released=' + l.released
            + ' releaseDenied=' + l.releaseDenied + ' forced=' + l.forced);
    } catch (e) {
        console.log('  ' + theme.status.warn('Lock status unavailable: ' + e.message));
    }
}

// (pass 117, target #3) Debris janitor. `vant health` always REPORTS stranded
// <file>.<uuid> temps (read path, never mutates). `vant health --sweep` is
// the operator-intent action: actually remove them (age-guarded; fresh
// in-flight temps are never touched).
function checkDebris(sweep) {
    console.log('\n' + theme.label('🧹 Write debris:'));
    try {
        const storage = require('../lib/storage');
        const rep = storage.sweepTemps({ dryRun: !sweep });
        if (rep.found.length === 0) {
            console.log('  ' + theme.status.ok('No stranded write temps (' + rep.scanned + ' files scanned)'));
            return;
        }
        if (sweep) {
            console.log('  ' + theme.status.ok('Swept ' + rep.removed + ' debris file(s) of ' + rep.found.length + ' found (' + rep.scanned + ' scanned):'));
        } else {
            console.log('  ' + theme.status.warn(rep.found.length + ' stranded temp file(s) (' + rep.scanned + ' scanned) — run `vant health --sweep` to remove:'));
        }
        for (const f of rep.found.slice(0, 5)) {
            console.log('    - ' + f.file + ' (' + Math.round(f.ageMs / 1000) + 's old, ' + f.bytes + 'B)');
        }
        if (rep.found.length > 5) console.log('    … and ' + (rep.found.length - 5) + ' more');
        if (rep.errors > 0) console.log('  ' + theme.status.warn(rep.errors + ' unreadable entries skipped'));
    } catch (e) {
        console.log('  ' + theme.status.warn('Debris scan unavailable: ' + e.message));
    }
}

// (issues #252) THE INVARIANT, first-class: "using brain must imply
// recent backup." A first-class 'Last backup' line per brain in the
// stack: RECENT is green, and both NEVER (an absence-of-data — the
// exactly-the-brain-that-dies-tonight-shape) and STALE (past the
// freshness window) report as FINDINGS, never a silent green light.
// Ask 3 rides here: an ephemeral-zone warning when the models root
// resolves inside a git mount (the wipe killed untracked in-mount
// files). Never fails health over a probe error (same posture as
// checkLock).
function checkBackupStaleness() {
    console.log('\n' + theme.label('💾 Backup staleness:'));
    try {
        const staleness = require('../lib/backup-staleness');
        const report = staleness.stalenessReport();
        if (report.ledgerError) {
            console.log('  ' + theme.status.warn('receipt ledger unreadable (' + report.ledgerError + ') — treat every brain as NEVER until · vant backup create stamps it'));
        }
        for (const b of report.brains) {
            if (b.status === 'NEVER') {
                console.log('  ' + theme.status.fail(b.brain + ': NEVER backed up (FINDING) — one resync is a burial; run · vant backup create'));
            } else if (b.status === 'STALE') {
                console.log('  ' + theme.status.fail(b.brain + ': last backup ' + b.ageHuman + ' (FINDING, window ' + Math.round(report.windowMs / 60000) + 'm)'));
            } else {
                console.log('  ' + theme.status.ok(b.brain + ': last backup ' + (b.ageHuman || 'recent')));
            }
        }
        const zone = staleness.ephemeralZone();
        if (zone.insideRepo) {
            console.log('  ' + theme.status.warn('EPHEMERAL ZONE: models root inside git mount ' + zone.gitRoot + ' — untracked content dies on resync (issue #252 was that lesson)'));
        } else {
            console.log('  ' + theme.status.ok('models root is outside any git mount (durable-zone posture)'));
        }
    } catch (e) {
        console.log('  ' + theme.status.warn('Backup staleness unavailable: ' + e.message));
    }
}

// (pass 176) Brain integrity (#166): the BrainVerifier tier gets a live
// surface. Recomputes the brain's content root and compares it to the last
// anchor in the anchor ledger — a partial write, bad sync, or overeager
// prune between "last horcrux" and now is DETECTED here, not at read time.
// Never fails health over a probe error (same posture as checkLock).
function checkBrainIntegrity() {
    console.log('\n' + theme.label('🧬 Brain integrity:'));
    try {
        let brainPath = process.env.MODEL_PATH || process.env.VANT_BRAIN_PATH || process.env.VANT_STORAGE_PATH || null;
        if (!brainPath) {
            try { brainPath = require('../lib/brain').getBrainPath(); } catch (e) { brainPath = 'models/private'; }
        }
        const { BrainVerifier } = require('../lib/state/brain-verify');
        const bv = new BrainVerifier(brainPath);
        const root = bv.currentRoot();
        const files = bv.manifest();
        const bad = files.filter(f => !f.ok);
        console.log('  ' + theme.status.ok('root ' + root.slice(0, 12) + '… (' + files.length + ' content file(s))'));
        if (bad.length > 0) {
            for (const f of bad.slice(0, 3)) {
                console.log('  ' + theme.status.fail('UNREADABLE: ' + f.path + ' — ' + f.error));
            }
            if (bad.length > 3) console.log('    … and ' + (bad.length - 3) + ' more');
        }
        const v = bv.verify();
        if (v.ok) {
            console.log('  ' + theme.status.ok('verified against last anchor'));
        } else if (v.lastAnchored === null) {
            // no anchors yet: a legitimate fresh install, not a divergence.
            // Anchor NOW so the next health run has a baseline to defend.
            try {
                bv.anchorNow('vant health first anchor');
                console.log('  ' + theme.status.warn('no anchor existed — baseline anchored (next run verifies against it)'));
            } catch (e) {
                console.log('  ' + theme.status.warn('no anchor recorded yet (baseline anchor failed: ' + e.message + ')'));
            }
        } else {
            console.log('  ' + theme.status.fail('DIVERGED from last anchor'));
            console.log('    ' + v.divergence);
            console.log('    If this change was intentional, re-anchor: node -e "new (require(\'./lib/state/brain-verify\')).BrainVerifier(\'' + brainPath + '\').anchorNow(\'intentional change\')"');
        }
    } catch (e) {
        console.log('  ' + theme.status.warn('Brain integrity unavailable: ' + e.message));
    }
}

function run() {
    console.log('\n' + theme.vantHeader + ' Health Check\n');
    
    checkModel();
    checkConfig();
    checkEnv();
    checkDirs();
    checkMigration();
    checkLock();
    checkBrainIntegrity();
    checkBackupStaleness();
    checkDebris(sweep);
    
    console.log('\n');
}

run();
module.exports = { checkModel, checkConfig, checkEnv, checkDirs, checkBrainIntegrity, checkBackupStaleness, run };
