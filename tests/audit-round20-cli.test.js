#!/usr/bin/env node
/**
 * Audit round 20 pins — the CLI contract: no verb reports success for work it
 * did not do.
 *
 * Run from the repo root with VANT_BRAIN unset:
 *   node tests/audit-round20-cli.test.js
 *
 * Measured pre-fix against HEAD, then fixed in bin/:
 *   C1   `vant trust score <id>` sent `entity`, so the registry answered
 *        MCP_INPUT_INVALID and the command still exited 0
 *   C2   `vant trust can` rendered that error as "Denied" and exited 0 for a
 *        GENUINE denial too (the R9-2 verdict-surface class)
 *   C3   `vant trust <unknown>` printed help with rc 0
 *   C4   `vant trust required <permission> <n>` was unreachable (arg offsets)
 *   C5   `vant scenario task --json` fell through to "Unknown subcommand" rc 2
 *   C6   `vant security audit` printed its intent, called nothing, exited 0
 *   C7   `vant security scan <path>` likewise (no scanner exists -> refusal)
 *   C8   `vant schema validate <file>` validated nothing, rc 0
 *   C9   `vant schema generate <type>` generated nothing, rc 0
 *   C10  `vant rules check <op>` answered no verdict, rc 0
 *   C11  `vant rules export` printed intent instead of the rule map
 *   C12  `vant remote exec <host> <cmd>` printed "Executing on" and exited 0
 *   C13  `vant remote list` printed a hardcoded placeholder
 *   C14  `vant stream create <name>` created nothing
 *   C15  `vant stream pull <name>` claimed a pull and returned nothing
 *   C16  `vant stream delete <missing>` reported success
 *   C17  `vant skills list` printed "[object Object]" for every skill
 *   C18  `vant skills info <absent>` reported success
 *   C19  `vant skills add <url>` claimed to install
 *   C20  `vant lineage trace` printed `null` with rc 0 (per-process store)
 *   C21  `vant lineage verify` called a function the lib does not export
 *   C22  `vant lineage parents` printed intent, rc 0
 *   C23  the `vant` dispatcher carried that unknown-verb rc 0 through
 *
 * Every child runs against a minted scratch brain (tests/scratch-brain.js),
 * has a deadline, and is graded on its EXIT CODE as well as its output.
 */

const path = require('path');

const { spawnCollect } = require('./_child');
const SCRATCH = require('./scratch-brain').scratchBrain('r20cli-' + process.pid.toString(36));

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin');

let passed = 0;
let failed = 0;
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

function childEnv() {
    return {
        ...process.env,
        VANT_BRAIN: SCRATCH,
        VANT_ALLOW_SCRATCH_BRAIN: '1',
        VANT_GATE_QUIET: '1',
        VANT_BRAIN_QUIET: '1'
    };
}

/** Run a bin, resolving its verdict instead of rejecting on a non-zero code. */
async function run(file, argv, opts = {}) {
    try {
        const r = await spawnCollect(process.execPath, [path.join(BIN, file), ...argv], {
            cwd: ROOT,
            env: childEnv(),
            timeoutMs: opts.timeoutMs || 60000,
            label: file
        });
        return { code: 0, out: r.stdout, err: r.stderr };
    } catch (e) {
        if (e && e.timedOut) throw new Error(file + ' exceeded its deadline');
        return { code: e && e.code, out: (e && e.stdout) || '', err: (e && e.stderr) || '' };
    }
}

/** The first JSON object in the output (boot notices may precede it). */
function jsonBlock(text) {
    const start = String(text).indexOf('{');
    const end = String(text).lastIndexOf('}');
    if (start === -1 || end <= start) {
        throw new Error('no JSON object in output: ' + JSON.stringify(String(text).slice(0, 160)));
    }
    return JSON.parse(String(text).slice(start, end + 1));
}

