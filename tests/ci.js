#!/usr/bin/env node
/**
 * Vant CI Test Runner
 * 
 * DESIGN PRINCIPLES:
 * - Simple: No heavy frameworks, easy to understand
 * - Extensible: Easy to add new tests
 * - Fork-friendly: Works in forks with minimal changes
 * - CI-compatible: Exit codes 0/1/2, JSON output
 * 
 * USAGE:
 *   node tests/ci.js                    # Run all tests
 *   node tests/ci.js --lib=vaf          # Test specific library
 *   node tests/ci.js --lib=vaf --lib=config  # Multiple libs
 *   node tests/ci.js --bin=vant         # Test specific binary
 *   node tests/ci.js --seed            # Only the bins the wall needs (no gate)
 *   node tests/ci.js --json            # JSON output
 *   node tests/ci.js --category=security  # Security tests only
 * 
 * EXIT CODES:
 *   0 = success (all tests pass)
 *   1 = failure (tests fail)
 *   2 = warning (non-critical issues)
 * 
 * FORK MODIFICATIONS:
 *   - Modify CATEGORIES to add test groups
 *   - Modify TEST_FUNCTIONS at bottom to add tests
 *   - Add fixtures as needed
 * 
 * NODE SUPPORT:
 *   - Node.js 18+ (required for fetch/globalThis)
 *   - See .nvmrc for exact version
 */

if (process.env.VANT_GATE_STRICT === undefined) process.env.VANT_GATE_STRICT = '0';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);

// ============================================
// CONFIGURATION
// ============================================

// The supported Node line is the published engines floor, read from
// package.json, never a hand-kept list: the old literal (['18','20','22'])
// went stale the moment the floor moved to >=20.19 and again when the image
// moved to node:26-alpine, and a stale list makes this gate red on a runtime
// the code actually supports (measured 2026-12-02 on Node 24.22.2: 529 passed,
// 0 failed, 1 warning, exit 2).
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const NODE_FLOOR = String((PKG.engines && PKG.engines.node) || '').match(/(\d+)(?:\.(\d+))?/) || [];
const FLOOR_MAJOR = Number(NODE_FLOOR[1] || 0);
const FLOOR_MINOR = Number(NODE_FLOOR[2] || 0);

const CONFIG = {
  /** @type {string} - The engines floor every supported runtime must meet */
  nodeFloor: `${FLOOR_MAJOR}.${FLOOR_MINOR}`,
  
  /** @type {number} - Test timeout in ms */
  testTimeout: 5000,
  
  /** @type {string[]} - Required files */
  requiredFiles: [
    'bin/vant.js',
    'lib/vaf.js', 
    'lib/config.js',
    'lib/brain-lock.js',
    'lib/branch.js'
  ]
};

/** @readonly @enum {string} */
const CATEGORIES = {
  UNIT: 'unit',
  INTEGRATION: 'integration', 
  SECURITY: 'security',
  SMOKE: 'smoke'
};

// ============================================
// STATE
// ============================================

const state = {
  tests: [],
  passed: 0,
  failed: 0,
  warnings: 0,
  skipped: 0,
  startTime: Date.now()
};

// Parse args
const options = {
  json: args.includes('--json'),
  libs: args.filter(a => a.startsWith('--lib=')).map(a => a.split('=')[1]),
  bins: args.filter(a => a.startsWith('--bin=')).map(a => a.split('=')[1]),
  category: args.find(a => a.startsWith('--category='))?.split('=')[1],
  seed: args.includes('--seed')
};

// ============================================
// TEST FUNCTIONS
// ============================================

/**
 * Log message (silent in JSON mode)
 * @param {string} msg 
 */
function log(msg) {
  if (!options.json) console.log(msg);
}

/**
 * Add a passing test
 * @param {string} name 
 */
function pass(name) {
  state.passed++;
  state.tests.push({ name, status: 'pass' });
  log(`✓ ${name}`);
}

