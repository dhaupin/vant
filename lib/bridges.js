'use strict';
/**
 * The bridges door — bridgestruct's lane model, served by a Vant install.
 *
 * A bridgestruct lane is an orgchart node, and Vant owns the orgchart, so the
 * door is thin on purpose: the roster is `lib/teams.js` assignments, the
 * transcript is `lib/msg.js`, the start is `lib/agents.js` spawn (with Vant's
 * own delegation attenuation), and the capability verdict is `lib/sandbox.js`.
 * Nothing here re-implements an authority that already lives in this tree.
 *
 * WHY THIS IS A BRANCH AND NOT A `Server.Router` ROUTE. The router branch in
 * `_handleRequest` runs BEFORE `/brain`, `/mcp` and `/islands`, so registering
 * one route would shadow those answers for every install that mounts the door —
 * a mount that costs `/mcp` its status is a trade, not a mount. The door is
 * therefore consulted by name, in the chain, exactly like `/call`.
 *
 * WHY THERE IS NO SECOND AUTH STORY. Mounted inside `_handleRequest`, this
 * door inherits the whole security chain: VAF on the url and the body, the QoS
 * rate limit, `x-api-key` when `authRequired`, and the escrow budget for a
 * mutating verb. A refusal from any of those happens before a handler here is
 * reached, which is why the door never reads a credential and never answers
 * 401 itself. What it does NOT do is invent a permission vocabulary: Vant has
 * no role permission named `lane:send`, so the sandbox verdict (canRead /
 * canWrite / canSpawn) is the authority, and the five lane permissions are
 * published in the contract for the day Vant grows them (round 10 list).
 *
 * WHY THE CONTRACT IS READ, NOT RESTATED. `lib/traveler.js` already exports
 * `tr/1` with its frozen bounds and the `av:2` address generation. A door that
 * copied those numbers would be the second vocabulary the copy exists to
 * prevent, so `contract()` imports them and publishes them verbatim.
 */

const vaf = require('./vaf');
const errors = require('./error');
const gate = require('./gate');
const traveler = require('./traveler');

// The lane address: positional, pipe-separated, deepest last. One shape for
// both sides of the bridge — bridgestruct's `resolveLanePath` walks the same
// order, so an address minted here resolves there without a translation table.
const LANE_KINDS = Object.freeze(['org', 'dept', 'team', 'role', 'agent']);
const LANE_SEPARATOR = '|';
const LANE_SEGMENT_MAX = 64;

// The five permissions the door names. Published, not enforced (see above).
const BRIDGE_PERMISSIONS = Object.freeze([
    'lane:list', 'lane:read', 'lane:send', 'lane:start', 'lane:status'
]);

// A lane channel is a conversation whose id is stable across restarts, so a
// sender does not have to know a conversation id to reach a lane.
const CHANNEL_PREFIX = 'lane:';

// One first segment is reserved: `capabilities`. bridgestruct's own door
// answers `GET /capabilities`; Vant's answers `GET /bridges/capabilities`,
// because Vant's root namespace is its own (/health, /mcp, /islands, /call) and
// a lane door does not get to add a root name. A lane whose first segment is
// literally `capabilities` is addressed by id instead - org ids are `org_*`.
const RESERVED_SEGMENTS = Object.freeze(['capabilities']);

const ROUTES = Object.freeze([
    Object.freeze({ method: 'GET', pattern: '/bridges', permission: 'lane:list' }),
    Object.freeze({ method: 'GET', pattern: '/bridges/capabilities', permission: 'lane:read' }),
    Object.freeze({ method: 'GET', pattern: '/bridges/<org>/<dept>/<team>/<role>/<agent>', permission: 'lane:status' }),
    Object.freeze({ method: 'GET', pattern: '/bridges/<lane>/read', permission: 'lane:read' }),
    Object.freeze({ method: 'POST', pattern: '/bridges/<lane>/send', permission: 'lane:send' }),
    Object.freeze({ method: 'POST', pattern: '/bridges/<lane>/start', permission: 'lane:start' })
]);

