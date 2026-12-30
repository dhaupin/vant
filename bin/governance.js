#!/usr/bin/env node
/**
 * vant governance CLI - Governance decision making
 * 
 * Usage:
 *   vant governance decide <topic> <proposal>
 *   vant governance status <topic>
 *   vant governance list
 *   vant governance stats
 */

// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const args = process.argv.slice(2);
const cmd = args[0];

function usageError(msg) {
    console.error(msg);
    console.error('Usage: vant governance decide <topic> <proposal>');
    console.error('       vant governance status <topic>');
    console.error('       vant governance list | stats');
    console.error('Run `vant governance --help` for usage.');
    process.exit(2);
}

if (args.includes('-h') || args.includes('--help') || cmd === 'help') {
    console.log('vant governance - Governance decision making');
    console.log('');
    console.log('Usage:');
    console.log('  vant governance decide <topic> <proposal>');
    console.log('  vant governance status <topic>');
    console.log('  vant governance list');
    console.log('  vant governance stats');
    process.exit(0);
}

// Validate the whole argv BEFORE loading lib/governance (which hydrates
// storage and can touch the WAL).
if (!cmd) {
    console.error('Usage: vant governance decide <topic> <proposal>');
    console.error('       vant governance status <topic>');
    console.error('       vant governance list | stats');
    process.exit(2);
}
const GOV_CMDS = new Set(['decide', 'status', 'list', 'stats']);
if (!GOV_CMDS.has(cmd)) usageError((String(cmd).startsWith('-') ? 'Unknown option: ' : 'Unknown subcommand: ') + cmd);
const _govBadFlag = args.find((a) => String(a).startsWith('-'));
if (_govBadFlag) usageError('Unknown option: ' + _govBadFlag);
if (cmd === 'decide' && (!args[1] || !args.slice(2).join(' ').trim())) usageError('Missing topic or proposal.');
if (cmd === 'status' && (!args[1] || args.length !== 2)) usageError('Usage: vant governance status <topic>');
if ((cmd === 'list' || cmd === 'stats') && args.length !== 1) usageError('governance ' + cmd + ' takes no arguments');

const governance = require('../lib/governance');

async function main() {
    switch (cmd) {
        case 'decide': {
            // vant governance decide <topic> <proposal>
            const bad = args.slice(1).find((a) => typeof a === 'string' && a.startsWith('-'));
            if (bad) usageError('Unknown option: ' + bad);
            const topic = args[1];
            const proposal = args.slice(2).join(' ');
            
            if (!topic || !proposal.trim()) {
                console.error('Usage: vant governance decide <topic> <proposal>');
                process.exit(2);
            }
            
            const decision = await governance.decide(topic, { benefitScore: 10, consentGiven: true, proposal });
            console.log('Decision:', decision.allowed ? 'APPROVED' : 'DENIED');
            console.log('  Topic:', topic);
            console.log('  Proposal:', proposal);
            if (decision.reason) console.log('  Reason:', decision.reason);
            break;
        }
            
        case 'status': {
            // vant governance status <topic>
            // (Issue #173 QC) isAllowed is ASYNC — the old code printed off
            // the un-awaited Promise (`.allowed` on a Promise), so this
            // answered "Allowed: NO" for every topic.
            const bad = args.slice(1).find((a) => typeof a === 'string' && a.startsWith('-'));
            if (bad) usageError('Unknown option: ' + bad);
            const statusTopic = args[1];
            
            if (!statusTopic || args.length !== 2) {
                console.error('Usage: vant governance status <topic>');
                process.exit(2);
            }
            
            const status = governance.getHistory().filter(d => d.action === statusTopic).slice(-1)[0];
            if (!status) {
                console.log('Topic:', statusTopic);
                console.log('Allowed:', 'NO (no decision recorded for this topic)');
                break;
            }
            console.log('Topic:', statusTopic);
            console.log('Allowed:', status.allowed ? 'YES' : 'NO');
            if (status.reason) console.log('  Reason:', status.reason);
            break;
        }
            
        case 'list': {
            if (args.length !== 1) usageError('governance list takes no arguments');
            // vant governance list
            const history = governance.getHistory();
            console.log('Decisions:', history.length);
            history.forEach(d => {
                // (Issue #173 QC) decide() keys the record as `action`, not
                // `topic` — the old print was "- undefined (APPROVED)" for
                // every row. Show the topic/action actually stored.
                console.log(' -', d.action, '(' + (d.allowed ? 'APPROVED' : 'DENIED') + ')');
            });
            break;
        }
            
        case 'stats': {
            if (args.length !== 1) usageError('governance stats takes no arguments');
            // vant governance stats
            // (Issue #173 QC) getStats() returns { total, allowed, denied,
            // allowRate, reasons } — there is no `approved` key; the old
            // CLI read stats.approved (always undefined → 0 forever).
            const stats = governance.getStats();
            console.log('Governance Stats:');
            console.log('  Total decisions:', stats.total || 0);
            console.log('  Approved:', stats.allowed || 0);
            console.log('  Denied:', stats.denied || 0);
            break;
        }
            
        default:
            // (round 54) A bogus subcommand printed help and exited 0. Help is
            // answered above; an unrecognised word is a usage error. A bare
            // invocation prints the surface without inventing a default name.
            if (cmd) console.error('vant governance - unknown command: ' + cmd);
            else console.error('vant governance - Governance decision making');
            console.error('Usage:');
            console.error('  vant governance decide <topic> <proposal>');
            console.error('  vant governance status <topic>');
            console.error('  vant governance list');
            console.error('  vant governance stats');
            process.exit(2);
    }
}

main().catch((e) => {
    console.error('governance: ' + ((e && e.message) || e));
    process.exit(1);
});
