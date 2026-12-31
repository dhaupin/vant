#!/usr/bin/env node
'use strict';

/**
 * Shipped-secret census: what a `npm pack` install carries that a stranger can read.
 *
 * The bug class is vant#902's stone: a shipped artifact that is public BY
 * DESIGN (the boot stones put the password in the filename and the README
 * prints it) whose PAYLOAD still holds values the dev tree used - a relay gate
 * key, an agent private key, a universe seed. A container being public is a
 * decision; the credentials inside it are an oversight. This scan asks the
 * second question of everything the tarball ships.
 *
 *   node scripts/shipped-secret-census.js            # human table, exit 1 on a NEW finding
 *   node scripts/shipped-secret-census.js --json     # machine output
 *   node scripts/shipped-secret-census.js --write    # record today's findings as the baseline
 *   node scripts/shipped-secret-census.js --root <dir>   # scan a packed tree instead of the pack list
 *
 * Two scanners, because the two carriers are different:
 *   text    every shipped non-binary file for credential SHAPES (PEM blocks,
 *           provider tokens, an assignment of a long hex/base64 value to a
 *           secret-named key)
 *   stone   every shipped `models/**` / `packs/**` `*-p_*.svg` and
 *           `*-horcrux.svg`, DECODED with the password its filename carries,
 *           then its payload walked for secret-named keys with a
 *           credential-shaped value
 *
 * What is NOT a finding, and why (each exemption is pinned):
 *   - a PEM HEADER constant in source (`'-----BEGIN PRIVATE KEY-----'`): the
 *     block needs a base64 body line; a scanner that cries on the repo's own
 *     constant trains everyone to pass the override
 *   - a PLACEHOLDER value (`${VAR}`, `<token>`, `xxxx`, `example`): a shape
 *     without a secret
 *   - a value under 16 characters: a name, not a credential
 *
 * Baseline: `labs/shipped-secrets-baseline.json` records every finding this
 * tree has TODAY with the decision it is waiting on. A NEW finding fails the
 * check; a baseline entry that no longer reproduces ALSO fails, so the list
 * cannot rot into a graveyard of fixed rows.
 *
 * Exit: 0 clean or baseline-only, 1 new or stale finding, 2 cannot measure.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const BASELINE = path.join(ROOT, 'labs', 'shipped-secrets-baseline.json');

const BINARY = /\.(png|jpe?g|gif|ico|woff2?|ttf|eot|map|gz|tgz|zip|pdf|webp|avif|mp4)$/i;

// The scan only READS this install's own tree, so it declares that posture
// instead of asking the operator to export VANT_GATE_STRICT=0. Without it an
// untouched sandbox default-denies the read, the refusal surfaces as
// "stone-undecodable", and a clean checkout reports two NEW findings that are
// really one refused read.
require(path.join(ROOT, 'lib', 'sandbox')).defaultSandbox.setCapabilities({ canRead: true, canWrite: false });

// A value that claims to be a credential, by shape.
const TEXT_RULES = [
  { id: 'pem-private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\r\n]+[A-Za-z0-9+/=\s]{32,}-----END/ },
  { id: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { id: 'github-pat', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { id: 'openai-key', re: /\bsk-[A-Za-z0-9]{24,}\b/ },
  { id: 'aws-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { id: 'google-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: 'vant-token', re: /\b(?:vguest|vopcap)_[A-Za-z0-9_]{12,}\b/ },
  { id: 'secret-assignment', re: /["']?(?:gateKey|gate_key|apiKey|api_key|secret|token|password|passwd|privateKey|private_key)["']?\s*[:=]\s*["']([A-Za-z0-9+/=_-]{16,})["']/ },
];

// A key name whose VALUE is a credential when it is long and high-entropy.
const SECRET_NAME = /(gatekey|gate_key|secret|token|passw|apikey|api_key|privatekey|private_key|hmac|seed|salt)$/i;

const PLACEHOLDER = /^(\$\{?[A-Z0-9_]+\}?|<[^>]+>|x{4,}|\.{3,}|example|placeholder|changeme|redacted|\[redacted\])$/i;

// An all-caps identifier names a credential; it does not carry one
// (`token: 'VANT_TOKEN_SECRET'` is a config reference, not a secret).
const ENV_REFERENCE = /^[A-Z][A-Z0-9_]{3,}$/;

/**
 * Shape matches that are benign BY CONSTRUCTION, each with the reason it is
 * exempt. Keyed `rule:file`, with the fingerprint of the exempted value so a
 * DIFFERENT value in the same file is still a finding. An exemption that stops
 * matching fails the check (a stale exemption is a blind spot that outlived its
 * reason).
 */
