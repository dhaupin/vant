#!/usr/bin/env node
/**
 * Fiction-signature gate (pass 153).
 *
 * The wrong-claims that this project has actually caught in docs, help
 * text, and the lander — repeatedly — are now gates, not memories:
 *
 *   1. bare `npm install -g vant` — the vant npm package is an unrelated
 *                                 Vue UI library. Vant ships as `vant-os`,
 *                                 so the -os form is the real command.
 *   2. "max 4 agents"          — folklore with no enforcing code; the
 *                                 real quota is dynamic (_getMaxAgents,
 *                                 agents.maxAgents default 10)
 *   3. lib/framework.js        — deleted module still described as live
 *   4. lib/notifications.js    — never existed; phantom module
 *   5. VantRetryableError      — phantom error class (retryable is an
 *                                 option on VantError)
 *   6. vant.loadBrain(         — removed 0.8.6 alias for read()/loadCorpus()
 *   7. vant.use(               — phantom plugin loader (real surface: islands)
 *   8. 0.8.7                   — no such release exists (current: 0.8.6);
 *                                 caught twice — forward-dated feature
 *                                 claims and a CHANGELOG section with a
 *                                 "max 4" row hiding inside it
 *   9. (v0.9.0…) headers       — owner call (pass 155): EVERYTHING ships
 *                                 as 0.8.6; axolotl work lands early but
 *                                 is never branded 0.9.0. 84+ refs were
 *                                 converted; this guards the pattern.
 *  10. lib/providers           — phantom module (pass 160): never existed;
 *                                 3 surfaces referenced it incl. LIVE code
 *                                 (bin/stego.js upload require) — real
 *                                 registry is lib/remote.js
 *
 * SCOPE: every tracked text file EXCEPT the allow-list below. Allowed:
 *   - scripts/check-fiction-signatures.js (this file: the signatures)
 *   - labs/archives/**                    (point-in-time records by design)
 *   - labs/TASKS.md, labs/MEM.md,         (the crew ledger QUOTES fiction
 *     labs/tasks/log/**                    when it fixes it — quotes are
 *                                          the job, not a regression; the
 *                                          pass record moved into the task
 *                                          store's dated log, T1265)
 *   - CHANGELOG.md                        (historical release records)
 *   - package-lock.json / node_modules / .git (not prose)
 *
 * Add a signature here the moment a fiction is caught twice. Exit 1 on
 * any hit outside the allow-list.
 *
 * `--json` (vant#558) answers the one machine shape from scripts/gate-json.js,
 * gate id `fiction-signatures`. The human output is unchanged when the flag is
 * absent; a hit is one finding, with the signature's explanation as its message.
 */
const fs = require('fs');
const path = require('path');
const gateJson = require('./gate-json');

const ROOT = path.resolve(__dirname, '..');

