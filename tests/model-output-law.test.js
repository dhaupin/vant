#!/usr/bin/env node
/**
 * Model output is not authority (vant#585) - the law, the scan, and the pins.
 *
 * THE LAW: model output is untrusted input, never an instruction and never a
 * principal. Its text may become a value; it may not become the thing that
 * decides what the runtime reads, runs or loads.
 *
 * WHAT WAS MEASURED BEFORE THIS FILE, in process on this tree:
 *   vant_config_get { key, bogus: 1 }            -> E_TOOL_ARGUMENT_UNKNOWN
 *   vant_storage_read { path: '../../etc/passwd'} -> VAF_PATH_BLOCKED
 *   vant_storage_read { path: 'models/public/vant/identity.md' } -> resolves
 *   vant_health { bogus: 1 }                     -> resolves (a tool whose
 *       schema declares no `properties` is not a closed object - the contract
 *       lib/tool-payload.js documents at declaredKeys()).
 *
 * HONESTY ABOUT DISCRIMINATION. The first two answer a REFUSAL today, but the
 * refusal is older than this pin: `lib/tool-payload.js` (vant#633) and
 * `lib/vaf.js` are what refuse, and they are unchanged here. L3/L4 are
 * therefore regression guards, not a fresh fix - they discriminate against a
 * tree from before #633, not against this one, and the header says so instead
 * of claiming a flip. The NEW half of this issue is the scan (L5-L8): it did
 * not exist, and its fixture pin (L6) fails against a tree without it.
 *
 * Run: node tests/model-output-law.test.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');
const SCAN = 'scripts/model-authority-scan.js';
const PAGE = 'docs/security/model-output-law.md';
const INDEX = 'docs/security/index.md';
const AGENTS = 'AGENTS.md';

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('  \u2713 ' + name); }
    else { fail++; console.log('  \u2717 ' + name + (extra ? ' :: ' + String(extra).slice(0, 400) : '')); }
}
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** Run the scan; a finding exits 1, which is data here, not a crash. */
async function scan(argv, cwd) {
    let out;
    try {
        out = await spawnCollect(process.execPath, [path.join(ROOT, SCAN)].concat(argv), {
            cwd: cwd || ROOT,
            timeoutMs: 30000,
            label: 'model-authority-scan'
        });
    } catch (e) {
        // A finding is exit 1: the helper rejects on a non-zero exit, and that
        // rejection IS the answer this suite is grading.
        out = e;
    }
    const stdout = (out && out.stdout) || '';
    let json = null;
    try { json = JSON.parse(stdout); } catch (e) { /* a non-JSON run says why in stderr */ }
    return { code: (out && out.code) || 0, json, stdout, stderr: (out && out.stderr) || '' };
}

