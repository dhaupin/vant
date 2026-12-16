#!/usr/bin/env node
/**
 * Generate the dashboard coverage status summary from labs/dashboard-coverage.json.
 *
 * Usage:
 *   node scripts/gen-dashboard-coverage-status.js
 *   node scripts/gen-dashboard-coverage-status.js --check
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MAP_FILE = path.join(ROOT, 'labs', 'dashboard-coverage.json');
const OUT_FILE = path.join(ROOT, 'web', 'dashboard', 'src', 'generated', 'dashboard-coverage-status.json');

function buildSummary(map) {
  const counts = map && map.counts ? map.counts : {};
  const guided = Number(counts.guided || 0);
  const explorerOnly = Number(counts['explorer-only'] || 0);
  const cliOnly = Number(counts['cli-only'] || 0);
  const lastPreviewWalk =
    typeof map.lastPreviewWalk === 'string' && map.lastPreviewWalk.trim()
      ? map.lastPreviewWalk.trim()
      : null;
  return {
    schema: 1,
    source: 'labs/dashboard-coverage.json',
    total: guided + explorerOnly + cliOnly,
    guided,
    explorerOnly,
    cliOnly,
    lastPreviewWalk,
  };
}

function serialize(summary) {
  return JSON.stringify(summary, null, 2) + '\n';
}

function main(argv) {
  const check = argv.includes('--check');
  const map = JSON.parse(fs.readFileSync(MAP_FILE, 'utf8'));
  const expected = serialize(buildSummary(map));
  if (check) {
    const actual = fs.existsSync(OUT_FILE) ? fs.readFileSync(OUT_FILE, 'utf8') : '';
    if (actual !== expected) {
      console.error('DASHBOARD COVERAGE STATUS: FAIL (generated summary is stale; run node scripts/gen-dashboard-coverage-status.js)');
      return 1;
    }
    console.log('DASHBOARD COVERAGE STATUS: PASS');
    return 0;
  }
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, expected);
  console.log('DASHBOARD COVERAGE STATUS: wrote ' + path.relative(ROOT, OUT_FILE));
  return 0;
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}

module.exports = { buildSummary, serialize, main };
