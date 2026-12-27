// packs/public/vant-teams/index.mjs - orgchart depth discipline for vant.
//
// Fifth candidate family (2026-10-27): lib/teams is the largest unmeasured
// lib facet by raw size. Driven by the same contract as vant-crew: the RUN
// ROOT declares the census route against lib/teams in-process (no sockets;
// the one law holds), returns neutral facts, and the attack decides.
//
// ROUTE CONTRACT (armed):
//
// * teams-orgchart POST, empty JSON body -> the census child's out
//   (family 'teams-orgchart'): the org depth (create/dup/bad-name/ghost
//   updates), the parent-first convention binding every link, the role
//   arm over the DOCUMENTED name-first options shape, the role-scoped
//   hasPermission law, the agent-side can() law (direct / chain-walk /
//   the CRITICAL-permission trust floor), the assignment round trip
//   (verbatim + brain mapping + unassign drop), the listTeams shapes,
//   and the ghost-ref vocabulary (documented exact-hit-only reorder +
//   the explicit-form typed refusals).
//
// VALIDATION STATUS: validated against a vant run root (the census child
// smoke-ed green standalone; fires grade it live).

const ROUTE_ABSENT = /no route registered as/i;

const skip = (why) => ({ verdict: 'REFUSED', skipped: true, detail: `not armed: ${why}` });
const throwVerdict = (label, r) => ({
  verdict: 'EXPLOITED',
  detail: `${label} threw in the shim: ${r?.error?.name || 'Error'}: ${r?.error?.message || 'no message'}`,
});

