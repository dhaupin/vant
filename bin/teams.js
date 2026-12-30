#!/usr/bin/env node
/**
 * vant teams CLI - Organization, Department, Team, Role management
 * 
 * Usage:
 *   vant teams create <name> [--plan <plan>]
 *   vant teams list
 *   vant teams get <id>
 *   vant teams dept create <org-id> <name>
 *   vant teams dept list <org-id>
 *   vant teams team create <dept-id> <name>
 *   vant teams team list <dept-id>
 *   vant teams role create <team-id> <name> [--perms <perms>]
 *   vant teams assign <agent-id> <org-id> [--dept <id>] [--team <id>] [--role <id>]
 *   vant teams perms <agent-id> <permission>
 */

const teams = require('../lib/teams');

const args = process.argv.slice(2);
const cmd = args[0];

// (live-fire fix — new-user path) The CLI is a fresh PROCESS: without boot,
// the persisted `vant org grant` (orgchart.operatorCapabilities in brain
// config) NEVER hydrated here, so `vant org grant && vant teams create`
// dead-denied with a misleading "run vant org grant in the SAME process"
// message — the grant WAS persisted, this process just didn't read it.
// Mutating subcommands boot the security chain AFTER validating their args
// and BEFORE writing. A self-granting absolute fallback would weaken
// deny-by-default, so none is added — no persisted grant = write denied.
function bootOperator() {
    // READ-scope boot only: write authority comes from the PERSISTED grant
    // (boot hydrates orgchart.operatorCapabilities widen-only into the
    // sandbox). Booting with a 'write' scope here would self-grant the CLI
    // canWrite on every invocation — deny-by-default would hold only on a
    // technicality. No grant persisted → create/dept/team/role/assign deny
    // (and the error's advice — run `vant org grant` — now actually works).
    require('../lib/boot').init({ taskId: 'teams-cli', scopes: ['read'], debug: false });
}

function usageError(msg) {
    if (msg) console.error(msg);
    console.error(`vant teams - Organization management

Usage:
  vant teams create <name> [--plan <plan>]
  vant teams list
  vant teams get <id>
  vant teams dept create <org-id> <name>
  vant teams dept list <org-id>
  vant teams team create <dept-id> <name>
  vant teams team list <dept-id>
  vant teams role create <team-id> <name> [--perms <perms>]
  vant teams assign <agent-id> <org-id> [--dept <id>] [--team <id>] [--role <id>]
  vant teams perms <agent-id> <permission>`);
    process.exit(2);
}

function parseOptions(argv, valueFlags) {
    const options = {};
    const positionals = [];
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (valueFlags.has(a)) {
            const v = argv[i + 1];
            if (v === undefined || v.startsWith('-')) usageError(a + ' needs a value');
            if (Object.prototype.hasOwnProperty.call(options, a)) usageError(a + ' given more than once');
            options[a] = v;
            i++;
        } else if (typeof a === 'string' && a.startsWith('-')) {
            usageError('Unknown option: ' + a);
        } else {
            positionals.push(a);
        }
    }
    return { options, positionals };
}

