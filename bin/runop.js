#!/usr/bin/env node
/**
 * Vant Runop CLI (v0.8.6)
 * Now uses pipeline.js (runop absorbed)
 *
 * Usage:
 *   vant runop init                  # Initialize layers
 *   vant runop start               # Start runtime
 *   vant runop status              # Check status
 *   vant runop stop                # Stop runtime
 *
 * EXIT CONTRACT (round 41): the status this CLI exits with is the verdict it
 * prints. Round 40 made a gated layer that fails to start answer
 * `{started:false, status:'degraded', failedLayers:[…]}` instead of inventing a
 * running runtime, but this CLI still printed that answer and exited 0 — so a
 * supervisor chaining `vant runop start && …` proceeded on a runtime whose
 * door never bound. A refused start, a degraded status and a stop whose mcp
 * layer did not answer are all refusal (1); usage is 2; help is 0. `start` on
 * an ALREADY running runtime is 0: the supervisor asked for a running runtime
 * and there is one.
 */

const args = process.argv.slice(2);
const subcmd = args[0] || 'status';

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help' || args.includes('-h') || args.includes('--help')) {
    console.log(`
Vant Runop CLI (v0.8.6) - Pipeline Runtime
Runop absorbed into pipeline.js

Usage:
  vant runop init                  Initialize runtime layers
  vant runop start                Start runtime (alias for init)
  vant runop status               Check runtime status
  vant runop stop                 Stop runtime

Exit: 0 started/running/stopped clean, 1 degraded or a refused start/stop,
      2 usage.
`);
    process.exit(0);
}
// Whole-argv validation runs BEFORE the pipeline is loaded: an extra token
// or flag must not start, stop, or report the runtime.
if (args.length > 1) {
    console.error('Usage: vant runop <init|start|status|stop>');
    console.error('Unexpected argument(s): ' + args.slice(1).join(' '));
    process.exit(2);
}

/** "mcp (EADDRINUSE: listen EADDRINUSE)" — one shape for every failure row. */
function describeLayer(f) {
    const name = f && f.name ? f.name : 'unknown';
    const code = f && f.code ? f.code + ': ' : '';
    const error = f && f.error ? f.error : 'failed to start';
    return `${name} (${code}${error})`;
}

/**
 * A stop that reports its mcp layer as failed or timed out means the door may
 * still be listening: the printed verdict says so, so the exit status must too.
 */
function stopRefused(result) {
    return !!(result && typeof result.mcp === 'string' &&
        (result.mcp === 'timeout' || result.mcp.startsWith('failed')));
}

async function run() {
    const pipeline = require('../lib/pipeline');

    if (subcmd === 'init' || subcmd === 'start') {
        const result = await pipeline.initLayers({ debug: true });
        console.log('Runtime initialized:', result);

        if (result && result.error === 'Already running') {
            // Idempotent: the thing the caller asked for is already true.
            console.log('[runop] Already running (agent ' + (result.agentId || 'unknown') + ').');
            process.exit(0);
        }

        const failed = result && Array.isArray(result.failedLayers) ? result.failedLayers : [];
        const started = !!(result && result.started === true && result.status === 'running');

        if (!started) {
            console.error('[runop] Not started: ' + (failed.length
                ? failed.map(describeLayer).join(', ')
                : 'runtime answered ' + (result && result.status ? result.status : 'no verdict')));
            // Layers that did load are still in the process; the verdict (not a
            // bare exit) is what the refusal is about — stop is not implicit.
            process.exit(1);
        }

        console.log('[runop] Running: layers ' + (result.layers || []).join(', ') + '.');
        process.exit(0);
    }

    if (subcmd === 'status' || subcmd === 'stat') {
        const status = pipeline.getStatus();
        console.log('Pipeline status:');
        console.log('  Name:', status.name);
        console.log('  Version:', status.version);
        console.log('  Modes:', status.modes.join(', '));
        console.log('  Handlers:', Object.entries(status.handlers).map(([k,v]) => k + ':' + (v?'✓':'✗')).join(', '));

        // (round 41) `status` is a supervisor probe: it must show the RUNTIME
        // state and failures, not only the handler table, and it must not exit
        // 0 over a degraded runtime.
        const runtime = typeof pipeline.getRuntimeStatus === 'function' ? pipeline.getRuntimeStatus() : null;
        if (runtime) {
            console.log('  Status:', runtime.status || 'unknown');
            console.log('  Layers:', (runtime.layers || []).length ? runtime.layers.join(', ') : '(none)');
            if (Array.isArray(runtime.failedLayers) && runtime.failedLayers.length) {
                console.error('[runop] Degraded: ' + runtime.failedLayers.map(describeLayer).join(', '));
                process.exit(1);
            }
        }
        process.exit(0);
    }

    if (subcmd === 'stop') {
        const result = await pipeline.runtimeStop();
        console.log('Runtime stopped:', result);
        if (stopRefused(result)) {
            console.error('[runop] Stop incomplete: mcp ' + result.mcp + '.');
            process.exit(1);
        }
        process.exit(0);
    }

    console.error('Usage: vant runop <init|start|status|stop>');
    process.exit(2);
}

run().catch(e => {
    console.error('Error:', e.message);
    process.exit(1);
});
