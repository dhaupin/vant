#!/usr/bin/env node
/**
 * Vant Validate CLI
 * Schema enforcement + audit
 */

// -h/--help: show help and exit
const args = process.argv.slice(2);
const USAGE = 'Usage: vant validate [--check|--schema|--ledger|--circuits]';
if (args.includes('-h') || args.includes('--help') || args[0] === 'help') {
    console.log(USAGE);
    console.log('');
    console.log('  --check     Run the full validation (schema + audit + circuits)');
    console.log('  --schema    Print valid/invalid for the brain schemas');
    console.log('  --ledger    Print the last 10 audit entries');
    console.log('  --circuits  Print the sync circuit breakers as JSON');
    console.log('');
    console.log('Exit: 0 passed/printed, 1 refused, 2 usage error.');
    process.exit(0);
}

// Whole-argv validation: one action flag only, no stray or unknown tokens.
const ALLOWED = new Set(['--check', '--schema', '--ledger', '--circuits']);
const bad = args.find((a) => !ALLOWED.has(a));
if (bad) {
    console.error('validate: unknown argument "' + bad + '"');
    console.error(USAGE);
    process.exit(2);
}
if (args.length > 1) {
    console.error('validate: unexpected argument "' + args[1] + '" (choose one action)');
    console.error(USAGE);
    process.exit(2);
}

const path = require('path');
const DIR = path.join(__dirname, '..');

const action = args[0];

async function run() {
    const schema = require(path.join(DIR, 'lib', 'schema'));
    const audit = require(path.join(DIR, 'lib', 'audit'));
    const sync = require(path.join(DIR, 'lib', 'sync'));
    
    if (!action || action === '--check') {
        console.log(`
╔═══════════════════════════════════════╗
║        Vant Validate                ║
╚═══════════════════════════════════════╝
`);
        
        // Schema check
        console.log('\n[Schema]');
        const schemaResult = schema.isValid();
        if (schemaResult.valid) {
            console.log('  ✓ All schemas valid');
        } else {
            console.log('  ✗ Validation failed:');
            for (const r of schemaResult.results) {
                if (!r.valid) {
                    // validateFile's not-found / bad-name / parse-error
                    // results carry a single `error` (no `errors` array, no
                    // `file`); reading `.errors.join` on them crashed the
                    // whole command with a TypeError.
                    const why = Array.isArray(r.errors) ? r.errors.join(', ') : String(r.error || 'invalid');
                    console.log('    ' + (r.file || 'schema') + ': ' + why);
                }
            }
        }
        
        // Audit check
        console.log('\n[Audit]');
        const auditHealth = audit.healthCheck();
        if (auditHealth.healthy) {
            console.log('  ✓ Ledger sound (' + auditHealth.entries + ' entries)');
        } else {
            console.log('  ✗ Issues:');
            const issues = auditHealth.issues || [];
            for (const issue of issues) {
                console.log('    ' + issue);
            }
        }
        
        // Circuit breaker check
        console.log('\n[Circuit Breaker]');
        const circuits = sync.getAllCircuits();
        let hasOpen = false;
        for (const [provider, state] of Object.entries(circuits.providers || {})) {
            if (state.open) {
                console.log('  ⚠ ' + provider + ': OPEN');
                hasOpen = true;
            } else if (state.failures > 0) {
                console.log('  ~ ' + provider + ': ' + state.failures + ' failures');
            }
        }
        if (!hasOpen) {
            console.log('  ✓ All circuits closed');
        }
        
        process.exit(schemaResult.valid ? 0 : 1);
    }
    
    if (action === '--schema') {
        const result = schema.isValid();
        console.log(result.valid ? 'valid' : 'invalid');
        process.exit(result.valid ? 0 : 1);
    }
    
    if (action === '--ledger') {
        // (round 56) getLedger() takes no argument and returns the LEDGER
        // OBJECT `{version, entries}`. This read it as an array (`entries.length`,
        // `for…of`), so `vant validate --ledger` printed 'Last undefined entries:'
        // and then threw 'entries is not iterable' with exit 1 - the documented
        // command could never work. Read `.entries`, and keep a torn ledger an
        // explicit refusal that names the recovery path instead of a stack trace.
        let ledger;
        try {
            ledger = audit.getLedger();
        } catch (e) {
            console.error('✗ audit ledger unreadable: ' + (e.code || 'E_AUDIT_LEDGER_CORRUPT'));
            console.error('  ' + e.message);
            console.error('  recovery: audit.recoverLedger() quarantines the torn bytes (as .corrupt-* evidence) and reopens a writable trail');
            process.exit(1);
        }
        const all = ledger && Array.isArray(ledger.entries) ? ledger.entries : [];
        const last = all.slice(-10);
        console.log('Last ' + last.length + ' of ' + all.length + ' entries:');
        for (const e of last) {
            const ts = e && typeof e.timestamp === 'string' ? e.timestamp.substring(11, 19) : '--:--:--';
            const actionName = (e && e.action) || '(no action)';
            const hash = e && e.hash ? ' [' + String(e.hash).slice(0, 8) + ']' : '';
            console.log('  ' + ts + ' ' + actionName + hash);
        }
        process.exit(0);
    }
    
    if (action === '--circuits') {
        const circuits = sync.getAllCircuits();
        console.log(JSON.stringify(circuits, null, 2));
        process.exit(0);
    }
    
    console.log('Usage: vant validate [--check|--schema|--ledger|--circuits]');
    process.exit(2);
}

run().catch(e => {
    console.error('Error:', e.message);
    process.exit(1);
});