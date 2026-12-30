#!/usr/bin/env node
/**
 * Vant Boot - Ghost in the Machine
 * 
 * Boot Vant from zero local state by fetching a stego image.
 * Triple-redundant bootstrap: URL → local backup → .env fallback
 * 
 * Usage:
 *   node bin/boot.js --image <url>           # From URL
 *   node bin/boot.js --image <path>          # From local file
 *   node bin/boot.js --decrypt <password>   # Decrypt password
 *   node bin/boot.js                        # Auto (try all sources)
 * 
 * The flow:
 *   1. Try provided URL (or use default)
 *   2. Try local backup: models/.states/manifest.png
 *   3. Try .env DEFAULT_BOOT_URL
 *   4. If all fail → Amnesia Mode (clean state)
 * 
 * SECURITY:
 *   - Validates URL before fetch (HTTPS required for remote)
 *   - No tokens in embedded config (by design)
 *   - Sanitizes all paths
 */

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
function _checkRead() { require('../lib/gate').requireCapability('canRead', { scope: 'boot-cli' }); }
function _checkWrite() { require('../lib/gate').requireCapability('canWrite', { scope: 'boot-cli' }); }
const path = require('path');
const { URL } = require('url');

const args = process.argv.slice(2);
const BOOT_USAGE = 'Usage: vant boot [--image <url|path>] [--decrypt <password>] [--force]';
const BOOT_HINT = 'Run `vant boot --help` for usage.';
if (!args.includes('-h') && !args.includes('--help')) {
    for (let i = 0; i < args.length; i++) {
        const a = String(args[i]);
        if (a === '--force') continue;
        if (a === '--image' || a === '--decrypt') {
            const v = args[i + 1];
            if (v === undefined || v === '' || String(v).startsWith('-')) {
                console.error('[Boot] ' + a + ' requires a value: ' + a + '=<url|path>');
                console.error(BOOT_USAGE);
                console.error(BOOT_HINT);
                process.exit(2);
            }
            i++;
            continue;
        }
        if (/^--(image|decrypt)=/.test(a)) {
            const name = a.slice(0, a.indexOf('='));
            if (a.slice(name.length + 1) === '') {
                console.error('[Boot] ' + name + ' requires a value: ' + name + '=<url|path>');
                console.error(BOOT_USAGE);
                console.error(BOOT_HINT);
                process.exit(2);
            }
            continue;
        }
        if (a.startsWith('-')) {
            console.error('[Boot] Unknown option: ' + a);
            console.error(BOOT_USAGE);
            console.error(BOOT_HINT);
            process.exit(2);
        }
        console.error('[Boot] Unexpected argument: ' + a);
        console.error(BOOT_USAGE);
        console.error(BOOT_HINT);
        process.exit(2);
    }
}

// (Issue #175 QC) Both flag spellings work: --image=<value> AND
// --image <value> (space-separated). The old parser only matched the =
// form — `--image path/to.svg` fell through to AUTO-boot with "trying 0
// sources", ignoring the operator's explicit stone. Space form validated
// as a sane path/url token (no further flags, non-empty).
function _flagValue(name) {
    // --image=<value>
    const inline = args.find(a => a.startsWith('--' + name + '='));
    if (inline !== undefined && inline.slice(name.length + 3) !== '') {
        return inline.slice(name.length + 3);
    }
    // --image <value>
    const i = args.indexOf('--' + name);
    if (i !== -1) {
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith('--')) return next;
        // Bare flag without a value: loud failure, not a silent auto-boot.
        console.error('[Boot] --' + name + ' requires a value: --' + name + '=<url|path>');
        console.error(BOOT_USAGE);
        console.error(BOOT_HINT);
        process.exit(2);
    }
    return undefined;
}

const imageArg = _flagValue('image');
const decrypt = _flagValue('decrypt');
const force = args.includes('--force');

// Helper: Validate URL is safe for fetching
function validateUrl(urlString) {
    let url;
    try {
        url = new URL(urlString);
    } catch (e) {
        // Not a URL, treat as local path
        if (!fs.existsSync(urlString)) {
            throw new Error(`File not found: ${urlString}`);
        }
        // Security: ensure path is within allowed directories
        const resolved = path.resolve(urlString);
        if (resolved.includes('..')) {
            throw new Error('Path traversal blocked');
        }
        return { isLocal: true, path: resolved };
    }
    
    // Remote URL validation
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw new Error('Only HTTP/HTTPS URLs allowed');
    }
    
    // Block internal/private/loopback hosts. This is the AUTHORITATIVE
    // internal check for the remote fetch: it reads the PARSED hostname (never
    // a substring of the whole URL - `http://evil.example.com/localhost` is not
    // loopback), covers every internal range the SSRF wall knows (incl.
    // 169.254 metadata, 172.16/12, 127/8, IPv6 loopback/ULA/link-local), and
    // refuses anything `network.isInternalIP` flags.
    const hostname = url.hostname.toLowerCase();
    let internal = false;
    try { internal = require('../lib/network').isInternalIP(hostname); }
    catch (e) {
        // lib/network unavailable: fail CLOSED with a local pattern, never open.
        internal = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.)/.test(hostname)
            || /^\[?(::1|::|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:|ff[0-9a-f]{2}:)/i.test(hostname);
    }
    if (internal ||
        hostname === 'localhost' || hostname.endsWith('.localhost') ||
        hostname.endsWith('.local') || hostname.endsWith('.internal')) {
        throw new Error('Internal/ localhost URLs not allowed');
    }
    
    return { isLocal: false, url: urlString };
}

