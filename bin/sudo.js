#!/usr/bin/env node
/**
 * Vant Sudo CLI
 * Sudo/privilege management
 * 
 * Usage:
 *   vant sudo status               # Show sudo status
 *   vant sudo enable              # Enable sudo
 *   vant sudo disable            # Disable sudo
 *   vant sudo template <def|list|show|rm|apply> ...
 *   vant sudo policies <load|status|reset>
 *   vant sudo audit [n]           # Recent escalation audit entries
 *   vant sudo metrics             # Sudo metrics (grants, escalations, latency)
 *   vant sudo health              # Registered service health checks + live run
 */

const { spawn } = require('child_process');
const path = require('path');

const args = process.argv.slice(2);
const subcmd = args[0] || 'status';
const sudo = require('../lib/sudo');

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    console.log(`
Vant Sudo CLI - Privilege management

  vant sudo metrics               Grants active, escalation counters, latency

Usage:
  vant sudo status                 Show sudo status (scopes, can(exec))
  vant sudo run <cmd>              Run ONE command through the shell gate
                                   (same path as vant shell exec; needs the
                                   exec scope, which a one-shot CLI lacks)

There is no global sudo switch. Privilege in vant is a PER-TASK scope from
an escalation whitelist, so enable/disable refuse and point at templates
rather than printing a confirmation for a change nothing made.

Escalation templates (prd-sudo.md):
  vant sudo template def <name> <service> <scope> [ttlMs] [reason]
                                  Define a template (ttl is clamped to policy)
  vant sudo template list          List all templates
  vant sudo template show <name>   Show one template
  vant sudo template rm <name>     Delete a template
  vant sudo template apply <name> [taskId]
                                  Escalate through the template

Policies as code (prd-sudo.md):
  vant sudo policies load          Apply ${'{'}models/private/sudo/policies.json${'}'} (tighten-only)
  vant sudo policies status        Show effective whitelist + override state
  vant sudo policies reset         Restore built-in whitelist

Audit:
  vant sudo audit [n]              Last n escalation audit entries (default 20)

Health checks (prd-sudo.md):
  vant sudo health                 Run registered service health probes
`);
    process.exit(0);
}

