#!/usr/bin/env node
/**
 * Vant Transform CLI
 *
 * Usage:
 *   vant transform gather [--brains <a,b>]           # Gather basic data
 *   vant transform full [--brains <a,b>]             # Gather EVERYTHING (full state)
 *   vant transform horcrux <svg> <pass> [--brains <a,b>] [--allow-secrets]
 *   vant transform backup [--brains <a,b>]           # Full backup to JSON
 *   vant transform extract <horcrux.svg|horcrux.json> [pass]
 *   vant transform restore <horcrux.svg|horcrux.json> [pass]
 *   vant transform status                            # Show security status
 *
 * (pass 30) extract/restore use the REAL lib API: transform.fromHorcrux()
 * (handles .svg stego + .json, filename p_<pw>, VANT_BRAIN_PASSWORD) +
 * transform.restore() — which IS the full restore since the 0.8.6 payload
 * unwrap fix. The old code called transform.fromSvg()/restoreFull(), which
 * do not exist in lib/transform.js exports; both cases could only ever
 * throw "transform.fromSvg is not a function".
 */

const transform = require('../lib/transform');

const args = process.argv.slice(2);
// (pass 92) -h/--help prints the subcommands instead of falling into the
// dispatch switch as an unknown command and exiting 1.
if (args[0] === '-h' || args[0] === '--help' || args[0] === 'help' || args.includes('-h') || args.includes('--help')) {
    console.log('Usage: vant transform <command>');
    console.log('');
    console.log('  gather [--brains <a,b>]            Gather basic data');
    console.log('  full [--brains <a,b>]              Gather EVERYTHING (full state)');
    console.log('  horcrux <svg> <pass> [--brains <a,b>] [--allow-secrets]  Create horcrux (SVG embed)');
    console.log('  backup [--brains <a,b>]            Full backup to JSON');
    console.log('');
    console.log('  --brains <a,b>: issue #219 payload scope - captures ONLY those');
    console.log('  brains. Without it, the gather bundles ALL brains in the install');
    console.log('  (file bodies included), not just those in state.json.');
    console.log('  --allow-secrets: horcrux only; override the seal scan that refuses');
    console.log('  live credentials. Use only for a deliberate private stone.');
    console.log('');
    console.log('  extract <horcrux.svg|horcrux.json> [password]   Decode horcrux, print data');
    console.log('  restore <horcrux.svg|horcrux.json> [password]   Decode + full restore');
    console.log('  status                                           Show security status');
    process.exit(0);
}
const command = args[0];
if (command && String(command).startsWith('-')) {
    console.error('Unknown option: ' + command);
    console.error('Usage: vant transform <command>');
    process.exit(2);
}

