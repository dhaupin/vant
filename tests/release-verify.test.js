#!/usr/bin/env node
/**
 * Release verify ladder battery (vant#275, wave 17 continuation)
 *
 * The trust ladder (scripts/verify-release.cjs) used to run only in the
 * publish lane — a leg that refuses on the day it matters had no
 * every-push regression net. This suite runs the ladder's honest
 * failure states EVERY PUSH, offline-first:
 *
 *   1. Capability states (exit 2, named): missing mode flags, --gh
 *      without --tag, --gh without GITHUB_REPOSITORY, --pack without
 *      a tarball path.
 *   2. The pack ladder on the TREE'S OWN npm pack output (exit 0,
 *      VERIFIED) — the contents leg, no registry needed.
 *   3. The pack ladder's named refusals: a doctored tarball carrying a
 *      forbidden path (models/) and a version-lying tarball.
 *   4. The registry ladder's honest failures and HTTP classifications, each
 *      patched ladder child carrying its OWN in-process fixture registry (a
 *      spawned child's loopback fetches against another process's listener
 *      are dropped in this sandbox; in-process ones are not): packument
 *      without provenance attestations (exit 1, named), honest packument +
 *      honest served bytes (VERIFIED, exit 0), tampered served tarball vs
 *      mint-truth metadata (exit 1, integrity named), 401/403 fail fast, 404
 *      retries on the bounded budget, and prereleases use the `next` tag.
 *
 * The registry ladder in the TREE copy defaults to the npmjs URL through
 * registryBase()'s env knob, so case 4 runs a byte-patched copy built IN THIS
 * SUITE by the asserted patch contract: the registry default URL inside
 * registryBase() -> an in-child loopback URL reading BATTERY_PORT (the two
 * protocol-aware fetches need no patch: a http:// URL selects require('http')
 * by itself), the chaining tail .catch(...) -> + .then(batteryMidnight), and
 * the trailing `if (require.main === module) main()` -> a bind-gated start.
 * If the tree file drifts from that contract, the suite refuses with a NAMED
 * error instead of testing a half-patched script; the tree file stays pristine.
 *
 * The fixture registry answers GETs only; every other verb is a hard 405,
 * so the battery lane cannot mint anything.
 *
 * Exit contract mirrors the repo suites: 0 = every named state held,
 * 1 = at least one lied.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const LADDER = path.join(ROOT, 'scripts', 'verify-release.cjs');
const checkout = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const NAME = checkout.name;
const VERSION = checkout.version;

const results = { passed: 0, failed: 0 };
function pass(name) {
    results.passed++;
    console.log(`  ✓ ${name}`);
}
function flunk(name, msg) {
    results.failed++;
    console.log(`  ✗ ${name}: ${msg}`);
}

// --- shared seeds --------------------------------------------------------

const seeds = fs.mkdtempSync(path.join(os.tmpdir(), 'release-verify-seeds-'));

function packTree() {
    // maxBuffer: the --json file inventory scales with the tree's built
    // frontends (web/*/dist lands in the pack under its parent files /
    // allowlist), and the stock 1MiB spawnSync cap truncated the JSON
    // mid-blob - the parse then faulted with a shifting 'Expected ...'
    // position instead of an honest size complaint. A local dev tree that
    // has ever run a frontend build packs ~3.3MiB of inventory; give the
    // pipe real room.
    const r = spawnSync('npm', ['pack', '--json', '--pack-destination', seeds], {
        cwd: ROOT, encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024
    });
    if (r.status !== 0 || !r.stdout) {
        throw new Error(`npm pack failed (exit ${r.status}): ${(r.stderr || '').trim().slice(-200)}`);
    }
    const out = JSON.parse(r.stdout);
    // npm <=11 answers an array; npm 12 (bundled with Node 24) answers an
    // object keyed by package name.
    const row = Array.isArray(out) ? out[0] : (out && out.filename ? out : Object.values(out || {})[0]);
    if (!row) throw new Error(`npm pack --json answered no pack row: ${String(r.stdout).slice(0, 200)}`);
    const tgz = path.join(seeds, row.filename);
    if (!fs.existsSync(tgz)) throw new Error(`npm pack produced no tarball: ${r.stderr.trim().slice(-200)}`);
    return tgz;
}

// The battery's ladder invocation args. vant ships the POD (bin/, lib/,
// index.js), the dashboard/relay/kit sources (web/dashboard, web/relay,
// web/kit), the public packs (packs/public), the public brain template
// (models/public) and the example configs; dev rigs (models/private, tmp/,
// labs/, tests/), packs/control and web/home stay off the runtime tar.
// (T1063) The allowed list is exact: an exemption can clear the family prefix
// rule only, and suffix/dotfile rules still apply (except the explicit
// .env.example placeholder).
const ALLOWED_SHIP = [
    'docs/security/known-gaps.md',
    'scripts/require-app-deps.js',
    'web/dashboard/',
    'web/relay/',
    'web/kit/',
    'packs/public/',
    'models/public/',
    '.env.example',
].join(',');
const LADDER_ARGS = ['--forbidden', 'models/,tmp/,labs/,tests/,packs/,web/', '--allowed', ALLOWED_SHIP];

function run(copyPath, args, env) {
    return spawnSync(process.execPath, [copyPath, ...args], {
        cwd: ROOT, encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024,
        env: env ? { ...process.env, ...env } : process.env
    });
}

// A files-only tar (npm-pack shape): retraring an extracted tree drags in
// DIRECTORY entries the original never carried, and the ladder's
// expected-set check - correctly - refuses extras before identity runs.
function filesOnlyTar(dir, out) {
    const list = path.join(dir, 'files.txt');
    fs.writeFileSync(list, '');
    const build = spawnSync('bash', ['-c', `find package -type f -print0 | sort -z | tr '\\0' '\\n' > files.txt && tar -czf '${out}' -T files.txt`], { cwd: dir, encoding: 'utf8' });
    if (build.status !== 0) throw new Error(`files-only tar failed: ${build.stderr.trim().slice(-200)}`);
    return out;
}

// --- the registry patch (the walk's method, asserted) --------------------

// The tree ladder's registry pull: fetches https://registry.npmjs.org from
// a spawned child. Spawned children in this host sandbox can reach the
// outside world but a loopback listener held by another process drops
// their SYNs (the bench: a bare http.get child timed out against a
// listening sibling; in-process loopback answers 200). So the registry
// cases give each patched ladder child its OWN in-process fixture
// registry, via a prepended bootstrap - the fetch then never crosses a
// process boundary.
//
// The patch contract, asserted against the tree file before building (if
// the counts drift, the suite refuses by name instead of testing a
// half-patched script):
//   1. one registry URL prefix -> an in-child loopback URL that reads its
//      port from BATTERY_PORT (the placeholder interpolates inside the
//      tree's own template literal),
//   2. two protocol-aware fetch sites; the fixture needs no https patch,
//   3. the chain tail .catch(...) -> + .then(batteryMidnight): the tree
//      main() returns SYNCHRONOUSLY (its async chain is detached), so a
//      process.exit after the call would cut the chain before the first
//      fetch resolves; the hook instead exits when the chain actually
//      completes, dropping the fixture server. Without a seed,
//      batteryMidnight is undefined and .then(undefined) is a plain no-op
//      (natural drain preserved),
//   4. the trailing bare main() -> a bind-gated start (the bootstrap
//      publishes its chosen port only inside the listen callback, so the
//      tree main() must wait for it; without a seed it starts as usual).