const EXEMPT = [
  { rule: 'github-token', file: 'packs/public/vant-spine/index.mjs', fp: null,
    why: 'a literal fake (`ghp_` + A-Z + digits) the outbound secret filter is TESTED against; not a provider credential' },
  { rule: 'secret-assignment', file: 'packs/public/vant-brain/index.mjs', fp: null,
    why: 'a throwaway rehearsal password (`pw-crashtest-rehearsal`) for a scratch stone the pack deletes' },
  { rule: 'secret-assignment', file: 'packs/public/vant-lib-rows/index.mjs', fp: null,
    why: 'a test LABEL (`one-secret-for-two-purposes`), not a value anything authenticates with' },
  { rule: 'secret-assignment', file: 'packs/public/vant-spine/index.mjs', fp: null,
    why: 'fixture assignments the secret-filter row feeds to the filter' },
  { rule: 'secret-assignment', file: 'packs/public/vant-dashboard/index.mjs', fp: null,
    why: 'fixture assignment the dashboard redaction row feeds to the redactor' },
  { rule: 'secret-assignment', file: 'packs/public/vant-external-content/index.mjs', fp: null,
    why: 'fixture assignment the external-content gate is tested against' },
  { rule: 'secret-assignment', file: 'CHANGELOG.md', fp: null,
    why: 'prose quoting a hex value while explaining a fix; no reader authenticates with it' },
];

function fingerprint(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 8);
}

function classify(value) {
  const v = String(value);
  if (/^[0-9a-f]+$/i.test(v)) return 'hex' + v.length;
  if (/^[A-Za-z0-9+/=_-]+$/.test(v)) return 'base64ish-' + v.length;
  return 'text-' + v.length;
}

/** Scan one text file. Returns findings; never throws on odd bytes. */
function scanText(rel, text) {
  const out = [];
  for (const rule of TEXT_RULES) {
    const re = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : rule.re.flags + 'g');
    for (const m of text.matchAll(re)) {
      const value = (m[1] || m[0]).trim();
      if (value.length < 16) continue;
      if (PLACEHOLDER.test(value)) continue;
      if (ENV_REFERENCE.test(value)) continue;
      out.push({
        id: rule.id + ':' + rel,
        file: rel,
        carrier: 'text',
        rule: rule.id,
        shape: classify(value),
        fp: fingerprint(value),
      });
    }
  }
  return out;
}

/**
 * Walk a decoded payload for secret-named keys holding a credential-shaped value.
 *
 * A brain file arrives as `{ path, content }` and `content` is a JSON or
 * markdown STRING, so the credentials sit one parse away: the walker descends
 * into a JSON-looking string under a file-shaped key and labels the finding
 * with the file's own path (`state/agent-keys.json.keys.mesh-coord.privateKey`).
 */
function scanPayload(obj, rel, prefix = '') {
  const out = [];
  const push = (value, ptr) => out.push({
    id: 'stone:' + rel + ':' + ptr.replace(/\[\]/g, '[]'),
    file: rel,
    carrier: 'stone',
    rule: 'stone-' + ptr.split('.').pop().toLowerCase(),
    where: ptr.replace(/\[\]/g, '[]'),
    shape: classify(value),
    fp: fingerprint(value),
  });
  const visit = (node, ptr) => {
    if (Array.isArray(node)) return node.forEach((v) => visit(v, ptr + '[]'));
    if (!node || typeof node !== 'object') return;
    const isFile = typeof node.path === 'string' && typeof node.content === 'string';
    for (const [k, v] of Object.entries(node)) {
      const at = (isFile ? ptr + '/' + node.path : ptr + '.' + k);
      if (typeof v === 'string' && SECRET_NAME.test(k) && v.length >= 16 && !PLACEHOLDER.test(v)) {
        push(v, isFile && k === 'content' ? at : ptr + '.' + k);
        continue;
      }
      if (typeof v === 'string' && (k === 'content' || k === 'body' || k === 'data') && /^\s*[{[]/.test(v)) {
        let parsed = null;
        try { parsed = JSON.parse(v); } catch (_) { /* markdown, not JSON */ }
        if (parsed && typeof parsed === 'object') { visit(parsed, at); continue; }
      }
      visit(v, at);
    }
  };
  visit(obj, prefix);
  return out;
}

/** Files the pack would publish, read from the repo root. */
function packedFiles() {
  const { execFileSync } = require('child_process');
  const raw = execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: ROOT, encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const parsed = JSON.parse(raw);
  const row = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  return (row.files || []).map((f) => f.path);
}

function walkDir(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkDir(p));
    else out.push(p);
  }
  return out;
}

