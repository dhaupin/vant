#!/usr/bin/env node
/**
 * The dev-chain pins for `scripts/audit-deps.js --dev` (vant#540).
 *
 * `.github/workflows/test.yml` ran `npm audit --omit=dev --audit-level=high`:
 * right posture for what SHIPS, wrong posture for what BUILDS it. A compromised
 * build tool runs with repo credentials and rewrites the artifact, and it was
 * the one surface nobody audited.
 *
 * Each case copies the REAL script into a throwaway tree and feeds it an
 * `npm audit --json` report as a file, so the shipped classification logic is
 * what gets graded — no npm, no registry, no sockets for the audit lane. The
 * provenance lane gets a local HTTP server instead of the public registry.
 *
 * Pins:
 *   D1 a dev-only advisory (every node `dev: true` in the lock) is REPORTED
 *   D2 the same tree is CLEAN by default and a VERDICT under --strict
 *   D3 an advisory on a shipped package is never counted as a dev row
 *   D4 an empty node list fails closed as SHIPPED (never a silent dev pass)
 *   D5 an unreadable audit report is a tool fault (exit 2), not a clean bill
 *   D6 --provenance-from prints the provenance of only the ADDED dev dep
 *   D7 a registry that answers 404 says UNAVAILABLE and still exits 0
 */

'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'scripts', 'audit-deps.js'), 'utf8');

const results = { passed: 0, failed: 0 };
const ok = (cond, error) => (cond ? true : { success: false, error });
function test(name, fn) {
    try {
        const r = fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

async function testAsync(name, fn) {
    try {
        const r = await fn();
        if (r === true || (r && r.success)) { results.passed++; console.log(`  ✓ ${name}`); }
        else { results.failed++; console.log(`  ✗ ${name}: ${(r && r.error) || 'assertion failed'}`); }
    } catch (e) {
        results.failed++;
        console.log(`  ✗ ${name}: ${e.message}`);
    }
}

const trees = [];
/**
 * A throwaway tree around the real script. `dev: true` marks a build-chain
 * package in the lock, exactly how npm writes it.
 */
function tree({ dev = {}, prod = {}, lockDev = [], lockProd = [], audit = {} } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'depstruct-dev-'));
    trees.push(dir);
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'scripts', 'audit-deps.js'), SRC);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: 'fixture', dependencies: prod, devDependencies: dev,
    }, null, 2));
    const packages = { '': { name: 'fixture', version: '1.0.0' } };
    for (const name of lockDev) packages[`node_modules/${name}`] = { version: '1.0.0', dev: true };
    for (const name of lockProd) packages[`node_modules/${name}`] = { version: '1.0.0' };
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }, null, 2));
    fs.writeFileSync(path.join(dir, 'audit.json'), JSON.stringify(audit, null, 2));
    return dir;
}

/** npm 7+ report shape, one vulnerability entry. */
function vuln({ name, severity = 'high', nodes = [`node_modules/${name}`], title = 'a real advisory', direct = false }) {
    return {
        auditReportVersion: 2,
        vulnerabilities: {
            [name]: {
                name, severity, isDirect: direct, nodes, range: '<9.9.9',
                via: [{ source: 1, name, dependency: name, title, url: `https://github.com/advisories/${name}`, severity, range: '<9.9.9' }],
                effects: [], fixAvailable: { name, version: '9.9.9', isSemVerMajor: true },
            },
        },
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total: 1 } },
    };
}

/**
 * Async runner for the provenance cases: the local registry lives in THIS
 * process, so a spawnSync child would block the event loop that must answer it.
 */
function runAsync(dir, args, env = {}) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(dir, 'scripts', 'audit-deps.js'), ...args], {
            cwd: dir, env: { ...process.env, VANT_BRAIN: '', ...env },
        });
        let text = '';
        child.stdout.on('data', (c) => { text += c; });
        child.stderr.on('data', (c) => { text += c; });
        child.on('close', (status) => resolve({ status, text }));
    });
}

function run(dir, args, env = {}) {
    const out = spawnSync(process.execPath, [path.join(dir, 'scripts', 'audit-deps.js'), ...args], {
        cwd: dir, encoding: 'utf8', env: { ...process.env, VANT_BRAIN: '', ...env }, timeout: 30000,
    });
    return { status: out.status, text: String(out.stdout || '') + String(out.stderr || ''), json: (() => {
        const s = String(out.stdout || '').indexOf('{');
        if (s === -1) return null;
        try { return JSON.parse(String(out.stdout).slice(s)); } catch { return null; }
    })() };
}

