#!/usr/bin/env node
/**
 * Vant Consensus CLI
 * Consensus mechanisms
 * 
 * Usage:
 *   vant consensus status            # Show consensus status
 *   vant consensus propose <data>  # Propose value
 *   vant consensus vote <id> <yay|nay>  # Vote on proposal
 *   vant consensus leaders          # Show current leaders
 *   vant consensus legacy [--json]  # List stored legacy (un-stamped) ballots
 *   vant consensus recast <topic> <agentId> | --all [--json]
 */

// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const _cliArgs = require('../lib/cli-args');
const _pos = _cliArgs.positionals;
const args = process.argv.slice(2);
const subcmd = args[0] || 'status';

function parseSubFlags(argv, allowed) {
    const flags = new Set();
    const values = [];
    for (const token of argv) {
        if (_cliArgs.isFlag(token)) {
            const name = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
            if (!allowed.has(name)) return { error: 'unknown flag: ' + token };
            flags.add(name);
        } else {
            values.push(token);
        }
    }
    return { flags, values };
}

if (subcmd === '-h' || subcmd === '--help') {
    console.log(`
Vant Consensus CLI - Consensus mechanisms

Usage:
  vant consensus status                        Show consensus status
  vant consensus propose <data>              Propose a value
  vant consensus vote <id> <vote>             Vote on proposal (yay/nay)
  vant consensus leaders                      Show current leaders
  vant consensus history                      Show consensus history
  vant consensus legacy [--json]              List stored legacy (un-stamped) ballots
  vant consensus recast <topic> <agentId>     Re-cast one legacy ballot under the enrolled key
  vant consensus recast --all [--json]        Re-cast every stored legacy ballot
`);
    process.exit(0);
}

const CONSENSUS_USAGE = 'Usage: vant consensus <status|propose <data>|vote <id> <yay|nay>|leaders|history|legacy [--json]|recast <topic> <agentId>|--all> [--json]';
const CONSENSUS_HINT = 'Run `vant consensus --help` for usage.';
const CONSENSUS_CMDS = new Set(['status', 'stat', 'info', 'propose', 'proposal', 'vote', 'leaders', 'delegate', 'history', 'log', 'legacy', 'legacy-ballots', 'recast']);
const _consensusWantsHelp = args.includes('-h') || args.includes('--help');
if (_consensusWantsHelp) {
    console.log('Usage: vant consensus <status|propose <data>|vote <id> <yay|nay>|leaders|history|legacy [--json]|recast <topic> <agentId>|--all> [--json]');
    process.exit(0);
}
if (!CONSENSUS_CMDS.has(subcmd)) {
    console.error((String(subcmd).startsWith('-') ? 'Unknown option: ' : 'Unknown subcommand: ') + subcmd);
    console.error(CONSENSUS_USAGE);
    console.error(CONSENSUS_HINT);
    process.exit(2);
}
for (const token of args.slice(1)) {
    if (!String(token).startsWith('-')) continue;
    const name = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
    const allowed = (subcmd === 'recast' && (name === '--json' || name === '--all'))
        || ((subcmd === 'legacy' || subcmd === 'legacy-ballots') && name === '--json');
    if (!allowed) {
        console.error('Unknown option: ' + token);
        console.error(CONSENSUS_USAGE);
        console.error(CONSENSUS_HINT);
        process.exit(2);
    }
}
if (['status', 'stat', 'info', 'leaders', 'delegate', 'history', 'log'].includes(subcmd) && args.length > 1) {
    console.error('Unexpected argument: ' + args[1]);
    console.error(CONSENSUS_USAGE);
    console.error(CONSENSUS_HINT);
    process.exit(2);
}
if (subcmd === 'vote') {
    const pos = _pos(args);
    if (!pos[1] || !pos[2]) {
        console.error('Missing id or vote.');
        console.error('Usage: vant consensus vote <id> <yay|nay>');
        console.error(CONSENSUS_HINT);
        process.exit(2);
    }
    if (pos.length > 3) {
        console.error('Unexpected argument: ' + pos[3]);
        console.error('Usage: vant consensus vote <id> <yay|nay>');
        console.error(CONSENSUS_HINT);
        process.exit(2);
    }
    if (!['yay', 'nay'].includes(pos[2])) {
        console.error('Invalid vote: ' + pos[2] + ' (use yay or nay)');
        console.error('Usage: vant consensus vote <id> <yay|nay>');
        console.error(CONSENSUS_HINT);
        process.exit(2);
    }
}
if ((subcmd === 'propose' || subcmd === 'proposal') && !_pos(args).slice(1).join(' ').trim()) {
    console.error('Missing data.');
    console.error('Usage: vant consensus propose <data>');
    console.error(CONSENSUS_HINT);
    process.exit(2);
}

