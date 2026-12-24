/**
 * THE ADAPTER CONTRACT - web/kit source, vant-adapters/1
 *
 * The versioned bridge schema between the dashboard and server-side,
 * read-only evidence adapters. The pod remains the authority for data,
 * permissions, policy and audit. This contract only names:
 *
 *   - the contract and export schema versions;
 *   - the read-only pod tools an evidence pack may name;
 *   - the egress limits for one export;
 *   - the typed refusal codes;
 *   - the declarative compliance-pack shape and its validator.
 *
 * Compliance packs are data. A function, an unknown key or a write tool
 * is refused by `validatePack` before any pod call. The source is
 * runtime-agnostic (no Node or Workers API), and the dashboard's Workers
 * functions hold a byte-identical, hash-pinned vendored copy
 * (scripts/vendor-relay-kit.js).
 */

const CONTRACT_VERSION = 'vant-adapters/1';
const PACK_SCHEMA = 'vant-compliance-pack/1';
const EXPORT_SCHEMA = 'vant-evidence-export/1';

/**
 * Read-only pod tools an evidence pack may name. A tool here must be
 * read-class at the pod door; a write tool is never in this list.
 */
const READ_ONLY_TOOLS = Object.freeze([
  'vant_health',
  'vant_vaf_status',
  'qos_status',
  'vant_audit_list',
  'guest_list',
  'vant_sync_status',
  'vant_connector_list',
]);

/** Egress and response bounds for ONE evidence export. */
const EGRESS = Object.freeze({
  maxQueriesPerExport: 8,
  maxResponseBytes: 65536,
  timeoutMs: 8000,
  retries: 0,
});

const CODES = Object.freeze({
  PROPERTY_INVALID: 'E_ADAPTER_PROPERTY_INVALID',
  PROPERTY_UNCONFIGURED: 'E_ADAPTER_PROPERTY_UNCONFIGURED',
  NO_TOKEN: 'E_ADAPTER_NO_TOKEN',
  PACK_ID_INVALID: 'E_PACK_ID_INVALID',
  PACK_UNKNOWN: 'E_PACK_UNKNOWN',
  PACK_SHAPE: 'E_PACK_SHAPE',
  UPSTREAM_REFUSED: 'E_ADAPTER_UPSTREAM_REFUSED',
  UPSTREAM_ERROR: 'E_ADAPTER_UPSTREAM_ERROR',
  UPSTREAM_SHAPE: 'E_ADAPTER_UPSTREAM_SHAPE',
  RESPONSE_TOO_LARGE: 'E_ADAPTER_RESPONSE_TOO_LARGE',
  UNREACHABLE: 'E_ADAPTER_UNREACHABLE',
  BREAKER: 'E_BRIDGE_BREAKER',
});

/** The one server-side adapter the dashboard ships today. Read-only. */
const ADAPTER = Object.freeze({
  id: 'readonly-evidence',
  version: '1.0.0',
  kind: 'read-only',
  scopes: Object.freeze(['read']),
  endpoints: Object.freeze(['/mcp/exec']),
  tools: READ_ONLY_TOOLS,
  egress: EGRESS,
  audit: true,
});

const PACK_KEYS = ['schema', 'id', 'title', 'description', 'standard', 'controls'];
const STANDARD_KEYS = ['id', 'name', 'scope'];
const CONTROL_KEYS = ['id', 'title', 'objective', 'queries'];
const QUERY_KEYS = ['id', 'tool', 'args'];
const MAX_CONTROLS = 32;
const MAX_JSON_DEPTH = 4;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isKebab(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}

function isBoundedText(value, maxLength) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function firstUnknownKey(object, allowed) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) return key;
  }
  return null;
}

/** JSON values only, bounded depth and collection size. Functions refuse. */
function isJsonValue(value, depth) {
  if (value === null) return true;
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (depth >= MAX_JSON_DEPTH) return false;
  if (Array.isArray(value)) {
    return value.length <= 64 && value.every((entry) => isJsonValue(entry, depth + 1));
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length > 32) return false;
    return keys.every((key) => isJsonValue(value[key], depth + 1));
  }
  return false;
}

/** Canonical JSON for digesting: object keys sorted, no ambiguous values. */
function canonicalJson(value) {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonicalJson: non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((entry) => canonicalJson(entry)).join(',') + ']';
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  throw new TypeError('canonicalJson: unsupported value');
}

/**
 * Validate and normalize one declarative compliance pack manifest.
 * Refuses with E_PACK_SHAPE on any missing, extra or non-declarative field.
 */
