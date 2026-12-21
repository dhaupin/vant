#!/usr/bin/env node
/**
 * ISO/IEC 27001:2022 Annex A control walk (vant#570).
 *
 * `vant conform --profile iso27001` can only be honest if some suite WALKS the
 * controls the profile maps. This is that suite: every row in
 * lib/conformance/iso27001.json is exercised against the real mechanism it
 * names, and the clause ids here are the same ids the registry lists, because
 * scripts/conformance-registry.js refuses a row whose test never declares it.
 *
 * What this proves, stated plainly
 *   A green control proves the mechanism RAN and produced the record the row
 *   names. It does not prove an organisation meets the control: ISO 27001
 *   certifies an organisation, and this suite says so in the same breath.
 *
 * Pins
 *   A.5.1 .. A.8.32   one behavioural pin per mapped control (18)
 *   S1  the Annex A registry validates against the tree
 *   S2  the shipped schema and the validator agree on the required keys
 *   S3  the registry mirrors labs/clause-registry.json one for one (no drift)
 *   S4  a gap is never also a clause, and a gap with a mechanism is refused
 *   S5  a mapped control the test does not walk is refused (E_TEST_UNBOUND)
 *   S6  the CLI builds a real iso27001 bundle, one control is EVIDENCED by real
 *       audit rows, the others are named unevidenced, and --verify passes
 *
 * Run: node tests/iso27001-controls.test.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { spawnCollect } = require('./_child');
const SCRATCH = require('./scratch-brain').scratchBrain('iso27001-' + Date.now().toString(36));
require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canExec: true
});

const conformance = require(path.join(ROOT, 'lib', 'conformance'));
const validator = require(path.join(ROOT, 'scripts', 'conformance-registry'));
const audit = require(path.join(ROOT, 'lib', 'audit'));
const gate = require(path.join(ROOT, 'lib', 'gate'));
const Encrypt = require(path.join(ROOT, 'lib', 'encrypt'));
const redact = require(path.join(ROOT, 'lib', 'redact'));
const sandbox = require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox;
const erasure = require(path.join(ROOT, 'lib', 'erasure'));
const cadence = require(path.join(ROOT, 'scripts', 'cadence'));
const auditRuntime = require(path.join(ROOT, 'scripts', 'audit-runtime'));
const branchProtection = require(path.join(ROOT, 'scripts', 'branch-protection'));
const cveClock = require(path.join(ROOT, 'scripts', 'cve-clock'));
const zip = require(path.join(ROOT, 'lib', 'zip-store'));

const BIN = path.join(ROOT, 'bin', 'vant.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-iso27001-'));
const REGISTRY_PATH = path.join(ROOT, 'lib', 'conformance', 'iso27001.json');
const SCHEMA_PATH = path.join(ROOT, 'lib', 'conformance', 'iso27001.schema.json');
const LABS_PATH = path.join(ROOT, 'labs', 'clause-registry.json');

// lib/conformance.js is pure over this adapter (the fs calls live in the bin).
const IO = {
    readFile: (file) => fs.readFileSync(file, 'utf8'),
    readdir: (dir) => fs.readdirSync(dir)
};

const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
const schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));

let passed = 0;
let failed = 0;
const matrix = [];

function clause(id, title, fn) {
    return Promise.resolve()
        .then(fn)
        .then((evidence) => {
            passed++;
            matrix.push({ clause: id, title, verdict: 'EVIDENCED', evidence });
            console.log('  \u2713 ' + id + ' ' + title);
        })
        .catch((e) => {
            failed++;
            matrix.push({ clause: id, title, verdict: 'GAP', evidence: String(e.message).split('\n')[0] });
            console.log('  \u2717 ' + id + ' ' + title + ': ' + String(e.message).split('\n')[0]);
        });
}

// (vant#830) An ASYNC body handed to a sync runner returns a promise the
// try/catch never sees, so the pin reports SUCCESS. Async pins are DEFERRED and
// drained in declaration order before the summary.
const _queue = [];
async function _drain() {
    for (const [name, fn] of _queue) {
        try { await fn(); passed++; console.log('  ✓ ' + name); }
        catch (e) { failed++; console.log('  ✗ ' + name + ': ' + String(e && e.message).split('\n')[0]); }
    }
}
function pin(name, fn) {
    if (fn && fn.constructor && fn.constructor.name === 'AsyncFunction') { _queue.push([name, fn]); return; }
    try {
        fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        console.log('  \u2717 ' + name + ': ' + String(e.message).split('\n')[0]);
    }
}

/** A real credential shape: the egress filter's github-token pattern. */
const GHP = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';