// (issue #219 CLI closure — the Cairn gap from prestruct) THE PAYLOAD
// FILTER on the transform face: --brains <a,b> scopes WHICH brains the
// gather captures. The lib law has supported the allowlist since issue
// #219 (transform.gather({ brains }) scopes both the storage walk AND
// the mode inventory), and `vant snapshot` + `vant horcrux` expose it —
// but this file passed nothing through, so `vant transform gather` and
// friends deliberately captured ALL brains in the install ("snapshot
// captures all brains, not just those in state.json") with no CLI
// filter. Same output contract as snapshot.js: an empty --brains value
// is a caller error (refuser, exit 1), and only the gather verbs
// (gather/full/horcrux/backup) take the filter.
function parseBrainsFilter(argv) {
    const idx = argv.indexOf('--brains');
    if (idx === -1) return null;
    const names = String(argv[idx + 1] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (names.length === 0) {
        console.error('❌ --brains resolved to zero names');
        process.exit(1);
    }
    console.log('Payload scope:', 'only ' + names.join(', '));
    return names;
}

/** Strict whole-argv validation: unknown flags, missing option values and
 *  unexpected positionals are usage errors before any gather/write/restore. */
function parseTransformArgs({ values = [], bools = [], maxPositionals = 0 } = {}) {
    const valueSet = new Set(values);
    const boolSet = new Set(bools);
    const positionals = [];
    const options = {};
    for (let i = 1; i < args.length; i++) {
        const a = args[i];
        if (valueSet.has(a)) {
            const v = args[++i];
            if (v === undefined || String(v).startsWith('-')) {
                console.error('Option ' + a + ' needs a value');
                console.error('Run: vant transform --help');
                process.exit(2);
            }
            options[a] = v;
        } else if (boolSet.has(a)) {
            options[a] = true;
        } else if (String(a).startsWith('-')) {
            console.error('Unknown option: ' + a);
            console.error('Run: vant transform --help');
            process.exit(2);
        } else {
            positionals.push(a);
        }
    }
    if (positionals.length > maxPositionals) {
        console.error('Unexpected argument: ' + positionals[maxPositionals]);
        console.error('Run: vant transform --help');
        process.exit(2);
    }
    return { positionals, options };
}

async function main() {
    switch (command) {
        case 'gather': {
            parseTransformArgs({ values: ['--brains'], maxPositionals: 0 });
            console.log('=== GATHERING DATA ===');
            const brains = parseBrainsFilter(args);
            const data = await transform.gather(brains ? { brains } : {});
            console.log(JSON.stringify(data, null, 2));
            break;
        }

        case 'full': {
            parseTransformArgs({ values: ['--brains'], maxPositionals: 0 });
            console.log('=== GATHERING FULL STATE ===');
            const brains = parseBrainsFilter(args);
            const data = await transform.gather(brains ? { full: true, brains } : { full: true });
            console.log('Keys:', Object.keys(data));
            console.log('Size:', JSON.stringify(data).length, 'bytes');
            console.log(JSON.stringify(data, null, 2));
            break;
        }

        case 'horcrux':
        case 'full-horcrux': {
            const parsed = parseTransformArgs({ values: ['--brains'], bools: ['--allow-secrets'], maxPositionals: 2 });
            const svgPath = parsed.positionals[0] || './vant-brain-horcrux.svg';
            const password = parsed.positionals[1];
            if (!password) {
                console.log('❌ Password required');
                console.log('Usage: vant transform horcrux <path> <password> [--brains <a,b>] [--allow-secrets]');
                console.log('   Or set VANT_BRAIN_PASSWORD env var');
                process.exit(2);
            }
            console.log('=== CREATING HORCRUX ===');
            console.log('SVG:', svgPath);
            // (#792) A stone needs an explicit payload scope: this face mints
            // stones, so the multi-brain tree refusal applies here too (the
            // dump verbs below keep their documented full sweep).
            const scopeGiven = Object.prototype.hasOwnProperty.call(parsed.options, '--brains');
            const scopeArg = scopeGiven ? parsed.options['--brains'] : null;
            if (scopeGiven && !scopeArg) {
                console.error('❌ --brains needs a value: <names> or all');
                process.exit(1);
            }
            let scope;
            try {
                scope = transform.resolveStoneScope(scopeArg);
            } catch (e) {
                console.error('❌ ' + e.message);
                process.exit(1);
            }
            if (scope.scope === 'all') {
                console.log('Payload scope: every brain (' + scope.available.length + ')');
            } else if (scope.scope === 'list') {
                console.log('Payload scope: only ' + scope.brains.join(', '));
            } else {
                console.log('Payload scope: ' + scope.brains.join(', ')
                    + ' (the only brain here; --brains all captures every brain)');
            }
            // CLI parity with `vant horcrux create --allow-secrets`: the seal
            // scan refuses a live credential by default, and this is the
            // operator's deliberate override for a private stone.
            const allowSecrets = parsed.options['--allow-secrets'] === true;
            if (allowSecrets) console.log('Credential scan: OVERRIDDEN by --allow-secrets');
            const result = await transform.toHorcrux(svgPath, scope.brains
                ? { password, brains: scope.brains, allowSecrets }
                : { password, allowSecrets });
            console.log('Result:', result);
            break;
        }

        case 'backup': {
            parseTransformArgs({ values: ['--brains'], maxPositionals: 0 });
            console.log('=== FULL BACKUP ===');
            const brains = parseBrainsFilter(args);
            const backup = await transform.toBackup(brains ? { brains } : {});
            console.log(JSON.stringify(backup, null, 2));
            break;
        }

        case 'status': {
            parseTransformArgs({ maxPositionals: 0 });
            console.log('=== SECURITY STATUS ===');
            const status = transform.getLayerStatus();
            console.log(JSON.stringify(status, null, 2));
            break;
        }

        case 'extract': {
            const parsed = parseTransformArgs({ maxPositionals: 2 });
            const extractPath = parsed.positionals[0];
            if (!extractPath) {
                console.log('❌ Path required');
                console.log('Usage: vant transform extract <horcrux.svg|horcrux.json> [password]');
                process.exit(2);
            }
            console.log('=== EXTRACT FROM HORCRUX ===');
            console.log('Path:', extractPath);
            const opts = parsed.positionals[1] ? { password: parsed.positionals[1] } : {};
            const extracted = await transform.fromHorcrux(extractPath, opts);
            console.log('Keys:', Object.keys(extracted));
            console.log(JSON.stringify({ ...extracted, raw: undefined }, null, 2));
            break;
        }

        case 'restore': {
            const parsed = parseTransformArgs({ maxPositionals: 2 });
            const restorePath = parsed.positionals[0];
            if (!restorePath) {
                console.log('❌ Path required');
                console.log('Usage: vant transform restore <horcrux.svg|horcrux.json> [password]');
                process.exit(2);
            }
            console.log('=== RESTORE FROM HORCRUX ===');
            console.log('Path:', restorePath);
            const opts = parsed.positionals[1] ? { password: parsed.positionals[1] } : {};
            // (pass 30) restore() is the full restore: decode → validate →
            // restore every section. Legacy brain data is rejected with
            // E_LEGACY_FORMAT and a migrateLegacyBrainStorage hint.
            const data = await transform.fromHorcrux(restorePath, opts);
            const restored = await transform.restore(data);
            console.log('Restored:', restored.restored.join(', '));
            if (restored.errors.length) {
                console.log('Errors:', JSON.stringify(restored.errors, null, 2));
                process.exit(1);
            }
            break;
        }

        default:
            console.log('Vant Transform CLI');
            console.log('');
            console.log('Usage:');
            console.log('  vant transform gather                       # Gather basic data');
            console.log('  vant transform full                         # Gather EVERYTHING');
            console.log('  vant transform horcrux <svg> <pass> [--brains <a,b>] [--allow-secrets]  # Create horcrux (SVG embed)');
            console.log('  vant transform backup                       # Full backup to JSON');
            console.log('  vant transform extract <horcrux.svg|horcrux.json> [pass]  # Decode horcrux, print data');
            console.log('  vant transform restore <horcrux.svg|horcrux.json> [pass]  # Decode + full restore');
            console.log('  vant transform status                       # Show security status');
            process.exit(1);
    }
}

main().catch(e => {
    console.error('Error:', e.message);
    process.exit(1);
});