function validatePack(pack) {
  const fail = (error) => ({ ok: false, code: CODES.PACK_SHAPE, error });
  if (!isPlainObject(pack)) return fail('the pack manifest is not an object');
  const extra = firstUnknownKey(pack, PACK_KEYS);
  if (extra) return fail(`unexpected field "${extra}" in the pack manifest`);
  if (pack.schema !== PACK_SCHEMA) return fail(`the pack schema must be ${PACK_SCHEMA}`);
  if (!isKebab(pack.id, 64)) return fail('the pack id must be kebab-case, up to 64 characters');
  if (!isBoundedText(pack.title, 200)) return fail('the pack title must be 1 to 200 characters');
  if (!isBoundedText(pack.description, 2000)) return fail('the pack description must be 1 to 2000 characters');
  if (!isPlainObject(pack.standard)) return fail('the pack standard must be an object');
  const standardExtra = firstUnknownKey(pack.standard, STANDARD_KEYS);
  if (standardExtra) return fail(`unexpected field "${standardExtra}" in the pack standard`);
  for (const field of STANDARD_KEYS) {
    if (!isBoundedText(pack.standard[field], 200)) {
      return fail(`the pack standard.${field} must be 1 to 200 characters`);
    }
  }
  if (!Array.isArray(pack.controls) || pack.controls.length === 0 || pack.controls.length > MAX_CONTROLS) {
    return fail(`the pack must declare 1 to ${MAX_CONTROLS} controls`);
  }

  const controlIds = new Set();
  const queryIds = new Set();
  let queryCount = 0;
  const controls = [];

  for (const control of pack.controls) {
    if (!isPlainObject(control)) return fail('a control entry is not an object');
    const controlExtra = firstUnknownKey(control, CONTROL_KEYS);
    if (controlExtra) return fail(`unexpected field "${controlExtra}" in a control entry`);
    if (typeof control.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(control.id)) {
      return fail('a control id must be 1 to 40 letters, digits, dots, underscores or hyphens');
    }
    if (controlIds.has(control.id)) return fail(`duplicate control id "${control.id}"`);
    controlIds.add(control.id);
    if (!isBoundedText(control.title, 200)) return fail(`control ${control.id} needs a title up to 200 characters`);
    if (!isBoundedText(control.objective, 500)) return fail(`control ${control.id} needs an objective up to 500 characters`);
    if (!Array.isArray(control.queries) || control.queries.length === 0) {
      return fail(`control ${control.id} must declare at least one evidence query`);
    }

    const queries = [];
    for (const query of control.queries) {
      if (!isPlainObject(query)) return fail(`control ${control.id} has a query that is not an object`);
      const queryExtra = firstUnknownKey(query, QUERY_KEYS);
      if (queryExtra) return fail(`unexpected field "${queryExtra}" in query from control ${control.id}`);
      if (!isKebab(query.id, 64)) return fail(`control ${control.id} has a query id that is not kebab-case`);
      if (queryIds.has(query.id)) return fail(`duplicate query id "${query.id}"`);
      queryIds.add(query.id);
      if (typeof query.tool !== 'string' || !READ_ONLY_TOOLS.includes(query.tool)) {
        return fail(`query ${query.id} names "${String(query.tool)}", which is not on the read-only tool allowlist`);
      }
      const args = query.args === undefined ? {} : query.args;
      if (!isPlainObject(args)) return fail(`query ${query.id} args must be an object`);
      if (!isJsonValue(args, 1)) return fail(`query ${query.id} args must be bounded JSON values`);
      if (JSON.stringify(args).length > 2000) return fail(`query ${query.id} args are larger than 2000 characters`);
      queryCount += 1;
      if (queryCount > EGRESS.maxQueriesPerExport) {
        return fail(`the pack has more than ${EGRESS.maxQueriesPerExport} evidence queries`);
      }
      queries.push({ id: query.id, tool: query.tool, args });
    }
    controls.push({ id: control.id, title: control.title, objective: control.objective, queries });
  }

  return {
    ok: true,
    pack: {
      schema: PACK_SCHEMA,
      id: pack.id,
      title: pack.title,
      description: pack.description,
      standard: { id: pack.standard.id, name: pack.standard.name, scope: pack.standard.scope },
      controls,
    },
  };
}

module.exports = {
  CONTRACT_VERSION,
  PACK_SCHEMA,
  EXPORT_SCHEMA,
  READ_ONLY_TOOLS,
  EGRESS,
  CODES,
  ADAPTER,
  validatePack,
  canonicalJson,
};