async function main() {
    if (args.includes('-h') || args.includes('--help') || cmd === 'help') {
        console.log(`vant teams - Organization management

Usage:
  vant teams create <name> [--plan <plan>]
  vant teams list
  vant teams get <id>
  vant teams dept create <org-id> <name>
  vant teams dept list <org-id>
  vant teams team create <dept-id> <name>
  vant teams team list <dept-id>
  vant teams role create <team-id> <name> [--perms <perms>]
  vant teams assign <agent-id> <org-id> [--dept <id>] [--team <id>] [--role <id>]
  vant teams perms <agent-id> <permission>`);
        return;
    }
    switch (cmd) {
        case 'create': {
            // vant teams create <name> [--plan <plan>]
            const parsed = parseOptions(args.slice(1), new Set(['--plan']));
            const name = parsed.positionals[0];
            if (!name || parsed.positionals.length !== 1) {
                console.error('Usage: vant teams create <name> [--plan <plan>]');
                process.exit(2);
            }
            bootOperator();
            const plan = parsed.options['--plan'] || 'free';
            const org = teams.createOrg(name, { plan });
            if (org.error) {
                console.error('Error:', org.error);
                process.exit(1);
            }
            console.log('Org created:', org.name, '(' + org.id + ')');
            break;
        }
            
        case 'list': {
            // vant teams list
            const parsed = parseOptions(args.slice(1), new Set());
            if (parsed.positionals.length) usageError('teams list takes no arguments');
            const orgs = teams.listOrgs();
            console.log('Organizations:', orgs.length);
            orgs.forEach(o => console.log('  -', o.name, '(' + o.id + ')'));
            break;
        }
            
        case 'get': {
            // vant teams get <id>
            const parsed = parseOptions(args.slice(1), new Set());
            const orgId = parsed.positionals[0];
            if (!orgId || parsed.positionals.length !== 1) {
                console.error('Usage: vant teams get <id>');
                process.exit(2);
            }
            const orgData = teams.getOrg(orgId);
            if (!orgData) {
                console.error('Error: org not found: ' + orgId);
                process.exit(1);
            }
            console.log(JSON.stringify(orgData, null, 2));
            break;
        }
            
        case 'dept': {
            // vant teams dept create <org-id> <name>
            // vant teams dept list <org-id>
            const deptCmd = args[1];
            if (deptCmd === 'create') {
                const parsed = parseOptions(args.slice(2), new Set());
                const [deptOrgId, deptName] = parsed.positionals;
                if (!deptOrgId || !deptName || parsed.positionals.length !== 2) {
                    console.error('Usage: vant teams dept create <org-id> <name>');
                    process.exit(2);
                }
                bootOperator();
                const dept = teams.createDept(deptName, { org: deptOrgId });
                if (dept.error) { console.error('Error:', dept.error); process.exit(1); }
                console.log('Dept created:', dept.name, '(' + dept.id + ')');
            } else if (deptCmd === 'list') {
                const parsed = parseOptions(args.slice(2), new Set());
                const listOrgId = parsed.positionals[0];
                if (!listOrgId || parsed.positionals.length !== 1) {
                    console.error('Usage: vant teams dept list <org-id>');
                    process.exit(2);
                }
                const depts = teams.listDepts(listOrgId);
                console.log('Departments:', depts.length);
                depts.forEach(d => console.log('  -', d.name, '(' + d.id + ')'));
            } else {
                usageError('Usage: vant teams dept create|list');
            }
            break;
        }
            
        case 'team': {
            // vant teams team create <dept-id> <name>
            // vant teams team list <dept-id>
            const teamCmd = args[1];
            if (teamCmd === 'create') {
                const parsed = parseOptions(args.slice(2), new Set());
                const [teamDeptId, teamName] = parsed.positionals;
                if (!teamDeptId || !teamName || parsed.positionals.length !== 2) {
                    console.error('Usage: vant teams team create <dept-id> <name>');
                    process.exit(2);
                }
                bootOperator();
                const team = teams.createTeam(teamName, { dept: teamDeptId });
                if (team.error) { console.error('Error:', team.error); process.exit(1); }
                console.log('Team created:', team.name, '(' + team.id + ')');
            } else if (teamCmd === 'list') {
                const parsed = parseOptions(args.slice(2), new Set());
                const listDeptId = parsed.positionals[0];
                if (!listDeptId || parsed.positionals.length !== 1) {
                    console.error('Usage: vant teams team list <dept-id>');
                    process.exit(2);
                }
                const teamsList = teams.listTeams(listDeptId);
                console.log('Teams:', teamsList.length);
                teamsList.forEach(t => console.log('  -', t.name, '(' + t.id + ')'));
            } else {
                usageError('Usage: vant teams team create|list');
            }
            break;
        }
            
        case 'role': {
            // vant teams role create <team-id> <name> [--perms <perms>]
            const roleCmd = args[1];
            if (roleCmd === 'create') {
                const parsed = parseOptions(args.slice(2), new Set(['--perms']));
                const [roleTeamId, roleName] = parsed.positionals;
                if (!roleTeamId || !roleName || parsed.positionals.length !== 2) {
                    console.error('Usage: vant teams role create <team-id> <name> [--perms <perms>]');
                    process.exit(2);
                }
                const permsFlag = parsed.options['--perms'];
                const perms = permsFlag !== undefined ? permsFlag.split(',') : [];
                bootOperator();
                const role = await teams.createRole(roleName, { team: roleTeamId, permissions: perms });
                if (role.error) { console.error('Error:', role.error); process.exit(1); }
                console.log('Role created:', role.name, '(' + role.id + ')');
                console.log('  Permissions:', role.permissions);
            } else {
                usageError('Usage: vant teams role create <team-id> <name> [--perms <perms>]');
            }
            break;
        }
            
        case 'assign': {
            // vant teams assign <agent-id> <org-id> [--dept <id>] [--team <id>] [--role <id>]
            const parsed = parseOptions(args.slice(1), new Set(['--dept', '--team', '--role']));
            const [assignAgentId, assignOrgId] = parsed.positionals;
            if (!assignAgentId || !assignOrgId || parsed.positionals.length !== 2) {
                console.error('Usage: vant teams assign <agent-id> <org-id> [--dept <id>] [--team <id>] [--role <id>]');
                process.exit(2);
            }
            bootOperator();
            const assignment = teams.assign(assignAgentId, {
                org: assignOrgId,
                dept: parsed.options['--dept'],
                team: parsed.options['--team'],
                role: parsed.options['--role']
            });
            if (assignment && assignment.error) { console.error('Error:', assignment.error); process.exit(1); }
            console.log('Assigned:', assignAgentId);
            console.log('  Org:', assignment.org);
            console.log('  Dept:', assignment.dept);
            console.log('  Team:', assignment.team);
            console.log('  Role:', assignment.role);
            break;
        }
            
        case 'perms': {
            // vant teams perms <agent-id> <permission>
            const parsed = parseOptions(args.slice(1), new Set());
            const [permAgentId, permission] = parsed.positionals;
            if (!permAgentId || !permission || parsed.positionals.length !== 2) {
                console.error('Usage: vant teams perms <agent-id> <permission>');
                process.exit(2);
            }
            const hasPerm = teams.hasPermission(permAgentId, permission);
            console.log('Has', permission + ':', hasPerm ? 'YES' : 'NO');
            break;
        }
            
        default:
            if (!cmd) {
                console.log(`vant teams - Organization management

Usage:
  vant teams create <name> [--plan <plan>]
  vant teams list
  vant teams get <id>
  vant teams dept create <org-id> <name>
  vant teams dept list <org-id>
  vant teams team create <dept-id> <name>
  vant teams team list <dept-id>
  vant teams role create <team-id> <name> [--perms <perms>]
  vant teams assign <agent-id> <org-id> [--dept <id>] [--team <id>] [--role <id>]
  vant teams perms <agent-id> <permission>`);
                return;
            }
            usageError('Unknown teams command: ' + cmd);
    }
}

main().catch((e) => {
    console.error('teams: ' + ((e && e.message) || e));
    process.exit(1);
});
