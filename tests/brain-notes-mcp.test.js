#!/usr/bin/env node
// Hermetic: this suite owns its brain; the operator's active brain is never touched.
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const SCRATCH = require('./scratch-brain').scratchBrain('rb-brain-notes');

/**
 * Round 164: C3 Notes/files MCP surface.
 *
 * Pins the 6 note tools through the real door (mcp.execute):
 *   1. registration
 *   2. brain_save markdown save/update, name normalization, safe path refusals
 *   3. brain_read markdown + parsed JSON + secret redaction + missing refusal
 *   4. brain_list shape
 *   5. brain_corpus shape and saved note presence
 *   6. brain_load single/array + missing typed NOT_FOUND
 *   7. brain_remove stack shape after a real push/remove
 *   8. typed refusals stay typed
 */

const results = { passed: 0, failed: 0 };

function test(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => {
            results.passed++;
            console.log(`  ✓ ${name}`);
        })
        .catch((e) => {
            results.failed++;
            console.log(`  ✗ ${name}: ${e.message.split('\n')[0]}`);
        });
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({
    canRead: true, canWrite: true, canNetwork: true, canTrade: true, canSpawn: true
});

const mcp = require(path.join(ROOT, 'lib', 'mcp'));

const NOTE_TOOLS = [
    'brain_save',
    'brain_read',
    'brain_remove',
    'brain_load',
    'brain_list',
    'brain_corpus'
];

const BRAIN_DIR = path.join(ROOT, 'models', 'private', SCRATCH);
const NOTE_NAME = 'note-one';
const NOTE_PATH = path.join(BRAIN_DIR, NOTE_NAME + '.md');
const DOTFILE_PATH = path.join(BRAIN_DIR, '.runtime-secret.json');
const SEATS_PATH = path.join(BRAIN_DIR, 'operator-seats.json');
const CONFIG_PATH = path.join(BRAIN_DIR, 'config.json');