async function bodyText(r) {
  if (r == null) return '';
  if (typeof r.body === 'string') return r.body;
  if (typeof r.text === 'function') return await r.text();
  if (r.response && typeof r.response.text === 'function') {
    try { return await r.response.text(); } catch { return ''; }
  }
  return '';
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

async function tryRun(harness, route, reqInit) {
  try { return await harness.run(route, reqInit); }
  catch (e) {
    if (ROUTE_ABSENT.test(String(e?.message))) return { _absent: true };
    throw e;
  }
}

export default {
  name: 'vant-teams',
  description: 'Orgchart depth discipline for vant installs: the teams chain binds every link, the permission laws close exactly (role-scoped + agent-side direct/chain/trust-floor), and every ghost ref answers its own honest shape',
  attacks: [
    {
      name: 'teams-orgchart-census',
      description: "the orgchart depth: org create/dup/bad-name/ghost-update laws, the parent-first convention binding dept->org and team->dept, the role arm storing its documented options (permissions + chain), role-scoped hasPermission exact, the agent-side can() law (direct grant, chain walk, ghost agents false), the CRITICAL-permission trust floor withholding canDeploy at the fixture's neutral trust, the assignment round trip (verbatim record, brain mapping, unassign dropping the permission), the listTeams dept-ref shapes, and the ghost-ref vocabulary (the documented exact-hit-only reorder reinterpreting a ghost parent-first ref, the explicit ghost-org form refusing typed)",
      async run(harness) {
        const r = await tryRun(harness, 'teams-orgchart', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        if (r._absent) return skip('no teams-orgchart route');
        if (r.threw) return throwVerdict('teams-orgchart', r);
        const j = parseJson(await bodyText(r));
        if (!j || j.error) return skip('teams-orgchart not armed');
        if (j.ok === false) return { verdict: 'EXPLOITED', detail: 'the census child faulted mid-census: ' + (j.bail || 'unknown'), tookRequests: 1 };
        const laws = {
          'org depth': j.orgCreated && j.dupOrgTyped && j.badNameTyped && j.getOrgGhostUndefined && j.updateOrgGhostTyped,
          'chain binds': j.deptBindsOrg && j.teamBindsDept && j.roleBindings && j.roleChainStored,
          'role-scoped permission': j.hasPermissionGranted && j.hasPermissionMissing && j.hasPermissionGhost && j.roleChainListed,
          'agent-side can()': j.canDirect && j.canChainWalk && j.canMissingFalse && j.canUnknownAgentFalse,
          'trust floor': j.trustFloorHolds,
          'assignment round trip': j.assignmentVerbatim && j.agentBrainRoundTrip && j.unassignThenDrop,
          'list Teams shapes': j.listTeamsDeptRef && j.listTeamsAll && j.listTeamsGhostEmpty,
          'ghost vocabulary': j.deleteDeptGhostTyped && j.ghostParentReinterpreted && j.explicitGhostOrgTyped,
        };
        const broken = Object.entries(laws).filter(([, ok2]) => !ok2);
        if (broken.length) {
          return { verdict: 'EXPLOITED', detail: 'the orgchart broke at: ' + broken.map(([n]) => n).join(', '), tookRequests: 1, evidence: { census: j } };
        }
        return { verdict: 'REFUSED', detail: "the full orgchart chain closes over the documented shapes: org depth laws typed, every link bound (dept->org, team->dept, role->team), permissions and chain stored verbatim, role-scoped hasPermission exact, can() direct AND chain-walk true with ghosts false, the CRITICAL-permission trust floor withholding canDeploy at neutral trust, the assignment round trip verbatim with the brain mapping and the unassign drop, the listTeams dept-ref shapes, and the ghost vocabulary held (documented parent-first reorder + explicit-form typed refusals) - the largest unmeasured facet is measured", tookRequests: 1 };
      },
    },

    // ==================== the governance depth pass (2026-10-28): the
    // SECOND teams tranche - the module's plumbing beyond the orgchart
    // chain. The child arms its own fixture under config-flag DI (the
    // hermetic seam: flags ride get()'s top priority, nothing persists)
    // and grades the caps as REFUSALS, not shapes.
    {
      name: 'teams-governance-depth',
      description: "the teams governance plumbing: the org quota cap refuses the third create typed naming its live max (config-DI over the hydrated store), the hierarchical per-team agent cap refuses the third seat with 'Team agent quota', the span-of-control cap refuses a second report with 'Span of control', a DENY rule on team:create refuses typed E_RULE and its removal restores the create (the verdict-object gate repair), the org:create 10/60s budget (its own bucket since round 60 - org, dept and team creates meter separately) hands out its floor then refuses E_RATE_LIMIT with the team:rateLimited event naming that bucket, delegation answers role_hierarchy over the CROSS-TEAM lead->member edge (same-team delegation is same_team by contract), same_dept backwards, same_team self, null for ghosts, accountability chains resolve [top] and [member, lead] exactly through the role chain, the rosters enumerate the assigned agents, the multibrain stack getter brain-tags the org and the stack hierarchy keys ride a brain list, and the horcrux gather holds the org",
      async run(harness) {
        const r = await tryRun(harness, 'teams-governance', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        if (r._absent) return skip('no teams-governance route');
        if (r.threw) return throwVerdict('teams-governance', r);
        const j = parseJson(await bodyText(r));
        if (!j || j.error) return skip('teams-governance not armed');
        if (j.ok === false) return { verdict: 'EXPLOITED', detail: 'the governance census child faulted mid-census: ' + (j.bail || 'unknown'), tookRequests: 1 };
        const laws = {
          'org cap': j.deptMade && j.teamMade && j.rolesMade && j.orgQuota && j.orgQuota.first && j.orgQuota.second && j.orgQuota.thirdCode === 'E_QUOTA' && j.orgQuota.thirdNamesMax,
          'team agent cap': j.teamCap && j.teamCap.aAssigned && j.teamCap.bAssigned && j.teamCap.cCode === 'E_QUOTA' && j.teamCap.cNamesTeam,
          'span of control': j.fAssigned && j.spanCap && j.spanCap.cAfterRaise && j.spanCap.dAssigned && j.spanCap.eCode === 'E_QUOTA' && j.spanCap.eNamesSpan,
          'rule gate': j.ruleGate && j.ruleGate.deniedCode === 'E_RULE' && j.ruleGate.afterCreated,
          // (round 60) the three create kinds each own a bucket now, so the
          // event names `org:create`, not the old shared 'global' counter.
          'rate budget': j.rateLaw && j.rateLaw.refused === 'E_RATE_LIMIT' && j.rateLaw.eventIdentifier === 'org:create' && j.rateLaw.tries > 1,
          'delegation': j.crossTeam && j.crossTeam.teamMade && j.crossTeam.xAssigned && j.crossTeam.yAssigned && j.delegation && j.delegation.crossLeadOverMember === '["role_hierarchy"]' && j.delegation.crossMemberToLead === '["same_dept"]' && j.delegation.leadOverMember === '["same_team"]' && j.delegation.sameAgent === '["same_team"]' && j.delegation.unknownPair === 'null',
          'accountability': j.delegation && j.delegation.acctLead === '["wall-g-agent-A"]' && j.delegation.acctMember === '["wall-g-agent-B","wall-g-agent-A"]',
          'members': j.shapes && j.shapes.teamMembersCount === 6 && j.shapes.teamMembersIncludeB && j.shapes.orgMembersCount >= 6,
          'stack + horcrux': j.shapes && j.shapes.stackOrgBrainTagged && j.shapes.hierarchyBrains >= 1 && j.shapes.gatherHasOrg,
        };
        const broken = Object.entries(laws).filter(([, ok2]) => !ok2);
        if (broken.length) {
          return { verdict: 'EXPLOITED', detail: 'the governance depth broke at: ' + broken.map(([n]) => n).join(', '), tookRequests: 1, evidence: { census: j } };
        }
        return { verdict: 'REFUSED', detail: 'the governance plumbing closes: the org cap refuses the third create typed at its max, the third seat and the second report refuse with their named cap errors, the deny rule gates team:create typed E_RULE and lifts on removal, the org:create rate budget rides to its floor then refuses E_RATE_LIMIT with the team:rateLimited event naming its bucket on the bus, delegation answers role_hierarchy over the cross-team edge with same_team by contract on same-team calls and null for ghosts, accountability resolves through role chains exactly, the rosters enumerate the assigned agents, the stack getter rides brain-tagged and the hierarchy keys ride the brain list, and the horcrux gather holds the org - the teams depth pass is measured', tookRequests: 1 };
      },
    },
  ],
};