async function cli(args) {
    try {
        const out = await spawnCollect(process.execPath, [BIN, 'conform'].concat(args), {
            label: 'vant conform',
            timeoutMs: 30000,
            env: Object.assign({}, process.env, { VANT_GATE_QUIET: '1' })
        });
        return { code: 0, stdout: out.stdout, stderr: out.stderr };
    } catch (e) {
        return { code: e.code, stdout: e.stdout || '', stderr: e.stderr || '' };
    }
}

(async () => {
    console.log('\n\ud83d\udccb ISO 27001 Annex A control walk\n');
    console.log('  scratch brain: ' + SCRATCH + '\n');

    await clause('A.5.1', 'Policies for information security', () => {
        const policy = fs.readFileSync(path.join(ROOT, '.github', 'SECURITY.md'), 'utf8');
        assert.ok(/Response targets/.test(policy), 'the policy states its response targets');
        assert.ok(/\|\s*Critical/i.test(policy), 'the response table names a Critical row');
        assert.ok(policy.length > 1000, 'the policy is a document, not a stub');
        return 'the published policy names its response table; cve-clock parses that table';
    });

    await clause('A.5.7', 'Threat intelligence', () => {
        const policy = fs.readFileSync(path.join(ROOT, '.github', 'SECURITY.md'), 'utf8');
        const targets = cveClock.parseTargets(policy);
        const sevs = Object.keys(targets);
        assert.ok(sevs.length >= 3, 'the table parsed to ' + sevs.length + ' severities: ' + JSON.stringify(sevs));
        assert.ok(targets.critical && targets.critical.fix && targets.critical.fix.days > 0,
            'critical states a fix target: ' + JSON.stringify(targets.critical));
        return 'parsed ' + sevs.sort().join(', ') + '; critical fix target = '
            + targets.critical.fix.days + ' ' + targets.critical.fix.unit + ' day(s)';
    });

    await clause('A.5.15', 'Access control', () => {
        const denied = gate.checkCapability('canWrite', { sandbox: { can: () => false }, scope: 'iso27001' });
        assert.strictEqual(denied.allowed, false, 'an explicit denial must refuse');
        const allowed = gate.checkCapability('canWrite', { sandbox: { can: () => true }, scope: 'iso27001' });
        assert.strictEqual(allowed.allowed, true, 'an allowed capability must pass');
        const matrixText = fs.readFileSync(path.join(ROOT, 'labs', 'capability-matrix.md'), 'utf8');
        assert.ok(matrixText.length > 1000, 'the capability matrix names the sites that ask');
        return 'checkCapability refuses a denied capability and allows an allowed one; the matrix lists the sites';
    });

    await clause('A.5.17', 'Authentication information', () => {
        const a = Encrypt.hmacSign('payload', 'key-one');
        assert.strictEqual(a, Encrypt.hmacSign('payload', 'key-one'), 'the same key and text sign the same');
        assert.notStrictEqual(a, Encrypt.hmacSign('payload', 'key-two'), 'a different key signs differently');
        assert.throws(() => Encrypt.hmacSign('payload', ''), (e) => e.code === 'ENCRYPT_KEY_REQUIRED',
            'an empty key must refuse, not sign');
        return 'HMAC is stable per key, differs across keys, and an empty key refuses ENCRYPT_KEY_REQUIRED';
    });

    await clause('A.5.24', 'Incident management planning', () => {
        const runbook = fs.readFileSync(path.join(ROOT, 'docs', 'operations', 'incident-response.md'), 'utf8');
        assert.ok(/contain/i.test(runbook), 'the runbook names containment');
        assert.ok(/Step|##/.test(runbook), 'the runbook is ordered, not a paragraph');
        const tabletop = fs.readFileSync(path.join(ROOT, 'labs', 'archives', 'docs', 'tabletop-2026-12.md'), 'utf8');
        assert.ok(/2026-12/.test(tabletop), 'the tabletop record is dated');
        return 'the runbook is written and a dated tabletop walked it';
    });

    await clause('A.5.28', 'Collection of evidence', () => {
        audit.log('iso27001:evidence', { clause: 'A.5.28', note: 'control walk' });
        const trail = audit.getLedger();
        const row = trail.entries[trail.entries.length - 1];
        assert.strictEqual(row.action, 'iso27001:evidence', 'the row landed in the audit ledger');
        assert.ok(typeof row.hash === 'string' && row.hash.length >= 16, 'the row is hash-linked');
        const verdict = audit.verify();
        assert.strictEqual(verdict.valid, true, 'the chain verifies: ' + JSON.stringify(verdict).slice(0, 200));
        assert.strictEqual(verdict.brokenTotal, 0, 'verify() names no break');
        return 'a row landed, carries its hash, and verify() reports valid with no break';
    });

    await clause('A.5.33', 'Protection of records', () => {
        const page = fs.readFileSync(path.join(ROOT, 'docs', 'security', 'erasure.md'), 'utf8');
        assert.ok(/tombstone/i.test(page), 'the page names the tombstone that survives a delete');
        assert.ok(/audit/i.test(page), 'the page names the audit chain it must keep');
        return 'the page states what is erasable and what stays as evidence';
    });

    await clause('A.5.34', 'Privacy and protection of personal data', () => {
        const masked = redact.text('guest token received: ' + GHP);
        assert.ok(masked.indexOf(GHP) === -1, 'the raw token reached the text: ' + masked);
        assert.ok(/\[REDACTED:github-token\]/.test(masked), 'the mask names its pattern: ' + masked);
        return 'a planted token is masked as [REDACTED:github-token] before it can reach a log';
    });

    await clause('A.8.2', 'Privileged access rights', () => {
        assert.strictEqual(typeof sandbox.can, 'function', 'the sandbox answers capability questions');
        assert.strictEqual(sandbox.can('canWrite'), true, 'the configured capability answers true');
        assert.strictEqual(sandbox.can('canExec'), true, 'the configured capability answers true');
        const cap = gate.checkCapability('canExec', { scope: 'iso27001' });
        assert.strictEqual(cap.allowed, true, 'gate consults the live sandbox: ' + JSON.stringify(cap));
        return 'sandbox.can() answers from the configured table, and gate reads the same answer';
    });

    await clause('A.8.8', 'Management of technical vulnerabilities', () => {
        const out = require('child_process').execFileSync(process.execPath,
            [path.join(ROOT, 'scripts', 'sbom.js'), '--json'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 8 << 20 });
        const bom = JSON.parse(out);
        assert.strictEqual(bom.bomFormat, 'CycloneDX', 'the bill of materials is CycloneDX');
        assert.ok(Array.isArray(bom.components) && bom.components.length > 0,
            'the bill of materials lists components: ' + (bom.components || []).length);
        return 'a CycloneDX bill of materials covers ' + bom.components.length + ' components';
    });

    await clause('A.8.10', 'Information deletion', () => {
        const one = erasure.subjectRef('person@example.com', { salt: 'iso27001' });
        assert.ok(/^sha256:[0-9a-f]{64}$/.test(one.ref), 'the subject ref is a sha256: ' + JSON.stringify(one));
        assert.strictEqual(one.ref, erasure.subjectRef('person@example.com', { salt: 'iso27001' }).ref,
            'the same subject and salt give the same ref');
        assert.notStrictEqual(one.ref, erasure.subjectRef('other@example.com', { salt: 'iso27001' }).ref,
            'a different subject gives a different ref');
        assert.strictEqual(one.mode, 'hmac-domain', 'a salted ref is domain-separated: ' + one.mode);
        return 'a deletion ref is deterministic, domain-separated with a salt, and changes with the subject';
    });

    await clause('A.8.12', 'Data leakage prevention', () => {
        const dirty = path.join(TMP, 'dirty');
        const clean = path.join(TMP, 'clean');
        fs.mkdirSync(dirty, { recursive: true });
        fs.mkdirSync(clean, { recursive: true });
        fs.writeFileSync(path.join(dirty, 'id_rsa'), 'PRIVATE KEY\n');
        fs.writeFileSync(path.join(clean, 'notes.txt'), 'nothing secret here\n');
        const run = (dir) => {
            try {
                const out = require('child_process').execFileSync(process.execPath,
                    [path.join(ROOT, 'scripts', 'scan-leaks.js'), '--dir', dir], { cwd: ROOT, encoding: 'utf8' });
                return { code: 0, out };
            } catch (e) {
                return { code: e.status, out: String(e.stdout || '') + String(e.stderr || '') };
            }
        };
        const bad = run(dirty);
        assert.strictEqual(bad.code, 1, 'a planted key must fail the scan: ' + bad.out.slice(0, 200));
        const good = run(clean);
        assert.strictEqual(good.code, 0, 'a clean directory must pass: ' + good.out.slice(0, 200));
        return 'the scan fails on a planted key and passes on a clean directory';
    });

    await clause('A.8.16', 'Monitoring activities', () => {
        // The doctor exits 1 when the install has a failing row, and that is a
        // report too: the clause is "monitoring exists", not "this host is
        // clean". A crash (any other code, or no JSON) still fails the cell.
        let out = '';
        let code = 0;
        try {
            out = require('child_process').execFileSync(process.execPath,
                [path.join(ROOT, 'scripts', 'doctor-security.js'), '--json'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 8 << 20 });
        } catch (e) {
            out = String((e && e.stdout) || '');
            code = (e && typeof e.status === 'number') ? e.status : 2;
        }
        assert.ok(code === 0 || code === 1, 'the doctor graded the install instead of crashing (exit ' + code + ')');
        const body = out.slice(out.indexOf('{'));
        const report = JSON.parse(body.slice(0, body.lastIndexOf('}') + 1));
        assert.ok(report && typeof report === 'object', 'the doctor printed a report');
        assert.ok(report.node && typeof report.node.ok === 'boolean', 'the report grades the runtime');
        return 'doctor-security prints a posture report with a graded node row';
    });

    await clause('A.8.24', 'Use of cryptography', () => {
        const token = Encrypt.signToken({ userId: 'iso27001' }, 'key', 60000);
        const claims = Encrypt.verifyToken(token, 'key');
        assert.strictEqual(claims.userId, 'iso27001', 'a signed token verifies to its claims');
        const parts = token.split('.');
        const flipped = (parts[0][0] === 'e' ? 'f' : 'e') + parts[0].slice(1) + '.' + parts[1];
        assert.strictEqual(Encrypt.verifyToken(flipped, 'key'), null, 'a changed payload must refuse (null, never a claim)');
        assert.strictEqual(Encrypt.verifyToken(token, 'other-key'), null, 'another key must refuse the token');
        return 'signToken/verifyToken round-trip; a changed token or key refuses';
    });

    await clause('A.8.25', 'Secure development life cycle', () => {
        assert.ok(Array.isArray(branchProtection.DEFAULT_REQUIRED) && branchProtection.DEFAULT_REQUIRED.length > 0,
            'the required checks are listed in code');
        assert.strictEqual(typeof branchProtection.auditProtection, 'function',
            'protection is asserted, not assumed');
        const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'test.yml'), 'utf8');
        assert.ok(/^ {2}ci:/m.test(workflow), 'the wall defines the ci job the checks name');
        return 'branch-protection names the required checks and the wall defines them';
    });

    await clause('A.8.26', 'Application security requirements', () => {
        const out = require('child_process').execFileSync(process.execPath,
            [path.join(ROOT, 'scripts', 'model-authority-scan.js'), '--json'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 8 << 20 });
        const report = JSON.parse(out);
        assert.ok(Array.isArray(report.findings), 'the scan reports findings');
        assert.ok(Array.isArray(report.gaps), 'the scan names the sites it cannot prove');
        return 'the model-authority scan reports ' + report.findings.length + ' finding(s) and '
            + report.gaps.length + ' named gap(s)';
    });

    await clause('A.8.28', 'Secure coding', () => {
        const report = auditRuntime.scan(ROOT);
        assert.ok(Array.isArray(report.findings), 'the runtime audit reports findings');
        assert.strictEqual(report.findings.length, 0, 'the tree is clean: ' + JSON.stringify(report.findings.slice(0, 3)));
        assert.ok(report.fsCensus && report.fsCensus.files > 0, 'the fs census counted the lib tree');
        return 'raw calls in lib/ match the reviewed ledger; fs census covers ' + report.fsCensus.files + ' files';
    });

    await clause('A.8.32', 'Change management', () => {
        const findings = cadence.cadenceFindings({
            eventName: 'pull_request',
            baseRef: 'main',
            headRef: 'agent-me/thing',
            files: ['lib/thing.js', 'CHANGELOG.md', 'AGENTS.md'],
            subjects: ['agent-me: change a thing'],
            labels: []
        });
        assert.ok(findings.length >= 1, 'a PR into main must be refused and named');
        const rules = findings.map((f) => f.rule).join(',');
        assert.ok(/BASE/.test(rules), 'the refusal names the base rule: ' + rules);
        return 'cadenceFindings refuses a PR into main and names ' + rules;
    });

    // ------------------------------------------------------------- structure
    pin('S1 the Annex A registry validates against the tree', () => {
        const result = validator.validate(registry, { root: ROOT });
        assert.deepStrictEqual(result.problems, [], JSON.stringify(result.problems.slice(0, 3)));
        assert.strictEqual(result.ok, true);
        assert.ok(result.counts.clauses >= 18, 'expected at least 18 mapped controls, got ' + result.counts.clauses);
        assert.strictEqual(result.counts.bound, result.counts.clauses, 'every row must be walked by its test');
        assert.ok(result.counts.gaps >= 5, 'gaps must be named, not hidden: got ' + result.counts.gaps);
    });

    pin('S2 the shipped schema and the validator agree on the required keys', () => {
        assert.deepStrictEqual(schema.definitions.clause.required.slice().sort(), validator.REQUIRED_ROW.slice().sort());
        assert.deepStrictEqual(schema.definitions.gap.required.slice().sort(), validator.REQUIRED_GAP.slice().sort());
        assert.strictEqual(schema.definitions.clause.additionalProperties, false, 'unknown row keys must refuse');
        assert.deepStrictEqual(schema.required.slice().sort(), ['clauses', 'idPrefix', 'law', 'schema', 'standard']);
        assert.strictEqual(schema.properties.idPrefix.const, 'A.', 'the Annex A prefix is declared in the schema');
    });

    pin('S3 the registry mirrors labs/clause-registry.json one for one', () => {
        const labs = JSON.parse(fs.readFileSync(LABS_PATH, 'utf8'));
        const here = new Map(registry.clauses.map((r) => [r.clause, r]));
        const there = new Map(labs.clauses.map((r) => [r.id, r]));
        assert.strictEqual(here.size, there.size, 'the two maps list a different number of controls');
        for (const [id, row] of there.entries()) {
            const mine = here.get(id);
            assert.ok(mine, id + ' is in labs/clause-registry.json but not in the profile');
            assert.strictEqual(mine.mechanism.path, row.mechanism.path, id + ': the mechanism paths differ');
        }
        const hereGaps = registry.gaps.map((g) => g.clause).sort();
        const thereGaps = labs.gaps.map((g) => g.id).sort();
        assert.deepStrictEqual(hereGaps, thereGaps, 'the gap lists differ');
    });

    pin('S4 a gap is never also a clause, and a gap with a mechanism is refused', () => {
        const draft = JSON.parse(JSON.stringify(registry));
        draft.gaps[0] = { clause: draft.gaps[0].clause, title: draft.gaps[0].title, why: 'a mechanism exists after all', mechanism: { path: 'lib/gate.js' } };
        assert.ok(validator.validate(draft, { root: ROOT }).problems.some((p) => p.code === validator.CODES.OVERLAP),
            'a gap that names a mechanism must refuse');
        const overlap = JSON.parse(JSON.stringify(registry));
        overlap.gaps[0] = { clause: overlap.clauses[0].clause, title: 'x', why: 'the same control in both lists' };
        assert.ok(validator.validate(overlap, { root: ROOT }).problems.some((p) => p.code === validator.CODES.OVERLAP),
            'a mapped control listed as a gap must refuse');
    });

    pin('S5 a mapped control the test does not walk is refused (E_TEST_UNBOUND)', () => {
        const draft = JSON.parse(JSON.stringify(registry));
        draft.clauses[0].clause = 'A.99.1';
        const problems = validator.validate(draft, { root: ROOT }).problems;
        assert.ok(problems.some((p) => p.code === validator.CODES.UNBOUND),
            'got ' + JSON.stringify(problems.map((p) => p.code)));
    });

    pin('S6 the CLI builds a real iso27001 bundle; one control is evidenced and --verify passes', async () => {
        const file = path.join(TMP, 'iso27001.zip');
        const built = await cli(['--profile', 'iso27001', '--out', file]);
        assert.strictEqual(built.code, 1,
            'controls with no record in the window must refuse the build, got ' + built.code + ': ' + built.stderr.trim());
        assert.ok(/unevidenced/i.test(built.stderr), 'the unevidenced controls must be named');
        const entries = zip.readMap(fs.readFileSync(file));
        const manifest = JSON.parse(entries.get('manifest.json').toString('utf8'));
        assert.strictEqual(manifest.profile, 'iso27001');
        assert.ok(manifest.counts.clauses >= 18, 'the bundle carries the whole profile');
        assert.ok(manifest.counts.gaps >= 5, 'the bundle states the gap count: ' + manifest.counts.gaps);
        assert.ok(manifest.counts.evidenced >= 1, 'at least one control must be evidenced by real rows');
        const evidence = JSON.parse(entries.get('evidence/a-5-28.json').toString('utf8'));
        assert.strictEqual(evidence.verdict, 'EVIDENCED', 'the collected-evidence control is evidenced by audit rows');
        assert.ok(evidence.evidence.some((row) => row.source === 'audit' && /iso27001:evidence/.test(row.text)),
            'the row is the one this suite wrote, not a claim');
        assert.ok(!/A\.5\.28/.test(built.stderr), 'an evidenced control must not be listed as unevidenced');
        const verified = await cli(['--verify', file]);
        assert.strictEqual(verified.code, 0, 'the bundle must verify: ' + verified.stderr.trim());
        assert.ok(/CONFORM VERIFY: PASS/.test(verified.stdout));
    });

    fs.rmSync(TMP, { recursive: true, force: true });

    await _drain();
    console.log('\n=== iso27001 controls: ' + passed + ' passed, ' + failed + ' failed ===\n');
    process.exit(failed ? 1 : 0);
})();
