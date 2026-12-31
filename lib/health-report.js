/**
 * Deep health report (issues #450, #443, #451, #452) - ONE structured verdict.
 *
 * `vant health` printed emoji lines for humans and nothing else, so a
 * container healthcheck, a cron or a dashboard could read only the exit code
 * and never tell WHICH check failed. This module computes the same deep
 * checks as `vant health` as data:
 *
 *   { ok, version, generatedAt, brainPath, brainSource, checks: [
 *       { id, status: 'ok'|'warn'|'fail', detail, data? }
 *   ]}
 *
 * `ok` and the exit code come from `lib/health-verdict.js` - this module never
 * maps a status to an exit code itself. 'warn' is a finding that does not fail
 * the exit contract (a missing .env on a fresh install, an allow-by-default
 * sandbox, a never-backed-up brain): honest, but not "broken".
 *
 * This is also the ONLY place the checks are judged. `bin/health.js` used to
 * run its own copies of every probe (with its own glyphs and its own idea of
 * what counts as a fail) and never exited non-zero; the human surface is now a
 * renderer over these rows (`lib/health-human.js`). The two surfaces can no
 * longer disagree, because there is only one set of answers.
 *
 * Consumers:
 *   - bin/health.js            (human render + the --json contract)
 *   - lib/server.js /health?deep=1  (the same shape over HTTP, #452)
 *
 * The module never throws for a probe failure: a check that cannot be run is
 * a 'warn' row naming why, so one broken lib can never blank the report.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const primitives = require('./primitives');

const VERSION = require('../package.json').version;
const { classify, verdict } = require('./health-verdict');
// (vant#547) Cheap by construction: four counters, no lib graph.
const chainWitness = require('./chain-witness');

// (issue #451, unified by the horcrux lane) ONE RESOLVER, shared through
// `lib/brain-path-cli.js` with `bin/horcrux.js`. It lived here as a private
// copy while the horcrux surface carried a second one, and two copies drift:
// the CLI resolver implements the libraries' order (VANT_BRAIN >
// models/state.json > default), obeys a legacy path escape (MODEL_PATH and
// friends) only when no ambient VANT_BRAIN contradicts it, and reports a
// set-and-different value as a CONFLICT rather than obeying it silently.
const { resolveBrainPath: resolveBrain, LEGACY_PATH_ENVS } = require('./brain-path-cli');

function _row(id, status, detail, data) {
    const row = { id, status, detail };
    if (data !== undefined) row.data = data;
    return row;
}

/**
 * Open a brain file's transparent layers and answer the plaintext.
 *
 * The store applies TWO layers in a fixed order (compress THEN encrypt), so a
 * reader must strip them in the reverse order. Health used to unseal the
 * `vant-enc:v1:` layer and hand whatever came out to JSON.parse, which is the
 * gzipped payload whenever the file crossed the store's compressAbove. The
 * audit ledger compresses above 4096 bytes (`compressWhenEncrypted`), so on an
 * encrypted install health called a healthy trail "unreadable" from roughly the
 * tenth entry on - and told the operator every later write would refuse - while
 * `vant doctor` verified the same rows through the store. Both layers, one
 * opener, every probe below.
 *
 * Throws when a layer cannot be opened; callers name the failure in their own
 * row (a key mismatch and a corrupt payload stay distinguishable).
 */
function _openBrainText(raw) {
    let text = raw;
    let sealed = false;
    let compressed = false;
    // Cheap gate: a JSON document starts with '{' or '[', so only a `vant-`
    // prefixed payload can carry a layer. This keeps the storage graph out of
    // the plaintext path (health is cheap by construction).
    if (typeof text !== 'string' || !text.startsWith('vant-')) return { text, sealed, compressed };
    const shared = require('./storage/shared');
    if (text.startsWith(shared.BRAIN_SEAL_PREFIX)) {
        text = shared.unsealBrainContent(text, process.env.VANT_STORAGE_KEY || null);
        sealed = true;
    }
    if (text.startsWith(shared.BRAIN_GZIP_PREFIX)) {
        const zlib = require('zlib');
        text = zlib.gunzipSync(Buffer.from(text.slice(shared.BRAIN_GZIP_PREFIX.length), 'base64')).toString('utf8');
        compressed = true;
    }
    return { text, sealed, compressed };
}

/** Count files under a brain root. (health lane, 2026-12-04) This returned a
 *  bare 0 on ANY read error, so a brain we could not read was indistinguishable
 *  from an empty one and the report called it "not initialized". A denial is
 *  not an absence: the count now carries the error with it. */
function _countFiles(dir) {
    let n = 0;
    const walk = (d) => {
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
            if (ent.isDirectory()) walk(path.join(d, ent.name));
            else n++;
        }
    };
    try { walk(dir); return { count: n, error: null }; } catch (e) { return { count: n, error: e.message || String(e) }; }
}

const MARKERS = [
    ['identity.md', 'identity.txt'],
    ['meta.json'],
    ['lessons.md', 'lessons.txt'],
];

function _hasMarkers(dir) {
    for (const pair of MARKERS) {
        if (pair.some((f) => fs.existsSync(path.join(dir, f)))) return true;
    }
    return false;
}

/** The MODEL: line from an identity file, read through FileStorage (sandbox-gated). */
function _identityModel(dir) {
    try {
        const Storage = require('./storage');
        const store = new Storage.FileStorage({ basePath: path.resolve(dir) });
        const rel = store.has('identity.md') ? 'identity.md' : store.has('identity.txt') ? 'identity.txt' : null;
        if (!rel) return null;
        const m = String(store.read(rel, 'utf8')).match(/MODEL:\s*(.+)/);
        return m ? m[1].trim() : null;
    } catch (e) {
        return null;
    }
}

function _publicPath() {
    try {
        const b = require('./brain');
        return typeof b.getPublicPath === 'function' ? b.getPublicPath() : null;
    } catch (e) {
        return null;
    }
}

function _brainCheck(brainPath, pinned) {
    // (pass 89, prime #111) template markers are NOT the definition of
    // "initialized": a brain grown by real use (orgchart/, state/, learned
    // docs) may never create identity.md/meta.json/lessons.md at its root.
    // Any content means the brain is in use.
    //
    // (issue #297) PUBLIC-UNDERNEATH: a FRESH private brain (no markers AND no
    // content of its own) reads as the shipped public template layered beneath
    // it. The private dir stays the runtime pointer/write target; health
    // reports the layered brain as initialized and names the public source.
    // An explicit path escape opts out: the caller named that exact tree and
    // wants it measured as-is (so a genuinely empty MODEL_PATH tree still
    // reports "not initialized").
    const exists = fs.existsSync(brainPath);
    const counted = exists ? _countFiles(brainPath) : { count: 0, error: null };
    const files = counted.count;
    const markers = exists && _hasMarkers(brainPath);
    const data = { path: brainPath, files, markers, pinned: !!pinned };
    const uninitialized = 'Private model not initialized at ' + brainPath
        + ' (run `vant start` once to seed a brain)';

    if (exists && files > 0) {
        return _row('brain', 'ok', 'Brain exists at ' + brainPath,
            Object.assign({}, data, { model: _identityModel(brainPath) }));
    }
    // (health lane) The pointer exists but the walk failed: that is an
    // unreadable brain, not an empty one - and it must NOT fall through to the
    // public-template overlay below, which would paper over the failure with a
    // green "layered" line.
    if (exists && counted.error) {
        return _row('brain', 'fail',
            'Brain path exists but is unreadable: ' + counted.error + ' (' + brainPath + ')',
            Object.assign({}, data, { unreadable: counted.error }));
    }
    // The overlay applies whether the private dir is empty or absent: a fresh
    // clone has no models/private at all until the first run, and #297's rule
    // is about the CONFIGURATION (private pointer + public starter layer), not
    // about a directory happening to exist.
    if (!pinned) {
        const pub = _publicPath();
        if (pub && path.resolve(pub) !== path.resolve(brainPath)
            && fs.existsSync(pub) && _hasMarkers(pub)) {
            return _row('brain', 'ok', 'Starter content layered from public template ' + pub,
                Object.assign({}, data, { layered: pub, model: _identityModel(pub) }));
        }
    }
    return _row('brain', 'fail', uninitialized, data);
}

