#!/usr/bin/env node
/**
 * Vant Nature CLI
 * The flywheel: momentum, threshold, the clock, and the cosmic posture.
 *
 * Usage:
 *   vant nature status             # Flywheel state (momentum, threshold, last spark)
 *   vant nature config             # The engine's knobs (nature.*, entropy.cosmic)
 *   vant nature info               # What the engine is and where it lives
 */

const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const subcmd = args[0] || 'status';
const asJson = args.includes('--json');
const USAGE = 'Usage: vant nature <status [--json]|config [--json]|info>';
const HINT = 'Run `vant nature --help` for usage.';

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(`
Vant Nature CLI - the hit-and-miss engine

Usage:
  vant nature status [--json]       Flywheel momentum, threshold, last spark
  vant nature config [--json]       The engine knobs (nature.*, entropy.cosmic)
  vant nature info                  What the engine is and where it lives
`);
    process.exit(0);
}

function currentFlywheel() {
    // A booted process owns the instance; otherwise show the persisted state.
    if (global.__vant_nature) return { nature: global.__vant_nature, live: true };
    const Nature = require('../lib/nature');
    let persistence = null;
    try { persistence = require('../lib/memory'); } catch (e) { /* brain unavailable */ }
    return { nature: Nature.sharedBusWired({ persistence }), live: false };
}

async function run() {
    rejectUnknownFlags(args, ['-h', '--help', '--json'], USAGE, HINT);
    const pos = args.filter((a) => !String(a).startsWith('-'));
    if (pos.length > 1) refuseUsage('Unexpected argument: ' + pos[1], USAGE, HINT);
    const config = require('../lib/config');

    if (subcmd === 'status' || subcmd === 'stat') {
        const { nature, live } = currentFlywheel();
        if (!live) { try { await nature.restore(); } catch (e) { /* no saved state */ } }
        const s = nature.status();

        if (asJson) {
            console.log(JSON.stringify({ ...s, live }, null, 2));
            return;
        }

        console.log('Flywheel:');
        console.log('  momentum:      ' + s.momentum + (s.charged ? '  (charged)' : ''));
        console.log('  threshold:     ' + s.threshold);
        console.log('  decay/tick:    ' + s.decay + (s.cosmic ? ' x cosmic jitter' : ''));
        console.log('  tick interval: ' + s.tickInterval + 'ms' + (s.running ? '  (clock running)' : '  (clock idle)'));
        console.log('  last spark:    ' + (s.lastSpark
            ? new Date(s.lastSpark).toISOString() + ' (' + Math.round(s.lastSparkAgoMs / 1000) + 's ago)'
            : 'never'));
        console.log('  sessions:      ' + s.sessions);
        console.log('  total chaos:   ' + s.totalChaos);
        console.log('Cosmic entropy: ' + (s.cosmic
            ? 'ON (sampled through lib/network; adds chaos + jitters the decay)'
            : 'OFF (entropy.cosmic=false; the engine runs on local chaos only)'));
        if (!live) console.log('Note: no booted process in this shell - showing the persisted flywheel.');
    } else if (subcmd === 'config' || subcmd === 'cfg') {
        const rows = {
            'nature.threshold': config.natureThreshold(),
            'nature.decay': config.natureDecay(),
            'nature.tickIntervalMs': config.natureTickIntervalMs(),
            'entropy.cosmic': config.cosmicEntropy()
        };
        if (asJson) { console.log(JSON.stringify(rows, null, 2)); return; }
        console.log('Nature config:');
        for (const [k, v] of Object.entries(rows)) console.log(`  ${k} = ${v}`);
        console.log('\nSet with: vant config set <key> <value>   (per brain)');
    } else if (subcmd === 'info' || subcmd === 'show') {
        console.log('Nature: the hit-and-miss engine');
        console.log('  lib/nature.js                 flywheel + clock + spark (nature:spark on the shared bus)');
        console.log('  lib/connectors/entropy.js     cosmic sample source (opt-in, walled through lib/network)');
        console.log('  lib/habitat.js feed()         chaos input (habitat:chaos on the shared bus)');
        console.log('  lib/backup.js                 listens for a spark -> entropy backup');
        console.log('  lib/vant.js boot              restores momentum, starts the clock, spark -> dream');
        console.log('  memory row `_flywheel`        momentum persisted between sessions');
    } else {
        refuseUsage('Unknown nature command: ' + subcmd + ' (try status, config, info)', USAGE, HINT);
    }
}

run().catch((e) => {
    console.error('vant nature:', e.message);
    process.exit(1);
});
