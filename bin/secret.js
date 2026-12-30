#!/usr/bin/env node
/**
 * Vant Secret CLI
 * Manage secrets/passwords for Vant
 *
 * Usage:
 *   vant secret list               # List secret types
 *   vant secret get <type>         # Get a secret (brain, github, etc.)
 *   vant secret set <type> <val>  # Refused: the store is per-process memory only
 *   vant secret clear <type>      # Clear this process's cache only
 *   vant secret clear --all       # Clear this process's cache only
 *   vant secret info <type>       # Show secret info
 *
 * Examples:
 *   vant secret list
 *   vant secret get brain
 *   vant secret info github
 */

const secret = require('../lib/secret');

const args = process.argv.slice(2);
const subcmd = args[0];

const HELP = `
Vant Secret CLI - Manage secrets/passwords

Usage:
  vant secret list                List secret types and their env keys
  vant secret get <type>          Get a secret from this process
  vant secret set <type> <val>    Refused: the store is per-process memory only
  vant secret clear <type>        Clear this process's cache only
  vant secret clear --all         Clear this process's cache only
  vant secret info <type>         Show secret info

Set always refuses: lib/secret keeps values in process memory only. Export
the type's env key (vant secret list) or use vant config set for config keys.

Secret types:
  brain       - Brain/horcrux encryption
  github      - GitHub API access
  openai      - OpenAI API access
  anthropic   - Anthropic/Claude API access
  telegram    - Telegram bot token
  slack       - Slack bot token

Examples:
  vant secret list
  vant secret get brain
  vant secret info github
`;

function _isFlag(token) {
    return typeof token === 'string' && token.length > 1 && token.startsWith('-');
}

function _failUsage(message, usage) {
    console.error(message);
    if (usage) console.error('Usage: ' + usage);
    console.error('Run: vant secret --help');
    process.exit(2);
}

function _checkType(type) {
    if (!type) return;
    if (!/^[A-Za-z0-9_-]+$/.test(type)) {
        _failUsage('Invalid secret type "' + type + '": use letters, numbers, "_" or "-".\nRun `vant secret list` to see the secret types.');
    }
}

async function main() {
    if (args.includes('-h') || args.includes('--help') || subcmd === 'help') {
        console.log(HELP);
        return;
    }

    if (!subcmd || subcmd === 'list' || subcmd === 'ls') {
        const rest = args.slice(1);
        const badFlag = rest.find(_isFlag);
        if (badFlag) _failUsage('Unknown option: ' + badFlag, 'vant secret list');
        if (rest.length) _failUsage('Unexpected argument: ' + rest[0], 'vant secret list');
        console.log('Secret types:');
        for (const type of secret.types()) {
            const info = secret.info(type);
            console.log(`  ${type}: ${info.description}`);
            console.log(`    Env: ${info.envKey}`);
            console.log(`    Has: ${info.hasSecret ? 'yes' : 'no'}`);
        }
        return;
    }

    if (subcmd === 'get') {
        const rest = args.slice(1);
        const badFlag = rest.find(_isFlag);
        if (badFlag) _failUsage('Unknown option: ' + badFlag, 'vant secret get <type>');
        if (rest.length > 1) _failUsage('Unexpected argument: ' + rest[1], 'vant secret get <type>');
        const type = rest[0] || 'brain';
        _checkType(type);
        try {
            const val = await secret.get(type);
            console.log(`${type}: ${val.substring(0, 10)}...`);
        } catch (e) {
            console.error('Error:', e.message);
            process.exit(1);
        }
        return;
    }

    if (subcmd === 'set') {
        const rest = args.slice(1);
        const badFlag = rest.find(_isFlag);
        if (badFlag) _failUsage('Unknown option: ' + badFlag, 'vant secret set <type> <value>');
        const type = rest[0];
        const val = rest.slice(1).join(' ');
        if (!type || !val) {
            _failUsage('Missing secret type or value.', 'vant secret set <type> <value>');
        }
        _checkType(type);
        // (round-21 audit) This used to call secret.set() and print
        // "<type>: set" rc 0. lib/secret.js set() writes the PROCESS-MEMORY
        // cache only - there is no durable store behind it - and a CLI
        // invocation is its own process, so the value was gone before the
        // next command could read it (measured: `secret set github x` then
        // `secret get github` answered "No secret available", rc 1). A
        // success line for a credential nobody stored is the worst kind of
        // lie: the operator believes the secret is in place. Refuse, and
        // name the routes that DO persist.
        const info = secret.info(type);
        console.error(`vant secret set cannot persist '${type}': the secret store is per-process memory, so a value set here is gone when this command exits.`);
        console.error('  durable routes:');
        console.error(`    export ${info.envKey || '<ENV_KEY>'}=<value>    # shell / CI secret`);
        console.error('    vant config set <key> <value>             # brain config (token-shaped keys)');
        console.error('  run `vant secret list` for each type\'s env key.');
        process.exit(1);
    }

    if (subcmd === 'clear') {
        // (round-21 audit) clear() is cache-only too: say what was actually
        // cleared instead of claiming a durable wipe ("<type>: cleared" read
        // as "the stored secret is gone" when nothing was ever stored).
        const rest = args.slice(1);
        if (rest[0] === '--all') {
            if (rest.length > 1) _failUsage('Unexpected argument: ' + rest[1], 'vant secret clear --all');
            await secret.clearAll();
            console.log("This process's secret cache cleared (nothing durable exists: env vars are managed outside vant).");
            return;
        }
        const badFlag = rest.find(_isFlag);
        if (badFlag) _failUsage('Unknown option: ' + badFlag, 'vant secret clear [type] | vant secret clear --all');
        if (rest.length > 1) _failUsage('Unexpected argument: ' + rest[1], 'vant secret clear [type] | vant secret clear --all');
        const type = rest[0] || 'brain';
        _checkType(type);
        await secret.clear(type);
        console.log(`${type}: cleared from this process's cache (nothing durable exists: env vars are managed outside vant).`);
        return;
    }

    if (subcmd === 'info') {
        const rest = args.slice(1);
        const badFlag = rest.find(_isFlag);
        if (badFlag) _failUsage('Unknown option: ' + badFlag, 'vant secret info <type>');
        if (rest.length > 1) _failUsage('Unexpected argument: ' + rest[1], 'vant secret info <type>');
        const type = rest[0] || 'brain';
        _checkType(type);
        const info = secret.info(type);
        console.log(`Secret: ${type}`);
        console.log(`  Description: ${info.description}`);
        console.log(`  Env key: ${info.envKey}`);
        console.log(`  Has secret: ${info.hasSecret}`);
        return;
    }

    if (_isFlag(subcmd)) {
        _failUsage('Unknown option: ' + subcmd + '.');
    }
    console.error('Unknown command:', subcmd);
    console.error('Run "vant secret --help" for usage');
    process.exit(2);
}

main().catch(e => {
    console.error('Error:', e && e.message ? e.message : String(e));
    process.exit(1);
});