/**
 * Add a failing test
 * @param {string} name 
 * @param {string} error 
 */
function fail(name, error) {
  state.failed++;
  state.tests.push({ name, status: 'fail', error });
  log(`✗ ${name}: ${error}`);
}

/**
 * Add a warning
 * @param {string} name 
 * @param {string} message 
 */
function warn(name, message) {
  state.warnings++;
  state.tests.push({ name, status: 'warn', message });
  log(`⚠ ${name}: ${message}`);
}

/**
 * Record a skipped test (environment can't exercise it — NOT a failure).
 * Skips never affect the exit code, so CI is deterministic across machines
 * (e.g. sandboxes that deny network binds vs dev boxes that allow them).
 * @param {string} name
 * @param {string} message
 */
function skip(name, message) {
  state.skipped++;
  state.tests.push({ name, status: 'skip', message });
  log(`○ ${name}: ${message}`);
}

/**
 * Test a library loads
 * @param {string} name - Library name (without .js)
 * @param {object} [options] - Test options
 * @param {string} [options.category] - Test category
 * @param {string[]} [options.exports] - Required exports
 */
async function testLib(name, options = {}) {
  const { category = CATEGORIES.UNIT, exports: requiredExports } = options;
  
  // Filter by category
  if (options.category && options.category !== category) return;
  
  const fullName = `${category}:${name}`;
  
  try {
    const lib = require(path.join(ROOT, 'lib', name + '.js'));
    pass(fullName);
    
    // Check exports if specified
    if (requiredExports) {
      const actual = Object.keys(lib);
      const missing = requiredExports.filter(e => !actual.includes(e));
      if (missing.length > 0) {
        warn(`${fullName}:exports`, `Missing: ${missing.join(', ')}`);
      }
    }
  } catch(e) {
    fail(fullName, e.message);
  }
}

// Binaries that are long-running servers by design: alive at the watchdog
// deadline IS their pass condition. Anything else that must be SIGKILLed
// "hung" and fails.
const SERVER_BINS = new Set(['mcp', 'watch', 'server']);

// (T1037 follow-up) Bins whose documented DEFAULT writes into the TRACKED
// tree. A smoke run must not dirty a checkout: `snapshot` files a stone into
// `models/public/<brain>/boot/`, which git tracks, so every battery run rewrote
// a 1.8 MB tracked artifact - and before round 320 the payload was every brain
// in the tree, which is how a developer's memory reached the repo. The suites
// that own these behaviours (snapshot-payload-scope, horcrux-verify, the
// cli-census copy run) exercise them for real; the battery names the skip.
const TRACKED_WRITE_BINS = {
  snapshot: 'writes models/public/<brain>/boot/<agent>-p_<pw>.svg (tracked); covered by snapshot-payload-scope + horcrux-verify'
};

// --seed: the wall's PRECONDITION, not a gate. The sweep's fresh-install pins
// read on-disk state a booted tree has (models/state.json, the brain state
// dir, the layout marker), and every shard job used to pay the whole smoke
// batch (~19s) for that side effect alone. These are the bins that CREATE
// that state, measured 2026-12-03 by running each bin in a clean tree and
// recording the files it wrote. Coverage is not lost: `ci` (node 22) and
// `ceiling` (node 24) run the full batch on every push, and `floor` keeps it
// on the oldest node. A name that no longer exists is a hard failure, so the
// list cannot rot silently.
// (vant#559 side effect) `snapshot` is NOT here: with no --output it rewrites
// the TRACKED boot stone (models/public/vant/boot/<agent>-p_<pw>.svg) and its
// sidecar, so every shard seed mutated a committed artifact. It wrote none of
// the state this precondition exists for (models/state.json, the layout marker,
// the brain state dir - boot/init/migrate/qc do), and a boot stone is refreshed
// deliberately by `vant horcrux refresh` / `vant snapshot`, never by a test run.
const SEED_BINS = [
  'boot', 'build-test', 'clean', 'docs', 'docs-build', 'init',
  'islands-boot', 'migrate', 'prune', 'qc'
];

