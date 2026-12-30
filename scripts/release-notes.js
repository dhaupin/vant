'use strict'
// release-notes.js - the vant variant of the family's release-notes.cjs
// (eyestruct scripts/release-notes.cjs, dhaupin/eyestruct). Same job, same
// refusal law: the GH release body must come from the changelog itself, an
// empty extraction refuses the release, and the heading line's own date
// never rides into the body.
//
// The vant delta is the changelog shape, not the law: eyestruct stamps one
// "## [version] - date" section per release; vant's CHANGELOG.md accumulates
// per-pass sections above the last DATED version heading, because the npm
// version holds at 0.8.6 while the passes land (the 0.8.6 decision, vant#275).
//
// THE SELECTION RULE (owner ruling, 2026-12-04): those pass sections belong to
// the 0.8.6 era, so they are labelled "## [0.8.6] - <title>" - no separate
// [Unreleased] bucket, the version holds and everything we add goes there. The
// notes for a tag are therefore the top-of-file run of headings that match the
// CURRENT package version AND carry NO date. A dated heading is a shipped
// release (this file has four older 0.8.6 blocks: 2026-08-29, 06-30, 05-30,
// 05-08), and it ends the cut - otherwise an old release would ride into the
// new body. Version truth comes from package.json, never a literal.
//
// BODY BUDGET (the checkpoint blocker): GitHub refuses a release body over
// 125,000 characters - `gh release create --notes-file` answers 422 "body is
// too long" - and the accumulated 0.8.6 notes are ~372 KB, so the release
// step could never cut an object. The default output is therefore a BOUNDED
// SUMMARY: every section heading is always present, each section keeps as
// many top-level bullets as fit (a whole-bullet ladder 12..1), anything left
// out is stated per section, and a trailer names the totals. Detail is not
// lost - it lives in CHANGELOG.md and in `--full` / `--full-out`.
//
// The size wall is measured in BYTES, not characters: in UTF-8 a byte count
// is never smaller than the character count, so a byte cap is the
// conservative side of GitHub's character wall. MAX_BODY_BYTES keeps 5,000
// characters of headroom under 125,000.
//
// If the extraction ever fits the cap (a versioned changelog, or a trimmed
// file), the full text is emitted unchanged - the summary is a fallback, not
// a new format.
//
// Usage:
//   node scripts/release-notes.js [version]                 bounded body (default; what the workflow uses)
//   node scripts/release-notes.js [version] --full           the complete extraction, even above the cap
//   node scripts/release-notes.js [version] --full-out=<f>   write the complete extraction to a file
//   node scripts/release-notes.js [version] --changelog=<f>  extract from another changelog (tests)
//
// Exit 1 + a named refusal when there is nothing to extract (a release
// object with an empty body is drift, not content).

'use strict'
const fs = require('fs')
const path = require('path')

// GitHub's own wall is 125,000 characters; bytes are >= characters in UTF-8.
const MAX_BODY_BYTES = 120000
// The bullet ladder tried when the full text does not fit. A whole-bullet
// count (never a byte slice) keeps every kept bullet readable.
const BULLET_LADDER = [12, 10, 8, 6, 5, 4, 3, 2, 1]
// Pass-B headline widths, tried in order; the first that fits under the cap wins.
const PREVIEW_LADDER = [400, 350, 300, 250, 200, 160]

const repoRoot = path.resolve(__dirname, '..')

