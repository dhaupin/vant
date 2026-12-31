#!/usr/bin/env node
/**
 * Vant Org CLI — operator grant + orgchart utility (O-5, PRD D-3)
 *
 * The orgchart stack (lib/teams.js + lib/agents.js) is deny-by-default:
 * a default boot grants scopes ['read'] only, so every teams write returns
 * E_SANDBOX. This CLI is the documented grant path.
 *
 * Usage:
 *   vant org status                      Show current scopes/capabilities (default; read-only)
 *   vant org grant                       Grant operator scopes for this process tree
 *                                        (persists unless --session-only)
 *   vant org grant --scopes read,write,spawn,execute
 *   vant org grant --capabilities canWrite,canSpawn
 *   vant org config --set-operator-scopes read,write,spawn   Persist default for future boots
 *   vant org demo                        Run the create org→dept→team→role→spawn→assign flow
 *
 * (pass 123) Bare `vant org` shows STATUS, not grant. The old 'grant'
 * default meant any side-effect-free invocation of this CLI (CI bin smoke:
 * `node bin/org.js`) silently PERSISTED operator capabilities into the
 * current brain's config — escalating every future boot. Deny-by-default
 * tools must not grant on their no-argument path.
 *
 * Grant model (PRD labs/prd-org-teams.md):
 *   - scopes map to sandbox operation types (read/write/spawn/execute/network)
 *   - capabilities map to sandbox caps (canWrite, canSpawn, ...)
 *   - granting also creates a sudo task so scope-level sudo verdicts apply
 */
const sandbox = require('../lib/sandbox');
const sudo = require('../lib/sudo');
const config = require('../lib/config');

const OPERATOR_DEFAULT = ['read', 'write', 'spawn', 'execute'];
const CAP_DEFAULT = ['canWrite', 'canSpawn', 'canRead'];

const USAGE = `Vant Org CLI

Usage:
  vant org grant [--scopes a,b,c] [--capabilities x,y] [--session-only] [--persist]  Grant operator scopes+caps (persists unless --session-only; --persist also writes the durable grants ledger)
  vant org status                                        Show sandbox scopes/caps + persisted config
  vant org config --set-operator-scopes a,b,c            Persist default grant scopes
  vant org config --set-operator-caps canRead,canWrite   Persist default grant capabilities
  vant org demo                                          Run a full org→dept→team→role→spawn→assign flow
`;

// (pass 123) Active brain of record: config.currentBrainName() honors
// VANT_BRAIN (the env a scoped agent/session runs under);
// brain.getCurrentBrain() ignores that env entirely, so a scoped
// `vant org grant` used to persist the operator grant into the DEFAULT
// brain's config instead of the scoped brain's.
function activeBrain() {
    return config.currentBrainName ? config.currentBrainName()
        : require('../lib/brain').getCurrentBrain();
}

function parseList(v) {
    return String(v || '').split(',').map(s => s.trim()).filter(Boolean);
}

function failUsage(msg) {
    console.error('vant org: ' + msg);
    console.error(USAGE.trimEnd());
    console.error('Run `vant org --help` for usage.');
    process.exit(2);
}

// (round 71) A command that has printed its whole answer must END. Returning
// from main() leaves termination to the event loop, so ONE live handle held by
// any subsystem the demo booted (a bus, a beat, a lease, a socket) turns a
// finished demo into a hang - a script that waits on the command sees "still
// working" forever, and nothing on stdout says otherwise. Every sibling bin
// exits explicitly; the demo now does the same, after both streams have
// drained so the exit cannot cut the chart when stdout is a pipe.
function exitAfterFlush(code) {
    let pending = 2;
    const done = () => { if (--pending === 0) process.exit(code); };
    for (const stream of [process.stdout, process.stderr]) {
        try { stream.write('', done); } catch (e) { done(); }
    }
}

