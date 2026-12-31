/**
 * Onboard - Knowledge base / onboarding runtime (v0.8.6)
 * WITH EVENT EMISSIONS - knowledge loaded emits globally
 * Loads and manages brain files for onboarding
 *
 * Usage:
 *   const onboard = require('./onboard');
 *   onboard.getBrainFiles();     // Get all brain .md files
 *   onboard.getSystemFiles();  // Get underscore-prefixed system files
 *   onboard.search(query);     // Search onboarded content
 *   onboard.getWakeBriefing(); // Wake-time briefing for agents
 */

// ==================== EVENT SYSTEM ====================
let _event = null;
function _emit(event, data) {
    if (!_event) {
        try { _event = require('./event'); } catch (e) { return; }
    }
    if (_event && _event.emit) {
        _event.emit(event, data);
    }
}

const fs = require('fs');
const primitives = require('./primitives');
const vaf = require("./vaf");
const path = require('path');
const brain = require('./brain');
const pipeline = require('./pipeline');
// (pass 35) _checkRead threw `new errors.VantError` with no errors module in
// scope — a ReferenceError its own try/catch swallowed, so the sandbox read
// gate silently no-op'd. Same latent bug class webhooks._checkNetwork had.
const errors = require('./error');

// Public path for system files (meta.json, _succession.json)
const PUBLIC_DIR = brain.getPublicPath();

// The extensions the loader treats as brain content (lib/brain.readDir /
// lib/format). Used only for per-brain counting in getStackOnboardStatus.
const CORPUS_EXTS = new Set(['.md', '.json', '.yaml', '.yml', '.txt', '.ini']);
// loadCorpus keeps the normalized format (md/json/yaml/txt), the basename
// without extension, and the real file extension (`ext`). Use that metadata
// so non-markdown root files keep .yml/.ini/etc. without probing the disk.
const FORMAT_EXTS = { md: ['.md'], json: ['.json'], yaml: ['.yaml', '.yml'], txt: ['.txt', '.ini'] };
function _corpusFilename(f) {
  if (String(f.id).includes('/')) return f.id + (f.ext || '.md');
  if (f.ext) return f.id + f.ext;
  const exts = FORMAT_EXTS[f.format] || ['.md'];
  return f.id + exts[0];
}

/**
 * (round 30) Read a brain-level JSON file, preferring the ACTIVE BRAIN's own
 * copy over the OS template's.
 *
 * `PUBLIC_DIR` is the template. The old code read meta.json/_succession.json
 * from it unconditionally while files/systems came from the active brain, so
 * `vant onboard wake` on a private brain printed the public template's version
 * and description as that brain's own (measured: models/public/vant/meta.json
 * exists at 0.8.6, models/private/vant/meta.json does not). Same precedence
 * lib/succession.js documents: the brain's private copy wins, the shipped
 * template stays a read-only fallback.
 *
 * An own file that exists but does not parse answers {} - a broken file is not
 * an absent one, so it never silently falls back to the template.
 */
function _readBrainJson(basename) {
  const candidates = [path.join(brain.getBrainPath(), basename), path.join(PUBLIC_DIR, basename)];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return {}; }
  }
  return null;
}

/**
 * (round 30) Count one brain's OWN corpus files on disk.
 *
 * The stack walk used `brain.pushBrain(name)`, which is a NO-OP for a name
 * already in the stack, so every row carried the CURRENT brain's counts.
 * `brain.withActiveBrain` (round 26b) cannot wrap this work because it refuses
 * an async body (the pipeline reads inside are async), and holding an override
 * across awaits is the attribution bug it exists to prevent. So each brain is
 * counted from its own resolved directory instead: root files in any corpus
 * format, plus one level of category dirs (the loader only admits .md there).
 */
function _countBrainFiles(dir, depth = 0) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  let n = 0;
  for (const ent of entries) {
    if (ent.name.startsWith('.') || ent.name.startsWith('_')) continue;
    if (ent.isDirectory()) {
      if (depth === 0 && ent.name !== 'boot') n += _countBrainFiles(path.join(dir, ent.name), depth + 1);
      continue;
    }
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (!CORPUS_EXTS.has(ext)) continue;
    if (depth > 0 && (ext !== '.md' || ent.name.endsWith('.json'))) continue;
    n++;
  }
  return n;
}

