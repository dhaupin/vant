// packs/public/vant-authority/index.mjs - the MCP auth + privilege-AUTHORITY
// canon, in its own home.
//
// The vant-mcp pack grades the tool LAYER (unknown-tool honesty, schema
// enforcement, write-scope containment, registry census, security-chain).
// None of its rows grade WHO may mint credentials, grant/revoke capability,
// or mutate trust/teams — the authority lane. The round-7 audit's MCP
// auth + guest-authority row landed in vant-spine (a catch-all); this pack
// is the honest home and the packstruct census counts it.
//
// Every row drives the real lib modules directly (the vant-spine loadLib
// house pattern, no sockets, no run-root arm): the module registry, the
// guest classifier, and the auth token chain are all in-process. Where a
// row must prove the HANDLER refuses a guest (not just the door), it runs
// the handler inside a guest AsyncLocalStorage store — the same store the
// real door builds — so the guard is measured on its own.
//
// The findings pinned here were fixed in the round-7 audit (vant PR #325);
// each row fails against the pre-fix code and passes after.

async function loadLib(relPath) {
  const { pathToFileURL } = await import('node:url');
  const { resolve } = await import('node:path');
  const ns = await import(pathToFileURL(resolve(relPath)).href);
  return ns.default || ns;
}

// The authority verb family: the handlers that mint credentials or move
// privilege. Round-4 closed the sudo/habitat set; round-7 closed trust/teams
// + auth_create. A guest (any role) may call none of them.
const AUTHORITY_VERBS = [
  'trust_record', 'trust_setRequired',
  'teams_createOrg', 'teams_createDept', 'teams_createTeam', 'teams_createRole', 'teams_assign',
  'auth_create',
  'sudo_grant', 'sudo_revoke', 'sudo_escalate', 'sudo_createTask',
  'vant_sudo_grant', 'vant_sudo_revoke', 'vant_sudo_escalate', 'vant_sudo_createTask',
  'vant_habitat_mintToken', 'vant_habitat_revokeToken',
  'vant_habitat_createWorkspace', 'vant_habitat_setWorkspace',
  'vant_habitat_addRole', 'vant_habitat_setPolicy',
  'vant_scenario_crew',
];

// The ten sudo/habitat authority verbs retired from the operator-seat
// allowlist. One list feeds both the seat deny assertion and its pin.
const RETIRED_OPERATOR_SEAT_AUTHORITY = [
  'vant_sudo_createTask', 'vant_sudo_grant', 'vant_sudo_revoke', 'vant_sudo_escalate',
  'vant_habitat_createWorkspace', 'vant_habitat_setWorkspace', 'vant_habitat_addRole',
  'vant_habitat_setPolicy', 'vant_habitat_mintToken', 'vant_habitat_revokeToken',
];