function run() {
    if (subcmd === 'health') {
        const checks = sudo.getHealthChecks();
        const names = Object.keys(checks);
        if (names.length === 0) {
            console.log('No service health checks registered.');
            console.log('(Services register via sudo.registerHealthCheck(service, check))');
            process.exit(0);
        }
        console.log('Service health checks (' + names.length + ' registered):');
        sudo.runHealthChecks().then((results) => {
            for (const r of results) {
                const mark = r.healthy ? '✓' : '✗';
                const desc = checks[r.service] && checks[r.service].description ? ' — ' + checks[r.service].description : '';
                console.log('  ' + mark + ' ' + r.service + desc + (r.detail ? ' (' + r.detail + ')' : ''));
            }
            process.exit(results.every(r => r.healthy) ? 0 : 1);
        }).catch((e) => {
            console.error('Health run failed:', e.message);
            process.exit(1);
        });
        return;
    }

    if (subcmd === 'metrics') {
    const m = sudo.getSudoMetrics();
    console.log('Sudo metrics (in-process):');
    console.log('  grants active: ' + m.grantsActive);
    for (const [svc, n] of Object.entries(m.byService)) console.log('    ' + svc + ': ' + n);
    const find = (name) => m.registry.counters.find(c => c.name === name);
    const req = find('vant_sudo_escalations_total');
    if (req) console.log('  escalations: requested=' + req.value + ' (see vant metrics for full breakdown)');
    for (const c of m.registry.counters.filter(c => c.name === 'vant_sudo_escalations_total' || c.name === 'vant_sudo_revalidations_total')) {
        const lbl = Object.keys(c.labels || {}).sort().map(k => c.labels[k]).join('/');
        console.log('    ' + c.name.replace('vant_sudo_', '') + '[' + lbl + '] = ' + c.value);
    }
    const h = m.registry.histograms.find(h => h.name === 'vant_sudo_escalation_duration_ms');
    if (h) console.log('  escalation latency: count=' + h.count + ' avgMs=' + (h.count ? (h.sum / h.count).toFixed(2) : '0'));
    process.exit(0);
}

if (subcmd === 'status' || subcmd === 'stat' || subcmd === 'info') {
        const scopes = sudo.getScopes();
        console.log('Sudo status:');
        console.log('  Scopes:', scopes.length);
        console.log('  can(>):', sudo.can('test') ? 'allowed' : 'denied');
    } else if (subcmd === 'enable' || subcmd === 'on' || subcmd === 'activate'
        || subcmd === 'disable' || subcmd === 'off' || subcmd === 'deactivate') {
        // (usability pass) These two printed "Enabling sudo..." / "Disabling
        // sudo..." and changed NOTHING: there is no global switch to flip.
        // A verb that reports a state change it never made is worse than a
        // refusal, because the operator plans around it.
        const want = subcmd.startsWith('en') || subcmd === 'on' || subcmd === 'activate';
        console.error(`vant sudo ${subcmd}: there is no global sudo switch to ${want ? 'enable' : 'disable'} - privilege is a per-task scope.`);
        console.error('  Grant a scope:  vant sudo template def <name> <service> <scope>');
        console.error('                  vant sudo template apply <name> [taskId]');
        console.error('  Inspect:        vant sudo status | vant sudo policies status');
        process.exit(2);
    } else if (subcmd === 'run' || subcmd === 'exec') {
        const rest = args.slice(1);
        if (rest.includes('-h') || rest.includes('--help')) {
            console.log(`
vant sudo run <command>

Runs ONE command through lib/shell.js - the same gate every other exec in
the pod goes through: the sudo \`exec\` scope, the sandbox canExec
capability, the QoS rate limit, the escrow budget, the brain lock, the
command whitelist, and the audit log. There is no OS-level sudo here:
privilege in vant is a per-task scope.

The exec scope is DENIED by default, and a one-shot CLI holds no sudo task,
so this refuses unless the process was booted with the scope. The doors that
do run commands are a booted pod (vant start / vant headless) with the MCP
tool vant_shell_exec, or lib/shell.exec in-process. An escalation template
grants a scope to a task the caller then uses - it does not outweigh the
scope floor for a fresh CLI process.

The whitelist is config key \`shell.allowed\`; the built-in default covers
git, node, npm, python, ls/cat/grep/find, curl/wget, docker/kubectl and
friends. A command outside it is refused before any spawn.
`);
            process.exit(0);
        }
        const cmd = rest.join(' ');
        if (!cmd) {
            console.error('Usage: vant sudo run <command>');
            process.exit(2);
        }
        // (usability pass) This used to print "Running with sudo: <cmd>" and
        // run nothing at all. It delegates to bin/shell.js exec, so the gate
        // and its refusal message have ONE implementation (the same
        // lib/shell.js chain every other exec in the pod uses), and the verb
        // does what it says or refuses with the reason.
        const child = spawn(process.execPath, [path.join(__dirname, 'shell.js'), 'exec', cmd], { stdio: 'inherit', env: process.env });
        child.on('exit', (code, signal) => process.exit(signal ? 1 : (code === null ? 1 : code)));
    } else if (subcmd === 'template') {
        runTemplate(args.slice(1));
    } else if (subcmd === 'policies') {
        runPolicies(args.slice(1));
    } else if (subcmd === 'audit') {
        const limit = parseInt(args[1], 10) || 20;
        const entries = sudo.getEscalationAuditLog(limit);
        if (entries.length === 0) {
            console.log('No escalation audit entries.');
        } else {
            for (const e of entries) {
                const time = new Date(e.time).toISOString().replace('T', ' ').slice(0, 19);
                console.log(`  ${time}  ${String(e.kind || 'escalation').padEnd(16)} ${String(e.taskId || e.name || '').padEnd(14)} ${String(e.scope || '')}${e.service ? ' @' + e.service : ''} ${e.outcome || ''}${e.deniedReason ? ' (' + e.deniedReason + ')' : ''}`);
            }
        }
    } else {
        console.log('Usage: vant sudo <command>');
        process.exit(2);
    }
}