/**
 * (vant#626, third acceptance bullet) SIZE IS A HEALTH ROW.
 *
 * The quota refused growth and warned at the soft line, but no operator
 * surface said where the brain stood - so a brain one write from the hard
 * ceiling read exactly like a fresh one until a write was refused. The row
 * reads `lib/brain-quota status()` with `{ fresh: true }` (a health probe must
 * not answer from the 30-second cache) and maps the policy's own level: hard
 * is a FAIL (every write refuses), soft is a WARN (writes continue, a
 * compaction is due), otherwise OK. An unmeasurable tree is a WARN, never a
 * green light.
 */
function _brainSizeRow(brainPath) {
    const quota = require('./brain-quota');
    const st = quota.status(brainPath, { fresh: true });
    const data = {
        path: st.root,
        files: st.files,
        bytes: st.bytes,
        softBytes: st.softBytes,
        hardBytes: st.hardBytes,
        level: st.level,
        policySource: st.policySource,
        policyAdjusted: st.policyAdjusted
    };
    const mib = (n) => (Number(n) / (1024 * 1024)).toFixed(1) + ' MiB';
    if (st.unmeasured) {
        data.unmeasured = st.unmeasured;
        return _row('brain-size', 'warn', 'brain size could not be measured: ' + st.unmeasured, data);
    }
    const facts = mib(st.bytes) + ' of ' + mib(st.hardBytes)
        + ' (soft ' + mib(st.softBytes) + ', ' + st.files + ' file(s))';
    if (st.level === 'hard') {
        return _row('brain-size', 'fail',
            'brain is OVER the hard ceiling: ' + facts
            + ' - writes refuse with E_BRAIN_QUOTA; run `vant brain compact`', data);
    }
    if (st.level === 'soft') {
        return _row('brain-size', 'warn',
            'brain is over the soft ceiling: ' + facts
            + ' - run `vant brain compact` to archive a reversible digest', data);
    }
    return _row('brain-size', 'ok', 'brain size ' + facts, data);
}

function _dirsCheck(brainPath) {
    // (pass 167) lib/ and bin/ live at the INSTALL root, not the user's
    // project: when vant runs from outside its own repo the dispatcher spawns
    // in the caller's cwd, and cwd-relative probes false-FAILED them. models/
    // and the brain stay cwd-relative (the user's project IS the brain home).
    let installRoot = '.';
    try { installRoot = require('./anchor').getRepoRoot(); } catch (e) { /* keep '.' */ }
    // SEVERITY, deliberately split. `models/` missing means there is no brain
    // home at all, and an install without lib/ or bin/ is broken: those are
    // fails. `models/private/` and the active brain dir do not exist until the
    // FIRST WRITE - a fresh clone legitimately has neither (#297 layers the
    // public template underneath) - so their absence is a warn. Drawing those
    // two as `✗` on every fresh install is how operators learned to ignore
    // health's red lines.
    const missingStatus = (label, kind) => {
        if (kind === 'install' || label === 'models') return 'fail';
        return 'warn';
    };
    const items = [];
    for (const d of ['models', 'models/private', brainPath]) {
        const present = fs.existsSync(d);
        items.push({ label: d, present, kind: 'cwd', status: present ? 'ok' : missingStatus(d, 'cwd') });
    }
    for (const d of ['lib', 'bin']) {
        const present = fs.existsSync(path.join(installRoot, d));
        items.push({ label: d, present, kind: 'install', status: present ? 'ok' : 'fail' });
    }
    let state = false;
    try {
        const Storage = require('./storage');
        state = new Storage.FileStorage({ basePath: path.resolve(brainPath) }).has('.state.json');
    } catch (e) { /* state file is a courtesy line */ }
    const missing = items.filter((i) => !i.present).map((i) => i.label);
    const status = items.some((i) => i.status === 'fail') ? 'fail'
        : items.some((i) => i.status === 'warn') ? 'warn' : 'ok';
    return _row('dirs', status,
        missing.length ? missing.length + ' path(s) missing: ' + missing.join(', ') : 'all present',
        { items, missing, installRoot, state, brainPath });
}

function _integrityCheck(brainPath) {
    const { BrainVerifier } = require('./state/brain-verify');
    const bv = new BrainVerifier(brainPath);
    let root;
    let files;
    let v;
    _memoryReadCache = null;
    try {
        // T1243-VANT-BQT0H: read each file ONCE. BrainVerifier.currentRoot(),
        // manifest() and verify() each re-read every brain file; a 100k-row
        // semantic store made health read the same large file three times.
        // The manifest already carries (path, hash), which is exactly what
        // currentRoot hashes, so derive the same root from that one pass and
        // ask the anchor directly for the same verdict verify() returns.
        // T1249-VANT-BY8Y4: capture memory/experiences.md from that same pass so
        // the memory-integrity probe does not read the large store again.
        files = bv.manifest((rel, bytes) => {
            if (rel.split(path.sep).join('/') === 'memory/experiences.md') _memoryReadCache = bytes;
        });
        const badManifest = files.filter((f) => !f.ok);
        if (badManifest.length) {
            const first = badManifest[0];
            throw Object.assign(new Error(first.error || 'unreadable'), { path: path.join(brainPath, first.path) });
        }
        const h = require('./hash').sha256H();
        for (const f of files) {
            h.update(Buffer.from(f.path + '\x00' + f.hash + '\n', 'utf8'));
        }
        h.update(Buffer.from('|count:' + files.length, 'utf8'));
        root = h.digest('hex');
        const av = bv.anchor.verify(root);
        v = { ok: av.ok, lastAnchored: av.lastAnchored || null, divergence: av.firstDivergence };
    } catch (e) {
        // (round 41) An unreadable content file (chmod 000, a locked mount, a
        // path that became a directory) threw OUT of this check, and the
        // `guarded()` wrapper in collect() turned any throw into a `warn`
        // "check unavailable" row - so `chmod 000 identity.md` made the
        // integrity tripwire vanish and `vant health` exited 0. A verifier
        // that cannot read the brain cannot clear it: fail, name the path,
        // and do NOT offer the re-anchor remedy (an anchor cannot fix an
        // unreadable file).
        const rel = e && e.path ? path.relative(brainPath, e.path) || path.basename(e.path) : null;
        const msg = (e && e.message) || String(e);
        return _row('brain-integrity', 'fail',
            'UNREADABLE: ' + (rel ? rel + ' — ' : '') + msg,
            {
                brainPath,
                root: null,
                files: null,
                bad: [{ path: rel || '(content)', error: msg }],
                badCount: 1,
                lastAnchored: null,
                divergence: null,
                diverged: false,
                unreadable: true,
                error: msg,
            });
    }
    const bad = files.filter((f) => !f.ok);
    const data = {
        brainPath,
        root,
        files: files.length,
        bad: bad.slice(0, 3).map((f) => ({ path: f.path, error: f.error })),
        badCount: bad.length,
        lastAnchored: v.lastAnchored === undefined ? null : v.lastAnchored,
        divergence: v.divergence || null,
    };
    if (bad.length > 0) {
        return _row('brain-integrity', 'fail',
            'UNREADABLE: ' + bad[0].path + ' — ' + bad[0].error, data);
    }
    if (v.ok) {
        return _row('brain-integrity', 'ok', 'verified against the last anchor',
            Object.assign({}, data, { diverged: false }));
    }
    if (data.lastAnchored === null) {
        // no anchors yet: a legitimate fresh install, not a divergence.
        return _row('brain-integrity', 'warn', 'no anchor recorded yet - nothing to verify against',
            Object.assign({}, data, { diverged: false }));
    }
    // (round 41) The human surface prints the remedy for a divergence
    // (`vant horcrux anchor`); the machine surface did not, so a `--json`
    // consumer or `vant start`'s degraded line had to string-match DIVERGED to
    // learn that the row was a divergence at all, let alone how to clear it.
    // `diverged` is the boolean to branch on; the STATUS stays `fail` - a
    // tripwire may not excuse itself because a writer was busy (AGENTS.md,
    // `brainverify-horcrux-exit-contract`), so the cure is an anchor, not a
    // softer verdict.
    return _row('brain-integrity', 'fail',
        'DIVERGED from the last anchor: ' + (v.divergence || 'content changed'),
        Object.assign({}, data, { diverged: true, nextAction: 'vant horcrux anchor' }));
}

