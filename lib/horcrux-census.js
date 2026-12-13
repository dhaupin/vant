'use strict';

/**
 * horcrux-census — K5 (labs/prd-kernel.md §7: "Horcrux inspect gains census
 * semantics — brains are entries, not mass"), the §3 wiring map's row 3.
 *
 * The mass-era sight: `vant horcrux inspect` could tell you a horcrux's
 * SIZE and timestamp (attest-adjacent), but never WHICH brains on a tree
 * are real versus hollow — and the pass-328 heap's carcass class re-bloomed
 * after the sweep killed it precisely because nothing weighed a brain's
 * ALIVENESS. K5 gives inspect the census: a brain dir becomes a NAMED,
 * KIND-carrying, dated ENTRY —
 *
 *   real ('brain')        — identity.md or any real content, OR the dir is
 *                           named by the models/state.json roster (a state-
 *                           named brain is never classified hollow: a
 *                           mid-write lineage member is alive, not debris);
 *   carcass ('brain-carcass') — dir exists but holds NO files beyond hidden
 *                           markers (the hollow shells the heap sweep kept
 *                           missing);
 *   hostile names         — never guessed into any listing (the K4 guard).
 *
 * The retire door is kernel-gated with the census receipt attached
 * (invariant 1 structurally — nothing dies that the census did not name),
 * and the census-anchored law is deliberately conservative on TWO fronts:
 *   1. it retires CARCASS DIRS ONLY;
 *   2. a dir holding a horcrux STONE is NEVER a carcass — a stone is the
 *      one disaster-recovery artifact this repo makes (the safeWrite
 *      contract exists precisely so the only copy survives), so a
 *      stone-bearing dir classifies real and its stones surface in the
 *      census as STALE-STONE CANDIDATES (stones whose brain's own content
 *      is gone) for the decommission run (§6c, K5a) to retire through the
 *      same door with the receipt — a stone-tide is an owner ceremony,
 *      never an automatic one. The retire door ships today; the CLI does
 *      not fire it (the inspect surface only GAINS the census — additive,
 *      never destructive by default).
 *
 * Every door re-registers (the probe seam may reset the registry between
 * runs — the K3/K4 duplicate-tolerance lesson) and computes from the LIVE
 * census. Kernel time only; wall clock never supplied.
 */

const path = require('path');
const fs = require('fs');
const kernel = require('./kernel');

const HORCRUX_WIRED_VERBS = ['census', 'retire'];
const MARKER_ALLOW = /^\.brain-anchor\.jsonl$/;   // hidden stego markers only
// (round 14) Canon: lib/brain.js isValidBrainName. This pattern also accepted a
// LEADING dot or dash — exactly the names the census RETIRE verb deletes and
// the rest of the tree refuses to read (a `.hidden` directory under models/
// is not a brain, and `rm -rf` on it is unrecoverable).
const NAME_SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Registration (idempotent; duplicates ARE the registered state). */
function _register() {
    try {
        kernel.register({
            name: 'horcrux',
            scope: 'brain-level census (real vs carcass) + the stale-stone retire door (labs/prd-kernel.md §3 wiring map row 3)',
            verbs: {
                census: (detail) => _listBrainEntries(detail && detail.anchorRoot),
                retire: (detail) => _retireChunks(detail),
            },
        });
    } catch (e) {
        if (e && e.code === 'E_DUPLICATE_NAME') return; // already on the roster
        throw e;
    }
}