function parseArgs(argv) {
  const opts = {
    full: false,
    fullOut: null,
    version: null,
    changelog: path.join(repoRoot, 'CHANGELOG.md'),
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--full') opts.full = true
    else if (a === '--full-out') {
      const value = argv[++i]
      if (!value || String(value).startsWith('-')) opts.error = '--full-out needs a file path'
      else opts.fullOut = value
    } else if (a.startsWith('--full-out=')) {
      const value = a.slice('--full-out='.length)
      if (!value) opts.error = '--full-out needs a file path'
      else opts.fullOut = value
    } else if (a === '--changelog') {
      const value = argv[++i]
      if (!value || String(value).startsWith('-')) opts.error = '--changelog needs a file path'
      else opts.changelog = value
    } else if (a.startsWith('--changelog=')) {
      const value = a.slice('--changelog='.length)
      if (!value) opts.error = '--changelog needs a file path'
      else opts.changelog = value
    } else if (/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(a)) opts.version = a.replace(/^v/, '')
    else if (a === '-h' || a === '--help') opts.help = true
    else {
      // (round 354, T1076) Every unrecognized token used to be dropped in
      // silence, so `--fulll` (a typo) printed the CAPPED body while the
      // operator believed they had asked for the full extraction - and this
      // script writes the release body. An argument this script cannot honour
      // is a refusal, not a no-op.
      opts.unknown = a
    }
  }
  // The cut is selected BY VERSION: the version the workflow passes, or the
  // package truth when the caller names none. One truth, two readers.
  if (!opts.version) opts.version = require(path.join(repoRoot, 'package.json')).version
  return opts
}

/** Every accumulated section for THIS cut: the top-of-file run of
 *  "## [<version>]" headings that carry no date, down to the first heading that
 *  is dated (a shipped release) or names another version. Returns the raw
 *  section texts, in file order. */