/** True when the URL's PARSED hostname is a literal loopback host. Never a
 *  substring match: `http://evil.example.com/localhost` is NOT loopback. */
function isLoopbackUrl(urlString) {
    let host = '';
    try { host = new URL(urlString).hostname.toLowerCase(); } catch (e) { return false; }
    return host === 'localhost' || host.endsWith('.localhost') ||
        /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host === '::1' || host === '[::1]';
}

// Fetch image from URL
async function fetchImage(urlString) {
    console.log('[Boot] Fetching image from:', urlString);
    
    const response = await fetch(urlString);
    if (!response.ok) {
        throw new Error(`Failed to fetch: ${response.status} ${response.statusText}`);
    }
    
    const buffer = await response.arrayBuffer();
    console.log('[Boot] Fetched', buffer.byteLength, 'bytes');
    
    return Buffer.from(buffer);
}

// Load image from local file
function loadImage(filePath) {
    console.log('[Boot] Loading local image:', filePath);
    
    if (!fs.existsSync(filePath)) {
        throw new Error(`File not found: ${filePath}`);
    }
    
    const buffer = fs.readFileSync(filePath);
    console.log('[Boot] Loaded', buffer.length, 'bytes');
    
    return buffer;
}

// Boot Vant from horcrux using transform.js pipeline
async function boot(imageInput, decryptPassword) {
    // Validate input
    const validation = validateUrl(imageInput);
    let imagePath = validation.isLocal ? validation.path : null;
    
    // Load transform module
    const transform = require('../lib/transform');
    
    // If URL, download to temp file first
    if (!validation.isLocal) {
        // Security: HTTPS required for remote URLs, with a loopback carve-out
        // for a LOCAL dev horcrux. The carve-out is a PARSED-hostname loopback
        // check (never `url.includes('localhost')`, which `http://evil.com/
        // localhost` satisfies while pointing at a remote host).
        if (!validation.url.startsWith('https://') && !isLoopbackUrl(validation.url)) {
            throw new Error('HTTPS required for remote URLs (except localhost)');
        }
        
        console.log('[Boot] Downloading horcrux from:', validation.url);
        const imageBuffer = await fetchImage(validation.url);
        
        // Save to temp file for transform.fromHorcrux
        const os = require('os');
        const tmpPath = path.join(os.tmpdir(), 'vant-horcrux-' + Date.now() + '.svg');
        _checkWrite();
        fs.writeFileSync(tmpPath, imageBuffer);
        imagePath = tmpPath;
        console.log('[Boot] Saved to temp:', imagePath);
    }
    
    // Use transform.js pipeline (proper way)
    console.log('[Boot] Extracting horcrux using transform.js...');
    let horcruxData;
    
    try {
        horcruxData = await transform.fromHorcrux(imagePath, { 
            password: decryptPassword 
        });
    } catch (e) {
        if (e.message.includes('Password required') || e.message.includes('Invalid password')) {
            throw new Error('Horcrux is encrypted. Provide --decrypt <password>');
        }
        if (e.message.includes('not found') || e.message.includes('Invalid')) {
            throw new Error('Invalid horcrux file. Is this a Vant horcrux?');
        }
        throw e;
    }
    
    console.log('[Boot] Horcrux extracted successfully');
    
    // Full restore using transform.restore()
    console.log('[Boot] Restoring systems...');
    let restoreResult;
    try {
        restoreResult = await transform.restore(horcruxData);
    } catch (e) {
        console.warn('[Boot] Partial restore:', e.message);
        restoreResult = { restored: [], errors: [e.message] };
    }
    
    // (round 42) A restore label is a claim. transform now answers a verdict
    // (complete|partial|failed|empty) and names the files it REFUSED, because
    // a read-scoped restore used to print every label with 0 files on disk.
    // The catch path above builds a bare {restored, errors}, so derive its
    // verdict from what is actually there.
    const restoreVerdict = restoreResult.verdict
        || ((restoreResult.restored || []).length > 0 ? 'partial' : 'failed');
    const refusedFiles = restoreResult.refused || [];

    // Show what was restored
    console.log('\n[Boot] Restored systems:');
    const restoredLabels = restoreResult.restored || [];
    for (const item of restoredLabels) {
        console.log('  -', item);
    }
    if (restoredLabels.length === 0) console.log('  (nothing)');
    if (restoreResult.errors && restoreResult.errors.length > 0) {
        console.log('[Boot] Restore warnings:', restoreResult.errors.length);
    }
    if (refusedFiles.length > 0) {
        console.log(`[Boot] Refused ${refusedFiles.length} brain file(s) (NOT restored):`);
        for (const r of refusedFiles.slice(0, 10)) {
            console.log('  ✗', r.path ? `${r.brain || '?'}/${r.path}` : (r.brain || '?'), '-', r.error);
        }
        if (refusedFiles.length > 10) console.log(`  … +${refusedFiles.length - 10} more`);
    }
    if (restoreVerdict !== 'complete') {
        const files = restoreResult.brainFiles;
        console.log(`⚠ Restore verdict: ${restoreVerdict.toUpperCase()}`
            + (files ? ` (files declared ${files.declared}, landed ${files.landed}, refused ${files.refused})` : ''));
    }
    
    // Show horcrux metadata
    console.log('\n[Boot] Horcrux info:');
    console.log('  - Version:', horcruxData.version);
    console.log('  - Timestamp:', horcruxData.timestamp);
    if (horcruxData.mode) {
        console.log('  - Mode:', horcruxData.mode.mode);
        console.log('  - Stack:', horcruxData.mode.stack?.join(' → '));
    }

    // (issues #227/#232) The diagnostic the boot summary owed: WHICH brain
    // is now current. state.json is the single truth (lib/brain pass-290
    // law) and the restore can carry ANY currentBrain that was live on the
    // sealing machine — so read it fresh off disk here, print it, and name
    // a boot-convention mismatch loudly instead of letting `vant health`
    // surprise the operator with the wrong brain later.
    const bootBrain = (() => {
        try {
            return JSON.parse(fs.readFileSync(path.join(process.cwd(), 'models', 'state.json'), 'utf8')).currentBrain || null;
        } catch { return null; }
    })();
    console.log('  - Current brain:', bootBrain || '(none — no currentBrain in models/state.json after restore)');
    const stoneAgent = (path.basename(imagePath || '').match(/^([A-Za-z0-9][A-Za-z0-9-]*)-p_[A-Za-z0-9._-]+\.svg$/) || [])[1];
    if (bootBrain && stoneAgent && stoneAgent !== bootBrain) {
        console.log(`  ⚠ Booted the ${stoneAgent} stone, but shared state wakes currentBrain=${bootBrain} —`);
        console.log(`    run \`vant brain set currentBrain ${stoneAgent}\` if that's not intended.`);
    }
    
    console.log('\n[Boot] Ghost in the Machine: ✓');
    console.log('[Boot] Next: vant sync to sync with remote, or vant run to start');
    
    return {
        success: restoreVerdict === 'complete',
        verdict: restoreVerdict,
        complete: restoreVerdict === 'complete',
        partial: restoreVerdict === 'partial',
        refused: refusedFiles,
        brainFiles: restoreResult.brainFiles || null,
        restored: restoredLabels,
        data: horcruxData
    };
}