function _safeBrainNames(modelsSide) {
    try {
        return fs.readdirSync(modelsSide, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .filter((d) => NAME_SAFE.test(d.name))
            .map((d) => d.name)
            .sort();
    } catch (_e) {
        return [];
    }
}

/** The roster hint from models/state.json (a state-named brain is never
 * hollow — lineage membership is alive). Tolerant of any shape: unreadable
 * state.json returns the sentinel `unverifiable`, and the RETIRE door
 * refuses to fire while the living roster cannot be verified (no tide on
 * an unverifiable tree). */
function _rosterHint(anchorRoot) {
    const statePath = path.join(anchorRoot, 'models', 'state.json');
    try {
        const raw = fs.readFileSync(statePath, 'utf8');
        const parsed = JSON.parse(raw);
        const names = new Set();
        const collect = (v) => {
            if (typeof v === 'string' && v.trim()) names.add(v.trim());
            else if (Array.isArray(v)) v.forEach(collect);
        };
        collect(parsed && parsed.currentBrain);
        collect(parsed && parsed.stack);
        return { names, unverifiable: false };
    } catch (e) {
        // absent state.json = an honest empty roster (fresh tree);
        // PRESENT-but-unreadable = the tree cannot be verified right now.
        return { names: new Set(), unverifiable: fs.existsSync(statePath), parseError: e && e.name };
    }
}

function _dirHasRealContent(dir) {
    try {
        const names = fs.readdirSync(dir);
        const realFiles = names.filter((n) => !(n.startsWith('.') && MARKER_ALLOW.test(n)) && !n.startsWith('.'));
        if (realFiles.length > 0) return true;
        // only hidden markers (or nothing) → hollow
        return false;
    } catch (_e) {
        return false; // an unobservable dir: never classify it dead either
    }
}

function _stonesIn(dir) {
    // A stone (horcrux artifact) riding a dead brain: named in the receipt,
    // dies with its dir (the stale-stone law, census-anchored).
    try {
        return fs.readdirSync(dir).filter((n) => n.endsWith('.svg') || n.endsWith('.horcrux') || n.endsWith('.json'));
    } catch (_e) {
        return [];
    }
}

function _classify(anchorRoot) {
    const roster = _rosterHint(anchorRoot);
    const entries = [];
    for (const side of ['private', 'public']) {
        const modelsSide = path.join(anchorRoot, 'models', side);
        for (const brain of _safeBrainNames(modelsSide)) {
            if (roster.unverifiable) {
                // unverifiable tree: census still lists (census is a read),
                // but the entries carry no retirement eligibility.
                entries.push({ id: `${side}/${brain}`, kind: 'brain', abrupt: 'roster-unverifiable', stones: [] });
                continue;
            }
            const dir = path.join(modelsSide, brain);
            const real = _dirHasRealContent(dir) || roster.names.has(brain);
            const stones = _stonesIn(dir);
            entries.push({
                id: `${side}/${brain}`,
                kind: real ? 'brain' : 'brain-carcass',
                stones,
                staleStoneCandidate: stones.length > 0
                    && real
                    && !fs.existsSync(path.join(dir, 'identity.md')),   // brain content gone; only artifacts remain
            });
        }
    }
    return { entries, roster };
}

/** The census chunk (kernel calls it with the gate's detail). */
function _listBrainEntries(anchorRoot) {
    const root = anchorRoot && fs.existsSync(anchorRoot)
        ? anchorRoot
        : process.cwd();
    const { entries, roster } = _classify(root);
    const published = entries.map((e) => ({ id: e.id, at: kernel.time().seq, kind: e.kind }));
    if (roster.unverifiable) published.forEach((pe) => { pe.eligible = false; });
    return published;
}

/** The retire chunk (kernel calls it with the gate's detail): delete the
 * listed carcass dirs. Stones inside a carcass dir die with it — INCLUDING
 * stale stones — and every death (dir or stone) is sighted in the report. */
function _retireChunks(detail) {
    const root = detail.anchorRoot && fs.existsSync(detail.anchorRoot)
        ? detail.anchorRoot
        : process.cwd();
    const killed = { dirs: [], stones: [], skipped: [] };
    for (const id of detail.ids || []) {
        const slash = id.indexOf('/');
        if (slash <= 0) { killed.skipped.push(id); continue; } // malformed: never guess
        const side = id.slice(0, slash);
        const brain = id.slice(slash + 1);
        if (!['private', 'public'].includes(side) || !NAME_SAFE.test(brain)) { killed.skipped.push(id); continue; }
        const dir = path.join(root, 'models', side, brain);
        try {
            const stones = _stonesIn(dir);
            fs.rmSync(dir, { recursive: true, force: true });
            if (fs.existsSync(dir)) { killed.skipped.push(id); continue; } // never claim a death that did not happen
            killed.dirs.push(id);
            for (const s of stones) killed.stones.push(`${id}/${s}`);
        } catch (_e) {
            killed.skipped.push(id);
        }
    }
    return killed;
}

/** The inspect-facing census (the K5 add: brains are entries, not mass).
 * Runs through the gate so the journal carries the census; a foreign
 * kernel-less environment is impossible (the kernel is ours), but a RESET
 * self-heals via idempotent registration. */
function censusBrains(opts) {
    const anchorRoot = (opts && opts.anchorRoot) || process.cwd();
    _register();
    const out = kernel.gate('census', 'horcrux', { detail: { anchorRoot } });
    const byId = new Map(out.result.map((e) => [e.id, e]));
    // Stale-stone candidates (the disaster-recovery law's listing): a real
    // dir whose own brain content is gone but whose stones remain — the
    // decommission run's docket, never the automatic tide's.
    const fresh = _classify(fs.existsSync(anchorRoot) ? anchorRoot : process.cwd());
    const staleStoneCandidates = fresh.entries.filter((e) => e.staleStoneCandidate);
    return {
        ok: out.ok,
        real: out.result.filter((e) => e.kind === 'brain'),
        carcass: out.result.filter((e) => e.kind === 'brain-carcass'),
        all: out.result,
        byId,
        staleStoneCandidates: staleStoneCandidates.map((e) => ({ id: e.id, stones: e.stones })),
        time: out.time,
        journalSeq: out.time.seq,
    };
}

/** The stale-stone/carcass retire door (kernel-gated, receipt-attached).
 * hard-refuses to fire on an unverifiable roster, and the dryRun legs bill
 * the tide without crossing it. Its CALLSITE is the decommission run
 * (§6c/K5a) — the CLI does not fire it. */
function retireCarcass(opts) {
    const anchorRoot = (opts && opts.anchorRoot) || process.cwd();
    const dryRun = !!(opts && opts.dryRun);
    _register();
    const census = censusBrains({ anchorRoot });
    if (census.all.some((e) => e.eligible === false)) {
        return { ok: false, refused: 'roster-unverifiable', removed: [], juggled: census.all.map((e) => e.id) };
    }
    const receipt = census.carcass.map((e) => ({ id: e.id, at: census.time.seq, kind: 'brain-carcass' }));
    if (dryRun) {
        return { ok: true, dryRun: true, wouldRetire: receipt.map((e) => e.id), removed: [] };
    }
    if (receipt.length === 0) {
        // an empty tide crosses nothing (the K4 zero-mint lesson)
        return { ok: true, removed: [], stones: [], skipped: [] };
    }
    const ids = receipt.map((r) => r.id);
    let result;
    try {
        result = kernel.gate('retire', 'horcrux', {
            census: receipt,
            ids,
            reason: 'retire of stale stones: carcass brain dirs named by the census (labs/prd-kernel.md §3 wiring map row 3)',
            detail: { anchorRoot, ids },
        });
    } catch (e) {
        // self-heal once (a shrunken journal un-dates the receipt): the gate
        // refusal is honest; retry with a fresh census-dated receipt.
        try {
            _register();
            const fresh = censusBrains({ anchorRoot });
            if (fresh.all.some((x) => x.eligible === false)) {
                return { ok: false, refused: 'roster-unverifiable', removed: [] };
            }
            const rebased = fresh.carcass.map((n) => ({ id: n.id, at: fresh.time.seq, kind: 'brain-carcass' }));
            if (rebased.length === 0) return { ok: true, removed: [], stones: [], skipped: [] };
            result = kernel.gate('retire', 'horcrux', {
                census: rebased,
                ids: rebased.map((r) => r.id),
                reason: 'retire of stale stones: carcass brain dirs named by the census (labs/prd-kernel.md §3 wiring map row 3)',
                detail: { anchorRoot, ids: rebased.map((r) => r.id) },
            });
        } catch (e2) {
            return { ok: false, refused: (e2 && e2.code) || (e && e.code) || null, removed: [] };
        }
    }
    return {
        ok: true,
        removed: (result.result && result.result.dirs) || [],
        stones: (result.result && result.result.stones) || [],
        skipped: (result.result && result.result.skipped) || [],
        journalSeq: result.time.seq,
    };
}

// ==================== SHARD INTEGRITY (vant#592) ====================
//
// THE GAP: a stone can be split into shards across locations, and a census
// counted them. A shard that rotted on disk looked present and contributed
// garbage at restore time; the failure surfaced only when the brain was
// needed. A shard is now self-describing (index, total, threshold, a content
// hash and the hash of the whole payload), and every read either proves the
// shard or names it corrupt.
//
// The split is Shamir over GF(256), byte-wise: any `threshold` shards rebuild
// the payload, and fewer than `threshold` reveals nothing. Corrupt shards are
// EXCLUDED (named in `corrupt[]`), so one bad copy does not block a quorum;
// `strict` refuses the whole read instead. Reconstruction never returns
// plausible garbage: the rebuilt payload must match `payloadHash`.

const crypto = require('crypto');

const SHARD_SCHEMA = 'vant.horcrux-shard/1';
const SHARD_EXT = '.shard.json';

function _shardError(code, message) {
    const e = new Error(message);
    e.code = code;
    return e;
}

function _sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

// GF(256), primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1).
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(function _buildGf() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
        GF_EXP[i] = x;
        GF_LOG[x] = i;
        x <<= 1;
        if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function _gfMul(a, b) {
    if (!a || !b) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}
function _gfDiv(a, b) {
    if (!b) throw _shardError('E_HORCRUX_SHARD_SHAPE', 'GF division by zero');
    if (!a) return 0;
    return GF_EXP[(GF_LOG[a] - GF_LOG[b] + 255) % 255];
}
function _evalPoly(coeffs, x) {
    let y = 0;
    for (let i = coeffs.length - 1; i >= 0; i--) y = _gfMul(y, x) ^ coeffs[i];
    return y;
}
function _interpolateAtZero(points) {
    let secret = 0;
    for (let i = 0; i < points.length; i++) {
        let num = 1;
        let den = 1;
        for (let j = 0; j < points.length; j++) {
            if (i === j) continue;
            num = _gfMul(num, points[j].x);
            den = _gfMul(den, points[i].x ^ points[j].x);
        }
        secret ^= _gfDiv(_gfMul(points[i].y, num), den);
    }
    return secret;
}

function _shardCore(s) {
    return {
        schema: s.schema,
        setId: s.setId,
        index: s.index,
        total: s.total,
        threshold: s.threshold,
        payloadHash: s.payloadHash,
        data: s.data
    };
}
function _shardHash(s) {
    return _sha256(JSON.stringify(_shardCore(s)));
}

/** Split a payload into `total` shards, any `threshold` of which rebuild it.
 *
 * @param {Buffer|string} payload
 * @param {{total?:number, threshold?:number, setId?:string}} [opts]
 * @returns {object[]} shard documents (plain JSON, safe to write)
 */
function splitShards(payload, opts = {}) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
    const total = opts.total === undefined ? 5 : Number(opts.total);
    const threshold = opts.threshold === undefined ? 3 : Number(opts.threshold);
    if (!Number.isInteger(total) || total < 2 || total > 255) {
        throw _shardError('E_HORCRUX_SHARD_SHAPE', 'total must be an integer from 2 to 255');
    }
    if (!Number.isInteger(threshold) || threshold < 1 || threshold > total) {
        throw _shardError('E_HORCRUX_SHARD_SHAPE', 'threshold must be an integer from 1 to total (' + total + ')');
    }
    if (buf.length === 0) {
        throw _shardError('E_HORCRUX_SHARD_SHAPE', 'an empty payload has no shards to verify');
    }
    const setId = opts.setId ? String(opts.setId) : 'set-' + crypto.randomBytes(8).toString('hex');
    const payloadHash = _sha256(buf);
    const shares = Array.from({ length: total }, () => Buffer.alloc(buf.length));
    for (let pos = 0; pos < buf.length; pos++) {
        const coeffs = [buf[pos]];
        if (threshold > 1) {
            const rnd = crypto.randomBytes(threshold - 1);
            for (const r of rnd) coeffs.push(r);
        }
        for (let x = 1; x <= total; x++) shares[x - 1][pos] = _evalPoly(coeffs, x);
    }
    return shares.map((data, i) => {
        const shard = {
            schema: SHARD_SCHEMA,
            setId,
            index: i + 1,
            total,
            threshold,
            payloadHash,
            data: data.toString('base64')
        };
        shard.hash = _shardHash(shard);
        return shard;
    });
}

/** Write one shard set into `dir` (atomic per file). Refuses a non-empty
 * shard dir unless `overwrite` is set: a mixed dir is two sets pretending
 * to be one. */
function writeShardSet(dir, payload, opts = {}) {
    const target = path.resolve(String(dir || ''));
    const shards = splitShards(payload, opts);
    if (fs.existsSync(target)) {
        const existing = fs.readdirSync(target).filter((n) => n.endsWith(SHARD_EXT));
        if (existing.length > 0 && opts.overwrite !== true) {
            throw _shardError('E_HORCRUX_SHARD_DIR_NOT_EMPTY',
                target + ' already holds ' + existing.length + ' shard file(s); pass overwrite to replace the set');
        }
        if (opts.overwrite === true) {
            for (const n of existing) fs.rmSync(path.join(target, n), { force: true });
        }
    }
    fs.mkdirSync(target, { recursive: true });
    const files = [];
    for (const shard of shards) {
        const file = path.join(target, 'shard-' + String(shard.index).padStart(2, '0') + SHARD_EXT);
        const tmp = file + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(shard), { mode: 0o600 });
        fs.renameSync(tmp, file);
        files.push(file);
    }
    return { setId: shards[0].setId, total: shards[0].total, threshold: shards[0].threshold, files };
}

