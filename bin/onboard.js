#!/usr/bin/env node
/**
 * Vant onboard - knowledge base / onboarding browser
 *
 * Usage: vant onboard [status|wake|summary|files|read <file>|search <term>|system|help]
 *
 * Note: this file was rewritten around an explicit async main() with a
 * guaranteed process.exit. The previous un-awaited IIFE lost the exit race
 * in some contexts (redirected stdout, spawned children) and printed nothing.
 *
 * (pass 35) Now hosts the install/migration hub: `status` and `wake` are the
 * single "where am I" surface — fresh vs legacy (needs `vant migrate --apply`) vs
 * current — instead of each bin/ ad-hoc guessing at tree state.
 */
// Parse --verbose / --json before the subcommand and its operands. Normal
// output is quiet by default; these flags keep the pipeline detail visible.
const rawArgs = process.argv.slice(2);
let verbose = false;
let jsonMode = false;
const args = [];
for (const token of rawArgs) {
    if (token === '--verbose') { verbose = true; continue; }
    if (token === '--json') { jsonMode = true; continue; }
    args.push(token);
}

const audit = require("../lib/audit");
audit.quietUnlessDetailed(verbose || jsonMode);
const vaf = require("../lib/vaf");
const onboard = require("../lib/onboard");
const nodePath = require("path");
// (#604) brain content is agent-authored: sanitise at print, never the pipe.
const term = require("../lib/term");
const STATE_ICONS = { fresh: '🌱', legacy: '⏳', current: '🧠' };

if (args.includes('-h') || args.includes('--help') || args[0] === 'help') {
    console.log(`
Vant Onboard - Knowledge base / onboarding

Usage: vant onboard [--verbose] [--json] [command]

Commands:
  vant onboard status       Install state (fresh | legacy | current) + next steps
  vant onboard wake         Wake briefing: install status + brain summary
  vant onboard summary      Show full onboarding summary
  vant onboard files        List brain files
  vant onboard read <file>  Read a brain file
  vant onboard search <term>  Search brain files
  vant onboard system       Show system files
  vant onboard help         Show this help

Options:
  --verbose  show pipeline detail
  --json     print one JSON object and keep pipeline detail
`);
    process.exit(0);
}

// (T1239-VANT-ASRSW) Reject unknown options before treating them as filenames
// or search terms; a flag in the wrong place is a usage error, exit 2.
const badOpt = args.find((a) => String(a).startsWith('-'));
if (badOpt) {
    console.error('Unknown option: ' + badOpt);
    console.error('Usage: vant onboard [--verbose] [--json] [command]');
    process.exit(2);
}

const cmd = args[0];
if (cmd) vaf.check(cmd, { type: "string", name: "cmd", maxLength: 20 });
const ONBOARD_NO_ARGS = new Set(['status', 'wake', 'summary', 'list', 'files', 'system']);
if (ONBOARD_NO_ARGS.has(cmd) && args.length > 1) {
    console.error('Unexpected argument: ' + args[1]);
    console.error('Usage: vant onboard [--verbose] [--json] [' + cmd + ']');
    console.error('Run `vant onboard --help` for usage.');
    process.exit(2);
}

function printSummary(summary, install) {
    console.log('=== Vant Onboarding ===\n')
    if (install) {
        console.log(`${STATE_ICONS[install.state] || '❓'} Install state: ${String(install.state || 'unknown').toUpperCase()}`)
        console.log(`   Layout: ${install.layout && install.layout.upToDate ? 'v' + install.layout.targetVersion + ' (multi-brain)' : 'pending migrations (' + ((install.layout && install.layout.pending) || []).length + ')'}`)
    }
    // A fresh tree has no meta.json yet; do not print "unknown" metadata over it.
    if (summary.version && summary.version !== 'unknown') console.log(`Version: ${summary.version}`)
    if (summary.status && summary.status !== 'unknown') console.log(`Status: ${summary.status}`)
    if (summary.description) console.log(`Description: ${summary.description}`)
    if (install || summary.version !== 'unknown' || summary.status !== 'unknown' || summary.description) console.log('')

    console.log(`Brain Files (${summary.brainFiles}):`)
    summary.files.forEach(f => {
        console.log(`  ${f.filename}: ${f.title} (${f.sections} sections)`)
    })

    console.log(`\nSystem Files (${summary.systemFiles}):`)
    summary.systems.forEach(f => {
        console.log(`  ${f.filename}`)
    })

    if (summary.succession) {
        console.log(`\nSuccession: ${summary.succession.version}`)
        console.log(`  Previous: ${summary.succession.succession?.previous?.version || 'none'}`)
        console.log(`  Trust: ${summary.succession.succession?.trust?.default}`)
    }

    if (install && install.state !== 'current' && Array.isArray(install.next) && install.next.length) {
        console.log('\nNext steps:')
        install.next.forEach((s, i) => console.log(`  ${i + 1}. ${s}`))
    }

    console.log(`\nGenerated: ${summary.generated}`)
}

function printStatus(install) {
    console.log(`\n${STATE_ICONS[install.state] || '❓'} Install state: ${install.state.toUpperCase()}`);
    console.log(`   Layout: ${install.layout.upToDate ? 'v' + install.layout.targetVersion + ' (multi-brain)' : 'pending migrations (' + (install.layout.pending || []).length + ')'}`);
    console.log(`   Brain:  ${install.brain.files} files, ${install.brain.systemFiles} system files`);
    console.log('\nNext steps:');
    install.next.forEach((s, i) => console.log(`  ${i + 1}. ${s}`));
    console.log('');
}