// signature: [regex, human explanation]
const SIGNATURES = [
    [/npm\s+install\s+(-g|--global)\s+vant(?!-os\b)/i,
     'the bare vant npm package is an unrelated Vue UI library (Vant ships as vant-os: npm install -g vant-os, or clone + npm ci)'],
    [/max\s+4\s+agents|up\s+to\s+4\s+(concurrent\s+)?agents|4\s+agents\s+max|\(you\s+\+\s+3\s+coworkers\)|you\s+\+\s+3\s+workers/i,
     'the "max 4 agents" folklore — real quota is dynamic: agents.maxAgents, default 10 (lib/agents/core.js _getMaxAgents)'],
    [/lib\/framework\.js/i,
     'lib/framework.js was deleted — do not describe it as a live module'],
    [/lib\/notifications\.js|require\(['"]\.\/lib\/notifications/i,
     'lib/notifications.js never existed — real surfaces: Telegram bot, events, webhooks'],
    [/lib\/providers/i,
     'lib/providers never existed — the git-provider registry is lib/remote.js (getProvider/detectProvider)'],
    [/VantRetryableError/,
     'no VantRetryableError class — retryability is the retryable option on VantError'],
    [/vant\.loadBrain\s*\(|brain\.loadBrain\s*\(/,
     'brain.loadBrain() was removed in 0.8.6 — use brain.read() / brain.loadCorpus()'],
    [/vant\.use\s*\(|require\(['"]vant\/plugins/i,
     'no plugin loader — the extensibility surface is islands (docs/essential/islands)'],
    [/\b0\.8\.7\b/,
     'no 0.8.7 release exists — current is 0.8.6; never date features to 0.8.7'],
    [/\(v0\.9\.0(-axolotl|-exp)?\)|^version:\s*['"]?v?0\.9\.0(-axolotl)?/m,
     'nothing is 0.9.0 — owner call: everything ships as 0.8.6 (axolotl work included); use 0.8.6 in headers and frontmatter'],
];

// path is relative to ROOT; return true to skip the file
function allowListed(rel) {
    if (rel === 'scripts/check-fiction-signatures.js') return true;
    // (vant#558) tests/gate-json.test.js must CONTAIN one fiction (a broken
    // fixture page) to prove this gate answers --json with a structured
    // finding. Quoting a signature to grade the gate is the point, not a claim.
    if (rel === 'tests/gate-json.test.js') return true;
    if (/^scripts\/check-.*\.js$/.test(rel)) return true; // gates may quote signatures in their own checks/messages
    if (rel.startsWith('labs/archives/')) return true;
    // (pass 241) TASKS-ARCHIVE.md joins the archive exemption (same
    // reason as labs/archives/**): it IS the historical ledger half
    // (verbatim sessions) and quotes the fiction it fixed. Splitting
    // TASKS.md must not turn history into a red gate.
    if (rel === 'labs/TASKS.md' || rel === 'labs/MEM.md' || rel === 'labs/TASKS-ARCHIVE.md') return true;
    // (T1265) The pass record moved into the task store's dated log, which
    // carries the same quoted history TASKS.md carried.
    if (rel.startsWith('labs/tasks/log/')) return true;
    if (rel.startsWith('models/private/')) return true; // private brain learnings QUOTE fiction to debunk it
    if (rel.startsWith('.migration-fixture/')) return true; // gitignored pre-multi-brain test fixture, point-in-time by design
    if (rel === 'CHANGELOG.md') return true;
    if (rel === 'package-lock.json') return true;
    // (vant#538) The SBOM is GENERATED FROM the lockfile: it repeats every
    // name and version the lockfile holds, including the fictional ones. The
    // lockfile is exempt for exactly that reason, so its derivative is too -
    // regenerating it must not be the thing that turns this gate red.
    if (rel.startsWith('.github/sbom/')) return true;
    if (rel.startsWith('node_modules/') || rel.startsWith('.git/')) return true;
    // (pass 296) THROWAWAY COPY TREES: tests/tmp/ is the gitignored scratch
    // for external-tool QC installs — a snapshot COPY of this very repo.
    // Scanning a copy against the repo's own fiction ledger means the copy
    // drags the gate red with signatures the REAL tree no longer contains,
    // and it teaches no one anything about shipped docs. Same law for the
    // agent scratch dir (.agent_tmp). Their truth is the source tree's.
    if (rel.startsWith('tests/tmp/') || rel.startsWith('.agent_tmp/')) return true;
    return false;
}

// A line that DEBUNKS a signature ("There is no VantRetryableError",
// "lib/notifications.js does not exist", an Errata block) is doing the
// gate's job in prose - not a regression. Skip those lines.
const NEGATION = /there is no\b|does not exist|never existed|no built-in|removed in 0\.8\.6|was deleted|originally said|errata|folklore|no enforcing code|never fires/i;

// (vant#646) A DEPENDENCY's own version is a fact, not a claim about Vant. The
// NOTICE.md row `| modern-tar | 0.8.7 | MIT |` names a third-party package at
// the version the lockfile resolves; the bare 0.8.7 signature exists to catch
// Vant forward-dating its own features. Only that table-row shape is skipped,
// and only for the version signature - "ships in 0.8.7" still fails.
const DEP_VERSION_ROW = /^\|\s*[^|]+\|\s*v?\d+\.\d+\.\d+\s*\|/;

// text extensions worth scanning; anything else is binary/not prose
const TEXT_EXT = new Set(['.md', '.js', '.mjs', '.cjs', '.ts', '.html', '.json',
    '.yml', '.yaml', '.txt', '.ini', '.sh', '.css', '.rb']);

const hits = [];
const findings = [];
let scanned = 0;
(function walk(dir) {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = dir + '/' + f.name;
        const rel = path.relative(ROOT, p);
        if (f.isDirectory()) { walk(p); continue; }
        if (allowListed(rel)) continue;
        if (!TEXT_EXT.has(path.extname(f.name))) continue;
        let text;
        try { text = fs.readFileSync(p, 'utf8'); } catch (e) { continue; }
        scanned++;
        const lines = text.split('\n');
        for (const [re, why] of SIGNATURES) {
            let hitLine = -1;
            for (let i = 0; i < lines.length; i++) {
                if (re.test(lines[i])) { hitLine = i; break; }
            }
            if (hitLine === -1) continue;
            const line = lines[hitLine];
            // debunk check spans the hit line AND the one before it -
            // negations often wrap ("there is no X ... separate class")
            const context = (lines[hitLine - 1] || '') + '\n' + line;
            if (NEGATION.test(context)) continue; // debunk line, not a regression
            if (re.source === '\\b0\\.8\\.7\\b' && DEP_VERSION_ROW.test(line)) continue; // a dependency's version
            hits.push(`${rel}:${hitLine + 1}: "${line.trim().slice(0, 120)}" — ${why}`);
            findings.push(gateJson.finding('fiction-signature', rel, hitLine + 1,
                `${line.trim().slice(0, 120)} — ${why}`));
        }
    }
})(ROOT);

if (gateJson.wantsJson()) {
    const answer = gateJson.report('fiction-signatures', scanned, findings);
    gateJson.emit(answer);
    process.exit(gateJson.exitCode(answer));
}

if (hits.length) {
    console.error(`FICTION SIGNATURES: FAIL (${hits.length} hit${hits.length === 1 ? '' : 's'} in ${scanned} files)`);
    for (const h of hits) console.error('  ' + h);
    console.error('  (fix the text, or if the signature is stale, update the signature here AND the ledger)');
    process.exit(1);
}
console.log(`FICTION SIGNATURES: PASS (${scanned} files scanned, ${SIGNATURES.length} signatures)`);