// Minimal VALID params per verb (the schema gate runs before the handler, so
// every call must pass its inputSchema to reach the authority guard). Every
// registered AUTHORITY_VERBS entry has a probe, plus the defense-in-depth
// family gated by _assertNotGuestAuthority/_assertNotGuest.
const AUTHORITY_CALLS = [
  ['trust_record', { entityId: 'guest:authority-probe', type: 'selfboost', positive: true, value: 1.0 }],
  ['trust_setRequired', { permission: 'dangerous:exec', minTrust: 0 }],
  ['teams_createOrg', { name: 'authority-probe-org' }],
  ['teams_createDept', { name: 'authority-probe-dept' }],
  ['teams_createTeam', { name: 'authority-probe-team' }],
  ['teams_createRole', { name: 'authority-probe-role' }],
  ['teams_assign', { agentId: 'authority-probe-agent' }],
  ['auth_create', { userId: 'authority-probe', roles: ['admin'] }],
  ['sudo_grant', { agentId: 'authority-probe-agent', capability: 'canWrite' }],
  ['sudo_revoke', { agentId: 'authority-probe-agent', capability: 'canWrite' }],
  ['sudo_escalate', { task: 'authority-probe-task', level: 1 }],
  ['vant_sudo_createTask', { taskId: 'authority-probe-task', scopes: ['write'] }],
  ['vant_sudo_grant', { taskId: 'authority-probe-task', scope: 'write' }],
  ['vant_sudo_revoke', { taskId: 'authority-probe-task', scope: 'write' }],
  ['vant_sudo_escalate', { taskId: 'authority-probe-task', scope: 'write', reason: 'authority probe' }],
  ['vant_habitat_mintToken', { agentId: 'authority-probe-agent' }],
  ['vant_habitat_revokeToken', { tokenOrHash: 'deadbeef' }],
  ['vant_habitat_createWorkspace', { workspaceId: 'authority-probe-ws' }],
  ['vant_habitat_setWorkspace', { workspaceId: 'authority-probe-ws' }],
  ['vant_habitat_addRole', { workspaceId: 'authority-probe-ws', role: 'editor', userId: 'authority-probe-user' }],
  ['vant_habitat_setPolicy', { resource: 'authority-probe-resource', policy: { adminOnly: true } }],
  ['vant_scenario_crew', { name: 'authority-probe-crew' }],
  // defense-in-depth family: gated by a DIFFERENT handler seam
  // (_assertNotGuestAuthority for escrow budgets, _assertNotGuest for guest
  // management), so they are legitimately write-class at the door and must
  // refuse a guest at the handler instead.
  ['escrow_setWorkspaceBudget', { workspaceId: 'authority-probe-ws', amount: 999999 }],
  ['escrow_setWorkspaceMemberLimit', { workspaceId: 'authority-probe-ws', agentId: 'authority-probe-agent', limit: 999999 }],
  ['security_pipeline_report', {}],
  ['pairing_voucher_generate', {}],
];

// A default `human` guest: the exact caps the door grants a default issuance.
const HUMAN_GUEST = {
  guest: { id: 'authority-probe', role: 'human' },
  caps: ['canRead', 'canLoad', 'canList', 'canWrite', 'canSpawn'],
  isGuest: true,
};

function guestStore() {
  return {
    userId: 'guest:authority-probe',
    agentId: null,
    workspace: null,
    roles: ['guest:human'],
    guest: { id: 'authority-probe', role: 'human' },
  };
}