console.log('\n--- the build chain is audited, and reported ---');

test('D1 a dev-only advisory is reported as a dev row', () => {
    const dir = tree({ dev: { esbuild: '^0.19.0' }, lockDev: ['esbuild'], audit: vuln({ name: 'esbuild', direct: true }) });
    const r = run(dir, ['--dev', '--audit-file', 'audit.json', '--json']);
    const rows = (r.json && r.json.findings || []).filter((f) => f.id === 'dev:advisory');
    return ok(r.status === 0
        && r.json && r.json.version === 'depstruct-dev/1'
        && r.json.counts.dev === 1 && r.json.counts.devAtFloor === 1 && r.json.counts.shipped === 0
        && rows.length === 1 && rows[0].level === 'warn' && /esbuild/.test(rows[0].message) && /high/.test(rows[0].message),
    `expected one reported dev:advisory (exit 0), got ${r.status} ${JSON.stringify(r.json && r.json.counts)} ${JSON.stringify(rows)}`);
});

test('D2 the same tree is a verdict under --strict, and honest about it', () => {
    const dir = tree({ dev: { esbuild: '^0.19.0' }, lockDev: ['esbuild'], audit: vuln({ name: 'esbuild' }) });
    const strict = run(dir, ['--dev', '--audit-file', 'audit.json', '--strict', '--json']);
    const lax = run(dir, ['--dev', '--audit-file', 'audit.json', '--json']);
    const rows = (strict.json && strict.json.findings || []).filter((f) => f.id === 'dev:advisory');
    return ok(strict.status === 1 && lax.status === 0 && rows.length === 1 && rows[0].level === 'fail' && strict.json.strict === true,
        `strict must exit 1 with a fail-level row and the default must exit 0 (strict=${strict.status} lax=${lax.status} rows=${JSON.stringify(rows)})`);
});

test('D3 a shipped advisory is never counted as a dev row', () => {
    const dir = tree({ prod: { yaml: '^2.8.0' }, lockProd: ['yaml'], audit: vuln({ name: 'yaml', severity: 'critical' }) });
    const r = run(dir, ['--dev', '--audit-file', 'audit.json', '--strict', '--json']);
    const dev = (r.json && r.json.findings || []).filter((f) => f.id === 'dev:advisory');
    const shipped = (r.json && r.json.findings || []).filter((f) => f.id === 'shipped:advisory');
    return ok(r.status === 0 && dev.length === 0 && shipped.length === 1 && r.json.counts.dev === 0,
        `a shipped advisory must not fail the dev lane: exit=${r.status} dev=${dev.length} shipped=${shipped.length}`);
});

test('D4 an empty node list fails closed as shipped, never a silent dev pass', () => {
    const dir = tree({ dev: { esbuild: '^0.19.0' }, lockDev: ['esbuild'], audit: vuln({ name: 'esbuild', nodes: [] }) });
    const r = run(dir, ['--dev', '--audit-file', 'audit.json', '--json']);
    const dev = (r.json && r.json.findings || []).filter((f) => f.id === 'dev:advisory');
    const shipped = (r.json && r.json.findings || []).filter((f) => f.id === 'shipped:advisory');
    return ok(dev.length === 0 && shipped.length === 1,
        `an unnamed node list must classify as shipped: dev=${dev.length} shipped=${shipped.length}`);
});

test('D5 an unreadable audit report is a tool fault, not a clean bill', () => {
    const dir = tree({ dev: { esbuild: '^0.19.0' }, lockDev: ['esbuild'] });
    fs.writeFileSync(path.join(dir, 'audit.json'), 'not json at all');
    const r = run(dir, ['--dev', '--audit-file', 'audit.json']);
    return ok(r.status === 2 && /NOT audited/.test(r.text) && /tool fault/.test(r.text),
        `expected exit 2 naming a tool fault, got ${r.status}: ${r.text.slice(0, 200)}`);
});

