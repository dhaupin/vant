#!/usr/bin/env node
/**
 * `vant doctor --security` (vant#577) — script wrapper.
 *
 * The door lives in `bin/doctor.js` because `bin/vant.js` routes it: a shipped
 * entry point must not require a file the package does not contain
 * (`tests/install-graph.test.js` enforces that).
 *
 *   node scripts/doctor-security.js [--json]
 */

'use strict';

const { main } = require('../bin/doctor.js');

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { main };
