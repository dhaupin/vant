#!/usr/bin/env node
/**
 * Vant Event CLI
 * Event handling and pub/sub
 * 
 * Usage:
 *   vant event emit <event> <data>    # Emit event
 *   vant event listen <event>        # Listen for event
 *   vant event list                  # List event types
 *   vant event history              # Show event history
 *   vant event clear                 # Clear event history
 */

// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const { positionals: _pos, rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const subcmd = args[0] || 'list';
const USAGE = 'Usage: vant event <emit <event> [data]|listen <event>|list|history|clear>';
const HINT = 'Run `vant event --help` for usage.';

if (subcmd === '-h' || subcmd === '--help') {
    console.log(`
Vant Event CLI - Event handling

Usage:
  vant event emit <event> <data>     Emit an event
  vant event listen <event>         Listen for event
  vant event list                   List event types
  vant event history                Show event history
  vant event clear                  Clear event history
`);
    process.exit(0);
}

async function run() {
    try {
        rejectUnknownFlags(args, ['-h', '--help'], USAGE, HINT);
        const event = require('../lib/event');
        
        if (subcmd === 'emit' || subcmd === 'send' || subcmd === 'post') {
            const eventName = _pos(args)[1];
            const data = args.slice(2).join(' ');
            if (!eventName) {
                console.error('Usage: vant event emit <event> [data]');
                process.exit(2);
            }
            console.log('Emitting:', eventName);
            if (data) console.log('Data:', data);
        } else if (subcmd === 'listen' || subcmd === 'watch' || subcmd === 'subscribe') {
            const eventName = _pos(args)[1];
            if (!eventName) refuseUsage('Missing event name.', 'Usage: vant event listen <event>', HINT);
            if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant event listen <event>', HINT);
            console.log('Listening for:', eventName);
        } else if (subcmd === 'list' || subcmd === 'ls' || subcmd === 'types') {
            if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant event list', HINT);
            console.log('Event types:');
            console.log('  - brain:load');
            console.log('  - brain:save');
            console.log('  - agent:spawn');
            console.log('  - agent:complete');
            console.log('  - sync:start');
            console.log('  - sync:complete');
        } else if (subcmd === 'history' || subcmd === 'log' || subcmd === 'events') {
            if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant event history', HINT);
            const evt = require('../lib/event').defaultEvent;
            const list = evt.list();
            console.log('Event history:', list.length);
            list.forEach(e => console.log(' -', e.type, ':', e.data?.substring(0, 50)));
        } else if (subcmd === 'clear' || subcmd === 'reset') {
            if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant event clear', HINT);
            const evt = require('../lib/event').defaultEvent;
            evt.clear();
            console.log('Event history cleared');
        } else {
            refuseUsage('Unknown event command: ' + subcmd, USAGE, HINT);
        }
    } catch (e) {
        console.error('Error:', e.message);
        process.exit(1);
    }
}

run();
