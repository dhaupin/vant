#!/usr/bin/env node
/**
 * web/home stats generator (pass 350, the #2 truth fix).
 *
 * WHY: the home stats strip claims "3 memory systems / N CLI commands /
 * N MCP commands / N lib modules / N doc pages / N test suites / vX.Y.Z".
 * Every was hand-pinned, so every gradually rotted as pod passes added
 * bins, tools, modules, docs, and suites. Now the strip is GENERATED at
 * build time from the same truths the repo's own gates use:
 *
 *   memorySystems  -> fixed 3 (brain, memory store, brain search)
 *   cli            -> scripts/check-cli-coverage.js output ("N documented")
 *   mcp            -> scripts/check-mcp-coverage.js output ("N documented")
 *   libModules     -> every .js file under lib/ in the repo checkout
 *   docPages       -> every .md file under docs/ (the census check-home reports)
 *   testSuites     -> every .test.js under tests/ (the tests/tmp QC copies excluded)
 *   version        -> package.json version (never a hardcoded copy)
 *
 * If a coverage gate refuses to run or its number cannot be parsed, the
 * build FAILS loudly (an honest page needs honest numbers). The emitted
 * JSON is committed (same posture as src/generated/changelog.json) and
 * Home.jsx reads it, so the page cannot claim a number the repo does not
 * have. npm run build:home runs this BEFORE the changelog parse.
 */
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import url from 'node:url'

const __dirname = path.dirname(url.fileURLToPath(import.meta.url))
const HOME = path.resolve(__dirname, '..')
const ROOT = path.resolve(HOME, '..', '..')          // the repo root
const OUT = path.join(HOME, 'src', 'generated', 'stats.json')
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

// `--check [file]` VERIFIES the committed feed instead of writing it (the
// write mode stays the default and byte-identical). The check is a CONTRACT
// check, not an equality check: `npm run build:home` runs this generator
// before it builds, so the numbers a reader ever sees are computed from the
// tree they ship with. Demanding the committed copy match byte-for-byte made
// every branch that adds a bin, tool, doc page or suite restamp a generated
// file - and a squash merge then landed a tree one suite ahead of the branch
// that computed it, so the tip went red after the merge (vant#941, four
// rounds in a row). The gate now refuses a feed it cannot read, a feed whose
// shape is wrong, and a feed whose `version` disagrees with package.json
// (release truth), and REPORTS a stale count with the one command that fixes
// it. `--strict` restores exact equality for a lane that wants it.
const ARGS = process.argv.slice(2)
const CHECK_AT = ARGS.indexOf('--check')
const CHECK = CHECK_AT !== -1
const STRICT = ARGS.includes('--strict')
const CHECK_TARGET = CHECK && ARGS[CHECK_AT + 1] && !ARGS[CHECK_AT + 1].startsWith('-')
    ? path.resolve(ARGS[CHECK_AT + 1])
    : OUT

function walk(dir, banned, out = []) {
    for (const name of readdirSync(dir)) {
        const p = path.join(dir, name)
        const s = statSync(p)
        if (s.isDirectory()) {
            if (!banned.some((d) => p.includes('/' + d + '/'))) walk(p, banned, out)
        } else {
            out.push(p)
        }
    }
    return out
}

// The two gate-backed numbers: run the checkers, parse "N documented".
// A no-PASS output or an unparseable count aborts the build (exit 1).
function coverageCount(script) {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts', script)], {
        cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (!out.includes('PASS')) {
        console.error(`gen-stats: ${script} did not PASS; refusing to bake a number it did not verify.`)
        process.exit(1)
    }
    const m = out.match(/(\d+) documented/)
    if (!m) {
        console.error(`gen-stats: no "N documented" found in ${script} output.`)
        process.exit(1)
    }
    return parseInt(m[1], 10)
}

let cli, mcp
try {
    cli = coverageCount('check-cli-coverage.js')
    mcp = coverageCount('check-mcp-coverage.js')
} catch (e) {
    console.error('gen-stats: the coverage gates could not run (' + e.message + ').')
    process.exit(1)
}

const libModules = walk(path.join(ROOT, 'lib'), ['node_modules']).filter((f) => f.endsWith('.js')).length
const docPages = walk(path.join(ROOT, 'docs'), ['node_modules']).filter((f) => f.endsWith('.md')).length
const testSuites = walk(path.join(ROOT, 'tests'), ['tmp']).filter((f) => f.endsWith('.test.js')).length

const stats = {
    _generatedBy: 'web/home/scripts/gen-stats.mjs',
    _source: 'the repo at build time: coverage gates for cli/mcp, file census for lib/docs/tests, package.json for version',
    memorySystems: 3,
    cli,
    mcp,
    libModules,
    docPages,
    testSuites,
    version: pkg.version,
}

const summary = `cli ${cli}, mcp ${mcp}, lib ${libModules}, docs ${docPages}, tests ${testSuites}, v${stats.version}`

if (CHECK) {
    let committed
    try {
        committed = JSON.parse(readFileSync(CHECK_TARGET, 'utf8'))
    } catch (e) {
        console.error(`STATS: cannot read ${CHECK_TARGET} (${e.message})`)
        console.error('  generate it: node web/home/scripts/gen-stats.mjs')
        process.exit(1)
    }
    const KEYS = Object.keys(stats)
    const shape = []
    for (const k of KEYS) {
        if (!(k in committed)) shape.push(`${k}: missing from the committed feed`)
        else if (typeof committed[k] !== typeof stats[k]) {
            shape.push(`${k}: committed=${JSON.stringify(committed[k])} is a ${typeof committed[k]}, expected a ${typeof stats[k]}`)
        }
    }
    for (const k of Object.keys(committed)) {
        if (!KEYS.includes(k)) shape.push(`${k}: not a key this generator writes`)
    }
    if (shape.length) {
        console.error('STATS: MALFORMED - the committed feed is not the shape this generator writes:')
        for (const d of shape) console.error('  ' + d)
        console.error('  regenerate: node web/home/scripts/gen-stats.mjs')
        process.exit(1)
    }
    if (committed.version !== stats.version) {
        console.error('STATS: DRIFT - the committed feed names a version this tree no longer ships:')
        console.error(`  version: committed=${JSON.stringify(committed.version)} computed=${JSON.stringify(stats.version)}`)
        console.error('  regenerate: node web/home/scripts/gen-stats.mjs')
        process.exit(1)
    }
    const drift = KEYS
        .filter((k) => k !== 'version')
        .filter((k) => JSON.stringify(committed[k]) !== JSON.stringify(stats[k]))
        .map((k) => `${k}: committed=${JSON.stringify(committed[k])} computed=${JSON.stringify(stats[k])}`)
    if (drift.length) {
        if (STRICT) {
            console.error('STATS: DRIFT - the committed feed does not match the repo (--strict):')
            for (const d of drift) console.error('  ' + d)
            console.error('  regenerate: node web/home/scripts/gen-stats.mjs')
            process.exit(1)
        }
        console.error('STATS: counts differ from the tree (the build regenerates this feed):')
        for (const d of drift) console.error('  ' + d)
        console.error('  refresh the committed copy: node web/home/scripts/gen-stats.mjs')
    }
    console.log(`STATS: ${drift.length ? 'advisory' : 'up to date'} (${summary})`)
} else {
    writeFileSync(OUT, JSON.stringify(stats, null, 2) + '\n')
    console.log(`STATS: generated (${summary})`)
}
