#!/usr/bin/env node
/**
 * vant compress - Entropy-Patch Deassembler
 * 
 * Compresses files or folders using the Windowed Entropy Scan algorithm.
 * Outputs .vpatch (Vant Patch) files containing the latent seed and deltas.
 * 
 * Usage:
 *   vant compress <file_or_folder> [options]
 *   vant compress <file> --output <dir>
 *   vant compress <folder> --window 16 --threshold 0.9
 * 
 * Options:
 *   --output, -o    Output directory (default: models/latent)
 *   --window, -w   Window size for entropy scan (default: 8)
 *   --threshold, -t Entropy threshold 0-1 (default: 0.85)
 *   --decompress, -d Decompress .vpatch file back to original
 *   --stats, -s      Show entropy statistics only
 */

// (R1-F1, #191) The entropy pipeline lives in lib/entropy-patch.js (the
// REAL implementation - nothing in lib/encrypt.js ever exported the
// compress family, so every invocation crashed). Same call shapes.
const entropy = require('../lib/entropy-patch');
const vaf = require('../lib/vaf');
const { readFileSync, statSync, mkdirSync, readdirSync } = require('fs');
const path = require('path');

// (1b) Capability gate — vpatch writes land in models/latent.
// (round 63) Routed through lib/gate.js (parity with clean/snapshot). The old
// probe read the STATIC verdict and self-granted by flipping the sandbox into
// enforcement mode; its catch also swallowed every non-"capability" failure,
// so an unloadable sandbox or a missing defaultSandbox read as ALLOW. The gate
// keeps the first-run posture and refuses a locked-down host typed.
function _checkWrite() {
    try {
        require('../lib/gate').requireCapability('canWrite', { scope: 'compress-cli', operation: 'compress' });
    } catch (e) {
        const code = (e && e.code) || 'CAPABILITY_NOT_ALLOWED';
        console.error('[compress] refused (' + code + '): ' + ((e && e.message) || e));
        process.exit(1);
    }
}

const args = process.argv.slice(2);

if (!args[0] || args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    console.log(`
╔═══════════════════════════════════════╗
║    vant compress - Entropy Encoder     ║
╚═══════════════════════════════════════╝

Usage: vant compress <input> [options]

Options:
  -o, --output <dir>    Output directory (default: models/latent)
  -w, --window <num>   Window size (default: 8)
  -t, --threshold <num> Entropy threshold 0-1 (default: 0.85)
  -d, --decompress   Decompress a .vpatch file back to its content
  -a, --adaptive     Enable adaptive threshold (auto mu + k*sigma)
  -k, --sensitivity <num>  k-factor for threshold (default: 1.5)
  -s, --stats          Show entropy statistics only
  -h, --help           Show this help

Examples:
  vant compress models/public/goals.md
  vant compress models/public/ --output models/latent
  vant compress models/latent/goals.vpatch --decompress
  vant compress README.md --stats
`);
    process.exit(0);
}

// (T1030) AN UNKNOWN FLAG IS NOT A FILE NAME. `vant compress --verbose x.md`
// used to try to compress a file called "--verbose" and report
// "[Entropy] Compressing: --verbose", so a typo'd option looked like a broken
// input path. A leading dash in the positional slot is a refusal, not a value.
if (args[0].startsWith('-')) {
    console.error('compress: unknown option "' + args[0] + '" (see `vant compress --help`)');
    process.exit(2);
}

// Parse flags
let inputPath = args[0];
let outputDir = 'models/latent';
let windowSize = 8;
let threshold = 0.85;
let decompress = false;
let statsOnly = false;
let adaptiveMode = false;
let sensitivity = 1.5;

function failOption(msg) {
    console.error('compress: ' + msg + ' (see `vant compress --help`)');
    process.exit(2);
}

for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    const takeValue = (allowNegative) => {
        const value = args[++i];
        if (value === undefined || value === '' || (!allowNegative && String(value).startsWith('-'))) {
            failOption(`${arg} requires a value`);
        }
        return value;
    };
    
    if (arg === '-o' || arg === '--output') {
        outputDir = takeValue();
    } else if (arg === '-w' || arg === '--window') {
        const value = takeValue();
        if (!/^[0-9]+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
            failOption(`--window must be a positive whole number (got ${JSON.stringify(value)})`);
        }
        windowSize = Number(value);
    } else if (arg === '-t' || arg === '--threshold') {
        const value = takeValue(true);
        const n = Number(String(value).trim() || NaN);
        if (!Number.isFinite(n) || n < 0 || n > 1) {
            failOption(`--threshold must be a number between 0 and 1 (got ${JSON.stringify(value)})`);
        }
        threshold = n;
    } else if (arg === '-d' || arg === '--decompress') {
        decompress = true;
    } else if (arg === '-s' || arg === '--stats') {
        statsOnly = true;
    } else if (arg === '-a' || arg === '--adaptive') {
        adaptiveMode = true;
    } else if (arg === '-k' || arg === '--sensitivity') {
        const value = takeValue(true);
        const n = Number(String(value).trim() || NaN);
        if (!Number.isFinite(n) || n <= 0) {
            failOption(`--sensitivity must be a positive number (got ${JSON.stringify(value)})`);
        }
        sensitivity = n;
    } else if (arg.startsWith('-')) {
        failOption(`unknown option "${arg}"`);
    } else {
        failOption(`unexpected argument "${arg}"`);
    }
}