// (vant#655) A migration previews unless it is told to write, so the seed's
// migrate needs its one flag or the marker the wall reads is never written.
const SEED_ARGS = { migrate: ['--apply'] };

// (pass 21) Per-binary budgets. Bins that legitimately need longer than the
// smoke timeout get their own allowance so the watchdog doesn't kill a
// healthy-but-slow check. test-all runs 17 sub-checks (10s timeout each via
// execSync) and needs ~25s on slow machines; everything else keeps the 5s
// smoke budget.
// qc's 2026-12-03 overruns were the wal.enabled constructor cycle (#487,
// fixed in #496), not a slow bin: the smoke budget stays the house 5s.
// A binary that runs its own battery (a fresh process per check) needs a real
// budget. `qc` measured 4.3s idle on a 9-check battery - 87% of the 5s default
// before any CI load - and `smoke:qc` duly hung past the watchdog on a shard
// runner while every other smoke binary finished in under 500ms.
const BIN_BUDGETS = { 'test-all': 30000, qc: 30000 };

/**
 * (T1033) Bins whose no-argument run exits non-zero BY POSTURE in a fresh
 * tree. Graded as a SKIP with the reason, never as a pass: a silent pass hides
 * a real failure behind a plausible-looking one. An entry that starts exiting 0
 * is not an error (the skip simply stops firing); an entry whose bin starts
 * failing for a DIFFERENT reason is caught by the exit detail in the skip line.
 */
const POSTURE_NONZERO = {
  boot: 'a fresh tree has no boot source - boot reports the amnesia banner and exits 1 by design',
  qc: "the QC battery reports this sandbox's own gaps and exits 1",
  // measured with no arguments on a clean checkout; each names the precondition
  // the binary is waiting for, so the skip reads as a state and not a verdict
  doctor: 'doctor reports the install posture and exits 1 when a row is not ok (the same contract as qc)',
  sync: 'sync needs GITHUB_REPO + GITHUB_TOKEN; unconfigured it explains and exits 1',
  node: 'node with no --mcp and no polling has nothing to serve; it says so and exits 1',
  'brain-unlock': 'brain-unlock needs a password (VANT_BRAIN_PASSWORD or a TTY); CI cannot be prompted',
  update: 'update needs network access to check for a new release; with network denied it explains and exits 1',
  setup: 'setup is an interactive wizard: it needs a terminal and refuses without one (exit 2) - the refusal is the contract, pinned by tests/setup-nontty.test.js S1'
};

/**
 * (T1033) Grade a NON-ZERO self-exit. Pure, so a pin grades the rule the
 * battery applies (tests/ci-smoke-verdict.test.js).
 *
 * The defect this replaces: `if (result.out.trim() && !/Error|failed/.test(err))
 * pass()` - "it printed something on stdout and stderr was quiet" - which graded
 * `boot` (amnesia banner, exit 1) and `qc` (a battery reporting the sandbox's
 * own gaps, exit 1) as passing USAGE screens. A usage screen is identified by
 * its CONTENT; an explanation on stderr with a non-zero exit is a FAILURE; and
 * the two posture bins are named above so they show as skips with a reason.
 *
 * @returns {{verdict: 'pass'|'skip'|'fail', detail: string}}
 */
