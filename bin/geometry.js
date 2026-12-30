#!/usr/bin/env node
/**
 * Vant Geometry CLI
 * NSC9 Quasicrystal geometric storage
 *
 * Usage:
 *   vant geometry store <key> <value>  # Store in NSC9
 *   vant geometry retrieve <key>         # Retrieve from NSC9
 *   vant geometry barcode <content>       # Generate quasicrystal barcode
 *   vant geometry generate <name> <type> # Generate pattern
 *   vant geometry stats                  # Show geometry stats
 *   vant geometry address <data>        # Store at geometric address
 *   vant geometry locate <barcode>      # Locate by barcode
 */

// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const _pos = require('../lib/cli-args').positionals;
const _isFlag = require('../lib/cli-args').isFlag;
const args = process.argv.slice(2);
const subcmd = args[0] || 'help';

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(`
Vant Geometry CLI - NSC9 Quasicrystal Storage

Usage:
  vant geometry store <key> <value>   Store in NSC9 (via memory)
  vant geometry retrieve <key>        Retrieve from NSC9 (via memory)
  vant geometry barcode <content>     Generate quasicrystal barcode
  vant geometry generate <name> <type> Generate pattern (spiral|barcode|tiling)
  vant geometry stats                Show geometry modules
  vant geometry address <data>       Store at geometric address (random barcode)
  vant geometry locate <barcode>     Locate by barcode

Memory Integration:
  Geometry now uses memory module for unified security (sandbox + RLS)

Examples:
  vant geometry store lessons "Use NSC9 for barcodes"
  vant geometry retrieve lessons
  vant geometry barcode "hello world"
  vant geometry address '{"note": "test"}'
  vant geometry locate 1-12345-67890-5
`);
    process.exit(0);
}

// Geometry takes no options. A leading-dash token after the verb used to be
// joined into a stored value (`geometry address --bogus`, `geometry store k
// --bogus`, `geometry barcode --bogus`) or silently ignored.
const badFlag = args.slice(1).find((a) => _isFlag(a));
if (badFlag) {
    console.error('Unknown option: ' + badFlag);
    console.error('Usage: vant geometry store|retrieve|barcode|generate|stats|address|locate ...');
    process.exit(2);
}

async function run() {
    try {
        const memory = require('../lib/memory');
        const geo = require('../lib/geometry');

        if (subcmd === 'store' || subcmd === 'remember') {
            const key = _pos(args)[1];
            const value = args.slice(2).join(' ');
            if (!key || !value.trim()) {
                console.error('Usage: vant geometry store <key> <value>');
                process.exit(2);
            }
            // (R2-F2, #192) Keys must round-trip through BOTH the learn-write
            // and the query-read path: a ':' in the key made write land in
            // geometryfoo/ while read looked in the unsanitized tree and
            // answered '(not found)' forever. Normalize here so store →
            // retrieve is the SAME key both ways.
            const safeKey = key.replace(/[^a-zA-Z0-9._/-]/g, '-');
            await memory.learn('geometry/' + safeKey, value);
            console.log('Stored:', key);
        } else if (subcmd === 'retrieve' || subcmd === 'recall' || subcmd === 'get') {
            if (args.length > 2) {
                console.error('Unexpected argument: ' + args[2]);
                console.error('Usage: vant geometry retrieve <key>');
                process.exit(2);
            }
            const key = _pos(args)[1];
            if (!key) {
                console.error('Usage: vant geometry retrieve <key>');
                process.exit(2);
            }
            const safeKey = key.replace(/[^a-zA-Z0-9._/-]/g, '-');
            const result = await memory.query('geometry/' + safeKey);
            console.log(result || '(not found)');
        } else if (subcmd === 'barcode') {
            const content = args.slice(1).join(' ');
            if (!content.trim()) {
                console.error('Usage: vant geometry barcode <content>');
                process.exit(2);
            }
            const barcode = geo.generateBarcodeFromContent(content);
            console.log(barcode);
        } else if (subcmd === 'generate' || subcmd === 'gen') {
            if (args.length > 3) {
                console.error('Unexpected argument: ' + args[3]);
                console.error('Usage: vant geometry generate [name] [spiral|barcode|tiling]');
                process.exit(2);
            }
            const name = _pos(args)[1] || 'default';
            const type = _pos(args)[2] || 'spiral';
            if (!['spiral', 'barcode', 'tiling'].includes(type)) {
                console.error('Unknown pattern type: ' + type + ' (expected: spiral, barcode, tiling)');
                process.exit(2);
            }
            console.log('Generating', type, 'pattern:', name);
        } else if (subcmd === 'address') {
            const data = args.slice(1).join(' ');
            if (!data.trim()) {
                console.error('Usage: vant geometry address <data>');
                process.exit(2);
            }
            let parsed;
            try { parsed = JSON.parse(data); } catch(e) { parsed = data; }
            const barcode = await memory.address(parsed);
            console.log('Addressed:', barcode);
        } else if (subcmd === 'locate') {
            if (args.length > 2) {
                console.error('Unexpected argument: ' + args[2]);
                console.error('Usage: vant geometry locate <barcode>');
                process.exit(2);
            }
            const barcode = _pos(args)[1];
            if (!barcode) {
                console.error('Usage: vant geometry locate <barcode>');
                process.exit(2);
            }
            const result = await memory.locate(barcode);
            console.log(result || '(not found)');
        } else if (subcmd === 'stats') {
            if (args.length > 1) {
                console.error('Unexpected argument: ' + args[1]);
                console.error('Usage: vant geometry stats');
                process.exit(2);
            }
            console.log('Geometry modules:');
            console.log('  - quasicrystal (NSC9)');
            console.log('  - memory (unified storage)');
            console.log('  - tilings');
            console.log('  - icosahedral');
            console.log('  - projection');
            console.log('  - fragmenter');
        } else {
            console.log('Usage: vant geometry <command>');
            console.log('Run with --help for full help');
            process.exit(2);
        }
    } catch (e) {
        console.error('Error:', e.message);
        process.exit(1);
    }
}

run();
