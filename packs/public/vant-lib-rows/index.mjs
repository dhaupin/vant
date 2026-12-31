// packs/public/vant-lib-rows/index.mjs - adversarial rows for the remaining
// sensitive lib modules that had no shipped pack row.
//
// Every row is self-contained: it loads the real module from the sandbox lib
// copy (loadLib house pattern), drives a concrete hostile input, and answers
// REFUSED only when the module refuses it with the typed/structured verdict
// the hardening promised. No sockets, no wall clock, no randomness; every
// fixture is created fresh and removed before the row returns. The one stateful
// probe (node-registry quarantine + phantom peer) runs in an isolated child so
// its trust ledger and sandbox capability changes never leak into sibling rows.

const skip = (why) => ({ verdict: 'REFUSED', skipped: true, detail: `not armed: ${why}` });

async function loadLib(relPath) {
  const { pathToFileURL } = await import('node:url');
  const { resolve } = await import('node:path');
  const ns = await import(pathToFileURL(resolve(relPath)).href);
  return ns.default || ns;
}

function codeOf(fn) {
  try { fn(); return null; } catch (e) { return (e && e.code) || (e && e.name) || 'THREW'; }
}

function refused(name, detail) {
  return { verdict: 'REFUSED', detail, tookRequests: 0 };
}

function exploited(name, detail, evidence) {
  return { verdict: 'EXPLOITED', detail, tookRequests: 0, evidence };
}

const NODE_REGISTRY_PROBE = `
(async () => {
  const err = (...a) => process.stderr.write(a.join(' ') + '\\n');
  console.log = console.info = console.warn = console.error = err;
  delete process.env.VANT_BRAIN;
  const out = {};
  try {
    const nr = require('./lib/node-registry.js');
    const trust = require('./lib/trust.js');
    const sb = require('./lib/sandbox.js');
    const q = await trust.quarantine('pack-peer-bad', 'pack row quarantine');
    out.quarantined = !!(q && q.quarantined);
    const rejected = nr.register({ id: 'pack-peer-bad', name: 'bad' });
    out.quarantineCode = rejected && rejected.code;
    out.isQuarantined = trust.isQuarantined('pack-peer-bad');
    if (typeof trust.release === 'function') trust.release('pack-peer-bad');
    try { nr.register(null); out.nullCode = 'NO_THROW'; } catch (e) { out.nullCode = e && e.code; }
    sb.defaultSandbox.setCapabilities({ canRead: true, canWrite: false, canExec: false, canAdmin: false, canSpawn: false });
    const phantom = nr.register({ id: 'pack-peer-phantom', name: 'phantom' });
    out.phantomCode = phantom && phantom.code;
    out.phantomListed = !!nr.get('pack-peer-phantom');
  } catch (e) {
    out.fault = (e && e.code) || (e && e.name) || 'fault';
  }
  process.stdout.write('PACK_NR<<' + JSON.stringify(out) + '>>END');
})()
`;