// Vant's modules answer refusals as `{error, code}` objects rather than
// throwing (the CLI reads them). The door is an HTTP answer, so it grades them
// through `errors.httpStatusFor` — which needs a code that table knows. This
// map is deliberately small: it renames a module's internal code to the
// canonical class, and never changes the message, which is the module's own
// words and the most useful thing a caller can be given.
const REFUSAL_CODES = Object.freeze({
    E_SANDBOX: errors.CODES.CAPABILITY_NOT_ALLOWED,
    E_RLS: errors.CODES.RLS_DENIED,
    E_NOT_FOUND: errors.CODES.NOT_FOUND,
    NOT_FOUND: errors.CODES.NOT_FOUND,
    CAPABILITY_NOT_ALLOWED: errors.CODES.CAPABILITY_NOT_ALLOWED,
    E_QUOTA: errors.CODES.ESCROW_DENIED,
    E_RATE_LIMIT: errors.CODES.RATE_LIMIT_EXCEEDED,
    RATE_LIMIT_EXCEEDED: errors.CODES.RATE_LIMIT_EXCEEDED
});

/**
 * Throw a module's refusal as a typed VantError, keeping its message.
 * A code this tree does not grade is a capability refusal by default: an
 * ungraded refusal must never read as a 500 ("the server broke") nor as a 200
 * ("it worked").
 */
function refuse(result) {
    if (!result || !result.error) return result;
    const code = REFUSAL_CODES[result.code] || errors.CODES.CAPABILITY_NOT_ALLOWED;
    throw new errors.VantError(result.error, { code });
}

/**
 * Parse a lane address into its named segments.
 *
 * Every refusal is by name: an empty segment, an over-long segment, too many
 * segments, or a value VAF will not carry. A caller fixing one of these needs
 * to know which segment, so the message says the index and the kind.
 *
 * @param {string} raw e.g. 'org_1|dept_1|team_1'
 * @returns {{org?:string, dept?:string, team?:string, role?:string, agent?:string}}
 */
function parseLaneAddress(raw) {
    if (typeof raw !== 'string' || raw.trim() === '') {
        throw new errors.VantError(
            'a lane address is required (' + LANE_KINDS.join(LANE_SEPARATOR) + ')',
            { code: errors.CODES.VAF_REQUIRED_FIELD }
        );
    }
    const text = raw.trim();
    const parts = text.split(LANE_SEPARATOR);
    if (parts.length > LANE_KINDS.length) {
        throw new errors.VantError(
            'a lane address has at most ' + LANE_KINDS.length + ' segments ('
            + LANE_KINDS.join(LANE_SEPARATOR) + '), got ' + parts.length,
            { code: errors.CODES.VAF_TYPE_INVALID }
        );
    }
    const path = {};
    for (let i = 0; i < parts.length; i++) {
        const kind = LANE_KINDS[i];
        const part = parts[i];
        if (part === '') {
            throw new errors.VantError(
                'lane address segment ' + (i + 1) + ' (' + kind + ') is empty in '
                + JSON.stringify(text.slice(0, 80)),
                { code: errors.CODES.VAF_REQUIRED_FIELD }
            );
        }
        vaf.check(part, { name: 'lane address segment ' + kind, minLength: 1, maxLength: LANE_SEGMENT_MAX });
        path[kind] = part;
    }
    return path;
}

/**
 * Render a path back to its address. Only the named segments are printed, in
 * kind order, so `{org, dept, agent}` is `org|dept|agent` and never a padded
 * form with holes.
 */
function formatLaneAddress(path) {
    const parts = [];
    for (const kind of LANE_KINDS) {
        if (path && path[kind]) parts.push(path[kind]);
    }
    return parts.join(LANE_SEPARATOR);
}

/**
 * The contract both sides share, read from the authorities in this tree:
 * `lib/teams.js` for the lane kinds, `lib/traveler.js` for the packet.
 */
function contract() {
    return {
        lane: {
            kinds: LANE_KINDS,
            separator: LANE_SEPARATOR,
            shape: LANE_KINDS.join(LANE_SEPARATOR),
            // The value form above cannot travel in a URL: VAF refuses `|`.
            // A path carries the same segments separated by `/`.
            urlShape: '/bridges/' + LANE_KINDS.map((k) => '<' + k + '>').join('/'),
            segmentsMax: LANE_KINDS.length,
            segmentMax: LANE_SEGMENT_MAX
        },
        traveller: {
            tr: traveler.TRAVEL_VERSION,
            known: traveler.TRAVEL_KNOWN,
            av: traveler.ADDRESS_VERSION,
            profiles: traveler.PROFILES
        },
        permissions: BRIDGE_PERMISSIONS,
        reserved: RESERVED_SEGMENTS,
        routes: ROUTES.map((r) => ({ method: r.method, pattern: r.pattern, permission: r.permission })),
        channelPrefix: CHANNEL_PREFIX
    };
}