function _backupCheck() {
    const staleness = require('./backup-staleness');
    const report = staleness.stalenessReport();
    const brains = report.brains || [];
    const zone = staleness.ephemeralZone();
    const findings = brains.filter((b) => b.status === 'NEVER' || b.status === 'STALE');
    const data = { brains, windowMs: report.windowMs, ledgerError: report.ledgerError || null, zone };
    if (report.ledgerError) {
        return _row('backup', 'warn',
            'backup receipt ledger unreadable (' + report.ledgerError + ') - treat every brain as NEVER', data);
    }
    if (findings.length === 0) {
        // ONE SHAPE for `data.brains`: the renderer iterates it per brain.
        // The pre-fix all-clear branch replaced the array with its LENGTH, so
        // a healthy tree crashed the human surface on `for (const b of 1)`.
        return _row('backup', 'ok', 'every brain in the stack has a recent backup',
            Object.assign({}, data, { brainCount: brains.length }));
    }
    return _row('backup', 'warn',
        findings.map((b) => b.brain + ': ' + b.status + (b.ageHuman ? ' (' + b.ageHuman + ')' : '')).join('; '),
        data);
}

function _sandboxCheck() {
    const sandbox = require('./sandbox');
    const posture = sandbox.capabilityPosture();
    if (posture.source === 'unknown') {
        return _row('sandbox', 'warn', 'sandbox posture unavailable: ' + (posture.error || 'unknown error'), { posture });
    }
    const declaredDeny = Array.isArray(posture.declaredDeny) ? posture.declaredDeny : [];
    if (declaredDeny.length) {
        // A declared deny is a decision, not a broken install - but it DOES
        // cost: a read-only brain cannot record its state or seed brain files,
        // so say which capabilities refuse and how to lift the grant.
        return _row('sandbox', 'warn',
            'declared deny enforced (' + declaredDeny.join(', ') + '): a gated CLI write refuses and this install'
            + ' cannot record brain state until the grant changes - lift it with `vant org config --set-operator-caps canRead,'
            + declaredDeny.join(',') + '`', { posture });
    }
    if (posture.source === 'operator-grant') {
        const declared = Object.entries(posture.declared || {}).filter(([, allowed]) => allowed === true).map(([name]) => name);
        return _row('sandbox', 'ok',
            'operator capabilities are persisted in config (' + declared.join(', ') + '): boot applies them widen-only',
            { posture });
    }
    if (posture.enforcing) {
        const on = Object.entries(posture.capabilities).filter(([, allowed]) => allowed).map(([name]) => name);
        return _row('sandbox', 'ok',
            'enforcing (configured): ' + (on.length ? on.join(', ') : 'nothing allowed'), { posture });
    }
    if (posture.source === 'durable-grants') {
        return _row('sandbox', 'warn',
            'allow-by-default, widened by ' + posture.grants + ' durable grant(s) - configure sandbox capabilities to enforce',
            { posture });
    }
    return _row('sandbox', 'warn',
        'allow-by-default: capabilities are NOT enforcing - grant them with `vant org grant --capabilities canWrite` (durable: add --persist)',
        { posture });
}

function _lockCheck() {
    const brainLock = require('./brain-lock');
    const layer = brainLock.getLayerStatus();
    const status = brainLock.brainLockStatus();
    const held = brainLock.listStackLocks();
    const lockMod = require('./lock');
    const mutex = lockMod.stats();
    const lease = brainLock.leaseStats();
    const data = { layer, lease: status && status.valid ? status : null, held: held.length, mutex, leaseStats: lease };
    if (status && status.valid) {
        return _row('lock', 'ok', 'lease held by ' + status.agentId + ' (' + status.age + 'ms old)', data);
    }
    // (lease states, 2026-12-04) brainLockStatus() answers null only for an
    // ABSENT lease. Every other outcome is a named state, and a lease that could
    // not be read is a fact we failed to measure - not a free brain. Printing
    // "free to write" for it was the null-null bug one layer up.
    if (!status) {
        return _row('lock', 'ok', 'no active lease (the brain is free to write)', data);
    }
    if (status.state === 'stale') {
        return _row('lock', 'ok', 'lease is stale (takeover allowed): ' + (status.reason || 'expired'), data);
    }
    return _row('lock', 'warn',
        'lease could not be read (' + status.state + (status.reason ? ': ' + status.reason : '') + ')', data);
}

function _debrisCheck(sweep) {
    const rep = require('./storage').sweepTemps({ dryRun: !sweep });
    const data = {
        found: rep.found,
        scanned: rep.scanned,
        errors: rep.errors || 0,
        removed: rep.removed || 0,
        swept: !!sweep,
    };
    if (rep.found.length === 0) {
        return _row('debris', 'ok', 'no stranded write temps (' + rep.scanned + ' files scanned)', data);
    }
    if (sweep) {
        // The operator asked for removal and the removal happened: the debris
        // is gone, so the finding is closed. What remains un-actionable (an
        // unreadable entry) is named separately by the renderer.
        return _row('debris', 'ok', 'swept ' + (rep.removed || 0) + ' of ' + rep.found.length
            + ' debris file(s) (' + rep.scanned + ' scanned)', data);
    }
    return _row('debris', 'warn',
        rep.found.length + ' stranded temp file(s) (' + rep.scanned + ' scanned) - run `vant health --sweep`', data);
}

/**
 * (state-refusal surface, 2026-12-05) WHY a merged state write refused.
 *
 * `lib/state-store.js` names its refusals (locked, read-denied, disk-corrupt,
 * merge-failed, write-failed, unavailable, capability-denied, and hydrate's
 * corrupt / unmarked / apply-failed) and, until now, told nobody: an install
 * whose state file is torn kept refusing every write with a console line and
 * the operator had no query for it. WARN, never fail: a refused write did not
 * corrupt anything (that is the whole point of refusing), but it means a
 * module's state is not being saved, which is a finding an operator must see.
 *
 * The registry is per process - a refusal is an event, not a fact about the
 * disk - so a fresh `vant health` starts with none and the row becomes
 * meaningful in the process that refused (a long-lived server's /health?deep=1).
 */
// (T1254-VANT-NB585) A corrupt live state row was invisible to health: a
// kill -9 can strand a partial temp (debris catches that) or a damaged live
// row (nothing caught that). Deep-parse up to this many live rows so a small
// crash-time brain is fully checked and a 100k-row brain keeps health bounded.
const STATE_DEEP_CHECK_LIMIT = 2000;

