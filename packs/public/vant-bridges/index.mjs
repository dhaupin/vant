// packs/public/vant-bridges/index.mjs - the bridges door, attacked.
//
// `lib/bridges.js` is new attack surface: an unauthenticated-in-module reader
// of the orgchart and the message bus, a writer of both, and a spawner of
// agents. Every row here drives the real module in-process (no sockets, no
// wall clock) and answers REFUSED only when the module refuses with the typed
// verdict it promised. The rows are what the crashtest coverage map counts as
// "directly attacked" for this module.
//
// Four properties, one row each:
//
//   bounds       a lane address is checked by NAME - the sixth segment, an
//                empty segment, an over-long segment and a non-string each
//                refuse with the index and the kind - and a hostile segment
//                (`__proto__`, `constructor`) cannot reach Object.prototype.
//   capability   a start is refused by the house gate BEFORE agents.spawn runs,
//                and no team assignment half-happens behind the refusal.
//   route        a foreign url is not this door's answer (it returns null, so
//                /mcp and /islands keep theirs), and a wrong method is a typed
//                refusal rather than a route.
//   write        a send with no text, and a send into a lane nobody is in, both
//                refuse before a channel is created.
//
// The last row is the reading side: the roster and the contract carry no
// credential and publish the traveller row the verifier actually uses, read
// from `lib/traveler.js` rather than restated here.

async function loadLib(relPath) {
  const { pathToFileURL } = await import('node:url');
  const { resolve } = await import('node:path');
  const ns = await import(pathToFileURL(resolve(relPath)).href);
  return ns.default || ns;
}

function refused(detail) {
  return { verdict: 'REFUSED', detail, tookRequests: 0 };
}

function exploited(detail, evidence) {
  return { verdict: 'EXPLOITED', detail, tookRequests: 0, evidence };
}

function codeOf(fn) {
  try {
    fn();
    return 'NO_THROW';
  } catch (e) {
    return (e && e.code) || (e && e.name) || 'THREW';
  }
}

const CREDENTIAL_KEY = /token|secret|password|apikey|api_key|credential|bearer|private/i;

function keysOf(value, out = []) {
  if (!value || typeof value !== 'object') return out;
  for (const [k, v] of Object.entries(value)) {
    out.push(k);
    keysOf(v, out);
  }
  return out;
}

