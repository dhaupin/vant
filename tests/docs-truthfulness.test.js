#!/usr/bin/env node
/**
 * Docs truthfulness gate pins (R3-F9, #193).
 *
 * A gate without a negative control is a rubber stamp (pass-79 lesson),
 * so the pins run the checker against a throwaway tree three ways:
 *   1. PASS on the real tree (clean state)
 *   2. FAIL on a fixture that promises a lib module that does not exist
 *   3. FAIL on a fixture that promises an unroutable vant verb
 *   3b. FAIL when a bin file exists but the dispatcher does not route the verb
 *   4. Exemption honored (TRUTHFULNESS-OK comment suppresses one line)
 *
 * Run: node tests/docs-truthfulness.test.js
 */

const { execFileSync: _execFileSync, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

let passed = 0;
let failed = 0;
function report(name, ok, detail) {
    if (ok) { passed++; console.log(`  ✓ ${name}`); }
    else { failed++; console.log(`  ✗ ${name}: ${detail || 'failed'}`); }
}

const CHECK = path.join(__dirname, '..', 'scripts', 'check-docs-truthfulness.js');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

function runChecker() {
    const r = spawnSync(process.execPath, [CHECK], { encoding: 'utf8', timeout: 120000 });
    return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

const fixtures = [];

function stageFixture(fileRel, content) {
    const abs = path.join(__dirname, '..', fileRel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content + '\n<!-- TRUTH-PIN-TEMP -->\n');
    fixtures.push(abs);
    return abs;
}

function dropFixture(abs) { fs.unlinkSync(abs); const i = fixtures.indexOf(abs); if (i !== -1) fixtures.splice(i, 1); }

async function main() {
    console.log('\nDOCS TRUTHFULNESS GATE PINS (R3-F9)\n');

    // 1) Clean-tree PASS (real tree is truthful after the r1-r4 sweep)
    {
        const { code, out } = runChecker();
        report('checker passes on the real (swept) tree',
            code === 0 && /PASS/.test(out), `exit=${code} ${out.slice(0, 120)}`);
    }

    // 1b) Canonical auth examples in CLI and config docs must stay current
    {
        const cliDoc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'reference', 'cli.md'), 'utf8');
        const configDoc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'reference', 'config.md'), 'utf8');
        const combined = cliDoc + '\n' + configDoc;
        const stale = /VANT_API_KEY=mykey|# or: export VANT_MCP_API_KEY/;
        report('auth examples use canonical VANT_AUTH_KEY and no stale key examples',
            !stale.test(combined) && combined.includes('VANT_AUTH_KEY'), 'stale auth example found');
    }

    // 1c) Docs-wins pins: API import, bot/telegram routes, TLS caveat, memory hub
    {
        const api = read('docs/reference/api-runtime.md');
        report('runtime API reference loads the runtime through pkg.vant',
            /const vant = pkg\.vant/.test(api) && !/const vant = require\('vant-os'\);/.test(api) && /package entry point is `index\.js`/.test(api),
            'runtime API import surface drifted');

        const cli = read('docs/reference/cli.md');
        const telegramDoc = read('docs/integrations/telegram-bot.md');
        report('bot and telegram docs do not swap the polling bot and the placeholder wrapper',
            /vant bot` runs the Telegram polling bot in `bin\/bot\.js/.test(cli) &&
            /vant telegram` is a separate placeholder wrapper in `bin\/telegram\.js/.test(cli) &&
            /Use `vant bot` for the polling bot/.test(telegramDoc),
            'bot/telegram route docs drifted');

        const setup = read('docs/getting-started/setup.md');
        report('setup TLS section states the MCP door has no TLS listener',
            /MCP door has no TLS listener/.test(setup) && /\/vant\/runtime\/mcp#tls/.test(setup),
            'TLS caveat or MCP link missing');

        const memory = read('docs/memory/index.md');
        const onboarding = read('docs/getting-started/agent-onboarding.md');
        report('memory hub links resume, stego, and RAG; onboarding runs vant resume',
            /\/vant\/memory\/resume-contract/.test(memory) &&
            /\/vant\/memory\/stego/.test(memory) &&
            /\/vant\/memory\/rag/.test(memory) &&
            /vant resume/.test(onboarding),
            'memory hub or onboarding missing links');
    }

    // 1d) Remaining docs-wins pins: runbook, known gaps, horcrux CI, first run, TTL
    {
        const docker = read('docs/operations/docker-hardening.md');
        report('docker hardening commands use supported forms',
            /remember hardening-proof/.test(docker) && /events tail --max 5/.test(docker) &&
            !/\brecall hardening-proof/.test(docker) && !/events --tail/.test(docker),
            'docker runbook command drifted');

        const gaps = read('docs/security/known-gaps.md');
        report('known gaps match the closed rows',
            gaps.includes('Repository permissions are brain permissions') &&
            gaps.includes('Encryption at rest is not required') &&
            gaps.includes('Third-party code is trusted by version') &&
            !gaps.includes('An unconfigured sandbox allows') &&
            !gaps.includes('A model provenance is self-attested') &&
            !gaps.includes('Untouched standalone library use') &&
            !gaps.includes('Default deny for the untouched standalone stub') &&
            !gaps.includes('records 26 deferred') && !gaps.includes('reports one gap') &&
            !gaps.includes('VANT_TEST') && !gaps.includes('The boot network floor is permissive') &&
            !gaps.includes('Door auth lockout is not wired') && !gaps.includes('The build chain is reported'),
            'known-gaps stale count or row');

        const horcrux = read('docs/memory/horcrux.md');
        report('horcrux CI example avoids the unrelated npx vant package',
            !/npx vant/.test(horcrux) && /vant horcrux drift horcrux\/stone-p_pw\.svg/.test(horcrux) &&
            /node bin\/vant\.js horcrux drift/.test(horcrux),
            'horcrux CI command drifted');

        const quick = read('docs/getting-started/quick-start.md');
        const home = read('docs/index.md');
        report('first-run docs align init, setup scope, and hub links',
            !/asks the same questions/.test(quick) && /writes `config\.ini` only/.test(quick) &&
            /npm link/.test(home) && /vant init/.test(home) && /\/vant\/security\/claims/.test(home),
            'first-run guidance drifted');

        // First-run page truth pins (issue #902 comment 8250587310)
        const cliDoc = read('docs/reference/cli.md');
        const readme = read('README.md');
        const hobby = read('docs/dashboard/hobbyist.md');
        const release = read('docs/operations/release.md');
        report('first-run install docs are honest about npm 404 and Docker tags',
            /not published on npm yet/.test(readme) && /answers 404 today/.test(readme) &&
            /not published on npm yet/.test(quick) && /answers 404 today/.test(quick) &&
            /Docker Hub currently serves `latest`, `v0\.8\.4`, and `v0\.8\.2`/.test(quick) &&
            /publishes dhaupin\/vant:0\.8\.6 \(no leading "v"\)/.test(readme) &&
            /strips the leading `v` from `refs\/tags\/v\*`/.test(release) &&
            !/docker pull dhaupin\/vant:0\.8\.6/.test(readme),
            'npm or Docker install wording drifted');
        report('first-run setup, load and sync steps state interactive and git preconditions',
            // setup still states its interactive precondition; the non-TTY half now
            // grades the REFUSAL (vant#902: it used to print a prompt, write nothing
            // and exit 0, which this pin had recorded as the documented truth).
            /interactive-only wizard/.test(quick) && /refuses \(exit 2\)/.test(quick) &&
            /writes nothing/.test(quick) &&
            /`vant load` with no name loads `models\/private\/<brain>`/.test(cliDoc) &&
            /not a multi-brain name/.test(cliDoc) &&
            /`vant sync` is git-backed/.test(readme) && /`vant sync` is git-backed/.test(quick) &&
            /exits 1 when the pull fails/.test(cliDoc) &&
            /--no-migrate` only skips layout migration/.test(cliDoc),
            'setup/load/sync preconditions drifted');
        report('hobbyist page gives the door key and the guest-ledger recovery commands',
            /VANT_AUTH_KEY/.test(hobby) && /no_key_configured/.test(hobby) &&
            /vant init --encrypt-existing/.test(hobby) && /vant horcrux anchor/.test(hobby) &&
            /\.guests\.json/.test(hobby) && /operator-seats\.json/.test(hobby),
            'hobbyist auth or recovery steps drifted');
        report('README MCP, package API, links and CLI qc row are truthful',
            /does not serve MCP JSON-RPC at `\/mcp`/.test(readme) &&
            /vant mcp --stdio/.test(readme) &&
            /node_modules\/vant-os\/bin\/mcp\.js --stdio/.test(readme) &&
            /const pkg = require\('vant-os'\)/.test(readme) &&
            /VANT_GATE_STRICT=0/.test(readme) &&
            !/\]\((docs|labs|\.github)\//.test(readme) &&
            /memory, sync status, governance, forum, encrypt, horcrux, universe, escrow, and config round-trips/.test(cliDoc) &&
            !/\(reality, brain, membrane, doors/.test(cliDoc),
            'README or qc row drifted');

        // First-contact follow-ups: packed dashboard, upgrade init step, and the
        // no-seed start sentence pinned to tests/upgrade-import-survives-start.test.js.
        const setupDoc = read('docs/getting-started/setup.md');
        const migrationDoc = read('docs/getting-started/migration.md');
        const upgradeStartTest = read('tests/upgrade-import-survives-start.test.js');
        report('dashboard docs say a packed install can run the dashboard source',
            setupDoc.includes('A packed install has no built dashboard copy and no `vant` command for it, but it carries the `web/dashboard` source files, so from the unpacked package you can run `npm ci` and `npm run dev` in `web/dashboard` and open `http://localhost:5173/`.'),
            'packed-install dashboard paragraph drifted');
        report('upgrade docs add vant init and pin no-seed start to the upgrade test',
            migrationDoc.includes('vant init                           # writes config.ini, .env, .gitignore and the operator grant') &&
            migrationDoc.includes('`vant init` writes `config.ini`, a `0600` `.env` with generated `VANT_TOKEN_SECRET`, `VANT_STORAGE_KEY` and `VANT_AUDIT_HEAD_SECRET` keys, `.gitignore` and the operator grant, leaves the existing plaintext encryption posture unchanged, and gives `vant doctor` the secret files it checks for.') &&
            migrationDoc.includes('When a brain already has content on either the public or private side, `vant start` does not seed a starter brain over it and names the side that holds the content.') &&
            /no starter brain is seeded over the imported one/.test(upgradeStartTest) &&
            upgradeStartTest.includes('already has content') &&
            upgradeStartTest.includes('start SEEDED over an imported brain') &&
            /a flat brain below the importer threshold is not seeded over/.test(upgradeStartTest),
            'upgrade init or no-seed wording drifted from tests/upgrade-import-survives-start.test.js');

        const storeDoc = read('docs/memory/memory-store.md');
        report('TTL docs match the learn and remember flags',
            /--ttl <ms>/.test(cliDoc) && !/there is no `--ttl` CLI flag/.test(cliDoc) &&
            /--ttl <ms>/.test(storeDoc) && !/there is no CLI flag/.test(storeDoc),
            'TTL CLI docs drifted');

        const helpSrc = read('bin/help.js');
        const threatModel = read('docs/security/threat-model.md');
        report('help cards and docs do not advertise rejected flags or removed subcommands',
            !/vant run \[-p\|--prompt/.test(helpSrc) &&
            !/flags accepted, not wired/.test(helpSrc) &&
            !/vant start --distributed/.test(helpSrc) &&
            !/-p`\/`-m` in the usage line/.test(cliDoc) &&
            /vant validate --check/.test(threatModel) &&
            !/vant audit verify` grades/.test(threatModel),
            'stale run/distributed/audit-verify docs returned');
    }

    // 1e) Docs-wins wave 2 pins: surface check, imports, stream, examples, gates, security
    {
        const surfaceScript = path.join(__dirname, '..', 'scripts', 'check-surface-consistency.js');
        const surfaceRun = spawnSync(process.execPath, [surfaceScript], { encoding: 'utf8', timeout: 120000 });
        const surfaceOut = (surfaceRun.stdout || '') + (surfaceRun.stderr || '');
        report('surface checker accepts the documented CLI surface',
            surfaceRun.status === 0 && /all advertised claims resolve to reality/.test(surfaceOut),
            'surface checker failed');

        const refDir = path.join(__dirname, '..', 'docs', 'reference');
        const refText = fs.readdirSync(refDir).filter((f) => f.endsWith('.md'))
            .map((f) => read('docs/reference/' + f)).join('\n');
        report('reference pages import modules through the vant-os package',
            !/require\('vant\/lib\//.test(refText) && /require\('vant-os\/lib\//.test(refText) &&
            !/const Storage = require\('\.\/storage'\)/.test(refText) &&
            !/require\('\.\/(?:escrow|connectors\/pinecone)'\)/.test(refText),
            'reference package imports drifted');

        const stream = read('docs/reference/stream.md');
        report('stream reference defines the job id and uses the working state',
            /const job = await stream\.poll\('tasks'\);/.test(stream) && /if \(!job\)/.test(stream) &&
            /const id = job\.id;/.test(stream) && /\| `working` \|/.test(stream) &&
            !/\| `processing` \|/.test(stream),
            'stream reference example drifted');

        const rest = read('docs/reference/rest-api.md');
        report('REST reference states the rate-limit remaining header is always zero',
            /remaining is always `0` today/.test(rest) && !/static placeholder today/.test(rest),
            'rate-limit header wording drifted');

        const rag = read('docs/memory/rag.md');
        report('RAG tutorial defines its OpenAI client and runs from a checkout',
            /const OpenAI = require\('openai'\);/.test(rag) && /new OpenAI\(\)/.test(rag) &&
            /source checkout/.test(rag),
            'RAG tutorial example drifted');

        const clock = read('docs/operations/clock.md');
        const placed = clock.match(/(\d+) executed places across (\d+) modules/);
        const sites = clock.match(/\*\*(\d+) sites in (\d+) modules\.\*\*/);
        report('clock docs use one census number and lib require paths',
            placed && sites && placed[1] === sites[1] && placed[2] === sites[2] &&
            /require\('\.\/lib\/clock'\)/.test(clock) && /require\('\.\/lib\/clock-guard'\)/.test(clock) &&
            !/require\('\.\/clock/.test(clock),
            'clock census or require path drifted');

        const testing = read('docs/operations/testing.md');
        report('testing docs describe --stdio as a one-shot lane',
            /one-shot/.test(testing) && !/stdio mode for a single AI client/.test(testing),
            'stdio wording drifted');

        const cli = read('docs/reference/cli.md');
        const entropy = read('docs/reference/entropy.md');
        const sudo = read('docs/essential/sudo.md');
        report('capability gate docs describe advisory allow and typed refusal, not self-grant',
            /in-process/.test(cli) && !/self-grants write/i.test(cli) &&
            !/preview without changes \(self-grants/i.test(cli) &&
            !/self-grants with a printed notice/.test(entropy) && /CAPABILITY_NOT_ALLOWED/.test(entropy) &&
            !/Write capability required/.test(sudo) && /CAPABILITY_NOT_ALLOWED/.test(sudo),
            'capability gate wording drifted');

        const defaults = read('docs/security/defaults.md');
        const vafAt = defaults.indexOf('| `vaf.pathTraversal`');
        const clockAt = defaults.indexOf('| `clock.skewBudget`');
        const noteAt = defaults.indexOf('The VAF keys come from the config layer');
        const auditAt = defaults.indexOf('| `audit.archiveBytes`');
        report('secure defaults table is not split by the VAF prose note',
            vafAt > 0 && clockAt > vafAt && noteAt > auditAt && auditAt > clockAt &&
            !/The VAF keys/.test(defaults.slice(vafAt, clockAt)),
            'secure defaults table order drifted');

        const adr = read('docs/adr/0001-fail-closed-capability-gate.md');
        const dataFlow = read('docs/security/data-flow.md');
        const mcpTools = read('docs/reference/mcp-tools.md');
        report('docs do not advertise npx vant and point remote_call at /mcp/exec',
            !/npx vant/.test(adr) && /node bin\/vant\.js/.test(adr) &&
            /vant_remote_call/.test(dataFlow) && /\/mcp\/exec/.test(dataFlow) && !/\/rpc/.test(dataFlow) &&
            /`vant_remote_call` posts/.test(mcpTools) && /\/mcp\/exec/.test(mcpTools) && !/\/rpc/.test(mcpTools),
            'npx or remote_call docs claim drifted');
    }

    // 2) Negative control: fictional lib module must FAIL
    const badLib = stageFixture('docs/_truth-fixture-lib.md',
        '```javascript\nconst x = require(\'./lib/definitely-not-real\');\n```\n');
    {
        const { code, out } = runChecker();
        report('fictional lib module fails the gate',
            code === 1 && /definitely-not-real/.test(out), `exit=${code} ${out.slice(0, 160)}`);
    }
    fs.unlinkSync(badLib);

    // 3) Negative control: unroutable vant verb must FAIL
    const badVerb = stageFixture('docs/_truth-fixture-verb.md',
        '```bash\nvant fly-to-moon --fuel 100\n```\n');
    {
        const { code, out } = runChecker();
        report('unroutable vant verb fails the gate',
            code === 1 && /fly-to-moon/.test(out), `exit=${code} ${out.slice(0, 160)}`);
    }
    fs.unlinkSync(badVerb); fixtures.pop();

    // 3b) Negative control: an unrouted bin file is not a reachable command
    const unroutedBin = path.join(__dirname, '..', 'bin', 'truth-fixture-unrouted.js');
    fs.writeFileSync(unroutedBin, '// truthfulness fixture - not routed\n');
    const unroutedDoc = stageFixture('docs/_truth-fixture-unrouted.md',
        '```bash\nvant truth-fixture-unrouted --json\n```\n');
    {
        const { code, out } = runChecker();
        report('unrouted bin file named by docs fails the gate',
            code === 1 && /truth-fixture-unrouted/.test(out), `exit=${code} ${out.slice(0, 160)}`);
    }
    fs.unlinkSync(unroutedBin);
    dropFixture(unroutedDoc);

    // 4) Exemption comment honored on the NEXT line
    const exempt = stageFixture('docs/_truth-fixture-exempt.md',
        '<!-- TRUTHFULNESS-OK: deliberate demo -->\n```bash\nvant fly-to-moon --fuel 100\n```\n');
    {
        const { code, out } = runChecker();
        report('TRUTHFULNESS-OK exemption suppresses the next line',
            code === 0 && /PASS/.test(out), `exit=${code} ${out.slice(0, 160)}`);
    }
    dropFixture(exempt);

    console.log(`\n--- RESULTS ---\n\n  Passed:  ${passed}\n  Failed:  ${failed}\n`);
    process.exit(failed > 0 ? 1 : 0);
}

main();