function _stateRowProblem(buf) {
    let raw = buf.toString('utf8');
    try {
        raw = _openBrainText(raw).text;
    } catch (e) {
        return { unreadable: true, reason: 'encrypted row could not be opened: ' + ((e && e.message) || e) };
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        return { corrupt: true, reason: 'invalid JSON: ' + ((e && e.message) || e) };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { corrupt: true, reason: 'not a JSON object' };
    }
    return null;
}

function _stateCheck(brainPath, sweep) {
    const stateStore = require('./state-store');
    const rows = typeof stateStore.stateRefusals === 'function' ? stateStore.stateRefusals() : null;
    if (!rows) {
        return _row('state', 'warn', 'state refusals are not reported by this lib/state-store.js');
    }
    const data = {
        refusals: [],
        rows: 0,
        checked: 0,
        skipped: 0,
        corrupt: [],
        unreadable: [],
        evidence: [],
        quarantined: [],
    };
    const stateDir = brainPath ? path.join(brainPath, 'state') : null;
    let names = [];
    let dirError = null;
    if (stateDir) {
        try { names = primitives.readdirSync(stateDir); } catch (e) {
            if (!e || e.code !== 'ENOENT') dirError = (e && e.message) || String(e);
        }
    }
    const live = [];
    for (const name of names) {
        if (name.includes('.corrupt-')) {
            data.evidence.push(path.join(stateDir, name));
        } else if (name.endsWith('.json.md')) {
            live.push(name);
        }
    }
    data.rows = live.length;
    const limit = Math.min(live.length, STATE_DEEP_CHECK_LIMIT);
    for (let i = 0; i < limit; i++) {
        const file = path.join(stateDir, live[i]);
        let buf;
        try {
            buf = primitives.readFileSync(file);
        } catch (e) {
            data.unreadable.push({ file, reason: 'cannot be read: ' + ((e && e.message) || e) });
            continue;
        }
        const problem = _stateRowProblem(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf)));
        if (!problem) continue;
        if (problem.unreadable) data.unreadable.push({ file, reason: problem.reason });
        else data.corrupt.push({ file, reason: problem.reason });
    }
    data.checked = limit;
    data.skipped = live.length - limit;
    if (dirError) data.dirError = dirError;

    if (sweep && data.corrupt.length) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const remaining = [];
        for (const row of data.corrupt) {
            let evidence = row.file + '.corrupt-' + stamp;
            let n = 1;
            try {
                while (primitives.lstatSync(evidence, { throwIfNoEntry: false })) {
                    evidence = row.file + '.corrupt-' + stamp + '-' + (n++);
                }
                primitives.renameSync(row.file, evidence);
                data.quarantined.push(evidence);
                data.evidence.push(evidence);
            } catch (e) {
                remaining.push({ file: row.file, reason: row.reason, quarantineError: (e && e.message) || String(e) });
            }
        }
        data.corrupt = remaining;
    }

    const refusalData = rows.length ? {
        count: rows.length,
        refusals: rows.map((r) => ({
            module: r.module, stateFile: r.stateFile, reason: r.reason, detail: r.detail, at: r.at,
        })),
    } : null;
    if (refusalData) data.refusals = refusalData.refusals;

    if (data.corrupt.length) {
        const first = data.corrupt[0];
        const rel = stateDir ? path.relative(brainPath, first.file) || path.basename(first.file) : first.file;
        const detail = data.corrupt.length + ' corrupt state row(s) (' + rel + ': ' + first.reason + ')'
            + (sweep
                ? ' - quarantine failed. What to do: fix folder permissions with chmod u+w, then run `vant health --sweep`.'
                : '. What to do: run `vant health --sweep` to quarantine the corrupt row(s) (bytes kept as .corrupt-<ts>), then retry the write.');
        return _row('state', 'fail', detail, Object.assign({}, refusalData || {}, data));
    }
    if (data.unreadable.length) {
        const first = data.unreadable[0];
        const rel = stateDir ? path.relative(brainPath, first.file) || path.basename(first.file) : first.file;
        return _row('state', 'fail',
            data.unreadable.length + ' state row(s) could not be read (' + rel + ': ' + first.reason
            + '). What to do: set VANT_STORAGE_KEY to the key that sealed the brain, or check folder permissions.',
            Object.assign({}, refusalData || {}, data));
    }
    if (refusalData) {
        const last = rows[rows.length - 1];
        return _row('state', 'warn',
            rows.length + ' state write(s) refused - last: ' + last.stateFile + ' (' + last.reason + ')'
            + (data.quarantined.length ? '; quarantined ' + data.quarantined.length + ' corrupt state row(s)' : ''),
            Object.assign({}, refusalData, data));
    }
    if (data.quarantined.length) {
        return _row('state', 'warn',
            'quarantined ' + data.quarantined.length + ' corrupt state row(s) (' + data.quarantined[0]
            + '); live rows preserved, retry the write', data);
    }
    if (data.evidence.length) {
        return _row('state', 'warn',
            'state rows checked (' + data.checked + ' of ' + data.rows + '); repair evidence kept at ' + data.evidence[data.evidence.length - 1], data);
    }
    let detail = 'no state write refused in this process';
    if (data.rows > 0) {
        detail += '; ' + data.checked + ' of ' + data.rows + ' state row(s) parsed clean'
            + (data.skipped ? ' (' + data.skipped + ' skipped for the deep-check limit)' : '');
    }
    return _row('state', 'ok', detail, Object.assign({}, refusalData || {}, data));
}

/**
 * (round-22) THE AUDIT TRAIL WAS INVISIBLE TO HEALTH.
 *
 * `models/private/<brain>/.audit.json` is the brain's hash-chained trail and a
 * WHOLE-FILE rewrite per append. An unreadable one refuses every later append
 * (`lib/audit.js getLedger` throws `E_AUDIT_LEDGER_CORRUPT`), so `act()`
 * reports `act:audit:failed` on every call and the operator had no query that
 * named WHY. Round 21 fixed the writer that cut two of these files mid-string
 * and made the reader salvage the intact prefix, keeping the corrupt bytes as
 * `.audit.json.corrupt-<ts>` evidence. Health still never looked, so a brand
 * new corruption would stay invisible until something else crashed with it.
 *
 * READ-ONLY BY CONSTRUCTION: this walks and parses with `fs`, never through
 * `lib/audit`. Calling `getLedger()` here would have two side effects a health
 * check must not have - it resolves the ACTIVE brain (not necessarily the tree
 * this report was asked to measure) and its salvage path COPIES evidence to
 * disk. A probe that mutates is not a probe.
 */