// Validate input.
// (round 63) This module-scope check runs the VAF write gate, so a locked-down
// sandbox used to crash out of a raw stack trace ("Node.js v...") instead of
// naming the refusal. Print the typed verdict and stop like every other gate.
try {
    vaf.check(inputPath, { type: 'path', name: 'inputPath' });
} catch (e) {
    console.error('[compress] refused (' + ((e && e.code) || 'CAPABILITY_NOT_ALLOWED') + '): ' + ((e && e.message) || e));
    process.exit(1);
}

// Main async function
(async () => {
    try {
        if (statsOnly) {
            // Show entropy stats only
            const content = readFileSync(inputPath);
            const stats = entropy.getEntropyStats(content);
            
            console.log(`
╔═══════════════════════════════════════╗
║         Entropy Statistics            ║
╚═══════════════════════════════════════╝

File: ${path.basename(inputPath)}
Size: ${stats.byteCount} bytes
Overall Entropy: ${stats.overall.toFixed(4)}
Min Chunk Entropy: ${stats.min.toFixed(4)}
Max Chunk Entropy: ${stats.max.toFixed(4)}
Mean Entropy: ${stats.mean.toFixed(4)}

Compression Potential:
  ${stats.overall > 0.85 ? 'HIGH - Good candidate for .vpatch' : 'LOW - Low compression benefit'}
`);
        } else if (decompress) {
            // Decompress .vpatch file
            _checkWrite();
            console.log('[Entropy] Decompressing:', inputPath);
            const outputPath = inputPath.replace('.vpatch', '.decompressed');
            entropy.decompress(inputPath, outputPath);
            console.log('[Entropy] Done!');
        } else if (adaptiveMode) {
            // Adaptive mode - self-calibrating threshold
            _checkWrite();
            const inputContent = readFileSync(inputPath);
            const patch = entropy.createAdaptivePatch(inputContent, { windowSize, sensitivity });
            const outPath = path.join(outputDir, path.basename(inputPath, path.extname(inputPath)) + '.vpatch');
            require('fs').writeFileSync(outPath, JSON.stringify(patch, null, 2));
            console.log('[Entropy] Adaptive mode:');
            console.log('  Threshold:', patch.stats.threshold.toFixed(4));
            console.log('  Patches:', patch.metadata.totalPatches);
        } else {
            // Compress input
            _checkWrite();
            console.log('[Entropy] Compressing:', inputPath);
            
            // Ensure output dir exists
            try {
                mkdirSync(outputDir, { recursive: true });
            } catch (e) {
                // already exists
            }
            
            const inputStats = statSync(inputPath);
            
            if (inputStats.isDirectory()) {
                // Compress directory
                const files = readdirSync(inputPath);
                const results = [];
                
                for (const file of files) {
                    const filePath = path.join(inputPath, file);
                    const fileStat = statSync(filePath);
                    
                    if (fileStat.isFile()) {
                        const result = await entropy.compress(filePath, outputDir, {
                            windowSize,
                            threshold,
                            isFile: true
                        });
                        results.push(result);
                    }
                }
                
                console.log(`[Entropy] Compressed ${results.length} files`);
            } else {
                // Compress single file
                const result = await entropy.compress(inputPath, outputDir, {
                    windowSize,
                    threshold,
                    isFile: true
                });
                console.log(`[Entropy] Created: ${result.metadata.totalPatches} patches`);
                console.log(`[Entropy] Spikes: ${result.metadata.spikeCount}`);
                console.log(`[Entropy] Stable: ${result.metadata.stableCount}`);
                console.log(`[Entropy] Latent Seed: ${result.latentSeed}`);
            }
        }
    } catch (e) {
        // A typed refusal names its code: the catch must not flatten it.
        console.error('[Entropy] Error' + (e && e.code ? ' [' + e.code + ']' : '') + ':', e.message);
        process.exit(1);
    }
})();