/**
 * Ask the house gate for a capability before doing the work.
 *
 * `gate.checkCapability` is the shared verdict (an untouched install allows
 * with one advisory, an explicitly configured deny refuses): the door must not
 * re-derive it from `sandbox.can`, which answers the STATIC floor and would
 * refuse a stock install that every module below it happily serves.
 *
 * The door asks only where the module below does not: `msg.post` gates its own
 * `canWrite`, `agents.spawn` gates its own `canSpawn`, and neither
 * `teams.listAssignments` nor `msg.messages` gates a read at all.
 */
function _requireCapability(cap, sandbox) {
    const verdict = gate.checkCapability(cap, { scope: 'bridges', sandbox: sandbox || undefined });
    if (verdict && verdict.allowed === true) return;
    const why = (verdict && (verdict.error || verdict.code)) || 'denied';
    throw new errors.VantError(
        'Sandbox: capability not allowed - ' + cap + ' is false (' + why
        + '; enable with `vant org grant --capabilities ' + cap + '`)',
        { code: errors.CODES.CAPABILITY_NOT_ALLOWED }
    );
}

/**
 * The capability verdict for a start: the gate's policy verdict AND the
 * sandbox floor.
 *
 * They answer different questions. `gate.checkCapability` is policy - an
 * untouched install allows with one advisory, an explicit deny refuses typed -
 * and it is the right verdict for a read. `sandbox.can` is the floor, and it is
 * what `agents.spawn` itself reads. A read that the floor refuses is a read the
 * module below would serve anyway; a MINT is not, so a start needs both. Asking
 * the floor here also means the refusal is the door's own when the module below
 * is injected, wrapped or replaced.
 */
function _requireSpawn(injected) {
    _requireCapability('canSpawn', injected);
    const sandbox = injected || require('./sandbox').defaultSandbox;
    if (sandbox && typeof sandbox.can === 'function' && sandbox.can('canSpawn') === true) return;
    throw new errors.VantError(
        'Sandbox: capability not allowed - canSpawn is false (the sandbox floor is what `agents.spawn` reads;'
        + ' enable with `vant org grant --capabilities canSpawn`)',
        { code: errors.CODES.CAPABILITY_NOT_ALLOWED }
    );
}

/**
 * Create the door.
 *
 * @param {object} [options]
 * @param {string} [options.face] the server face this door answers on
 * @param {object} [options.modules] injected `{teams, msg, agents}` (tests)
 */
