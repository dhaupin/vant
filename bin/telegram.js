#!/usr/bin/env node
/**
 * Vant Telegram CLI
 * Placeholder wrapper: verbs print placeholders; use vant bot for polling.
 * 
 * Usage:
 *   vant telegram status            # Show bot status
 *   vant telegram send <chat> <msg> # Send message
 *   vant telegram list             # List chats
 */

// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const { positionals: _pos, rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const subcmd = args[0] || 'status';
const USAGE = 'Usage: vant telegram <status|send <chat> <message>|list|hook <url>>';
const HINT = 'Run `vant telegram --help` for usage.';

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(`
Vant Telegram CLI - placeholder wrapper

Note: in this build these verbs print placeholders and do not control a
running bot. Use vant bot for the polling bot.

Usage:
  vant telegram status              Show placeholder bot status
  vant telegram send <chat> <msg>   Print a send placeholder (does not send)
  vant telegram list                Print a chats placeholder
  vant telegram hook <url>          Print a webhook placeholder
`);
    process.exit(0);
}

function run() {
    rejectUnknownFlags(args, [], USAGE, HINT);
    const telegram = require('../lib/telegram');
    
    if (subcmd === 'status' || subcmd === 'stat' || subcmd === 'info') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant telegram status', HINT);
        console.log('Telegram bot status:');
        console.log('  Module loaded: yes');
        console.log('  Methods:', Object.keys(telegram).length);
    } else if (subcmd === 'send' || subcmd === 'message' || subcmd === 'msg') {
        const chat = _pos(args)[1];
        const msg = args.slice(2).join(' ');
        if (!chat || !msg) refuseUsage('Missing chat or message.', 'Usage: vant telegram send <chat> <message>', HINT);
        console.log('Sending to', chat + ':', msg);
    } else if (subcmd === 'list' || subcmd === 'ls' || subcmd === 'chats') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant telegram list', HINT);
        console.log('Chats: (configure telegram bot to track chats)');
    } else if (subcmd === 'hook' || subcmd === 'webhook') {
        const url = _pos(args)[1];
        if (!url) refuseUsage('Missing webhook url.', 'Usage: vant telegram hook <url>', HINT);
        if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant telegram hook <url>', HINT);
        console.log('Setting webhook:', url);
    } else {
        refuseUsage('Unknown telegram command: ' + subcmd, USAGE, HINT);
    }
}

run();