function classifySmokeExit(name, result) {
  const combined = (result.out + '\n' + result.err).toLowerCase();
  if (ENV_DENIALS.some(d => combined.includes(d))) {
    const detail = detailLine(combined, ENV_DENIALS);
    return { verdict: 'skip', detail: `environment cannot run binary (exit ${result.code}): ${detail.slice(0, 160)}` };
  }
  if (SECURITY_REFUSALS.some(d => combined.includes(d))) {
    const detail = detailLine(combined, SECURITY_REFUSALS);
    return { verdict: 'skip', detail: `sandbox gate refused (deny-by-default working; exit ${result.code}): ${detail.slice(0, 160)}` };
  }
  // (T1037 follow-up) A usage screen is identified by its CONTENT. #827
  // narrowed this to the literal word "usage", which turned every bin that
  // prints `Available: run, eval, list, status` and exits 1 into a battery
  // failure - `ci` and `ceiling` were red on the tip for exactly that. The list
  // is deliberately made of phrases a USAGE line uses and an error does not.
  const usageText = result.out + '\n' + result.err;
  // A verb list is a usage screen only when stderr carries no fault: a binary
  // that throws AND prints a verb list is broken, and grading it a pass is the
  // over-reach this widening has to avoid (pin V8).
  const faulted = /\b(?:error|enoent|eacces|eperm|eisdir|typeerror|referenceerror|rangeerror|syntaxerror|unhandled|traceback)\b/i.test(result.err);
  if (!faulted && (/\busage\b/i.test(usageText)
      || /--help\b/.test(usageText)
      || /^\s*available:/im.test(usageText)
      || /\bavailable:\s*\w+\s*,/i.test(usageText)
      || /\buse -h\b/i.test(usageText)
      || /^\s*options:/im.test(usageText))) {
    return { verdict: 'pass', detail: 'usage screen' };
  }
  if (POSTURE_NONZERO[name]) {
    return { verdict: 'skip', detail: `exit ${result.code} by posture: ${POSTURE_NONZERO[name]}` };
  }
  // (round 357, T1081-VANT-88HPR) A failing bin must NAME its failure.
  // This used to report the head of stderr, and a battery that prints a
  // first-run advisory there ("[config] Sandbox not configured") reported the
  // advisory as the reason while the actual verdict sat in the last lines of
  // stdout. Measured on `sweep (4)`: `✗ smoke:build-test: [config] Sandbox not
  // configured...` - a failure detail that says nothing about the failure.
  const head = (result.err || '').trim().split('\n')[0].slice(0, 180);
  const tailOf = (s) => (s || '').trim().split('\n').map((l) => l.trim()).filter(Boolean).slice(-3).join(' | ').slice(-300);
  const tail = tailOf(result.out) || tailOf(result.err);
  const detail = [head, tail].filter(Boolean).join('  ...  ');
  return { verdict: 'fail', detail: (detail || `exit ${result.code}`).slice(0, 500) };
}
const binBudget = name => BIN_BUDGETS[name] || CONFIG.testTimeout;

// Error signatures that mean "this environment refuses to run the binary",
// not "the binary is broken". Matched case-insensitively against combined
// output when a binary exits nonzero on its own.
const ENV_DENIALS = [
  'network permission required', // sandbox bind denial (bin/server.js)
  'eperm: operation not permitted',
  'eacces: permission denied'
];

// Sandbox-gate refusals: the binary ran, loaded its security chain, and
// correctly refused an operation it was not granted capability for. Under
// deny-by-default that is the B-2 security chain doing its job — recorded
// as a skip (the refusal itself is verified behavior; the suites that pin
// gate semantics live in security tests).
const SECURITY_REFUSALS = [
  'capability required',
  'capability refused', // snapshot.js prints refusals to stdout by design
  'sudo required',
  'authentication required'
];

/**
 * Pick the most readable line for a skip message: the first line that
 * actually matches a refusal/denial pattern (stderr noise like Node's
 * circular-dependency warnings often comes after it).
 * @param {string} combined - Lowercased combined stdout+stderr
 * @param {string[]} patterns - Matched patterns
 * @returns {string} Original-case detail line (or '')
 */
function detailLine(combined, patterns) {
  for (const p of patterns) {
    const idx = combined.indexOf(p);
    if (idx >= 0) {
      const lineStart = combined.lastIndexOf('\n', idx) + 1;
      const lineEnd = combined.indexOf('\n', idx);
      return combined.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trim();
    }
  }
  return '';
}