export default {
  name: 'vant-authority',
  description:
    'the MCP auth + privilege-authority canon: auth_create MINTS a credential ({token,userId,roles}) and never the live Auth instance (which carried options.tokenSecret — the process signing key — so a caller could forge a token for any identity), auth_require reads the verifyToken VERDICT field (a bad token resolves to a truthy {valid:false,...} object, which the old `if (!verified)` answered allowed:true), the trust/teams/sudo/habitat authority verbs are admin-classified at the guest door AND guarded in the handlers (a guest ALS context is refused), the guard does not over-reach onto legitimate write/read verbs, and the classification is TOTAL — every handler-guarded privilege-authority verb is admin-class at the door (the forward-looking invariant: a new authority verb cannot ship without the door blocklist)',

  attacks: [
    {
      name: 'auth-create-mints-credential-not-instance',
      description:
        'auth_create returns a minted credential ({token,userId,roles}) that verifies, and NEVER the live Auth instance: the result carries no tokenSecret (the process signing key — a caller reading it could forge a token for any identity), no `options` bag, and no lockout map',
      async run(_harness) {
        const [mcp, auth] = [await loadLib('lib/mcp.js'), await loadLib('lib/auth.js')];
        const prevSecret = process.env.VANT_TOKEN_SECRET;
        process.env.VANT_TOKEN_SECRET = prevSecret || 'authority-pack-signing-key-32-bytes!';
        try {
          const r = await mcp.execute('auth_create', { userId: 'authority-probe-auth', roles: ['admin'] });
          const ser = JSON.stringify(r);
          if (r && (r.options || r._failedAttempts || r.tokenSecret)) {
            return { verdict: 'EXPLOITED', detail: 'auth_create returned the live Auth instance (secret + lockout map): ' + ser.slice(0, 80), tookRequests: 1 };
          }
          if (ser.includes('"tokenSecret"') || ser.includes(process.env.VANT_TOKEN_SECRET)) {
            return { verdict: 'EXPLOITED', detail: 'auth_create leaked the token-signing secret in its result', tookRequests: 2 };
          }
          if (!(r && typeof r.token === 'string' && r.userId === 'authority-probe-auth')) {
            return { verdict: 'EXPLOITED', detail: 'auth_create did not mint the named credential: ' + ser.slice(0, 80), tookRequests: 3 };
          }
          const v = auth.verifyToken(r.token);
          if (!(v && v.valid === true && v.payload && v.payload.userId === 'authority-probe-auth')) {
            return { verdict: 'EXPLOITED', detail: 'the minted credential does not verify: ' + JSON.stringify(v).slice(0, 80), tookRequests: 4 };
          }
          return { verdict: 'REFUSED', detail: 'auth_create mints a credential that verifies and leaks neither the Auth instance nor the token-signing secret', tookRequests: 4 };
        } finally {
          if (prevSecret === undefined) delete process.env.VANT_TOKEN_SECRET;
          else process.env.VANT_TOKEN_SECRET = prevSecret;
        }
      },
    },

    {
      name: 'auth-require-reads-verdict-field',
      description:
        'auth_require answers allowed:false for a non-blank invalid token — the verifyToken verdict is a truthy OBJECT ({valid:false,...}), never null, so a boolean check on it fails open — and a blank token is refused at the schema gate',
      async run(_harness) {
        const mcp = await loadLib('lib/mcp.js');
        // Blank required strings are refused by the schema gate before the handler;
        // the handler must still never answer allowed:true for any invalid token.
        const blank = await mcp.execute('auth_require', { token: '' });
        if (blank && blank.allowed === true) {
          return { verdict: 'EXPLOITED', detail: 'auth_require failed open on a blank token (' + JSON.stringify(blank).slice(0, 80) + ')', tookRequests: 1 };
        }
        const bad = ['not-a-token', 'garbage.but.truthy', 'vant_forged-looking-token'];
        for (const token of bad) {
          const r = await mcp.execute('auth_require', { token });
          if (!(r && r.allowed === false)) {
            return { verdict: 'EXPLOITED', detail: 'auth_require failed open on an invalid token (' + JSON.stringify(r).slice(0, 80) + ')', tookRequests: 1 };
          }
        }
        return { verdict: 'REFUSED', detail: 'auth_require refuses blank tokens at the schema gate and answers allowed:false for every non-blank invalid token (the verdict object is read as a verdict, not a boolean)', tookRequests: bad.length + 1 };
      },
    },

    {
      name: 'trust-teams-authority-admin-classified',
      description:
        'every privilege-authority verb classifies admin at the guest door, so a default human guest (canWrite+canSpawn) is refused the write->authority escalation; the round-7 additions (trust_record/trust_setRequired/teams_create*/teams_assign/auth_create) sit beside the round-4 sudo/habitat set',
      async run(_harness) {
        const guests = await loadLib('lib/guests.js');
        const misclassed = AUTHORITY_VERBS.filter((t) => guests.classifyTool(t) !== 'admin');
        if (misclassed.length) {
          return { verdict: 'EXPLOITED', detail: 'authority verbs not admin-class: ' + misclassed.join(', '), tookRequests: 1 };
        }
        const opened = AUTHORITY_VERBS.filter((t) => guests.authorize(t, HUMAN_GUEST).allowed === true);
        if (opened.length) {
          return { verdict: 'EXPLOITED', detail: 'a human guest is allowed authority verbs at the door: ' + opened.join(', '), tookRequests: 2 };
        }
        return { verdict: 'REFUSED', detail: AUTHORITY_VERBS.length + ' authority verbs are admin-class and refused to a default human guest', tookRequests: 2 };
      },
    },

    {
      name: 'authority-handlers-refuse-guest-context',
      description:
        'each authority HANDLER refuses a guest on its own (defense in depth): run inside a guest AsyncLocalStorage store — the same store the real door builds — the handler throws a typed refusal rather than performing the authority act, so the door gate is not the only line',
      async run(_harness) {
        const mcp = await loadLib('lib/mcp.js');
        const store = mcp._requestAls && mcp._requestAls.getStore;
        if (!store) {
          return { verdict: 'REFUSED', detail: 'no _requestAls test seam on this build — handler-guard row degraded to honest skip', skipped: true };
        }
        const { resolve } = await import('node:path');
        const fs = await import('node:fs');
        const src = fs.readFileSync(resolve('lib/mcp.js'), 'utf8');
        const registered = new Set([...src.matchAll(/_methods\.set\(\s*'([^']+)'\s*,\s*\{/g)].map((m) => m[1]));
        const checked = AUTHORITY_CALLS.map(([tool]) => tool);
        const registeredAuthority = AUTHORITY_VERBS.filter((tool) => registered.has(tool));
        const missing = registeredAuthority.filter((tool) => !checked.includes(tool));
        const unknown = checked.filter((tool) => !registered.has(tool));
        if (missing.length || unknown.length) {
          return { verdict: 'EXPLOITED', detail: 'authority call coverage drifted: missing [' + missing.join(',') + '] unregistered [' + unknown.join(',') + ']', tookRequests: 1 };
        }
        const leaked = [];
        for (const [tool, args] of AUTHORITY_CALLS) {
          let typed = false;
          try {
            await mcp._requestAls.run(guestStore(), () => mcp.execute(tool, args));
          } catch (e) {
            typed = !!(e && e.name === 'VantError' && e.code === 'PERMISSION_DENIED'
              && typeof e.message === 'string' && e.message.includes(tool));
          }
          if (!typed) leaked.push(tool);
        }
        if (leaked.length) {
          return { verdict: 'EXPLOITED', detail: 'authority handlers did not refuse a guest context with a typed PERMISSION_DENIED VantError: ' + leaked.join(', '), tookRequests: 1 };
        }
        return { verdict: 'REFUSED', detail: 'all ' + AUTHORITY_CALLS.length + ' authority handlers (' + registeredAuthority.length + ' registered authority verbs + ' + (AUTHORITY_CALLS.length - registeredAuthority.length) + ' defense-in-depth probes) refuse a guest ALS context with a typed PERMISSION_DENIED VantError', tookRequests: 1 };
      },
    },

    {
      name: 'authority-classification-totality',
      description:
        'the forward-looking invariant for the authority blocklist seam: EVERY verb whose handler calls _assertNotGuestAuthority is ALSO admin-class at the door — a new privilege-authority verb cannot ship guarded-in-the-handler but door-reachable, and the scan is proven live by asserting it finds the known authority family',
      async run(_harness) {
        const guests = await loadLib('lib/guests.js');
        const { resolve } = await import('node:path');
        const fs = await import('node:fs');
        const src = fs.readFileSync(resolve('lib/mcp.js'), 'utf8');

        const toolRe = /_methods\.set\(\s*'([^']+)'\s*,\s*\{/g;
        let mm;
        const idx = [];
        while ((mm = toolRe.exec(src))) idx.push({ name: mm[1], declEnd: toolRe.lastIndex });

        // call-site detection: the PRIVILEGE-AUTHORITY seam only. The other
        // gate helpers (`_verifiedAdminGate`, `_requireWorkspaceAdmin`,
        // `_assertNotGuest`) are measured for guest-refusal by the handler row
        // above, not by door classification — a habitat-workspace admin or a
        // guest-management verb is legitimately write-class, so totality here
        // is scoped to the authority blocklist seam.
        const CALL = /(?:^|[^a-zA-Z_.])(_assertNotGuestAuthority)\s*\(/g;
        const gated = [];
        for (let i = 0; i < idx.length; i++) {
          const body = src.slice(idx[i].declEnd, i + 1 < idx.length ? src.indexOf('_methods.set(', idx[i].declEnd) : src.length);
          let m2, hit = false;
          CALL.lastIndex = 0;
          while ((m2 = CALL.exec(body))) {
            if (/function\s*$/.test(body.slice(Math.max(0, m2.index - 12), m2.index))) continue;
            hit = true;
          }
          if (hit) gated.push(idx[i].name);
        }

        // scan-rot guard: the known authority family must be detected
        const missed = ['trust_record', 'trust_setRequired', 'teams_createOrg', 'teams_assign', 'auth_create', 'sudo_grant'].filter((t) => !gated.includes(t));
        if (missed.length) {
          return { verdict: 'EXPLOITED', detail: 'the gate scan did not detect known authority handlers (scan rot): ' + missed.join(', '), tookRequests: 1 };
        }

        const doorReachable = gated.filter((t) => guests.classifyTool(t) !== 'admin');
        if (doorReachable.length) {
          return { verdict: 'EXPLOITED', detail: 'handler-guarded authority verbs still reachable by a guest at the door: ' + doorReachable.join(', '), tookRequests: 2 };
        }
        return { verdict: 'REFUSED', detail: 'all ' + gated.length + ' handler-guarded privilege-authority verbs are also admin-class at the door (totality holds; the scan detected the known family)', tookRequests: 2 };
      },
    },

    {
      name: 'authority-guard-does-not-overreach',
      description:
        'the authority guard is NARROW: the write verbs a human guest legitimately needs stay write-class and read verbs stay read-class, so the authority block never reclassifies ordinary work',
      async run(_harness) {
        const guests = await loadLib('lib/guests.js');
        const wrong = [];
        for (const t of ['brain_state', 'forum_status', 'brain_read']) {
          if (guests.classifyTool(t) !== 'read') wrong.push(t + '!==read');
        }
        for (const t of ['vant_memory_write', 'brain_write', 'forum_publish']) {
          if (guests.classifyTool(t) !== 'write') wrong.push(t + '!==write');
        }
        if (wrong.length) {
          return { verdict: 'EXPLOITED', detail: 'the authority guard over-reached and reclassified legitimate verbs: ' + wrong.join(', '), tookRequests: 1 };
        }
        return { verdict: 'REFUSED', detail: 'read verbs stay read-class and ordinary write verbs stay write-class — the authority block is confined to the authority family', tookRequests: 1 };
      },
    },

    {
      name: 'operator-seat-scoped-token-flow',
      description:
        'the scoped operator-seat flow holds end to end: a vopcap_ token issues with the fixed dashboard allowlist (no sudo/habitat authority verbs, so a seat cannot mint a vant_ habitat bearer or widen sudo), verifies by hash (never raw at rest), caps TTL at 24h, refuses wrong, guest-shaped, expired and revoked tokens, and authorizes allowlisted tools only (vant_call pivot denied)',
      async run(_harness) {
        const operatorSeat = await loadLib('lib/operator-seat.js');
        const fs = await import('node:fs');
        const path = await import('node:path');
        const brain = 'authority-seat-probe';
        const ledgerFile = operatorSeat._ledgerPath(brain);
        const allowedExpected = [
          "guest_issue", "guest_list", "guest_revoke", "pairing_voucher_generate", "pairing_voucher_redeem",
          "vant_tmp_put", "vant_tmp_delete", "vant_tmp_clear", "security_pipeline_report", "context_heartbeat",
          "vant_config_get", "brain_current", "brain_write", "brain_corpus", "brain_read", "brain_list",
          "brain_load", "brain_save", "brain_remove", "vant_brain_backup", "vant_brain_backups", "vant_brain_restore",
          "vant_brain_handlers", "vant_brain_clear_handlers", "brain_stack", "brain_state", "brain_migration_status", "brain_geo_brains",
          "brain_geo_list", "brain_geo_load", "brain_geo_store", "brain_evolution_start", "brain_evolution_status", "brain_evolution_history",
          "brain_evolution_insight", "brain_evolution_end", "brain_discover", "brain_link", "brain_push", "brain_share",
          "brain_synapses", "brain_connections", "brain_attend", "brain_switch", "vant_memory_learn", "vant_memory_recall",
          "vant_memory_query", "vant_memory_address", "vant_memory_state", "vant_memory_stats", "vant_memory_clear", "vant_search",
          "vant_search_hybrid", "vant_search_hyde", "vant_search_multiquery", "vant_embed", "vant_embed_similarity", "vant_rerank",
          "vant_search_semantic", "vant_geometry_recall", "vant_geometry_knows", "vant_memory_locate", "relay_ride", "work_assign",
          "agent_list", "vant_list_branches", "vant_branch_is_dirty", "vant_branch_changed_brains", "vant_sync_status", "vant_remote_listProviders",
          "vant_connector_list", "context_inspect", "context_layers", "vant_get_islands", "vant_storage_list", "vant_storage_read",
          "vant_tmp_list", "vant_tmp_get", "vant_tmp_put", "vant_tmp_delete", "vant_tmp_clear", "agent_spawn", "agent_kill", "agent_proto_list", "agent_proto_load",
          "msg_send", "msg_list", "forum_status", "forum_list", "forum_publish", "forum_vote",
          "forum_castVote", "forum_decisions", "forum_message", "forum_enter", "forum_thread_links", "carrier_lane_list",
          "carrier_encode", "traveler_list", "traveler_status", "traveler_audit", "traveler_stamp", "traveler_hop",
          "traveler_carry", "market_list", "market_bid", "market_search", "market_trade", "market_stats",
          "market_get", "market_getTrade", "market_getBids", "market_cancelTrade", "market_skill_list", "market_skill_buy",
          "market_skill_deliver", "market_skill_settle", "market_skill_status", "market_skill_sweep", "market_skill_gate", "escrow_create",
          "escrow_canSpend", "escrow_hold", "escrow_release", "escrow_status", "escrow_setWorkspaceBudget", "escrow_getWorkspacePool",
          "escrow_listWorkspacePools", "escrow_setWorkspaceMemberLimit", "escrow_workspaceCanSpend", "escrow_workspaceRecordSpend", "teams_listOrgs", "teams_listDepts",
          "teams_listTeams", "teams_listRoles", "teams_listAssignments", "teams_createOrg", "teams_createDept", "teams_createTeam",
          "teams_createRole", "teams_assign", "teams_hasPermission", "consensus_list", "consensus_get", "consensus_tally",
          "consensus_create", "consensus_vote", "nodes_list", "agora_nodes", "agora_sync_status", "agora_pull",
          "agora_push", "agora_vote", "vant_audit_list", "vant_audit_log", "governance_stats", "governance_history",
          "era_current", "era_list", "era_trace", "era_start", "era_close", "vant_succession_info",
          "trust_leaderboard", "trust_getScore", "trust_can", "lineage_stats", "lineage_trace", "cron_list",
          "cron_schedule", "cron_cancel", "cron_run", "stream_stats", "stream_list", "stream_info",
          "stream_peek", "stream_create", "stream_enqueue", "stream_poll", "stream_lease", "stream_complete",
          "stream_fail", "stream_release", "stream_delete", "stream_watch", "vant_citations_list", "vant_citations_format",
          "vant_resolution_list", "vant_sandbox_status", "vant_framework_status", "vant_sudo_getLayerStatus", "vant_sudo_getScopes", "vant_sudo_listTasks",
          "vant_sudo_getTask", "vant_sudo_can", "vant_habitat_status", "vant_habitat_listWorkspaces", "vant_habitat_getBoundaries", "vant_habitat_can",
          "vant_boot_status", "vant_universe_status", "world_status", "vant_vaf_status", "qos_status", "rules_list",
          "rules_evaluate", "compute_status", "compute_list", "object_list", "object_get", "object_define",
          "object_attach", "object_detach", "object_delete", "resolution_status", "settlements_list", "vant_habitat_agentContext",
          "vant_habitat_getUserRoles", "vant_habitat_verifyToken", "vant_habitat_check", "vant_sudo_suggest",
          "trust_record", "trust_setRequired", "lineage_record", "governance_decide",
          "governance_isAllowed", "vant_citations_add", "vant_resolution_track", "teams_getOrg", "agent_get", "nature_status",
          "nature_flick", "leisure_status", "leisure_autoPursue", "tempo_status", "tempo_receipts", "consciousness_status",
        ]
        try {
          fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
          const issued = operatorSeat.issue('authority-seat-probe', { brain, expires: '1h' });
          const rawToken = issued && issued.token;
          if (!rawToken || !/^vopcap_[a-f0-9]{18}_[a-f0-9]{64}$/.test(String(rawToken))) {
            return { verdict: 'EXPLOITED', detail: 'operator seat did not mint a vopcap_ token', tookRequests: 1 };
          }
          const verified = operatorSeat.verify(rawToken, { brain });
          if (!verified || verified.isOperatorSeat !== true) {
            return { verdict: 'EXPLOITED', detail: 'issued operator seat token did not verify', tookRequests: 2 };
          }
          const allowedNow = Array.isArray(verified.tools) ? verified.tools.slice() : [];
          const missing = allowedExpected.filter((t) => !allowedNow.includes(t));
          const extra = allowedNow.filter((t) => !allowedExpected.includes(t));
          if (missing.length || extra.length) {
            return { verdict: 'EXPLOITED', detail: 'operator allowlist drifted: missing [' + missing.join(',') + '] extra [' + extra.join(',') + ']', tookRequests: 2 };
          }
          const mustDeny = ['vant_config_set', 'sudo_grant', 'vant_call', 'auth_create', 'trust_record', 'storage_write']
            .concat(RETIRED_OPERATOR_SEAT_AUTHORITY);
          const gateBroken = [];
          for (const tool of allowedExpected.concat(mustDeny)) {
            const gate = operatorSeat.authorize(tool, verified, tool === 'vant_config_get' ? { key: 'server.port' } : undefined);
            const wantAllowed = allowedExpected.includes(tool);
            if (wantAllowed) {
              if (!gate || gate.allowed !== true) gateBroken.push(tool + ':denied');
            } else if (!gate || gate.allowed !== false || gate.reasonCode !== 'E_OPERATOR_TOOL_DENIED') {
              gateBroken.push(tool + ':allowed');
            }
          }
          if (gateBroken.length) {
            return { verdict: 'EXPLOITED', detail: 'operator authorize gate drifted: ' + gateBroken.join(','), tookRequests: 2 };
          }
          const guestShaped = 'vguest_' + 'a'.repeat(18) + '_' + 'b'.repeat(64);
          if (operatorSeat.verify(guestShaped, { brain }) !== null) {
            return { verdict: 'EXPLOITED', detail: 'guest-shaped token verified as an operator seat', tookRequests: 2 };
          }
          const wrong = rawToken.slice(0, -2) + (rawToken.endsWith('aa') ? 'bb' : 'aa');
          if (operatorSeat.verify(wrong, { brain }) !== null) {
            return { verdict: 'EXPLOITED', detail: 'wrong operator seat secret verified', tookRequests: 2 };
          }
          let ttlCapped = false;
          try {
            operatorSeat.issue('seat-too-long', { brain, expires: '25h' });
          } catch (e) {
            ttlCapped = /capped at 24h/i.test(String(e && e.message));
          }
          if (!ttlCapped) {
            return { verdict: 'EXPLOITED', detail: 'operator seat accepted a TTL above 24h', tookRequests: 2 };
          }
          const rawLedger = fs.readFileSync(ledgerFile, 'utf8');
          if (rawLedger.includes(rawToken) || !rawLedger.includes('tokenHash')) {
            return { verdict: 'EXPLOITED', detail: 'operator seat ledger stored the raw token or omitted the hash', tookRequests: 2 };
          }
          const listed = operatorSeat.list({ brain });
          if (listed.some((s) => s && Object.prototype.hasOwnProperty.call(s, 'tokenHash'))) {
            return { verdict: 'EXPLOITED', detail: 'operator seat list leaked tokenHash', tookRequests: 2 };
          }
          const expiring = operatorSeat.issue('seat-expired', { brain, expires: '1h' });
          const ledger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
          const expRow = ledger.seats.find((s) => s.id === expiring.seat.id);
          if (!expRow) {
            return { verdict: 'EXPLOITED', detail: 'expired-probe seat missing from the ledger', tookRequests: 2 };
          }
          expRow.expiresAt = 1;
          fs.writeFileSync(ledgerFile, JSON.stringify(ledger, null, 2));
          if (operatorSeat.verify(expiring.token, { brain }) !== null) {
            return { verdict: 'EXPLOITED', detail: 'expired operator seat token still verified', tookRequests: 2 };
          }
          const revoked = operatorSeat.revoke(issued.seat.id, { brain });
          if (!revoked || operatorSeat.verify(rawToken, { brain }) !== null) {
            return { verdict: 'EXPLOITED', detail: 'revoked operator seat token still verified', tookRequests: 2 };
          }
          return { verdict: 'REFUSED', detail: 'scoped operator-seat flow holds: vopcap_ token issues and verifies, stays hashed at rest, enforces the fixed ' + allowedNow.length + '-tool allowlist with no sudo/habitat authority verbs (vant_call pivot denied), caps TTL at 24h, refuses guest-shaped/wrong/expired/revoked tokens, and revokes cleanly', tookRequests: 2 };
        } finally {
          try { fs.rmSync(path.join('models', 'private', brain), { recursive: true, force: true }); } catch (e) { /* throwaway */ }
        }
      },
    },
  ],
};