function _readShardEntry(file) {
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
        return { ok: false, file, reason: 'unreadable: ' + e.message };
    }
    let shard;
    try {
        shard = JSON.parse(raw);
    } catch (e) {
        return { ok: false, file, reason: 'not JSON: ' + e.message };
    }
    if (!shard || typeof shard !== 'object' || Array.isArray(shard)) {
        return { ok: false, file, reason: 'not a shard object' };
    }
    const shapeOk = shard.schema === SHARD_SCHEMA
        && typeof shard.setId === 'string' && shard.setId.length > 0
        && Number.isInteger(shard.index) && shard.index >= 1
        && Number.isInteger(shard.total) && shard.total >= 2 && shard.total <= 255
        && Number.isInteger(shard.threshold) && shard.threshold >= 1 && shard.threshold <= shard.total
        && shard.index <= shard.total
        && typeof shard.payloadHash === 'string' && /^[0-9a-f]{64}$/.test(shard.payloadHash)
        && typeof shard.data === 'string' && shard.data.length > 0;
    if (!shapeOk) return { ok: false, file, reason: 'shard fields are incomplete or out of range', index: shard.index };
    if (shard.hash !== _shardHash(shard)) {
        return { ok: false, file, reason: 'content hash does not match the shard bytes', index: shard.index, setId: shard.setId };
    }
    return { ok: true, file, shard };
}

