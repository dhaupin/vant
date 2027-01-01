#!/usr/bin/env node
/**
 * Vant Brain Unlock CLI
 * Unlock brain from encrypted SVG horcrux
 *
 * Usage:
 *   vant brain-unlock                    # Prompt for password
 *   vant brain-unlock <svg-file>         # Unlock specific file
 *   vant brain-unlock --status           # Check if brain is locked
 *   vant brain-unlock --clear            # Clear cached password
 *   vant brain-unlock --info             # Show horcrux info (no unlock)
 *
 * Uses lib/secret module for password management
 */

const fs = require('fs');
const path = require('path');
const secret = require('../lib/secret');
const stego = require('../lib/stego');

const HELP = `
Vant Brain Unlock - Unlock brain from SVG horcrux

A fresh install ships no boot stone. Create one with "vant horcrux create",
or fetch one, then pass its path to this command.

Usage:
  vant brain-unlock [svg-file]         Unlock a horcrux (prompts for password if needed)
  vant brain-unlock --status | -s      Check lock status
  vant brain-unlock --clear | -c       Clear cached password
  vant brain-unlock --info [svg-file]  Show horcrux info (no unlock)

Uses lib/secret for password management:
  - VANT_BRAIN_PASSWORD env var
  - Or prompt user
`;

// (pass 74, multibrain census) Default horcrux location resolves through
// the ACTIVE brain's public tree + the boot-dir scan, not a hardcoded
// models/public/vant path that breaks if the default brain is renamed.
// Falls back to the default boot directory when the public tree does not resolve.
function _defaultHorcrux() {
    try {
        const brain = require('../lib/brain');
        const publicRoot = brain.getPublicPath();
        const bootDir = path.join(publicRoot, 'boot');
        if (fs.existsSync(bootDir)) {
            const hits = fs.readdirSync(bootDir)
                .filter(f => f.endsWith('.svg') && /-p_/.test(f))
                .sort();
            if (hits.length) return path.join(bootDir, hits[0]);
        }
        if (fs.existsSync(publicRoot)) return path.join(publicRoot, 'boot');
    } catch (e) { /* fall through to legacy default */ }
    return path.join('models', 'public', 'vant', 'boot');
}

const args = process.argv.slice(2);

function _failUsage(message) {
    console.error(message);
    console.error('Run: vant brain-unlock --help');
    process.exit(2);
}

function _parse(argv) {
    let action = 'unlock';
    const positionals = [];
    let literal = false;
    for (const a of argv) {
        if (!literal && a === '--') { literal = true; continue; }
        if (!literal && (a === '--status' || a === '-s')) {
            if (action !== 'unlock' && action !== 'status') {
                _failUsage('Choose one action: --status, --clear or --info.');
            }
            action = 'status';
            continue;
        }
        if (!literal && (a === '--clear' || a === '-c')) {
            if (action !== 'unlock' && action !== 'clear') {
                _failUsage('Choose one action: --status, --clear or --info.');
            }
            action = 'clear';
            continue;
        }
        if (!literal && a === '--info') {
            if (action !== 'unlock' && action !== 'info') {
                _failUsage('Choose one action: --status, --clear or --info.');
            }
            action = 'info';
            continue;
        }
        // (T1030/T1239) A FLAG IS NOT A STONE. A typo'd option is a usage
        // refusal, never a missing-file lookup.
        if (!literal && typeof a === 'string' && a.length > 1 && a.startsWith('-')) {
            _failUsage('Unknown option "' + a + '".');
        }
        positionals.push(a);
    }
    return { action, positionals };
}

function _fileMissing(file) {
    console.error('File not found: ' + file);
    console.error('Check the path, or run `vant brain-unlock --help` for usage.');
    process.exit(1);
}

function _notHorcrux(file) {
    console.error('Not a valid horcrux file: ' + file);
    console.error('Check that it is a Vant .svg horcrux export, then retry.');
    process.exit(1);
}

function _passwordFailureMessage(result) {
    if (result && result.code === 'VAF_REQUIRED_FIELD') {
        return 'Password required for this encrypted horcrux.';
    }
    let message = String((result && result.error) || 'Decryption failed');
    message = message.replace(/^(?:Decryption failed\s*[-:]?\s*)+/i, '');
    return 'Decryption failed: ' + (message || 'wrong password or corrupted data');
}

async function main() {
    if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
        console.log(HELP);
        return;
    }

    const { action, positionals } = _parse(args);
    if (action === 'status' || action === 'clear') {
        if (positionals.length) _failUsage('Unexpected argument: ' + positionals[0]);
    } else if (positionals.length > 1) {
        _failUsage('Unexpected argument: ' + positionals[1]);
    }

    if (action === 'status') {
        console.log('Brain password status:');
        console.log('  Has secret:', secret.has('brain'));
        console.log('  Env key:', secret.info('brain').envKey);
        return;
    }

    if (action === 'clear') {
        await secret.clear('brain');
        console.log('Brain password cleared');
        return;
    }

    if (action === 'info') {
        const svgPath = positionals[0] || _defaultHorcrux();
        if (!fs.existsSync(svgPath)) _fileMissing(svgPath);
        let svg;
        try {
            svg = fs.readFileSync(svgPath, 'utf8');
        } catch (e) {
            console.error('Could not read horcrux file: ' + svgPath + ' (' + e.message + ')');
            console.error('Check the file permissions and path, then retry.');
            process.exit(1);
        }
        if (svg.includes('<brn:secret>')) {
            console.log('Horcrux file:', svgPath);
            console.log('  Encrypted: yes');
            console.log('  Password required: yes');
        } else {
            _notHorcrux(svgPath);
        }
        return;
    }

    const svgFile = positionals[0] || _defaultHorcrux();
    if (!fs.existsSync(svgFile)) _fileMissing(svgFile);

    console.log('Reading horcrux:', svgFile);

    let password;
    try {
        password = await secret.get('brain');
    } catch (e) {
        console.error('Password required:', e.message);
        if (!/Set the env var|run interactively/i.test(String(e.message || ''))) {
            console.error('Set VANT_BRAIN_PASSWORD or run in an interactive terminal, then retry.');
        }
        process.exit(1);
    }

    console.log('Decrypting...');

    try {
        const svg = fs.readFileSync(svgFile, 'utf8');
        const result = stego.decodeSvg(svg, password);

        if (!result) _notHorcrux(svgFile);
        if (result.error) {
            console.error(_passwordFailureMessage(result));
            if (result.code === 'VAF_REQUIRED_FIELD') {
                console.error('Set VANT_BRAIN_PASSWORD (or use the p_<password> filename), then retry.');
            } else {
                console.error('Check the password (VANT_BRAIN_PASSWORD or the p_<password> filename), then retry. The stone may also be corrupted.');
            }
            await secret.clear('brain');
            process.exit(1);
        }

        console.log('✓ Brain unlocked successfully!');
        let data;
        try {
            data = JSON.parse(result.message);
        } catch (e) {
            console.error('Could not parse the unlocked payload; the horcrux may be corrupted.');
            await secret.clear('brain');
            process.exit(1);
        }
        console.log('  Teams:', data.teams?.length || 0);
        console.log('  Orgs:', data.orgs?.length || 0);
        console.log('  Depts:', data.depts?.length || 0);
    } catch (e) {
        console.error('Error:', e.message);
        console.error('Check the password and the horcrux file, then retry.');
        await secret.clear('brain');
        process.exit(1);
    }
}

main().catch(e => {
    console.error('Error:', e && e.message ? e.message : String(e));
    process.exit(1);
});
