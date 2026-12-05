#!/usr/bin/env node
/**
 * (#444) Connectors: CrewAI import/export and the Hermes gate.
 *
 * Both modules sanitize strings that come from BRAIN CONTENT - text an
 * operator did not write and a model may have produced - so their refusal and
 * escaping paths are the pins that matter, not the happy-path object shape.
 *
 * CrewAI
 *   C1 an unknown process falls back to 'sequential' (never propagates config)
 *   C2 _sanitizeString strips control characters (0x00-0x1F, 0x7F)
 *   C3 'text' strips HTML tags AND escapes the residual specials; 'skill' does not escape
 *   C4 non-strings and empty strings answer '' (never throw, never stringify)
 *   C5 truncation: 5000 for 'text', 1000 for 'skill'
 *   C6 importCrew refuses a non-object typed (VAF_INPUT_INVALID)
 *   C7 importCrew caps agents' tools at 20 and sanitizes them
 *
 * Hermes
 *   H1 constructor confinement: traversal is stripped, host is forced local,
 *      an out-of-range port falls back to 3457
 *   H2 connect refuses typed when the sandbox gate refuses (sandbox.can is
 *      consulted before anything is marked connected)
 *   H3 importSkills refuses a non-array and >100 skills, skipping junk rows
 *   H4 exportAsSkills carries identity/memory/skills into hermes skills
 *   H5 getSkills/sync refuse while disconnected (REMOTE_DISCONNECTED)
 *
 * HERMETIC: no network. The only gate is the in-process sandbox module, which
 * H2 explicitly configures to DENY canNetwork (the gate allows an untouched
 * sandbox by contract, so the pin states the deny it means to test).
 *
 * Run: node tests/connectors-sanitize.test.js
 */

'use strict';

const assert = require('assert');
const { CrewAIConnector } = require('../lib/connectors/crewai');
const { HermesConnector } = require('../lib/connectors/hermes');

let passed = 0;
let failed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log('  ✓ ' + name);
    } catch (e) {
        failed++;
        console.log('  ✗ ' + name + ': ' + e.message);
    }
}

console.log('\n🔌 CONNECTORS SANITIZE (#444)\n');