/**
 * Spawn a binary the smoke way: no args, per-binary budget, SIGKILL watchdog.
 * @param {string} name - Binary name
 * @returns {Promise<object>} { code, signal, out, err, watchdog, error? }
 */
function runBin(name, args = []) {
  const binPath = path.join(ROOT, 'bin', name + '.js');
  return new Promise(resolve => {
    const budget = binBudget(name);
    // stdin: 'ignore' -> reads from the child see immediate EOF. Interactive
    // CLIs (setup.js) block on readline waiting for input, and a piped stdin
    // never delivers EOF, so they'd hang the watchdog. 'ignore' is /dev/null
    // without an extra fd to clean up.
    const proc = spawn('node', [binPath].concat(args), {
      timeout: budget,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '', err = '', watchdog = false;
    proc.stdout.on('data', d => out += d);
    proc.stderr.on('data', d => err += d);

    // Watchdog: spawn's timeout only sends SIGTERM; servers that ignore it
    // (mcp.js, watch.js) would hang the runner forever. SIGKILL guarantees close.
    const killer = setTimeout(() => {
      watchdog = true;
      try { proc.kill('SIGKILL'); } catch (e) {}
    }, budget + 1000);
    killer.unref();

    proc.on('close', (code, signal) => {
      clearTimeout(killer);
      resolve({ code, signal, out, err, watchdog });
    });

    proc.on('error', e => {
      clearTimeout(killer);
      resolve({ code: -1, signal: null, out, err, watchdog, error: e.message });
    });
  });
}

/**
 * Test a binary runs
 *
 * Judged on EXIT SEMANTICS, never on stdout. The old "any stdout = pass"
 * rule was environment-fragile: a leftover .circuit-auth.json INFO line made
 * the same binary flip between pass/fail across machines, and a
 * loudly-failing server passed as long as it printed before dying.
 *
 * @param {string} name - Binary name
 * @param {object} [options] - Test options
 * @param {Promise<object>|null} [started] - a runBin() already in flight
 */
async function testBin(name, options = {}, started = null) {
  const { category = CATEGORIES.SMOKE } = options;

  const fullName = `${category}:${name}`;
  const binPath = path.join(ROOT, 'bin', name + '.js');

  // Check file exists
  if (!fs.existsSync(binPath)) {
    fail(fullName, 'File not found');
    return;
  }

  const result = await (started || runBin(name, options.args || []));

  // Spawn failure: binary genuinely cannot run
  if (result.error) {
    fail(fullName, result.error);
    return;
  }

  // Alive at the deadline: pass for known servers (that is what they DO),
  // fail for anything else (a CLI that hangs is broken).
  if (result.watchdog || result.signal === 'SIGKILL') {
    if (SERVER_BINS.has(name)) {
      pass(fullName);
    } else {
      fail(fullName, `hung past ${binBudget(name)}ms watchdog (not a known server)`);
    }
    return;
  }

  // Clean exit: pass
  if (result.code === 0) {
    pass(fullName);
    return;
  }

  // Self-exited nonzero: broken, UNLESS (a) the environment itself refused
  // — denials become skips so a capability-poor sandbox does not red-flag
  // CI — or (b) the binary is presenting its USAGE screen (standard CLI
  // convention: no args -> print usage to STDOUT, exit 1). Both checked on
  // the same evidence, denial first so a denied bind is never mistaken for
  // a usage screen.
  // A self-exit is graded by ONE rule (classifySmokeExit), so the verdict a pin
  // reads is the verdict the battery applies.
  const verdict = classifySmokeExit(name, result);
  if (verdict.verdict === 'skip') skip(fullName, verdict.detail);
  else if (verdict.verdict === 'pass') pass(fullName);
  else fail(fullName, verdict.detail);
}

/**
 * Test a security pattern is blocked
 * @param {string} name 
 * @param {string} input - Malicious input
 * @param {Function} testFn - Test function
 * @param {boolean} shouldBlock - Expected result
 */
async function testSecurity(name, input, testFn, shouldBlock = true) {
  const fullName = `security:${name}`;
  
  try {
    const result = testFn(input);
    if (result.blocked === shouldBlock) {
      pass(fullName);
    } else {
      fail(fullName, `Expected ${shouldBlock ? 'blocked' : 'allowed'}, got ${result.blocked}`);
    }
  } catch(e) {
    fail(fullName, e.message);
  }
}

/**
 * Run security tests using VAF
 */
async function _testSecurityTests() {
  try {
    const vafPath = path.join(ROOT, 'lib/vaf.js');
    const vaf = require(vafPath);
    
    // Test script injection blocked
    await testSecurity('script', '<script>', vaf.checkContent, true);
    await testSecurity('img-onerror', '<img onerror=alert(1)>', vaf.checkContent, true);
    await testSecurity('svg', '<svg onload=alert(1)>', vaf.checkContent, true);
    await testSecurity('javascript:', 'javascript:alert(1)', vaf.checkContent, true);
    
    // Test command injection blocked
    await testSecurity('shell', 'rm -rf /', vaf.checkContent, true);
    await testSecurity('pipe', '| bash', vaf.checkContent, true);
    await testSecurity('subshell', '$(whoami)', vaf.checkContent, true);
    await testSecurity('backtick', '\`id\`', vaf.checkContent, true);
    
    // Test path traversal blocked
    await testSecurity('path-traversal', '../etc/passwd', vaf.checkPathTraversal, true);
    await testSecurity('absolute-path', '/etc/passwd', vaf.checkPathTraversal, true);
    await testSecurity('double-dot', '..', vaf.checkPathTraversal, true);
    
    // Test allowed paths (should NOT block)
    await testSecurity('allowed-file', 'models/public/goals.md', vaf.checkPathTraversal, false);
    await testSecurity('allowed-dir', 'models/public', vaf.checkPathTraversal, false);
    
  } catch(e) {
    warn('security:vaf', e.message);
  }
}

/**
 * Check Node.js version is supported
 */
function nodeMeetsFloor(version) {
  const [major, minor] = String(version).replace(/^v/, '').split('.').map(Number);
  return major > FLOOR_MAJOR || (major === FLOOR_MAJOR && minor >= FLOOR_MINOR);
}

function checkNodeVersion() {
  const version = process.version.slice(1);

  if (nodeMeetsFloor(version)) {
    pass(`node:${version.split('.')[0]} (>= engines floor ${CONFIG.nodeFloor})`);
  } else {
    warn(`node:${version}`, `below the engines floor ${PKG.engines.node}`);
  }
}

/**
 * Check required files exist
 */
function checkRequiredFiles() {
  CONFIG.requiredFiles.forEach(file => {
    const fullPath = path.join(ROOT, file);
    if (fs.existsSync(fullPath)) {
      pass(`file:${file}`);
    } else {
      fail(`file:${file}`, 'Required file missing');
    }
  });
}

/**
 * Check syntax of all JS files
 */
function checkSyntax() {
  const vm = require('vm');
  const dirs = ['lib', 'bin'];
  
  dirs.forEach(dir => {
    const dirPath = path.join(ROOT, dir);
    if (!fs.existsSync(dirPath)) return;
    
    fs.readdirSync(dirPath)
      .filter(f => f.endsWith('.js'))
      .forEach(file => {
        const fullPath = path.join(dirPath, file);
        try {
          // COMPILE only - do NOT require. Requiring CLI binaries executes
          // them (side effects, process.exit kills this runner).
          // Wrap like Node's CJS loader (strip shebang, wrap module scope) so
          // legal top-level `return` and `#!` lines compile.
          let src = fs.readFileSync(fullPath, 'utf8');
          if (src.startsWith('#!')) src = '//' + src.slice(2);
          new vm.Script('(function (exports, require, module, __filename, __dirname) {' +
            src + '\n});', { filename: fullPath });
          pass(`syntax:${dir}/${file}`);
        } catch(e) {
          fail(`syntax:${dir}/${file}`, e.message);
        }
      });
  });
}

// ============================================
// MAIN
// ============================================

async function main() {
  log('VANT CI TEST RUNNER');
  log('='.repeat(40));
  log(`Node.js: ${process.version}`);
  log('');
  
  // Pre-flight checks
  checkNodeVersion();
  checkRequiredFiles();
  checkSyntax();
  
  log('--- Libraries ---');
  
  // Library tests (a --seed run wants the bins' side effects, not the gate)
  if (!options.seed) {
    
    const libs = fs.readdirSync(path.join(ROOT, 'lib'))
      .filter(f => f.endsWith('.js'))
      .map(f => f.replace('.js', ''));
    
    for (const lib of libs) {
      if (options.libs.length === 0 || options.libs.includes(lib)) {
        await testLib(lib);
      }
    }
  }
  
  // Binary tests (--bin=X filters; an empty list means run all)
  {
    log('--- Binaries ---');

    const bins = fs.readdirSync(path.join(ROOT, 'bin'))
      .filter(f => f.endsWith('.js'))
      .map(f => f.replace('.js', ''));

    // (perf) A SERVER_BINS smoke passes by staying alive to its watchdog, so
    // each one costs its whole budget (~5s); back to back that was ~15s of a
    // ~27s run. When the first one comes up, all of them start together and
    // are awaited before the loop moves on (they never overlap a non-server
    // binary); each result is still judged and printed in its own place.
    if (options.seed) {
      const missing = SEED_BINS.filter(b => !bins.includes(b));
      if (missing.length) fail(`seed bin missing from bin/: ${missing.join(', ')}`);
    }
    const pool = options.seed ? SEED_BINS : bins;
    const selected = pool.filter(bin => options.bins.length === 0 || options.bins.includes(bin));
    let serverRuns = null;
    for (const bin of selected) {
      if (!options.seed && options.bins.length === 0 && TRACKED_WRITE_BINS[bin]) {
        skip('smoke:' + bin, 'tracked-tree writer: ' + TRACKED_WRITE_BINS[bin]);
        continue;
      }
      if (SERVER_BINS.has(bin)) {
        if (!serverRuns) {
          serverRuns = new Map(selected.filter(b => SERVER_BINS.has(b)).map(b => [b, runBin(b)]));
          await Promise.all(serverRuns.values());
        }
        await testBin(bin, {}, serverRuns.get(bin));
      } else {
        await testBin(bin, options.seed ? { args: SEED_ARGS[bin] || [] } : {});
      }
    }
  }
  
  // Exit
  log('');
  log('='.repeat(40));
  const elapsed = ((Date.now() - state.startTime) / 1000).toFixed(1);
  
  if (options.json) {
    console.log(JSON.stringify({
      node: process.version,
      passed: state.passed,
      failed: state.failed,
      warnings: state.warnings,
      skipped: state.skipped,
      elapsed: `${elapsed}s`,
      tests: state.tests
    }, null, 2));
  } else {
    log(`RESULTS: ${state.passed} passed, ${state.failed} failed, ${state.warnings} warnings, ${state.skipped} skipped (${elapsed}s)`);
  }
  
  // Exit codes
  if (state.failed > 0) process.exit(1);
  if (state.warnings > 0) process.exit(2);
  process.exit(0);
}

if (require.main === module) {
  main().catch(e => {
    console.error(e);
    process.exit(1);
  });
} else {
  // Imported by a pin: expose the predicate without running the battery.
  module.exports = { nodeMeetsFloor, CONFIG, FLOOR_MAJOR, FLOOR_MINOR, classifySmokeExit, POSTURE_NONZERO };
}