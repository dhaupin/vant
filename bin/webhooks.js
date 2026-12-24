#!/usr/bin/env node
/**
 * Vant Webhooks - webhook intake door
 *
 * (2026-12-04) This file used to print "Adding webhook: URL/Event", "Removing
 * webhook: id" and "Testing webhook: id" while persisting NOTHING, and `list`
 * always answered "(No webhooks configured)" - a door that claimed to manage a
 * registry that does not exist. lib/webhooks.js keeps its registry in memory,
 * per process: a hook exists because code called register() while the server
 * was up. There is no on-disk store to list or edit, so the CLI says so and
 * refuses the three verbs it cannot honour, instead of pretending.
 *
 * Usage:
 *   vant webhooks list                # explain where hooks live
 *   vant webhooks add <url> <event>   # refused: no persistent registry
 *   vant webhooks remove <id>         # refused: no persistent registry
 *   vant webhooks test <id>           # refused: no persistent registry
 */

const args = process.argv.slice(2);
const action = args[0];

const USAGE = `
Vant Webhooks - webhook intake door

USAGE:
  vant webhooks list                # where hooks live, and how to register one
  vant webhooks add <url> <event>   # refused: there is no persistent registry
  vant webhooks remove <id>         # refused: there is no persistent registry
  vant webhooks test <id>           # refused: there is no persistent registry

Hooks are registered IN PROCESS, in code, with lib/webhooks.js:

  const webhooks = require('./lib/webhooks');
  const hook = webhooks.register({ name: 'deploy', source: 'github',
                                   eventKeyExpr: 'event', secret: process.env.HOOK_SECRET,
                                   allowSources: ['10.0.0.0/8'] });  // optional, refuses other peers with 403
  webhooks.startServer(port);       // POST <hook.webhook_url>

  // Rotate a live route: the new secret answers immediately, the old one keeps
  // working for the overlap window (default 24h), then it is refused.
  const rotated = webhooks.rotate('deploy', { windowMs: 24 * 60 * 60 * 1000 });
  console.log(rotated.secret);      // hand this to the sender; /info never shows it

Outbound sends use webhooks.send(url, payload) / webhooks.sendWebhook(...).
`;

if (args.includes('--help') || args.includes('-h') || action === 'help' || !action) {
    console.log(USAGE);
    process.exit(0);
}

const NOT_PERSISTED =
    'webhooks are registered in process by lib/webhooks.js register(); there is no ' +
    'on-disk registry for this CLI to change';

async function main() {
    switch (action) {
        case 'list':
        case 'ls':
            console.log('Webhooks:');
            console.log('  none can be listed here - ' + NOT_PERSISTED + '.');
            console.log('  A running intake server reports its own hooks (GET /info/<name>).');
            break;

        case 'add':
            console.error('vant webhooks add: ' + NOT_PERSISTED + '.');
            console.error('Register the hook in code with lib/webhooks.js register({ name, source, eventKeyExpr, secret }).');
            process.exit(2);
            break;

        case 'remove':
        case 'delete':
            console.error('vant webhooks remove: ' + NOT_PERSISTED + '.');
            process.exit(2);
            break;

        case 'test':
            console.error('vant webhooks test: ' + NOT_PERSISTED + '.');
            console.error('Send a probe with lib/webhooks.js send(url, payload) instead.');
            process.exit(2);
            break;

        default:
            console.error('Unknown action:', action);   // (T1031) a refusal belongs on stderr, not in the caller's pipe
            console.error('Run: vant webhooks --help');
            process.exit(2);
    }
}

main().catch(err => {
    console.error('Error:', err.message);
    process.exit(1);
});
