#!/usr/bin/env node
/**
 * Vant Embed CLI
 * Embedding/vector operations
 * 
 * Usage:
 *   vant embed list                       # List available providers
 *   vant embed generate <text>           # Generate embedding
 *   vant embed set <provider>            # Set default provider
 *   vant embed info                       # Show provider info
 */

const embed = require('../lib/embed');
const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');

const args = process.argv.slice(2);
const subcmd = args[0] || '';

const USAGE = `
Vant Embed CLI - Embedding/vector operations

Usage:
  vant embed list                       List available providers
  vant embed generate <text>           Generate embedding for text
  vant embed set <provider>            Set default provider (openai, local, hash)
  vant embed info                       Show current provider info
  vant embed batch <text1> <text2>...  Generate embeddings for multiple texts

Providers:
  - hash:   Word-hashing (free, always works)
  - local:  Local transformers (requires @xenova/transformers)
  - openai: OpenAI text-embedding-3-small (requires OPENAI_API_KEY)
`;

// A bare `vant embed` is the USAGE invocation: it used to default the verb to
// the literal string 'help', which no branch handled, so the operator was told
// "Unknown embed verb: help" - a verb they never typed. House convention:
// usage on STDOUT, exit 1 for no args, exit 0 for an explicit help request.
if (!subcmd || subcmd === 'help' || subcmd === '-h' || subcmd === '--help') {
    console.log(USAGE);
    process.exit(subcmd ? 0 : 1);
}

async function run() {
    const USAGE = 'Usage: vant embed <list|generate <text>|set <provider>|info|batch <text1> <text2>...>';
    const HINT = 'Run `vant embed --help` for usage.';
    rejectUnknownFlags(args, [], USAGE, HINT);
    if (subcmd === 'list' || subcmd === 'ls') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant embed list', HINT);
        const list = embed.listProviders();
        console.log('Available providers:', list.join(', '));
    } else if (subcmd === 'set') {
        const name = args[1];
        if (!name) refuseUsage('Missing provider.', 'Usage: vant embed set <provider>', HINT);
        if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant embed set <provider>', HINT);
        if (!['openai', 'local', 'hash'].includes(name)) {
            refuseUsage('Invalid provider: ' + name + ' (expected openai, local or hash)', 'Usage: vant embed set <provider>', HINT);
        }
        embed.setProvider(name);
        console.log('Set provider:', name);
    } else if (subcmd === 'info') {
        if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant embed info', HINT);
        const info = embed.getProviderInfo();
        console.log(JSON.stringify(info, null, 2));
    } else if (subcmd === 'generate') {
        const text = args.slice(1).join(' ');
        if (!text) {
            console.error('Usage: vant embed generate <text>');
            process.exit(2);
        }
        const embedding = await embed.generate(text);
        console.log(JSON.stringify(embedding, null, 2));
    } else if (subcmd === 'batch') {
        const texts = args.slice(1);
        if (texts.length === 0) {
            refuseUsage('Missing texts.', 'Usage: vant embed batch <text1> <text2> ...', HINT);
        }
        const embeddings = await embed.generateBatch(texts);
        console.log(JSON.stringify(embeddings, null, 2));
    } else {
        // (round-21 audit) an unknown verb is a USAGE error (rc 2), not a
        // failed operation (rc 1) - the contract rounds 16-20 settled for
        // every other bin (bin/tempo.js is the shape).
        refuseUsage('Unknown embed verb: ' + subcmd + ' (available: list, generate, set, info, batch)', USAGE, HINT);
    }
}

run().catch(e => {
    console.error('Error:', e.message);
    process.exit(1);
});
