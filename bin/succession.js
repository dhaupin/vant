#!/usr/bin/env node
/**
 * Vant Succession - Trust level management
 * Controls agent autonomy via trust levels
 *
 * Usage: vant succession [status|trust <level>|log [to] [label]]
 */

const vaf = require("../lib/vaf");
// A token that starts with `-` is a FLAG, never a value (T1050):
// `vant <verb> --typo` used to write garbage into a durable record.
const _pos = require('../lib/cli-args').positionals;

// (1b) Capability gate — the 'log' subcommand rewrites the succession ledger.
// (round 64) lib/gate.js owns this policy now. The pass-74 inline probe had
// three faults, all one class: it read the STATIC sandbox.canWrite() verdict
// (sudo-blind), its catch swallowed every failure whose message did not match
// /capability/i — so a sandbox module that failed to load, or resolved to a
// partial export, read as "no sandbox here" and ALLOWED the write — and its
// refusal was a bare Error with no code. gate.requireCapability keeps the
// documented first-run posture (an untouched stub allows with one advisory),
// honours sudo task scopes and durable grants, refuses an unusable sandbox by
// name, and refuses a locked-down host with CAPABILITY_NOT_ALLOWED.
function _checkWrite() {
    try {
        require('../lib/gate').requireCapability('canWrite', { scope: 'succession-cli', operation: 'succession log' });
    } catch (e) {
        const code = (e && e.code) || 'CAPABILITY_NOT_ALLOWED';
        console.error('[succession] refused (' + code + '): ' + ((e && e.message) || e));
        process.exit(1);
    }
}

// -h/--help
const args = process.argv.slice(2);
if (args[0] === '-h' || args[0] === '--help') {
    console.log('Usage: vant succession [status|trust <level>|log [to] [label]]');
    process.exit(0);
}
// bin/succession.js - CLI for brain succession

const path = require('path')
const { execSync } = require('child_process')

// Load succession lib
const succession = require('../lib/succession')

const cmd = args[0];
if (cmd) vaf.check(cmd, {type: "string", name: "cmd", maxLength: 20});

function getGitCommit() {
  try {
    return execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim().slice(0, 7)
  } catch {
    return 'unknown'
  }
}

function printStatus() {
  const version = succession.getCurrentVersion()
  const trust = succession.getTrustLevel()
  const previous = succession.getPreviousBrain()
  const ledger = succession.getLedger()
  
  console.log('=== Brain Succession ===\n')
  console.log(`Current Version: ${version}`)
  console.log(`Trust Level: ${trust}\n`)
  
  console.log('Previous Brain:')
  if (previous) {
    console.log(`  Version: ${previous.version}`)
    console.log(`  Commit: ${previous.commit}`)
    console.log(`  Date: ${previous.date}`)
    console.log(`  Label: ${previous.label}`)
  } else {
    console.log('  None')
  }
  
  console.log('\nTrust Levels:')
  const files = succession.getFilesForTrust(trust)
  console.log(`  Behavior: ${files.behavior}`)
  
  console.log('\nSuccession History:')
  if (ledger?.successions?.length) {
    ledger.successions.forEach((s, i) => {
      console.log(`  ${i + 1}. ${s.from} → ${s.to}: ${s.label}`)
    })
  } else {
    console.log('  No history')
  }
  
  console.log(`\nRegistry: ${ledger?.registry || 'unknown'}`)
  console.log(`Active: ${ledger?.active || 'unknown'}`)
}

if (cmd === 'status' || !cmd) {
  printStatus()
} else if (cmd === 'trust') {
  const level = _pos(args)[1]
  if (!level) {
    console.log('Usage: vant succession trust <level>')
    console.log('Levels: high, medium, low, none')
    process.exit(2)
  }
  try {
    const result = succession.setTrustLevel(level)
    console.log(`Trust level set to: ${result.level}`)
    console.log(`  ${result.description}`)
  } catch (e) {
    console.error('Error:', e.message)
    process.exit(1)
  }
} else if (cmd === 'log') {
  const to = _pos(args)[1] || 'new'
  const label = args.slice(2).join(' ') || `Update to ${to}`
  _checkWrite()
  const commit = getGitCommit()
  // (round 12) The config's AUTHORITY is the private brain, so this reads and
  // writes through lib/succession's own seam. The old code read the ACTIVE
  // brain's public tree and wrote it straight back with raw fs — the tracked
  // OS template that sync pulls into (the class 19ead899 fixed for
  // saveBrainConfig, one file over: one sync away from being overwritten or
  // published). getConfig() prefers private and falls back to public for a
  // legacy install; saveConfig() always writes private.
  const brain = require('../lib/brain')
  let config
  try {
    config = succession.getConfig() || { version: brain.getVersion(), succession: {} }
  } catch (e) {
    // Fresh install with no succession config yet — seed one from the
    // running version instead of crashing.
    config = { version: brain.getVersion(), succession: {} }
  }
  config.succession = config.succession || {}
  // (#373) Record the succession WITHOUT destroying the previous brain's
  // provenance. The old code did `previous = previous || {}` then assigned
  // `previous.commit` unconditionally: a populated block was collapsed to a
  // single key, and a null block was fabricated into `{ commit }` (with the
  // literal "unknown" whenever the install is outside a git tree -- the
  // normal case for a restored brain). Two rules instead:
  //   1. only stamp `commit` when a real commit resolved, never "unknown";
  //   2. never shrink a richer `previous` block to one key.
  const prev = config.succession.previous
  const hasRealCommit = commit && commit !== 'unknown'
  if (prev && typeof prev === 'object' && Object.keys(prev).length > 0) {
    if (hasRealCommit) prev.commit = commit
  } else {
    config.succession.previous = hasRealCommit ? { commit } : null
  }
  // The config's `version` is the "current brain" record (getCurrentVersion,
  // printStatus) and the ledger's `from` on the NEXT succession. It was never
  // advanced, so a second `log` reported the wrong `from`. logSuccession()
  // already advanced the ledger; mirror that here.
  config.version = to
  succession.saveConfig(config)
  const ledger = succession.logSuccession(to, label)
  console.log(`Logged succession: ${label}`)
  console.log(`Active: ${ledger.active}`)
} else if (cmd === 'help') {
  console.log(`
Vant Succession - Brain version and trust management

Commands:
  vant succession status   Show current succession state
  vant succession trust    Show/set trust level (high|medium|low|none)
  vant succession log     Log a succession event
  vant succession help    Show this help

Trust Levels:
  high   - Trust previous brain fully, inherit all memories
  medium - Trust but verify, cherry-pick key learnings (default)
  low    - Treat previous brain as reference only
  none   - Ignore previous brain completely
`)
} else {
  console.error('Unknown command. Use: vant succession help')   // (vant#825)
  process.exit(1)
}