function runTemplate(args) {
    const op = args[0] || 'list';

    if (op === 'list' || op === 'ls') {
        const templates = sudo.listTemplates();
        if (templates.length === 0) {
            console.log('No escalation templates defined.');
            return;
        }
        for (const t of templates) {
            console.log(`  ${t.name.padEnd(24)} ${t.service.padEnd(10)} ${t.scope.padEnd(8)} ttl=${t.ttl}${t.description ? '  — ' + t.description : ''}`);
        }
    } else if (op === 'def' || op === 'define' || op === 'set') {
        const [name, service, scope, ttlArg, ...reasonRest] = args.slice(1);
        if (!name || !service || !scope) {
            console.error('Usage: vant sudo template def <name> <service> <scope> [ttlMs] [reason]');
            process.exit(2);
        }
        const ttl = ttlArg ? parseInt(ttlArg, 10) : undefined;
        if (ttlArg && !Number.isFinite(ttl)) {
            // (house law) an invalid VALUE is a usage error (exit 2), not a
            // runtime failure - `vant sudo template def a b c soon && next`
            // must not run on a typo.
            console.error('vant sudo template def: ttl must be a number of milliseconds (got ' + JSON.stringify(ttlArg) + ')');
            process.exit(2);
        }
        const t = sudo.defineTemplate(name, { service, scope, ttl, reason: reasonRest.join(' ') });
        console.log(`✓ Template '${t.name}': ${t.service}/${t.scope} ttl=${t.ttl}`);
    } else if (op === 'show' || op === 'get') {
        const t = sudo.getTemplate(args[1]);
        if (!t) {
            console.error(`Template not found: ${args[1]}`);
            process.exit(1);
        }
        console.log(JSON.stringify(t, null, 2));
    } else if (op === 'rm' || op === 'delete' || op === 'del') {
        const r = sudo.deleteTemplate(args[1]);
        if (!r.deleted) {
            console.error(`Template not found: ${args[1]}`);
            process.exit(1);
        }
        console.log(`✓ Deleted template: ${args[1]}`);
    } else if (op === 'apply') {
        const [name, taskId] = args.slice(1);
        if (!name) {
            console.error('Usage: vant sudo template apply <name> [taskId]');
            process.exit(2);
        }
        sudo.applyTemplate(name, taskId || 'cli').then(out => {
            console.log(JSON.stringify(out, null, 2));
        }).catch(e => {
            console.error('Apply failed:', e.message);
            process.exit(1);
        });
    } else {
        console.log('Usage: vant sudo template <def|list|show|rm|apply>');
        process.exit(2);
    }
}

function runPolicies(args) {
    const op = args[0] || 'status';

    if (op === 'load') {
        try {
            const r = sudo.loadPolicies({ source: 'cli' });
            if (!r.applied) {
                console.log('No policies file — built-in whitelist in effect.');
            } else {
                console.log(`✓ Applied ${r.changes} tightening change(s) to: ${r.services.join(', ')}`);
            }
        } catch (e) {
            console.error('✗ Policies refused (nothing applied):', e.message);
            process.exit(1);
        }
    } else if (op === 'reset') {
        sudo.resetPolicies();
        console.log('✓ Built-in whitelist restored.');
    } else if (op === 'status' || op === 'show') {
        const st = sudo.getPoliciesStatus();
        console.log(`Policies file: ${st.file}`);
        console.log(`Overrides applied: ${st.applied ? 'yes (' + st.source + ')' : 'no'}`);
        console.log('Effective whitelist:');
        for (const [service, p] of Object.entries(st.services)) {
            console.log(`  ${service.padEnd(10)} scopes=[${p.allowedScopes.join(',')}] auto=[${p.autoApprove.join(',')}] cb=[${p.requiresCallback.join(',')}] ttl=${p.maxTTL} revalidate=${p.revalidate}`);
        }
    } else {
        console.log('Usage: vant sudo policies <load|status|reset>');
        process.exit(2);
    }
}

run();
