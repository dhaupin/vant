#!/usr/bin/env node
/**
 * Vant Cron CLI
 * Cron job management
 * 
 * Usage:
 *   vant cron list           # List cron jobs
 *   vant cron add <spec> <cmd> # Add cron job
 *   vant cron remove <id>   # Remove cron job
 *   vant cron run <id>      # Run job now
 *   vant cron status        # Show cron status
 */

const args = process.argv.slice(2);
const subcmd = args[0] || 'list';

if (subcmd === '-h' || subcmd === '--help') {
    console.log(`
Vant Cron CLI - Cron job management

Usage:
  vant cron list              List cron jobs
  vant cron add <spec> <cmd>  Add interval job
  vant cron remove <id>       Remove cron job
  vant cron run <id>          Run job immediately
  vant cron status            Show cron daemon status

Spec format (INTERVALS):
  30s    = every 30 seconds
  10m    = every 10 minutes
  2h     = every 2 hours
  90000  = milliseconds (1000-86400000)
`);
    process.exit(0);
}

async function run() {
    try {
        const cron = require('../lib/cron');
        
        if (subcmd === 'list' || subcmd === 'ls') {
            // (R4-F1, #194) The CLI never persisted jobs, so `add` reported
            // success and a later `list` in a FRESH process answered 0.
            // Honest add: this is a scheduler slot in THIS process (and the
            // help says so). list stays the in-memory view of that one fact.
            const jobs = cron.list();
            console.log('Cron jobs (this process, not persisted):', jobs.length);
            // (vant#641) The lease is part of the row: a job held by another
            // process must LOOK held, or "why did my job not run" has no answer
            // on the operator surface.
            jobs.forEach(j => {
                // `held` is list()'s own _leaseView() shape, not a status field.
                const lease = j.lease && j.lease.held // STATUS-FIELD-OK: from list()'s _leaseView()
                    ? ' [leased by pid ' + ((j.lease.holder && j.lease.holder.pid) || '?') +
                        (j.lease.expiresAt ? ' until ' + new Date(j.lease.expiresAt).toISOString() : '') +
                        (j.lease.expired ? ', expired: next run may take over' : '') + ']'
                    : '';
                console.log(' -', j.id, ':', j.enabled ? 'enabled' : 'disabled',
                    j.skips ? '(' + j.skips + ' fire(s) skipped: lease held)' : '', lease);
            });
        } else if (subcmd === 'add' || subcmd === 'schedule') {
            // (R4-F1, #194) routed to lib/cron.add with interval specs
            // ("30s"/"10m"/"2h"/ms); cron expressions are rejected with a
            // pointer at docs/operations/cron.md.
            const spec = args[1];
            const cmd = args.slice(2).join(' ');
            if (!spec || !cmd) {
                console.error('Usage: vant cron add <spec> <command>');
                process.exit(2);
            }
            const result = await cron.add(spec, cmd);
            if (!result || typeof result !== 'object' || !result.id) {
                console.error('Failed to schedule job:', spec, '- no schedule id was returned');
                process.exitCode = 1;
                return;
            }
            // add() returns the schedule() envelope ({ id, scheduled }) —
            // print the human copyable id, not the envelope, so the id the
            // user pastes into `cron remove` is the id remove accepts.
            //
            // (2026-12-04, door-truth round 2) The caveat used to be printed
            // only when `result.scheduled` was falsy - which it never is, so
            // the door answered a bare "Added job: id" for a slot that dies
            // with this process (measured: `vant cron add 10m "echo hi"` ->
            // rc 0, "Added job: cli.echo-hi.<id>", and a later `cron list`
            // answered 0). The CLI is one-shot: say so every time, before the
            // id, and keep the id last so `$(... | tail -1)` still works.
            console.log('Scheduled in THIS process only - not persisted, so nothing runs after this command exits.');
            console.log('  For a durable schedule use lib/cron.js schedule() in a long-lived process, or a real crontab entry.');
            if (result && typeof result === 'object' && result.id) {
                console.log('Added job:', result.id);
            } else {
                console.log('Added job:', result);
            }
        } else if (subcmd === 'remove' || subcmd === 'rm' || subcmd === 'delete') {
            const id = args[1];
            if (!id) {
                console.error('Usage: vant cron remove <id>');
                process.exit(2);
            }
            const existed = await cron.remove(id);
            if (existed) {
                console.log('Removed job:', id);
            } else {
                // Informational, not a failure: this CLI is one-shot, so the id
                // usually lives in another process. Nothing was removed here.
                console.error('No scheduled job with id:', id, '(nothing was scheduled in this process)');
            }
        } else if (subcmd === 'run' || subcmd === 'execute' || subcmd === 'now') {
            const id = args[1];
            if (!id) {
                console.error('Usage: vant cron run <id>');
                process.exit(2);
            }
            // (round 46) `cron.run()` returns a PROMISE for an async handler.
            // Not awaiting it meant the process exited on the old 150ms timer
            // before the handler settled: a handler that threw printed
            // "Ran job" with rc 0 and its error was never shown. Await the
            // verdict, say what happened, and let the exit status match it.
            const r = await cron.run(id);
            if (!r) {
                console.error('Run failed:', id, '(no result from the handler)');
                process.exitCode = 1;
            } else if (r.error) {
                console.error('Run failed:', r.error);
                if (r.code) console.error('  code:', r.code);
                process.exitCode = 1;
            } else {
                console.log('Ran job:', id, r.runs ? '(runs: ' + r.runs + ')' : '');
            }
        } else if (subcmd === 'status' || subcmd === 'info') {
            // (bin-truthfulness) lib/cron.getStatus() returns
            // { enabled, tasks } — the arrow-property shape the gate's fn/class
            // scanner can't see from OTHER lib files' getStatus bodies. The
            // field is real; STATUS-FIELD-OK documents the provenance.
            const st = cron.getStatus();
            console.log('Cron daemon (this process):');
            console.log('  Tasks:', st.tasks ? st.tasks : cron.list().length); // STATUS-FIELD-OK: lib/cron.js:384 returns {enabled, tasks: _tasks.size} — real field on the real shape
        } else {
            console.error('Unknown cron command:', subcmd);
            console.error('Usage: vant cron <list|add|remove|run|status> [args]');
            process.exit(2);
        }
    } catch (e) {
        console.error('Error:', e.message);
        process.exit(1);
    }
}

// (round 46) The exit status is the verdict, and the process stays alive until
// the command's own work settles. The old tail was a 150ms unref'd timer that
// always exited 0 — an async `cron run` handler was cut off before it could
// throw, so a failing job answered "Ran job" with rc 0.
const HARD_TIMEOUT_MS = 120000;
const startedAt = Date.now();
let finished = false;

run().then(
    () => { finished = true; },
    (e) => {
        console.error('Error:', (e && e.message) || String(e));
        process.exitCode = 1;
        finished = true;
    }
);

// (R4-F1, #194) A scheduled interval keeps the event loop alive — without an
// explicit exit, `vant cron add 30s ...` HUNG after printing its result. The
// CLI is one-shot: report, then leave (the schedule itself is in-process only
// and dies with the process, which the add/list copy already says).
const watchdog = setInterval(() => {
    if (!finished && Date.now() - startedAt < HARD_TIMEOUT_MS) return;
    clearInterval(watchdog);
    if (!finished) {
        console.error('Error: the command did not settle within ' + HARD_TIMEOUT_MS + 'ms');
        process.exit(1);
    }
    process.exit(process.exitCode || 0);
}, 25);
process.on('exit', () => {});