const BOOTSTRAP = [
  ";(function batteryRegistryFixture() {",
  "  const seedPath = process.env.BATTERY_SEED",
  "  if (!seedPath) return // plain copy: no bootstrap at all",
  "  const http = require('http')",
  "  const fs = require('fs')",
  "  const crypto = require('crypto')",
  "  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'))",
  "  const NAME = pkg.name, VERSION = process.env.BATTERY_VERSION || pkg.version",
  "  const TAG = process.env.BATTERY_TAG || 'latest'",
  "  const mode = process.env.BATTERY_MODE || 'honest'",
  "  if (!['honest', 'noattest', 'tampered', 'unauthorized', 'forbidden', 'missing', 'tarballfail'].includes(mode)) {",
  "    process.stderr.write('[battery-boot] FAIL: unknown fixture mode ' + mode + '\\n'); process.exit(2)",
  "  }",
  "  const honest = fs.readFileSync(seedPath)",
  "  const integrity = 'sha512-' + crypto.createHash('sha512').update(honest).digest('base64')",
  "  let served = honest",
  "  if (mode === 'tampered') { served = Buffer.from(honest); served[Math.floor(served.length * 0.4)] ^= 0xff }",
  "  const attest = mode !== 'noattest'",
  "  const refuseStatus = mode === 'unauthorized' ? 401 : mode === 'forbidden' ? 403 : mode === 'missing' ? 404 : 0",
  "  const hitsFile = process.env.BATTERY_HITS_FILE",
  "  if (hitsFile) fs.writeFileSync(hitsFile, '')",
  "  const srv = http.createServer((req, res) => {",
  "    if (hitsFile) fs.appendFileSync(hitsFile, req.url + '\\n')",
  "    if (refuseStatus) {",
  "      res.writeHead(refuseStatus, { 'content-type': 'application/json' })",
  "      return res.end('{}')",
  "    }",
  "    if (req.url === '/' + NAME) {",
  "      const packument = {",
  "        name: NAME, 'dist-tags': { [TAG]: VERSION },",
  "        versions: { [VERSION]: { name: NAME, version: VERSION, dist: {",
  "          tarball: 'http://127.0.0.1:' + process.env.BATTERY_PORT + '/' + NAME + '/-/' + NAME + '-' + VERSION + '.tgz',",
  "          integrity: integrity,",
  "          ...(attest ? { attestations: { provider: 'npm', statement: { type: 'https://slsa.dev/provenance/v1' } } } : {})",
  "        } } }",
  "      }",
  "      res.writeHead(200, { 'content-type': 'application/json' })",
  "      return res.end(JSON.stringify(packument))",
  "    }",
  "    if (req.url === '/' + NAME + '/-/' + NAME + '-' + VERSION + '.tgz') {",
  "      if (mode === 'tarballfail') {",
  "        res.writeHead(500, { 'content-type': 'text/plain' })",
  "        return res.end('tarball unavailable')",
  "      }",
  "      res.writeHead(200, { 'content-type': 'application/octet-stream' })",
  "      return res.end(served)",
  "    }",
  "    res.writeHead(405, { 'content-type': 'text/plain' })",
  "    res.end('read-only')",
  "  })",
  "  srv.listen(0, '127.0.0.1', () => { process.env.BATTERY_PORT = String(srv.address().port) })",
  "  // Exits the battery child when main()'s chain COMPLETES - the sync-ish main()",
  "  // call would otherwise keep the fixture server's loop alive forever.",
  "  globalThis.batteryMidnight = () => process.exit(0)",
  "})()",
].join('\n');

// --- the battery ---------------------------------------------------------

