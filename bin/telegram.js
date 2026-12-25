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
const _pos = require('../lib/cli-args').positionals;
const args = process.argv.slice(2);
const subcmd = args[0] || 'status';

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
    const telegram = require('../lib/telegram');
    
    if (subcmd === 'status' || subcmd === 'stat' || subcmd === 'info') {
        console.log('Telegram bot status:');
        console.log('  Module loaded: yes');
        console.log('  Methods:', Object.keys(telegram).length);
    } else if (subcmd === 'send' || subcmd === 'message' || subcmd === 'msg') {
        const chat = _pos(args)[1];
        const msg = args.slice(2).join(' ');
        if (!chat || !msg) {
            console.error('Usage: vant telegram send <chat> <message>');
            process.exit(2);
        }
        console.log('Sending to', chat + ':', msg);
    } else if (subcmd === 'list' || subcmd === 'ls' || subcmd === 'chats') {
        console.log('Chats: (configure telegram bot to track chats)');
    } else if (subcmd === 'hook' || subcmd === 'webhook') {
        const url = _pos(args)[1];
        if (!url) {
            console.error('Usage: vant telegram hook <url>');
            process.exit(2);
        }
        console.log('Setting webhook:', url);
    } else {
        console.log('Usage: vant telegram <command>');
        process.exit(2);
    }
}

run();