async function main() {
    console.log('\n\ud83e\uddea AUDIT ROUND 20 — CLI CONTRACT (trust/scenario/security/schema/rules/remote/stream/skills/lineage)\n');
    console.log('  scratch brain: ' + SCRATCH + '\n');

    await check('C1 trust score sends entityId (no schema refusal)', async () => {
        const r = await run('trust.js', ['score', 'agent-c1']);
        assert(r.code === 0, 'expected rc 0, got ' + r.code);
        assert(!r.out.includes('MCP_INPUT_INVALID'), 'the registry refused the call: ' + r.out);
        const body = jsonBlock(r.out);
        assert(typeof body.score === 'number', 'expected a numeric score, got ' + JSON.stringify(body));
    });

    await check('C2 trust can exits 1 on a real denial', async () => {
        const set = await run('trust.js', ['required', 'ghostAction20', '0.9']);
        assert(set.code === 0, 'threshold set refused, rc ' + set.code + ': ' + set.err);
        const r = await run('trust.js', ['can', 'ghost-entity', 'ghostAction20']);
        assert(r.code === 1, 'expected rc 1 on DENIED, got ' + r.code + ': ' + r.out);
        assert(/^DENIED$/m.test(r.out), 'expected an ALLOWED/DENIED verdict, got: ' + r.out);
    });

    await check('C3 trust unknown verb is a usage error (rc 2)', async () => {
        const r = await run('trust.js', ['bogus-subcommand']);
        assert(r.code === 2, 'expected rc 2, got ' + r.code);
    });

    await check('C4 trust required reaches the setter', async () => {
        const r = await run('trust.js', ['required', 'canDeploy20', '0.6']);
        assert(r.code === 0, 'expected rc 0, got ' + r.code + ': ' + r.err);
        const body = jsonBlock(r.out);
        assert(body.permission === 'canDeploy20', 'expected the permission echoed, got ' + JSON.stringify(body));
        assert(body.minTrust === 0.6, 'expected minTrust 0.6, got ' + JSON.stringify(body));
    });

    await check('C5 scenario task --json exits with the run verdict', async () => {
        const r = await run('scenario.js', ['task', 'nosuchcrew20', 'do a thing', '--json']);
        assert(r.code === 1, 'expected rc 1 (refused run), got ' + r.code);
        assert(!/Unknown subcommand/.test(r.err), 'fabricated unknown-subcommand: ' + r.err);
        const body = jsonBlock(r.out);
        assert(body.ok === false, 'expected ok:false, got ' + JSON.stringify(body).slice(0, 120));
        assert(typeof body.code === 'string', 'expected a typed code in the JSON body');
    });

    await check('C6 security audit runs the lib self-test suite', async () => {
        const r = await run('security.js', ['audit'], { timeoutMs: 90000 });
        assert(r.code !== 2, 'usage error for a valid verb, rc ' + r.code);
        assert(/"tests"/.test(r.out), 'no self-test suite in the output: ' + r.out.slice(0, 200));
        assert(/"passed"/.test(r.out), 'no verdict per test in the output');
    });

    await check('C7 security scan refuses by name instead of pretending', async () => {
        const r = await run('security.js', ['scan', '.']);
        assert(r.code === 1, 'expected rc 1, got ' + r.code);
        assert(/Refused: security scan is not implemented/.test(r.err), 'no named refusal: ' + r.err);
    });

    await check('C8 schema validate answers a verdict', async () => {
        const r = await run('schema.js', ['validate', 'package.json']);
        assert(r.code === 1, 'expected rc 1 for an unresolvable file, got ' + r.code);
        const body = jsonBlock(r.out);
        assert(body.valid === false, 'expected valid:false, got ' + JSON.stringify(body));
    });

    await check('C9 schema generate refuses by name', async () => {
        const r = await run('schema.js', ['generate', 'json']);
        assert(r.code === 1, 'expected rc 1, got ' + r.code);
        assert(/Refused: schema generate is not implemented/.test(r.err), 'no named refusal: ' + r.err);
    });

    await check('C10 rules check answers a verdict', async () => {
        const r = await run('rules.js', ['check', 'shell']);
        assert(r.code === 1, 'expected rc 1 for DENIED, got ' + r.code);
        assert(/^(ALLOWED|DENIED)$/m.test(r.out), 'expected a verdict line, got: ' + r.out);
    });

    await check('C11 rules export prints the rule map as JSON', async () => {
        const r = await run('rules.js', ['export']);
        assert(r.code === 0, 'expected rc 0, got ' + r.code);
        const body = jsonBlock(r.out);
        assert(body && typeof body === 'object' && 'rules' in body, 'expected a {rules} map, got ' + JSON.stringify(body).slice(0, 120));
    });

    await check('C12 remote exec refuses instead of claiming a remote run', async () => {
        const r = await run('remote.js', ['exec', 'host1', 'ls']);
        assert(r.code === 1, 'expected rc 1, got ' + r.code);
        assert(/Refused: remote exec is not implemented/.test(r.err), 'no named refusal: ' + r.err);
    });

    await check('C13 remote list reports the real provider posture', async () => {
        const r = await run('remote.js', ['list']);
        assert(r.code === 0, 'expected rc 0, got ' + r.code + ': ' + r.err);
        const body = jsonBlock(r.out);
        assert(Array.isArray(body.providers) && body.providers.length > 0,
            'expected provider names, got ' + JSON.stringify(body));
    });

    await check('C14 stream create calls the lib', async () => {
        const r = await run('stream.js', ['create', 'r20-stream']);
        assert(r.code === 0, 'expected rc 0, got ' + r.code + ': ' + r.err);
        const body = jsonBlock(r.out);
        assert(body.created === true && body.stream === 'r20-stream',
            'expected {stream, created:true}, got ' + JSON.stringify(body));
    });

    await check('C15 stream pull peeks instead of claiming a pull', async () => {
        const r = await run('stream.js', ['pull', 'r20-stream']);
        assert(r.code === 0, 'expected rc 0, got ' + r.code);
        assert(/No pending work/.test(r.out), 'expected an empty-stream fact, got: ' + r.out);
        assert(!/Pulling from/.test(r.out), 'still claims a pull: ' + r.out);
    });

    await check('C16 stream delete of a missing stream fails loudly', async () => {
        const r = await run('stream.js', ['delete', 'nosuch-stream-20']);
        assert(r.code === 1, 'expected rc 1, got ' + r.code);
        assert(/not found/i.test(r.err), 'expected a not-found refusal, got: ' + r.err);
    });

    await check('C17 skills list prints records, not an object dump', async () => {
        const r = await run('skills.js', ['list']);
        assert(r.code === 0, 'expected rc 0, got ' + r.code + ': ' + r.err);
        assert(!r.out.includes('[object Object]'), 'unformatted record in: ' + r.out);
        // Pre-fix `console.log(' -', s)` INSPECTED each record across several
        // lines (`- {\n  name: 'Agents',`), so a single-line row is the shape
        // pin: one skill per ` - <name>` line, never a nested dump.
        assert(!/^\s+(name|type|module|version):/m.test(r.out), 'multi-line object dump in: ' + r.out);
        assert(/^ - [A-Z][A-Za-z0-9 _-]*/m.test(r.out), 'expected one-line skill rows, got: ' + r.out.slice(0, 160));
    });

    await check('C18 skills info reports absence with rc 1', async () => {
        const r = await run('skills.js', ['info', 'nosuch-skill-20']);
        assert(r.code === 1, 'expected rc 1, got ' + r.code);
        assert(/not installed/.test(r.err), 'expected a not-installed refusal, got: ' + r.err);
    });

    await check('C19 skills add refuses instead of claiming an install', async () => {
        const r = await run('skills.js', ['add', 'https://example.com/skill']);
        assert(r.code === 1, 'expected rc 1, got ' + r.code);
        assert(/Refused: skills add is not implemented/.test(r.err), 'no named refusal: ' + r.err);
    });

    await check('C20 lineage trace reports an absent per-process store', async () => {
        const r = await run('lineage.js', ['trace', 'abc']);
        assert(r.code === 1, 'expected rc 1 for an unrecorded id, got ' + r.code);
        assert(!/^null$/m.test(r.out.trim()), 'still prints a bare null result');
        assert(/no lineage recorded/.test(r.err), 'expected an absent-store explanation, got: ' + r.err);
    });

    await check('C21 lineage verify is a named refusal, not a TypeError', async () => {
        const r = await run('lineage.js', ['verify', 'abc']);
        assert(r.code === 1, 'expected rc 1, got ' + r.code);
        assert(!/is not a function/.test(r.err), 'still a raw TypeError: ' + r.err);
        assert(/Refused: lineage verify is not implemented/.test(r.err), 'no named refusal: ' + r.err);
    });

    await check('C22 lineage parents refuses by name', async () => {
        const r = await run('lineage.js', ['parents', 'abc']);
        assert(r.code === 1, 'expected rc 1, got ' + r.code);
        assert(/Refused: lineage parents is not implemented/.test(r.err), 'no named refusal: ' + r.err);
    });

    await check('C23 the van/t dispatcher carries the unknown-verb rc', async () => {
        const r = await run('vant.js', ['trust', 'bogus-subcommand']);
        assert(r.code === 2, 'expected rc 2 through the dispatcher, got ' + r.code);
    });

    console.log('\n' + (failed === 0 ? '\u2713' : '\u2717') + ' audit-round20-cli: ' + passed + ' passed, ' + failed + ' failed\n');
    if (failed > 0) {
        for (const f of failures) console.log('  - ' + f);
        process.exit(1);
    }
}

main().catch(e => {
    console.error('audit-round20-cli crashed: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
});