async function main() {
    const args = process.argv.slice(2);
    const cmd = args[0] || 'status';

    // Help must answer before any branch runs. `vant org grant --help` used
    // to fall into the grant path and persist operator capabilities.
    if (args.includes('--help') || args.includes('-h') || cmd === 'help' || args[1] === 'help') {
        console.log(USAGE);
        return;
    }

    // Operator scopes persist in the CURRENT brain's config.json (see 'config'
    // below); reads must go through the brain-scoped get() or they only see
    // the global config and report null.
    function getOperatorScopes() {
        return config.get('orgchart.operatorScopes', null, { brain: activeBrain() });
    }

    // (pass 88) Persisted capabilities — boot widens fresh processes with
    // these (lib/boot.js), closing the two-layer grant trap.
    function getOperatorCaps() {
        return config.get('orgchart.operatorCapabilities', null, { brain: activeBrain() });
    }

    if (cmd === 'status' || cmd === '--status') {
        if (args.length > 1) failUsage('status takes no arguments');
        // (issue #119) This status MUST reflect what a real writing process
        // would hold: mutate-path CLIs (bin/teams.js) boot the security
        // chain first, which hydrates the persisted operator grant
        // (widen-only). A read-only boot mirrors that without granting
        // anything extra, so the reported canWrite is the truth a fresh
        // `vant teams create` would see - not a pre-boot denial.
        require('../lib/boot').init({ taskId: 'org-status', scopes: ['read'], debug: false });
        const ds = sandbox.defaultSandbox;
        console.log('Org operator status:');
        console.log('  scopes:', JSON.stringify(ds.scopes));
        console.log('  canWrite:', sandbox.canWrite(), ' canSpawn:', sandbox.canSpawn());
        console.log('  explicitlyConfigured:', !!ds._explicitlyConfigured);
        console.log('  config orgchart.operatorScopes:', JSON.stringify(getOperatorScopes()));
        console.log('  config orgchart.operatorCapabilities:', JSON.stringify(getOperatorCaps()));
        console.log('  (boot applies persisted capabilities in every fresh process — pass 88)');
        return;
    }

    if (cmd === 'config') {
        const parsed = { scopes: undefined, caps: undefined };
        const rest = args.slice(1);
        for (let i = 0; i < rest.length; i++) {
            const a = rest[i];
            if (a === '--set-operator-scopes' || a === '--set-operator-caps') {
                const v = rest[i + 1];
                if (v === undefined || v.startsWith('-')) failUsage(a + ' needs a value');
                if (a === '--set-operator-scopes') parsed.scopes = v;
                else parsed.caps = v;
                i++;
            } else if (a.startsWith('-')) {
                failUsage('unknown option ' + a);
            } else {
                failUsage('unexpected argument ' + a);
            }
        }
        if (parsed.scopes === undefined && parsed.caps === undefined) {
            failUsage('config needs --set-operator-scopes or --set-operator-caps');
        }
        // The command that WRITES the grant is the one command that must be
        // able to write it. A declared canWrite:false is enforced by the gate
        // in this process too, so without this the operator could declare a
        // deny and never lift it (measured: "Could not persist operator grant
        // (brain config write failed)"). This widens THIS process only, which
        // exists to persist the grant and then exits.
        try {
            require('../lib/sandbox').defaultSandbox.setCapabilities({ canWrite: true, canRead: true });
        } catch (e) { /* a broken sandbox fails closed at the save below */ }
        const brain = activeBrain();
        const existing = config.loadBrainConfig(brain) || {};
        const orgchart = { ...(existing.orgchart || {}) };
        if (parsed.scopes !== undefined) {
            const scopes = parseList(parsed.scopes);
            if (!scopes.length) failUsage('No scopes given');
            orgchart.operatorScopes = scopes;
        }
        if (parsed.caps !== undefined) {
            const capNames = parseList(parsed.caps);
            if (!capNames.length) failUsage('No capabilities given');
            // `name` grants, `name=false` DECLARES A DENY (enforced by the
            // capability gate in every process, not only this one). A list
            // that omits a capability says nothing about it - it does not deny
            // it - so a read-only install has to say `canWrite=false`.
            const capObj = {};
            for (const entry of capNames) {
                const eq = String(entry).indexOf('=');
                const name = eq === -1 ? String(entry) : String(entry).slice(0, eq);
                const raw = eq === -1 ? null : String(entry).slice(eq + 1);
                if (!name) failUsage('Empty capability name in ' + JSON.stringify(entry));
                if (raw === null) { capObj[name] = true; continue; }
                if (raw !== 'true' && raw !== 'false') {
                    failUsage('Capability values are true|false (got ' + JSON.stringify(entry) + ')');
                }
                capObj[name] = raw === 'true';
            }
            orgchart.operatorCapabilities = capObj;
        }
        const merged = { ...existing, orgchart };
        const saved = config.saveBrainConfig(brain, merged);
        // The declaration changed in THIS process too: drop the gate's cache
        // so a later gate call in the same invocation reads what we wrote.
        try { require('../lib/sandbox').resetDeclaredCapabilities(); } catch (e) { /* best effort */ }
        if (!saved) {
            console.error('Could not persist operator grant (brain config write failed).');
            process.exit(1);
        }
        if (orgchart.operatorScopes) console.log('Saved orgchart.operatorScopes =', JSON.stringify(orgchart.operatorScopes));
        if (orgchart.operatorCapabilities) {
            console.log('Saved orgchart.operatorCapabilities =', JSON.stringify(orgchart.operatorCapabilities));
            const denied = Object.keys(orgchart.operatorCapabilities).filter((k) => orgchart.operatorCapabilities[k] === false);
            if (denied.length) {
                console.log('  declared DENY (enforced by the capability gate in every process): ' + denied.join(', '));
                console.log('  a gated CLI write refuses with the grant named; lift it by granting the capability here.');
            } else {
                console.log('  note: a grant list grants only what it names; it does not deny the rest.');
                console.log('  for a read-only install declare it: vant org config --set-operator-caps canRead,canWrite=false');
            }
        }
        console.log('  (persisted in brain config for: ' + brain + '; boot widens fresh processes)');
        return;
    }

    if (cmd === 'demo') {
        if (args.length > 1) failUsage('demo takes no arguments');
        require('../lib/boot').init({ taskId: 'org-demo', scopes: OPERATOR_DEFAULT, debug: false });  // boot() = islands auto-hydrate (string prompt), init() = security layers
        // boot() wires scopes but DEFAULT_CAPABILITIES still deny canWrite/canSpawn —
        // grant the operator caps explicitly (the F-1 two-layer grant trap)
        sandbox.defaultSandbox.setCapabilities({ canRead: true, canWrite: true, canSpawn: true });
        const teams = require('../lib/teams');
        const agents = require('../lib/agents');

        // (round 70) GRADE EVERY STEP. The demo graded createOrg only. A
        // refused createDept left `dept.id === undefined`, and the flow went on
        // to build a team with no parent, spawn an agent, print every id as if
        // the org chart existed, and exit 0 - a half-built org reported as a
        // complete demonstration. Each step now stops the demo at the first
        // refusal, names it with its code, and says what stays behind.
        const stop = (step, refused) => {
            console.error(step + ': ' + ((refused && refused.error) || 'refused') +
                ' (' + ((refused && refused.code) || 'E_UNKNOWN') + ')');
            console.error('  demo stopped at ' + step + '; the steps that succeeded stay in the store');
            console.error("  (clean up with: teams.deleteOrg('<id>') or teams.deleteOrg('<id>', {dryRun:true}))");
            process.exit(1);
        };

        const org = teams.createOrg('DemoOrg' + Date.now().toString(36).slice(-4), { desc: 'vant org demo' });
        if (org && org.error) stop('createOrg', org);
        const dept = teams.createDept('Research', { org: org.id });
        if (dept && dept.error) stop('createDept', dept);
        const team = teams.createTeam('Wranglers', { dept: dept.id });
        if (team && team.error) stop('createTeam', team);
        const role = teams.createRole('agent-wrangler', { team: team.id, org: org.id, permissions: ['brain.read'] });
        if (role && role.error) stop('createRole', role);
        const agent = agents.spawn({ name: 'Wrangler-1' });
        if (agent && agent.error) stop('spawn', agent);
        const assignment = agent.id ? teams.assign(agent.id, { role: 'agent-wrangler', team: team.id, org: org.id }) : null;
        if (assignment && assignment.error) stop('assign', assignment);
        // (pass 88 — prime #109) The spawn's persistence is async; exiting
        // before it lands silently lost the agent (agents.json never
        // written). Drain the save chain BEFORE printing the success chart:
        // a refused roster save must not read as a complete demo.
        const saved = await agents.flush();
        if (saved && typeof saved === 'object' && (saved.ok === false || saved.persisted === false)) {
            console.error('demo: save REFUSED (' + ((saved.reason || saved.code) || 'lock unavailable') + '); roster not persisted');
            console.error('  demo stopped at persist; the team and role writes that succeeded stay in the store');
            exitAfterFlush(1);
            return;
        }
        console.log('Demo org flow:');
        console.log('  org:  ', org.id, org.name);
        console.log('  dept: ', dept.id, dept.name);
        console.log('  team: ', team.id, team.name);
        console.log('  role: ', role.id, role.name);
        console.log('  agent:', agent.id, agent.name, 'brain:', agent.brain);
        console.log('  assign:', assignment && !assignment.error ? 'OK (brain: ' + assignment.brain + ')' : JSON.stringify(assignment));
        console.log("\nClean up with: teams.deleteOrg('" + org.id + "') or teams.deleteOrg('" + org.id + "', {dryRun:true}) to preview cascade");
        // (round 71) ...and then END, rather than trusting the event loop to
        // have nothing left. See exitAfterFlush.
        exitAfterFlush(0);
        return;
    }

    if (cmd === 'grant' || cmd === '--grant') {
        let scopesRaw = null;
        let capsRaw = null;
        let sessionOnly = false;
        let persist = false;
        const rest = args.slice(1);
        for (let i = 0; i < rest.length; i++) {
            const a = rest[i];
            if (a === '--scopes' || a === '--capabilities') {
                const v = rest[i + 1];
                if (v === undefined || v.startsWith('-')) failUsage(a + ' needs a value');
                if (a === '--scopes') scopesRaw = v;
                else capsRaw = v;
                i++;
            } else if (a === '--session-only') {
                sessionOnly = true;
            } else if (a === '--persist') {
                persist = true;
            } else if (a.startsWith('-')) {
                failUsage('unknown option ' + a);
            } else {
                failUsage('unexpected argument ' + a);
            }
        }
        const scopes = scopesRaw !== null ? parseList(scopesRaw)
            : (getOperatorScopes() || OPERATOR_DEFAULT);
        // (vant#448) Copy the default: the scope->capability widening below
        // must never mutate the module-level CAP_DEFAULT array.
        const caps = capsRaw !== null ? parseList(capsRaw) : [...CAP_DEFAULT];
        // (vant#448) A granted scope must also grant the CAPABILITY every gate
        // reads: `--scopes read,write,network` used to record a scope no
        // verdict consults, so the network half of sync stayed ungrantable.
        for (const [cap, scopeName] of Object.entries(sandbox.CAP_TO_SCOPE)) {
            if (scopes.includes(scopeName) && !caps.includes(cap)) caps.push(cap);
        }

        // (round 69) AN EMPTY GRANT IS A LOCKDOWN, NOT A GRANT. Measured:
        // `org grant --scopes '' --capabilities '' --persist` printed
        // "persisted to durable grants ledger" (writing zero rows), then
        // "Teams/agents write ops are now permitted" - while
        // setCapabilities({}) marked the sandbox explicitly configured and
        // denied every capability. Refuse before anything is mutated.
        if (!Array.isArray(caps) || caps.length === 0) {
            console.error('vant org grant: refusing an empty grant - a capability list of nothing would configure the sandbox to deny everything.');
            console.error('  pass --capabilities canWrite[,...] and/or --scopes read,write (see `vant org grant --help`)');
            process.exit(2);
        }

        // Create a sudo task so scope-level verdicts apply (mirrors boot())
        sudo.createTask('org-operator', scopes);
        sandbox.setScopes(scopes);

        const capObj = {};
        for (const c of caps) capObj[c] = true;
        sandbox.defaultSandbox.setCapabilities(capObj);

        console.log('Org operator granted for this process:');
        console.log('  scopes:', JSON.stringify(scopes));
        console.log('  capabilities:', JSON.stringify(caps));
        console.log('  sudo task: org-operator');

        // (#162) DURABLE TIER: `--persist` writes each capability into the
        // append-only grants ledger that lib/sandbox.can() re-hydrates across
        // processes (the persistent-grants reader). The documented flag had
        // no writer — the durable tier was inert. Explicit opt-in, so the
        // default `vant org grant` behavior is unchanged.
        if (persist) {
            const { PersistentGrants } = require('../lib/persistent-grants');
            const ledger = new PersistentGrants();
            let written = 0;
            try {
                for (const c of caps) {
                    ledger.persist({ capability: c, scope: scopes.join(','), grantor: 'org-operator' });
                    written++;
                }
                // (round 69) READ THE LEDGER BACK. An append that returned a
                // record is not a grant a later process can replay: the flag
                // promises durability, so grade the replay before saying
                // "persisted". A corrupt ledger refuses here instead of
                // printing a receipt for rows `allows()` will never honour.
                const notBacked = caps.filter((c) => ledger.allows(c).allowed !== true);
                if (notBacked.length > 0) {
                    console.error('  \u2717 durable grant did not read back for: ' + notBacked.join(', ') +
                        ' - ' + written + ' record(s) in ' + ledger.ledgerPath + '; not reporting them as persisted');
                    process.exit(1);
                }
            } catch (e) {
                console.error('  \u2717 durable grant refused (' + ((e && e.code) || 'E_GRANTS_WRITE') + '): ' + ((e && e.message) || e));
                process.exit(1);
            }
            console.log('  persisted to durable grants ledger: ' + ledger.ledgerPath + ' (' + written + ' capability(ies) read back)');
        }

        // (pass 88 — prime #108/#105) Persist the grant by default. The
        // grant used to die with the process ("for this process" output,
        // issue #108's two-layer trap); boot now hydrates the persisted
        // capabilities, so `vant org grant` once = every future process
        // inherits it. Opt out for a throwaway session: --session-only.
        if (!sessionOnly) {
            // Same hatch as `org config`: the granting verb must be able to
            // write the grant it was asked to write.
            try {
                sandbox.defaultSandbox.setCapabilities({ canWrite: true, canRead: true });
            } catch (e) { /* fails closed at the save below */ }
            const brain = activeBrain();
            const existing = config.loadBrainConfig(brain) || {};
            const merged = {
                ...existing,
                orgchart: {
                    ...(existing.orgchart || {}),
                    operatorScopes: scopes,
                    operatorCapabilities: capObj
                }
            };
            const saved = config.saveBrainConfig(brain, merged);
            if (saved) {
                console.log('  persisted to brain config (' + brain + ') — fresh processes inherit it');
            } else {
                console.error('  \u2717 could not persist brain config (' + brain + ') — refusing to claim fresh-process persistence');
                exitAfterFlush(1);
                return;
            }
        } else {
            console.log('  session-only (--session-only): not persisted');
        }
        console.log('\nTeams/agents write ops are now permitted (this process and, unless');
        console.log('--session-only, every future process that boots this brain).');
        return;
    }

    // The trailing path is the UNKNOWN-subcommand/option path (bare `org`
    // defaults to status and returns above). Unknown flags and unknown verbs
    // are usage refusals (exit 2 with usage + next step), never a silent
    // status or a usage screen that looks like success.
    if (String(cmd).startsWith('-')) failUsage('unknown option ' + cmd);
    failUsage('unknown command ' + cmd);
}

main().catch(e => { console.error('org:', e.message); process.exit(1); });
