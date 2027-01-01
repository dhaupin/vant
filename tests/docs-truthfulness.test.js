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

        // Release-truth pass: the 0.8.6 release notes must match the measured
        // head, not the pre-fix measurements older pass sections recorded.
        {
            const changelog = read('CHANGELOG.md');
            report('release notes state the measured first boot and deliberate restore',
                /automatic first boot now lands \*\*6 files \/ 1 brain\*\*/.test(changelog) &&
                /992\/994 landed, 18 brains/.test(changelog) &&
                !/the boot stone restores \*\*1001 files across 19 brains\*\* into the user's project/.test(changelog) &&
                !/then `vant headless`[^.]*restores the shipped `models\/public\/vant\/boot\/\*\.svg` stone/.test(changelog),
                'fresh-install or restore numbers drifted');

            const transform = read('lib/transform.js');
            report('release notes and gather agree that stones chunk files over 100 KB',
                /MAX_GATHER_FILE_BYTES = 100000/.test(transform) &&
                /GATHER_CHUNK_BYTES = 48000/.test(transform) &&
                /content\.length > MAX_GATHER_FILE_BYTES/.test(transform) &&
                /_chunkContent\(content, GATHER_CHUNK_BYTES\)/.test(transform) &&
                /chunks files over 100 KB instead of clipping them/.test(changelog) &&
                !/`lib\/transform\.js` caps a gathered body at 100000 bytes and still ships the file/.test(changelog) &&
                !/100 000-byte truncated `\.guests\.json`/.test(changelog),
                'stone chunk wording drifted');

            report('release notes do not advertise a nonexistent --raw CLI flag',
                /no CLI `--raw` flag/.test(changelog) &&
                !/`--raw` is the explicit opt-out/.test(changelog),
                '--raw CLI flag claim returned');
        }

        // First-contact follow-ups: packed dashboard, upgrade init step, and the
        // no-seed start sentence pinned to tests/upgrade-import-survives-start.test.js.
        const setupDoc = read('docs/getting-started/setup.md');
        const migrationDoc = read('docs/getting-started/migration.md');
        const upgradeStartTest = read('tests/upgrade-import-survives-start.test.js');
        report('dashboard docs say a packed install can run the dashboard source',
            setupDoc.includes('A packed install has no built dashboard copy and no `vant` command for it, but it carries the `web/dashboard` source files, so from the project that installed it you can run `npm ci` and `npm run dev` in `node_modules/vant-os/web/dashboard` and open `http://localhost:5173/`.'),
            'packed-install dashboard paragraph drifted');
        const dashboardInstallDocs = [
            read('docs/getting-started/quick-start.md'),
            setupDoc,
            read('docs/dashboard/hobbyist.md'),
            read('docs/runtime/mcp.md'),
        ].join('\n');
        report('dashboard install docs point VANT_MCP_SERVE_WEB at node_modules/vant-os/web/dashboard',
            dashboardInstallDocs.includes('VANT_MCP_SERVE_WEB=node_modules/vant-os/web/dashboard') &&
            !/VANT_MCP_SERVE_WEB\s*=\s*["']?(?:\.\/)?web\/dashboard/.test(dashboardInstallDocs),
            'dashboard serve path drifted from node_modules/vant-os/web/dashboard');
        report('upgrade docs add vant init and pin no-seed start to the upgrade test',
            migrationDoc.includes('vant init                           # writes config.ini, .env, .gitignore and the operator grant') &&
            migrationDoc.includes('`vant init` writes `config.ini`, a `0600` `.env` with generated `VANT_TOKEN_SECRET`, `VANT_STORAGE_KEY` and `VANT_AUDIT_HEAD_SECRET` keys, `.gitignore` and the operator grant, leaves the existing plaintext encryption posture unchanged, and gives `vant doctor` the secret files it checks for.') &&
            migrationDoc.includes('When a brain already has content on either the public or private side, `vant start` does not seed a starter brain over it and names the side that holds the content.') &&
            /no starter brain is seeded over the imported one/.test(upgradeStartTest) &&
            upgradeStartTest.includes('already has content') &&
            upgradeStartTest.includes('start SEEDED over an imported brain') &&
            /a flat brain below the importer threshold is not seeded over/.test(upgradeStartTest),
            'upgrade init or no-seed wording drifted from tests/upgrade-import-survives-start.test.js');

        // Browser-direct lane: docs name the real CORS knob and the exact-origin
        // rule pinned by tests/mcp-door-cors-browser-lane.test.js.
        const dashConnectDoc = read('docs/dashboard/runbook-connect.md');
        const dashHobbyDoc = read('docs/dashboard/hobbyist.md');
        const dashConfigDoc = read('docs/reference/config.md');
        const configSrc = read('lib/config.js');
        const mcpSrc = read('lib/mcp.js');
        const corsTest = read('tests/mcp-door-cors-browser-lane.test.js');
        const exampleIni = read('config.example.ini');
        const doorProbeSrc = read('web/dashboard/src/modules/settings/door-probe.ts');
        const settingsSrc = read('web/dashboard/src/modules/settings/index.tsx');
        const browserConfig = require('../lib/config');
        const envCount = browserConfig.envRegistry().length;
        report('browser-direct docs name VANT_MCP_CORS_ORIGINS and its exact-origin rule',
            dashConnectDoc.includes('exact origins listed in `VANT_MCP_CORS_ORIGINS`, comma-separated; an unset or empty list means no browser origin may call the door') &&
            dashConnectDoc.includes('Set it on the pod host before starting `vant mcp` or `vant headless`') &&
            dashConnectDoc.includes('A listed origin gets a `204` preflight with `Access-Control-Allow-Origin`') &&
            dashConnectDoc.includes('any other origin gets `403 PERMISSION_DENIED` with a hint naming `VANT_MCP_CORS_ORIGINS`') &&
            dashConnectDoc.includes('an `OPTIONS` request with no `Origin` gets `405` with `Allow: GET, POST`') &&
            dashConnectDoc.includes('`mcp.requireKey` and the guest ledger still gate `/mcp/exec` and `/mcp/events`') &&
            dashConnectDoc.includes('the copy says the pod answered but does not allow this site and names `VANT_MCP_CORS_ORIGINS`') &&
            dashHobbyDoc.includes("set `VANT_MCP_CORS_ORIGINS` on the pod host to this dashboard's exact origin") &&
            dashHobbyDoc.includes('comma-separated for more than one origin; unset or empty means no browser origin may call the door') &&
            dashHobbyDoc.includes('export VANT_MCP_CORS_ORIGINS=http://localhost:5173') &&
            dashConfigDoc.includes('| `VANT_MCP_CORS_ORIGINS` | No | Comma-separated exact origins allowed to call the pod door from a browser; unset or empty means no browser origin may call the door.') &&
            dashConfigDoc.includes('vant config set mcp.corsOrigins <origin>') &&
            ![dashConnectDoc, dashHobbyDoc, dashConfigDoc].some((doc) => /pod's allowed origins|pod allowed origins|allowed sites/i.test(doc)) &&
            configSrc.includes('VANT_MCP_CORS_ORIGINS') &&
            configSrc.includes('mcp.corsOrigins') &&
            typeof browserConfig.mcpCorsOrigins === 'function' &&
            mcpSrc.includes('VANT_MCP_CORS_ORIGINS') &&
            mcpSrc.includes('Access-Control-Allow-Origin') &&
            exampleIni.includes('VANT_MCP_CORS_ORIGINS=') &&
            corsTest.includes('D1 an allow-listed origin gets a real preflight (204 + ACAO), not 404 not-found') &&
            corsTest.includes('D5 the matcher tolerates case and a trailing slash, and echoes the origin the caller sent') &&
            corsTest.includes('D6 a non-listed origin gets a typed refusal that NAMES the knob (never a 404, never an ACAO)') &&
            corsTest.includes('D8 an origin-less OPTIONS answers 405 + Allow (the route is known; the method is not served)') &&
            corsTest.includes('D9 with no allow-list, a browser preflight gets a typed 403 and no ACAO (default unchanged)') &&
            /assert\.match\(body\.hint, \/VANT_MCP_CORS_ORIGINS\//.test(corsTest) &&
            doorProbeSrc.includes('VANT_MCP_CORS_ORIGINS') &&
            !/allowed sites/i.test(doorProbeSrc) &&
            settingsSrc.includes('VANT_MCP_CORS_ORIGINS') &&
            settingsSrc.includes('cannot read its actions list') &&
            envCount === 96 &&
            dashConfigDoc.includes('`ENV_REGISTRY`: ' + envCount + ' general runtime env vars'),
            'browser-direct CORS docs drifted from lib/config.js, lib/mcp.js, or the CORS tests');

        // Public status page: docs match PUBLIC_PAGES and its P4 test.
        const publicPagesSrc = read('web/dashboard/src/frame/public-pages.ts');
        const publicPagesTest = read('web/dashboard/test/public-pages.test.ts');
        report('public /status docs match the public-page allowlist',
            publicPagesSrc.includes('["/terms", "/privacy", "/status"]') &&
            publicPagesTest.includes('P4: /status is public') &&
            dashConnectDoc.includes('Only `/onboarding`, `/terms`, `/privacy`, `/status`, and the 404 and error pages are readable without a session.') &&
            read('docs/dashboard/index.md').includes('Public pages include Terms, Privacy, Status, and the 404 and error pages.') &&
            read('docs/reference/dashboard.md').includes('Public pages include Terms, Privacy, Status, and the 404 and error pages.') &&
            read('docs/dashboard/modules.md').includes('the page is public and opens signed out') &&
            read('docs/dashboard/enterprise.md').includes('The `/status` page is public, works signed out') &&
            read('docs/getting-started/setup.md').includes('The onboarding, Terms, Privacy, Status, and the 404 and error pages work signed out too.'),
            'public /status docs drifted from web/dashboard/src/frame/public-pages.ts');

        // Last prose sweep: the CORS knob, the signed-out route list, and the
        // re-pointed file:line citations all name the current tree.
        const threatModelDoc = read('docs/security/threat-model.md');
        const environmentDoc = read('docs/security/environment.md');
        const dashboardRefDoc = read('docs/reference/dashboard.md');
        const modulesDoc = read('docs/dashboard/modules.md');
        const boundariesDoc = read('docs/security/boundaries.md');
        const timeoutDoc = read('docs/operations/timeout-budget.md');
        const workflowDoc = read('docs/security/workflow-injection.md');
        report('last prose sweep names the MCP CORS knob and the four signed-out routes',
            threatModelDoc.includes('CORS is opt-in per origin (`VANT_WEBHOOK_CORS_ORIGINS`, `VANT_SERVER_CORS_ORIGINS`, `VANT_MCP_CORS_ORIGINS`); a wildcard is refused by review and tests.') &&
            environmentDoc.includes('| `VANT_MCP_CORS_ORIGINS` | Comma-separated exact origins allowed to call the pod door from a browser; unset or empty means no browser origin may call the door |') &&
            dashboardRefDoc.includes('Only `/onboarding`, `/terms`, `/privacy`, and `/status` render their own page signed out; every other module route answers with the signed-out lander.') &&
            modulesDoc.includes('Seat: the page is public and opens signed out; every seat and signed-out visitor sees the four live checks. The coverage card and safety scan need an operator seat.') &&
            dashConfigDoc.includes('| `VANT_MCP_CORS_ORIGINS` | No | Comma-separated exact origins allowed to call the pod door from a browser; unset or empty means no browser origin may call the door.') &&
            dashConfigDoc.includes('vant config set mcp.corsOrigins <origin>') &&
            boundariesDoc.includes('| Guest to tool surface | in-process, after door auth | a role, a tool and a payload | Per-guest tool allow-list, write budget and response cap | `lib/guests.js:868`, `lib/guests.js:1199`, `lib/guests.js:1235` |') &&
            threatModelDoc.includes('the current line is `lib/mcp.js:7313`.'),
            'last prose sweep sentence or citation drifted');

        const lineOf = (file, n) => (fs.readFileSync(path.join(__dirname, '..', file), 'utf8').split('\n')[n - 1] || '');
        const citeChecks = [
            ['docs/security/boundaries.md', '`lib/vaf.js:1200`', 'lib/vaf.js', 1200, /function check\(/],
            ['docs/security/boundaries.md', '`lib/server.js:1162`', 'lib/server.js', 1162, /validateAttempt\(presented, clientIp\)/],
            ['docs/security/boundaries.md', '`lib/mcp.js:8244`', 'lib/mcp.js', 8244, /transportAuthPosture\(\)\.required/],
            ['docs/security/boundaries.md', '`lib/guests.js:868`', 'lib/guests.js', 868, /allowedTools\.includes\(tool\)/],
            ['docs/security/boundaries.md', '`lib/guests.js:1199`', 'lib/guests.js', 1199, /function checkWriteBudget\(/],
            ['docs/security/boundaries.md', '`lib/guests.js:1235`', 'lib/guests.js', 1235, /function capResponse\(/],
            ['docs/security/boundaries.md', '`lib/storage/file.js:360`', 'lib/storage/file.js', 360, /if \(vaf\?\.checkPathTraversal\)/],
            ['docs/security/boundaries.md', '`lib/webhooks.js:639`', 'lib/webhooks.js', 639, /function verifySignature\(/],
            ['docs/security/boundaries.md', '`lib/api.js:1395`', 'lib/api.js', 1395, /function relayEnvelope\(/],
            ['docs/security/threat-model.md', '`bin/vant.js:80`', 'bin/vant.js', 80, /const COMMANDS = \{/],
            ['docs/security/threat-model.md', '`lib/mcp.js:7313`', 'lib/mcp.js', 7313, /async function _executeTool\(/],
            ['docs/security/threat-model.md', '`lib/server.js:1104`', 'lib/server.js', 1104, /credentialRequired && !doorAuth\.isPublicPath/],
            ['docs/security/threat-model.md', '`lib/webhooks.js:639`', 'lib/webhooks.js', 639, /function verifySignature\(/],
            ['docs/security/threat-model.md', '`lib/brain.js:4745`', 'lib/brain.js', 4745, /async function write\(/],
            ['docs/security/threat-model.md', '`lib/storage/file.js:534`', 'lib/storage/file.js', 534, /_assertAgentScope\(fullPath, op\)/],
            ['docs/security/threat-model.md', '`lib/traveler.js:411`', 'lib/traveler.js', 411, /function contentAddress\(/],
            ['docs/security/threat-model.md', '`lib/api.js:1962`', 'lib/api.js', 1962, /async function relaySend\(/],
            ['docs/security/threat-model.md', '`lib/encrypt.js:458`', 'lib/encrypt.js', 458, /static verifyToken\(/],
            ['docs/security/threat-model.md', '`lib/transform.js:2786`', 'lib/transform.js', 2786, /async function restore\(/],
            ['docs/security/threat-model.md', '`lib/search.js:673`', 'lib/search.js', 673, /async function queryBrain\(/],
            ['docs/security/threat-model.md', '`lib/config.js:1275`', 'lib/config.js', 1275, /function tokenSecret\(/],
            ['docs/security/threat-model.md', '`lib/vaf.js:1200`', 'lib/vaf.js', 1200, /function check\(/],
            ['docs/security/threat-model.md', '`lib/vaf.js:604`', 'lib/vaf.js', 604, /function checkPathTraversal\(/],
            ['docs/security/threat-model.md', '`lib/api.js:1403`', 'lib/api.js', 1403, /function relayOpenEnvelope\(/],
            ['docs/security/model-output-law.md', '`lib/mcp.js:7347`', 'lib/mcp.js', 7347, /assertArguments\(name, params, tool\.inputSchema\)/],
            ['docs/security/model-output-law.md', '`lib/vaf.js:604`', 'lib/vaf.js', 604, /function checkPathTraversal\(/],
            ['docs/security/crypto-export.md', '`lib/webhooks.js:641`', 'lib/webhooks.js', 641, /Encrypt\.hmacVerify\(payload, secret, signature\)/],
            ['docs/security/crypto-export.md', '`lib/audit.js:805`', 'lib/audit.js', 805, /hmacSign\(JSON\.stringify\(payload\), secret\)/],
            ['docs/operations/timeout-budget.md', '`lib/remote.js:320`', 'lib/remote.js', 320, /timeout: timeoutMs/],
            ['docs/security/workflow-injection.md', '`.github/workflows/test.yml:978`', '.github/workflows/test.yml', 978, /git fetch --depth=1 origin "\$\{\{ github\.base_ref \}\}"/],
        ];
        report('last prose sweep re-points stale citations to the current tree',
            citeChecks.every(([doc, cite, file, line, re]) => read(doc).includes(cite) && re.test(lineOf(file, line))),
            'stale citation or wrong target line');

        const timeoutScan = require('../scripts/scan-timeouts').scan(path.join(__dirname, '..'));
        const workflowScan = require('../scripts/workflow-injection-audit').scan(path.join(__dirname, '..'));
        report('last prose sweep measured counts match the timeout and workflow scans',
            timeoutDoc.includes('| numeric timeout sites in `lib/` | **' + timeoutScan.seen + '** |') &&
            timeoutDoc.includes('## Why ' + (timeoutScan.seen - 1) + ' of ' + timeoutScan.seen + ' sites are not judged') &&
            timeoutDoc.includes('The scan prints the honest denominator (`1 of ' + timeoutScan.seen + '`)') &&
            timeoutDoc.includes('**`lib/remote.js:320`** passes `timeout: timeoutMs` to `network.fetch` inside a `Promise.race` whose arm is `setTimeout(..., timeoutMs)`.') &&
            workflowDoc.includes('The current scan reads ' + workflowScan.workflows + ' workflows and ' + workflowScan.runBlocks + ' `run:` blocks. Six expressions sit inside a `run:` block:') &&
            workflowDoc.includes('| `.github/workflows/test.yml:' + workflowScan.review[0].line + '` | `${{ github.base_ref }}` | review |') &&
            workflowDoc.includes('| `.github/workflows/test.yml:708`, `754`, `828`, `925`, `1174` | `${{ matrix.shard }}` | safe, the matrix is literal |') &&
            [708, 754, 828, 925, 1174].every((n) => /matrix\.shard/.test(lineOf('.github/workflows/test.yml', n))) &&
            /github\.base_ref/.test(lineOf('.github/workflows/test.yml', workflowScan.review[0].line)),
            'measured timeout or workflow-injection counts drifted');

        // Signed-out page copy: the lander and docs name the same public page
        // set that PUBLIC_PAGES and the lander test pin.
        const landerSrc = read('web/dashboard/src/frame/Lander.tsx');
        const landerTest = read('web/dashboard/test/lander.test.tsx');
        report('signed-out page copy matches the public-page set',
            landerSrc.includes('Terms, Privacy, Status, and the 404 and error pages') &&
            !/the legal pages/.test(landerSrc) &&
            landerTest.includes('When signed out, you can read this page, the Connect page, Terms, Privacy, Status, and the 404 and error pages, plus any text you add in settings.') &&
            dashConnectDoc.includes('Only `/onboarding`, `/terms`, `/privacy`, `/status`, and the 404 and error pages are readable without a session.') &&
            read('docs/getting-started/setup.md').includes('The onboarding, Terms, Privacy, Status, and the 404 and error pages work signed out too.'),
            'signed-out page copy drifted from web/dashboard/src/frame/public-pages.ts and Lander.tsx');

        // Dashboard Node range: the shipped root package.json carries the
        // engines range; web/dashboard/package.json has no engines field.
        const rootPackage = JSON.parse(read('package.json'));
        const dashboardPackage = JSON.parse(read('web/dashboard/package.json'));
        const shippedNodeRange = rootPackage.engines && rootPackage.engines.node;
        const dashboardNodeRange = dashboardPackage.engines && dashboardPackage.engines.node;
        report('dashboard Node docs match the shipped engines range',
            shippedNodeRange === '>=20.19.0 <27.0.0' &&
            (!dashboardNodeRange || dashboardNodeRange === shippedNodeRange) &&
            dashHobbyDoc.includes('Node 20.19 or newer, below 27 (`engines.node` is `' + shippedNodeRange + '`)') &&
            read('docs/getting-started/setup.md').includes('use Node 20.19 or newer, below 27 (`engines.node` is `' + shippedNodeRange + '`)') &&
            read('docs/dashboard/enterprise.md').includes('20.19 or newer, below 27 (`engines.node` is `' + shippedNodeRange + '`)') &&
            !/dashboard build uses Node 22/.test(dashHobbyDoc) &&
            !/use Node 22 and run these commands inside `web\/dashboard`/.test(read('docs/getting-started/setup.md')),
            'dashboard Node docs drifted from package.json engines.node or web/dashboard/package.json');

        // Static-only no-API notices: docs match signin-failure.ts, status/model.ts,
        // and their tests.
        const signinSrc = read('web/dashboard/src/frame/signin-failure.ts');
        const signinTest = read('web/dashboard/test/signin-failure.test.ts');
        const statusModelSrc = read('web/dashboard/src/modules/status/model.ts');
        const statusNoApiTest = read('web/dashboard/test/status-no-api-cards.test.ts');
        report('no-API sign-in and status docs match the shipped failure copy',
            signinSrc.includes('const MISSING_API_STATUSES = new Set([404, 405, 501]);') &&
            signinSrc.includes('This site has no sign-in service deployed') &&
            signinSrc.includes('NO_API_NOTICE') &&
            statusModelSrc.includes('const NO_API_STATUSES = new Set([404, 405, 501]);') &&
            statusModelSrc.includes('This site is serving the dashboard without its API, so this check cannot run here') &&
            signinTest.includes('no sign-in service deployed') &&
            signinTest.includes('shouldShowNoApiNotice({ status: 405, contentType: "" })') &&
            statusNoApiTest.includes('for (const status of [404, 405, 501])') &&
            dashConnectDoc.includes('the panel shows a standing notice that this site is serving the dashboard without its API and points to the pod token option') &&
            read('docs/dashboard/runbook-auth.md').includes('the sign-in panel shows a standing notice that the site is serving the dashboard without its API and points to the pod token option') &&
            read('docs/dashboard/enterprise.md').includes('the sign-in panel shows the standing no-API notice and points to the pod token option') &&
            read('docs/dashboard/modules.md').includes('a red row says the site has no API instead of blaming the pod'),
            'no-API sign-in or status docs drifted from web/dashboard/src and its tests');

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
