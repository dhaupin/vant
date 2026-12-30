/**
 * Vant Test Runner
 * 
 * Modes:
 *   smoke     - Quick sanity checks (default)
 *   core      - Brain, storage, core modules
 *   full      - All 500+ tests
 * 
 * Usage:
 *   vant test           # smoke tests
 *   vant test smoke    # same as above
 *   vant test core     # brain + storage + core
 *   vant test full     # everything
 */

const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');

const DIR = path.join(__dirname, '..');
// (T1037 follow-up) wave 20 (cff2a8c5, vant#277) renamed the repo-root
// `test/` to `tests/` and this path was missed: every mode (`vant test`,
// `vant test core`, `vant test full`) resolved a directory that does not exist,
// so `full` found no suites at all and `smoke`/`core` reported their five
// named files as failures. The battery's `smoke:test-core` line was the only
// receipt, and it read like five broken suites rather than one broken path.
const TEST_DIR = path.join(DIR, 'tests');

// Test groupings
const TEST_MODES = {
    smoke: [
        'health.test.js',
        'error.test.js',
        'stego.test.js',
        'event.test.js',
        'config.test.js',
    ],
    core: [
        'brain.test.js',
        'storage.test.js',
        'sandbox.test.js',
        'event.test.js',
        'audit.test.js',
        'config.test.js',
    ],
    full: []  // Filled dynamically
};

// Tests that need external test runners (mocha/jest) - skip in standalone mode
const SKIP_TESTS = [
    // No skipped tests - all converted to standard format
];

function getFullSuite() {
    // (pass 20) Fresh installs / npm packages ship without tests/ — readdirSync
    // crashed with a raw ENOENT before the "No tests found" message could
    // help. Treat a missing test dir as an empty suite; the mode loop below
    // then reports a clean "no tests" result instead of stack-tracing.
    if (!fs.existsSync(TEST_DIR)) return [];
    // Collect all .test.js and *-test.js files, excluding skip list
    const files = fs.readdirSync(TEST_DIR)
        .filter(f => (f.endsWith('.test.js') || f.endsWith('-test.js')) && !SKIP_TESTS.includes(f))
        .sort();
    return files;
}

// Fill in full mode
TEST_MODES.full = getFullSuite();

function printBanner(title) {
    console.log('');
    console.log('╔' + '═'.repeat(50) + '╗');
    console.log('║ ' + title.padEnd(48) + '║');
    console.log('╚' + '═'.repeat(50) + '╝');
}

function runTestFile(filename) {
    const filepath = path.join(TEST_DIR, filename);
    try {
        execSync(`node "${filepath}"`, { 
            cwd: DIR, 
            stdio: 'pipe',
            timeout: 30000,
            env: { ...process.env, VANT_GATE_STRICT: process.env.VANT_GATE_STRICT ?? '0' }
        });
        return { name: filename, passed: true, output: '' };
    } catch (e) {
        return { 
            name: filename, 
            passed: false, 
            output: e.stdout?.toString() || e.message 
        };
    }
}

async function runTests(mode = 'smoke') {
    const tests = Object.prototype.hasOwnProperty.call(TEST_MODES, mode) ? TEST_MODES[mode] : undefined;
    if (!tests) {
        console.error(`Unknown mode: ${mode}`);
        console.error('Usage: vant test [smoke|core|full]');
        console.error(`Available modes: ${Object.keys(TEST_MODES).join(', ')}`);
        console.error('Run `vant test --help` for usage.');
        process.exit(2);
    }
    
    printBanner(`Vant Test Suite: ${mode.toUpperCase()}`);
    if (tests.length === 0) {
        // (pass 20) Install without tests/ (npm package, fresh clone subset):
        // fail with guidance, not a stack trace.
        console.log(`No test files found in ${TEST_DIR}`);
        console.log('\nThe tests/ directory ships with the repo, not npm installs.');
        console.log('Clone https://github.com/dhaupin/vant to run the suite.');
        process.exit(1);
    }
    console.log(`Running ${tests.length} test files...\n`);
    
    let passed = 0, failed = 0;
    const results = [];
    
    for (const testFile of tests) {
        process.stdout.write(`  ${testFile}... `);
        const result = runTestFile(testFile);
        
        if (result.passed) {
            console.log('✓');
            passed++;
        } else {
            console.log('✗');
            failed++;
            results.push({ file: testFile, error: result.output.slice(0, 200) });
        }
    }
    
    printBanner('Results');
    console.log(`  Passed:  ${passed}`);
    console.log(`  Failed:  ${failed}`);
    console.log(`  Total:   ${passed + failed}`);
    
    if (failed > 0) {
        console.log('\nFailed tests:');
        results.forEach(r => console.log(`  - ${r.file}`));
        process.exit(1);
    }
    
    if (mode === 'full') {
        console.log(`\n✅ Full suite: ${passed} tests passed`);
    }
}

// CLI args
const args = process.argv.slice(2);
// (pass 92) -h/--help documents the modes instead of 'Unknown mode' + exit 1.
if (args.includes('-h') || args.includes('--help') || args[0] === 'help') {
    console.log('Usage: vant test [smoke|core|full]');
    console.log('');
    console.log('Modes:');
    for (const m of Object.keys(TEST_MODES)) {
        console.log('  ' + m.padEnd(8) + TEST_MODES[m].length + ' test file(s)');
    }
    process.exit(0);
}
const _testFlag = args.find((a) => String(a).startsWith('-'));
if (_testFlag) {
    console.error('Unknown option: ' + _testFlag);
    console.error('Usage: vant test [smoke|core|full]');
    console.error('Run `vant test --help` for usage.');
    process.exit(2);
}
if (args.length > 1) {
    console.error('Unexpected argument: ' + args[1]);
    console.error('Usage: vant test [smoke|core|full]');
    console.error('Run `vant test --help` for usage.');
    process.exit(2);
}
const mode = args[0] || 'smoke';
runTests(mode);