async function main() {
    console.log('\n🛠  BRAIN NOTE MCP TESTS (Round 164)\n');
    fs.writeFileSync(DOTFILE_PATH, JSON.stringify({ secret: 'dotfile-secret' }));
    fs.writeFileSync(SEATS_PATH, JSON.stringify({ brain: SCRATCH, seats: [{ tokenHash: 'runtime-seat-hash' }] }));
    fs.writeFileSync(CONFIG_PATH, JSON.stringify({ mcp: { apiKey: 'runtime-config-secret' } }));
    require(path.join(ROOT, 'lib', 'brain')).invalidateCorpusCache();

    await test('all 6 note tools are registered', async () => {
        const names = new Set(mcp.listTools().map(t => t.name));
        for (const t of NOTE_TOOLS) assert(names.has(t), 'missing tool: ' + t);
    });

    await test('brain_save normalizes note names, saves markdown, and updates in place', async () => {
        assert(fs.existsSync(BRAIN_DIR), 'scratch brain dir missing: ' + BRAIN_DIR);
        const first = await mcp.execute('brain_save', {
            name: 'brain/' + NOTE_NAME + '.md',
            content: '# First version\n'
        });
        assert(first && first.saved === true, 'save did not report saved:true: ' + JSON.stringify(first));
        assert(first.name === NOTE_NAME, 'save did not strip brain/ and .md: ' + JSON.stringify(first));
        assert(typeof first.path === 'string' && first.path.replace(/\\/g, '/').endsWith('/' + SCRATCH + '/' + NOTE_NAME + '.md'),
            'save path wrong: ' + JSON.stringify(first));
        assert(fs.existsSync(NOTE_PATH), 'saved file missing on disk: ' + NOTE_PATH);
        assert(fs.readFileSync(NOTE_PATH, 'utf8') === '# First version\n', 'saved content differs');

        const second = await mcp.execute('brain_save', {
            name: NOTE_NAME,
            content: '# Second version\n'
        });
        assert(second && second.saved === true, 'update save failed: ' + JSON.stringify(second));
        assert(second.path.replace(/\\/g, '/').endsWith('/' + SCRATCH + '/' + NOTE_NAME + '.md'),
            'update path changed: ' + JSON.stringify(second));
        assert(fs.readFileSync(NOTE_PATH, 'utf8') === '# Second version\n', 'update did not replace content');
    });

    await test('brain_save refuses unsafe names typed and writes no file', async () => {
        const before = fs.readdirSync(BRAIN_DIR).sort().join('|');
        const unsafe = ['', '../rb-brain-notes-escape', 'a/b', '.hidden'];
        for (const name of unsafe) {
            const out = await mcp.execute('brain_save', { name, content: '# nope\n' });
            // An empty required string is refused by the schema gate ({error:
            // 'MCP_INPUT_INVALID', problems}), not the handler's own {error,
            // code}; both carry the typed refusal.
            assert(out && (out.code === 'MCP_INPUT_INVALID' || out.error === 'MCP_INPUT_INVALID'),
                `unsafe name ${JSON.stringify(name)} did not return MCP_INPUT_INVALID: ` + JSON.stringify(out));
            assert(typeof out.error === 'string' && out.error.length > 0,
                'unsafe save refusal missing error text: ' + JSON.stringify(out));
            assert(out.saved !== true, 'unsafe save reported success: ' + JSON.stringify(out));
        }
        const after = fs.readdirSync(BRAIN_DIR).sort().join('|');
        assert(before === after, 'unsafe saves changed the brain directory: ' + before + ' -> ' + after);
        assert(!fs.existsSync(path.join(ROOT, 'models', 'private', 'rb-brain-notes-escape.md')),
            'path traversal wrote outside the scratch brain');
    });

    await test('brain_read returns saved markdown and refuses a missing note typed', async () => {
        const read = await mcp.execute('brain_read', { name: NOTE_NAME });
        assert(read && read.content === '# Second version\n', 'read content wrong: ' + JSON.stringify(read));
        assert(read.format === 'md', 'read format wrong: ' + JSON.stringify(read));
        assert(read.source === 'private', 'read source wrong: ' + JSON.stringify(read));

        const missing = await mcp.execute('brain_read', { name: 'rb-brain-notes-missing' });
        assert(missing && missing.code === 'BRAIN_NOT_FOUND',
            'missing note did not return BRAIN_NOT_FOUND: ' + JSON.stringify(missing));
        assert(typeof missing.error === 'string' && missing.error.length > 0,
            'missing note refusal missing error text');
    });

    await test('brain_read parses JSON notes and redacts secret values', async () => {
        const jsonName = 'json-note';
        const jsonPath = path.join(BRAIN_DIR, jsonName + '.json');
        // Seed the JSON fixture directly: brain_write currently always appends
        // .md unless the name already ends in .md, so it cannot create a .json
        // note through the door (reported to the parent as a backend gap).
        fs.writeFileSync(jsonPath, JSON.stringify({
            apiKey: 'rb-secret-value-should-not-leak',
            safeField: 'keep-me',
            nested: { note: 'visible' }
        }, null, 2));

        const out = await mcp.execute('brain_read', { name: jsonName });
        assert(out && out.format === 'json', 'JSON read format wrong: ' + JSON.stringify(out));
        assert(out.redacted === true, 'JSON read did not flag redaction: ' + JSON.stringify(out));
        assert(out.data && out.data.safeField === 'keep-me', 'safe field missing: ' + JSON.stringify(out));
        assert(out.data.apiKey === '****', 'apiKey was not masked: ' + JSON.stringify(out));
        assert(out.data.nested && out.data.nested.note === 'visible', 'nested safe field missing');
        assert(!JSON.stringify(out).includes('rb-secret-value-should-not-leak'),
            'redacted read still contained the secret');
    });

    await test('brain_list returns an array of brains', async () => {
        const list = await mcp.execute('brain_list', {});
        assert(list && Array.isArray(list.brains), 'brain_list brains not an array: ' + JSON.stringify(list));
    });

    await test('brain_corpus returns corpus rows and includes the saved note', async () => {
        const out = await mcp.execute('brain_corpus', {});
        assert(out && Array.isArray(out.corpus), 'corpus not an array: ' + JSON.stringify(out));
        assert(typeof out.count === 'number' && out.count === out.corpus.length,
            'corpus count mismatch: ' + JSON.stringify({ count: out.count, len: out.corpus.length }));
        const row = out.corpus.find((item) => item && (
            item.id === NOTE_NAME || item.title === NOTE_NAME || item.name === NOTE_NAME ||
            (typeof item.content === 'string' && item.content.includes('# Second version'))
        ));
        assert(row, 'corpus did not include the saved markdown note: ' + JSON.stringify(out.corpus.map(x => x && (x.id || x.title || x.name))));
        assert(row.content === '# Second version\n', 'corpus row content wrong: ' + JSON.stringify(row));
        assert(!out.corpus.some((item) => item && (
            item.id === '.runtime-secret' || item.title === '.runtime-secret' || item.name === '.runtime-secret'
            || (typeof item.content === 'string' && item.content.includes('dotfile-secret'))
        )), 'runtime dotfile leaked into the brain corpus: ' + JSON.stringify(out.corpus.map(x => x && (x.id || x.title || x.name))));
        const body = JSON.stringify(out);
        assert(!body.includes('runtime-seat-hash'), 'operator-seats.json leaked into the brain corpus');
        assert(!body.includes('runtime-config-secret'), 'config.json leaked into the brain corpus');
        assert(!out.corpus.some((item) => item && (item.id === 'operator-seats' || item.id === 'config')),
            'runtime state file listed in corpus ids: ' + JSON.stringify(out.corpus.map(x => x && x.id)));
    });

    await test('brain_read refuses runtime state files and still redacts config', async () => {
        const seats = await mcp.execute('brain_read', { name: 'operator-seats' });
        assert(seats && seats.code === 'E_BRAIN_RUNTIME_STATE',
            'operator-seats was readable through the note door: ' + JSON.stringify(seats));
        assert(!JSON.stringify(seats).includes('runtime-seat-hash'), 'seat hash crossed the note door');
        const cfg = await mcp.execute('brain_read', { name: 'config' });
        assert(cfg && cfg.redacted === true, 'config read lost its redaction flag: ' + JSON.stringify(cfg));
        assert(!JSON.stringify(cfg).includes('runtime-config-secret'), 'config secret crossed the note door');
    });

    await test('brain_load reads a single note, arrays return miss slots, and missing single is typed NOT_FOUND', async () => {
        const single = await mcp.execute('brain_load', { brains: NOTE_NAME });
        assert(single && typeof single === 'object', 'single load returned no brain: ' + JSON.stringify(single));
        assert(typeof single.content === 'string' && single.content.includes('# Second version'),
            'single load content wrong: ' + JSON.stringify(single));
        assert(single.name === NOTE_NAME, 'single load name wrong: ' + JSON.stringify(single));

        let missingResult = null;
        let missingThrew = null;
        try {
            missingResult = await mcp.execute('brain_load', { brains: 'rb-brain-notes-absent' });
        } catch (e) {
            missingThrew = e;
        }
        const missingCode = missingResult?.code
            || missingThrew?.code
            || missingThrew?.error?.code
            || missingThrew?.details?.code;
        assert(missingCode === 'NOT_FOUND',
            'missing single load did not refuse typed NOT_FOUND: result=' + JSON.stringify(missingResult)
            + ' thrown=' + JSON.stringify(missingThrew && (missingThrew.code || missingThrew.message)));

        const many = await mcp.execute('brain_load', { brains: [NOTE_NAME, 'rb-brain-notes-absent'] });
        assert(many && Array.isArray(many.brains) && many.brains.length === 2,
            'array load brains wrong: ' + JSON.stringify(many));
        assert(Array.isArray(many.items) && many.items.length === 2,
            'array load items wrong: ' + JSON.stringify(many));
        assert(many.items[0], 'array load missed a real brain: ' + JSON.stringify(many.items));
        assert(many.items[1] === null, 'array load miss slot was not null: ' + JSON.stringify(many.items));
    });

    await test('brain_remove removes a pushed brain and returns the stack array', async () => {
        const pushed = await mcp.execute('brain_push', { name: SCRATCH });
        assert(pushed && Array.isArray(pushed.stack) && pushed.stack.includes(SCRATCH),
            'brain_push did not add scratch brain: ' + JSON.stringify(pushed));
        const removed = await mcp.execute('brain_remove', { name: SCRATCH });
        assert(removed && Array.isArray(removed.stack),
            'brain_remove stack not an array: ' + JSON.stringify(removed));
        assert(!removed.stack.includes(SCRATCH),
            'brain_remove left scratch brain in stack: ' + JSON.stringify(removed));
    });

    await test('typed refusals stay typed through the real door', async () => {
        const missingContent = await mcp.execute('brain_save', { name: 'note-no-content' });
        assert(missingContent && missingContent.isError === true && missingContent.error === 'MCP_INPUT_INVALID',
            'missing content not MCP_INPUT_INVALID: ' + JSON.stringify(missingContent));

        const invalidName = await mcp.execute('brain_save', { name: '../x', content: 'x' });
        assert(invalidName && invalidName.code === 'MCP_INPUT_INVALID' && invalidName.isError === true,
            'invalid name not typed MCP_INPUT_INVALID: ' + JSON.stringify(invalidName));

        const missingNote = await mcp.execute('brain_read', { name: 'rb-brain-notes-nope' });
        assert(missingNote && missingNote.code === 'BRAIN_NOT_FOUND',
            'missing note not typed BRAIN_NOT_FOUND: ' + JSON.stringify(missingNote));
    });

    fs.rmSync(DOTFILE_PATH, { force: true });
    fs.rmSync(SEATS_PATH, { force: true });
    fs.rmSync(CONFIG_PATH, { force: true });
    console.log(`\n${results.passed} passed, ${results.failed} failed\n`);
    process.exit(results.failed ? 1 : 0);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
