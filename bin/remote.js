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

const args = process.argv.slice(2);
const subcmd = args[0] || 'list';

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

function refuse(verb, why) {
    console.error('Refused: ' + verb + ' is not implemented. ' + why);
    process.exit(1);
}

if (subcmd === 'list' || subcmd === 'ls' || subcmd === 'status') {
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
    if (!args[1] || !args[2]) {
        console.error('Usage: vant remote add <name> <host>');
        process.exit(2);
    }
    return refuse('remote add', TRANSPORT);
}

if (subcmd === 'remove' || subcmd === 'rm') {
    if (!args[1]) {
        console.error('Usage: vant remote remove <name>');
        process.exit(2);
    }
    return refuse('remote remove', TRANSPORT);
}

if (subcmd === 'exec' || subcmd === 'run') {
    if (!args[1] || !args.slice(2).join(' ').trim()) {
        console.error('Usage: vant remote exec <host> <command>');
        process.exit(2);
    }
    return refuse('remote exec', TRANSPORT);
}

if (subcmd === 'ssh') {
    if (!args[1]) {
        console.error('Usage: vant remote ssh <host>');
        process.exit(2);
    }
    return refuse('remote ssh', TRANSPORT);
}

if (subcmd === 'copy' || subcmd === 'scp') {
    if (!args[1] || !args[2]) {
        console.error('Usage: vant remote copy <source> <dest>');
        process.exit(2);
    }
    return refuse('remote copy', TRANSPORT);
}

console.error('Unknown remote command: ' + subcmd);
console.error(USAGE);
process.exit(2);
