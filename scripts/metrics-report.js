#!/usr/bin/env node
/**
 * Posture metrics report (vant#610) — thin script wrapper.
 *
 * The code lives in `lib/metrics-report.js` because `bin/security.js` calls it:
 * a shipped entry point must not require a file the package does not contain
 * (`tests/install-graph.test.js` enforces that, and it caught this exact
 * mistake the first time this report was wired).
 *
 *   node scripts/metrics-report.js --since 7d [--json] [--prometheus]
 */

'use strict';

const { main } = require('../lib/metrics-report');

if (require.main === module) {
    process.exitCode = main(process.argv.slice(2));
}

module.exports = { main };
