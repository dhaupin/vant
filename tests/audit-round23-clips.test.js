#!/usr/bin/env node
/**
 * Audit round 23 pins - an imported skill must say when its body is partial.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round23-clips.test.js
 *
 *   R23-K1  crewai: a tool description over the 500 cap comes back flagged,
 *           with the ORIGINAL length recorded (it was cut silently before).
 *   R23-K2  crewai: a short description carries no extra keys at all
 *           (CONTROL - a normal import must stay byte-identical).
 *   R23-K3  hermes: an over-cap prompt (5000) and description (500) are both
 *           flagged with their original lengths.
 *   R23-K4  hermes: a short skill record is byte-identical to before
 *           (CONTROL).
 *   R23-K5  the rewrite kept the existing contracts: tools still capped at 20,
 *           names still sanitized (CONTROL).
 *
 * No transport is touched: importCrew()/importSkills() are pure parsers, so
 * nothing is stubbed and no network is reachable from these pins.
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

(async () => {
    const crew = new CrewAIConnector();
    const hermes = new HermesConnector();

    await check('R23-K1 crewai flags a clipped description with its original length', async () => {
        const description = 'd'.repeat(700);
        const brain = await crew.importCrew({ agents: [{ role: 'R', goal: 'G', tools: [{ name: 'tool', description }] }] });
        const skill = brain.skills[0];
        assert(skill.description.length === 500, 'the description was not capped at 500: ' + skill.description.length);
        assert(skill.descriptionTruncated === true, 'a clipped description was not flagged');
        assert(skill.descriptionLength === description.length,
            'recorded length ' + skill.descriptionLength + ', expected the original ' + description.length);
    });

    await check('R23-K2 crewai leaves a normal description byte-identical (CONTROL)', async () => {
        const brain = await crew.importCrew({ agents: [{ role: 'R', goal: 'G', tools: [{ name: 'tool', description: 'short text' }] }] });
        const skill = brain.skills[0];
        assert(!('descriptionTruncated' in skill), 'an unclipped description was flagged');
        assert(!('descriptionLength' in skill), 'an unclipped description gained a length field');
        assert(skill.description === 'short text', 'the body changed: ' + JSON.stringify(skill.description));
    });

    await check('R23-K3 hermes flags a clipped prompt and description with original lengths', async () => {
        const prompt = 'p'.repeat(6000);
        const description = 'd'.repeat(700);
        const brain = await hermes.importSkills([{ name: 'recall', description, prompt }]);
        const skill = brain.skills[0];
        assert(skill.prompt.length === 5000, 'the prompt was not capped at 5000: ' + skill.prompt.length);
        assert(skill.promptTruncated === true, 'a clipped prompt was not flagged');
        assert(skill.promptLength === prompt.length,
            'recorded prompt length ' + skill.promptLength + ', expected ' + prompt.length);
        assert(skill.description.length === 500, 'the description was not capped at 500');
        assert(skill.descriptionTruncated === true, 'a clipped description was not flagged');
        assert(skill.descriptionLength === description.length,
            'recorded description length ' + skill.descriptionLength + ', expected ' + description.length);
    });

    await check('R23-K4 hermes leaves a normal record byte-identical (CONTROL)', async () => {
        const brain = await hermes.importSkills([{ name: 'recall', description: 'remember', prompt: 'be helpful', actions: [1] }]);
        const skill = brain.skills[0];
        assert(!('promptTruncated' in skill) && !('promptLength' in skill), 'an unclipped prompt was flagged');
        assert(!('descriptionTruncated' in skill) && !('descriptionLength' in skill), 'an unclipped description was flagged');
        assert(skill.prompt === 'be helpful' && skill.description === 'remember', 'the bodies changed');
        assert(JSON.stringify(Object.keys(skill).sort()) === JSON.stringify(['actions', 'description', 'name', 'prompt']),
            'the record shape changed: ' + JSON.stringify(Object.keys(skill)));
    });

    await check('R23-K5 the existing caps and sanitisation still hold (CONTROL)', async () => {
        const tools = Array.from({ length: 25 }, (_, i) => ({ name: 'n' + i, description: 'd' }));
        const brain = await crew.importCrew({ agents: [{ role: 'r<b>ole', goal: 'g', tools }] });
        assert(brain.skills.length === 20, 'tools are no longer capped at 20: ' + brain.skills.length);
        assert(brain.identity.name === 'role', 'the role is no longer sanitized: ' + brain.identity.name);

        const h = await hermes.importSkills([{ name: '<b>s1</b>', description: 'd', actions: [1, 2], prompt: 'q' }]);
        assert(h.skills[0].name === 's1', 'the skill name is no longer sanitized: ' + h.skills[0].name);
    });

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    if (failed) {
        console.log('\nFailures:');
        for (const f of failures) console.log('  - ' + f);
    }
    process.exit(failed ? 1 : 0);
})();