function _checkRead() {
    // (r10b) Routed through the shared gate.js helper. The old inline probe
    // threw inside its own try and swallowed the refusal in a catch whose
    // only content was a comment, so a configured canRead:false never
    // blocked onboard reads. gate.js consults sandbox.can(), allows the
    // untouched stub with one advisory, and enforces once configured.
    const gate = require('./gate');
    const verdict = gate.checkCapability('canRead', { scope: 'onboard' });
    if (!verdict.allowed) {
        throw new errors.VantError('Read permission required for onboard operations' + gate.refusalDetail(verdict), {
            code: errors.CODES.CAPABILITY_NOT_ALLOWED,
            retryable: false
        });
    }
}

// Get all brain files (exclude underscore-prefixed system files)
// Uses brain router for layering: public + private merged
async function getBrainFiles() {
  return pipeline.run(
    { name: 'onboard:getBrainFiles', operation: 'read' },
    async () => {
      _checkRead();
      const corpus = await brain.loadCorpus();
      // Skip system files (underscore-prefixed) AND dotfiles: brain.load()
      // resolves bare ids and dotfile ids never round-trip, producing null
      // rows in the summary (they showed as 'undefined: undefined').
      return corpus
        .filter(f => f.id && !f.id.startsWith('_') && !f.id.startsWith('.'))
        .map(_corpusFilename)
        .sort();
    },
    { mode: pipeline.PUBLIC }
  );
}

// Get system files (underscore-prefixed)
// Uses brain router
async function getSystemFiles() {
  return pipeline.run(
    { name: 'onboard:getSystemFiles', operation: 'read' },
    async () => {
      _checkRead();
      const corpus = await brain.loadCorpus();
      return corpus
        .filter(f => f.id && f.id.startsWith('_'))
        .map(_corpusFilename)
        .sort();
    },
    { mode: pipeline.PUBLIC }
  );
}

// Load one onboard file: category documents and markdown root files keep the
// brain.load path; root files in other formats use brain.read, which probes
// extensions and parses them without inventing a .md name.
async function _loadOnboardItem(filename) {
  const id = filename.replace(/\.(md|markdown|json|yaml|yml|txt|ini)$/i, '');
  if (/\.md$/i.test(filename) || id.includes('/')) return brain.load(id);
  const item = await brain.read(id);
  if (item) return item;
  return brain.load(id);
}