test('D8 CI runs the strict dev-chain verdict and the live lock is past both advisory ranges', () => {
    const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'test.yml'), 'utf8');
    const at = yml.search(/^ {2}audit-dev:/m);
    const rest = at === -1 ? '' : yml.slice(at);
    const next = rest.slice(1).search(/^ {2}[a-z0-9-]+:/m);
    const job = next === -1 ? rest : rest.slice(0, next + 1);
    const strictRun = /npm run audit:dev:strict|audit-deps\.js --dev[^\n]*--strict/.test(job);
    const nonStrictRun = /run:\s*(?:node scripts\/audit-deps\.js --dev|npm run audit:dev)\s*$/m.test(job);
    const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts || {};
    const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
    const cross = lock.packages && lock.packages['node_modules/cross-spawn'] && lock.packages['node_modules/cross-spawn'].version;
    const semver = lock.packages && lock.packages['node_modules/semver'] && lock.packages['node_modules/semver'].version;
    const gte = (v, min) => {
        const a = String(v || '').split('.').map(Number), b = min.split('.').map(Number);
        for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
        return true;
    };
    return ok(at !== -1 && strictRun && !nonStrictRun
        && /--dev[^"']*--strict/.test(scripts['audit:dev:strict'] || '')
        && gte(cross, '7.1.1') && gte(semver, '7.8.6'),
    `expected audit-dev to run strict and lock past cross-spawn 7.1.1 / semver 7.8.6, got job=${at !== -1} strict=${strictRun} nonStrict=${nonStrictRun} cross=${cross} semver=${semver} strictScript=${scripts['audit:dev:strict']}`);
});

console.log('\n--- a new dep prints where it comes from ---');

function registry(handler) {
    return new Promise((resolve) => {
        const server = http.createServer(handler);
        server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
    });
}

const packument = {
    name: 'esbuild',
    'dist-tags': { latest: '0.25.1' },
    license: 'MIT',
    maintainers: [{ name: 'a' }, { name: 'b' }],
    repository: { type: 'git', url: 'git+https://github.com/evanw/esbuild.git' },
    time: { '0.25.1': new Date(Date.now() - 8 * 86400000).toISOString() },
};

const D6 = () => testAsync('D6 --provenance-from prints provenance for only the ADDED dev dep', async () => {
    const dir = tree({ dev: { esbuild: '^0.25.0', eslint: '^10.0.0' } });
    fs.writeFileSync(path.join(dir, 'prev-package.json'), JSON.stringify({ devDependencies: { eslint: '^10.0.0' } }));
    const { server, url } = await registry((req, res) => {
        if (req.url === '/esbuild') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(packument)); return; }
        res.writeHead(404); res.end('{}');
    });
    try {
        const r = await runAsync(dir, ['--provenance-from', 'prev-package.json'], { VANT_DEPSTRUCT_REGISTRY: url });
        return ok(r.status === 0
            && /new deps: 1 \(1 dev, 0 runtime\)/.test(r.text)
            && /esbuild@0\.25\.1/.test(r.text) && /MIT/.test(r.text)
            && /2 maintainers/.test(r.text) && /8 days ago/.test(r.text)
            && !/eslint@/.test(r.text),
        `expected one esbuild row with licence/age/maintainers, got ${r.status}: ${r.text.slice(0, 400)}`);
    } finally {
        server.close();
    }
});

const D7 = () => testAsync('D7 a registry 404 says UNAVAILABLE and still exits 0', async () => {
    const dir = tree({ dev: { 'not-a-real-package-xyz': '^1.0.0' } });
    fs.writeFileSync(path.join(dir, 'prev-package.json'), JSON.stringify({ devDependencies: {} }));
    const { server, url } = await registry((req, res) => { res.writeHead(404); res.end('{}'); });
    try {
        const r = await runAsync(dir, ['--provenance-from', 'prev-package.json'], { VANT_DEPSTRUCT_REGISTRY: url });
        return ok(r.status === 0 && /provenance UNAVAILABLE/.test(r.text) && /HTTP 404/.test(r.text),
            `expected an honest UNAVAILABLE line at exit 0, got ${r.status}: ${r.text.slice(0, 300)}`);
    } finally {
        server.close();
    }
});

(async () => {
    await D6();
    await D7();
    for (const dir of trees) fs.rmSync(dir, { recursive: true, force: true });
    console.log('\n--- RESULTS ---');
    console.log(`  Passed:  ${results.passed}`);
    console.log(`  Failed:  ${results.failed}`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