// Help
function help() {
    console.log(`
Vant Boot - Ghost in the Machine

Boot Vant from zero local state by fetching a stego image.
The agent becomes truly transient - no .env needed if config is embedded!

Usage:
  vant boot --image <url|path> [--decrypt <password>] [--force]
  vant boot [--decrypt <password>]      Auto-boot from local backup or .env DEFAULT_BOOT_URL

Options:
  --image <url|path>   Image URL or local file path (space or = form)
  --decrypt <pass>     Decryption password (if encrypted)
  --force              Do not fall back to another source on failure
  -h, --help           Show this help

Examples:
  # From GitHub raw URL
  vant boot --image=https://raw.githubusercontent.com/user/repo/main/brain.svg

  # From local file
  vant boot --image=./brain.svg

  # Encrypted
  vant boot --image=./brain.svg --decrypt=secret123

Security:
  - Only HTTPS allowed for remote URLs
  - No internal/localhost URLs
  - No tokens in embedded config (by design)
  - Configuration must be set separately
`);
}

// Main
// Local backup path
const LOCAL_BACKUP = path.join(__dirname, '..', 'models', '.states', 'manifest.png');
const ENV_FILE = path.join(__dirname, '..', '.env');

// Load .env fallback
function getEnvBootUrl() {
    if (fs.existsSync(ENV_FILE)) {
        const env = fs.readFileSync(ENV_FILE, 'utf8');
        const match = env.match(/DEFAULT_BOOT_URL=(.+)/);
        if (match && match[1] && !match[1].startsWith('#')) {
            return match[1].trim();
        }
    }
    return null;
}

