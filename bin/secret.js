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

// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const _pos = require('../lib/cli-args').positionals;
const args = process.argv.slice(2);
const subcmd = args[0];

async function main() {
    if (!subcmd || subcmd === 'list' || subcmd === 'ls') {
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
        const type = _pos(args)[1] || 'brain';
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
        const type = _pos(args)[1];
        const val = args.slice(2).join(' ');
        if (!type || !val) {
            console.error('Usage: vant secret set <type> <value>');
            process.exit(2);
        }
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
        if (args[1] === '--all') {
            await secret.clearAll();
            console.log("This process's secret cache cleared (nothing durable exists: env vars are managed outside vant).");
        } else {
            const type = _pos(args)[1] || 'brain';
            await secret.clear(type);
            console.log(`${type}: cleared from this process's cache (nothing durable exists: env vars are managed outside vant).`);
        }
        return;
    }
    
    if (subcmd === 'info') {
        const type = _pos(args)[1] || 'brain';
        const info = secret.info(type);
        console.log(`Secret: ${type}`);
        console.log(`  Description: ${info.description}`);
        console.log(`  Env key: ${info.envKey}`);
        console.log(`  Has secret: ${info.hasSecret}`);
        return;
    }
    
    if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
        console.log(`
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
`);
        return;
    }
    
    console.error('Unknown command:', subcmd);
    console.error('Run "vant secret --help" for usage');
    process.exit(1);
}

main();