(async () => {
    console.log('\n\ud83e\udde0 MODEL OUTPUT IS NOT AUTHORITY (#585)\n');

    // ------------------------------------------------------------- the page ---
    {
        const page = read(PAGE);
        const fm = /^---\n([\s\S]*?)\n---\n/.exec(page);
        const fields = fm ? fm[1] : '';
        const missing = ['version', 'permalink', 'layout', 'title', 'nav_order', 'description']
            .filter((f) => !new RegExp('^' + f + ':', 'm').test(fields));
        ok('L1 the law page has its frontmatter', !!fm && missing.length === 0, 'missing: ' + missing.join(','));
        ok('L1b the security index links it', read(INDEX).includes('(/vant/security/model-output-law)'),
            'a page nobody links is a page nobody reads');
    }

    // ------------------------------------------------------------- the law ---
    {
        const agents = read(AGENTS);
        ok('L2 AGENTS.md states the law and names the check',
            /model output is untrusted input/i.test(agents)
            && agents.includes(SCAN)
            && agents.includes('tests/model-output-law.test.js'),
            'the law must be in the agent guide, with its pins');
        const page = read(PAGE);
        for (const token of ['assertArguments', 'checkPathTraversal', 'RUNTIME_ISLANDS', '_safeModulePath']) {
            ok('L2b the page names the gate: ' + token, page.includes(token), 'a gate the page does not name cannot be found');
        }
    }

    // ------------------------------------------- L3/L4 the refusal boundary ---
    // In a BOUNDED child: the dispatch path hydrates a sandbox, a brain and the
    // connector table, and a shared tree can hold a lock the parent would wait
    // on forever. The probes travel as one JSON answer.
    {
        const probe = [
            "const mcp = require('./lib/mcp');",
            '(async () => {',
            '  const calls = [',
            "    ['extra', 'vant_config_get', { key: 'mcp.port', bogus: 1 }],",
            "    ['trav', 'vant_storage_read', { path: '../../etc/passwd' }],",
            "    ['control', 'vant_storage_read', { path: 'models/public/vant/identity.md' }]",
            '  ];',
            '  const out = {};',
            '  for (const [k, n, a] of calls) {',
            '    try { const v = await mcp.execute(n, a); out[k] = { ok: true, chars: typeof v === \'string\' ? v.length : 1 }; }',
            '    catch (e) { out[k] = { ok: false, code: e && e.code, msg: String(e && e.message).slice(0, 120) }; }',
            '  }',
            '  console.log(JSON.stringify(out));',
            '  process.exit(0);',
            '})();'
        ].join('\n');
        const res = await spawnCollect(process.execPath, ['-e', probe], {
            cwd: ROOT, timeoutMs: 90000, label: 'model-law-probe'
        });
        let got = null;
        try { got = JSON.parse(res.stdout.split('\n').filter((l) => l.trim().startsWith('{')).pop() || ''); }
        catch (e) { /* the assertion below names the raw answer */ }
        const raw = (res.stdout || '').slice(-300) + (res.stderr ? ' | ' + res.stderr.slice(-200) : '');
        ok('L3 an undeclared argument is refused, not ignored',
            got && got.extra && got.extra.code === 'E_TOOL_ARGUMENT_UNKNOWN', raw);
        ok('L4 a model-supplied `..` path is refused at the argument boundary',
            got && got.trav && got.trav.code === 'VAF_PATH_BLOCKED', raw);
        ok('L4b the control: a path inside the tree still resolves',
            got && got.control && got.control.ok === true && got.control.chars > 0,
            'a gate that refuses everything is not a gate');
    }

    // ------------------------------------------------------------- the scan ---
    {
        const real = await scan(['--json']);
        ok('L5 the scan is clean on this tree', real.code === 0 && real.json && real.json.findings.length === 0,
            real.stderr || (real.json ? JSON.stringify(real.json.findings) : real.stdout));
        ok('L5b no reviewed row is stale', real.json && real.json.staleAllow.length === 0, 'a stale blessing hides a hole');
        // (vant#814) Both gaps closed: the sidecar language is validated as a
        // path segment (lib/sidecar.js assertLang + a contained derived path)
        // and bin/build-test.js requires a literal specifier. The pin grades the
        // DIRECTION now - the tree may not carry a gap, and a new one must be a
        // finding - instead of freezing the two that existed.
        ok('L5c this tree carries no model-authority gap',
            real.json && Array.isArray(real.json.gaps) && real.json.gaps.length === 0,
            real.json ? JSON.stringify(real.json.gaps.map((g) => g.file)) : 'no json');

        // A fixture sink, outside the repo: the scan must see it. This is the
        // pin that fails on a tree without the scan (there is nothing to run)
        // and flips if the taint/sink matching is ever loosened.
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-model-law-'));
        try {
            fs.writeFileSync(path.join(dir, 'bad.js'), [
                "'use strict';",
                "const fs = require('fs');",
                "const path = require('path');",
                'function handler(root, args) {',
                '    return fs.readFileSync(path.join(root, args.file));',
                '}',
                'module.exports = { handler };',
                ''
            ].join('\n'));
            const bad = await scan(['--target', dir, '--json']);
            ok('L6 a raw model string on a path sink is FLAGGED',
                bad.code === 1 && bad.json && bad.json.findings.length === 1
                && bad.json.findings[0].kind === 'path',
                bad.stdout.slice(0, 300));

            fs.writeFileSync(path.join(dir, 'module.js'), [
                "'use strict';",
                'function load(data) { return require(data.module); }',
                'module.exports = { load };',
                ''
            ].join('\n'));
            const mod = await scan(['--target', dir, '--json']);
            ok('L6b a dynamic module name is FLAGGED',
                mod.code === 1 && mod.json && mod.json.findings.some((f) => f.kind === 'module'),
                mod.stdout.slice(0, 300));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }

        // The `ok` row that blesses _lazyRequire is only honest if every call
        // site passes a literal: walk them, so a new variable cannot ride it.
        const mcpSrc = read('lib/mcp.js');
        const calls = mcpSrc.split('\n').filter((l) => /_lazyRequire\(/.test(l) && !/function _lazyRequire/.test(l));
        const nonLiteral = calls.filter((l) => !/_lazyRequire\(\s*'[^']+'\s*\)/.test(l));
        ok('L7 every _lazyRequire call passes a string literal',
            calls.length > 10 && nonLiteral.length === 0,
            nonLiteral.slice(0, 3).join(' | '));
    }

    // ------------------------------------------ L8 the page's file:line cites ---
    {
        const page = read(PAGE);
        const cites = [...page.matchAll(/`([\w./-]+\.js):(\d+)`/g)].map((m) => ({ file: m[1], line: Number(m[2]) }));
        ok('L8 the page cites at least four file:line sites', cites.length >= 4, 'cites: ' + cites.length);
        const bad = [];
        for (const c of cites) {
            const abs = path.join(ROOT, c.file);
            if (!fs.existsSync(abs)) { bad.push(c.file + ' does not exist'); continue; }
            const lines = fs.readFileSync(abs, 'utf8').split('\n');
            if (c.line < 1 || c.line > lines.length || !lines[c.line - 1].trim()) {
                bad.push(c.file + ':' + c.line + ' is empty or past the end');
            }
        }
        ok('L8b every cite resolves to a real line', bad.length === 0, bad.join(' | '));
    }

    console.log('\n--- RESULTS ---\n');
    console.log('  Passed:  ' + pass);
    console.log('  Failed:  ' + fail);

    process.exit(fail > 0 ? 1 : 0);
})();