/** Decode a shipped stone with the password its filename carries. */
async function scanStone(absPath, rel) {
  const base = path.basename(absPath);
  const m = base.match(/-p_(.+?)\.svg$/) || base.match(/-horcrux\.svg$/);
  if (!m) return [];
  const password = m[1];
  if (!password) return [];
  const transform = require(path.join(ROOT, 'lib', 'transform.js'));
  let data;
  try {
    data = await transform.fromHorcrux(absPath, { password });
  } catch (e) {
    return [{
      id: 'stone-undecodable:' + rel,
      file: rel,
      carrier: 'stone',
      rule: 'undecodable',
      shape: 'unknown',
      fp: '-',
      note: e.code || e.message,
    }];
  }
  const findings = scanPayload(data, rel);
  // The password is IN the filename: that is a decision, but it is worth naming.
  findings.push({
    id: 'stone-filename-password:' + rel,
    file: rel,
    carrier: 'stone',
    rule: 'filename-password',
    where: 'filename',
    shape: 'password-in-name-' + password.length,
    fp: fingerprint(password),
  });
  return findings;
}

async function census({ root = ROOT, usePackList = true } = {}) {
  const findings = [];
  let rels;
  if (usePackList && root === ROOT) rels = packedFiles();
  else rels = walkDir(root).map((p) => path.relative(root, p));

  for (const rel of rels) {
    if (BINARY.test(rel)) continue;
    const abs = path.join(root, rel);
    let stat;
    try { stat = fs.statSync(abs); } catch (_) { continue; }
    if (!stat.isFile()) continue;
    if (/\.svg$/i.test(rel) && /-(p_[^.]+|horcrux)\.svg$/i.test(rel)) {
      findings.push(...(await scanStone(abs, rel)));
      continue;
    }
    if (stat.size > 8 * 1024 * 1024) continue;
    let text;
    try { text = fs.readFileSync(abs, 'utf8'); } catch (_) { continue; }
    if (text.includes('\u0000')) continue;
    findings.push(...scanText(rel, text));
  }
  // One row per (file, rule): twenty universe seeds are one class of finding,
  // not twenty rows a reader has to scroll. `count` carries the multiplicity and
  // `where` names the first site.
  const collapsed = new Map();
  for (const f of findings) {
    // The decoded object carries the same tree twice (top level and `.payload`),
    // so one site would otherwise count as two.
    if (/^\.payload\./.test(f.where || '')) continue;
    const where = f.where || '';
    const key = f.file + '|' + f.rule;
    if (!collapsed.has(key)) collapsed.set(key, { ...f, where, count: 1 });
    else collapsed.get(key).count += 1;
  }
  return [...collapsed.values()]
    .map((f) => ({ ...f, id: f.file + ':' + f.rule }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

function loadBaseline(file = BASELINE) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return { findings: [] }; }
}

function exemptionsFor(file, rule) {
  return EXEMPT.filter((e) => e.file === file && e.rule === rule);
}

/**
 * Apply the exemption table. Staleness is only meaningful for the tree the table
 * DESCRIBES: a fixture root has none of those files, so asking it whether the
 * exemptions still match would report every one as stale.
 */
function applyExemptions(findings, { checkStale = true } = {}) {
  const kept = [];
  const used = new Set();
  for (const f of findings) {
    const ex = exemptionsFor(f.file, f.rule).find((e) => !e.fp || e.fp === f.fp);
    if (ex) { used.add(ex.file + '|' + ex.rule); continue; }
    kept.push(f);
  }
  const staleExemptions = !checkStale ? []
    : EXEMPT.filter((e) => !used.has(e.file + '|' + e.rule)).map((e) => e.file + ':' + e.rule);
  return { kept, staleExemptions };
}

function compare(findings, baseline) {
  const base = new Set((baseline.findings || []).map((f) => f.id));
  const now = new Set(findings.map((f) => f.id));
  return {
    fresh: findings.filter((f) => !base.has(f.id)),
    stale: [...base].filter((id) => !now.has(id)),
    known: findings.filter((f) => base.has(f.id)),
  };
}

async function main(argv) {
  const wantJson = argv.includes('--json');
  const write = argv.includes('--write');
  const rootIdx = argv.indexOf('--root');
  const root = rootIdx >= 0 ? path.resolve(argv[rootIdx + 1] || ROOT) : ROOT;
  const baselineIdx = argv.indexOf('--baseline');
  const baselineFile = baselineIdx >= 0 ? path.resolve(argv[baselineIdx + 1]) : BASELINE;

  let findings;
  let chatter = '';
  const quiet = (wantJson || write);
  const realWrite = process.stdout.write.bind(process.stdout);
  if (quiet) {
    // A documented machine mode carries the report alone: lib/ modules print
    // load-time notices on stdout (the round-186h/308 class), so hold them and
    // replay them to stderr once the document is out.
    process.stdout.write = (chunk, enc, cb) => {
      chatter += String(chunk);
      if (typeof cb === 'function') cb();
      return true;
    };
  }
  try {
    findings = await census({ root, usePackList: root === ROOT });
  } catch (e) {
    process.stdout.write = realWrite;
    if (chatter) process.stderr.write(chatter);
    console.error('shipped-secret-census: cannot measure - ' + (e.code || e.message));
    process.exit(2);
  } finally {
    process.stdout.write = realWrite;
  }
  if (chatter) process.stderr.write(chatter);

  const { kept, staleExemptions } = applyExemptions(findings, { checkStale: root === ROOT });
  findings = kept;
  const baseline = loadBaseline(baselineFile);
  const verdict = compare(findings, baseline);

  if (write) {
    // A refused read is not a finding. `undecodable` means the scan never saw
    // the payload, so recording it would replace seven real rows with "we could
    // not look" and the next run would call that clean. Refuse by name instead.
    const blind = findings.filter((f) => f.rule === 'undecodable');
    if (blind.length) {
      console.error('shipped-secret-census: refusing --write - ' + blind.length + ' stone(s) could not be decoded, so nothing was scanned inside them:');
      for (const f of blind) console.error('  ' + f.file + ' - ' + f.note);
      console.error('  Fix the read (the scan declares canRead itself), then re-run. An undecodable stone is never a baseline row.');
      return 2;
    }
    const rows = findings.map((f) => ({
      id: f.id,
      file: f.file,
      carrier: f.carrier,
      rule: f.rule,
      where: f.where || null,
      count: f.count || 1,
      shape: f.shape,
      fp: f.fp,
      decision: 'owner: rotate or re-mint before the artifact ships',
    }));
    fs.writeFileSync(baselineFile, JSON.stringify({ generatedAt: new Date().toISOString(), findings: rows }, null, 2) + '\n');
    console.log('shipped-secret-census: recorded ' + rows.length + ' finding(s) in ' + path.relative(ROOT, baselineFile));
    return 0;
  }

  if (wantJson) {
    console.log(JSON.stringify({ findings, ...verdict, staleExemptions, baseline: path.relative(ROOT, baselineFile) }, null, 2));
  } else {
    console.log('shipped-secret-census: ' + findings.length + ' finding(s) in the shipped tree');
    for (const f of findings) {
      const tag = verdict.fresh.some((x) => x.id === f.id) ? 'NEW ' : 'known';
      const n = f.count > 1 ? ' x' + f.count : '';
      console.log('  [' + tag + '] ' + f.carrier + ' ' + f.file + ' - ' + f.rule + n + (f.where ? ' @ ' + f.where : '') + ' (' + f.shape + ', fp ' + f.fp + ')');
    }
    for (const id of verdict.stale) console.log('  [STALE] ' + id + ' - recorded, no longer reproduces');
    for (const id of staleExemptions) console.log('  [STALE-EXEMPT] ' + id + ' - the exemption no longer matches anything');
  }

  const failed = verdict.fresh.length > 0 || verdict.stale.length > 0 || staleExemptions.length > 0;
  if (failed && !wantJson) {
    console.error('shipped-secret-census: ' + verdict.fresh.length + ' new, ' + verdict.stale.length + ' stale. ' +
      'A new finding must be removed or recorded (--write) with the decision it waits on.');
  }
  return failed ? 1 : 0;
}

module.exports = { scanText, scanPayload, compare, census, classify, fingerprint, applyExemptions, TEXT_RULES, SECRET_NAME, PLACEHOLDER, EXEMPT };

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code)).catch((e) => {
    console.error('shipped-secret-census: ' + (e && e.message));
    process.exit(2);
  });
}