function printWakeBriefing(briefing) {
    printStatus(briefing.install);
    if (!briefing.summary) return;
    const s = briefing.summary;
    console.log('=== Wake Briefing ===');
    console.log(`Version: ${s.version} | Status: ${s.status}`);
    if (s.description) console.log(`Description: ${s.description}`);
    console.log(`Brain: ${s.brainFiles} files, ${s.systemFiles} system files\n`);
    s.files.slice(0, 12).forEach(f => {
        console.log(`  ${f.filename}: ${f.title} (${f.sections} sections)`);
    });
    if (s.files.length > 12) console.log(`  ... and ${s.files.length - 12} more (vant onboard files)`);
    if (s.succession) {
        console.log(`\nSuccession: ${s.succession.version || 'unknown'} | Trust: ${s.succession.succession?.trust?.default ?? 'n/a'}`);
    }
    console.log(`\nGenerated: ${s.generated}`);
}

async function main() {
    if (!cmd || cmd === 'summary' || cmd === 'list') {
        const [summary, install] = await Promise.all([
            onboard.getOnboardSummary(),
            onboard.getInstallStatus()
        ])
        if (jsonMode) console.log(JSON.stringify({ command: 'summary', install, summary }))
        else printSummary(summary, install)
    } else if (cmd === 'status') {
        const install = await onboard.getInstallStatus()
        if (jsonMode) console.log(JSON.stringify({ command: 'status', install }))
        else printStatus(install)
    } else if (cmd === 'wake') {
        const briefing = await onboard.getWakeBriefing()
        if (jsonMode) console.log(JSON.stringify({ command: 'wake', install: briefing.install, summary: briefing.summary }))
        else printWakeBriefing(briefing)
    } else if (cmd === 'files') {
        const files = await onboard.getBrainFiles()
        if (jsonMode) {
            console.log(JSON.stringify({ command: 'files', files }))
        } else {
            console.log('Brain files:')
            if (files.length === 0) {
                console.log('  (none yet — run `vant start` to seed a starter brain)')
            } else {
                files.forEach(f => console.log(`  ${f}`))
            }
        }
    } else if (cmd === 'read') {
        const filename = args[1]
        if (!filename) {
            console.error('Missing filename.')
            console.error('Usage: vant onboard read <filename>')
            console.error('Run `vant onboard --help` for usage.')
            process.exitCode = 2
            return
        }
        if (args.length > 2) {
            console.error('Unexpected argument: ' + args[2])
            console.error('Usage: vant onboard read <filename>')
            console.error('Run `vant onboard --help` for usage.')
            process.exitCode = 2
            return
        }
        // getFile is async in lib (pipeline-wrapped)
        const file = await onboard.getFile(filename)
        if (!file) {
            // A legacy import leaves `models/v<version>/` on disk. A read of a
            // name that lives there answered "File not found" with no hint the
            // file exists one directory away; serve it and name where it came
            // from instead.
            const legacy = onboard.readLegacyFile(filename)
            if (!legacy) {
                console.error(`File not found: ${filename}. Run \`vant onboard files\` to list available brain files.`)
                process.exitCode = 1
                return
            }
            const brainDir = nodePath.relative(process.cwd(), require('../lib/brain').getBrainPath())
            const target = nodePath.join(brainDir, filename.replace(/\.(md|markdown|json|yaml|yml|txt|ini)$/i, '') + '.md')
            const note = `[onboard] read from ${legacy.path} (not imported: \`vant migrate\` leaves the pre-0.8.5 models/v<version>/ tree where it is). Copy it into the brain to make it permanent: cp ${legacy.path} ${target}`
            if (jsonMode) {
                console.log(JSON.stringify({
                    command: 'read',
                    file: { filename, title: filename, content: legacy.content, source: 'legacy', legacyPath: legacy.path, copyTo: target }
                }))
                console.error(note)
            } else {
                console.log(term.output(legacy.content || ''))
                console.error(note)
            }
            return
        }
        if (jsonMode) {
            console.log(JSON.stringify({ command: 'read', file }))
        } else if (/^\s*#\s/.test(file.content || '')) {
            // Brain files normally start with their own heading; only add one
            // when the content has none, so `vant onboard read` does not
            // duplicate it.
            console.log(term.output(file.content || ''))
        } else {
            console.log(`# ${file.title}\n\n${term.output(file.content || '')}`)
        }
    } else if (cmd === 'search') {
        const query = args.slice(1).join(' ')
        if (!query.trim()) {
            console.error('Missing search term.')
            console.error('Usage: vant onboard search <keyword>')
            console.error('Run `vant onboard --help` for usage.')
            process.exitCode = 2
            return
        }
        // search is async in lib (loadCorpus is a promise)
        const results = await onboard.search(query)
        if (jsonMode) {
            console.log(JSON.stringify({ command: 'search', query, results }))
        } else {
            console.log(`Found ${results.length} files matching "${query}":\n`)
            results.forEach(r => {
                console.log(`  ${r.filename}: ${r.title}`)
                console.log(`    ${r.preview}\n`)
            })
        }
    } else if (cmd === 'system') {
        // async in lib
        const systems = await onboard.getSystemFiles()
        if (jsonMode) {
            console.log(JSON.stringify({ command: 'system', files: systems }))
        } else {
            console.log('System files (internal):')
            systems.forEach(f => console.log(`  ${f}`))
        }
    } else {
        console.error('Unknown command: ' + cmd)
        console.error('Usage: vant onboard [status|wake|summary|files|read <file>|search <term>|system]')
        console.error('Run `vant onboard --help` for usage.')
        process.exitCode = 2
        return
    }
    // Hard exit: the summary's promise chain does not reliably hold the loop
    // in spawned/redirected contexts; exiting here is deterministic.
    process.exit(process.exitCode || 0)
}

main().catch(e => {
    console.error('Onboard failed:', e.message)
    process.exit(1)
})