// Triple-redundant boot sources
function getBootSources() {
    const sources = [];
    
    // 1. Provided or default
    if (imageArg) {
        sources.push({ type: 'provided', source: imageArg });
    }
    
    // 2. Local backup
    if (fs.existsSync(LOCAL_BACKUP)) {
        sources.push({ type: 'local', source: LOCAL_BACKUP });
    }
    
    // 3. .env fallback
    const envUrl = getEnvBootUrl();
    if (envUrl) {
        sources.push({ type: 'env', source: envUrl });
    }
    
    return sources;
}

// Amnesia Mode - clean state
async function enterAmnesiaMode() {
    // (Issue #175 QC) The old wording said "Cleaning brain and starting
    // fresh" — but the function NEVER wipes the brain (it only records an
    // amnesia state marker). Two problems: the lie made an operator believe
    // their dates were gone mid-recovery, and it papered over "we could not
    // boot" as if a reset was intentional. Say what actually happens.
    // (T1031) A failed boot is a report about the run, not data: stderr, so a
    // caller piping stdout gets nothing rather than a banner.
    console.error('\n⚠ All boot sources failed!');
    console.error('============================================');
    console.error('VANT AMNESIA MODE (no boot source available)');
    console.error('(The brain tree was NOT modified — nothing was wiped.)');
    console.error('Recover the brain manually: `vant horcrux restore <svg> <password>`');
    console.error('or `vant backup restore <file>`.');
    console.error('============================================\n');
    
    // Save warning state - use memory.state instead
    const vant = require('../lib/vant');
    const memory = require('../lib/memory');
    await memory.state('amnesia', JSON.stringify({
        mode: true,
        timestamp: new Date().toISOString(),
        reason: 'No valid boot sources found'
    }));
    
    return true;
}

async function main() { _checkRead(); 
    const isHelp = args.includes('--help') || args.includes('-h');
    
    if (isHelp) {
        help();
        process.exit(0);
    }
    
    // If no image provided, try all sources
    if (!imageArg && !force) {
        const sources = getBootSources();
        
        console.log('[Boot] Auto-boot mode: trying', sources.length, 'sources');
        
        let lastError = null;
        for (const src of sources) {
            console.log('[Boot] Trying', src.type + ':', src.source);
            try {
                const r = await boot(src.source, decrypt);
                // (round 42) The printed verdict and the exit status agree:
                // complete -> 0; partial -> 1 (data landed, do NOT try another
                // source over it); nothing landed -> try the next source.
                if (r && r.partial) {
                    console.log('[Boot] Partial restore — NOT a clean boot (exit 1).');
                    process.exit(1);
                }
                if (r && !r.success) throw new Error(`restore ${r.verdict || 'incomplete'} (nothing landed)`);
                process.exit(0);
            } catch (e) {
                console.log('[Boot] Failed:', e.message);
                lastError = e;
            }
        }
        
        // All sources failed — record it but DO NOT exit zero: "could not
        // boot" is a failure, not a success (scripts must see it).
        console.log('[Boot] All sources exhausted');
        await enterAmnesiaMode();
        process.exit(1);
    }
    
    try {
        const r = await boot(imageArg || 'auto', decrypt);
        // (round 42) An explicit boot's exit status follows its verdict:
        // a partial restore is not a clean boot, and a stone that landed
        // nothing falls through to the fallback sources below.
        if (r && r.partial) {
            console.log('[Boot] Partial restore — NOT a clean boot (exit 1).');
            process.exit(1);
        }
        if (r && !r.success) throw new Error(`restore ${r.verdict || 'incomplete'} (nothing landed)`);
    } catch (e) {
        console.error('[Boot] Error:', e.message);
        
        // Try fallback
        if (!force) {
            const sources = getBootSources().filter(s => s.source !== imageArg);
            for (const src of sources) {
                console.log('[Boot] Fallback:', src.type);
                try {
                    const r = await boot(src.source, decrypt);
                    if (r && r.partial) {
                        console.log('[Boot] Partial restore — NOT a clean boot (exit 1).');
                        process.exit(1);
                    }
                    if (r && !r.success) continue;
                    process.exit(0);
                } catch (e2) {
                    console.log('[Boot] Fallback failed:', e2.message);
                }
            }
            await enterAmnesiaMode();
        }
        process.exit(1);
    }
}

if (require.main === module) main();

module.exports = { validateUrl, isLoopbackUrl };
