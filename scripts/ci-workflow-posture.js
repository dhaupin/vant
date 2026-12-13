#!/usr/bin/env node
/**
 * CI workflow posture (vant#680, #681, #682) - `node scripts/ci-workflow-posture.js`
 *
 * Three CI/CD surfaces that used to be prose. Each one is a way a workflow
 * hands something valuable to code the repository did not write:
 *
 *   #680 pull_request_target and workflow_dispatch inputs
 *        `pull_request_target` runs with the BASE repository's secrets and a
 *        write token. Its whole reason to exist is the combination that makes
 *        it dangerous: a stranger's PR text reaches a job that holds the
 *        repository's credentials. `workflow_dispatch` inputs are typed by the
 *        workflow author, and a free-form one interpolated into `run:` is the
 *        same injection class as a PR title.
 *   #681 dependabot base drift and an unseparated security lane
 *        Dependabot computes every PR against its configured base. A base that
 *        is not the development branch produces PRs against a tree nobody
 *        merges, and a security update queued behind feature updates breaks
 *        the published fix target.
 *   #682 secrets reach more jobs than need them
 *        Every job that can read a secret is a place one compromised action
 *        steals it. The census here is the inventory the issue asks for, and
 *        the inventory table in .github/SECURITY.md is graded, not trusted.
 *
 * WHAT THIS GATE REFUSES
 *   PRT-FORBIDDEN            a `pull_request_target` trigger. The one allowed
 *                            shape (a labeler, say) must say so with a
 *                            `# ci-posture: allow-pull_request_target` comment,
 *                            check out `github.event.pull_request.base.sha` in
 *                            EVERY checkout step, and never read the PR head.
 *   DISPATCH-NO-RUN-INPUT    `${{ inputs.* }}` inside a `run:` block. The safe
 *                            route is `env:` then a quoted use, exactly like
 *                            the PR-context rule (vant#673).
 *   DISPATCH-TYPED           a dispatch input with no `type:`, or a free-form
 *                            (`string`) input with no validation. A constrained
 *                            `choice`/`boolean` cannot inject; a string needs
 *                            `# ci-posture: validate <name>` plus a step whose
 *                            name says it validates.
 *   DEP-BASE                 a dependabot update whose base is not `axolotl`
 *                            (AGENTS.md: the dev branch, where a merge never
 *                            touches `staging`). `staging` is the promotion
 *                            lane the ff-only mirror fast-forwards FROM main,
 *                            so a dependabot merge there moves staging ahead
 *                            of main and the mirror refuses the push (vant#715).
 *                            `main` lags the dev branch by design, so a bump
 *                            computed against it arrives stale (#413-#421).
 *   DEP-SECURITY-GROUP       an update with no `applies-to: security-updates`
 *                            group, so a security bump shares a queue with
 *                            feature bumps.
 *   DEP-LIMIT                an update with no `open-pull-requests-limit`, or
 *                            one above 10.
 *   SECRET-INVENTORY         a `secrets.X` reference with no row in the
 *                            inventory table, or a row with no reference.
 *   SECRET-RELEASE-ONLY      a publish secret (DOCKERHUB_*, NPM_*, ...) read
 *                            outside a release-class workflow, or in more than
 *                            one job of it.
 *   RELEASE-ENVIRONMENT      a release-class job that reads a publish secret
 *                            without declaring `environment:` - the approval
 *                            gate is the environment's protection rule.
 *   ENV-APPROVAL-DOCUMENTED  the inventory section not naming the environment
 *                            and its required reviewers (the settings half is
 *                            owner-side; the doc is where it is promised).
 *
 * The parse is line-based on purpose: this gate has to run before anything is
 * installed, and a YAML library would be a dependency a workflow file could
 * exploit. It reads only the shapes GitHub honours (top-level `on:`, the
 * `workflow_dispatch` input list, `jobs:`, each job's `environment:` and the
 * `run:` blocks).
 *
 * Usage: node scripts/ci-workflow-posture.js [--json]
 *          [--workflows DIR] [--dependabot FILE] [--inventory FILE] [--help]
 * Exit: 0 clean, 1 a finding, 2 usage or IO.
 *
 * Pins: tests/ci-workflow-posture.test.js
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

/** AGENTS.md's branch flow: work lands on the dev branch, promotion carries it. */
const FLOW_BASE = 'axolotl';
const RELEASE_CLASS = /^(release|publish|docker)\.ya?ml$/i;
const PUBLISH_SECRET = /^(DOCKERHUB_|NPM_|NODE_AUTH_TOKEN|GH_RELEASE_)/;
const INPUT_TYPES = ['choice', 'boolean', 'environment', 'string'];
const BASE_SHA = 'github.event.pull_request.base.sha';
const PRT_ALLOW = /#\s*ci-posture:\s*allow-pull_request_target\b/;
const VALIDATE_MARK = (name) => new RegExp('#\\s*ci-posture:\\s*validate\\s+' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b');
const INVENTORY_OPEN = '<!-- ci-secrets -->';
const INVENTORY_CLOSE = '<!-- /ci-secrets -->';

function usage() {
    return [
        'Usage: node scripts/ci-workflow-posture.js [options]',
        '',
        '  --json               machine-readable report',
        '  --workflows DIR      scan another workflows directory',
        '  --dependabot FILE    another dependabot.yml',
        '  --inventory FILE     another policy doc (default .github/SECURITY.md)',
        '  --help               this text',
        '',
        'Exit: 0 clean, 1 a finding (named by rule and file:line), 2 usage or IO.'
    ].join('\n');
}

function parseArgs(argv) {
    const opts = {
        json: false,
        help: false,
        workflows: path.join(ROOT, '.github', 'workflows'),
        dependabot: path.join(ROOT, '.github', 'dependabot.yml'),
        inventory: path.join(ROOT, '.github', 'SECURITY.md')
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--json') opts.json = true;
        else if (a === '--help' || a === '-h') opts.help = true;
        else if (a === '--workflows' || a === '--dependabot' || a === '--inventory') {
            const next = argv[i + 1];
            if (!next) return { error: a + ' needs a path' };
            opts[a.slice(2)] = path.resolve(next);
            i++;
        } else return { error: 'unknown argument: ' + a };
    }
    return opts;
}

// ---------------------------------------------------------------- reading ---

function readText(file) {
    try { return fs.readFileSync(file, 'utf8'); } catch (e) { return null; }
}

function linesOf(text) { return String(text).split('\n'); }

/** Indentation width of a line (spaces; a tab counts as 8, which YAML forbids). */
function indentOf(line) {
    const m = /^[ \t]*/.exec(line)[0];
    let n = 0;
    for (const ch of m) n += ch === '\t' ? 8 : 1;
    return n;
}

/** A line whose trimmed form starts with `#` carries no configuration. */
function isComment(line) { return /^\s*#/.test(line); }

/**
 * The child lines of the block that starts at `start` (whose own indent is
 * `base`): every following line indented deeper, blank lines kept, the first
 * line indented at or above `base` ends it.
 */
function blockAfter(lines, start, base) {
    const out = [];
    for (let i = start + 1; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) { out.push(line); continue; }
        if (indentOf(line) <= base) break;
        out.push(line);
    }
    return out;
}

/** The smallest indent among the non-blank, non-comment lines of a block. */
function childIndent(block) {
    let min = Infinity;
    for (const line of block) {
        if (!line.trim() || isComment(line)) continue;
        min = Math.min(min, indentOf(line));
    }
    return min;
}

// ---------------------------------------------------------------- triggers ---

/**
 * The `on:` triggers of a workflow. Reads the inline list form and the block
 * form; only keys at the FIRST child indent are triggers, so `branches:` under
 * `push:` is not read as one.
 * @returns {string[]}
 */
function triggersOf(text) {
    const lines = linesOf(text);
    for (let i = 0; i < lines.length; i++) {
        const m = /^on:\s*(.*)$/.exec(lines[i]);
        if (!m) continue;
        const inline = m[1].trim();
        if (inline) {
            const clean = inline.replace(/^\[/, '').replace(/\]$/, '').replace(/['"]/g, '');
            return clean.split(',').map((p) => p.trim().split(':')[0].trim()).filter(Boolean);
        }
        const block = blockAfter(lines, i, 0);
        const at = childIndent(block);
        const out = [];
        for (const line of block) {
            if (!line.trim() || isComment(line) || indentOf(line) !== at) continue;
            const key = /^\s*-?\s*([A-Za-z_][\w-]*):/.exec(line);
            if (key) out.push(key[1]);
        }
        return out;
    }
    return [];
}

// --------------------------------------------------- workflow_dispatch inputs ---

/**
 * The `workflow_dispatch` inputs and their declared type.
 * @returns {Array<{name:string, type:string|null, line:number}>}
 */
function dispatchInputs(text) {
    const lines = linesOf(text);
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        const m = /^(\s*)workflow_dispatch:\s*$/.exec(lines[i]);
        if (!m) continue;
        const wfBlock = blockAfter(lines, i, m[1].length);
        const wfBase = childIndent(wfBlock);
        let inputsAt = -1;
        for (let k = 0; k < wfBlock.length; k++) {
            if (!wfBlock[k].trim() || isComment(wfBlock[k])) continue;
            if (indentOf(wfBlock[k]) === wfBase && /^\s*inputs:\s*$/.test(wfBlock[k])) { inputsAt = k; break; }
        }
        if (inputsAt === -1) return out;
        const inputsBlock = blockAfter(wfBlock, inputsAt, wfBase);
        const nameAt = childIndent(inputsBlock);
        for (let k = 0; k < inputsBlock.length; k++) {
            const line = inputsBlock[k];
            if (!line.trim() || isComment(line) || indentOf(line) !== nameAt) continue;
            const nm = /^\s*([A-Za-z_][\w-]*):\s*$/.exec(line);
            if (!nm) continue;
            const body = blockAfter(inputsBlock, k, nameAt);
            let type = null;
            for (const b of body) {
                const tm = /^\s*type:\s*['"]?([A-Za-z]+)['"]?\s*$/.exec(b);
                if (tm) { type = tm[1].toLowerCase(); break; }
            }
            // The finding points at the input's own line, not the trigger's.
            let lineNo = i + 1;
            const inputLine = new RegExp('^\\s+' + nm[1] + ':\\s*$');
            for (let q = i + 1; q < lines.length; q++) {
                if (inputLine.test(lines[q])) { lineNo = q + 1; break; }
            }
            out.push({ name: nm[1], type, line: lineNo });
        }
        return out;
    }
    return out;
}

// ---------------------------------------------------------------- run blocks ---

/** Every `run:` block with the line it starts on and the lines it carries. */
function runBlocks(lines) {
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        const m = /^(\s*)(?:-\s*)?run:\s*(.*)$/.exec(lines[i]);
        if (!m) continue;
        const rest = m[2];
        // An inline command is its own one-line block (`run: npm ci`); a
        // block scalar marker (`|`, `>`, `>-`) carries the body below it.
        if (rest && !/^[|>][-+0-9]*\s*$/.test(rest)) {
            out.push({ line: i + 1, text: rest });
            continue;
        }
        const base = indentOf(lines[i]);
        const body = blockAfter(lines, i, base);
        if (!body.length) continue;
        out.push({ line: i + 1, text: body.join('\n') });
    }
    return out;
}

// ---------------------------------------------------------------- jobs ---

/**
 * Each job of a workflow: its name, the line it starts on, and its block.
 * @returns {Array<{name:string, line:number, text:string}>}
 */
function jobBlocks(lines) {
    let start = -1;
    for (let i = 0; i < lines.length; i++) {
        if (/^jobs:\s*$/.test(lines[i])) { start = i; break; }
    }
    if (start === -1) return [];
    const region = [];
    for (let i = start + 1; i < lines.length; i++) {
        const line = lines[i];
        if (line.trim() && indentOf(line) === 0 && !isComment(line)) break;
        region.push(line);
    }
    const jobs = [];
    for (let i = 0; i < region.length; i++) {
        const m = /^ {2}([A-Za-z_][\w-]*):\s*$/.exec(region[i]);
        if (!m) continue;
        const body = blockAfter(region, i, 2);
        jobs.push({ name: m[1], line: start + 2 + i, text: [region[i]].concat(body).join('\n') });
    }
    return jobs;
}

/** The number of lines a job's block covers, so nested jobs are not re-read. */
function stripComments(text) {
    return linesOf(text).filter((l) => !isComment(l)).join('\n');
}

/** Every `secrets.NAME` in a job block, as a unique sorted list. */
function secretsIn(jobText) {
    const out = [];
    const re = /secrets\.([A-Za-z_][A-Za-z0-9_]*)/g;
    const text = stripComments(jobText);
    let m;
    while ((m = re.exec(text))) if (out.indexOf(m[1]) === -1) out.push(m[1]);
    return out;
}

/** Whether a job declares `environment:` (a name or a shape). */
function environmentOf(jobText) {
    for (const line of linesOf(jobText)) {
        const m = /^\s{4}environment:\s*(.*)$/.exec(line);
        if (!m) continue;
        const value = m[1].trim();
        if (!value) return { declared: true, name: null };
        const named = /^['"]?([A-Za-z0-9_.-]+)['"]?\s*$/.exec(value);
        return { declared: true, name: named ? named[1] : null };
    }
    return { declared: false, name: null };
}

// ---------------------------------------------------------------- inventory ---

/**
 * The secret inventory table between the markers in the policy doc.
 * Columns: workflow | job | secret | why.
 * @returns {Array<{workflow:string, job:string, secret:string}>}
 */
function inventoryRows(text) {
    if (!text) return [];
    const lines = linesOf(text);
    const open = lines.findIndex((l) => l.trim() === INVENTORY_OPEN);
    const close = lines.findIndex((l) => l.trim() === INVENTORY_CLOSE);
    if (open === -1 || close === -1 || close <= open) return [];
    const rows = [];
    for (let i = open + 1; i < close; i++) {
        const line = lines[i].trim();
        if (!line.startsWith('|')) continue;
        const cells = line.split('|').slice(1, -1).map((c) => c.trim());
        if (cells.length < 3) continue;
        if (/^-+$/.test(cells[0])) continue;
        if (/^workflow$/i.test(cells[0])) continue;
        rows.push({ workflow: cells[0], job: cells[1], secret: cells[2] });
    }
    return rows;
}

// ---------------------------------------------------------------- the gate ---

/**
 * Run every rule over one tree.
 * @param {{dir:string, dependabot:string, inventory:string}} opts
 * @returns {{rules:Array<{id:string, ok:boolean, findings:string[]}>, secrets:Array}}
 */
function audit(opts) {
    const findings = new Map();
    const fail = (id, message) => {
        if (!findings.has(id)) findings.set(id, []);
        findings.get(id).push(message);
    };

    let files = [];
    try {
        files = fs.readdirSync(opts.workflows).filter((f) => /\.ya?ml$/i.test(f)).sort();
    } catch (e) {
        return { io: 'cannot read ' + opts.workflows };
    }

    const workflows = [];
    const secrets = [];
    for (const file of files) {
        const text = readText(path.join(opts.workflows, file));
        if (text === null) return { io: 'cannot read ' + path.join(opts.workflows, file) };
        const lines = linesOf(text);
        const triggers = triggersOf(text);
        const jobs = jobBlocks(lines);
        workflows.push({ file, text, lines, triggers, jobs });

        // #680: pull_request_target is refused unless the file names the safe
        // pattern, and the safe pattern is checked, not merely claimed.
        if (triggers.indexOf('pull_request_target') !== -1) {
            if (!PRT_ALLOW.test(text)) {
                fail('PRT-FORBIDDEN', file + ': `pull_request_target` with no `# ci-posture: allow-pull_request_target` annotation');
            } else {
                const checkouts = lines.filter((l) => /uses:\s*actions\/checkout@/.test(l)).length;
                const basePins = lines.filter((l) => l.includes(BASE_SHA)).length;
                if (checkouts === 0 || basePins < checkouts) {
                    fail('PRT-FORBIDDEN', file + ': `pull_request_target` may only run the annotated safe pattern, which checks out ' + BASE_SHA + ' in every checkout step (' + basePins + '/' + checkouts + ')');
                }
                if (/github\.event\.pull_request\.head/.test(text)) {
                    fail('PRT-FORBIDDEN', file + ': `pull_request_target` reads the PR head (`github.event.pull_request.head`) - the safe pattern never runs PR code');
                }
            }
        }

        // #680: dispatch inputs. A free-form input interpolated into a shell
        // is the same class as a PR title (vant#673), so the run-block rule is
        // absolute; the type rule makes the constrained ones explicit.
        for (const block of runBlocks(lines)) {
            const hit = /\$\{\{\s*inputs\./.exec(block.text);
            if (hit) fail('DISPATCH-NO-RUN-INPUT', file + ':' + block.line + ': `${{ inputs.* }}` inside a `run:` block - pass it through `env:`');
        }
        for (const input of dispatchInputs(text)) {
            if (!input.type) {
                fail('DISPATCH-TYPED', file + ':' + input.line + ': input `' + input.name + '` declares no `type:`');
                continue;
            }
            if (INPUT_TYPES.indexOf(input.type) === -1) {
                fail('DISPATCH-TYPED', file + ':' + input.line + ': input `' + input.name + '` has unknown type `' + input.type + '`');
                continue;
            }
            if (input.type !== 'string') continue;
            const marked = VALIDATE_MARK(input.name).test(text);
            const validates = lines.some((l, i) => /name:\s*.*validat/i.test(l)
                && blockAfter(lines, i, indentOf(l)).some((b) => b.includes('inputs.' + input.name)));
            if (!marked || !validates) {
                fail('DISPATCH-TYPED', file + ':' + input.line + ': free-form input `' + input.name + '` needs `# ci-posture: validate ' + input.name + '` and a validating step that reads it through `env:`');
            }
        }

        // #682: the census. A secret reference is named by workflow and job.
        for (const job of jobs) {
            for (const secret of secretsIn(job.text)) {
                secrets.push({ workflow: file, job: job.name, secret });
                if (!RELEASE_CLASS.test(file) && PUBLISH_SECRET.test(secret)) {
                    fail('SECRET-RELEASE-ONLY', file + ' job `' + job.name + '` reads publish secret `' + secret + '` outside a release-class workflow');
                }
                if (RELEASE_CLASS.test(file) && PUBLISH_SECRET.test(secret)) {
                    const env = environmentOf(job.text);
                    if (!env.declared) {
                        fail('RELEASE-ENVIRONMENT', file + ' job `' + job.name + '` reads `' + secret + '` with no `environment:` - the approval gate is the environment protection rule');
                    }
                }
            }
        }
    }

    // #682: a publish secret has exactly one job in the whole tree.
    const bySecret = new Map();
    for (const s of secrets) {
        if (!PUBLISH_SECRET.test(s.secret)) continue;
        if (!bySecret.has(s.secret)) bySecret.set(s.secret, []);
        bySecret.get(s.secret).push(s.workflow + '#' + s.job);
    }
    for (const [secret, owners] of bySecret) {
        const unique = owners.filter((o, i) => owners.indexOf(o) === i);
        if (unique.length > 1) {
            fail('SECRET-RELEASE-ONLY', '`' + secret + '` is read by ' + unique.length + ' jobs (' + unique.join(', ') + ') - one release job owns a publish secret');
        }
    }

    // #682: the inventory table is graded both ways: an unlisted reference and
    // a row with no reference are both drift.
    const doc = readText(opts.inventory);
    if (doc === null) return { io: 'cannot read ' + opts.inventory };
    const rows = inventoryRows(doc);
    const listed = new Set(rows.map((r) => r.workflow + '#' + r.job + '#' + r.secret));
    for (const s of secrets) {
        if (!listed.has(s.workflow + '#' + s.job + '#' + s.secret)) {
            fail('SECRET-INVENTORY', s.workflow + ' job `' + s.job + '` reads `' + s.secret + '`, which the inventory table does not list');
        }
    }
    const live = new Set(secrets.map((s) => s.workflow + '#' + s.job + '#' + s.secret));
    for (const r of rows) {
        if (!live.has(r.workflow + '#' + r.job + '#' + r.secret)) {
            fail('SECRET-INVENTORY', 'inventory row `' + r.workflow + '#' + r.job + '#' + r.secret + '` has no live reference (dead row)');
        }
    }

    // #682: the settings half of the approval gate cannot be read from the
    // tree, so the doc is where it is promised. It must name the environment
    // and the reviewers it requires.
    const envNames = [];
    for (const wf of workflows) {
        if (!RELEASE_CLASS.test(wf.file)) continue;
        for (const job of wf.jobs) {
            if (!secretsIn(job.text).some((s) => PUBLISH_SECRET.test(s))) continue;
            const env = environmentOf(job.text);
            if (env.name) envNames.push(env.name);
        }
    }
    for (const name of envNames) {
        if (!doc.includes(name) || !/required reviewers/i.test(doc)) {
            fail('ENV-APPROVAL-DOCUMENTED', 'the inventory section must name `' + name + '` and say it requires reviewers (the protection rule is a repository setting, not a file)');
        }
    }

    // #681: dependabot config.
    const yml = readText(opts.dependabot);
    if (yml === null) return { io: 'cannot read ' + opts.dependabot };
    for (const entry of dependabotEntries(yml)) {
        if (entry.targetBranch !== FLOW_BASE) {
            // (vant#715) Name WHY each wrong base is wrong, so the next edit
            // cannot read the refusal as a style preference. `staging` is the
            // one branch the ff-only mirror cannot accept a merge into; `main`
            // (the default) lags, which is the stale-PR tax #413-#421.
            const base = entry.targetBranch || 'the default branch';
            let why = '';
            if (entry.targetBranch === 'staging') {
                why = ' - `staging` is the promotion lane the ff-only mirror fast-forwards FROM main; a dependabot merge there moves it ahead of main and the mirror refuses the push';
            } else if (entry.targetBranch === 'main' || !entry.targetBranch) {
                why = ' - `main` lags the dev branch by design, so a bump computed against it arrives stale (#413-#421)';
            }
            fail('DEP-BASE', 'dependabot entry `' + (entry.ecosystem || '?') + ' ' + (entry.directory || '?') + '` targets `'
                + base + '`, not `' + FLOW_BASE + '` (AGENTS.md branch flow)' + why);
        }
        if (!entry.securityGroup) {
            fail('DEP-SECURITY-GROUP', 'dependabot entry `' + (entry.ecosystem || '?') + ' ' + (entry.directory || '?') + '` has no group with `applies-to: security-updates`');
        }
        if (entry.limit === null) {
            fail('DEP-LIMIT', 'dependabot entry `' + (entry.ecosystem || '?') + ' ' + (entry.directory || '?') + '` sets no `open-pull-requests-limit`');
        } else if (entry.limit > 10) {
            fail('DEP-LIMIT', 'dependabot entry `' + (entry.ecosystem || '?') + ' ' + (entry.directory || '?') + '` opens up to ' + entry.limit + ' PRs (ceiling 10)');
        }
    }

    const RULES = [
        'PRT-FORBIDDEN', 'DISPATCH-NO-RUN-INPUT', 'DISPATCH-TYPED',
        'DEP-BASE', 'DEP-SECURITY-GROUP', 'DEP-LIMIT',
        'SECRET-INVENTORY', 'SECRET-RELEASE-ONLY',
        'RELEASE-ENVIRONMENT', 'ENV-APPROVAL-DOCUMENTED'
    ];
    return {
        rules: RULES.map((id) => ({ id, ok: !findings.has(id), findings: findings.get(id) || [] })),
        secrets,
        environments: envNames
    };
}

/**
 * The `updates:` entries of dependabot.yml with the three facts the gate
 * grades. Line-based, like the rest: each entry starts at `- package-ecosystem`.
 * @returns {Array<{ecosystem:string, directory:string, targetBranch:string|null, securityGroup:boolean, limit:number|null}>}
 */
function dependabotEntries(text) {
    const lines = linesOf(text);
    const starts = [];
    for (let i = 0; i < lines.length; i++) {
        if (/^\s*-\s*package-ecosystem:\s*\S/.test(lines[i])) starts.push(i);
    }
    const out = [];
    for (let k = 0; k < starts.length; k++) {
        const from = starts[k];
        const to = k + 1 < starts.length ? starts[k + 1] : lines.length;
        const block = lines.slice(from, to);
        const eco = /package-ecosystem:\s*['"]?([A-Za-z0-9_-]+)/.exec(lines[from]);
        let directory = null;
        let targetBranch = null;
        let limit = null;
        let securityGroup = false;
        let inGroups = false;
        let groupsIndent = -1;
        for (const line of block) {
            if (isComment(line)) continue;
            const dir = /^\s*directory:\s*['"]?([^'"\s]+)/.exec(line);
            if (dir) directory = dir[1];
            const tb = /^\s*target-branch:\s*['"]?([^'"\s]+)/.exec(line);
            if (tb) targetBranch = tb[1];
            const lim = /^\s*open-pull-requests-limit:\s*(\d+)/.exec(line);
            if (lim) limit = Number(lim[1]);
            if (/^\s*groups:\s*$/.test(line)) { inGroups = true; groupsIndent = indentOf(line); continue; }
            if (inGroups && line.trim() && indentOf(line) <= groupsIndent) inGroups = false;
            if (inGroups && /^\s*applies-to:\s*['"]?security-updates/.test(line)) securityGroup = true;
        }
        out.push({
            ecosystem: eco ? eco[1] : null,
            directory,
            targetBranch,
            securityGroup,
            limit
        });
    }
    return out;
}

function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.error) { console.error(opts.error + '\n\n' + usage()); process.exit(2); }
    if (opts.help) { console.log(usage()); process.exit(0); }

    const report = audit(opts);
    if (report.io) { console.error(report.io); process.exit(2); }

    if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        console.log('\nCI workflow posture (vant#680, #681, #682)\n');
        console.log('secret census (' + report.secrets.length + ' reference(s)):');
        for (const s of report.secrets) console.log('  ' + s.workflow + ' # ' + s.job + ' -> ' + s.secret);
        if (!report.secrets.length) console.log('  none');
        console.log('');
        for (const rule of report.rules) {
            if (rule.ok) { console.log('PASS ' + rule.id); continue; }
            for (const finding of rule.findings) console.log('FAIL ' + rule.id + ' :: ' + finding);
        }
    }

    const bad = report.rules.filter((r) => !r.ok).length;
    if (!opts.json) {
        console.log('\n' + (bad ? 'FAILED: ' + bad + ' rule(s)' : 'OK: ' + report.rules.length + ' rules'));
    }
    process.exit(bad ? 1 : 0);
}

module.exports = {
    triggersOf,
    dispatchInputs,
    runBlocks,
    jobBlocks,
    secretsIn,
    environmentOf,
    inventoryRows,
    dependabotEntries,
    audit
};

if (require.main === module) main();