function create(options = {}) {
    const modules = options.modules || {};
    const _teams = modules.teams || require('./teams');
    const _msg = modules.msg || require('./msg');
    const _agents = modules.agents || require('./agents');
    const face = options.face || 'bridges';
    // An injected sandbox keeps a test or a pack from mutating the process-wide
    // default: `setCapabilities` on an untouched stub turns it into an
    // explicitly configured one, and that posture would leak into every later
    // caller in the same process.
    const sandbox = options.sandbox || null;
    const channelPrefix = options.channelPrefix || CHANNEL_PREFIX;

    /** The assignments a path names: every named segment must match. */
    function laneMembers(path) {
        return _teams.listAssignments({}).filter((a) => {
            if (path.org && a.org !== path.org) return false;
            if (path.dept && a.dept !== path.dept) return false;
            if (path.team && a.team !== path.team) return false;
            if (path.role && a.role !== path.role) return false;
            if (path.agent && a.agentId !== path.agent) return false;
            return true;
        });
    }

    /**
     * One roster entry per assignment. `roles` carries the role and the chain
     * it builds on (outermost last), because a caller deciding whether to send
     * work here needs the grants, not just the title.
     */
    function entryFor(assignment) {
        const chain = assignment.role ? (_teams.getRoleChain(assignment.role) || []) : [];
        return {
            address: formatLaneAddress({
                org: assignment.org,
                dept: assignment.dept,
                team: assignment.team,
                role: assignment.role,
                agent: assignment.agentId
            }),
            agent: assignment.agentId,
            roles: assignment.role ? [assignment.role, ...chain] : [],
            brain: assignment.brain || null,
            source: 'lane'
        };
    }

    /** The roster, and the contract, in one answer: the natural first call. */
    function list() {
        _requireCapability('canRead', sandbox);
        const lanes = _teams.listAssignments({}).map(entryFor);
        return { face, lanes, contract: contract() };
    }

    /** One lane: its address, members, roles and live agent state. */
    function status(address) {
        _requireCapability('canRead', sandbox);
        const path = parseLaneAddress(address);
        const members = laneMembers(path);
        if (members.length === 0) {
            throw new errors.VantError(
                'no lane at ' + formatLaneAddress(path) + ' - the address is well formed and names nothing this pod holds',
                { code: errors.CODES.NOT_FOUND }
            );
        }
        return {
            face,
            lane: {
                address: formatLaneAddress(path),
                members: members.map(entryFor),
                state: _stateOf(path, members)
            }
        };
    }

    /** The deepest named thing is the scope: an agent's state, else the team's. */
    function _stateOf(path, members) {
        if (path.agent) {
            const live = _agents.get(path.agent);
            return live && live.state ? String(live.state) : null;
        }
        return null;
    }

    /** The lane's transcript, oldest first, bounded by `limit`. */
    function read(address, query) {
        _requireCapability('canRead', sandbox);
        const path = parseLaneAddress(address);
        const limit = _limit(query);
        const members = laneMembers(path);
        if (members.length === 0) {
            throw new errors.VantError('no lane at ' + formatLaneAddress(path), { code: errors.CODES.NOT_FOUND });
        }
        const messages = [];
        for (const member of members) {
            const channel = channelPrefix + member.agentId;
            for (const m of _msg.messages(channel, { limit }) || []) messages.push(m);
        }
        messages.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
        return { face, lane: formatLaneAddress(path), messages: messages.slice(-limit) };
    }

    function _limit(query) {
        const raw = query && query.limit !== undefined ? query.limit : undefined;
        if (raw === undefined || raw === '') return 50;
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1 || n > 1000) {
            throw new errors.VantError('limit must be an integer 1-1000', { code: errors.CODES.VAF_TYPE_INVALID });
        }
        return n;
    }

    /**
     * Send into a lane. The channel is created when it does not exist yet,
     * because a sender cannot know a conversation id it has never been given;
     * the answer says whether it was created so the write is never invisible.
     */
    function send(address, body) {
        const path = parseLaneAddress(address);
        const text = body && typeof body.text === 'string' ? body.text : '';
        if (text.trim() === '') {
            throw new errors.VantError("a send needs {text: '...'}", { code: errors.CODES.VAF_REQUIRED_FIELD });
        }
        const members = laneMembers(path);
        if (members.length === 0) {
            throw new errors.VantError('no lane at ' + formatLaneAddress(path), { code: errors.CODES.NOT_FOUND });
        }
        const target = path.agent ? path.agent : members[0].agentId;
        const channel = channelPrefix + target;
        const existing = _msg.info(channel);
        let created = false;
        if (!existing) {
            refuse(_msg.create({ id: channel }));
            created = true;
        }
        const posted = refuse(_msg.post(channel, text, { author: (body && body.author) || 'bridges' }));
        return {
            face,
            lane: formatLaneAddress(path),
            channel,
            created,
            delivered: true,
            message: posted && posted.id ? { id: posted.id, timestamp: posted.timestamp || null } : null
        };
    }

    /**
     * Start an agent in a lane. Vant's spawn is the authority: it mints the
     * child's capabilities as parent ∩ request and refuses `canSpawn` by
     * default. The door asks the same gate first anyway - one verdict costs
     * nothing and keeps the refusal in the door's own words when the module
     * below is injected, wrapped, or replaced.
     */
    function start(address, body) {
        _requireSpawn(sandbox);
        const path = parseLaneAddress(address);
        const name = (body && typeof body.name === 'string' && body.name.trim() !== '')
            ? body.name.trim()
            : ('lane-' + (path.team || path.org || 'agent'));
        const spawned = _agents.spawn({
            name,
            role: path.role || 'Agent',
            org: path.org || undefined,
            dept: path.dept || undefined,
            team: path.team || undefined,
            parent: (body && body.parent) || undefined,
            capabilities: (body && body.capabilities) || undefined
        });
        refuse(spawned);
        if (path.org || path.dept || path.team || path.role) {
            refuse(_teams.assign(spawned.id, {
                org: path.org, dept: path.dept, team: path.team, role: path.role
            }));
        }
        return {
            face,
            lane: formatLaneAddress(path),
            agent: { id: spawned.id, name: spawned.name, role: spawned.role, capabilities: spawned.capabilities || null }
        };
    }

    /**
     * True for the verbs that mutate state, so the chain charges a budget.
     *
     * The action name is decoded the same way handle() decodes it. A raw
     * compare read `%73end` as "not send", so the chain skipped the escrow
     * charge while handle() decoded the segment and posted the message: a
     * write went through with no spend. A segment that cannot be decoded is
     * charged (fail closed) instead of being treated as a read.
     */
    function isWrite(method, url) {
        if (String(method).toUpperCase() !== 'POST') return false;
        const parts = String(url || '').split('?')[0].split('/').filter(Boolean);
        if (parts[0] !== 'bridges') return false;
        const rawLast = parts[parts.length - 1];
        let last;
        try {
            last = decodeURIComponent(rawLast);
        } catch (e) {
            return true;
        }
        return last === 'send' || last === 'start';
    }


    /**
     * Answer one request, or `null` when the url is not this door's.
     *
     * THE TWO ENCODINGS OF ONE ADDRESS. The value form is
     * `org|dept|team|role|agent`, and it is the form in the contract, in a
     * body and in a header. A URL cannot carry it: VAF refuses `|` outright
     * (`VAF_CONTENT_BLOCKED`, and it decodes `%7C` back to `|` before it
     * looks), which is a rule this door must not bend. So in a path the same
     * segments are separated by `/` — one address, two encodings, no second
     * vocabulary: both parse to the same path object through the same bounds.
     *
     * Refusals are thrown, never returned: `errors.httpStatusFor` grades them
     * (400 VAF, 403 capability, 404 no such lane, 429 budget), so a guard's
     * answer can never be mistaken for the door's.
     */
    async function handle(method, url, body) {
        const raw = String(url || '');
        const qs = raw.indexOf('?');
        const query = qs === -1 ? {} : Object.fromEntries(new URLSearchParams(raw.slice(qs + 1)));
        const parts = raw.slice(0, qs === -1 ? raw.length : qs).split('/').filter(Boolean);
        if (parts[0] !== 'bridges') return null;

        const verb = String(method || 'GET').toUpperCase();
        const segments = parts.slice(1).map((s) => decodeURIComponent(s));
        const last = segments[segments.length - 1];
        const action = (last === 'read' || last === 'send' || last === 'start') ? segments.pop() : null;
        const parsed = body ? (typeof body === 'string' ? JSON.parse(body) : body) : {};

        if (segments.length === 0 && !action) {
            if (verb !== 'GET') return _methodNotAllowed(verb, '/bridges');
            return list();
        }
        if (segments.length === 1 && !action && segments[0] === 'capabilities') {
            if (verb !== 'GET') return _methodNotAllowed(verb, '/bridges/capabilities');
            _requireCapability('canRead', sandbox);
            return { face, contract: contract() };
        }
        // The path object is built by the same parser the value form uses, so
        // a six-segment path refuses exactly as `a|b|c|d|e|f` does.
        const address = segments.join(LANE_SEPARATOR);
        if (!action) {
            if (verb !== 'GET') return _methodNotAllowed(verb, '/bridges/<lane>');
            return status(address);
        }
        if (action === 'read' && verb === 'GET') return read(address, query);
        if (action === 'send' && verb === 'POST') return send(address, parsed);
        if (action === 'start' && verb === 'POST') return start(address, parsed);
        throw new errors.VantError(
            'no such bridges route: ' + verb + ' ' + parts.slice(0, 8).join('/')
            + ' (routes: ' + ROUTES.map((r) => r.method + ' ' + r.pattern).join(', ') + ')',
            { code: errors.CODES.NOT_FOUND }
        );
    }

    function _methodNotAllowed(verb, pattern) {
        throw new errors.VantError(
            verb + ' is not a method this route answers (' + pattern + ' takes GET)',
            { code: errors.CODES.VAF_TYPE_INVALID }
        );
    }

    return { handle, isWrite, list, status, read, send, start, contract, face };
}

module.exports = {
    create,
    contract,
    parseLaneAddress,
    formatLaneAddress,
    LANE_KINDS,
    LANE_SEPARATOR,
    LANE_SEGMENT_MAX,
    BRIDGE_PERMISSIONS,
    CHANNEL_PREFIX,
    ROUTES
};
