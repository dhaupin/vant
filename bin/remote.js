#!/usr/bin/env node
/**
 * Vant Remote CLI
 *
 * (audit round 20) `list` printed a hardcoded "(use remote.add() to add
 * hosts)", and `add`/`remove`/`exec`/`ssh`/`copy` printed "Adding remote:",
 * "Executing on host:", "SSH to:" and exited 0 while doing none of it -
 * an operator could believe a remote command ran. lib/remote.js is the GIT
 * PROVIDER module (GitProvider + GitHub/GitLab/Bitbucket/Gitea/SelfHosted);
 * it has no host registry and no remote-execution transport, so those verbs
 * are refused by name. `list`/`status` report the provider posture that
 * actually exists.
 *
 * Usage:
 *   vant remote list            Provider classes + the brain's git remote config
 *   vant remote status          Same posture, labelled as status
 *
 * Exit codes: 0 ok · 1 refusal or read failure · 2 usage error.
 */

const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const subcmd = args[0] || 'list';
const HINT = 'Run `vant remote --help` for usage.';

const USAGE = `Vant Remote CLI - git provider posture

Usage:
  vant remote list                Provider classes + the brain's git remote config
  vant remote status              Same posture, labelled as status
  vant remote add <name> <host>   Refused: no host registry exists
  vant remote remove <name>       Refused: no host registry exists
  vant remote exec <host> <cmd>   Refused: no remote-exec transport exists
  vant remote ssh <host>          Refused: no remote-exec transport exists
  vant remote copy <src> <dst>    Refused: no remote-copy transport exists

lib/remote.js is the git PROVIDER module (GitProvider, GitHub, GitLab,
Bitbucket, Gitea, SelfHosted) plus the brain's remote config. It does not
store hosts and cannot run anything on another machine.

Exit codes: 0 ok · 1 refusal or read failure · 2 usage error`;

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(USAGE);
    process.exit(0);
}
rejectUnknownFlags(args, ['-h', '--help'], 'Usage: vant remote <list|status|add|remove|exec|ssh|copy>', HINT);

function refuse(verb, why) {
    console.error('Refused: ' + verb + ' is not implemented. ' + why);
    process.exit(1);
}

if (subcmd === 'list' || subcmd === 'ls' || subcmd === 'status') {
    rejectUnknownFlags(args, [], USAGE, HINT);
    if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant remote ' + subcmd, HINT);
    const remote = require('../lib/remote');
    const report = { providers: [], brainRemote: null };
    try {
        const all = remote.getAllProviders();
        report.providers = Array.isArray(all)
            ? all.map(p => (p && (p.name || p.id)) || String(p))
            : Object.keys(all || {});
    } catch (e) {
        report.providerError = e.message;
    }
    try {
        report.brainRemote = remote.getBrainRemoteConfig();
    } catch (e) {
        report.brainError = e.message;
    }
    console.log(JSON.stringify(report, null, 2));
    if (report.providerError || report.brainError) {
        console.error('\u2717 provider posture could not be read');
        process.exit(1);
    }
    process.exit(0);
}

const TRANSPORT = 'lib/remote.js is the git provider module (GitProvider/GitHub/GitLab/' +
    'Bitbucket/Gitea/SelfHosted); it has no host registry and no remote-exec or ' +
    'remote-copy transport.';

if (subcmd === 'add') {
    rejectUnknownFlags(args, [], USAGE, HINT);
    if (!args[1] || !args[2]) refuseUsage('Missing name or host.', 'Usage: vant remote add <name> <host>', HINT);
    if (args.length > 3) refuseUsage('Unexpected argument: ' + args[3], 'Usage: vant remote add <name> <host>', HINT);
    return refuse('remote add', TRANSPORT);
}

if (subcmd === 'remove' || subcmd === 'rm') {
    rejectUnknownFlags(args, [], USAGE, HINT);
    if (!args[1]) refuseUsage('Missing name.', 'Usage: vant remote remove <name>', HINT);
    if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant remote remove <name>', HINT);
    return refuse('remote remove', TRANSPORT);
}

if (subcmd === 'exec' || subcmd === 'run') {
    rejectUnknownFlags(args, [], USAGE, HINT);
    if (!args[1] || !args.slice(2).join(' ').trim()) refuseUsage('Missing host or command.', 'Usage: vant remote exec <host> <command>', HINT);
    return refuse('remote exec', TRANSPORT);
}

if (subcmd === 'ssh') {
    rejectUnknownFlags(args, [], USAGE, HINT);
    if (!args[1]) refuseUsage('Missing host.', 'Usage: vant remote ssh <host>', HINT);
    if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant remote ssh <host>', HINT);
    return refuse('remote ssh', TRANSPORT);
}

if (subcmd === 'copy' || subcmd === 'scp') {
    rejectUnknownFlags(args, [], USAGE, HINT);
    if (!args[1] || !args[2]) refuseUsage('Missing source or dest.', 'Usage: vant remote copy <source> <dest>', HINT);
    if (args.length > 3) refuseUsage('Unexpected argument: ' + args[3], 'Usage: vant remote copy <source> <dest>', HINT);
    return refuse('remote copy', TRANSPORT);
}

refuseUsage('Unknown remote command: ' + subcmd, USAGE, HINT);
