#!/usr/bin/env node
/**
 * Vant Auth CLI
 * Session status and placeholder account actions
 *
 * Usage:
 *   vant auth login <user>          # Placeholder
 *   vant auth logout                 # Placeholder
 *   vant auth session               # Show configured GitHub session
 *   vant auth token <user>         # Placeholder
 *   vant auth verify <token>       # Placeholder
 */

// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const args = process.argv.slice(2);
const subcmd = args[0] || 'session';

if (args.includes('-h') || args.includes('--help') || subcmd === 'help') {
    console.log(`
Vant Auth CLI - session status and placeholder account actions

Usage:
  vant auth session                  Show the configured GitHub session
  vant auth login <user>             Print a placeholder login line
  vant auth logout                   Print a placeholder logout line
  vant auth token <user>            Print a placeholder token line
  vant auth verify <token>          Print a placeholder verify line
  vant auth refresh                  Print a placeholder refresh line

Only session reads the configured GitHub user (or reports not logged in).
The other verbs print placeholder lines only; they do not change credentials
or issue tokens.
`);
    process.exit(0);
}

function usageError(message) {
    if (message) console.error(message);
    console.error('Usage: vant auth <session|login <user>|logout|token <user>|verify <token>|refresh>');
    process.exit(2);
}

function run() {
    const auth = require('../lib/auth');
    const config = require('../lib/config');
    const rest = args.slice(1);
    const badFlag = rest.find((a) => typeof a === 'string' && a.startsWith('-'));
    if (badFlag) usageError('Unknown option: ' + badFlag);

    const oneArg = (label) => {
        if (rest.length !== 1) usageError('Usage: vant auth ' + label);
        return rest[0];
    };
    const noArgs = () => {
        if (rest.length !== 0) usageError('vant auth ' + subcmd + ' takes no arguments');
    };

    if (subcmd === 'login' || subcmd === 'signin') {
        const user = oneArg('login <user>');
        console.log('Logging in:', user);
        console.log('(Auth requires GitHub token in config)');
    } else if (subcmd === 'logout' || subcmd === 'signout') {
        noArgs();
        console.log('Logging out...');
    } else if (subcmd === 'session' || subcmd === 'whoami') {
        noArgs();
        const github = config.getGithub();
        if (github && github.user) {
            console.log('Session:');
            console.log('  User:', github.user);
            console.log('  Token: configured');
        } else {
            console.log('Session: not logged in');
        }
    } else if (subcmd === 'token' || subcmd === 'apikey') {
        const user = oneArg('token <user>');
        console.log('Generating token for:', user);
    } else if (subcmd === 'verify' || subcmd === 'check') {
        oneArg('verify <token>');
        console.log('Verifying token...');
    } else if (subcmd === 'refresh' || subcmd === 'renew') {
        noArgs();
        console.log('Refreshing session...');
    } else {
        console.log('Usage: vant auth <command>');
        process.exit(2);
    }
}

run();