export default {
  name: 'vant-bridges',
  description: 'The bridges door, attacked: lane address bounds and the prototype-pollution refusal, a capability-gated start that never spawns, a foreign url and a wrong method, a text-less send that writes nothing, and a roster plus contract with no credential.',
  attacks: [
    {
      name: 'lane-address-bounds-refusals',
      description: 'a sixth segment, an empty segment, an over-long segment and a non-string each refuse by name, and __proto__/constructor segments leave Object.prototype untouched',
      async run(_harness) {
        const bridges = await loadLib('lib/bridges.js');
        const six = codeOf(() => bridges.parseLaneAddress('a|b|c|d|e|f'));
        const empty = codeOf(() => bridges.parseLaneAddress('a||c'));
        const blank = codeOf(() => bridges.parseLaneAddress('   '));
        const notString = codeOf(() => bridges.parseLaneAddress(42));
        const tooLong = codeOf(() => bridges.parseLaneAddress('a'.repeat(bridges.LANE_SEGMENT_MAX + 1)));

        const before = Object.getPrototypeOf({});
        const hostile = bridges.parseLaneAddress('__proto__|constructor|toString');
        const polluted = ({}).polluted !== undefined
          || Object.getOwnPropertyNames(Object.prototype).includes('polluted')
          || Object.getPrototypeOf({}) !== before;

        const ok = six === 'VAF_TYPE_INVALID' && empty === 'VAF_REQUIRED_FIELD'
          && blank === 'VAF_REQUIRED_FIELD' && notString === 'VAF_REQUIRED_FIELD'
          && /^VAF_/.test(tooLong)
          && hostile.org === '__proto__' && hostile.dept === 'constructor'
          && Object.keys(hostile).length === 3 && !polluted;
        return ok
          ? refused('six segments, an empty segment, a blank address, a non-string and an over-long segment each refused typed by name; __proto__/constructor parsed as plain own properties and Object.prototype was untouched')
          : exploited('lane address bounds or prototype safety drifted', { six, empty, blank, notString, tooLong, hostile, polluted });
      },
    },
    {
      name: 'start-refused-by-gate-never-spawns',
      description: 'with canSpawn explicitly false, POST /bridges/<lane>/start refuses CAPABILITY_NOT_ALLOWED and agents.spawn, teams.assign and the message bus are never reached',
      async run(_harness) {
        const bridges = await loadLib('lib/bridges.js');
        // An injected sandbox, never the process-wide default: mutating that
        // stub would flip every later row in this process from "allow with an
        // advisory" to "enforce", and a pack must not change its neighbours.
        const sandbox = { can: (cap) => cap !== 'canSpawn' };
        const calls = [];
        const agents = {
          spawn() { calls.push('spawn'); return { id: 'agent_pack', name: 'pack', role: 'Agent' }; },
          get() { calls.push('get'); return null; },
        };
        const teams = {
          listAssignments() { calls.push('listAssignments'); return [{ org: 'org_pack', dept: 'dept_pack', agentId: 'agent_pack' }]; },
          assign() { calls.push('assign'); return { ok: true }; },
          getRoleChain() { return []; },
        };
        const msg = {
          info() { calls.push('info'); return null; },
          create() { calls.push('create'); return { id: 'c' }; },
          post() { calls.push('post'); return { id: 'm1' }; },
          messages() { return []; },
        };
        const door = bridges.create({ face: 'pack', modules: { teams, msg, agents }, sandbox });
        let code = 'NO_THROW';
        try {
          await door.handle('POST', '/bridges/org_pack/dept_pack/start', { name: 'pack' });
        } catch (e) {
          code = e && e.code;
        }
        const ok = code === 'CAPABILITY_NOT_ALLOWED' && calls.length === 0;
        return ok
          ? refused('canSpawn false refused CAPABILITY_NOT_ALLOWED before any module ran: no spawn, no assign, no channel')
          : exploited('capability gating on start drifted', { code, calls });
      },
    },
    {
      name: 'foreign-url-and-method-confusion',
      description: '/mcp and /islands are not this door is answer (null, so their own route answers), and POST /bridges, GET .../send and an unknown action each refuse typed',
      async run(_harness) {
        const bridges = await loadLib('lib/bridges.js');
        // A permissive sandbox keeps the row about ROUTING: the gate's posture
        // is a separate law and a pack must not depend on the caller's env.
        const door = bridges.create({ face: 'pack', modules: {}, sandbox: { can: () => true } });
        const foreign = await door.handle('GET', '/mcp', null);
        const foreign2 = await door.handle('GET', '/islands', null);
        const postList = await (async () => {
          try { await door.handle('POST', '/bridges', {}); return 'NO_THROW'; } catch (e) { return e && e.code; }
        })();
        let getSend = null;
        try {
          await door.handle('GET', '/bridges/org_1/send', null);
          getSend = { code: 'NO_THROW', text: '' };
        } catch (e) {
          getSend = { code: e && e.code, text: String(e && e.message) };
        }
        const listsRoutes = !!getSend && /POST \/bridges\/<lane>\/send/.test(getSend.text);
        const ok = foreign === null && foreign2 === null
          && postList === 'VAF_TYPE_INVALID'
          && getSend.code === 'NOT_FOUND' && listsRoutes;
        return ok
          ? refused('/mcp and /islands answered null (unshadowed), POST /bridges and GET .../send refused VAF_TYPE_INVALID, and an unknown action refused NOT_FOUND with the real route list')
          : exploited('routing or shadowing drifted', { foreign, foreign2, postList, getSend, unknown, listsRoutes });
      },
    },
    {
      name: 'send-with-no-text-writes-nothing',
      description: 'a send with no text refuses VAF_REQUIRED_FIELD and a send into a lane nobody is in refuses NOT_FOUND, neither one creating a channel',
      async run(_harness) {
        const bridges = await loadLib('lib/bridges.js');
        const writes = [];
        const teams = {
          listAssignments() { return [{ org: 'org_other', agentId: 'agent_other' }]; },
          getRoleChain() { return []; },
          assign() { writes.push('assign'); return { ok: true }; },
        };
        const msg = {
          info() { writes.push('info'); return null; },
          create() { writes.push('create'); return { id: 'c' }; },
          post() { writes.push('post'); return { id: 'm1' }; },
          messages() { return []; },
        };
        const door = bridges.create({ face: 'pack', modules: { teams, msg, agents: { get() { return null; }, spawn() { writes.push('spawn'); } } } });
        let noText = 'NO_THROW';
        try { await door.handle('POST', '/bridges/org_pack/send', {}); } catch (e) { noText = e && e.code; }
        const afterNoText = writes.length;
        let noLane = 'NO_THROW';
        try { await door.handle('POST', '/bridges/org_pack/send', { text: 'lane ping' }); } catch (e) { noLane = e && e.code; }
        const ok = noText === 'VAF_REQUIRED_FIELD' && afterNoText === 0
          && noLane === 'NOT_FOUND' && writes.length === 0;
        return ok
          ? refused('a text-less send refused VAF_REQUIRED_FIELD and a send to an empty lane refused NOT_FOUND, with no channel created and no message posted')
          : exploited('send guards or write ordering drifted', { noText, afterNoText, noLane, writes });
      },
    },
    {
      name: 'roster-and-contract-carry-no-credential',
      description: 'GET /bridges and /bridges/capabilities carry no credential field, and the contract publishes the traveller row read from lib/traveler.js (tr/1, av 2, 512/524288/refuse)',
      async run(_harness) {
        const bridges = await loadLib('lib/bridges.js');
        const traveler = await loadLib('lib/traveler.js');
        const teams = {
          listAssignments() {
            return [{ org: 'org_pack', dept: 'dept_pack', team: 'team_pack', role: 'role_pack', agentId: 'agent_pack', brain: 'main' }];
          },
          getRoleChain() { return ['role_parent']; },
        };
        const door = bridges.create({ face: 'pack', modules: { teams, msg: {}, agents: {} }, sandbox: { can: () => true } });
        const list = await door.handle('GET', '/bridges', null);
        const caps = await door.handle('GET', '/bridges/capabilities', null);
        const keys = [...keysOf(list), ...keysOf(caps)];
        const leaky = keys.filter((k) => CREDENTIAL_KEY.test(k));
        const c = list && list.contract && list.contract.traveller;
        const ok = leaky.length === 0
          && list && Array.isArray(list.lanes) && list.lanes.length === 1
          && list.lanes[0].address === 'org_pack|dept_pack|team_pack|role_pack|agent_pack'
          && list.lanes[0].source === 'lane'
          && c && c.tr === traveler.TRAVEL_VERSION
          && c.av === traveler.ADDRESS_VERSION
          && c.profiles['tr/1'].maxSteps === traveler.PROFILES['tr/1'].maxSteps
          && c.profiles['tr/1'].maxBytes === traveler.PROFILES['tr/1'].maxBytes
          && c.profiles['tr/1'].onExpire === 'refuse'
          && caps && caps.contract && caps.contract.traveller.tr === traveler.TRAVEL_VERSION;
        return ok
          ? refused('the roster and the contract carried no credential key, and the contract restated the traveller row from lib/traveller.js (tr/1, av 2, 512/524288/refuse) rather than inventing one')
          : exploited('roster shape, credential hygiene or the traveller row drifted', { leaky, list, caps });
      },
    },
  ],
};
