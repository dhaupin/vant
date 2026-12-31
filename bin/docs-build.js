#!/usr/bin/env node
const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const USAGE = 'Usage: vant docs-build [--commit]';
const HINT = 'Run `vant docs-build --help` for usage.';

// Show help
if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    console.log(`
Vant Docs Builder

USAGE:
  vant docs-build              # Stamp package.json's version into docs frontmatter
  vant docs-build --commit     # ...then git add -A + commit the stamp

NOTES:
  Version stamping updates the frontmatter version of 8 core docs pages:
  index, install, quick-start, migration, cli, config, schema and
  api-runtime. Other pages keep their own version. The docs SITE build
  itself is CI's pipeline: Jekyll renders,
  npm freestruct runs over the output (docs/freestruct.config.yml), Pagefind
  indexes (.github/workflows/docs.yml). This door does not build the site.
`);
    process.exit(0);
}

rejectUnknownFlags(args, ['--commit'], USAGE, HINT);
if (args.some((a) => !String(a).startsWith('-'))) refuseUsage('Unexpected argument: ' + args.find((a) => !String(a).startsWith('-')), USAGE, HINT);

/**
 * docs-build.js - Stamp package version into docs frontmatter
 *
 * Usage: vant docs-build [-h|--help] [--commit]
 *
 * Updates version in docs frontmatter from package.json
 * Can be run on release tags or manually
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// Anchor to the caller's project, not the package checkout: running this from
// another directory must never stamp the installed tree's docs or git index.
const PROJECT_ROOT = path.resolve(process.cwd());
const DOCS_DIR = path.join(PROJECT_ROOT, 'docs');

// Get version from package.json
function getVersion() {
  const pkgPath = path.join(PROJECT_ROOT, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    console.error('vant docs-build: package.json not found in ' + PROJECT_ROOT + '.');
    console.error('Run this command from a Vant checkout, then retry.');
    process.exit(1);
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  return pkg.version;
}

// Update version in all docs/*.md files
function updateDocsVersion(version) {
  console.log(`Updating docs to version ${version}...`);
  
  const files = [
    'docs/index.md',
    'docs/getting-started/install.md',
    'docs/getting-started/quick-start.md',
    'docs/getting-started/migration.md',
    'docs/reference/cli.md',
    'docs/reference/config.md',
    'docs/reference/schema.md',
    'docs/reference/api-runtime.md'
  ];

  let updated = 0;
  for (const file of files) {
    const filePath = path.join(PROJECT_ROOT, file);
    if (!fs.existsSync(filePath)) {
      console.log(`Skipping: ${file} not found`);
      continue;
    }
    
    let content = fs.readFileSync(filePath, 'utf8');
    
    // Update version in frontmatter
    const oldVersionMatch = content.match(/^version: .+$/m);
    if (oldVersionMatch) {
      content = content.replace(/^version: .+$/m, `version: ${version}`);
    } else if (content.startsWith('---')) {
      // Add version after first --- if not present
      content = content.replace(/^---\n/, `---\nversion: ${version}\n`);
    }
    
    // (T1033) ATOMIC: this rewrites TRACKED files in place. `writeFileSync`
    // opens with 'w' (truncate) and then writes, so a SIGKILL between the two -
    // a smoke watchdog deadline, a `timeout`, a killed CI shard - leaves the
    // page EMPTY. Measured: docs/reference/schema.md at 0 bytes after one
    // wall run, which the docs-link gate then reported as three broken
    // permalinks (the page had no frontmatter to permalink). The primitive
    // writes a hidden same-dir temp and renames, so a kill leaves the ORIGINAL.
    require('../lib/primitives').atomicWriteFile(filePath, content);
    console.log(`Updated: ${file}`);
    updated++;
  }
  
  console.log(`Updated ${updated} files`);
  return updated;
}

// Main
const version = getVersion();
console.log(`Stamping docs frontmatter for v${version}...`);

const updated = updateDocsVersion(version);

if (process.argv.includes('--commit')) {
  console.log('Committing changes...');
  // (pass 246, issue #200) argv-routed git: the version string rides as
  // data — the interpolated `git commit -m "…v${version}"` shell string
  // was the same pattern the sync.js PoC exploited.
  try {
    execFileSync('git', ['add', '-A'], { stdio: 'pipe', cwd: PROJECT_ROOT });
    execFileSync('git', ['commit', '-m', `docs: build v${version}`], { stdio: 'pipe', cwd: PROJECT_ROOT });
  } catch (e) {
    const detail = String((e && (e.stderr || e.message)) || e).trim().split('\n')[0].slice(0, 300);
    console.error('vant docs-build: git commit failed: ' + detail);
    console.error('Run this command from a Vant git checkout with a clean, writable index.');
    process.exit(1);
  }
  console.log('Committed. Push to publish.');
}

console.log('Done.');