(async () => {
    console.log(`\n🧪 release-verify battery — ${NAME}@${VERSION}\n`);

    let honestTgz = null;
    try {
        honestTgz = packTree();
    } catch (e) {
        console.log(`  ✗ seed: npm pack of the tree failed: ${e.message}`);
        console.log(`\nPassed: 0\nFailed: 1`);
        process.exit(1);
    }

    const PRE_VERSION = '0.9.0-rc.1';
    let prereleaseTgz = null;
    try {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), 'release-verify-pre-'));
        if (spawnSync('tar', ['-xzf', honestTgz, '-C', d]).status !== 0) throw new Error('prerelease seed extraction failed');
        const pj = path.join(d, 'package', 'package.json');
        const pkg = JSON.parse(fs.readFileSync(pj, 'utf8'));
        pkg.version = PRE_VERSION;
        fs.writeFileSync(pj, JSON.stringify(pkg, null, 2));
        prereleaseTgz = path.join(seeds, `vant-os-${PRE_VERSION}.tgz`);
        filesOnlyTar(d, prereleaseTgz);
        fs.rmSync(d, { recursive: true, force: true });
    } catch (e) {
        console.log(`  ✗ seed: prerelease fixture tar failed: ${e.message}`);
        console.log(`\nPassed: 0\nFailed: 1`);
        process.exit(1);
    }

    // 1. capability states: named exit-2 refusals, no network, no fixtures.
    const caps = [
        { name: 'capability: no mode flags -> usage, exit 2', args: [], check: (r) => r.status === 2 && /usage: verify-release/.test(r.stdout), hint: 'usage text' },
        { name: 'capability: --gh without --tag -> exit 2, named', args: ['--gh'], env: { GH_TOKEN: '', GITHUB_REPOSITORY: '' }, check: (r) => r.status === 2 && /needs --tag vX\.Y\.Z/.test(r.stderr), hint: 'tag refusal' },
        { name: 'capability: --gh without GITHUB_REPOSITORY -> exit 2, named', args: ['--gh', '--tag', `v${VERSION}`], env: { GH_TOKEN: '', GITHUB_REPOSITORY: '' }, check: (r) => r.status === 2 && /--gh needs GITHUB_REPOSITORY/.test(r.stderr), hint: 'repo refusal' },
        { name: 'capability: --pack without a tarball path -> exit 2, named', args: ['--pack'], check: (r) => r.status === 2 && /--pack needs a tarball path/.test(r.stderr), hint: 'tarball refusal' },
        { name: 'capability: --allow-missing-npm-attestation without --npm -> exit 2, named', args: ['--pack', honestTgz, '--allow-missing-npm-attestation'], check: (r) => r.status === 2 && /is a --npm modifier; pass --npm/.test(r.stderr), hint: 'modifier refusal' },
    ];
    for (const c of caps) {
        const r = run(LADDER, c.args, c.env);
        if (c.check(r)) pass(c.name);
        else flunk(c.name, `exit ${r.status}, wrong refusal surface`);
    }

    // 2. the honest pack ladder on the tree's own tar, tree copy, no patch.
    {
        const name = `pack ladder: VERIFIED on the tree's honest tar (exit 0)`;
        const r = run(LADDER, ['--pack', honestTgz, ...LADDER_ARGS]);
        if (r.status === 0
            && /VERIFIED: everything it checked is checked\./.test(r.stdout)
            && /PASS forbidden scan \(\d+ entries, 0 forbidden\)/.test(r.stdout)
            && /PASS served set == npm pack of this tree \(\d+ files\)/.test(r.stdout)
            && /PASS identity: /.test(r.stdout)) pass(name);
        else flunk(name, `exit ${r.status}: ${(r.stderr || r.stdout).trim().slice(-300)}`);
    }

    // 3. the pack ladder's named refusals - the doctor and the liar.
    {
        const name = 'pack ladder: doctored tar carrying models/ -> exit 1, file named';
        try {
            const d = fs.mkdtempSync(path.join(os.tmpdir(), 'release-verify-doctor-'));
            if (spawnSync('tar', ['-xzf', honestTgz, '-C', d]).status !== 0) throw new Error('seed extraction failed');
            fs.mkdirSync(path.join(d, 'package', 'models'), { recursive: true });
            fs.writeFileSync(path.join(d, 'package', 'models', 'secret.md'), 'must never ship');
            const bad = path.join(d, 'doctored.tgz');
            if (spawnSync('tar', ['-czf', bad, 'package'], { cwd: d }).status !== 0) throw new Error('doctored tar build failed');
            const r = run(LADDER, ['--pack', bad, ...LADDER_ARGS]);
            if (r.status !== 1) throw new Error(`exit ${r.status}, wanted 1 (the doctor must be refused)`);
            if (!/FORBIDDEN contents in the tarball/.test(r.stderr)) throw new Error(`wrong refusal: ${r.stderr.trim()}`);
            if (!/models\/secret\.md/.test(r.stderr)) throw new Error('the forbidden file was not NAMED');
            fs.rmSync(d, { recursive: true, force: true });
            pass(name);
        } catch (e) { flunk(name, e.message); }
    }
    {
        const name = 'pack ladder: a tar carrying an unlisted web app (web/home) -> exit 1, file named';
        try {
            const d = fs.mkdtempSync(path.join(os.tmpdir(), 'release-verify-web-'));
            if (spawnSync('tar', ['-xzf', honestTgz, '-C', d]).status !== 0) throw new Error('seed extraction failed');
            fs.mkdirSync(path.join(d, 'package', 'web', 'home', 'src'), { recursive: true });
            fs.writeFileSync(path.join(d, 'package', 'web', 'home', 'src', 'App.jsx'), '// frontend source must not ship');
            const bad = path.join(d, 'web.tgz');
            if (spawnSync('tar', ['-czf', bad, 'package'], { cwd: d }).status !== 0) throw new Error('web tar build failed');
            const r = run(LADDER, ['--pack', bad, ...LADDER_ARGS]);
            if (r.status !== 1) throw new Error(`exit ${r.status}, wanted 1 (frontend source must be refused)`);
            if (!/FORBIDDEN contents in the tarball/.test(r.stderr)) throw new Error(`wrong refusal: ${r.stderr.trim()}`);
            if (!/web\/home\/src\/App\.jsx/.test(r.stderr)) throw new Error('the unlisted frontend file was not NAMED');
            fs.rmSync(d, { recursive: true, force: true });
            pass(name);
        } catch (e) { flunk(name, e.message); }
    }
    {
        const name = 'pack ladder: --allowed exempts the prefix rule only, never suffix/dotfile rules';
        try {
            const d = fs.mkdtempSync(path.join(os.tmpdir(), 'release-verify-allowed-'));
            if (spawnSync('tar', ['-xzf', honestTgz, '-C', d]).status !== 0) throw new Error('seed extraction failed');
            fs.writeFileSync(path.join(d, 'package', 'docs', 'security', 'known-gaps.md.env'), 'SECRET=1');
            const bad = path.join(d, 'allowed-env.tgz');
            if (spawnSync('tar', ['-czf', bad, 'package'], { cwd: d }).status !== 0) throw new Error('allowed-env tar build failed');
            const r = run(LADDER, ['--pack', bad, ...LADDER_ARGS]);
            if (r.status !== 1) throw new Error(`exit ${r.status}, wanted 1 (the allowed prefix must not clear a suffix rule)`);
            if (!/FORBIDDEN contents in the tarball/.test(r.stderr)) throw new Error(`wrong refusal: ${r.stderr.trim()}`);
            if (!/forbidden suffix \.env/.test(r.stderr) || !/known-gaps\.md\.env/.test(r.stderr)) {
                throw new Error(`the allowed-prefix suffix hit was not NAMED as .env: ${r.stderr.trim()}`);
            }
            fs.rmSync(d, { recursive: true, force: true });
            pass(name);
        } catch (e) { flunk(name, e.message); }
    }
    {
        const name = 'pack ladder: version-lying tar -> exit 1, named';
        try {
            const d = fs.mkdtempSync(path.join(os.tmpdir(), 'release-verify-liar-'));
            if (spawnSync('tar', ['-xzf', honestTgz, '-C', d]).status !== 0) throw new Error('seed extraction failed');
            const pj = path.join(d, 'package', 'package.json');
            const pkg = JSON.parse(fs.readFileSync(pj, 'utf8'));
            pkg.version = '9.9.9';
            fs.writeFileSync(pj, JSON.stringify(pkg, null, 2));
            const bad = path.join(d, 'liar.tgz');
            filesOnlyTar(d, bad);
            const r = run(LADDER, ['--pack', bad, ...LADDER_ARGS]);
            if (r.status !== 1) throw new Error(`exit ${r.status}, wanted 1 (the liar must be refused)`);
            if (!/tarball version 9\.9\.9 != expected/.test(r.stderr)) throw new Error(`wrong refusal: ${r.stderr.trim()}`);
            fs.rmSync(d, { recursive: true, force: true });
            pass(name);
        } catch (e) { flunk(name, e.message); }
    }

    // 4. registry-ladder honest failures, each ladder child carrying its
    //    OWN fixture registry over in-child loopback (bootstrap prepended;
    //    tree file never changes; installs forced offline so the suite is
    //    deterministic - a cold cache yields the ladder's named SKIP, not
    //    a hang).
    const registryCases = [
        { mode: 'noattest', want: 1, re: /carries no provenance attestations - the OIDC trust chain did not stamp this cut/, name: 'registry: unattested cut -> exit 1, named' },
        { mode: 'noattest', extraArgs: ['--allow-missing-npm-attestation'], want: 0, re: /NOTE: published .+ carries no npm registry provenance attestation[\s\S]*VERIFIED: everything it checked is checked\./, name: 'registry: unattested cut + explicit manual-first flag -> VERIFIED (exit 0)' },
        { mode: 'honest', want: 0, re: /VERIFIED: everything it checked is checked\./, name: 'registry: honest packument + honest bytes -> VERIFIED (exit 0)' },
        { mode: 'tarballfail', extraArgs: ['--pack', honestTgz], want: 1, res: [/SKIP tarball download/, /refusing to substitute --pack/], name: 'registry: tarball download failure + --pack still exits 1 (no substitute)' },
        { mode: 'tampered', want: 1, re: /served tarball integrity .+ != registry metadata/, name: 'registry: tampered served tar -> exit 1, integrity named' },
        { mode: 'tampered', extraArgs: ['--allow-missing-npm-attestation'], want: 1, re: /served tarball integrity .+ != registry metadata/, name: 'registry: explicit flag still refuses tampered served bytes -> exit 1' },
        { mode: 'unauthorized', want: 1, hits: 1, env: { VERIFY_RELEASE_ATTEMPTS: '5', VERIFY_RELEASE_DELAY_MS: '100' }, notRe: /registry not ready/, res: [/registry refused .+HTTP 401/, /auth\/refusal, not a propagation lag/], name: 'registry: HTTP 401 fails fast without retry, named' },
        { mode: 'forbidden', want: 1, hits: 1, env: { VERIFY_RELEASE_ATTEMPTS: '5', VERIFY_RELEASE_DELAY_MS: '100' }, notRe: /registry not ready/, res: [/registry refused .+HTTP 403/, /auth\/refusal, not a propagation lag/], name: 'registry: HTTP 403 fails fast without retry, named' },
        { mode: 'missing', want: 1, hits: 3, env: { VERIFY_RELEASE_ATTEMPTS: '3', VERIFY_RELEASE_DELAY_MS: '0' }, res: [/retry 1\/2/, /after 3 polls \(HTTP 404\)/], name: 'registry: HTTP 404 retries on the bounded poll budget, then fails named' },
        { mode: 'honest', seed: prereleaseTgz, extraArgs: ['--version', PRE_VERSION], env: { BATTERY_VERSION: PRE_VERSION, BATTERY_TAG: 'next' }, want: 0, res: [/PASS registry next == 0\.9\.0-rc\.1, provenance attestations present/, /VERIFIED: everything it checked is checked\./], name: 'registry: prerelease under next -> VERIFIED (exit 0)' },
        { mode: 'honest', seed: prereleaseTgz, extraArgs: ['--version', PRE_VERSION], env: { BATTERY_VERSION: PRE_VERSION, BATTERY_TAG: 'latest', VERIFY_RELEASE_ATTEMPTS: '1', VERIFY_RELEASE_DELAY_MS: '0' }, want: 1, res: [/registry never indexed 0\.9\.0-rc\.1 after 1 polls/], name: 'registry: prerelease under latest is refused (next required)' },
    ];
    let patch = null;
    try {
        const src = fs.readFileSync(LADDER, 'utf8');
        // The family ladder is protocol-aware (httpGetJson/httpsBuffer pick
        // their module from the URL), so a loopback http:// fixture needs NO
        // require('https') patching -- the contract asserts there is none to
        // bother with.
        const REG = "|| 'https://registry.npmjs.org'";
        const PROTO_AWARE = "url.startsWith('http://') ? require('http') : require('https')";
        const regHits = src.split(REG).length - 1;
        const protoHits = src.split(PROTO_AWARE).length - 1;
        const CHAIN_TAIL = '  })().catch((e) => cap(e.message))';
        const chainHits = src.split(CHAIN_TAIL).length - 1;
        const MAIN_TAIL = 'if (require.main === module) main()';
        const mainTailHits = src.split(MAIN_TAIL).length - 1;
        if (regHits !== 1 || protoHits !== 2 || chainHits !== 1 || mainTailHits !== 1) {
            throw new Error(`the tree ladder drifted from the patch contract (registry default hits: ${regHits}, want 1; protocol-aware fetch sites: ${protoHits}, want 2; chain-tail hits: ${chainHits}, want 1; gated main() call: ${mainTailHits}, want 1) - refusing to test a half-patched copy`);
        }
        // Pure interpolation: the tree's regUrl default is a template literal,
        // so the patch must slot a ${...} placeholder inside it - not a
        // concatenation expression, which would print literally and yield an
        // Invalid URL.
        // The hook string: typeof, not a bare identifier reference - in a
        // plain (no-seed) copy batteryMidnight is undeclared, and a bare
        // identifier would throw ReferenceError at work time; typeof never does.
        const MIDNIGHT_HOOK = ".then(typeof batteryMidnight === 'function' ? batteryMidnight : undefined)";
        const gatedMain = [
            '',
            ';(function batteryStartWhenBound() {',
            '  if (process.env.BATTERY_PORT || !process.env.BATTERY_SEED) { main() }',
            '  else { setTimeout(batteryStartWhenBound, 25) }',
            '})()',
            '',
        ].join('\n');
        patch = BOOTSTRAP + '\n' + src
            .replace(REG, "|| `http://127.0.0.1:" + '$' + "{process.env.BATTERY_PORT || 4873}`")
            .replace(CHAIN_TAIL, CHAIN_TAIL + MIDNIGHT_HOOK)
            .replace(MAIN_TAIL, gatedMain) + '\n';
    } catch (e) {
        for (const c of registryCases) flunk(c.name, `patch contract unavailable: ${e.message}`);
    }
    if (patch) {
        const work = fs.mkdtempSync(path.join(os.tmpdir(), 'release-verify-reg-'));
        const patched = path.join(work, 'verify-release.registry-battery.cjs');
        fs.writeFileSync(patched, patch);
        for (let ci = 0; ci < registryCases.length; ci++) {
            const c = registryCases[ci];
            const hitsFile = path.join(work, `hits-${ci}.txt`);
            try {
                const r = run(patched, ['--npm', ...(c.extraArgs || []), ...LADDER_ARGS], {
                    ...(c.env || {}),
                    BATTERY_SEED: c.seed || honestTgz,
                    BATTERY_MODE: c.mode,
                    BATTERY_HITS_FILE: hitsFile,
                    npm_config_offline: 'true',
                    GH_TOKEN: '', GITHUB_REPOSITORY: '',
                });
                // FAIL lines die() to stderr, VERIFIED says() to stdout: the
                // named-surface check reads BOTH, the exit contract stays exact.
                const told = `${r.stdout}\n${r.stderr}`;
                if (r.status !== c.want) throw new Error(`exit ${r.status}, wanted ${c.want}: ${told.trim().slice(-300)}`);
                for (const re of (c.res || [c.re])) {
                    if (!re.test(told)) throw new Error(`named line missing (${re}): ${told.trim().slice(-400)}`);
                }
                if (c.notRe && c.notRe.test(told)) throw new Error(`unexpected retry surface: ${told.trim().slice(-400)}`);
                if (c.hits !== undefined) {
                    const seen = fs.existsSync(hitsFile) ? fs.readFileSync(hitsFile, 'utf8').trim().split('\n').filter(Boolean) : [];
                    if (seen.length !== c.hits) throw new Error(`expected ${c.hits} registry hit(s), saw ${seen.length}: ${seen.join(' | ')}`);
                }
                pass(c.name);
            } catch (e) {
                flunk(c.name, e.message);
            }
        }
        fs.rmSync(work, { recursive: true, force: true });
    }

    // 5. the pure helpers the ladder exports for the battery (the family
    //    canon gates main() behind require.main, so requiring the file is
    //    side-effect free and the pins can run against the tree copy).
    {
        const { releaseTargetMatches, registryHasVersion, distTagFor, _dockerExpectation } = require(LADDER);
        const dockerSrc = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'docker.yml'), 'utf8');
        const spec = _dockerExpectation(dockerSrc, `v${VERSION}`);
        const ok =
            spec.image === 'dhaupin/vant' && spec.trigger === 'v*' && spec.ref === `dhaupin/vant:${VERSION}` &&
            releaseTargetMatches('main', 'd84d13a') === true &&          // branch name is not a commit claim
            releaseTargetMatches('d84d13a0', 'd84d13a') === true &&      // 40-hex branch-length 8 < 40: still not a commit claim
            releaseTargetMatches('a'.repeat(40), 'b'.repeat(40)) === false && // a REAL SHA that disagrees refuses
            releaseTargetMatches('b'.repeat(40), 'b'.repeat(40)) === true &&  // a real SHA that agrees passes
            distTagFor('1.2.0') === 'latest' && distTagFor('1.2.0-rc.1') === 'next' &&
            registryHasVersion({ 'dist-tags': { latest: '1.2.0' }, versions: { '1.2.0': {} } }, '1.2.0') === true &&
            registryHasVersion({ 'dist-tags': { latest: '1.2.0' }, versions: {} }, '1.2.0') === false &&  // dist-tag without the version entry = not settled
            registryHasVersion({ 'dist-tags': { latest: '1.1.0' }, versions: { '1.2.0': {} } }, '1.2.0') === false &&
            registryHasVersion({ 'dist-tags': { next: '1.3.0-rc.1' }, versions: { '1.3.0-rc.1': {} } }, '1.3.0-rc.1') === true &&
            registryHasVersion({ 'dist-tags': { latest: '1.3.0-rc.1' }, versions: { '1.3.0-rc.1': {} } }, '1.3.0-rc.1') === false;
        if (ok) pass('pure helpers: releaseTargetMatches + registryHasVersion + distTagFor pin propagation/target/prerelease fixes');
        else flunk('pure helpers: releaseTargetMatches + registryHasVersion + distTagFor', 'a helper answered a case it must not');
    }

    // 5a. the docker ladder: docker.yml's v* trigger/image, the tag it cuts
    //     with the leading v stripped, and README + release.md must agree on
    //     that image reference. Docker Hub unreachable/unpublished prints a
    //     named skip; a wrong tag fails with both strings in the message.
    {
        const dockerSrc = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'docker.yml'), 'utf8');
        const readmeSrc = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
        const releaseSrc = fs.readFileSync(path.join(ROOT, 'docs', 'operations', 'release.md'), 'utf8');
        const DOCKER_IMAGE = 'dhaupin/vant';
        const expectedRef = `${DOCKER_IMAGE}:${VERSION}`;
        const wrongRef = `${DOCKER_IMAGE}:v${VERSION}`;
        const makeFixture = (mutate) => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-verify-docker-'));
            fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
            fs.mkdirSync(path.join(dir, 'docs', 'operations'), { recursive: true });
            fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: NAME, version: VERSION }));
            const files = {
                '.github/workflows/docker.yml': dockerSrc,
                'README.md': readmeSrc,
                'docs/operations/release.md': releaseSrc,
            };
            if (mutate) mutate(files);
            for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), body);
            return dir;
        };
        const runDocker = (dir, extraEnv) => spawnSync(process.execPath, [LADDER, '--docker', '--tag', `v${VERSION}`], {
            cwd: dir, encoding: 'utf8', timeout: 30000,
            env: {
                ...process.env,
                VERIFY_RELEASE_DOCKER_HUB: 'http://127.0.0.1:1',
                VERIFY_RELEASE_DOCKER_TIMEOUT_MS: '200',
                ...(extraEnv || {})
            }
        });
        try {
            const ok = makeFixture();
            const r = runDocker(ok);
            if (r.status !== 0
                || !new RegExp(`PASS docker\\.yml tag trigger v\\* cuts ${expectedRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(r.stdout)
                || !r.stdout.includes(`PASS Docker tag ${expectedRef} matches README.md and docs/operations/release.md`)
                || !/SKIP Docker Hub check:/.test(r.stdout)
                || !r.stdout.includes('workflow and docs agree on ' + expectedRef)) {
                throw new Error(`honest docker fixture failed: exit ${r.status}: ${(r.stderr || r.stdout).trim().slice(-300)}`);
            }
            pass('docker ladder: workflow/docs tag agrees; unreachable Docker Hub prints a named SKIP (exit 0)');
            fs.rmSync(ok, { recursive: true, force: true });
        } catch (e) { flunk('docker ladder: workflow/docs tag agrees; unreachable Docker Hub prints a named SKIP (exit 0)', e.message); }

        const wrongDocs = [
            { label: 'README.md wrong tag', rel: 'README.md', mutate: (f) => { f['README.md'] = f['README.md'].replace(expectedRef, wrongRef); } },
            { label: 'docs/operations/release.md wrong pull tag', rel: 'docs/operations/release.md', mutate: (f) => { f['docs/operations/release.md'] = f['docs/operations/release.md'].replace(`docker pull ${expectedRef}`, `docker pull ${wrongRef}`); } },
        ];
        for (const c of wrongDocs) {
            const name = `docker ladder: ${c.label} -> exit 1 with both tag strings`;
            try {
                const dir = makeFixture(c.mutate);
                const r = runDocker(dir);
                fs.rmSync(dir, { recursive: true, force: true });
                if (r.status !== 1) throw new Error(`exit ${r.status}, wanted 1`);
                if (!/docker tag mismatch/.test(r.stderr)) throw new Error(`wrong refusal: ${r.stderr.trim()}`);
                if (!r.stderr.includes(expectedRef) || !r.stderr.includes(wrongRef)) {
                    throw new Error(`both strings not in message: ${r.stderr.trim()}`);
                }
                pass(name);
            } catch (e) { flunk(name, e.message); }
        }

        {
            const name = 'docker ladder: docker.yml stripping the wrong prefix -> exit 1 with both tag strings';
            try {
                const dir = makeFixture((f) => {
                    f['.github/workflows/docker.yml'] = f['.github/workflows/docker.yml']
                        .replace('TAG_VERSION="${REF#refs/tags/v}"', 'TAG_VERSION="${REF#refs/tags/}"')
                        .replace('VERSION="${REF#refs/tags/v}"', 'VERSION="${REF#refs/tags/}"');
                });
                const r = runDocker(dir);
                fs.rmSync(dir, { recursive: true, force: true });
                if (r.status !== 1) throw new Error(`exit ${r.status}, wanted 1`);
                if (!r.stderr.includes(expectedRef) || !r.stderr.includes(wrongRef)) {
                    throw new Error(`both strings not in message: ${r.stderr.trim()}`);
                }
                pass(name);
            } catch (e) { flunk(name, e.message); }
        }

        // Live Docker Hub response branch: an in-process loopback fixture (a
        // spawned child cannot reach a sibling listener in this sandbox).
        const http = require('http');
        for (const c of [
            { code: 200, body: { name: VERSION }, want: /PASS Docker Hub serves /, expectSkip: false, label: 'docker Hub 200 matching tag -> PASS' },
            { code: 404, body: { message: 'not found' }, want: /SKIP Docker Hub check:.*tag not published yet \(HTTP 404\)/, expectSkip: true, label: 'docker Hub 404 unpublished tag -> named SKIP' },
        ]) {
            const name = `docker ladder: ${c.label}`;
            const srv = http.createServer((req, res) => {
                res.writeHead(c.code, { 'content-type': 'application/json' });
                res.end(JSON.stringify(c.body));
            });
            try {
                await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
                const oldBase = process.env.VERIFY_RELEASE_DOCKER_HUB;
                const oldTimeout = process.env.VERIFY_RELEASE_DOCKER_TIMEOUT_MS;
                process.env.VERIFY_RELEASE_DOCKER_HUB = `http://127.0.0.1:${srv.address().port}`;
                process.env.VERIFY_RELEASE_DOCKER_TIMEOUT_MS = '2000';
                try {
                    const ladder = require(LADDER);
                    const chunks = [];
                    const origWrite = process.stdout.write;
                    process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
                    try { await ladder.dockerLadder(`v${VERSION}`); } finally { process.stdout.write = origWrite; }
                    const out = chunks.join('');
                    if (!c.want.test(out)) throw new Error(`expected ${c.want} in: ${out.trim()}`);
                    if (!c.expectSkip && !out.includes(`PASS Docker Hub serves ${expectedRef}`)) throw new Error(`pass line missing: ${out.trim()}`);
                    pass(name);
                } finally {
                    if (oldBase === undefined) delete process.env.VERIFY_RELEASE_DOCKER_HUB; else process.env.VERIFY_RELEASE_DOCKER_HUB = oldBase;
                    if (oldTimeout === undefined) delete process.env.VERIFY_RELEASE_DOCKER_TIMEOUT_MS; else process.env.VERIFY_RELEASE_DOCKER_TIMEOUT_MS = oldTimeout;
                    await new Promise((resolve) => srv.close(resolve));
                }
            } catch (e) { flunk(name, e.message); }
        }
    }

    // 5b. the release (GH) ladder's runtime guards: draft publication,
    //     prerelease flag agreement, and the source-tarball check after them.
    //     Stub gh/git/tar commands keep this offline; the tree script runs
    //     unchanged through its real CLI path.
    {
        const stub = fs.mkdtempSync(path.join(os.tmpdir(), 'release-verify-gh-'));
        try {
            const bin = path.join(stub, 'bin');
            fs.mkdirSync(bin, { recursive: true });
            const srcDir = path.join(stub, 'gitroot');
            fs.mkdirSync(path.join(srcDir, 'dir'), { recursive: true });
            fs.writeFileSync(path.join(srcDir, 'a.txt'), 'a\n');
            fs.writeFileSync(path.join(srcDir, 'dir', 'b.txt'), 'b\n');
            const gitTar = path.join(stub, 'src.tgz');
            let seed = spawnSync('tar', ['-czf', gitTar, '-C', srcDir, 'a.txt', 'dir'], { encoding: 'utf8' });
            if (seed.status !== 0) throw new Error('git archive fixture tar failed: ' + seed.stderr);
            const ghRoot = path.join(stub, 'ghroot');
            fs.mkdirSync(path.join(ghRoot, 'owner-repo-sha', 'dir'), { recursive: true });
            fs.writeFileSync(path.join(ghRoot, 'owner-repo-sha', 'a.txt'), 'a\n');
            fs.writeFileSync(path.join(ghRoot, 'owner-repo-sha', 'dir', 'b.txt'), 'b\n');
            const ghTar = path.join(stub, 'ghsrc.tgz');
            seed = spawnSync('tar', ['-czf', ghTar, '-C', ghRoot, 'owner-repo-sha'], { encoding: 'utf8' });
            if (seed.status !== 0) throw new Error('GH source fixture tar failed: ' + seed.stderr);
            const ghStub = [
                '#!/bin/bash',
                'if [ "$1" = "--version" ]; then echo "gh version 2.stub"; exit 0; fi',
                'if [ "$1" = "release" ] && [ "$2" = "view" ]; then printf "%s\\n" "${STUB_IS_DRAFT:-false}"; exit 0; fi',
                'if [ "$1" = "api" ]; then',
                '  case "$2" in',
                '    */releases/tags/*)',
                '      if [ -n "$STUB_RELEASE_JSON" ]; then printf "%s" "$STUB_RELEASE_JSON"; exit 0; fi',
                '      echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;',
                '    */tarball/*) cat "$STUB_GH_TAR"; exit 0 ;;',
                '  esac',
                'fi',
                'echo "unexpected gh args: $*" >&2; exit 1',
                ''
            ].join('\n');
            const gitStub = [
                '#!/bin/bash',
                'if [ "$1" = "rev-parse" ] && [ "$2" = "--git-dir" ]; then echo .git; exit 0; fi',
                'if [ "$1" = "rev-parse" ]; then echo "$STUB_COMMIT"; exit 0; fi',
                'if [ "$1" = "archive" ]; then cat "$STUB_GIT_TAR"; exit 0; fi',
                'echo "unexpected git args: $*" >&2; exit 1',
                ''
            ].join('\n');
            fs.writeFileSync(path.join(bin, 'gh'), ghStub, { mode: 0o755 });
            fs.writeFileSync(path.join(bin, 'git'), gitStub, { mode: 0o755 });
            const commit = 'a'.repeat(40);
            const baseEnv = {
                PATH: bin + path.delimiter + process.env.PATH,
                GITHUB_REPOSITORY: 'dhaupin/vant',
                GH_TOKEN: 'stub-token',
                STUB_COMMIT: commit,
                STUB_GIT_TAR: gitTar,
                STUB_GH_TAR: ghTar,
                STUB_IS_DRAFT: 'false',
                STUB_RELEASE_JSON: '',
            };
            const cases = [
                {
                    name: 'gh ladder: API-hidden draft is refused by name',
                    args: ['--gh', '--tag', 'v1.2.0', '--version', '1.2.0'],
                    env: { STUB_RELEASE_JSON: '', STUB_IS_DRAFT: 'true' },
                    want: 1,
                    res: [/release v1\.2\.0 exists but is a DRAFT/, /gh release edit v1\.2\.0 --draft=false/],
                },
                {
                    name: 'gh ladder: API draft object is refused by name',
                    args: ['--gh', '--tag', 'v1.2.0', '--version', '1.2.0'],
                    env: { STUB_IS_DRAFT: 'true', STUB_RELEASE_JSON: JSON.stringify({ tag_name: 'v1.2.0', target_commitish: 'main', draft: true, prerelease: false }) },
                    want: 1,
                    res: [/release v1\.2\.0 exists but is a DRAFT/],
                },
                {
                    name: 'gh ladder: prerelease version without the prerelease flag is refused',
                    args: ['--gh', '--tag', 'v1.3.0-rc.1', '--version', '1.3.0-rc.1'],
                    env: { STUB_RELEASE_JSON: JSON.stringify({ tag_name: 'v1.3.0-rc.1', target_commitish: 'main', draft: false, prerelease: false }) },
                    want: 1,
                    res: [/marked prerelease=false, expected true/, /must not become the repository Latest release/],
                },
                {
                    name: 'gh ladder: stable version marked prerelease is refused',
                    args: ['--gh', '--tag', 'v1.2.0', '--version', '1.2.0'],
                    env: { STUB_RELEASE_JSON: JSON.stringify({ tag_name: 'v1.2.0', target_commitish: 'main', draft: false, prerelease: true }) },
                    want: 1,
                    res: [/marked prerelease=true, expected false/, /must not hide behind the prerelease flag/],
                },
                {
                    name: 'gh ladder: matching prerelease flag passes release and source-tarball checks',
                    args: ['--gh', '--tag', 'v1.3.0-rc.1', '--version', '1.3.0-rc.1'],
                    env: { STUB_RELEASE_JSON: JSON.stringify({ tag_name: 'v1.3.0-rc.1', target_commitish: 'main', draft: false, prerelease: true }) },
                    want: 0,
                    res: [/PASS release v1\.3\.0-rc\.1 prerelease=true \(matches the version\)/, /PASS GH source tarball/, /VERIFIED: everything it checked is checked\./],
                },
                {
                    name: 'gh ladder: stable version prerelease=false passes release and source-tarball checks',
                    args: ['--gh', '--tag', 'v1.2.0', '--version', '1.2.0'],
                    env: { STUB_RELEASE_JSON: JSON.stringify({ tag_name: 'v1.2.0', target_commitish: 'main', draft: false, prerelease: false }) },
                    want: 0,
                    res: [/PASS release v1\.2\.0 prerelease=false \(matches the version\)/, /PASS GH source tarball/, /VERIFIED: everything it checked is checked\./],
                },
            ];
            for (const c of cases) {
                try {
                    const r = run(LADDER, c.args, { ...baseEnv, ...(c.env || {}) });
                    const told = `${r.stdout}\n${r.stderr}`;
                    if (r.status !== c.want) throw new Error(`exit ${r.status}, wanted ${c.want}: ${told.trim().slice(-300)}`);
                    for (const re of c.res) {
                        if (!re.test(told)) throw new Error(`expected surface missing (${re}): ${told.trim().slice(-300)}`);
                    }
                    pass(c.name);
                } catch (e) { flunk(c.name, e.message); }
            }
        } catch (e) {
            flunk('gh ladder runtime guards fixture', e.message);
        }
        fs.rmSync(stub, { recursive: true, force: true });
    }

    // 6. the lane <-> battery binding. The pack ladder above rehearses
    //    LADDER_ARGS; the LANE passes its own copy of those flags. Two copies
    //    of one rule is how a green rehearsal certifies a lane that says
    //    something else, so the workflow is read here and the two must agree
    //    in BOTH directions (this is the family's "the battery is the receipt"
    //    posture, made checkable). The bootstrap gate is not just grepped for -
    //    its shell is EXTRACTED from the workflow and RUN against a stub npm,
    //    so the branch that refuses a first-ever cut is graded, not assumed.
    {
        const name = 'workflow binding: release.yml verify args == this battery\'s LADDER_ARGS';
        try {
            const YAML = require('yaml');
            const wfPath = path.join(ROOT, '.github', 'workflows', 'release.yml');
            const wfSrc = fs.readFileSync(wfPath, 'utf8');
            const wf = YAML.parse(wfSrc);
            const verifyRun = (wf.jobs.verify.steps || []).map((s) => s.run || '').join('\n');
            const forbidden = /--forbidden\s+'([^']*)'/.exec(verifyRun);
            if (!forbidden) {
                throw new Error('the verify step no longer passes --forbidden - the lane stopped stating vant\'s own tarball rules');
            }
            // LADDER_ARGS = ['--forbidden', 'models/,tmp/,labs/,tests/,packs/,web/']
            if (forbidden[1] !== LADDER_ARGS[1]) throw new Error(`--forbidden drifted: lane '${forbidden[1]}' != battery '${LADDER_ARGS[1]}'`);
            // The battery and the lane must agree on the exact allowed list,
            // or the rehearsal certifies a tarball the lane would refuse.
            const allowed = /--allowed\s+'([^']*)'/.exec(verifyRun);
            if (!allowed || allowed[1] !== ALLOWED_SHIP) {
                throw new Error(`--allowed drifted: lane '${allowed ? allowed[1] : '(none)'}' != battery '${ALLOWED_SHIP}'`);
            }
            pass(name);
        } catch (e) { flunk(name, e.message); }
    }
    {
        const name = 'workflow binding: no publish token, gated publish step, bounded jobs, one asset name';
        try {
            const YAML = require('yaml');
            const wf = YAML.parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8'));
            const problems = [];

            // The family law: trusted publishing only. A token secret in ANY
            // step's env/with is the regression (the header comment naming the
            // law is not).
            for (const [job, def] of Object.entries(wf.jobs)) {
                for (const step of def.steps || []) {
                    const surfaces = [step.run || '', JSON.stringify(step.env || {}), JSON.stringify(step.with || {})].join('\n');
                    if (/NODE_AUTH_TOKEN|secrets\.NPM_TOKEN|secrets\.NODE_AUTH_TOKEN/.test(surfaces)) {
                        problems.push(`${job}: a publish token secret reappeared (the OIDC lane has none)`);
                    }
                }
                if (!def['timeout-minutes']) problems.push(`${job}: no timeout-minutes (a hung cut burns the runner default)`);
            }

            // The publish must stay behind both halves of the gate: a manual-first
            // version never pushes, an already-served version never re-pushes.
            const publishStep = (wf.jobs.publish.steps || []).find((s) => /npm publish --provenance/.test(s.run || ''));
            if (!publishStep) problems.push('publish: the npm publish step is gone');
            else {
                const cond = publishStep.if || '';
                if (!/steps\.gate\.outputs\.publishable/.test(cond)) problems.push('publish: the step is no longer gated on publishable (a manual-first version would push)');
                if (!/steps\.served\.outputs\.served/.test(cond)) problems.push('publish: the step is no longer gated on served (a re-run would fight the claim)');
            }

            // The release attaches vant-os-<version>.tgz; verify judges --asset
            // with the same name. A drift there only shows up on cut day.
            const releaseRun = (wf.jobs.release.steps || []).map((s) => s.run || '').join('\n');
            const verifyRun = (wf.jobs.verify.steps || []).map((s) => s.run || '').join('\n');
            if (!/vant-os-\$BLOCK_VERSION\.tgz/.test(releaseRun)) problems.push('release: the attached asset is no longer vant-os-$BLOCK_VERSION.tgz');
            if (!/--asset "vant-os-\$V\.tgz"/.test(verifyRun)) problems.push('verify: --asset no longer names vant-os-$V.tgz (the two would disagree)');

            if (problems.length) throw new Error(problems.join('; '));
            pass(name);
        } catch (e) { flunk(name, e.message); }
    }
    {
        const name = 'workflow binding: the bootstrap gate refuses a first-ever cut, exempts the manual-first one';
        try {
            const YAML = require('yaml');
            const wf = YAML.parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8'));
            const served = (wf.jobs.publish.steps || []).find((s) => s.id === 'served');
            if (!served || !served.run) throw new Error('the served step is gone');
            const stub = fs.mkdtempSync(path.join(os.tmpdir(), 'release-verify-npmstub-'));
            fs.mkdirSync(path.join(stub, 'bin'), { recursive: true });
            // The stub answers the shapes the gate discriminates between:
            // E404 (the name has never been published), a network failure
            // (NOT the name's absence), served, and a version that appears
            // on the second view (registry read-replica lag).
            fs.writeFileSync(path.join(stub, 'bin', 'npm'), [
                '#!/bin/bash',
                'if [ "$NPM_MODE" = "lag" ]; then',
                '  n="$(cat "$NPM_COUNT_FILE" 2>/dev/null || echo 0)"',
                '  n="$((n + 1))"; echo "$n" > "$NPM_COUNT_FILE"',
                '  if [ "$n" -ge 2 ]; then echo "0.0.0-stub"; exit 0; fi',
                '  echo "npm error code E404" >&2; exit 1',
                'fi',
                'case "$NPM_MODE" in',
                '  absent) echo "npm error code E404" >&2; exit 1 ;;',
                '  netfail) echo "npm error network request failed, reason: ETIMEDOUT" >&2; exit 1 ;;',
                '  served) echo "0.0.0-stub"; exit 0 ;;',
                'esac', 'exit 1', ''].join('\n'), { mode: 0o755 });
            fs.writeFileSync(path.join(stub, 'bin', 'sleep'), '#!/bin/bash\necho sleep >> "$SLEEP_LOG"\n', { mode: 0o755 });
            const stepPath = path.join(stub, 'served.sh');
            fs.writeFileSync(stepPath, served.run);
            const cases = [
                { label: 'package absent + publishable -> named refusal, exit 1', mode: 'absent', publishable: 'true', wantStatus: 1, want: /npm\/cli#8544/ },
                { label: 'package absent + manual-first -> registry wait, named refusal, exit 1', mode: 'absent', publishable: 'false', wantStatus: 1, want: /never served vant-os@.+ after 300s - publish it by hand before pushing/ },
                { label: 'network failure -> named refusal (only E404 is absence), exit 1', mode: 'netfail', publishable: 'true', wantStatus: 1, want: /not E404/ },
                { label: 'manual-first network failure -> named refusal, no wait loop, exit 1', mode: 'netfail', publishable: 'false', wantStatus: 1, want: /not E404/ },
                { label: 'already served -> served=true, exit 0', mode: 'served', publishable: 'true', wantStatus: 0, want: /already-served/ },
                { label: 'manual-first registry lag -> waits, then served=true, exit 0', mode: 'lag', publishable: 'false', wantStatus: 0, want: /appeared on the registry/ },
                { label: 'manual-first already served -> note and served=true, exit 0', mode: 'served', publishable: 'false', wantStatus: 0, want: /manual-first cut/ },
            ];
            for (const c of cases) {
                const outFile = path.join(stub, `out-${c.mode}-${c.publishable}.txt`);
                fs.writeFileSync(outFile, '');
                const sleepLog = path.join(stub, `sleep-${c.mode}-${c.publishable}.txt`);
                fs.writeFileSync(sleepLog, '');
                const countFile = path.join(stub, 'npm-count.txt');
                if (fs.existsSync(countFile)) fs.unlinkSync(countFile);
                const r = spawnSync('bash', [stepPath], {
                    cwd: ROOT, encoding: 'utf8', timeout: 30000,
                    env: { ...process.env, PATH: path.join(stub, 'bin') + path.delimiter + process.env.PATH, NPM_MODE: c.mode, PUBLISHABLE: c.publishable, GITHUB_OUTPUT: outFile, SLEEP_LOG: sleepLog, NPM_COUNT_FILE: countFile },
                });
                const told = `${r.stdout}\n${r.stderr}`;
                if (r.status !== c.wantStatus) throw new Error(`${c.label}: exit ${r.status}, wanted ${c.wantStatus}: ${told.trim().slice(-200)}`);
                if (!c.want.test(told)) throw new Error(`${c.label}: expected surface missing: ${told.trim().slice(-200)}`);
                const gotOut = fs.readFileSync(outFile, 'utf8');
                if ((c.mode === 'served' || c.mode === 'lag') && !/served=true/.test(gotOut)) {
                    throw new Error(`${c.label}: the served output was not written`);
                }
                if (c.mode === 'netfail' && /served=/.test(gotOut)) {
                    throw new Error(`${c.label}: a non-E404 registry error must not write a served verdict`);
                }
                if (c.mode === 'lag' && !/sleep/.test(fs.readFileSync(sleepLog, 'utf8'))) {
                    throw new Error(`${c.label}: the wait never slept`);
                }
                if (c.mode === 'absent' && c.publishable === 'false') {
                    const waits = fs.readFileSync(sleepLog, 'utf8').trim().split('\n').filter(Boolean).length;
                    if (waits !== 60) throw new Error(`${c.label}: expected 60 waits, saw ${waits}`);
                }
            }
            fs.rmSync(stub, { recursive: true, force: true });
            pass(name);
        } catch (e) { flunk(name, e.message); }
    }

    // --- the dependency-fetch retry class (CI, 2026-12-04) -----------------

    {
        const name = 'consumer install: a dependency 404 is fetch-shaped, our own tarball is not';
        try {
            // The classifier lives in the ladder (exported for exactly this
            // pin). It decides whether the consumer install gets its ONE
            // retry: a registry/CDN condition for a DEPENDENCY is not the
            // artifact's verdict, but our tarball's own defect never gets a
            // second chance. The literal below is what CI answered while the
            // same version's tarball URL was served to `npm view`.
            const ladder = require(path.join(ROOT, 'scripts', 'verify-release.cjs'));
            if (typeof ladder._isFetchFailure !== 'function') throw new Error('the fetch-failure classifier is not exported');
            const fetchShaped = [
                "npm ERR! 404 'gamestruct@1.7.0' is not in this registry.",
                'npm ERR! code EINTEGRITY',
                'npm ERR! 404 Not Found - GET https://registry.npmjs.org/gamestruct/-/gamestruct-1.7.0.tgz',
                'npm ERR! code EAI_AGAIN',
            ];
            for (const line of fetchShaped) {
                if (ladder._isFetchFailure(line) !== true) throw new Error('not classified as fetch-shaped: ' + line);
            }
            const ours = [
                'npm ERR! code ENOENT unable to read package.json from the tarball',
                'npm ERR! code ELIFECYCLE',
                '',
            ];
            for (const line of ours) {
                if (ladder._isFetchFailure(line) !== false) throw new Error('wrongly excused by the retry: ' + JSON.stringify(line));
            }
            pass(name);
        } catch (e) { flunk(name, e.message); }
    }

    // --- summary -----------------------------------------------------------

    fs.rmSync(seeds, { recursive: true, force: true });
    console.log(`\nPassed: ${results.passed}\nFailed: ${results.failed}`);
    process.exit(results.failed > 0 ? 1 : 0);
})();