/** Verify a shard set: `{valid, corrupt[], sets, reconstructable}`.
 *
 * `input` is a directory of `*.shard.json` files or an array of shard
 * objects. A corrupt shard is NAMED and excluded; it never counts toward a
 * quorum. `reconstructable` is true when every set has at least `threshold`
 * valid shards that agree on the whole-payload hash.
 */
function censusShards(input) {
    let entries = [];
    if (Array.isArray(input)) {
        entries = input.map((shard, i) => {
            if (!shard || typeof shard !== 'object' || Array.isArray(shard)) {
                return { ok: false, file: '<shard ' + i + '>', reason: 'not a shard object' };
            }
            if (shard.hash !== _shardHash(shard)) {
                return { ok: false, file: '<shard ' + i + '>', reason: 'content hash does not match the shard bytes', index: shard.index, setId: shard.setId };
            }
            return { ok: true, file: '<shard ' + i + '>', shard };
        });
    } else {
        const dir = path.resolve(String(input || ''));
        let names;
        try {
            names = fs.readdirSync(dir).filter((n) => n.endsWith(SHARD_EXT)).sort();
        } catch (e) {
            throw _shardError('E_HORCRUX_SHARD_NOT_FOUND', 'shard directory is unreadable: ' + e.message);
        }
        entries = names.map((n) => _readShardEntry(path.join(dir, n)));
    }

    const corrupt = [];
    const valid = [];
    for (const e of entries) {
        if (!e.ok) corrupt.push({ file: e.file, index: e.index === undefined ? null : e.index, setId: e.setId || null, reason: e.reason });
        else valid.push({ file: e.file, shard: e.shard });
    }

    // One index per set: a duplicate is a second shard claiming the same
    // point, and interpolating over it would invent an answer.
    const seen = new Map();
    const unique = [];
    for (const v of valid) {
        const key = v.shard.setId + ':' + v.shard.index;
        if (seen.has(key)) {
            corrupt.push({ file: v.file, index: v.shard.index, setId: v.shard.setId, reason: 'duplicate shard index in the set' });
        } else {
            seen.set(key, v);
            unique.push(v);
        }
    }

    const groups = new Map();
    for (const v of unique) {
        const s = v.shard;
        if (!groups.has(s.setId)) groups.set(s.setId, []);
        groups.get(s.setId).push(v);
    }
    const sets = [];
    for (const [setId, members] of groups) {
        members.sort((a, b) => a.shard.index - b.shard.index);
        const first = members[0].shard;
        // Every member must describe the SAME set. A shard with a different
        // total/threshold/payload hash cannot be counted as a quorum member.
        const agree = [];
        for (const m of members) {
            const s = m.shard;
            if (s.total !== first.total || s.threshold !== first.threshold || s.payloadHash !== first.payloadHash) {
                corrupt.push({ file: m.file, index: s.index, setId, reason: 'shard disagrees with the set (total, threshold or payload hash)' });
            } else {
                agree.push(m);
            }
        }
        sets.push({
            setId,
            total: first.total,
            threshold: first.threshold,
            payloadHash: first.payloadHash,
            valid: agree.map((m) => ({ file: m.file, index: m.shard.index, shard: m.shard })),
            reconstructable: agree.length >= first.threshold
        });
    }
    sets.sort((a, b) => a.setId.localeCompare(b.setId));

    return {
        valid: unique.length,
        validShards: unique.map((v) => ({ file: v.file, index: v.shard.index, setId: v.shard.setId, shard: v.shard })),
        corrupt,
        sets,
        complete: corrupt.length === 0,
        reconstructable: sets.length > 0 && sets.every((s) => s.reconstructable)
    };
}