function _auditLedgerCheck(brainPath) {
    const ledgerFile = path.join(brainPath, '.audit.json');
    const data = { file: ledgerFile, bytes: null, readable: null, evidence: [] };

    // Evidence left by a repair: healthy now, but the tail of that trail is
    // gone and the operator should know. Newest last (the names are ISO-stamped
    // with ':' and '.' swapped for '-', so lexical order is age order).
    try {
        const evidence = fs.readdirSync(brainPath)
            .filter((f) => f.startsWith('.audit.json.corrupt-'))
            .sort();
        data.evidence = evidence.map((f) => path.join(brainPath, f));
        if (evidence.length) {
            data.newestEvidence = data.evidence[data.evidence.length - 1];
            try { data.newestEvidenceAt = fs.statSync(data.newestEvidence).mtime.toISOString(); }
            catch (e) { data.newestEvidenceAt = null; }
        }
    } catch (e) { /* no brain dir yet: no evidence either */ }

    let raw = null;
    try {
        raw = primitives.readFileSync(ledgerFile, 'utf8');
    } catch (e) {
        if (e.code === 'ENOENT') {
            // A brain that has not logged yet is not broken.
            if (data.evidence.length) return _auditEvidenceRow(data);
            return _row('audit-ledger', 'ok', 'no audit trail yet', data);
        }
        // A denial is not an absence, and not corruption: name it as unmeasured.
        data.unmeasured = e.message;
        return _row('audit-ledger', 'warn',
            'audit trail could not be measured: ' + e.message, data);
    }

    // At-rest encryption seals the ledger like any other brain file, and a
    // large ledger is gzipped inside that seal. Open both layers in memory
    // only (never write, never migrate) so health sees the real rows instead
    // of calling a healthy trail corrupt once it crosses the store's
    // compressAbove.
    let opened = null;
    try {
        opened = _openBrainText(raw);
    } catch (e) {
        data.readable = false;
        data.error = e.message;
        return _row('audit-ledger', 'fail',
            'audit trail is encrypted but could not be opened (' + ledgerFile + '): ' + e.message, data);
    }
    if (opened.sealed) data.sealed = true;
    if (opened.compressed) data.compressed = true;
    raw = opened.text;

    data.bytes = raw.length;
    let parsed = null;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        data.readable = false;
        data.error = e.message;
        return _row('audit-ledger', 'fail',
            'audit trail unreadable (' + raw.length + ' bytes at ' + ledgerFile + '): ' + e.message
            + ' - every later audit write refuses until it is repaired', data);
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
        data.readable = false;
        data.error = 'no entries array';
        return _row('audit-ledger', 'fail',
            'audit trail has no entries array (' + ledgerFile + ') - the trail cannot be read', data);
    }
    data.readable = true;
    data.entries = parsed.entries.length;
    if (data.evidence.length) return _auditEvidenceRow(data);
    return _row('audit-ledger', 'ok',
        'audit trail readable (' + parsed.entries.length + ' entries, ' + raw.length + ' bytes)', data);
}

/**
 * T1249-VANT-BY8Y4: semantic memory corruption was invisible to health and the
 * next remember silently replaced the bad file with a fresh list. This probe
 * reports corrupt/unreadable memory with the repair command, and --sweep
 * quarantines bad bytes as `experiences.md.corrupt-<ts>` evidence before the
 * next write starts a clean store. Read-only unless sweep is explicitly set.
 */
let _memoryReadCache = null;
const MEMORY_DEEP_PARSE_LIMIT = 4 * 1024 * 1024;

function _memoryCheck(brainPath, sweep) {
    const memoryDir = path.join(brainPath, 'memory');
    const file = path.join(memoryDir, 'experiences.md');
    const data = { file, bytes: null, readable: null, evidence: [] };
    try {
        const names = primitives.readdirSync(memoryDir)
            .filter((f) => f.startsWith('experiences.md.corrupt-'))
            .sort();
        data.evidence = names.map((f) => path.join(memoryDir, f));
        if (data.evidence.length) data.newestEvidence = data.evidence[data.evidence.length - 1];
    } catch (e) { /* no memory dir yet: no evidence either */ }

    let rawBytes;
    try {
        if (_memoryReadCache !== null) {
            rawBytes = _memoryReadCache;
            _memoryReadCache = null;
        } else {
            rawBytes = primitives.readFileSync(file);
        }
    } catch (e) {
        if (e && e.code === 'ENOENT') {
            if (data.evidence.length) {
                return _row('memory-integrity', 'warn',
                    'no semantic memory file yet; a corrupt copy was kept at ' + data.newestEvidence, data);
            }
            return _row('memory-integrity', 'ok', 'no semantic memory file yet', data);
        }
        data.readable = false;
        data.unreadable = true;
        data.error = e.message;
        const hint = primitives.fsErrorHint(e && e.code) || 'check file and folder permissions, then retry';
        return _row('memory-integrity', 'fail',
            'memory store cannot be read (' + file + '): ' + (e.message || e) + '. What to do: ' + hint + '.', data);
    }
    const buf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(String(rawBytes));
    data.bytes = buf.length;

    const handleCorrupt = (reason) => {
        data.readable = false;
        data.corrupt = true;
        data.error = reason;
        if (!sweep) {
            return _row('memory-integrity', 'fail',
                'memory store is corrupt (' + buf.length + ' bytes at ' + file + '): ' + reason
                + '. What to do: run `vant health --sweep` to quarantine it and start a clean store (corrupt bytes kept as .corrupt-<ts>), or restore from a backup.', data);
        }
        try {
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            let evidence = file + '.corrupt-' + stamp;
            let n = 1;
            while (primitives.lstatSync(evidence, { throwIfNoEntry: false })) {
                evidence = file + '.corrupt-' + stamp + '-' + (n++);
            }
            primitives.renameSync(file, evidence);
            data.evidence = data.evidence.concat([evidence]);
            data.newestEvidence = evidence;
            data.corrupt = false;
            data.quarantined = true;
            data.readable = null;
            return _row('memory-integrity', 'warn',
                'memory store was corrupt (' + reason + ') and was quarantined as ' + evidence
                + '; the next remember starts a clean store', data);
        } catch (e) {
            data.error = e.message;
            return _row('memory-integrity', 'fail',
                'memory store is corrupt and could not be quarantined (' + file + '): ' + (e.message || e)
                + '. What to do: fix folder permissions with chmod u+w, then run `vant health --sweep`.', data);
        }
    };

    // A store can carry either transparent layer (or both): the seal, and a
    // gzip applied above compressAbove INSIDE it. Detect by prefix on the raw
    // bytes so the large-store fast path does not mistake a gz payload for a
    // truncated JSON object.
    const sharedStore = require('./storage/shared');
    const _layerOf = (b) => {
        for (const p of [sharedStore.BRAIN_SEAL_PREFIX, sharedStore.BRAIN_GZIP_PREFIX]) {
            if (b.length >= p.length && b.subarray(0, p.length).toString('utf8') === p) return p;
        }
        return null;
    };
    const layeredPrefix = _layerOf(buf);
    // Large stores skip the deep parse so health stays inside its memory
    // budget (the 100k-row store was 254MB RSS with JSON.parse). The integrity
    // pass already read and hashed the bytes; large plaintext stores still get
    // a complete-object envelope check, and truncated files fail it.
    if (buf.length > MEMORY_DEEP_PARSE_LIMIT) {
        if (layeredPrefix) {
            if (layeredPrefix === sharedStore.BRAIN_SEAL_PREFIX) data.sealed = true;
            else data.compressed = true;
            data.readable = null;
            data.largeSkipped = true;
            if (data.evidence.length) {
                return _row('memory-integrity', 'warn',
                    'large sealed memory store (' + buf.length + ' bytes) after a repair; corrupt copy kept at ' + data.newestEvidence, data);
            }
            return _row('memory-integrity', 'ok',
                'large sealed memory store (' + buf.length + ' bytes); deep JSON check skipped for memory budget (brain-integrity covers it)', data);
        }
        let first = -1, last = -1;
        for (let i = 0; i < buf.length; i++) {
            const b = buf[i];
            if (b !== 32 && b !== 9 && b !== 10 && b !== 13) { first = b; break; }
        }
        for (let i = buf.length - 1; i >= 0; i--) {
            const b = buf[i];
            if (b !== 32 && b !== 9 && b !== 10 && b !== 13) { last = b; break; }
        }
        if (first !== 0x7b || last !== 0x7d) return handleCorrupt('large memory store is not a complete JSON object');
        data.readable = true;
        data.largeSkipped = true;
        if (data.evidence.length) {
            return _row('memory-integrity', 'warn',
                'large memory store (' + buf.length + ' bytes) after a repair; corrupt copy kept at ' + data.newestEvidence, data);
        }
        return _row('memory-integrity', 'ok',
            'large memory store (' + buf.length + ' bytes); JSON envelope looks complete (deep parse skipped for memory budget)', data);
    }

    let raw = buf.toString('utf8');
    if (layeredPrefix) {
        try {
            const opened = _openBrainText(raw);
            if (opened.sealed) data.sealed = true;
            if (opened.compressed) data.compressed = true;
            raw = opened.text;
        } catch (e) {
            data.readable = false;
            data.error = e.message;
            return _row('memory-integrity', 'fail',
                'memory store is encrypted but could not be opened (' + file + '): ' + e.message
                + '. What to do: set VANT_STORAGE_KEY to the key that sealed it, or restore from a backup.', data);
        }
    }
    let parsed = null;
    let parseError = null;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        parseError = e.message;
    }
    if (parseError !== null || !parsed || typeof parsed !== 'object' || !Array.isArray(parsed.experiences)) {
        return handleCorrupt(parseError || 'no experiences array');
    }
    data.readable = true;
    data.experiences = parsed.experiences.length;
    if (data.evidence.length) {
        return _row('memory-integrity', 'warn',
            'memory store readable (' + parsed.experiences.length + ' experiences) after a repair; corrupt copy kept at '
            + data.newestEvidence, data);
    }
    return _row('memory-integrity', 'ok',
        'memory store readable (' + parsed.experiences.length + ' experiences, ' + buf.length + ' bytes)', data);
}

