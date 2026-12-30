#!/usr/bin/env node
/**
 * Vant Islands Boot - Componentized Brain Boot
 *
 * Boot from islands instead of single brain.
 * Lazy hydrates only what's needed.
 *
 * Usage:
 *   node bin/islands-boot.js                  # Auto based on prompt
 *   node bin/islands-boot.js --prompt "fix github pr"
 *   node bin/islands-boot.js --island github
 */
const args = process.argv.slice(2);

// Simple arg parser supporting both --key=value and --key value formats
function getArg(key) {
    const idx = args.indexOf('--' + key);
    if (idx >= 0 && args[idx + 1]) return args[idx + 1];
    const match = args.find(a => a.startsWith('--' + key + '='));
    if (match) return match.split('=')[1];
    return undefined;
}

const promptArg = getArg('prompt');
const islandArg = getArg('island');
const listArg = args.includes('--list');
const helpArg = args.includes('--help') || args.includes('-h');
const ISLANDS_USAGE = 'Usage: vant islands-boot [--prompt <text>] [--island <name>] [--list] | --create <name> | --delete <name> | --enable <name> | --disable <name>';
const ISLANDS_HINT = 'Run `vant islands-boot --help` for usage.';
if (!helpArg) {
    const valueFlags = new Set(['--prompt', '--island', '--create', '--delete', '--enable', '--disable']);
    const boolFlags = new Set(['--list']);
    let actions = 0;
    for (let i = 0; i < args.length; i++) {
        const a = String(args[i]);
        if (boolFlags.has(a)) { actions++; continue; }
        if (valueFlags.has(a)) {
            const v = args[i + 1];
            if (v === undefined || v === '' || String(v).startsWith('-')) {
                console.error(a + ' needs a value');
                console.error(ISLANDS_USAGE);
                console.error(ISLANDS_HINT);
                process.exit(2);
            }
            if (a !== '--prompt' && a !== '--island') actions++;
            i++;
            continue;
        }
        if (/^--(prompt|island)=/.test(a)) {
            if (a.split('=').slice(1).join('=') === '') {
                console.error(a.slice(0, a.indexOf('=')) + ' needs a value');
                console.error(ISLANDS_USAGE);
                console.error(ISLANDS_HINT);
                process.exit(2);
            }
            continue;
        }
        if (a.startsWith('-')) {
            console.error('Unknown option: ' + a);
            console.error(ISLANDS_USAGE);
            console.error(ISLANDS_HINT);
            process.exit(2);
        }
        console.error('Unexpected argument: ' + a);
        console.error(ISLANDS_USAGE);
        console.error(ISLANDS_HINT);
        process.exit(2);
    }
    if (actions > 1) {
        console.error('Choose one islands-boot action (--list, --island, --create, --delete, --enable or --disable)');
        console.error(ISLANDS_USAGE);
        console.error(ISLANDS_HINT);
        process.exit(2);
    }
}

const islands = require('../lib/islands');
const state = require("../lib/storage").get("state");
const brain = require('../lib/storage').get('brain');
const gallery = require('../lib/stego');

/**
 * Boot with islands
 */
async function bootBoot(prompt) {
    console.log('[Islands] Componentized Brain Boot');
    console.log('[Islands] ======================================');
    
    // 1. Load static state
    console.log('\n[Islands] Loading static state...');
    state.set("current", {
        mode: 'islands',
        prompt: prompt,
        hydrated: []
    });
    
    // 2. Auto-hydrate based on prompt
    // autoHydrate/hydrate are ASYNC: unawaited they return a Promise, so
    // `.join` threw a raw TypeError (swallowed below) and every island
    // logged "hydrated" because a pending Promise is truthy.
    const toHydrate = await islands.autoHydrate(prompt || promptArg || 'identity');
    console.log('[Islands] Islands to hydrate:', toHydrate.join(', ') || 'none');
    
    // 3. Hydrate each island
    let failed = 0;
    for (const name of toHydrate) {
        const result = await islands.hydrate(name);
        if (!result) failed++;
        console.log('[Islands] ' + name + ':', result ? 'hydrated' : 'failed');
    }
    
    // 4. Show state summary
    console.log('\n[Islands] State:');
    console.log('  - Static:', state.get("current"));
    console.log('  - Available:', islands.getAvailable().length);
    console.log('  - Hydrated:', islands.getHydrated().length);
    
    
    console.log('\n[Islands] === Componentized Brain Ready ===');
    console.log('[Islands] Mode: Islands (lazy load)');
    
    return { success: failed === 0, hydrated: toHydrate, failed };
}

/**
 * List islands
 */