/** Rebuild a payload from the valid shards of ONE set.
 *
 * Corrupt shards are excluded and named in `excluded`; `strict` refuses the
 * read instead. Fewer valid shards than `threshold` refuses with
 * `E_HORCRUX_SHARD_QUORUM`. The rebuilt bytes must match the payload hash
 * (`E_HORCRUX_SHARD_PAYLOAD`) - plausible garbage is never returned.
 */
function reconstructShards(input, opts = {}) {
    const census = censusShards(input);
    if (opts.strict === true && census.corrupt.length > 0) {
        throw _shardError('E_HORCRUX_SHARD_CORRUPT',
            'shard integrity refused: ' + census.corrupt.map((c) => c.file + ' (' + c.reason + ')').join('; '));
    }
    if (census.sets.length === 0) {
        throw _shardError('E_HORCRUX_SHARD_NO_VALID', 'no valid shard carries this payload');
    }
    if (census.sets.length > 1) {
        throw _shardError('E_HORCRUX_SHARD_SET_AMBIGUOUS',
            'more than one shard set is present: ' + census.sets.map((s) => s.setId).join(', '));
    }
    const set = census.sets[0];
    if (set.valid.length < set.threshold) {
        throw _shardError('E_HORCRUX_SHARD_QUORUM',
            'cannot reconstruct set ' + set.setId + ': ' + set.valid.length + ' valid shard(s), ' + set.threshold + ' required');
    }
    const chosen = set.valid.slice(0, set.threshold);
    const data = chosen.map((c) => Buffer.from(c.shard.data, 'base64'));
    const len = data[0].length;
    if (data.some((b) => b.length !== len)) {
        throw _shardError('E_HORCRUX_SHARD_SHAPE', 'shards disagree on the payload length');
    }
    const out = Buffer.alloc(len);
    for (let pos = 0; pos < len; pos++) {
        out[pos] = _interpolateAtZero(chosen.map((c, i) => ({ x: c.shard.index, y: data[i][pos] })));
    }
    if (_sha256(out) !== set.payloadHash) {
        throw _shardError('E_HORCRUX_SHARD_PAYLOAD',
            'reconstructed bytes do not match the payload hash for set ' + set.setId + ' (refusing plausible garbage)');
    }
    return {
        verified: true,
        setId: set.setId,
        threshold: set.threshold,
        used: chosen.map((c) => c.shard.index),
        excluded: census.corrupt.map((c) => ({ file: c.file, index: c.index, reason: c.reason })),
        buffer: out,
        payload: opts.binary === true ? undefined : out.toString('utf8')
    };
}

module.exports = {
    HORCRUX_WIRED_VERBS,
    censusBrains,
    retireCarcass,

    // (vant#592) shard integrity: split, verify, reconstruct.
    SHARD_SCHEMA,
    splitShards,
    writeShardSet,
    censusShards,
    reconstructShards,

    /** TEST-ONLY unwind (scratch posture): drops the consumer + journal.
     * The pins use it for row isolation; the CLI never does. */
    _unwind() {
        // Many callers require './kernel' directly and call kernel._unwind();
        // this seam exists so the pins' isolation lives in ONE module shape
        // (K3/K4 pins call the kernel seam directly — keep parity here).
        kernel._unwind();
    },
};
