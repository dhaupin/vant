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

// -h/--help
const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help')) {
    console.log('Usage: vant stego <command> [-h|--help] [options]');
    console.log('');
    console.log('Commands:');
    console.log('  snapshot     Hide brain in image');
    console.log('  recover      Extract brain from image');
    console.log('  capacity     Show image capacity');
    console.log('  upload       Upload to provider');
    console.log('');
    console.log('Options:');
    console.log('  -h, --help     Show this help');
    console.log('  -i, --input    Input file');
    console.log('  -o, --output   Output file');
    console.log('  -e, --encrypt  Encryption password');
    console.log('  -d, --decrypt  Decryption password');
    console.log('  -p, --provider Provider (github)');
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

function argValue(args, longName, shortName) {
    const long = `--${longName}=`;
    const short = `-${shortName}`;
    const withValue = args.find(a => a.startsWith(long) || a.startsWith(short + '='));
    if (withValue) return withValue.slice(withValue.indexOf('=') + 1);
    const shortAttached = args.find(a => a.startsWith(short) && a.length > short.length && !a.startsWith('--'));
    if (shortAttached) return shortAttached.slice(short.length);
    const index = args.findIndex(a => a === long.slice(0, -1) || a === short);
    if (index >= 0 && index + 1 < args.length) return args[index + 1];
    return undefined;
}

async function snapshot(args) {
    const output = argValue(args, 'output', 'o') || 'brain.png';
    const encrypt = argValue(args, 'encrypt', 'e');
    const input = argValue(args, 'input', 'i') || 'avatar.png';
    
    if (!fs.existsSync(input)) {
        console.error(`Input image not found: ${input}`);
        console.error('Usage: node bin/stego.js snapshot --input=avatar.png --output=brain.png [--encrypt=password]');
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

async function recover(args) {
    const input = argValue(args, 'input', 'i');
    const decrypt = argValue(args, 'decrypt', 'd');
    const output = argValue(args, 'output', 'o');
    
    if (!input) {
        console.error('Usage: node bin/stego.js recover --input=brain.png [--decrypt=password] [--output=brain.json]');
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

function capacity(args) {
    const input = argValue(args, 'image', 'i') || argValue(args, 'input', 'i');
    
    if (!input) {
        console.error('Usage: node bin/stego.js capacity --image=avatar.png');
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

async function upload(args) {
    const input = args.find(a => a.startsWith('--input='))?.slice(8);
    const provider = args.find(a => a.startsWith('--provider='))?.slice(11);
    
    if (!input) {
        console.error('Usage: node bin/stego.js upload --input=avatar.png [--provider=github]');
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

Usage: node bin/stego.js <command> [options]

Commands:
  snapshot          Encode brain into image
  recover          Decode brain from image
  capacity         Show image capacity
  upload           Upload as profile picture

Options:
  --input=<file>      Input image (default: avatar.png)
  --output=<file>     Output file
  --encrypt=<pass>    Encrypt with password
  --decrypt=<pass>   Decrypt with password
  --provider=<name>  Git provider (github, gitlab, bitbucket)

Examples:
  # Encode brain into image
  node bin/stego.js snapshot --input=avatar.png --output=brain.png

  # Encode with encryption
  node bin/stego.js snapshot --input=avatar.png --output=brain.png --encrypt=secret123

  # Decode brain from image
  node bin/stego.js recover --input=brain.png --output=brain.json

  # Check capacity
  node bin/stego.js capacity --image=avatar.png
`);
}

// Main
async function main() {
    _checkRead();
    switch (command) {
        case 'snapshot':
            await snapshot(args.slice(1));
            break;
        case 'recover':
            await recover(args.slice(1));
            break;
        case 'capacity':
            capacity(args.slice(1));
            break;
        case 'upload':
            await upload(args.slice(1));
            break;
        case 'help':
        case '--help':
        case '-h':
            help();
            break;
        default:
            help();
            if (args[0]) process.exit(2);
    }
}

main().catch(e => {
    console.error(`Error: ${e.message}`);
    process.exit(1);
});