async function listIslands() {
    // getManifest() is ASYNC (file-backed). Called sync it handed back a
    // Promise, so `Object.entries(manifest.islands)` threw a raw TypeError and
    // `vant islands-boot --list` never printed a registry.
    const manifest = await islands.getManifest();
    console.log('\n[Islands] Registry:');
    console.log('===============');
    
    for (const [name, config] of Object.entries(manifest.islands)) {
        const status = manifest.hydrated?.includes(name) ? '[hydrated]' : '[static  ]';
        const type = config.type || 'lazy';
        console.log('  ' + status + ' ' + name.padEnd(15) + ' ' + (config.description || ''));
    }
    
    console.log('\n[Islands] ' + Object.keys(manifest.islands).length + ' islands total');
    console.log('[Islands] ' + (manifest.hydrated?.length || 0) + ' hydrated');
}

/**
 * Help
 */
function help() {
    console.log(`
Vant Islands - Componentized Brain Boot

Boot Vant as a componentized brain with lazy-loaded islands.

Usage:
  vant islands-boot [--prompt <text>] [--island <name>] [--list]
  vant islands-boot --create <name> | --delete <name> | --enable <name> | --disable <name>

Options:
  --prompt <text>    Prompt context for auto-hydration (also --prompt=<text>)
  --island <name>    Hydrate one island (also --island=<name>)
  --list             List all islands
  --create <name>    Create a static island (use vant islands create for triggers)
  --delete <name>    Delete an island
  --enable <name>    Enable an island
  --disable <name>   Disable an island
  -h, --help         Show this help

Examples:
  # Create a static island
  vant islands-boot --create my-island

  # Delete an island
  vant islands-boot --delete old-island

  # List islands
  vant islands-boot --list

Architecture:
  - Static: identity, learnings, decisions (always loaded)
  - Lazy: github, linear, etc (on trigger)
  - Gallery: individual PNGs per island
`);
}

/**
 * Main
 */
async function main() {
    if (helpArg) { help(); return; }
    if (listArg) { await listIslands(); return; }
    
    // New: create island
    if (process.argv.includes('--create')) {
        const idx = process.argv.indexOf('--create') + 1;
        const name = process.argv[idx];
        if (!name) { console.error('[Islands] --create needs an island name'); console.error(ISLANDS_USAGE); console.error(ISLANDS_HINT); process.exitCode = 2; return; }
        const result = islands.createIsland(name, { type: 'static', triggers: [] });
        if (result.error) { console.error('[Islands] Not created:', result.error); process.exitCode = 1; return; }
        console.log('[Islands] Created:', result.name || name);
        return;
    }
    
    // New: delete island  
    if (process.argv.includes('--delete')) {
        const idx = process.argv.indexOf('--delete') + 1;
        const name = process.argv[idx];
        if (!name) { console.error('[Islands] --delete needs an island name'); console.error(ISLANDS_USAGE); console.error(ISLANDS_HINT); process.exitCode = 2; return; }
        const result = islands.deleteIsland(name);
        if (result.error) { console.error('[Islands] Not deleted:', result.error); process.exitCode = 1; return; }
        console.log('[Islands] Deleted:', result.name || name);
        return;
    }
    
    // New: enable island
    if (process.argv.includes('--enable')) {
        const idx = process.argv.indexOf('--enable') + 1;
        const name = process.argv[idx];
        if (!name) { console.error('[Islands] --enable needs an island name'); console.error(ISLANDS_USAGE); console.error(ISLANDS_HINT); process.exitCode = 2; return; }
        const result = islands.enableIsland(name);
        if (result.error) { console.error('[Islands] Not enabled:', result.error); process.exitCode = 1; return; }
        console.log('[Islands] Enabled:', result.name || name);
        return;
    }
    
    // New: disable island
    if (process.argv.includes('--disable')) {
        const idx = process.argv.indexOf('--disable') + 1;
        const name = process.argv[idx];
        if (!name) { console.error('[Islands] --disable needs an island name'); console.error(ISLANDS_USAGE); console.error(ISLANDS_HINT); process.exitCode = 2; return; }
        const result = islands.disableIsland(name);
        if (result.error) { console.error('[Islands] Not disabled:', result.error); process.exitCode = 1; return; }
        console.log('[Islands] Disabled:', result.name || name);
        return;
    }
    
    if (islandArg) {
        console.log('[Islands] Hydrating:', islandArg);
        const result = await islands.hydrate(islandArg);
        if (!result) { console.error('[Islands] Hydrate failed:', islandArg); process.exitCode = 1; return; }
        console.log('[Islands] Hydrated:', islandArg);
        return;
    }
    
    await bootBoot(promptArg);
}

main().catch(e => {
    console.error('[Islands] Error:', e.message);
    process.exitCode = 1;
});