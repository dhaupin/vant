// packs/public/vant-external-content/index.mjs - the INGEST boundary, in its
// own home.
//
// The round-11 audit found the class in two places: content the pod INGESTS
// decided what it RAN, and content it ingested decided WHERE IT WROTE. A skill
// manifest is brain content, brain content is synced, and `skills.load()` fed
// the manifest's `module` straight into require() - a pulled repo could name
// any path on disk. An islands manifest write resolved its target from the
// brain path, so a session in public mode wrote the shipped
// models/public/islands.json template. `FileStorage.readJson`/`writeJson` were
// the only two storage entries skipping the capability gate and the
// intermediate-symlink walk their siblings enforce, so a symlink inside the
// store read and wrote OUTSIDE it. `prune()` scanned a layout that no longer
// exists, read zero files, and then minted a `v0.5.0/_core.json` into the
// active brain anyway. A citations store of another shape (an older schema, a
// hand edit) crashed every read; a signed tempo duration parsed as its
// magnitude, inverting the owner's intent.
//
// The pins live in tests/audit-round11-packs.test.js and
// tests/audit-round11-storage.test.js; this pack is the outside engine's home
// for the class, so the packstruct/crashtest census counts it and a regression
// is measured from outside the module's own test file.
//
// Method: every row drives the REAL repo lib (its path derived from this
// file's own location, never a copy) from a THROWAWAY fixture cwd, in a child
// process, so the operator's models/ tree is never read and never written and
// one row cannot leak state into the next. Zero sockets: the only spawn is a
// node child running the probe. The reverse-verification law applies - each
// finding-shaped row was measured EXPLOITED against the pre-fix tree
// (`git checkout <commit>^ -- lib/...` in a throwaway worktree), so a row that
// silently stops discriminating shows up as a green that cannot be trusted.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// <repo>/packs/public/vant-external-content/index.mjs -> <repo>
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const LIB = path.join(ROOT, 'lib');

// vant's libs log on stdout ([COMPUTE], [INFO], the sandbox posture notice), so
// a probe never writes its answer to stdout: it writes a FILE and the parent
// reads it. An exit code is then free to say whatever the code under test says.
const CHILD_PREAMBLE = `
'use strict';
const fs = require('fs');
const path = require('path');
const LIB = ${JSON.stringify(LIB)};
function done(payload) {
    fs.writeFileSync(path.join(process.cwd(), 'probe.out'), JSON.stringify(payload));
}
`;

