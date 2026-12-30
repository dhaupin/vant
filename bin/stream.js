#!/usr/bin/env node
/**
 * Vant Stream CLI
 *
 * (audit round 20) create/push/pull/delete printed "Creating stream:",
 * "Pushing to", "Pulling from" and exited 0 without calling lib/stream.js.
 * lib/stream.js has the real primitives (create, enqueue, peek, deleteStream,
 * list), so they are wired here and the exit code comes from the result.
 * `pull` peeks: an empty stream is reported as empty, never as a successful
 * pull.
 *
 * (round 51) The exit code EQUALS the verdict that was printed. `push` used to
 * print `persisted:false` and exit 0, so a caller that only reads the status
 * (a script, a `&&` chain) saw a durable enqueue that never happened.
 *
 * Exit codes: 0 ok · 1 refused/failed operation (including "enqueued but not
 * durable") · 2 usage error.
 */

// A token that starts with `-` is a FLAG, never a value (T1050).
const { positionals, isFlag } = require('../lib/cli-args');
const args = process.argv.slice(2);
const subcmd = args[0] || 'list';

const USAGE = `Vant Stream CLI - stream operations

Usage:
  vant stream list                 List streams
  vant stream create <name>        Create a stream
  vant stream push <name> <data>   Enqueue data on a stream
  vant stream pull <name>          Peek the next pending item (never claims a pull)
  vant stream delete <name>        Delete a stream

Exit codes: 0 ok · 1 refused/failed (incl. enqueued-but-not-durable) · 2 usage error`;

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help' || args.includes('-h') || args.includes('--help')) {
    console.log(USAGE);
    process.exit(0);
}

// Stream takes no options. Refuse unknown flags and extra positionals before
// any list/create/push/pull/delete action (a `delete --bogus` must not delete).
const rest = args.slice(1);
const badFlag = rest.find((a) => isFlag(a));
if (badFlag) {
    console.error('Unknown option: ' + badFlag);
    console.error(USAGE);
    process.exit(2);
}

function fail(msg) {
    console.error('\u2717 ' + msg);
    process.exit(1);
}

(async () => {
    const stream = require('../lib/stream');

    if (subcmd === 'list' || subcmd === 'ls' || subcmd === 'all') {
        if (rest.length > 0) {
            console.error('Unexpected argument: ' + rest[0]);
            console.error(USAGE);
            process.exit(2);
        }
        const r = stream.list();
        if (r && r.error) fail('list: ' + r.error + (r.code ? ' (' + r.code + ')' : ''));
        const list = Array.isArray(r) ? r : (r && Array.isArray(r.streams) ? r.streams : []);
        console.log('Streams: ' + list.length);
        for (const s of list) {
            if (s && typeof s === 'object') console.log(' - ' + (s.name || s.id || JSON.stringify(s)) + ':' + (s.status || s.size || ''));
            else console.log(' - ' + s);
        }
        process.exit(0);
    }

    if (subcmd === 'create' || subcmd === 'new' || subcmd === 'init') {
        const name = positionals(args)[1];
        if (rest.length !== 1 || !name) {
            if (rest.length > 1) console.error('Unexpected argument: ' + rest[1]);
            console.error('Usage: vant stream create <name>');
            process.exit(2);
        }
        const r = await stream.create(name);
        if (r && r.error) fail('create: ' + r.error);
        console.log(JSON.stringify(r, null, 2));
        if (!r || r.created !== true) fail('create: ' + name + ' was not created');
        process.exit(0);
    }

    if (subcmd === 'push' || subcmd === 'send' || subcmd === 'write') {
        const pos = positionals(args);
        const name = pos[1];
        const data = pos.slice(2).join(' ');
        if (!name || !data.trim()) {
            console.error('Usage: vant stream push <name> <data>');
            process.exit(2);
        }
        const r = await stream.enqueue(name, data);
        if (r && r.error) fail('push: ' + r.error);
        console.log(JSON.stringify(r, null, 2));
        // The row is in memory, but the status must say it is not durable —
        // printing `persisted:false` and exiting 0 was the round-51 defect.
        if (r && r.persisted === false) {
            console.error('\u2717 push: enqueued but NOT durable (' +
                (r.persistCode || 'E_STREAM_PERSIST') + '): ' + (r.persistReason || 'unknown'));
            process.exit(1);
        }
        process.exit(0);
    }

    if (subcmd === 'pull' || subcmd === 'read' || subcmd === 'recv') {
        const name = positionals(args)[1];
        if (rest.length !== 1 || !name) {
            if (rest.length > 1) console.error('Unexpected argument: ' + rest[1]);
            console.error('Usage: vant stream pull <name>');
            process.exit(2);
        }
        const item = stream.peek(name);
        if (item && item.error) fail('pull: ' + item.error + (item.code ? ' (' + item.code + ')' : ''));
        if (!item) {
            // Peek is a read: nothing pending is a FACT, not a completed pull.
            console.log('No pending work on ' + name);
            process.exit(0);
        }
        console.log(JSON.stringify(item, null, 2));
        process.exit(0);
    }

    if (subcmd === 'delete' || subcmd === 'remove' || subcmd === 'destroy') {
        const name = positionals(args)[1];
        if (rest.length !== 1 || !name) {
            if (rest.length > 1) console.error('Unexpected argument: ' + rest[1]);
            console.error('Usage: vant stream delete <name>');
            process.exit(2);
        }
        const r = await stream.deleteStream(name);
        if (r && r.error) fail('delete: ' + r.error);
        console.log(JSON.stringify(r, null, 2));
        if (!r || r.deleted !== true) fail('delete: ' + name + ' was not deleted');
        // A partial shard cleanup is a FACT to report, not a refused delete:
        // the absent shards are already gone, so the stream is gone with them.
        if (r.partsRemovedComplete === false) {
            console.error('\u26a0 delete: ' + Math.max(0, (r.partsExpected || 0) - (r.partsRemoved || 0)) +
                ' shard(s) of ' + name + ' were already absent (partsExpected=' + r.partsExpected +
                ', partsRemoved=' + r.partsRemoved + ')');
        }
        if (r.persistedRemoved === false) {
            console.error('\u26a0 delete: no persisted row was found for ' + name + ' (memory-only stream)');
        }
        process.exit(0);
    }

    console.error('Unknown stream command: ' + subcmd);
    console.error(USAGE);
    process.exit(2);
})().catch(err => {
    console.error('Stream error: ' + (err && err.message ? err.message : String(err)));
    process.exit(1);
});