/**
 * (round-24) MALFORMED ESCROW BUDGET ROWS.
 *
 * Round 23 found that `spent + amount > limit` is FALSE when `spent` is not a
 * number, so a partial budget row (hand-edited, older schema, truncated-then-
 * merged) walked the over-limit guard that exists to stop it. The escrow module
 * now normalises rows on hydrate and NAMES each bad one with an
 * `escrow:budget:malformed` event - but that event has no consumer, so a
 * corrupt row was only visible when something tried to spend. Health reads the
 * store file itself (the same read-only law the audit probe follows: never
 * construct an Escrow instance here, because that hydrates, prunes and writes)
 * and reports the identities whose row cannot enforce its own cap.
 *
 * The "malformed" definition is the MODULE'S OWN (see lib/escrow.js
 * `_normaliseBudgetRow`): a field whose value is not a finite number. It is
 * deliberately not a stricter one, so health and the runtime never disagree
 * about which rows are broken.
 */
function _escrowBudgetCheck(brainPath) {
    const file = path.join(brainPath, 'orgchart', 'escrow.json');
    const data = { file, budgets: null, malformed: [] };

    let raw;
    try {
        raw = primitives.readFileSync(file, 'utf8');
    } catch (e) {
        if (e.code === 'ENOENT') return _row('escrow-budget', 'ok', 'no escrow ledger yet', data);
        // A denial is not an absence: an unmeasurable store is a WARN.
        data.unmeasured = e.message;
        return _row('escrow-budget', 'warn', 'escrow ledger could not be measured: ' + e.message, data);
    }

    // At-rest encryption seals the escrow ledger like any other brain file,
    // and a large ledger is gzipped inside that seal. Open both layers in
    // memory only (never write, never migrate) so health sees the real budget
    // rows instead of calling a sealed-and-compressed file invalid JSON.
    let openedEscrow = null;
    try {
        openedEscrow = _openBrainText(raw);
    } catch (e) {
        data.error = e.message;
        return _row('escrow-budget', 'fail',
            'escrow ledger is encrypted but could not be opened (' + file + '): ' + e.message, data);
    }
    if (openedEscrow.sealed) data.sealed = true;
    if (openedEscrow.compressed) data.compressed = true;
    raw = openedEscrow.text;

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        data.error = e.message;
        return _row('escrow-budget', 'fail',
            'escrow ledger unreadable (' + raw.length + ' bytes at ' + file + '): ' + e.message, data);
    }

    const budgets = (parsed && typeof parsed === 'object'
        && parsed.budgets && typeof parsed.budgets === 'object') ? parsed.budgets : null;
    if (!budgets) return _row('escrow-budget', 'ok', 'no budgets recorded', data);

    const keys = Object.keys(budgets);
    data.budgets = keys.length;
    for (const key of keys) {
        const row = budgets[key];
        const problems = [];
        if (!row || typeof row !== 'object') problems.push('not_an_object');
        else {
            if (!Number.isFinite(Number(row.spent))) problems.push('spent');
            if (!Number.isFinite(Number(row.limit))) problems.push('limit');
        }
        if (problems.length) data.malformed.push({ key, problems });
    }

    if (data.malformed.length) {
        const named = data.malformed.slice(0, 5).map((m) => m.key + ' (' + m.problems.join(',') + ')');
        const more = data.malformed.length > 5 ? ' +' + (data.malformed.length - 5) + ' more' : '';
        return _row('escrow-budget', 'fail',
            'malformed budget row(s) in the escrow ledger: ' + named.join(', ') + more
            + ' - a row without a finite spent/limit cannot enforce its cap', data);
    }
    return _row('escrow-budget', 'ok', keys.length + ' budget row(s) well-formed', data);
}

/**
 * (vant#547) Did the security chain actually run for the calls this process took?
 *
 * Round 3 found the whole chain was DEAD CODE and nothing noticed: the tools
 * answered, no row was written, and no probe failed. This row is the notice.
 * It grades the WITNESS (lib/chain-witness.js), which the MCP door asserts per
 * call, so a dispatch path that bypasses pipeline.run shows here as a fail.
 *
 * A fresh CLI process has taken zero tool calls: nothing has been asked, so
 * there is nothing to witness. That is `ok` with an explicit 0/0, never a
 * green light claimed for calls that did not happen, and never a fail for a
 * process that has not started serving.
 */
function _chainWitnessCheck() {
    const v = chainWitness.verdict();
    return _row('chain-witness', v.status, v.detail, Object.assign({ exact: v.exact }, v.stats));
}

/**
 * (vant#597) KEY SEPARATION, as the config sees it.
 *
 * Boot refuses a shared secret (`E_KEYS_NOT_SEPARATED` is not a code this tree
 * carries; `lib/keys` throws `ENCRYPT_KEY_INVALID`), so this row answers two
 * cases: a process that booted has passed the rule, and one that did not (a
 * health process is its own boot) reports the live verdict for the same
 * environment. A collision here is a `fail`: one leaked key would forge two
 * lanes. A fresh install with no purpose key in the environment is `ok` with an
 * explicit 0 - an absent key is skipped by the audit, not a collision.
 *
 * Only `kid` labels and purpose names leave this row; never key material.
 */
/**
 * (round 349, T1071) A LIVE BLOCK IS INVISIBLE ON THE OPERATOR'S FIRST STOP.
 *
 * `vaf.getStatus().state.blockedIPs` is a count; the refusal names
 * `vant vaf unblock <ip>`, and `vant health` - where an operator looks first -
 * had no row at all. A block is a WARN with the address and the wait (a
 * deliberate lockout is not a broken install), and an unreadable store is
 * `unknown`, never `ok`.
 */
function _vafBlocksCheck() {
    const vafMod = require('./vaf');
    const list = typeof vafMod.blockedList === 'function' ? vafMod.blockedList() : [];
    if (!list.length) return _row('vaf-blocks', 'ok', 'no brute-force blocks are active', { blocked: 0 });
    return _row('vaf-blocks', 'warn',
        list.length + ' address(es) blocked: '
        + list.map((b) => b.ip + ' for ' + b.secondsLeft + 's (' + b.reason + ')').join('; ')
        + ' - lift with `vant vaf unblock <ip>`',
        { blocked: list.length, addresses: list.map((b) => b.ip) });
}