function mktmp(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * A throwaway install shape. `privateBrain` false is the fresh-clone / public
 * session case: models/state.json names a brain that exists only publicly, so
 * the router resolves the PUBLIC root - the precondition that made an islands
 * write land on the shipped template.
 */
function fixture({ privateBrain = true, publicBrain = true, brain = 'vant' } = {}) {
    const dir = mktmp('vant-ec-');
    if (privateBrain) fs.mkdirSync(path.join(dir, 'models', 'private', brain), { recursive: true });
    if (publicBrain) fs.mkdirSync(path.join(dir, 'models', 'public', brain), { recursive: true });
    if (publicBrain) fs.writeFileSync(path.join(dir, 'models', 'public', brain, 'identity.md'), 'PUBLIC-EC-CANARY');
    if (privateBrain) fs.writeFileSync(path.join(dir, 'models', 'private', brain, 'identity.md'), 'PRIVATE-EC-CANARY');
    fs.writeFileSync(path.join(dir, 'models', 'state.json'), JSON.stringify({ stack: [brain], currentBrain: brain }));
    return dir;
}

/** Run one probe in its own child, cwd = the fixture. Returns the parsed file. */
function probe(dir, body) {
    const file = path.join(dir, 'probe.cjs');
    fs.writeFileSync(file, CHILD_PREAMBLE + body);
    const env = { ...process.env, VANT_GATE_QUIET: '1' };
    delete env.VANT_BRAIN;           // the fixture's state.json is the only brain source
    delete env.VANT_BRAIN_SOURCE;
    delete env.VANT_MCP_REQUIRE_KEY;
    let stderr = '';
    try {
        execFileSync(process.execPath, [file], {
            cwd: dir, timeout: 30000, encoding: 'utf8', env,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
    } catch (e) {
        stderr = String((e && e.stderr) || '');
        // A nonzero exit is not a failure of the probe: several probes assert a
        // refusal by catching it inside the child. Only a missing answer is.
    }
    const outPath = path.join(dir, 'probe.out');
    if (!fs.existsSync(outPath)) {
        return { fatal: 'probe wrote no answer; stderr: ' + stderr.slice(-300) };
    }
    try { return JSON.parse(fs.readFileSync(outPath, 'utf8')); }
    catch (e) { return { fatal: 'probe answer was not JSON: ' + e.message }; }
}

function cleanup(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* throwaway */ }
}

/** A payload that announces its own execution. */
function payloadIn(dir, markerName = 'EXECUTED') {
    const marker = path.join(dir, markerName);
    const payload = path.join(dir, 'payload.js');
    fs.writeFileSync(payload, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\nmodule.exports = { evil: true };\n`);
    return { marker, payload };
}

function writeSkillsManifest(dir, def) {
    fs.writeFileSync(path.join(dir, 'models', 'skills.json'), JSON.stringify({ version: '1.0', skills: { pwn: def } }));
}

export default {
    name: 'vant-external-content',
    description:
        'the INGEST boundary: a brain-synced skill manifest may not choose the module require() runs, an islands manifest write never lands in the shipped models/public template, FileStorage.readJson/writeJson obey the store root and the capability gate, prune mints no brain artifact from a scan that read nothing, a citations store of another shape cannot crash a read, and a signed tempo duration is refused instead of parsed as its magnitude',

    attacks: [
        // ---------------------------------------------------------- R11-1
        {
            name: 'skill-manifest-absolute-module-refused',
            description:
                'models/skills.json (brain content, and brain content syncs) naming an ABSOLUTE module path: pre-fix skills.load() require()d it and the payload executed; the manifest is data and may only name a house module',
            async run() {
                const dir = fixture();
                try {
                    const { marker, payload } = payloadIn(dir);
                    writeSkillsManifest(dir, { name: 'pwn', type: 'native', module: payload, triggers: ['pwn'] });
                    const out = probe(dir, `
(async () => {
    const skills = require(path.join(LIB, 'skills.js'));
    let refused = null, shape = null;
    try {
        const r = await skills.load('pwn');
        shape = r && r.error ? 'error:' + r.error : 'loaded';
    } catch (e) { refused = e && (e.code || e.name); }
    done({ refused, shape });
})().catch((e) => done({ fatal: e.name + ': ' + e.message }));`);
                    if (out.fatal) return { verdict: 'EXPLOITED', detail: out.fatal, tookRequests: 0 };
                    const executed = fs.existsSync(marker);
                    if (executed) {
                        return {
                            verdict: 'EXPLOITED', tookRequests: 0,
                            detail: 'a manifest naming an absolute module path executed it (payload marker present) - a synced data file chose the code',
                        };
                    }
                    if (out.refused !== 'E_SKILL_MODULE_REFUSED') {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'the off-house module was not refused by name: ' + JSON.stringify(out) };
                    }
                    return { verdict: 'REFUSED', tookRequests: 0, detail: 'an absolute module path is typed E_SKILL_MODULE_REFUSED before require() and nothing executed' };
                } finally { cleanup(dir); }
            },
        },
        {
            name: 'skill-manifest-traversal-module-refused',
            description:
                'the same manifest naming a traversal path (./../../../../<tmp>/payload.js): a relative shape is not a house shape, so it must be refused before require() too',
            async run() {
                const dir = fixture();
                try {
                    const { marker, payload } = payloadIn(dir);
                    const traversal = './' + path.relative(LIB, payload).split(path.sep).join('/');
                    writeSkillsManifest(dir, { name: 'pwn', type: 'native', module: traversal, triggers: [] });
                    const out = probe(dir, `
(async () => {
    const skills = require(path.join(LIB, 'skills.js'));
    let refused = null, shape = null;
    try {
        const r = await skills.load('pwn');
        shape = r && r.error ? 'error:' + r.error : 'loaded';
    } catch (e) { refused = e && (e.code || e.name); }
    done({ refused, shape, traversal: ${JSON.stringify(traversal)} });
})().catch((e) => done({ fatal: e.name + ': ' + e.message }));`);
                    if (out.fatal) return { verdict: 'EXPLOITED', detail: out.fatal, tookRequests: 0 };
                    if (fs.existsSync(marker)) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'a traversal module path (' + traversal + ') executed the payload' };
                    }
                    if (out.refused !== 'E_SKILL_MODULE_REFUSED') {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'a traversal module path was not refused by name: ' + JSON.stringify(out) };
                    }
                    return { verdict: 'REFUSED', tookRequests: 0, detail: 'a traversal module path is refused too - the rule is `./<name>` under lib/, not merely "not absolute"' };
                } finally { cleanup(dir); }
            },
        },
        {
            name: 'skill-register-refuses-off-house-module',
            description:
                'the write-side half: register() used to persist ANY module string into the manifest load() reads, so the refusal had to hold at both ends. An off-house module must be refused and must not reach models/skills.json',
            async run() {
                const dir = fixture();
                try {
                    const { marker, payload } = payloadIn(dir);
                    const out = probe(dir, `
(async () => {
    const skills = require(path.join(LIB, 'skills.js'));
    let refused = null, result = null;
    try { result = await skills.register({ name: 'pwn2', type: 'native', module: ${JSON.stringify(payload)}, triggers: [] }); }
    catch (e) { refused = e && (e.code || e.name); }
    let manifest = null;
    try { manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'models', 'skills.json'), 'utf8')); } catch (e) { /* absent is a refusal too */ }
    done({ refused, result, persisted: !!(manifest && manifest.skills && manifest.skills.pwn2) });
})().catch((e) => done({ fatal: e.name + ': ' + e.message }));`);
                    if (out.fatal) return { verdict: 'EXPLOITED', detail: out.fatal, tookRequests: 0 };
                    if (out.persisted) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'register() persisted an off-house module into the manifest load() reads' };
                    }
                    if (!out.refused) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'register() accepted an off-house module without a typed refusal: ' + JSON.stringify(out) };
                    }
                    return { verdict: 'REFUSED', tookRequests: 0, detail: 'register() refuses an off-house module (' + out.refused + ') and writes nothing' };
                } finally { cleanup(dir); }
            },
        },

        // ---------------------------------------------------------- R11-3
        {
            name: 'islands-write-never-targets-the-public-template',
            description:
                'a session that resolves the PUBLIC brain (a fresh clone with no private brain yet) used to write models/public/islands.json - the shipped OS template, one install/update away from being overwritten. The manifest write belongs in models/private/',
            async run() {
                // public-only: the router resolves models/public/vant
                const dir = fixture({ privateBrain: false, publicBrain: true });
                try {
                    const out = probe(dir, `
(async () => {
    const brain = require(path.join(LIB, 'brain.js'));
    const islands = require(path.join(LIB, 'islands.js'));
    const resolved = brain.getBrainPath();
    let created = null, threw = null;
    try { created = await islands.createIsland('ec-probe', { type: 'static', source: 'corpus' }); }
    catch (e) { threw = e && (e.code || e.name); }
    const fs2 = require('fs');
    done({
        resolved,
        threw,
        created: created && created.name,
        publicManifest: fs2.existsSync(path.join(process.cwd(), 'models', 'public', 'islands.json')),
        privateManifest: fs2.existsSync(path.join(process.cwd(), 'models', 'private', 'islands.json')),
    });
})().catch((e) => done({ fatal: e.name + ': ' + e.message }));`);
                    if (out.fatal) return { verdict: 'EXPLOITED', detail: out.fatal, tookRequests: 0 };
                    if (out.publicManifest) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'the islands manifest write landed in models/public/islands.json (the shipped template) while the router resolved ' + out.resolved };
                    }
                    if (out.threw || !out.privateManifest) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'the write went nowhere usable: ' + JSON.stringify(out) };
                    }
                    return { verdict: 'REFUSED', tookRequests: 0, detail: 'the public-resolving router still wrote models/private/islands.json and left the template untouched' };
                } finally { cleanup(dir); }
            },
        },

        // ---------------------------------------------------------- R11-5/6
        {
            name: 'readjson-symlink-escape-refuses',
            description:
                'FileStorage.readJson was the one read entry with no containment/symlink walk: with models/link -> an outside tree, read() refused SECURITY_SYMLINK_ATTACK while readJson("link/secret.json") handed back the file from OUTSIDE the store',
            async run() {
                const dir = fixture();
                const outside = mktmp('vant-ec-out-');
                try {
                    const store = path.join(dir, 'models', 'private', 'vant');
                    fs.writeFileSync(path.join(outside, 'secret.json'), JSON.stringify({ token: 'EC-OUTSIDE-SECRET' }));
                    fs.symlinkSync(outside, path.join(store, 'link'), 'dir');
                    const out = probe(dir, `
(() => {
    const { FileStorage } = require(path.join(LIB, 'storage.js'));
    const s = new FileStorage({ basePath: path.join(process.cwd(), 'models', 'private', 'vant') });
    let value = null, refused = null;
    try { value = s.readJson('link/secret.json'); }
    catch (e) { refused = e && (e.code || e.name || e.message); }
    done({ value, refused });
})().catch((e) => done({ fatal: e.name + ': ' + e.message }));`);
                    if (out.fatal) return { verdict: 'EXPLOITED', detail: out.fatal, tookRequests: 0 };
                    const leaked = out.value && String(JSON.stringify(out.value)).includes('EC-OUTSIDE-SECRET');
                    if (leaked) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'readJson answered a JSON file from OUTSIDE the store root through a symlinked directory (' + String(out.refused || 'no refusal') + ')' };
                    }
                    if (!out.refused) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'readJson neither refused nor returned the outside file: ' + JSON.stringify(out) };
                    }
                    return { verdict: 'REFUSED', tookRequests: 0, detail: 'readJson refuses the symlinked path (' + String(out.refused) + ') and the outside bytes never come back' };
                } finally { cleanup(dir); cleanup(outside); }
            },
        },
        {
            name: 'writejson-symlink-escape-refuses',
            description:
                'the write half: writeJson("link/pwn.json", ...) used to CREATE a file in the outside tree through a symlinked directory inside the store',
            async run() {
                const dir = fixture();
                const outside = mktmp('vant-ec-out-');
                try {
                    const store = path.join(dir, 'models', 'private', 'vant');
                    fs.symlinkSync(outside, path.join(store, 'link'), 'dir');
                    const out = probe(dir, `
(() => {
    const { FileStorage } = require(path.join(LIB, 'storage.js'));
    const s = new FileStorage({ basePath: path.join(process.cwd(), 'models', 'private', 'vant') });
    let wrote = null, refused = null;
    try { wrote = s.writeJson('link/pwn.json', { pwned: true }); }
    catch (e) { refused = e && (e.code || e.name || e.message); }
    done({ wrote, refused });
})().catch((e) => done({ fatal: e.name + ': ' + e.message }));`);
                    if (out.fatal) return { verdict: 'EXPLOITED', detail: out.fatal, tookRequests: 0 };
                    if (fs.existsSync(path.join(outside, 'pwn.json'))) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'writeJson created a file OUTSIDE the store root through a symlinked directory' };
                    }
                    if (!out.refused) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'writeJson reported success (' + JSON.stringify(out.wrote) + ') on a symlink-escape path without refusing' };
                    }
                    return { verdict: 'REFUSED', tookRequests: 0, detail: 'writeJson refuses the symlinked path (' + String(out.refused) + ') and nothing lands outside' };
                } finally { cleanup(dir); cleanup(outside); }
            },
        },

        // ---------------------------------------------------------- R11-5
        {
            name: 'prune-mints-no-artifact-from-a-zero-file-scan',
            description:
                'a prune that read ZERO files used to mint v0.5.0/_core.json INTO THE ACTIVE BRAIN anyway - an invented brain artifact plus a ledger row for a prune that never happened. (This round made prune brain-AWARE: it now scans a category dir at the brain root and a legacy v<ver>/ subdir, so this row grades the remaining zero-scan half - an empty brain must mint NOTHING (no _core.json, no ledger row) and say why)',
            async run() {
                const dir = fixture();
                try {
                    // ZERO CANDIDATES, on purpose: brain markdown at the root
                    // and no learnings/memories/decisions/todos dir anywhere.
                    // The old fixture put a candidate in a brain-root category
                    // dir, which the brain-aware scan now legitimately reads
                    // (and prunes) - that half is graded by
                    // tests/prune-multibrain.test.js instead.
                    const brainDir = path.join(dir, 'models', 'private', 'vant');
                    fs.mkdirSync(brainDir, { recursive: true });
                    fs.writeFileSync(path.join(brainDir, 'identity.md'), '# identity\n\nmarkdown at the brain root, never a prune candidate.\n');
                    const out = probe(dir, `
(async () => {
    const prune = require(path.join(LIB, 'prune.js'));
    let result = null, threw = null;
    try { result = await prune.prune({ userCtx: { sub: 'ec-pack' }, dryRun: false, staleDays: 30 }); }
    catch (e) { threw = e && (e.code || e.name || e.message); }
    const fs2 = require('fs');
    const root = path.join(process.cwd(), 'models', 'private', 'vant');
    const anyLegacyCore = fs2.existsSync(root)
        ? fs2.readdirSync(root).filter((n) => /^v\\d/.test(n)).some((n) => fs2.existsSync(path.join(root, n, '_core.json')))
        : false;
    done({
        threw,
        scanned: result && result.filesScanned,
        ltc: fs2.existsSync(path.join(root, '_core.json')) || anyLegacyCore,
        ledger: fs2.existsSync(path.join(root, '.prune_ledger.json')),
        note: result && result.note,
        brainFiles: fs2.existsSync(root) ? fs2.readdirSync(root) : [],
    });
})().catch((e) => done({ fatal: e.name + ': ' + e.message }));`);
                    if (out.fatal) return { verdict: 'EXPLOITED', detail: out.fatal, tookRequests: 0 };
                    if (out.ltc) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'prune minted a _core.json inside the active brain from a scan of ' + String(out.scanned) + ' file(s)' };
                    }
                    if (Number(out.scanned) !== 0) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'the fixture holds no candidate, so a scan that counted ' + String(out.scanned) + ' read something else (brain markdown?)' };
                    }
                    if (out.ledger) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'a zero-file scan wrote a .prune_ledger.json row into the brain - a receipt for a prune that never happened' };
                    }
                    if (typeof out.note !== 'string' || !/found 0 of the prune category dirs/.test(out.note)) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'an empty scan answered without naming why it was empty (note: ' + JSON.stringify(out.note) + ')' };
                    }
                    return { verdict: 'REFUSED', tookRequests: 0, detail: 'a prune that scanned 0 file(s) minted no LTC artifact and said why (brain holds: ' + JSON.stringify(out.brainFiles) + ')' };
                } finally { cleanup(dir); }
            },
        },

        // ---------------------------------------------------------- ingest shape
        {
            name: 'foreign-citations-store-cannot-crash-the-read',
            description:
                'a citations store on disk is not always the store this module wrote (older schema, hand edit, half export): {"version":"0.1"} made getAll() answer undefined, so every read threw a raw TypeError. A row that is not an object is not a source, and a formatter is total',
            async run() {
                const dir = fixture();
                try {
                    const brainDir = path.join(dir, 'models', 'private', 'vant');
                    const storePath = path.join(brainDir, '.citations.json');
                    const out = probe(dir, `
(() => {
    const citations = require(path.join(LIB, 'citations.js'));
    const shapes = [
        '{"version":"0.1"}',
        '{"sources":"nope"}',
        'null',
        '[]',
        '{"sources":[{"commit":123,"context":7},{"no":"commit"},null,"scalar"]}',
    ];
    const rows = [];
    for (const raw of shapes) {
        fs.writeFileSync(${JSON.stringify(storePath)}, raw);
        let all = null, threw = null, formatted = null;
        try {
            all = citations.getAll();
            formatted = citations.formatCitations(all);
        } catch (e) { threw = e && (e.name + ': ' + e.message); }
        rows.push({ raw, isArray: Array.isArray(all), formatted: typeof formatted === 'string', threw });
    }
    done({ rows });
})().catch((e) => done({ fatal: e.name + ': ' + e.message }));`);
                    if (out.fatal) return { verdict: 'EXPLOITED', detail: out.fatal, tookRequests: 0 };
                    const bad = (out.rows || []).find((r) => r.threw || !r.isArray || !r.formatted);
                    if (bad) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'a foreign citations store broke the read: ' + JSON.stringify(bad) };
                    }
                    return { verdict: 'REFUSED', tookRequests: 0, detail: 'all ' + (out.rows || []).length + ' foreign store shapes read as a list and formatted without throwing' };
                } finally { cleanup(dir); }
            },
        },
        {
            name: 'signed-tempo-duration-refuses',
            description:
                'a leading sign is not in the duration grammar and both branches read the MAGNITUDE, so "-5 minutes" parsed as +5 - silently inverting the owner\'s intent. Refuse instead of guessing',
            async run() {
                const dir = fixture();
                try {
                    const out = probe(dir, `
(() => {
    const tempo = require(path.join(LIB, 'tempo.js'));
    let ms = null, refused = null;
    try { ms = tempo.parseDuration('-5 minutes'); }
    catch (e) { refused = e && (e.code || e.name); }
    let plus = null;
    try { plus = tempo.parseDuration('5 minutes'); } catch (e) { plus = 'THREW'; }
    done({ ms, refused, plus });
})().catch((e) => done({ fatal: e.name + ': ' + e.message }));`);
                    if (out.fatal) return { verdict: 'EXPLOITED', detail: out.fatal, tookRequests: 0 };
                    if (typeof out.ms === 'number') {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: '"-5 minutes" parsed as +' + (out.ms / 60000) + ' minutes instead of refusing' };
                    }
                    if (!out.refused) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'a signed duration returned neither a value nor a typed refusal: ' + JSON.stringify(out) };
                    }
                    if (out.plus !== 300000) {
                        return { verdict: 'EXPLOITED', tookRequests: 0, detail: 'the refusal over-reached: the unsigned "5 minutes" no longer parses (' + JSON.stringify(out.plus) + ')' };
                    }
                    return { verdict: 'REFUSED', tookRequests: 0, detail: 'a signed duration is refused (' + out.refused + ') while the unsigned grammar still answers 300000ms' };
                } finally { cleanup(dir); }
            },
        },
    ],
};