(async () => {
    const crew = new CrewAIConnector();

    await test('C1 an unknown process falls back to sequential', () => {
        assert.strictEqual(new CrewAIConnector({ process: 'hierarchical' }).config.process, 'hierarchical');
        assert.strictEqual(new CrewAIConnector({ process: 'evil; rm -rf /' }).config.process, 'sequential',
            'a hostile process string was propagated instead of falling back');
        assert.strictEqual(new CrewAIConnector().config.process, 'sequential');
    });

    await test('C2 control characters are stripped', () => {
        assert.strictEqual(crew._sanitizeString('a\u0000b\u0001c\u001Bd\u007F', 'text'), 'abcd', 'control chars survived');
        assert.strictEqual(crew._sanitizeString('a\u0000b', 'skill'), 'ab', 'control chars survived the skill path');
    });

    await test("C3 'text' strips tags + escapes specials; 'skill' only strips", () => {
        assert.strictEqual(crew._sanitizeString('a<b>c', 'text'), 'ac', 'HTML tags were not stripped from text');
        assert.strictEqual(crew._sanitizeString('a & "b" <c', 'text'), 'a &amp; &quot;b&quot; &lt;c',
            'residual specials were not escaped in text');
        assert.strictEqual(crew._sanitizeString('a & b', 'skill'), 'a & b',
            'the skill path started escaping (it feeds tool names, not HTML)');
    });

    await test('C4 non-strings and empty input answer empty strings', () => {
        for (const hostile of [123, null, undefined, {}, [], true, Symbol('x')]) {
            assert.strictEqual(crew._sanitizeString(hostile), '', 'a ' + typeof hostile + ' was stringified instead of refused');
        }
        assert.strictEqual(crew._sanitizeString(''), '');
        assert.strictEqual(crew._sanitizeString('   '), '');
    });

    await test('C5 truncation caps are 5000 (text) and 1000 (skill)', () => {
        assert.strictEqual(crew._sanitizeString('x'.repeat(9000), 'text').length, 5000, 'text cap drifted');
        assert.strictEqual(crew._sanitizeString('x'.repeat(9000), 'skill').length, 1000, 'skill cap drifted');
        assert.strictEqual(crew._sanitizeString('x'.repeat(400), 'text').length, 400, 'short text was truncated');
    });

    await test('C6 importCrew refuses a non-object crew typed', async () => {
        // NOTE (#444 finding): the guard is `!crew || typeof crew !== 'object'`,
        // so an ARRAY passes it and imports an empty brain. That is not pinned
        // here (it would cement a hole); the four shapes below are the refusal.
        for (const bad of ['nope', 42, null, undefined]) {
            await assert.rejects(() => crew.importCrew(bad), (e) => {
                assert.strictEqual(e.code, 'VAF_INPUT_INVALID', 'wrong code for ' + String(bad) + ': ' + e.code);
                return true;
            });
        }
    });

    await test('C7 importCrew caps agent tools at 20 and sanitizes them', async () => {
        const brain = await crew.importCrew({
            agents: [{
                role: 'r<b>ole',
                goal: 'goal',
                tools: Array.from({ length: 25 }, (_, i) => ({ name: 'n' + i, description: 'd' }))
            }]
        });
        assert.strictEqual(brain.skills.length, 20, 'tools were not capped at 20');
        assert.strictEqual(brain.identity.name, 'role', 'the role was not sanitized');
        assert.strictEqual(brain.source, 'crewai');
        assert.ok(brain.importedAt > 0, 'the import is not stamped');
    });

    const hermes = new HermesConnector({ hermesPath: '../../etc/passwd', host: 'evil.example.com', port: 80 });

    await test('H1 the constructor confines path, host and port', () => {
        assert.strictEqual(hermes.config.hermesPath, 'etc/passwd', 'leading traversal was not stripped');
        assert.strictEqual(hermes.config.host, 'localhost', 'a remote host was accepted');
        assert.strictEqual(hermes.config.port, 3457, 'a privileged port was accepted');
        assert.strictEqual(new HermesConnector({ port: 8080 }).config.port, 8080, 'a legal port was rejected');
        assert.strictEqual(new HermesConnector({ host: '127.0.0.1' }).config.host, '127.0.0.1');
    });

    await test('H2 connect refuses typed when the sandbox gate refuses', async () => {
        // (#444 finding, FIXED in the secopps pass) The connector consults a
        // CAPABILITY through the gate now, and the gate decides ENFORCEMENT:
        // an untouched sandbox allows with one advisory, an explicitly
        // configured one enforces. The old pin leaned on the accidental
        // boolean-undefined refusal, which a fix removes by design - so the
        // pin now states the deny it is testing. Invariants unchanged: typed
        // code, the capability named, nothing marked connected.
        const sb = require('../lib/sandbox');
        sb.defaultSandbox.setCapabilities({ canNetwork: false, canWrite: true });
        try {
            await assert.rejects(() => hermes.connect(), (e) => {
                assert.strictEqual(e.code, 'SANDBOX_EXEC_DENIED', 'the refusal is not the typed sandbox code');
                assert.match(e.message, /canNetwork/, 'the refusal must name the capability');
                return true;
            });
            assert.strictEqual(hermes.connected, false, 'a refused connect left the connector marked connected');
            assert.strictEqual((await hermes.ping()).connected, false);
        } finally {
            sb.defaultSandbox.setCapabilities({ canNetwork: true, canWrite: true });
        }
    });

    await test('H3 importSkills refuses non-arrays and >100, skipping junk rows', async () => {
        await assert.rejects(() => hermes.importSkills('nope'), (e) => {
            assert.strictEqual(e.code, 'VAF_INPUT_INVALID');
            return true;
        });
        await assert.rejects(() => hermes.importSkills(new Array(101).fill({ name: 'a' })), (e) => {
            assert.strictEqual(e.code, 'VAF_TOO_LONG');
            return true;
        });
        const brain = await hermes.importSkills([
            { name: 'identity', prompt: 'P' },
            { name: '<b>s1</b>', description: 'd', actions: [1, 2], prompt: 'q' },
            'junk',
            null
        ]);
        assert.strictEqual(brain.identity.purpose, 'P', 'the identity row was not imported');
        assert.strictEqual(brain.skills.length, 1, 'junk rows became skills: ' + brain.skills.length);
        assert.strictEqual(brain.skills[0].name, 's1', 'the skill name was not sanitized');
        assert.deepStrictEqual(brain.skills[0].actions, [1, 2]);
    });

    await test('H4 exportAsSkills carries identity, memory and skills', async () => {
        const skills = await hermes.exportAsSkills({
            identity: { name: 'N', purpose: 'P' },
            memories: [{ m: 1 }],
            skills: [{ name: 'sk', description: 'd' }]
        });
        assert.deepStrictEqual(skills.map((s) => s.name), ['identity', 'memory', 'sk'],
            'the export lost a section (or invented one)');
        assert.ok(skills[0].prompt.includes('N'), 'the identity prompt lost the name');
    });

    await test('H5 getSkills/sync refuse while disconnected', async () => {
        await assert.rejects(() => hermes.getSkills(), (e) => {
            assert.strictEqual(e.code, 'REMOTE_DISCONNECTED');
            return true;
        });
        await assert.rejects(() => hermes.sync({ identity: { name: 'N' } }), (e) => {
            assert.strictEqual(e.code, 'REMOTE_DISCONNECTED');
            return true;
        });
    });

    console.log(`\n=== connectors-sanitize: ${passed} passed, ${failed} failed ===\n`);
    process.exit(failed > 0 ? 1 : 0);
})();