function _keysCheck() {
    const posture = require('./config').keyPosture();
    const data = { checked: posture.checked, keys: posture.keys };
    if (!posture.ok) {
        const named = posture.collisions.map((c) => c.purposes.join(' = ') + ' (' + c.kid + ')').join('; ');
        return _row('keys', 'fail', 'one secret serves more than one purpose: ' + named,
            Object.assign({}, data, { collisions: posture.collisions }));
    }
    const purposes = posture.keys.map((k) => k.purpose).join(', ');
    return _row('keys', 'ok', posture.checked
        ? posture.checked + ' purpose key(s) separated' + (purposes ? ' (' + purposes + ')' : '')
        : 'no purpose keys sourced from the environment - nothing to separate', data);
}

/**
 * (vant#659) TWO INSTALLS, ONE MODELS DIRECTORY, AND NO ROW THAT SAID SO.
 *
 * `lib/lock.js` serializes one resource inside one brain and `lib/brain-lock.js`
 * answers who may write a brain. Nothing said that a second process is using the
 * same models tree, so two writers interleaved whole-file rewrites with no
 * refusal and no record. `lib/install-lock.js` is the install-level lock; this
 * row is its reading, taken from the TREE the report names (a copied or restored
tree is measured, never this process's own).
 *
 * The statuses follow the house rule that a denial is not an absence: an
 * unreadable lockfile is a warn, a stale one is a warn (the next writer reclaims
 * it and records the takeover), and a live holder is ok because a holder is
 * normal operation.
 */
function _installLockCheck(brainPath) {
    const tree = path.resolve(brainPath || process.cwd());
    const modelRoot = _modelsRootFor(tree);
    if (!modelRoot) {
        return _row('install-lock', 'ok',
            'no install lock: ' + tree + ' is not under a models/ root',
            { path: null, modelRoot: null, tree, present: false });
    }

    let s;
    try {
        s = require('./install-lock').status({ modelRoot });
    } catch (e) {
        return _row('install-lock', 'warn', 'install lock could not be read: ' + e.message,
            { path: null, modelRoot, tree, unmeasured: e.message });
    }
    const data = {
        path: s.path, modelRoot, tree, present: s.present, pid: s.pid,
        heldMs: s.heldMs, staleAfterMs: s.staleAfterMs, stale: s.stale,
        holderAlive: s.holderAlive, readable: s.readable
    };
    if (s.unreadable && !s.present) {
        data.unmeasured = s.unreadable;
        return _row('install-lock', 'warn', 'install lock could not be measured: ' + s.unreadable, data);
    }
    if (!s.present) {
        return _row('install-lock', 'ok', 'no install lock held (models root ' + modelRoot + ')', data);
    }
    const held = Math.round((s.heldMs || 0) / 1000) + 's of ' + Math.round(s.staleAfterMs / 1000) + 's';
    if (!s.readable) {
        return _row('install-lock', 'warn',
            'install lock exists but cannot be read (' + s.unreadable + ' at ' + s.path
            + ') - a torn lock holds the tree until its stale window passes', data);
    }
    if (s.stale) {
        return _row('install-lock', 'warn',
            'a STALE install lock remains (pid ' + s.pid + ', held ' + held + ') at ' + s.path
            + ' - the holder is gone; the next writer reclaims it and records'
            + ' install-lock:stale-reclaimed', data);
    }
    if (s.holderAlive === false) {
        return _row('install-lock', 'warn',
            'the install lock holder (pid ' + s.pid + ') is gone; the lock is reclaimable after'
            + ' its stale window (' + held + ')', data);
    }
    return _row('install-lock', 'ok',
        'install lock held by pid ' + s.pid + ' (held ' + held + ') - one install over this models tree', data);
}

function _auditEvidenceRow(data) {
    const newest = data.newestEvidence ? path.basename(data.newestEvidence) : 'unknown';
    return _row('audit-ledger', 'warn',
        'audit trail was repaired: ' + data.evidence.length + ' corrupt copy/copies kept beside it'
        + ' (newest ' + newest + ') - the tail of that trail was lost', data);
}

/**
 * (round 81) THE ARCHIVE CEILING WAS INVISIBLE.
 *
 * #619 bounded the rotated archive family (24 files, 64 MiB) and nothing on
 * any operator surface said where the family stood against those numbers. A
 * ceiling that only exists inside the prune call cannot be audited: the
 * operator cannot tell a bounded history from one that is quietly at its
 * limit, and a prune that keeps failing (a gate, a permission) leaves the
 * family growing with no row that says so.
 *
 * The numbers come from `archiveBounds()`, the same read-only call the prune
 * path and the tests use, so health and the runtime cannot disagree about the
 * family. `lastPrune` comes from the durable receipt, which is what separates
 * "a policy removed these rows" from "someone cut the trail".
 *
 * (round 83) IT MEASURED THE WRONG TREE. Every other row measures the brain
 * `collect()` was asked about; this one read `process.cwd()/models`, so a
 * report about a copied, restored or inspected tree printed the CURRENT
 * install's archive family - the ceiling numbers belonged to a directory the
 * caller never named. The models root is now derived from the resolved brain
 * path (the nearest ancestor named `models`), and a brain path that has no
 * such ancestor is reported as having no archive family, never as this
 * process's family.
 */
function _modelsRootFor(brainPath) {
    let dir = path.resolve(brainPath || '.');
    for (;;) {
        if (path.basename(dir) === 'models') return dir;
        const up = path.dirname(dir);
        if (up === dir) return null;
        dir = up;
    }
}

function _auditArchivesCheck(brainPath) {
    const tree = path.resolve(brainPath || process.cwd());
    const modelRoot = _modelsRootFor(tree);
    if (!modelRoot) {
        // No models root: this tree has no archive family at all. Naming that
        // is honest; falling back to process.cwd() is the bug this closes.
        return _row('audit-archives', 'ok',
            'no archive family: ' + tree + ' is not under a models/ root',
            { dir: null, modelRoot: null, tree });
    }
    const dir = path.join(modelRoot, 'audit-rotate');
    const data = { dir, modelRoot, tree };

    // A denial is not an absence: `_archiveFiles()` answers [] on any readdir
    // error, so the directory is read here first and an unreadable family is a
    // WARN, never "no archives yet".
    try {
        fs.readdirSync(dir);
    } catch (e) {
        if (e.code !== 'ENOENT') {
            data.unmeasured = e.message;
            return _row('audit-archives', 'warn', 'archive family could not be measured: ' + e.message, data);
        }
        return _row('audit-archives', 'ok', 'no rotated archives yet (ceiling 24 files, 64 MiB)', data);
    }

    let b;
    try {
        b = require('./audit').archiveBounds({ modelRoot });
    } catch (e) {
        data.unmeasured = e.message;
        return _row('audit-archives', 'warn', 'archive bounds could not be read: ' + e.message, data);
    }
    data.files = b.files;
    data.bytes = b.bytes;
    data.maxFiles = b.maxFiles;
    data.maxBytes = b.maxBytes;
    data.oldest = b.oldest;
    data.newest = b.newest;
    data.overCeiling = b.overCeiling;
    data.lastPrune = b.lastPrune || null;
    if (b.receiptUnreadable) data.receiptUnreadable = b.receiptUnreadable;

    const mib = (n) => (n / (1024 * 1024)).toFixed(1) + ' MiB';
    const facts = b.files + ' file(s), ' + mib(b.bytes) + ' of ' + mib(b.maxBytes)
        + ' (file ceiling ' + b.maxFiles + ')';
    const last = b.lastPrune;
    const prune = last
        ? '; last prune (' + (last.trigger || 'manual') + ') removed '
            + (last.phase === 'planned' ? (last.removeCount || 0) + ' planned' : (last.removed || 0) + ' file(s)')
            + ' at ' + (last.at || 'an unrecorded time')
        : '; no prune has run';

    if (b.receiptUnreadable) {
        return _row('audit-archives', 'warn',
            'archive family: ' + facts + ' - the prune receipt cannot be read (' + b.receiptUnreadable
            + '), so a removal cannot be told from a cut', data);
    }
    if (b.overCeiling) {
        const failed = last && Array.isArray(last.failed) ? last.failed.length : 0;
        if (failed > 0) {
            return _row('audit-archives', 'fail',
                'archive family is OVER its ceiling (' + facts + ') and the last prune left ' + failed
                + ' file(s) in place: the ceiling cannot be enforced, so the family grows - '
                + 'oldest ' + (b.oldest || 'unknown'), data);
        }
        return _row('audit-archives', 'warn',
            'archive family is OVER its ceiling (' + facts + '); the next rotation prunes it - oldest '
            + (b.oldest || 'unknown') + prune, data);
    }
    return _row('audit-archives', 'ok',
        'archive family within its ceiling (' + facts + ')' + prune
        + '; oldest ' + (b.oldest || 'none'), data);
}