async function run() {
    const consensus = require('../lib/consensus');
    
    if (subcmd === 'status' || subcmd === 'stat' || subcmd === 'info') {
        const stats = await consensus.getStats();
        console.log('Consensus status:');
        console.log('  Proposals:', stats.proposals || 0);
        console.log('  Votes:', stats.votes || 0);
        console.log('  Resolved:', stats.resolved || 0);
    } else if (subcmd === 'propose' || subcmd === 'proposal') {
        const data = _pos(args).slice(1).join(' ');
        if (!data) {
            console.error('Usage: vant consensus propose <data>');
            process.exit(2);
        }
        const result = await consensus.create(data, {
            ballot: ['yay', 'nay'],
            minQuorum: 1,
            requireRegistry: false,
            useTrustWeight: false
        });
        if (!result || result.error) {
            console.error('Could not create proposal: ' + ((result && result.error) || 'no result'));
            console.error('Use a topic of 1-100 letters, digits, underscore or hyphen: vant consensus propose <topic>');
            process.exit(1);
        }
        console.log('Proposed:', data);
        console.log('  ID:', result.id || result.topic);
    } else if (subcmd === 'vote') {
        const id = _pos(args)[1];
        const vote = _pos(args)[2];
        if (!id || !vote) {
            console.error('Usage: vant consensus vote <id> <yay|nay>');
            process.exit(2);
        }
        const result = await consensus.vote(id, vote);
        console.log('Voted', vote, 'on proposal:', id);
        console.log('  Result:', result.voted ? 'SUCCESS' : 'FAILED');
    } else if (subcmd === 'leaders' || subcmd === 'delegate') {
        const list = await consensus.list();
        console.log('Current leaders:', list.length);
    } else if (subcmd === 'history' || subcmd === 'log') {
        const list = await consensus.list();
        console.log('Consensus history:', list.length, 'proposals');
    } else if (subcmd === 'legacy' || subcmd === 'legacy-ballots') {
        const parsed = parseSubFlags(args.slice(1), new Set(['--json', '-h', '--help']));
        if (parsed.error) {
            console.error('vant consensus legacy: ' + parsed.error);
            process.exit(2);
        }
        if (parsed.flags.has('-h') || parsed.flags.has('--help')) {
            console.log('Usage: vant consensus legacy [--json]');
            return;
        }
        if (parsed.values.length > 0) {
            console.error('vant consensus legacy takes no positional arguments');
            process.exit(2);
        }
        const list = consensus.legacyBallots();
        if (parsed.flags.has('--json')) {
            console.log(JSON.stringify(list, null, 2));
            return;
        }
        if (list.length === 0) {
            console.log('No legacy consensus ballots.');
            return;
        }
        console.log('Legacy consensus ballots (' + list.length + '):');
        for (const row of list) {
            console.log('  ' + row.topic + '  ' + row.agentId + '  ' + row.shape
                + '  outcome=' + JSON.stringify(row.outcome)
                + '  window=' + (row.legacyWindowOpen ? 'open' : 'closed'));
        }
    } else if (subcmd === 'recast') {
        const parsed = parseSubFlags(args.slice(1), new Set(['--json', '--all', '-h', '--help']));
        if (parsed.error) {
            console.error('vant consensus recast: ' + parsed.error);
            process.exit(2);
        }
        if (parsed.flags.has('-h') || parsed.flags.has('--help')) {
            console.log('Usage: vant consensus recast <topic> <agentId> | --all [--json]');
            return;
        }
        const asJson = parsed.flags.has('--json');
        if (parsed.flags.has('--all')) {
            if (parsed.values.length > 0) {
                console.error('vant consensus recast --all takes no topic or agent arguments');
                process.exit(2);
            }
            const report = await consensus.recastLegacyBallots();
            if (asJson) {
                console.log(JSON.stringify(report, null, 2));
            } else {
                if (report.scanned === 0) console.log('No legacy consensus ballots.');
                for (const row of report.results) {
                    if (row.recast) console.log('  re-cast ' + row.topic + '  ' + row.agentId + '  ' + row.fromShape + ' -> ' + row.alg + ' (' + row.kid + ')');
                    else console.error('  refused ' + row.topic + '  ' + row.agentId + ': ' + (row.code || 'ERROR') + ' ' + (row.error || ''));
                }
                if (report.scanned > 0) console.log('Re-cast ' + report.recasted + ' of ' + report.scanned + ' ballot(s); failed ' + report.failed + '.');
            }
            process.exit(report.failed > 0 ? 1 : 0);
        }
        if (parsed.values.length !== 2) {
            console.error('Usage: vant consensus recast <topic> <agentId> | --all [--json]');
            process.exit(2);
        }
        const result = await consensus.recastLegacyBallot(parsed.values[0], parsed.values[1]);
        if (asJson) {
            console.log(JSON.stringify(result, null, 2));
        } else if (result && result.recast) {
            console.log('Re-cast ballot for ' + result.agentId + ' on ' + result.topic
                + ' (' + result.fromShape + ' -> ' + result.alg + ' ' + result.kid + ')');
        } else {
            console.error('recast refused (' + ((result && result.code) || 'ERROR') + '): '
                + ((result && result.error) || 'unknown error'));
        }
        process.exit(result && result.recast ? 0 : 1);
    } else {
        console.log('Usage: vant consensus <command>');
        process.exit(2);
    }
}

run().catch((e) => { console.error(e); process.exitCode = 1; });
