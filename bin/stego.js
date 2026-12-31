#!/usr/bin/env node
/**
 * Vant Stego CLI
 * Hide data in images (steganography)
 * 
 * All args should have both long (--arg) and short (-a) forms.
 * 
 * Usage:
 *   vant stego -h|--help
 *   vant stego snapshot -o|--output <file> [-e|--encrypt <pass>]
 *   vant stego recover -i|--input <file> [-d|--decrypt <pass>]
 *   vant stego capacity -i|--input <image>
 *   vant stego upload -i|--input <file> [-p|--provider <name>]
 */

// -h/--help and `help`: show help and exit before any lib or gate loads.
const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help') || args[0] === 'help') {
    help();
    process.exit(0);
}

const fs = require('fs');

// Lazy-load sandbox
let _sandbox = null;
function _getSandbox() {
    if (!_sandbox) { try { _sandbox = require("../lib/sandbox"); } catch (e) {} }
    return _sandbox;
}
// A fresh sandbox is allow-with-warning and an explicitly locked-down one
// is enforced - the same policy lib/gate.js applies to every lib write. The
// old inline probe read the STATIC verdict (canWrite is false by default),
// so every write CLI crashed with an uncaught "Write required" on a default
// install (bin/succession.js and bin/snapshot.js already special-cased it).
function _checkRead() { require('../lib/gate').requireCapability('canRead', { scope: 'stego-cli' }); }
function _checkWrite() { require('../lib/gate').requireCapability('canWrite', { scope: 'stego-cli' }); }
const stego = require('../lib/stego');

const stegoArgs = process.argv.slice(2);
const command = stegoArgs[0];

const COMMAND_SPECS = {
    snapshot: { input: 'i', output: 'o', encrypt: 'e' },
    recover: { input: 'i', output: 'o', decrypt: 'd' },
    capacity: { image: 'i', input: 'i' },
    upload: { input: 'i', provider: 'p' }
};

/** Parse one command's options strictly. Unknown flags, missing values and
 *  stray positionals are usage errors before any read/write. */
function parseCommandArgs(command, argv) {
    const spec = COMMAND_SPECS[command];
    const opts = {};
    const positionals = [];
    const fail = (msg) => {
        console.error(msg);
        console.error('Usage: vant stego ' + command + ' [options]');
        process.exit(2);
    };
    for (let i = 0; i < argv.length; i++) {
        const a = String(argv[i]);
        if (a.startsWith('--')) {
            const eq = a.indexOf('=');
            const name = eq >= 0 ? a.slice(2, eq) : a.slice(2);
            if (!Object.prototype.hasOwnProperty.call(spec, name)) {
                fail('Unknown option: ' + (eq >= 0 ? a.slice(0, eq) : a));
            }
            let value;
            if (eq >= 0) {
                value = a.slice(eq + 1);
            } else {
                value = argv[++i];
            }
            if (value === undefined || value === '' || String(value).startsWith('-')) {
                fail('Option --' + name + ' needs a value');
            }
            opts[name] = String(value);
        } else if (a.startsWith('-') && a !== '-') {
            const short = a.slice(1, 2);
            const name = Object.keys(spec).find((k) => spec[k] === short && !Object.prototype.hasOwnProperty.call(opts, k));
            if (!name) fail('Unknown option: ' + a);
            let value;
            if (a.length > 2) {
                value = a[2] === '=' ? a.slice(3) : a.slice(2);
            } else {
                value = argv[++i];
            }
            if (value === undefined || value === '' || String(value).startsWith('-')) {
                fail('Option -' + short + ' needs a value');
            }
            opts[name] = String(value);
        } else {
            positionals.push(a);
        }
    }
    if (positionals.length > 0) fail('Unexpected argument: ' + positionals[0]);
    return opts;
}

async function snapshot(opts) {
    const output = opts.output || 'brain.png';
    const encrypt = opts.encrypt;
    const input = opts.input || 'avatar.png';

    // (round 421) On an at-rest encrypted install a snapshot without
    // --encrypt would carry the whole gathered brain in clear inside the
    // image. Refuse it and name the flag that seals the payload.
    if (!encrypt) {
        const shared = require('../lib/storage/shared');
        const cfg = shared.brainEncryptionConfig();
        if (cfg && cfg.enabled === true && cfg.key) {
            console.error('[Stego] This install encrypts its state at rest. Pass --encrypt=<password> so the image does not carry the brain in clear.');
            process.exit(1);
        }
    }

    if (!fs.existsSync(input)) {
        console.error(`Input image not found: ${input}`);
        console.error('Usage: vant stego snapshot --input=avatar.png --output=brain.png [--encrypt=password]');
        process.exit(1);
    }
    
    try {
        const payload = JSON.stringify(await require('../lib/transform').gather({}));
        const payloadSize = Buffer.byteLength(payload, 'utf8');
        const capacity = stego.getCapacity(input);
        console.log(`[Stego] Brain size: ${payloadSize} bytes`);
        console.log(`[Stego] Image capacity: ${capacity} bytes`);
        if (payloadSize > capacity) {
            console.error('[Stego] Brain does not fit in this image. Use a larger carrier image.');
            process.exit(1);
        }
        stego.encodeBrain(payload, input, output, { password: encrypt || null });
        console.log(`[Stego] Snapshot saved to: ${output}`);
    } catch (e) {
        console.error(`[Stego] Error: ${e.message}`);
        process.exit(1);
    }
}

