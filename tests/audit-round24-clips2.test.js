#!/usr/bin/env node
/**
 * Audit round 24 pins - every clip and every dropped item says so.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round24-clips2.test.js
 *
 *   R24-C1  crewai: a clipped identity name (100) and purpose (1000) are
 *           flagged with their ORIGINAL lengths (they were cut silently, and
 *           round 23 only covered the skill bodies).
 *   R24-C2  crewai: a clipped tool NAME (100) is flagged the same way.
 *   R24-C3  crewai: 25 tools / 12 agents report toolsOmitted 5 and
 *           agentsOmitted 2 while keeping the first 20/10 (a structural cap
 *           dropped items without a count).
 *   R24-C4  crewai: a small import carries no flag and no count - the exact
 *           record shape it had before (CONTROL).
 *   R24-H1  hermes: a clipped identity purpose (1000) is flagged with its
 *           original length.
 *   R24-H2  hermes: 15 actions report actionsOmitted 5 and keep the first 10.
 *   R24-H3  hermes: the 100-skill refusal names the cap AND the count it
 *           received, in the message and in details.
 *   R24-H4  hermes: a normal skill record is byte-identical (CONTROL).
 *
 * importCrew()/importSkills() are pure parsers - no transport, no network.
 */

'use strict';

const { CrewAIConnector } = require('../lib/connectors/crewai');
const { HermesConnector } = require('../lib/connectors/hermes');

let passed = 0, failed = 0;
const failures = [];

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed++;
        failures.push(name + ': ' + (e && e.message ? e.message : e));
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message.split('\n')[0] : e));
    }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }
const keys = (o) => JSON.stringify(Object.keys(o || {}).sort());

(async () => {
    const crew = new CrewAIConnector();
    const hermes = new HermesConnector();

    await check('R24-C1 crewai flags a clipped identity name and purpose with original lengths', async () => {
        const role = 'r'.repeat(300);
        const goal = 'g'.repeat(1500);
        const brain = await crew.importCrew({ agents: [{ role, goal, tools: [] }] });
        assert(brain.identity.name.length === 100, 'the name was not capped at 100: ' + brain.identity.name.length);
        assert(brain.identity.nameTruncated === true, 'a clipped identity name was not flagged');
        assert(brain.identity.nameLength === role.length,
            'recorded name length ' + brain.identity.nameLength + ', expected ' + role.length);
        assert(brain.identity.purpose.length === 1000, 'the purpose was not capped at 1000: ' + brain.identity.purpose.length);
        assert(brain.identity.purposeTruncated === true, 'a clipped identity purpose was not flagged');
        assert(brain.identity.purposeLength === goal.length,
            'recorded purpose length ' + brain.identity.purposeLength + ', expected ' + goal.length);
    });

    await check('R24-C2 crewai flags a clipped tool name', async () => {
        const name = 'n'.repeat(300);
        const brain = await crew.importCrew({ agents: [{ role: 'R', goal: 'G', tools: [{ name, description: 'd' }] }] });
        const skill = brain.skills[0];
        assert(skill.name.length === 100, 'the tool name was not capped at 100: ' + skill.name.length);
        assert(skill.nameTruncated === true, 'a clipped tool name was not flagged');
        assert(skill.nameLength === name.length,
            'recorded name length ' + skill.nameLength + ', expected ' + name.length);
    });

    await check('R24-C3 crewai counts the tools and agents a structural cap dropped', async () => {
        const tools = Array.from({ length: 25 }, (_, i) => ({ name: 't' + i, description: 'd' }));
        const agents = Array.from({ length: 12 }, (_, i) => ({ role: 'r' + i, goal: 'g', tools }));
        const brain = await crew.importCrew({ agents });
        assert(brain.skills.length === 20, 'tools are no longer capped at 20: ' + brain.skills.length);
        assert(brain.toolsOmitted === 5, 'toolsOmitted ' + brain.toolsOmitted + ', expected 5');
        assert(brain.agentsOmitted === 2, 'agentsOmitted ' + brain.agentsOmitted + ', expected 2');
        assert(brain.skills[0].name === 't0', 'the kept tools are not the first 20: ' + brain.skills[0].name);
    });

    await check('R24-C4 a small crewai import is unchanged (CONTROL)', async () => {
        const brain = await crew.importCrew({ agents: [{ role: 'R', goal: 'G', tools: [{ name: 'tool', description: 'd' }] }] });
        assert(!('toolsOmitted' in brain) && !('agentsOmitted' in brain),
            'an uncapped import gained a count: ' + keys(brain));
        assert(keys(brain.identity) === JSON.stringify(['name', 'purpose']),
            'an unclipped identity gained a flag: ' + keys(brain.identity));
        assert(keys(brain.skills[0]) === JSON.stringify(['description', 'name']),
            'an unclipped skill gained a flag: ' + keys(brain.skills[0]));
        assert(brain.identity.name === 'R' && brain.identity.purpose === 'G', 'the identity bodies changed');
    });

    await check('R24-H1 hermes flags a clipped identity purpose', async () => {
        const prompt = 'p'.repeat(1500);
        const brain = await hermes.importSkills([{ name: 'identity', prompt }]);
        assert(brain.identity, 'no identity was imported');
        assert(brain.identity.purpose.length === 1000, 'the purpose was not capped at 1000: ' + brain.identity.purpose.length);
        assert(brain.identity.purposeTruncated === true, 'a clipped identity purpose was not flagged');
        assert(brain.identity.purposeLength === prompt.length,
            'recorded purpose length ' + brain.identity.purposeLength + ', expected ' + prompt.length);
    });

    await check('R24-H2 hermes counts the actions a cap dropped', async () => {
        const actions = Array.from({ length: 15 }, (_, i) => 'a' + i);
        const brain = await hermes.importSkills([{ name: 'skill', description: 'd', prompt: 'p', actions }]);
        const record = brain.skills[0];
        assert(record.actions.length === 10, 'actions are no longer capped at 10: ' + record.actions.length);
        assert(record.actionsOmitted === 5, 'actionsOmitted ' + record.actionsOmitted + ', expected 5');
        assert(record.actions[0] === 'a0', 'the kept actions are not the first 10: ' + record.actions[0]);
    });

    await check('R24-H3 the 100-skill refusal names the cap and the count', async () => {
        const tooMany = Array.from({ length: 101 }, (_, i) => ({ name: 's' + i, description: 'd', prompt: 'p' }));
        let err = null;
        try { await hermes.importSkills(tooMany); } catch (e) { err = e; }
        assert(err, 'an oversized import was accepted');
        assert(err.code === 'VAF_TOO_LONG', 'refusal code was ' + err.code);
        assert(/100/.test(err.message), 'the refusal does not name the cap: ' + err.message);
        assert(/101/.test(err.message), 'the refusal does not name what arrived: ' + err.message);
        assert(err.details && err.details.limit === 100 && err.details.count === 101,
            'details do not carry the limit and count: ' + JSON.stringify(err.details));
    });

    await check('R24-H4 a normal hermes record is byte-identical (CONTROL)', async () => {
        const brain = await hermes.importSkills([{ name: 'recall', description: 'remember', prompt: 'be helpful', actions: [1, 2] }]);
        const record = brain.skills[0];
        assert(keys(record) === JSON.stringify(['actions', 'description', 'name', 'prompt']),
            'an unclipped record gained a field: ' + keys(record));
        assert(record.actions.length === 2 && !('actionsOmitted' in record), 'a short action list was counted');
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