function _fileInfoFromItem(filename, item) {
  const content = item.content || '';
  const titleMatch = content.match(/^#\s+(.+)$/m);
  const title = titleMatch ? titleMatch[1] : filename;
  const sections = (content.match(/^##\s+/gm) || []).length;
  const preview = content.slice(0, 200).replace(/[#*`]/g, '').trim() + '...';
  return {
    filename,
    title,
    sections,
    size: content.length,
    preview,
    source: item.source
  };
}

// Get file content and metadata
// Uses brain router for lazy loading
async function getFileInfo(filename) {
  return pipeline.run(
    { name: 'onboard:getFileInfo', filename, operation: 'read' },
    async () => {
      _checkRead();
      const item = await _loadOnboardItem(filename);
      if (!item) return null;
      return _fileInfoFromItem(filename, item);
    },
    { mode: pipeline.PUBLIC }
  );
}

// Generate full onboarding summary
async function getOnboardSummary() {
  const brainFiles = await getBrainFiles()
  const systemFiles = await getSystemFiles()

  // Await each info fetch: getFileInfo is async (pipeline-wrapped); mapping
  // without await produced arrays of promises whose fields read undefined.
  // Fetched in small batches: each call consumes a QoS concurrency slot and
  // the breaker caps at MAX_CONCURRENT - firing all files at once tripped it.
  async function fetchInfos(names) {
    const out = []
    for (const f of names) {
      out.push(await getFileInfo(f))
    }
    return out
  }
  const files = (await fetchInfos(brainFiles)).filter(Boolean)
  const systems = (await fetchInfos(systemFiles)).filter(Boolean)

  // Get meta info (the brain's own file wins over the OS template)
  const meta = _readBrainJson('meta.json')

  // Get succession info (same precedence)
  const succession = _readBrainJson('_succession.json')

  // EVENT: knowledge onboarded (context loaded)
  _emit('onboard:loaded', {
    brainFiles: files.length,
    systemFiles: systems.length,
    timestamp: Date.now()
  });

  return {
    version: meta?.version || 'unknown',
    status: meta?.status || 'unknown',
    description: meta?.description || '',
    brainFiles: files.length,
    systemFiles: systems.length,
    files,
    systems,
    succession,
    generated: new Date().toISOString()
  }
}

// Get file by name (for lookup)
// Uses brain router
async function getFile(filename) {
  return pipeline.run(
    { name: 'onboard:getFile', filename, operation: 'read' },
    async () => {
      // Add .md if extension not provided
      if (!/\.(md|markdown|json|yaml|yml|txt|ini)$/i.test(filename)) {
        filename = filename + '.md';
      }
      // One load per read: getFileInfo used to load the file, then getFile
      // loaded the same file a second time.
      const item = await _loadOnboardItem(filename);
      if (!item) return null;
      const info = _fileInfoFromItem(filename, item);
      return {
        ...info,
        content: item.content
      };
    },
    { mode: pipeline.PUBLIC }
  );
}

// Search files by keyword
// Uses brain router
async function search(query) {
  vaf.check(query, {type: 'string', name: 'query', maxLength: 200}); _checkRead();
  const q = query.toLowerCase();

  // loadCorpus is async (returns a promise) - the old sync .filter chain
  // threw 'filter is not a function' on every call.
  const corpus = await brain.loadCorpus();
  const hits = corpus.filter(f => f.content && f.content.toLowerCase().includes(q));
  const out = [];
  for (const f of hits) {
    const info = await getFileInfo(_corpusFilename(f));
    if (info) out.push(info);
  }
  return out;
}

/**
 * Get onboard status from all brains in the stack.
 *
 * (pass 35) Honesty fix: getOnboardSummary is pipeline-wrapped ASYNC, but
 * this called it without await and stored a Promise, so every brain reported
 * `hasOnboard: true` (truthy promise) - even empty ones. It awaits now and
 * reports the real signal (brain file count) alongside it.
 *
 * (round 30) Two more, measured:
 *   - The walk used `brain.pushBrain(name)`, which is a NO-OP for a name that
 *     is already in the stack (always true here), so EVERY row carried the
 *     current brain's counts. `withActiveBrain` refuses an async body, so the
 *     rows are counted from each brain's own resolved directory instead.
 *   - `hasOnboard: !!summary` could never be false: getOnboardSummary always
 *     returns an object. It is the file count now.
 *
 * A one-brain stack keeps the router's merged answer (the ambient context is
 * already that brain, so there is nothing to switch): its output is unchanged
 * apart from the hasOnboard signal.
 *
 * @returns {Promise<Object>} Combined onboard info
 */
async function getStackOnboardStatus() {
    const stack = brain.getStack();
    const results = {
        source: 'stack',
        brains: stack,
        byBrain: {}
    };

    if (stack.length === 1) {
        const brainName = stack[0];
        try {
            const [summary, files] = await Promise.all([
                getOnboardSummary(),
                getBrainFiles()
            ]);
            // Same shape as before (hasOnboard + files); only the signal is honest.
            void summary;
            results.byBrain[brainName] = {
                hasOnboard: files.length > 0,
                files: files.length
            };
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
        return results;
    }

    for (const brainName of stack) {
        try {
            const found = brain.resolveBrainPath(brainName);
            if (!found) {
                results.byBrain[brainName] = { error: 'Brain not found', hasOnboard: false, files: 0 };
                continue;
            }
            const count = _countBrainFiles(found.path);
            results.byBrain[brainName] = { hasOnboard: count > 0, files: count };
        } catch (e) {
            results.byBrain[brainName] = { error: e.message };
        }
    }

    return results;
}

// ==================== INSTALL / MIGRATION HUB (pass 35) ====================
// One surface for "where am I" — consumed by start.js's banner, the onboard
// CLI, and agents waking on any tree state (fresh install, legacy layout,
// current multibrain). Replaces ad-hoc state-guessing scattered across bin/.

/**
 * Classify the current install state.
 *   - fresh:    no brain content anywhere (never onboarded)
 *   - legacy:   old layout detected with pending migrations (needs `vant migrate --apply`)
 *   - current:  layout marker at target, brain readable
 * @returns {Promise<{state: string, layout: object, brain: object, next: string[]}>}
 */
async function getInstallStatus() {
  const migrations = require('./migrations');
  const layout = migrations.status();

  let brainFiles = [];
  try { brainFiles = await getBrainFiles(); } catch (e) { /* unreadable brain */ }
  let systemFiles = [];
  try { systemFiles = await getSystemFiles(); } catch (e) { /* unreadable */ }

  const hasContent = (brainFiles.length + systemFiles.length) > 0;
  const state = !hasContent ? 'fresh' : (!layout.upToDate ? 'legacy' : 'current');

  const next = [];
  if (state === 'fresh') {
    next.push('Run "vant start" to seed a starter brain (identity, goals, lessons, start).');
    next.push('Read identity.md with `vant onboard read identity.md`; write changes through the brain API (fresh installs seal brain files at rest).');
  } else if (state === 'legacy') {
    next.push('Run "vant migrate --apply" - your brain is on the old layout and invisible to the loader.');
    next.push('Name it: "vant migrate --apply --brain-name <name>" (default: vant).');
  } else {
    next.push('Run "vant onboard" to browse your brain.');
    next.push('Run "vant search <query>" to recall what past agents learned.');
  }

  return { state, layout, brain: { files: brainFiles.length, systemFiles: systemFiles.length }, next };
}

/**
 * Read a file that the legacy import left on disk.
 *
 * `vant migrate --apply` imports the flat `models/public/*.md` and
 * `models/private/*.md` shapes. The pre-0.8.5 `models/v<version>/` tree (the
 * user's own brain, by category) is left where it is on purpose, so a read of
 * `learnings/notes` missed it and answered "File not found" - a user whose
 * notes ARE on disk, one directory away, with nothing naming where. This
 * resolves the same name inside those left-behind trees so the read can serve
 * it and say where it came from.
 *
 * Read-only, path-validated, and bounded to the directories the migration
 * reports as left behind (`models/v<version>/`).
 *
 * @param {string} filename - a brain id, with or without an extension
 * @returns {{content: string, path: string, legacyDir: string}|null}
 */
function readLegacyFile(filename) {
  const id = String(filename || '').trim().replace(/^models[\\/]/, '');
  if (!id || id.includes('..') || path.isAbsolute(id)) return null;
  _checkRead();
  let dirs = [];
  try {
    const st = require('./migrations').status();
    if (Array.isArray(st && st.leftBehind)) dirs = st.leftBehind.map((r) => r && r.dir).filter(Boolean);
  } catch (e) { dirs = []; }
  if (!dirs.length) {
    // No migration record (a hand-copied tree): still look at models/v<version>.
    try {
      dirs = primitives.readdirSync(path.join(process.cwd(), 'models'), { withFileTypes: true })
        .filter((d) => d.isDirectory() && /^v\d+(\.\d+)*$/i.test(d.name))
        .map((d) => path.join('models', d.name));
    } catch (e) { dirs = []; }
  }
  const exts = /\.(md|markdown|json|yaml|yml|txt|ini)$/i.test(id) ? [''] : ['.md', ''];
  for (const dir of dirs) {
    const base = path.resolve(dir);
    for (const ext of exts) {
      const candidate = path.resolve(base, id + ext);
      if (candidate === base || !candidate.startsWith(base + path.sep)) continue;
      try {
        const st = primitives.lstatSync(candidate);
        if (!st.isFile()) continue;
        return {
          content: primitives.readFileSync(candidate, 'utf8'),
          path: path.relative(process.cwd(), candidate),
          legacyDir: dir
        };
      } catch (e) { /* unreadable or absent: keep looking */ }
    }
  }
  return null;
}

/**
 * A wake briefing: install status + onboarding summary in one call.
 * The first thing an agent (or human) should read.
 * @returns {Promise<{install: object, summary: object|null}>}
 */
async function getWakeBriefing() {
  const install = await getInstallStatus();
  let summary = null;
  if (install.state !== 'fresh') {
    try { summary = await getOnboardSummary(); } catch (e) { summary = null; }
  }
  return { install, summary };
}

module.exports = {
  getBrainFiles,
  getSystemFiles,
  getFileInfo,
  getOnboardSummary,
  getFile,
  readLegacyFile,
  search,

  // Install / migration hub (pass 35)
  getInstallStatus,
  getWakeBriefing,

  // Multibrain Stack
  getStackOnboardStatus
};