async function recover(opts) {
    const input = opts.input;
    const decrypt = opts.decrypt;
    const output = opts.output;
    
    if (!input) {
        console.error('Usage: vant stego recover --input=brain.png [--decrypt=password] [--output=brain.json]');
        process.exit(2);
    }
    
    if (!fs.existsSync(input)) {
        console.error(`Input image not found: ${input}`);
        process.exit(1);
    }
    
    try {
        const brainData = stego.decodeBrain(input, { password: decrypt || null });
        if (brainData && typeof brainData === 'object' && brainData.error) {
            throw new Error(brainData.error);
        }
        const text = typeof brainData === 'string' ? brainData : JSON.stringify(brainData, null, 2);
        if (output) {
            _checkWrite();
            fs.writeFileSync(output, text);
            console.log(`[Stego] Recovered brain to: ${output}`);
        } else {
            console.log(text);
        }
    } catch (e) {
        console.error(`[Stego] Error: ${e.message}`);
        process.exit(1);
    }
}

function capacity(opts) {
    const input = opts.image || opts.input;
    
    if (!input) {
        console.error('Usage: vant stego capacity --image=avatar.png');
        process.exit(2);
    }
    
    if (!fs.existsSync(input)) {
        console.error(`Image not found: ${input}`);
        process.exit(1);
    }
    
    const cap = stego.getCapacity(input);
    console.log(`[Stego] Capacity: ${cap} bytes (${Math.round(cap / 1024)} KB)`);
    console.log(`[Stego] Max brain size (compressed): ${Math.round(cap / 1024)} KB`);
}

async function upload(opts) {
    const input = opts.input;
    const provider = opts.provider;
    
    if (!input) {
        console.error('Usage: vant stego upload --input=avatar.png [--provider=github]');
        process.exit(2);
    }
    
    if (!fs.existsSync(input)) {
        console.error(`Image not found: ${input}`);
        process.exit(1);
    }
    
    try {
        // Load providers (the registry lives in lib/remote.js — lib/providers never existed)
        const { getProvider } = require('../lib/remote');
        const p = getProvider(provider);
        
        if (!p.isConfigured()) {
            console.error(`[Stego] Provider ${provider || 'auto'} not configured`);
            process.exit(1);
        }
        
        // Try to update avatar (provider must support this)
        await p.updateAvatar(input);
        console.log(`[Stego] Avatar updated via ${p.getType()}`);
    } catch (e) {
        if (e.message.includes('does not support')) {
            console.log(`[Stego] ${e.message}`);
            console.log('[Stego] Tip: Use stego snapshot to create hidden image, then upload manually');
        } else {
            console.error(`[Stego] Error: ${e.message}`);
        }
        process.exit(1);
    }
}

function help() {
    console.log(`
Vant Stego CLI v0.8.6

Usage: vant stego <command> [options]

Commands:
  snapshot          Encode brain into image
  recover           Decode brain from image
  capacity          Show image capacity
  upload            Upload as profile picture

Options:
  --input=<file>      Input image (snapshot default: avatar.png)
  --output=<file>     Output file
  --image=<file>      Input image for capacity (alias: --input)
  --encrypt=<pass>    Encrypt with password
  --decrypt=<pass>    Decrypt with password
  --provider=<name>   Git provider (github, gitlab, bitbucket)

Examples:
  # Encode brain into image
  vant stego snapshot --input=avatar.png --output=brain.png

  # Encode with encryption
  vant stego snapshot --input=avatar.png --output=brain.png --encrypt=secret123

  # Decode brain from image
  vant stego recover --input=brain.png --output=brain.json

  # Check capacity
  vant stego capacity --image=avatar.png
`);
}

// Main
async function main() {
    // The read gate stays ahead of the bare-help branch: a locked sandbox
    // must refuse even when no subcommand was typed (the pinned posture).
    _checkRead();
    if (!command) { help(); return; }
    if (!COMMAND_SPECS[command]) { help(); process.exit(2); }
    const opts = parseCommandArgs(command, args.slice(1));
    switch (command) {
        case 'snapshot':
            await snapshot(opts);
            break;
        case 'recover':
            await recover(opts);
            break;
        case 'capacity':
            capacity(opts);
            break;
        case 'upload':
            await upload(opts);
            break;
        default:
            help();
            process.exit(2);
    }
}

main().catch(e => {
    console.error(`Error: ${e.message}`);
    process.exit(1);
});