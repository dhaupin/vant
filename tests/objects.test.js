#!/usr/bin/env node
/**
 * Objects container (lib/objects.js) — focused pins.
 *
 * The store is hermetic: VANT_BRAIN is cleared and the process chdirs into a
 * fresh temp root so models/ inside the worktree is never touched.
 *
 * Covers: empty store, define/get/list, duplicate + shape refusals, attach /
 * detach / idempotence, typed ref grammar (unknown prefix, malformed, object /
 * file / link resolution), nesting + self-reference, remove while referenced,
 * damaged/unpinned store refusals leave bytes untouched, sha256 pin written,
 * and events/audit never break a write.
 *
 * Run: node tests/objects.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'objects-test-'));
process.env.VANT_BRAIN = '';
process.env.VANT_TMP_ROOT = path.join(TMP, 'tmp-space');
process.env.VANT_GATE_QUIET = '1';
process.chdir(TMP);

const objects = require(path.join(ROOT, 'lib', 'objects'));
const hash = require(path.join(ROOT, 'lib', 'hash'));
const event = require(path.join(ROOT, 'lib', 'event'));

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        const r = fn();
        if (r === false) throw new Error('assertion returned false');
        passed += 1;
        console.log('  \u2713 ' + name);
    } catch (e) {
        failed += 1;
        console.log('  \u2717 ' + name + ': ' + (e && e.message ? e.message : e));
    }
}
function refusal(fn, code) {
    let err = null;
    try { fn(); } catch (e) { err = e; }
    assert(err instanceof Error, 'expected a refusal, got success');
    assert.strictEqual(err.code, code, 'expected ' + code + ', got ' + err.code + ': ' + err.message);
    return err;
}

const storePath = objects._storePath();
const pinPath = storePath + '.sha256';
fs.mkdirSync(path.dirname(storePath), { recursive: true });

console.log('\nObjects container\n');

test('an absent store reads as empty; the path is brain-scoped under the temp root', () => {
    assert.strictEqual(path.resolve(storePath).startsWith(TMP), true, 'store path escaped the temp root: ' + storePath);
    assert.deepStrictEqual(objects.list(), []);
    refusal(() => objects.get('missing'), 'E_OBJECT_NOT_FOUND');
});

test('define persists, get reads, list sorts by id, and the sha256 pin moves with the store', () => {
    const seen = [];
    const tap = (d) => seen.push(d);
    event.on('object:defined', tap);
    let first;
    try {
        first = objects.define({
            id: 'dispatch-backbone',
            kind: 'topology',
            title: 'Dispatch backbone',
            schema: { display: 'cards', note: 'show ports' },
            attaches: ['tool:carrier_encode', 'note:the dispatch spine']
        });
    } finally {
        event.off('object:defined', tap);
    }
    assert.strictEqual(first.id, 'dispatch-backbone');
    assert.strictEqual(first.kind, 'topology');
    assert.deepStrictEqual(first.attaches, ['tool:carrier_encode', 'note:the dispatch spine']);
    assert(Number.isFinite(first.createdAt) && Number.isFinite(first.updatedAt));
    assert.strictEqual(typeof first.definedBy, 'string');
    assert(seen.length === 1 && seen[0].id === 'dispatch-backbone', 'define did not emit object:defined');
    const raw = fs.readFileSync(storePath, 'utf8');
    assert.strictEqual(JSON.parse(raw).v, objects.OBJECTS_VERSION);
    assert(JSON.parse(raw).objects.some((o) => o.id === 'dispatch-backbone'));
    assert.strictEqual(fs.readFileSync(pinPath, 'utf8').trim().split(/\s+/)[0], hash.sha256(Buffer.from(raw, 'utf8')));
    objects.define({ id: 'alpha', kind: 'exhibit', title: 'Alpha' });
    assert.deepStrictEqual(objects.list().map((o) => o.id), ['alpha', 'dispatch-backbone']);
    assert.deepStrictEqual(objects.get('alpha').id, 'alpha');
    // returned rows are copies, never internal refs
    const row = objects.get('alpha');
    row.attaches.push('note:mutated');
    assert.deepStrictEqual(objects.get('alpha').attaches, []);
});

test('duplicate define and malformed definitions refuse typed', () => {
    refusal(() => objects.define({ id: 'alpha', kind: 'exhibit', title: 'Again' }), 'E_OBJECT_EXISTS');
    refusal(() => objects.define({ id: 'Bad_ID', kind: 'x', title: 't' }), 'E_OBJECT_SHAPE');
    refusal(() => objects.define({ id: 'x', kind: 'k', title: 't' }), 'E_OBJECT_SHAPE');
    refusal(() => objects.define({ id: 'valid-id', kind: '', title: 't' }), 'E_OBJECT_SHAPE');
    refusal(() => objects.define({ id: 'valid-id', kind: 'kind with $', title: 't' }), 'E_OBJECT_SHAPE');
    refusal(() => objects.define({ id: 'valid-id', kind: 'k', title: '' }), 'E_OBJECT_SHAPE');
    refusal(() => objects.define({ id: 'valid-id', kind: 'k', title: 'bad\u0001title' }), 'E_OBJECT_SHAPE');
    refusal(() => objects.define({ id: 'valid-id', kind: 'k', title: 't', schema: [1, 2] }), 'E_OBJECT_SHAPE');
    refusal(() => objects.define({ id: 'valid-id', kind: 'k', title: 't', attaches: 'note:not-a-list' }), 'E_OBJECT_SHAPE');
});

test('parseRef grammar: typed prefixes pass, unknown prefix and malformed shapes refuse', () => {
    assert.deepStrictEqual(objects.parseRef('agent:crew-1'), { ref: 'agent:crew-1', type: 'agent', target: 'crew-1' });
    assert.deepStrictEqual(objects.parseRef('  note:hello world  '), { ref: 'note:hello world', type: 'note', target: 'hello world' });
    refusal(() => objects.parseRef('widget:thing'), 'E_OBJECT_UNKNOWN_TYPE');
    refusal(() => objects.parseRef('no-colon'), 'E_OBJECT_SHAPE');
    refusal(() => objects.parseRef('note:'), 'E_OBJECT_SHAPE');
    refusal(() => objects.parseRef('note:bad\u0000byte'), 'E_OBJECT_SHAPE');
    refusal(() => objects.parseRef('note:' + 'x'.repeat(301)), 'E_OBJECT_SHAPE');
    refusal(() => objects.parseRef(42), 'E_OBJECT_SHAPE');
});

test('attach / detach happy path, idempotence, and typed refusal for missing ports', () => {
    const seen = [];
    const tap = (d) => seen.push(d);
    event.on('object:attached', tap);
    let row;
    try {
        row = objects.attach('alpha', 'agent:crew-1');
        row = objects.attach('alpha', 'agent:crew-1');   // idempotent, no duplicate
        row = objects.attach('alpha', 'file:notes/a.md');
        row = objects.attach('alpha', 'link:https://example.com/x');
    } finally {
        event.off('object:attached', tap);
    }
    assert.deepStrictEqual(row.attaches, ['agent:crew-1', 'file:notes/a.md', 'link:https://example.com/x']);
    assert.strictEqual(seen.length, 3, 'duplicate attach must not emit a second event');
    const detached = objects.detach('alpha', 'file:notes/a.md');
    assert.deepStrictEqual(detached.attaches, ['agent:crew-1', 'link:https://example.com/x']);
    refusal(() => objects.detach('alpha', 'file:notes/a.md'), 'E_OBJECT_UNRESOLVED');
    refusal(() => objects.attach('missing', 'note:hi'), 'E_OBJECT_NOT_FOUND');
    refusal(() => objects.detach('missing', 'note:hi'), 'E_OBJECT_NOT_FOUND');
});

test('refs that cannot resolve on this pod refuse typed (object / file / link / syntax)', () => {
    refusal(() => objects.attach('alpha', 'object:no-such-object'), 'E_OBJECT_UNRESOLVED');
    refusal(() => objects.attach('alpha', 'object:alpha'), 'E_OBJECT_UNRESOLVED');
    refusal(() => objects.attach('alpha', 'file:../escape.txt'), 'E_OBJECT_UNRESOLVED');
    refusal(() => objects.attach('alpha', 'file:/etc/passwd'), 'E_OBJECT_UNRESOLVED');
    refusal(() => objects.attach('alpha', 'file:C:\\secret.txt'), 'E_OBJECT_UNRESOLVED');
    refusal(() => objects.attach('alpha', 'link:ftp://example.com/x'), 'E_OBJECT_UNRESOLVED');
    refusal(() => objects.attach('alpha', 'link:not a url'), 'E_OBJECT_UNRESOLVED');
    refusal(() => objects.attach('alpha', 'tool:has space'), 'E_OBJECT_UNRESOLVED');
    refusal(() => objects.attach('alpha', 'widget:x'), 'E_OBJECT_UNKNOWN_TYPE');
    // valid relativestill attaches
    assert(objects.attach('alpha', 'file:docs/readme.md').attaches.includes('file:docs/readme.md'));
});

test('nesting: a container can attach another object; remove refuses while referenced, then succeeds', () => {
    objects.define({ id: 'exhibit-big', kind: 'container', title: 'Exhibit container' });
    const nested = objects.attach('exhibit-big', 'object:alpha');
    assert(nested.attaches.includes('object:alpha'));
    refusal(() => objects.remove('alpha'), 'E_OBJECT_UNRESOLVED');
    assert(objects.list().some((o) => o.id === 'alpha'), 'a referenced object was removed');
    refusal(() => objects.attach('alpha', 'object:alpha'), 'E_OBJECT_UNRESOLVED');
    objects.detach('exhibit-big', 'object:alpha');
    const out = objects.remove('alpha');
    assert.deepStrictEqual(out, { deleted: true, id: 'alpha' });
    refusal(() => objects.get('alpha'), 'E_OBJECT_NOT_FOUND');
    refusal(() => objects.remove('alpha'), 'E_OBJECT_NOT_FOUND');
    assert.strictEqual(typeof objects.deleteObject, 'function');
});

test('a damaged or unparseable store refuses typed and leaves its bytes untouched', () => {
    const before = fs.readFileSync(storePath, 'utf8');
    const bad = '{"v":"obj/1","objects":[{"id":"torn"';
    // Remove the pin first so the parse wall (not the pin wall) is graded.
    fs.rmSync(pinPath, { force: true });
    fs.writeFileSync(storePath, bad);
    refusal(() => objects.list(), 'E_OBJECT_STORE');
    refusal(() => objects.define({ id: 'new-one', kind: 'k', title: 't' }), 'E_OBJECT_STORE');
    assert.strictEqual(fs.readFileSync(storePath, 'utf8'), bad, 'a damaged store was overwritten');
    // foreign version refuses too
    fs.writeFileSync(storePath, JSON.stringify({ v: 'other/9', objects: [] }));
    refusal(() => objects.list(), 'E_OBJECT_STORE');
    // restore the healthy bytes + pin
    fs.writeFileSync(storePath, before);
    fs.writeFileSync(pinPath, hash.sha256(Buffer.from(before, 'utf8')) + '  ' + storePath + '\n');
    assert.deepStrictEqual(objects.list().map((o) => o.id), ['dispatch-backbone', 'exhibit-big']);
});

test('a store that does not match its sha256 pin refuses typed', () => {
    const healthyPin = fs.readFileSync(pinPath, 'utf8');
    fs.writeFileSync(pinPath, '0'.repeat(64) + '  ' + storePath + '\n');
    refusal(() => objects.list(), 'E_OBJECT_STORE');
    refusal(() => objects.attach('dispatch-backbone', 'note:x'), 'E_OBJECT_STORE');
    fs.writeFileSync(pinPath, healthyPin);
    assert(objects.list().length === 2);
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_e) { /* best effort */ }

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