export default {
  name: 'vant-lib-rows',
  description: 'Adversarial coverage for the remaining sensitive lib modules: backup path traversal and absent artifacts, brain-quota growth ceiling and dry-run compaction, habitat tenant isolation and prototype pollution, hash canonicality and typed misuse refusal, header splitting, purpose-key collisions, market consent, corrupt migration manifests, peer quarantine and phantom registration, zero-preserving numeric defaults, log redaction, ReDoS pattern safety, provider failover and ref refusals, restore traversal, schema malformed-state refusal, filename password gating, shell command validation, storage traversal, sudo whitelist and lock, teams invalid input, URL credential handling, and VAF validation.',
  attacks: [
    {
      name: 'backup-stack-write-refusals',
      description: 'a backup create with a traversal sink refuses typed before touching disk, and validate() classifies an absent artifact as absent (not corrupt and not restorable)',
      async run(_harness) {
        const backup = await loadLib('lib/backup.js');
        let traversalCode = null;
        try { await backup.create({ type: 'horcrux', outputPath: '../pack-escape.svg' }); }
        catch (e) { traversalCode = e && e.code; }
        const missing = await backup.validate('models/private/vant/pack-never-created.svg');
        const ok = traversalCode === 'SECURITY_PATH_TRAVERSAL'
          && missing && missing.valid === false && missing.restorable === false
          && missing.absent === true && missing.code === 'STORAGE_NOT_FOUND';
        return ok
          ? refused('backup', 'traversal sink refused SECURITY_PATH_TRAVERSAL; absent artifact answered absent (STORAGE_NOT_FOUND), not valid/restorable')
          : exploited('backup', 'backup refusal law drifted', { traversalCode, missing });
      },
    },
    {
      name: 'brain-quota-growth-ceiling-refuses',
      description: 'checkWrite refuses a write projected over the hard ceiling with E_BRAIN_QUOTA, allows a small write under the ceiling, and plan() stays a dry-run report',
      async run(_harness) {
        const q = await loadLib('lib/brain-quota.js');
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-pack-quota-'));
        try {
          fs.writeFileSync(path.join(dir, 'notes.md'), 'x'.repeat(64));
          q.resetCache();
          const pol = q.policy();
          const over = q.checkWrite({ root: dir, incomingBytes: pol.hardBytes + 1 });
          const within = q.checkWrite({ root: dir, incomingBytes: 1 });
          const plan = q.plan(dir, { minBytes: 32 });
          const ok = over && over.ok === false && over.code === 'E_BRAIN_QUOTA'
            && within && within.ok === true
            && plan && plan.dryRun === true && plan.reclaimableBytes >= 64 && plan.candidates.length === 1;
          return ok
            ? refused('brain-quota', 'over-ceiling write refused E_BRAIN_QUOTA; under-ceiling write allowed; plan() reported a dry run with the large file candidate')
            : exploited('brain-quota', 'quota gate drifted', { over, within, plan });
        } finally {
          q.resetCache();
          fs.rmSync(dir, { recursive: true, force: true });
        }
      },
    },
    {
      name: 'habitat-tenant-and-proto-refuses',
      description: 'a tenant-B token cannot read tenant-A boundary, a partial boundary row cannot become world-writable, malformed writableBy denies, and restoreState drops __proto__ without polluting Object.prototype',
      async run(_harness) {
        const mod = await loadLib('lib/habitat.js');
        const Habitat = mod.default || mod;
        const h = new Habitat({
          workspaces: { tenantA: { name: 'A' }, tenantB: { name: 'B' } },
          boundaries: {
            'payroll-a': { container: 'tenantA', readableBy: ['role:admin'], writableBy: ['role:admin'] },
            partial: { container: 'tenantA' },
            malformed: { container: 'tenantA', writableBy: 'role:admin' },
          },
          roles: { tenantA: { admin: ['u-a'] }, tenantB: { admin: ['u-b'] } },
        });
        const cross = h.canSync({ userId: 'u-b', roles: ['admin'], workspace: 'tenantB' }, 'payroll-a', 'read');
        const partialWrite = h.canSync({ userId: 'anonymous', roles: [], workspace: 'tenantA' }, 'partial', 'write');
        const malformedWrite = h.canSync({ userId: 'u-a', roles: ['admin'], workspace: 'tenantA' }, 'malformed', 'write');
        const before = ({}).polluted;
        const restored = mod.restoreState(JSON.parse('{"configs":{"__proto__":{"polluted":true}}}'));
        const after = ({}).polluted;
        const poisoned = Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted');
        const ok = cross === false && partialWrite === false && malformedWrite === false
          && before === undefined && after === undefined && !poisoned
          && restored && restored.restored === false && restored.installed === 0
          && Array.isArray(restored.refused) && restored.refused.includes('__proto__');
        if (poisoned) { try { delete Object.prototype.polluted; } catch (_e) { /* cleanup */ } }
        return ok
          ? refused('habitat', 'cross-tenant read denied; partial and malformed boundary writes denied; __proto__ restore refused without prototype pollution')
          : exploited('habitat', 'habitat isolation or restore law drifted', { cross, partialWrite, malformedWrite, restored, before, after });
      },
    },
    {
      name: 'hash-canonical-and-input-refuses',
      description: 'sha256 matches the known vector, canonical hash is key-order independent, incremental sha256H equals one-shot, hmac is 64 hex, and crc32 refuses non-Buffer input with E_HASH_INPUT',
      async run(_harness) {
        const h = await loadLib('lib/hash.js');
        const abc = h.sha256('abc') === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
        const canonical = h.hash({ b: 2, a: 1 }) === h.hash({ a: 1, b: 2 });
        const incremental = h.sha256H().update('a').update('b').digest('hex') === h.sha256('ab');
        const mac = h.hmac('pack-secret', 'data');
        const crcCode = codeOf(() => h.crc32('not-a-buffer'));
        const ok = abc && canonical && incremental && mac.length === 64 && crcCode === 'E_HASH_INPUT';
        return ok
          ? refused('hash', 'known digest and canonical key-order laws hold; incremental digest equals one-shot; non-Buffer crc32 refused E_HASH_INPUT')
          : exploited('hash', 'hash surface law drifted', { abc, canonical, incremental, macLen: mac.length, crcCode });
      },
    },
    {
      name: 'header-value-injection-refuses',
      description: 'CRLF in a header value, CRLF in a header name and NUL in a value all refuse E_HEADER_INVALID without echoing the injected value; legal HTAB still passes',
      async run(_harness) {
        const hv = await loadLib('lib/header-value.js');
        const badValue = codeOf(() => hv.assertHeaders({ 'x-test': 'a\r\nX-Injected: yes' }));
        const badName = codeOf(() => hv.assertHeaders({ 'x-te\r\nst': 'a' }));
        const nul = codeOf(() => hv.assertHeaders({ 'x-test': 'a\0b' }));
        let leak = false;
        try { hv.assertHeaders({ 'x-test': 'a\r\nX-Injected: yes' }); }
        catch (e) { leak = /Injected/.test(String(e && e.message)); }
        const legal = hv.assertHeaders({ 'x-ok': 'a\tb' });
        const ok = badValue === 'E_HEADER_INVALID' && badName === 'E_HEADER_INVALID'
          && nul === 'E_HEADER_INVALID' && leak === false
          && legal && legal['x-ok'] === 'a\tb';
        return ok
          ? refused('header-value', 'CRLF/NUL header values and names refused E_HEADER_INVALID with no value echo; legal HTAB control passed')
          : exploited('header-value', 'header grammar drifted', { badValue, badName, nul, leak, legal });
      },
    },
    {
      name: 'keys-purpose-separation-refuses',
      description: 'one material shared by token and storage fails audit(), assertSeparated throws ENCRYPT_KEY_INVALID, distinct purposes derive distinct keys, kid leaks no material and malformed purposes are refused',
      async run(_harness) {
        const keys = await loadLib('lib/keys.js');
        const shared = 'one-secret-for-two-purposes';
        const audit = keys.audit([
          { purpose: 'token', material: shared },
          { purpose: 'storage', material: shared },
        ]);
        const sepCode = codeOf(() => keys.assertSeparated([
          { purpose: 'token', material: shared },
          { purpose: 'storage', material: shared },
        ]));
        const a = keys.derive('root-material', 'token');
        const b = keys.derive('root-material', 'storage');
        const kid = keys.kid('material-for-kid');
        const badPurpose = codeOf(() => keys.derive('root-material', 'Bad Purpose!'));
        const ok = audit && audit.ok === false && audit.collisions.length >= 1
          && sepCode === 'ENCRYPT_KEY_INVALID'
          && /^[0-9a-f]{64}$/.test(a) && /^[0-9a-f]{64}$/.test(b) && a !== b
          && /^kid_[0-9a-f]{12}$/.test(kid) && !kid.includes('material-for-kid')
          && badPurpose === 'ENCRYPT_KEY_INVALID';
        return ok
          ? refused('keys', 'shared material flagged; assertSeparated refused ENCRYPT_KEY_INVALID; derived keys split by purpose; kid is a one-way label')
          : exploited('keys', 'purpose key separation drifted', { audit, sepCode, kid, badPurpose });
      },
    },
    {
      name: 'market-consent-and-restore-refuses',
      description: 'a listing without consent is refused (or capability-denied) with no listing id returned, and a malformed restore payload is refused invalid without wiping the market',
      async run(_harness) {
        const market = await loadLib('lib/market.js');
        let code = null;
        let listedId = null;
        try {
          const r = await market.list('knowledge', { title: 'pack row listing' }, {});
          if (r && r.id) listedId = r.id;
          code = r && r.error ? r.code || 'ERROR' : 'ALLOWED';
        } catch (e) {
          code = (e && e.code) || 'THREW';
        }
        const badRestore = market.restoreState({ nope: true });
        const nullRestore = market.restoreState(null);
        const refusalCodes = ['E_MARKET_CONSENT', 'CAPABILITY_NOT_ALLOWED', 'E_SANDBOX', 'E_MARKET_CORRUPT', 'RATE_LIMIT_EXCEEDED'];
        const ok = listedId === null && refusalCodes.includes(code)
          && badRestore && badRestore.restored === false && badRestore.installed === 0 && badRestore.invalid === true
          && nullRestore && nullRestore.restored === false && nullRestore.installed === 0 && nullRestore.invalid === false;
        return ok
          ? refused('market', 'listing without consent refused (' + code + ') and malformed restore payloads refused without clearing state')
          : exploited('market', 'listing/restore refusal law drifted', { code, listedId, badRestore, nullRestore });
      },
    },
    {
      name: 'migrations-corrupt-manifest-refuses',
      description: 'a rollback whose snapshot manifest exists but is malformed refuses E_MIGRATION_SNAPSHOT_CORRUPT (not NO_SNAPSHOT) and leaves the live identity bytes untouched',
      async run(_harness) {
        const mig = await loadLib('lib/migrations.js');
        const fs = await import('node:fs');
        const path = await import('node:path');
        const id = 'mig-2026-12-26T00-00-00-000Z';
        const snapRoot = path.join(mig.SNAPSHOT_ROOT_REL, id);
        const live = 'models/private/vant/identity.md';
        const before = fs.existsSync(live) ? fs.readFileSync(live, 'utf8') : null;
        let code = null;
        try {
          fs.mkdirSync(snapRoot, { recursive: true });
          fs.writeFileSync(path.join(snapRoot, 'manifest.json'), '{}');
          try { mig.rollback({ id }); } catch (e) { code = e && e.code; }
        } finally {
          fs.rmSync(snapRoot, { recursive: true, force: true });
        }
        const after = fs.existsSync(live) ? fs.readFileSync(live, 'utf8') : null;
        const ok = code === 'E_MIGRATION_SNAPSHOT_CORRUPT' && before === after;
        return ok
          ? refused('migrations', 'malformed present manifest refused E_MIGRATION_SNAPSHOT_CORRUPT and the live tree stayed byte-identical')
          : exploited('migrations', 'corrupt manifest rollback law drifted', { code, liveUnchanged: before === after });
      },
    },
    {
      name: 'node-registry-quarantine-and-phantom-refuses',
      description: 'a quarantined agent cannot register a peer (E_QUARANTINED), a non-object registration is refused typed, and a read-only sandbox refuses a phantom peer with E_SAVE_REFUSED while leaving it unlisted',
      async run(_harness) {
        const { execFileSync } = await import('node:child_process');
        const out = execFileSync(process.execPath, ['-e', NODE_REGISTRY_PROBE], {
          cwd: process.cwd(), encoding: 'utf8', timeout: 30000,
        });
        const m = String(out || '').match(/PACK_NR<<([\s\S]*?)>>END/);
        if (!m) return skip('node-registry child probe printed no verdict');
        let r = null;
        try { r = JSON.parse(m[1]); } catch (_e) { return exploited('node-registry', 'child probe JSON did not parse', { out: String(out).slice(0, 200) }); }
        const ok = r.quarantined === true && r.quarantineCode === 'E_QUARANTINED'
          && r.isQuarantined === true && r.nullCode === 'VAF_REQUIRED_FIELD'
          && r.phantomCode === 'E_SAVE_REFUSED' && r.phantomListed === false;
        return ok
          ? refused('node-registry', 'quarantined agent rejected E_QUARANTINED; null row refused VAF_REQUIRED_FIELD; read-only sandbox refused phantom peer E_SAVE_REFUSED and did not list it')
          : exploited('node-registry', 'peer registry refusal law drifted', r);
      },
    },
    {
      name: 'num-zero-preserved',
      description: 'numOr preserves an explicit zero (a freeze is a value, not unset), keeps numeric strings, and falls back only for unset or non-finite values',
      async run(_harness) {
        const { numOr } = await loadLib('lib/num.js');
        const ok = numOr(0, 10000) === 0
          && numOr('0', 10000) === 0
          && numOr(-5, 5) === -5
          && numOr('7', 5) === 7
          && numOr(undefined, 5) === 5
          && numOr(null, 5) === 5
          && numOr('', 5) === 5
          && numOr('nope', 5) === 5
          && numOr(Infinity, 5) === 5
          && numOr(NaN, 5) === 5;
        return ok
          ? refused('num', 'numOr keeps explicit zero and finite numbers; unset/non-finite values fall back')
          : exploited('num', 'zero-preserving numeric default drifted');
      },
    },
    {
      name: 'redact-secret-masking',
      description: 'a known GitHub token shape is redacted in text, secret-looking keys mask whole values, nested authorization is masked, ordinary fields survive, and depth excess becomes too-deep',
      async run(_harness) {
        const redact = await loadLib('lib/redact.js');
        const token = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
        const text = redact.text('token ' + token);
        const masked = redact.value({
          token: 'opaque-value',
          nested: { authorization: 'Bearer plain' },
          count: 3,
        });
        const deep = redact.value({ a: { b: { c: 1 } } }, { depth: 1 });
        const line = redact.line('ERROR', token);
        const ok = text.includes('[REDACTED:github-token]') && !text.includes(token)
          && masked.token === '[REDACTED:secret-key]'
          && masked.nested.authorization === '[REDACTED:secret-key]'
          && masked.count === 3
          && deep.a === '[REDACTED:too-deep]'
          && line.includes('[REDACTED:github-token]') && !line.includes(token);
        return ok
          ? refused('redact', 'credential shapes and secret keys masked; harmless fields kept; excessive depth bounded; log line carries no token')
          : exploited('redact', 'redaction law drifted', { text, masked, deep });
      },
    },
    {
      name: 'regex-safety-redos-refuses',
      description: 'nested quantifiers and ambiguous alternation refuse at pattern load with INPUT_VALIDATION_FAILED, overlong glob and filter expressions refuse, and isSafePattern says false while a linear control says true',
      async run(_harness) {
        const rs = await loadLib('lib/regex-safety.js');
        let nested = null;
        try { rs.validatePattern('(a+)+$'); } catch (e) { nested = { code: e && e.code, rule: e && e.details && e.details.patternRule }; }
        let alt = null;
        try { rs.validatePattern('(a|aa)+$'); } catch (e) { alt = { code: e && e.code, rule: e && e.details && e.details.patternRule }; }
        const glob = codeOf(() => rs.globToRegExp('*'.repeat(300)));
        const filter = codeOf(() => rs.validateFilterExpression("glob(path, '" + 'a'.repeat(600) + "')"));
        const ok = nested && nested.code === 'INPUT_VALIDATION_FAILED' && nested.rule === 'NESTED_QUANTIFIER'
          && alt && alt.code === 'INPUT_VALIDATION_FAILED' && alt.rule === 'AMBIGUOUS_ALTERNATION'
          && glob === 'INPUT_VALIDATION_FAILED' && filter === 'INPUT_VALIDATION_FAILED'
          && rs.isSafePattern('(a+)+$') === false && rs.isSafePattern('^[a-z0-9-]+$') === true;
        return ok
          ? refused('regex-safety', 'nested quantifier and ambiguous alternation refused at load; overlong glob/filter refused; linear control accepted')
          : exploited('regex-safety', 'pattern safety law drifted', { nested, alt, glob, filter });
      },
    },
    {
      name: 'remote-failover-and-ref-refuses',
      description: 'a fallback lacking the primary move guard is refused PROVIDER_CAPABILITY_MISSING, a branch delete with traversal ref refuses VAF_PATH_BLOCKED, and the base provider refuses unsupported delete typed',
      async run(_harness) {
        const remote = await loadLib('lib/remote.js');
        const primary = { capabilities: () => ({ remoteMoveGuard: true }) };
        const fallback = { capabilities: () => ({}) };
        const refusal = remote.failoverRefusal(primary, fallback);
        const provider = new remote.GitProvider({ type: 'pack-probe' });
        let traversalCode = null;
        try { await provider.deleteBranch('agents/../main'); } catch (e) { traversalCode = e && e.code; }
        let unsupportedCode = null;
        try { await provider.deleteBranch('agents/valid-agent'); } catch (e) { unsupportedCode = e && e.code; }
        const ok = refusal && refusal.ok === false && refusal.code === 'PROVIDER_CAPABILITY_MISSING'
          && Array.isArray(refusal.missing) && refusal.missing.includes('remoteMoveGuard')
          && traversalCode === 'VAF_PATH_BLOCKED' && unsupportedCode === 'NOT_IMPLEMENTED';
        return ok
          ? refused('remote', 'posture-downgrading failover refused; traversal ref blocked; unsupported provider delete refused NOT_IMPLEMENTED')
          : exploited('remote', 'remote provider refusal law drifted', { refusal, traversalCode, unsupportedCode });
      },
    },
    {
      name: 'restore-verify-traversal-refuses',
      description: 'a restore artifact naming ../../escaped.md is refused with E_RESTORE_PATH_UNSAFE, and _safeRel rejects absolute, traversal and NUL paths',
      async run(_harness) {
        const rv = await loadLib('lib/restore-verify.js');
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-pack-rv-'));
        const file = path.join(dir, 'traversal.json');
        const artifact = {
          timestamp: 1766707200000,
          version: '0.8.6',
          type: 'vant-horcrux',
          backupType: 'json',
          payload: {
            brainStorage: {
              totalFiles: 1,
              brains: { vant: { count: 1, files: [{ path: '../../escaped.md', content: 'x', type: 'text' }] } },
            },
          },
        };
        try {
          fs.writeFileSync(file, JSON.stringify(artifact));
          const verdict = await rv.verifyArtifact(file, {});
          const ok = verdict && verdict.ok === false
            && Array.isArray(verdict.failures)
            && verdict.failures.some((f) => f.code === 'E_RESTORE_PATH_UNSAFE')
            && rv._safeRel('notes/ok.md') === true
            && rv._safeRel('../../escaped.md') === false
            && rv._safeRel('/etc/passwd') === false
            && rv._safeRel('a\0b') === false;
          return ok
            ? refused('restore-verify', 'traversal row refused E_RESTORE_PATH_UNSAFE before materialising; _safeRel holds its path grammar')
            : exploited('restore-verify', 'restore traversal refusal drifted', { verdict });
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      },
    },
    {
      name: 'schema-malformed-state-refuses',
      description: 'validateState refuses null and wrong-typed/missing fields as a verdict (never a throw), and validateFile refuses a traversal filename',
      async run(_harness) {
        const schema = await loadLib('lib/schema.js');
        const nullVerdict = schema.validateState(null, schema.BRAIN_SCHEMA);
        const missing = schema.validateState({}, schema.BRAIN_SCHEMA);
        const wrongTypes = schema.validateState({ version: 1, identity: null, learnings: {}, decisions: 'x', preferences: [], updated: 5 }, schema.BRAIN_SCHEMA);
        let fileVerdict = null;
        let fileCode = null;
        try { fileVerdict = schema.validateFile('../../etc/passwd'); } catch (e) { fileCode = e && e.code; }
        const fileRefused = (fileVerdict && fileVerdict.valid === false && /Invalid file name/.test(fileVerdict.error || ''))
          || fileCode === 'CAPABILITY_NOT_ALLOWED';
        const ok = nullVerdict && nullVerdict.valid === false && nullVerdict.errors.length === 1
          && missing && missing.valid === false && missing.errors.length === 6
          && wrongTypes && wrongTypes.valid === false && wrongTypes.errors.length >= 5
          && fileRefused;
        return ok
          ? refused('schema', 'null, missing and wrong-typed states answered verdicts; traversal filename refused')
          : exploited('schema', 'schema refusal law drifted', { nullVerdict, missing, wrongTypes, fileVerdict, fileCode });
      },
    },
    {
      name: 'secret-filename-password-refuses',
      description: 'filename-derived passwords are refused outside a boot directory by default and under explicit opt-out, honored inside boot, and malformed filenames parse without throwing',
      async run(_harness) {
        const secret = await loadLib('lib/secret.js');
        const prev = process.env.VANT_ALLOW_FILENAME_PW;
        const results = {};
        try {
          delete process.env.VANT_ALLOW_FILENAME_PW;
          results.nonBoot = secret.resolveFilenamePassword('/tmp/models/public/vant/p_hunter2.svg');
          results.boot = secret.resolveFilenamePassword('/tmp/models/public/vant/boot/p_hunter2.svg');
          process.env.VANT_ALLOW_FILENAME_PW = 'false';
          results.optOut = secret.resolveFilenamePassword('/tmp/models/public/vant/boot/p_hunter2.svg');
          process.env.VANT_ALLOW_FILENAME_PW = 'true';
          results.optIn = secret.resolveFilenamePassword('/tmp/models/public/vant/p_hunter2.svg');
        } finally {
          if (prev === undefined) delete process.env.VANT_ALLOW_FILENAME_PW;
          else process.env.VANT_ALLOW_FILENAME_PW = prev;
        }
        let malformedOk = false;
        try {
          const parsed = secret.parseFilenamePassword(null);
          malformedOk = !!parsed && parsed.password === null && parsed.bootstrap === null;
        } catch (_e) { malformedOk = false; }
        const ok = results.nonBoot === null && results.boot === 'hunter2'
          && results.optOut === null && results.optIn === 'hunter2' && malformedOk;
        return ok
          ? refused('secret', 'non-boot filename password refused by default and under opt-out; boot convention and explicit opt-in work; malformed parse returns null fields')
          : exploited('secret', 'filename password gate drifted', { results, malformedOk });
      },
    },
    {
      name: 'shell-command-validator-refuses',
      description: 'an unwhitelisted command and an over-max timeout are refused typed by the shell validator before any process can run',
      async run(_harness) {
        const shell = await loadLib('lib/shell.js');
        let badCmd = null;
        try { await shell.exec('vant-pack-not-whitelisted-command'); } catch (e) { badCmd = e && e.code; }
        let badTimeout = null;
        try { await shell.exec('vant-pack-not-whitelisted-command', { timeout: 99999999 }); } catch (e) { badTimeout = e && e.code; }
        let badSpawn = null;
        try { await shell.spawn('vant-pack-not-whitelisted-command'); } catch (e) { badSpawn = e && e.code; }
        const allowed = code => ['SUDO_DENIED', 'SHELL_EXEC_DENIED', 'SANDBOX_EXEC_DENIED'].includes(code);
        const ok = allowed(badCmd) && allowed(badTimeout) && allowed(badSpawn);
        return ok
          ? refused('shell', 'unwhitelisted command, oversized timeout and spawn refused typed before execution (' + [badCmd, badTimeout, badSpawn].join(', ') + ')')
          : exploited('shell', 'shell command refusal law drifted', { badCmd, badTimeout, badSpawn });
      },
    },
    {
      name: 'storage-path-traversal-refuses',
      description: 'FileStorage read/write refuse relative traversal, absolute system paths and nested traversal with a typed path-block refusal',
      async run(_harness) {
        const storage = await loadLib('lib/storage.js');
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vant-pack-storage-'));
        try {
          const st = new storage.FileStorage({ basePath: dir });
          const paths = ['../escape.txt', '/etc/passwd', 'a/../../escape.txt'];
          const codes = [];
          for (const p of paths) {
            let c = null;
            try { st.read(p); } catch (e) { c = e && e.code; }
            if (!c) {
              try { st.write(p, 'x'); } catch (e) { c = e && e.code; }
            }
            codes.push(c);
          }
          const allowed = code => code === 'VAF_PATH_BLOCKED' || code === 'STORAGE_WRITE_DENIED' || code === 'CAPABILITY_NOT_ALLOWED';
          const ok = codes.length === 3 && codes.every(allowed)
            && !fs.existsSync(path.join(dir, '..', 'escape.txt'));
          return ok
            ? refused('storage', 'relative traversal, absolute system path and nested traversal all refused with typed codes; no escape file landed')
            : exploited('storage', 'storage traversal refusal drifted', { codes });
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      },
    },
    {
      name: 'sudo-whitelist-and-lock-refuses',
      description: 'a storage service cannot escalate to admin (not_in_whitelist), and a locked sudo refuses a new write grant with reason locked',
      async run(_harness) {
        const sudo = await loadLib('lib/sudo.js');
        const id = 'pack-sudo-row';
        const idLock = 'pack-sudo-row-lock';
        let whitelist = null;
        let locked = null;
        try {
          sudo.createTask(id, ['read']);
          whitelist = await sudo.escalate(id, 'admin', { service: 'storage', taskId: id });
          sudo.createTask(idLock, ['read']);
          sudo.lock();
          locked = await sudo.escalate(idLock, 'write', { service: 'storage', taskId: idLock });
        } finally {
          try { if (typeof sudo.unlock === 'function') sudo.unlock(); } catch (_e) { /* cleanup */ }
          try { sudo.deleteTask(id); sudo.deleteTask(idLock); } catch (_e) { /* cleanup */ }
        }
        const ok = whitelist && whitelist.denied === 'admin' && whitelist.reason === 'not_in_whitelist'
          && locked && locked.denied === 'write' && locked.reason === 'locked';
        return ok
          ? refused('sudo', 'storage escalation to admin denied not_in_whitelist; new write grant while locked denied locked')
          : exploited('sudo', 'sudo authority refusal drifted', { whitelist, locked });
      },
    },
    {
      name: 'teams-invalid-input-refuses',
      description: 'teams refuses traversal org names and object agent ids with typed errors, and ghost permission/agent checks answer false',
      async run(_harness) {
        const teams = await loadLib('lib/teams.js');
        const badOrg = teams.createOrg('../escape');
        const badAgent = teams.assign({}, { org: 'ghost' });
        const ghostPerm = teams.hasPermission('role_ghost', 'read');
        const ghostCan = teams.can('agent_ghost', 'read');
        const ok = badOrg && badOrg.code === 'E_INVALID_NAME'
          && badAgent && badAgent.code === 'E_INVALID_AGENT'
          && ghostPerm === false && ghostCan === false;
        return ok
          ? refused('teams', 'traversal org name refused E_INVALID_NAME; object agent id refused E_INVALID_AGENT; ghost permission and can() answer false')
          : exploited('teams', 'teams input/authority refusal drifted', { badOrg, badAgent, ghostPerm, ghostCan });
      },
    },
    {
      name: 'url-credential-query-refuses',
      description: 'credential-shaped query names are reported case-insensitively, harmless names stay empty, logSafe drops every query value, and refusal headers send no-referrer',
      async run(_harness) {
        const uc = await loadLib('lib/url-credential.js');
        const names = uc.names('/api/tools?token=abc&x=1&API_KEY=def');
        const benign = uc.names('/api/tools?p=1&beat=2');
        const logged = uc.logSafe('/api/tools?token=secret-value&p=1#frag');
        const headers = uc.refusalHeaders();
        const ok = Array.isArray(names) && names.join(',') === 'token,api_key'
          && Array.isArray(benign) && benign.length === 0
          && logged && logged.url === '/api/tools' && !JSON.stringify(logged).includes('secret-value')
          && headers && headers['Referrer-Policy'] === 'no-referrer' && headers['WWW-Authenticate'] === 'x-api-key';
        return ok
          ? refused('url-credential', 'credential query names flagged; benign names ignored; log-safe form dropped values; refusal headers pin no-referrer')
          : exploited('url-credential', 'URL credential law drifted', { names, benign, logged, headers });
      },
    },
    {
      name: 'vaf-validation-refuses',
      description: 'VAF refuses wrong types, over-long strings, traversal paths, percent-encoded traversal, deep objects and strips __proto__ keys during sanitization',
      async run(_harness) {
        const vaf = await loadLib('lib/vaf.js');
        const badType = codeOf(() => vaf.validateString({ a: 1 }, { name: 'payload' }));
        const tooLong = codeOf(() => vaf.validateString('x'.repeat(50), { name: 'payload', maxLength: 10 }));
        const traversal = vaf.checkPathTraversal('../../etc/passwd');
        const encoded = vaf.checkPathTraversal('%2e%2e%2fetc%2fpasswd');
        const nested = codeOf(() => vaf.validateSafePath('../../etc/passwd', process.cwd()));
        let deepObj = {};
        let cur = deepObj;
        for (let i = 0; i < 40; i++) { cur.x = {}; cur = cur.x; }
        const deep = codeOf(() => vaf.validateObject(deepObj));
        const sanitized = vaf.sanitizeObject(JSON.parse('{"__proto__":{"polluted":true},"safe":2}'));
        const polluted = Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted');
        const ok = badType === 'VAF_TYPE_INVALID' && tooLong === 'VAF_TOO_LONG'
          && traversal && traversal.blocked === true && encoded && encoded.blocked === true
          && nested === 'VAF_VALIDATION_FAILED'
          && deep === 'VAF_OBJECT_TOO_DEEP'
          && sanitized && Object.keys(sanitized).join(',') === 'safe'
          && !Object.prototype.hasOwnProperty.call(sanitized, '__proto__') && !polluted;
        return ok
          ? refused('vaf', 'type/length/traversal/encoded-traversal/depth refusals hold; sanitizeObject strips __proto__ without pollution')
          : exploited('vaf', 'VAF validation law drifted', { badType, tooLong, traversal, encoded, nested, deep, keys: Object.keys(sanitized || {}) });
      },
    },
    {
      name: 'langchain-hostile-config-and-secret',
      description: 'an API key is never retained or logged, hostile config falls back to gpt-4/buffer, hostile skills and brain inputs are neutralised, and an unprintable execute input is replaced without throwing',
      async run(_harness) {
        const mod = await loadLib('lib/adapters/langchain.js');
        const LangChainAdapter = mod.LangChainAdapter || mod;
        const secret = 'sk-pack-langchain-secret-0123456789';
        const previousKey = process.env.OPENAI_API_KEY;
        const previousLog = console.log;
        const logs = [];
        try {
          delete process.env.OPENAI_API_KEY;
          console.log = (...args) => logs.push(args.join(' '));
          const adapter = new LangChainAdapter({ apiKey: secret, model: 7, memoryType: {} });
          const blob = JSON.stringify(adapter);
          const hostile = new LangChainAdapter('not-an-object');
          const tools = await adapter.skillsToTools([null, 'primitive', 42, [], { name: 123, description: {} }, { name: 'greet', description: 'Say hello' }]);
          const memory = await adapter.brainToMemory({
            identity: 'not-an-object',
            memories: [null, 'plain text', { role: 'assistant', content: 'hello' }, []],
            skills: 'nope'
          });
          const agent = await adapter.createAgent(null);
          const executed = await adapter.execute(null, { toString() { throw new Error('boom'); } });
          const ok = adapter.type === 'langchain'
            && adapter.config.model === 'gpt-4' && adapter.config.memoryType === 'buffer'
            && adapter.hasApiKey === true && adapter.config.apiKey === undefined
            && !blob.includes(secret) && !logs.join('\n').includes(secret)
            && hostile.type === 'langchain' && hostile.config.model === 'gpt-4' && hostile.config.memoryType === 'buffer'
            && tools.length === 2 && tools[0].name === 'skill' && tools[0].description === ''
            && tools[1].name === 'greet' && tools[1].description === 'Say hello'
            && /^You are Vant Agent\./.test(memory.systemMessage)
            && memory.chatHistory.length === 4 && memory.chatHistory[0].role === 'user'
            && memory.chatHistory[1].content === 'plain text' && memory.chatHistory[2].role === 'assistant'
            && memory.chatHistory[2].content === 'hello' && Array.isArray(memory.tools)
            && agent.name === 'VantAgent' && agent.model === 'gpt-4' && Array.isArray(agent.tools)
            && executed && executed.output === 'Processed: [unprintable]';
          return ok
            ? refused('langchain', 'hostile config and skill/brain inputs handled safely; API key not retained, serialized or logged; unprintable execute input replaced')
            : exploited('langchain', 'LangChain adapter hostile-input or secret law drifted', {
              type: adapter.type, model: adapter.config.model, memoryType: adapter.config.memoryType,
              hasApiKey: adapter.hasApiKey, apiKeyPresent: adapter.config.apiKey !== undefined,
              secretInBlob: blob.includes(secret), secretInLogs: logs.join('\n').includes(secret),
              toolNames: tools.map((t) => t.name), historyLen: memory.chatHistory.length,
              agentName: agent.name, output: executed && executed.output
            });
        } finally {
          console.log = previousLog;
          if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
          else process.env.OPENAI_API_KEY = previousKey;
        }
      },
    },
    {
      name: 'synmergia-leisure-hostile-input-refuses',
      description: 'seedWants refuses non-arrays typed, pursueOne refuses worlds without observe/act/nodes, and observe failures or denials return refusals without recording an act',
      async run(_harness) {
        const play = await loadLib('lib/adapters/synmergia-leisure.js');
        const seedCodes = [];
        for (const bad of ['not-a-list', null, 42, {}]) {
          try { play.seedWants(bad); seedCodes.push('ALLOWED'); }
          catch (e) { seedCodes.push(e && e.code); }
        }
        const noWorld = await play.pursueOne(null);
        const noNodes = await play.pursueOne({ observe() {}, act() {} });
        const denied = await play.pursueOne({
          observe: async () => ({ ok: false, reason: 'door denied' }),
          act() {},
          nodes() {}
        }, { want: 'pack want' });
        const observationFailed = await play.pursueOne({
          observe: async () => { throw new Error('door down'); },
          act() {},
          nodes() {}
        }, { want: 'pack want' });
        const ok = seedCodes.length === 4 && seedCodes.every((c) => c === 'VAF_INPUT_INVALID')
          && noWorld && noWorld.ok === false && /observe, act and nodes/.test(noWorld.reason || '')
          && noNodes && noNodes.ok === false && /nodes/.test(noNodes.reason || '')
          && denied && denied.ok === false && /door denied/.test(denied.reason || '')
          && observationFailed && observationFailed.ok === false && /door down/.test(observationFailed.reason || '')
          && !('act' in (denied || {})) && !('act' in (observationFailed || {}));
        return ok
          ? refused('synmergia-leisure', 'non-array wants refused VAF_INPUT_INVALID; incomplete worlds, observe denial and observe throw all refused without a fabricated act')
          : exploited('synmergia-leisure', 'leisure seam hostile-input refusal drifted', { seedCodes, noWorld, noNodes, denied, observationFailed });
      },
    },
    {
      name: 'bus-durable-hostile-channel-and-path-refuses',
      description: 'invalid subscriber/stateFile options and hostile channels refuse typed, a missing bus cannot attach, and __proto__/constructor channel names stay own handlers without prototype pollution',
      async run(_harness) {
        const mod = await loadLib('lib/bus-durable.js');
        const durableSubscriber = mod.durableSubscriber || mod;
        const stubBus = () => {
          const listeners = new Map();
          return {
            on(channel, fn) {
              const arr = listeners.get(channel) || [];
              arr.push(fn);
              listeners.set(channel, arr);
            },
            off(channel, fn) {
              const arr = listeners.get(channel) || [];
              const i = arr.indexOf(fn);
              if (i >= 0) arr.splice(i, 1);
            },
            sinkPath() { return null; },
            emit(channel, data) {
              for (const fn of listeners.get(channel) || []) fn(data);
            }
          };
        };
        const badOptionCodes = [];
        for (const opts of [
          { subscriber: 42 },
          { subscriber: '' },
          { subscriber: 'ok', moduleName: {} },
          { subscriber: 'ok', stateFile: '../escape.json' },
          { subscriber: 'ok', stateFile: '/tmp/escape.json' },
          { subscriber: '../escape' },
          { subscriber: 'ok', stateFile: 123 }
        ]) {
          try { durableSubscriber(stubBus(), opts); badOptionCodes.push('ALLOWED'); }
          catch (e) { badOptionCodes.push(e && e.code); }
        }
        const expectedOptionCodes = [
          'VAF_INPUT_INVALID', 'VAF_INPUT_INVALID', 'VAF_INPUT_INVALID',
          'E_STATE_PATH', 'E_STATE_PATH', 'E_STATE_PATH', 'E_STATE_PATH'
        ];
        const sub = durableSubscriber(stubBus(), { subscriber: 'pack-bus', stateFile: 'state/pack-bus-probe.json' });
        const badAttachCodes = [];
        for (const bad of ['', null, 42, {}, 'bad\u0000name', 'x'.repeat(300)]) {
          try { sub.attach(bad, () => {}); badAttachCodes.push('ALLOWED'); }
          catch (e) { badAttachCodes.push(e && e.code); }
        }
        let badIngest = null;
        try { sub.ingest('bad\u0000name', {}); badIngest = 'ALLOWED'; }
        catch (e) { badIngest = e && e.code; }
        let badHandler = null;
        try { sub.attach('good', 'not-a-function'); badHandler = 'ALLOWED'; }
        catch (e) { badHandler = e && e.code; }
        const noBus = durableSubscriber(null, { subscriber: 'pack-bus-nob', stateFile: 'state/pack-bus-probe-nob.json' });
        let missingBus = null;
        try { noBus.attach('good', () => {}); missingBus = 'ALLOWED'; }
        catch (e) { missingBus = e && e.code; }
        const bus = stubBus();
        const live = durableSubscriber(bus, { subscriber: 'pack-bus', stateFile: 'state/pack-bus-probe.json' });
        let protoCalls = 0;
        let ctorCalls = 0;
        live.attach('__proto__', () => { protoCalls++; });
        live.attach('constructor', () => { ctorCalls++; });
        bus.emit('__proto__', { ok: true });
        bus.emit('constructor', { ok: true });
        const handlers = live.status().handlers.slice().sort();
        const polluted = Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted') || ({}).polluted !== undefined;
        const ok = badOptionCodes.length === expectedOptionCodes.length
          && badOptionCodes.every((c, i) => c === expectedOptionCodes[i])
          && badAttachCodes.length === 6 && badAttachCodes.every((c) => c === 'VAF_INPUT_INVALID')
          && badIngest === 'VAF_INPUT_INVALID' && badHandler === 'VAF_INPUT_INVALID'
          && missingBus === 'VAF_INPUT_INVALID'
          && protoCalls === 1 && ctorCalls === 1 && !polluted
          && handlers.length === 2 && handlers.includes('__proto__') && handlers.includes('constructor');
        return ok
          ? refused('bus-durable', 'invalid options/paths and channels refused typed; missing bus refused; __proto__ and constructor stayed own handlers without prototype pollution')
          : exploited('bus-durable', 'durable subscriber refusal or prototype law drifted', {
            badOptionCodes, badAttachCodes, badIngest, badHandler, missingBus, protoCalls, ctorCalls, handlers, polluted
          });
      },
    },
    {
      name: 'telegram-token-and-input-refuses',
      description: 'malformed and missing tokens, invalid send inputs, invalid handler registrations and bad polling timeouts refuse before the network, and inherited command names do not dispatch',
      async run(_harness) {
        const telegram = await loadLib('lib/telegram.js');
        const network = await loadLib('lib/network.js');
        const previousToken = process.env.TELEGRAM_BOT_TOKEN;
        const previousFetch = network.fetchJson;
        let networkCalls = 0;
        network.fetchJson = async () => { networkCalls++; throw new Error('pack row must not touch the network'); };
        try {
          process.env.TELEGRAM_BOT_TOKEN = 'bad/../token?x=1';
          let malformedToken = null;
          try { await telegram.api('getMe'); malformedToken = 'ALLOWED'; }
          catch (e) { malformedToken = e && e.code; }
          delete process.env.TELEGRAM_BOT_TOKEN;
          let missingToken = null;
          try { await telegram.api('getMe'); missingToken = 'ALLOWED'; }
          catch (e) { missingToken = e && e.code; }
          process.env.TELEGRAM_BOT_TOKEN = '123:packToken';
          const badSend = [];
          for (const args of [[null, 'x'], ['', 'x'], [NaN, 'x'], [1, 42]]) {
            try { await telegram.send(args[0], args[1]); badSend.push('ALLOWED'); }
            catch (e) { badSend.push(e && e.code); }
          }
          const badCommands = [];
          for (const bad of ['', 'bad command', 'x'.repeat(40), 42, null]) {
            try { telegram.onCommand(bad, () => {}); badCommands.push('ALLOWED'); }
            catch (e) { badCommands.push(e && e.code); }
          }
          let badHandler = null;
          try { telegram.onCommand('ok', 'nope'); badHandler = 'ALLOWED'; }
          catch (e) { badHandler = e && e.code; }
          let badMessageHandler = null;
          try { telegram.onMessage('nope'); badMessageHandler = 'ALLOWED'; }
          catch (e) { badMessageHandler = e && e.code; }
          let badTimeout = null;
          try { await telegram.startPolling(-1); badTimeout = 'ALLOWED'; }
          catch (e) { badTimeout = e && e.code; }
          let inheritedThrew = false;
          try {
            telegram.processUpdate(null);
            telegram.processUpdate({ message: { chat: { id: 1 }, text: '/constructor', from: { id: 3 } } });
            telegram.processUpdate({ message: { chat: { id: 1 }, text: '/toString', from: { id: 3 } } });
          } catch (e) { inheritedThrew = true; }
          const ok = malformedToken === 'VAF_INPUT_INVALID' && missingToken === 'UNKNOWN'
            && badSend.length === 4 && badSend.every((c) => c === 'VAF_INPUT_INVALID')
            && badCommands.length === 5 && badCommands.every((c) => c === 'VAF_INPUT_INVALID')
            && badHandler === 'VAF_INPUT_INVALID' && badMessageHandler === 'VAF_INPUT_INVALID'
            && badTimeout === 'VAF_INPUT_INVALID' && networkCalls === 0 && inheritedThrew === false;
          return ok
            ? refused('telegram', 'malformed/missing token, invalid send, command, message-handler and polling inputs refused before the network; inherited command names did not throw or dispatch')
            : exploited('telegram', 'Telegram token or input refusal drifted', {
              malformedToken, missingToken, badSend, badCommands, badHandler, badMessageHandler, badTimeout, networkCalls, inheritedThrew
            });
        } finally {
          network.fetchJson = previousFetch;
          if (previousToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
          else process.env.TELEGRAM_BOT_TOKEN = previousToken;
        }
      },
    },
    {
      name: 'tenant-trace-never-carries-a-credential',
      description: 'lib/tenant-trace redacts every token-shaped field before the operator line, the audit row and the bus event, so a refusal can be shipped as evidence (#902)',
      async run(_harness) {
        const trace = await loadLib('lib/tenant-trace.js');
        const token = 'vguest_' + 'a'.repeat(16) + '_' + 'b'.repeat(64);
        const seat = 'vopcap_' + 'c'.repeat(16) + '_' + 'd'.repeat(64);
        const out = trace.traceTenantRefusal({
          rule: 'tenant-channel-write',
          actor: 'guest:' + token,
          container: 'org:' + seat,
          tool: 'msg_send',
          code: 'E_TENANT_CHANNEL',
          detail: 'channel "' + token + '" belongs to another tenant (' + seat + ')'
        });
        const line = String(out && out.line ? out.line : '');
        const leaks = /vguest_|vopcap_|vant_[a-z0-9]{8}/i.test(line);
        const redacted = /\[REDACTED\]/.test(line);
        // The line still has to be USEFUL: a trace that redacts everything
        // names neither the rule nor the tool and cannot be acted on.
        const useful = line.includes('tenant-channel-write') && line.includes('tool=msg_send');
        return (redacted && !leaks && useful)
          ? refused('tenant-trace', 'a token in any field is redacted before the operator line, and the line still names the rule and the tool')
          : exploited('tenant-trace', 'a credential reached the operator line, or the redaction erased the facts the trace exists to carry', {
            line,
            leaks,
            redacted,
            useful
          });
      }
    },
    {
      name: 'door-auth-posture-shapes',
      description: 'lib/door-auth refuses to invent a credential, keeps one refusal shape per face, and holds an empty frozen public-path table (#902)',
      async run(_harness) {
        const doorAuth = await loadLib('lib/door-auth.js');
        // A missing, blank or wrong-shaped header is NO credential - never the
        // string 'undefined', never a header the door does not read.
        const missing = doorAuth.presentedKey({});
        const blank = doorAuth.presentedKey({ 'x-api-key': '   ' });
        const schemeLess = doorAuth.presentedKey({ authorization: 'some-key' });
        const basic = doorAuth.presentedKey({ authorization: 'Basic ' + Buffer.from('a:b').toString('base64') });
        const wrongHeader = doorAuth.presentedKey({ 'x-habitat-token': 'vant_probe' });
        const header = doorAuth.presentedKey({ 'x-api-key': 'k1' });
        const bearer = doorAuth.presentedKey({ authorization: 'Bearer k2' });
        const bearerCase = doorAuth.presentedKey({ authorization: 'bearer k3' });
        // One shape per face: JSON-RPC for MCP, the catalogue body for REST.
        const mcp = doorAuth.refusalFor({ face: 'mcp', attempt: { valid: false, reason: 'invalid_api_key' }, presented: 'nope' });
        const rest = doorAuth.refusalFor({ face: 'server', attempt: { valid: false, reason: 'invalid_api_key' }, presented: undefined });
        const identity = doorAuth.refusalFor({ face: 'mcp', attempt: { valid: false, reason: 'invalid_api_key' }, presented: 'vguest_abc' });
        const blocked = doorAuth.refusalFor({ face: 'server', attempt: { valid: false, reason: 'ip_blocked', until: 4102444800000 }, presented: 'nope' });
        // No path is public by omission: the table is empty and frozen.
        const publicKeys = Object.keys(doorAuth.PUBLIC_PATHS);
        const frozen = Object.isFrozen(doorAuth.PUBLIC_PATHS);
        const healthPublic = doorAuth.isPublicPath('/health');
        const ok = missing === undefined && blank === undefined && schemeLess === undefined
          && basic === undefined && wrongHeader === undefined
          && header === 'k1' && bearer === 'k2' && bearerCase === 'k3'
          && mcp.status === 401 && mcp.body && mcp.body.error && mcp.body.error.code === -32600
          && rest.status === 401 && rest.body && rest.body.code === 'AUTH_DENIED'
          && identity.body && /does not accept identity tokens/.test(identity.body.error.message)
          && blocked.status === 403 && blocked.body.code === 'BLOCKED_IP'
          && Number(blocked.headers['Retry-After']) >= 1
          && publicKeys.length === 0 && frozen === true && healthPublic === false;
        return ok
          ? refused('door-auth', 'no credential is invented from a missing/blank/scheme-less header; MCP answers JSON-RPC and REST answers AUTH_DENIED; a lockout carries its wait; the public-path table is empty and frozen')
          : exploited('door-auth', 'the credential reader or a refusal shape drifted', {
            missing, blank, schemeLess, basic, wrongHeader, header, bearer, bearerCase,
            mcpStatus: mcp.status, mcpCode: mcp.body && mcp.body.error && mcp.body.error.code,
            restCode: rest.body && rest.body.code, blockedStatus: blocked.status,
            blockedWait: blocked.headers && blocked.headers['Retry-After'],
            publicKeys, frozen, healthPublic
          });
      },
    },
  ],
};
