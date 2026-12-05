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
 * Exit codes: 0 ok · 1 refused/failed operation · 2 usage error.
 */

const args = process.argv.slice(2);
const subcmd = args[0] || 'list';

const USAGE = `Vant Stream CLI - stream operations

Usage:
  vant stream list                 List streams
  vant stream create <name>        Create a stream
  vant stream push <name> <data>   Enqueue data on a stream
  vant stream pull <name>          Peek the next pending item (never claims a pull)
  vant stream delete <name>        Delete a stream

Exit codes: 0 ok · 1 refused/failed · 2 usage error`;

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(USAGE);
    process.exit(0);
}

function fail(msg) {
    console.error('\u2717 ' + msg);
    process.exit(1);
}

(async () => {
    const stream = require('../lib/stream');

    if (subcmd === 'list' || subcmd === 'ls' || subcmd === 'all') {
        const r = stream.list();
        const list = Array.isArray(r) ? r : (r && Array.isArray(r.streams) ? r.streams : []);
        console.log('Streams: ' + list.length);
        for (const s of list) {
            if (s && typeof s === 'object') console.log(' - ' + (s.name || s.id || JSON.stringify(s)) + ':' + (s.status || s.size || ''));
            else console.log(' - ' + s);
        }
        process.exit(0);
    }

    if (subcmd === 'create' || subcmd === 'new' || subcmd === 'init') {
        const name = args[1];
        if (!name) {
            console.error('Usage: vant stream create <name>');
            process.exit(2);
        }
        const r = await stream.create(name);
        if (r && r.error) fail('create: ' + r.error);
        console.log(JSON.stringify(r, null, 2));
        process.exit(0);
    }

    if (subcmd === 'push' || subcmd === 'send' || subcmd === 'write') {
        const name = args[1];
        const data = args.slice(2).join(' ');
        if (!name || !data) {
            console.error('Usage: vant stream push <name> <data>');
            process.exit(2);
        }
        const r = await stream.enqueue(name, data);
        if (r && r.error) fail('push: ' + r.error);
        console.log(JSON.stringify(r, null, 2));
        process.exit(0);
    }

    if (subcmd === 'pull' || subcmd === 'read' || subcmd === 'recv') {
        const name = args[1];
        if (!name) {
            console.error('Usage: vant stream pull <name>');
            process.exit(2);
        }
        const item = stream.peek(name);
        if (!item) {
            // Peek is a read: nothing pending is a FACT, not a completed pull.
            console.log('No pending work on ' + name);
            process.exit(0);
        }
        console.log(JSON.stringify(item, null, 2));
        process.exit(0);
    }

    if (subcmd === 'delete' || subcmd === 'remove' || subcmd === 'destroy') {
        const name = args[1];
        if (!name) {
            console.error('Usage: vant stream delete <name>');
            process.exit(2);
        }
        const r = await stream.deleteStream(name);
        if (r && r.error) fail('delete: ' + r.error);
        console.log(JSON.stringify(r, null, 2));
        process.exit(0);
    }

    console.error('Unknown stream command: ' + subcmd);
    console.error(USAGE);
    process.exit(2);
})().catch(err => {
    console.error('Stream error: ' + (err && err.message ? err.message : String(err)));
    process.exit(1);
});