function _migrationCheck() {
    const migrations = require('./migrations');
    const s = migrations.status();
    // (vant#656, gap closed) A DOWNGRADED tree is not "no pending migrations".
    // `status()` already answers `downgrade` (on-disk version above
    // `LAYOUT_VERSION`), and this row read only the pending step ids - so the
    // one surface an operator checks after a rollback called a read-only tree
    // healthy. FAIL, for the same reason the corrupt-marker branch below
    // fails: this binary cannot vouch for a layout it does not know, and every
    // write to it refuses.
    if (s.downgrade) {
        const d = s.downgrade;
        return _row('migration', 'fail',
            'brain layout is v' + d.onDisk + ', but this binary supports up to v' + d.supported
            + ': the tree is READ-ONLY (' + d.marker + ') - ' + d.remedy,
            {
                markerState: s.markerState,
                markerVersion: d.onDisk,
                supported: d.supported,
                downgrade: true,
                blocked: true,
                remedy: d.remedy,
                marker: d.marker,
                evidence: [d.marker]
            });
    }
    // (round 59) A marker we cannot use is NOT "no pending migrations".
    // status() names the state (round 58: `markerState` corrupt | unreadable),
    // but this report only looked for one pending step id, so a brain whose
    // layout marker was corrupt or unreadable read as a healthy tree - the
    // exact corruption-as-absence class this report exists to catch. It is a
    // FAIL, not a WARN: we cannot know which layout the brain is in, so we
    // cannot vouch for it.
    if (s.markerState === 'corrupt' || s.markerState === 'unreadable') {
        const blocked = (s.pending || []).find((p) => p.id === 'layout.marker') || {};
        const evidence = (blocked.evidence || s.evidence || []).slice();
        const where = evidence.length ? evidence.join(', ') : 'models/private/.layout-version.json';
        const what = s.markerState === 'corrupt'
            ? 'layout marker is corrupt'
            : 'layout marker cannot be read';
        const reason = s.markerReason || 'unknown';
        const code = s.markerCode ? ' [' + s.markerCode + ']' : '';
        return _row('migration', 'fail',
            what + ' (' + reason + ')' + code + ': ' + where
            + ' - move it aside to migrate again (`vant migrate --status` names it;'
            + ' force keeps the bytes as .corrupt-<ts> evidence first)',
        {
            markerState: s.markerState,
            markerReason: reason,
            markerCode: s.markerCode || null,
            blocked: true,
            evidence
        });
    }
    const legacy = (s.pending || []).find((p) => p.id === 'legacy.multibrain-import');
    if (legacy) {
        return _row('migration', 'warn', 'OLD-STYLE BRAIN (pre-multi-brain layout) - run `vant migrate --apply`');
    }
    return _row('migration', 'ok', 'no pending migrations');
}

/**
 * Collect the deep report.
 *
 * @param {object} [options] - { brainPath } to measure a specific tree
 *                            (tests and tooling; default: the active brain)
 *                            { sweep } to actually remove debris (human --sweep)
 * @returns {{ok: boolean, status: string, exitCode: number, version: string,
 *            generatedAt: string, brainPath: string, brainSource: string,
 *            checks: Array<{id: string, status: string, detail: string, data?: object}>}}
 */
function collect(options = {}) {
    // An explicit brainPath is a caller naming the exact tree: measured as-is,
    // with no public-underneath overlay (the same rule the CLI applies to a
    // legacy path escape).
    const resolved = options.brainPath
        ? { path: options.brainPath, source: 'explicit', detail: null, conflicts: [], pinned: true }
        : resolveBrain();

    const checks = [];
    // (vant#609) A check that THREW did not answer. It used to be a `warn`, and
    // a warn exits 0 - so a probe that could not run bought the same green light
    // as a probe that ran and passed. It is `unknown` now: not a failure (we do
    // not know that the install is broken), and not a pass either. The aggregate
    // and the exit code follow `lib/health-verdict.js`.
    const guarded = (id, fn) => {
        try {
            const row = fn();
            checks.push(row && row.id ? row : _row(id, 'unknown', 'check returned no verdict - the probe answered nothing we can classify'));
        } catch (e) {
            checks.push(_row(id, 'unknown', 'check could not answer: ' + e.message));
        }
    };

    guarded('brain', () => _brainCheck(resolved.path, resolved.pinned));
    guarded('brain-size', () => _brainSizeRow(resolved.path));
    guarded('brain-integrity', () => _integrityCheck(resolved.path));
    guarded('backup', _backupCheck);
    guarded('config', () => (fs.existsSync('config.ini')
        ? _row('config', 'ok', 'config.ini exists')
        : _row('config', 'warn', 'config.ini not found (run `vant init` to write it)')));
    guarded('env', () => (fs.existsSync('.env')
        ? _row('env', 'ok', '.env exists')
        : _row('env', 'warn', '.env not found (run `vant init` for the skeleton; secrets live there)')));
    guarded('dirs', () => _dirsCheck(resolved.path));
    guarded('sandbox', _sandboxCheck);
    guarded('lock', _lockCheck);
    guarded('install-lock', () => _installLockCheck(resolved.path));
    guarded('debris', () => _debrisCheck(!!options.sweep));
    guarded('migration', _migrationCheck);
    guarded('state', () => _stateCheck(resolved.path, !!options.sweep));
    guarded('audit-ledger', () => _auditLedgerCheck(resolved.path));
    guarded('memory-integrity', () => _memoryCheck(resolved.path, !!options.sweep));
    guarded('audit-archives', () => _auditArchivesCheck(resolved.path));
    guarded('escrow-budget', () => _escrowBudgetCheck(resolved.path));
    guarded('chain-witness', _chainWitnessCheck);
    guarded('keys', _keysCheck);
    guarded('vaf-blocks', _vafBlocksCheck);

    const v = classify(checks, { strict: !!options.strict });
    return {
        ok: v.exitCode === 0,
        status: v.status,
        exitCode: v.exitCode,
        // (vant#609) the policy this report was graded under, and the rows that
        // could not answer - a container probe can name them, not just the code.
        strict: v.strict,
        unknowns: v.unknowns,
        version: VERSION,
        generatedAt: new Date().toISOString(),
        brainPath: resolved.path,
        brainSource: resolved.source,
        // (issue #451) provenance: WHY this brain, and which legacy path
        // escapes the libraries do not follow.
        brainDetail: resolved.detail || null,
        brainPinned: !!resolved.pinned,
        brainConflicts: resolved.conflicts || [],
        checks
    };
}

module.exports = { collect, verdict, classify, resolveBrain, VERSION, LEGACY_PATH_ENVS };