function extractSections(changelogText, version) {
  const sections = []
  const lines = changelogText.split('\n')
  const HEADING = /^## \[([^\]]+)\]\s*(.*)$/
  let i = 0
  while (i < lines.length && !/^#{1,2} /.test(lines[i])) i++ // skip the masthead
  for (; i < lines.length; i++) {
    const line = lines[i]
    if (!/^## /.test(line)) continue
    const m = line.match(HEADING)
    if (!m) break
    const dated = /-\s*\d{4}-\d{2}-\d{2}\b/.test(m[2] || '')
    if (m[1] !== version || dated) break // a shipped release ends the cut
    let end = lines.length
    for (let j = i + 1; j < lines.length; j++) {
      if (/^## /.test(lines[j])) { end = j; break }
    }
    const section = lines.slice(i, end).join('\n').trim()
    if (section.length > ('## [' + version + '] - pass. ').length) sections.push(section)
    i = end - 1
  }
  return sections
}

/** Split a section into its heading, any prose before the first bullet, and
 *  the top-level bullet BLOCKS (a bullet plus its indented continuation). */
function splitSection(section) {
  const lines = section.split('\n')
  const heading = lines[0]
  const intro = []
  const bullets = []
  let current = null
  for (const line of lines.slice(1)) {
    if (/^- /.test(line)) {
      if (current) bullets.push(current.join('\n'))
      current = [line]
    } else if (current) {
      current.push(line)
    } else {
      intro.push(line)
    }
  }
  if (current) bullets.push(current.join('\n'))
  return { heading, intro: intro.join('\n').trim(), bullets }
}

function byteLength(text) {
  return Buffer.byteLength(text, 'utf8')
}

function summarise(parts, fullBytes) {
  const trailer = () => [
    '',
    '---',
    '',
    '_Bounded summary of ' + parts.length + ' pass sections (' + fullBytes.toLocaleString('en-US') +
      ' bytes of changelog text). Every section heading is present; each section shows as many ' +
      'whole bullets as fit, then its first line, and anything omitted is marked in place. ' +
      'GitHub refuses release bodies over 125,000 characters, so this body is capped at ' +
      MAX_BODY_BYTES.toLocaleString('en-US') + ' bytes. ' +
      'Full detail: CHANGELOG.md, or `node scripts/release-notes.js <version> --full`._',
    '',
  ].join('\n')

  const render = (body) => body + '\n' + trailer()

  // Pass A: whole bullets, no text changed (best when sections are short).
  for (const keep of BULLET_LADDER) {
    const body = parts.map((p) => {
      const shown = p.bullets.slice(0, keep)
      const extra = p.bullets.length - shown.length
      const bits = [p.heading]
      if (p.intro) bits.push('', p.intro)
      if (shown.length) bits.push('', shown.join('\n\n'))
      if (extra > 0) bits.push('', '- _… ' + extra + ' more_')
      return bits.join('\n')
    }).join('\n\n')
    const text = render(body)
    if (byteLength(text) <= MAX_BODY_BYTES) return text
  }

  // Pass B: every section keeps its headline LINE, bounded at a word boundary
  // and marked, then a count of what is left. The headline is a section's
  // most informative sentence, so this keeps all 153 rounds readable instead
  // of dropping to titles alone.
  // The headline line first, plus the LAST bullet's line when there is room
  // (that last bullet is usually the section's Pins line - the receipt).
  const preview = (p, maxLine, withLast) => {
    if (!p.bullets.length) return p.heading
    const lineOf = (block) => {
      const l = block.split('\n')[0]
      const cut = l.length > maxLine
      return { text: cut ? l.slice(0, maxLine).replace(/\s+\S*$/, '') + '…' : l, cut }
    }
    const first = lineOf(p.bullets[0])
    const useLast = withLast && p.bullets.length > 1
    const last = useLast ? lineOf(p.bullets[p.bullets.length - 1]) : null
    const remaining = p.bullets.length - 1 - (useLast ? 1 : 0)
    const bits = [p.heading, '', first.text]
    if (last) bits.push('', last.text)
    if (remaining > 0) bits.push('', '- _… ' + remaining + ' more bullet(s)_')
    else if (first.cut || (last && last.cut)) bits.push('', '- _… truncated; see the full notes_')
    return bits.join('\n')
  }

  for (const maxLine of PREVIEW_LADDER) {
    for (const withLast of [true, false]) {
      const text = render(parts.map((p) => preview(p, maxLine, withLast)).join('\n\n'))
      if (byteLength(text) <= MAX_BODY_BYTES) return text
    }
  }

  // Headings only, still naming what each section holds. 153 headings fit
  // with room to spare, so this is the last resort that cannot overflow.
  const body = parts.map((p) => {
    if (!p.bullets.length) return p.heading
    return p.heading + '\n\n- _… ' + p.bullets.length + ' more bullet(s)_'
  }).join('\n\n')
  return render(body)
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write('usage: node scripts/release-notes.js [version] [--full] [--full-out=<file>] [--changelog=<file>]\n')
    return
  }
  if (opts.error) {
    process.stderr.write('release-notes: ' + opts.error + ' - refusing rather than ignoring the option\n')
    process.exit(2)
  }
  if (opts.unknown) {
    process.stderr.write('release-notes: unknown argument `' + opts.unknown + '` - this script honours [version], --full, --full-out=<file> and --changelog=<file>; refusing rather than printing a body that ignores it\n')
    process.exit(2)
  }
  let text
  try {
    text = fs.readFileSync(opts.changelog, 'utf8')
  } catch (e) {
    process.stderr.write('release-notes: cannot read ' + opts.changelog + ': ' + e.message + '\n')
    process.exit(1)
  }

  const sections = extractSections(text, opts.version)
  if (!sections.length) {
    process.stderr.write('release-notes: no undated "## [' + opts.version + ']" section sits above the first dated release heading - nothing to extract, refusing\n')
    process.exit(1)
  }

  const full = sections.join('\n\n') + '\n'
  const fullBytes = byteLength(full)

  if (opts.fullOut) {
    fs.writeFileSync(opts.fullOut, full)
  }

  if (opts.full) {
    if (fullBytes > MAX_BODY_BYTES) {
      process.stderr.write('release-notes: WARNING the full notes are ' + fullBytes + ' bytes, over GitHub\'s 125,000-character release-body limit; this output is for humans/artifacts, not --notes-file\n')
    }
    process.stdout.write(full)
    return
  }

  if (fullBytes <= MAX_BODY_BYTES) {
    process.stdout.write(full)
    return
  }

  process.stdout.write(summarise(sections.map(splitSection), fullBytes))
}

main()
