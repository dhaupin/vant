// packs/public/version-shapes/index.mjs - S4: version truth.
//
// coreforge's census leg already encodes the law: package.json is THE
// single version source, and every living surface that names the current
// version must match or the release commit fails. This generalizes it.
// test/fixtures is a deliberately-broken corpus, not a living surface: the
// norm governs what a repo serves, and a fixture serves nothing.
//
// LOCAL (vant, the govstruct 1.2.0 adoption): the upstream rule says "A
// workspace package.json must match the root version", so it is applied to
// the packages the root ACTUALLY declares as workspaces. Vant declares none:
// its three web apps are independent deliverables, not workspace members, and
// they carry their own version on purpose (ADR 0006, the one-way boundary -
// `version-truth` in tests/version.test.js keeps them honest against their own
// app surface). A root with no `workspaces` has no nested package to compare,
// so the check stays quiet instead of refusing a lawful independent version.
const SKIP = /(^|\/)(labs|docs|node_modules|dist|_site|horcrux|\.git|test\/fixtures)\//
const RANGE = /^[\^~]/

// One `workspaces` pattern against one package directory. `*` matches exactly
// one path segment (the npm spelling vant would use); `**` matches any depth.
const segmentMatch = (pattern, dir) => {
  const p = String(pattern).replace(/\/+$/, '').split('/').filter(Boolean)
  const d = dir.split('/').filter(Boolean)
  if (p.length === 1 && p[0] === '**') return true
  if (p.length > d.length) return false
  const tail = d.slice(d.length - p.length)
  return p.every((seg, i) => seg === '*' || seg === '**' || seg === tail[i])
}

const dirOf = (file) => file.slice(0, file.length - '/package.json'.length)

export default {
  checks: [
    {
      id: 'version-truth',
      description: 'no workspace package.json names a version other than the root package.json',
      run: (ctx) => {
        const findings = []
        let root
        try {
          root = JSON.parse(ctx.readFile('package.json'))
        } catch {
          return findings
        }
        if (!root.version) return findings
        // Only declared workspaces are packages of this root. No workspaces
        // block means no nested package is one, so nothing can drift.
        const declared = Array.isArray(root.workspaces)
          ? root.workspaces
          : (root.workspaces && Array.isArray(root.workspaces.packages) ? root.workspaces.packages : [])
        const patterns = declared.map(String)
        if (patterns.length === 0) return findings
        // A workspace package.json must match the root version.
        for (const f of ctx.list('.', { ext: '.json' })) {
          if (SKIP.test(f)) continue
          if (f === 'package.json') continue
          if (!/(^|\/)package\.json$/.test(f)) continue
          const dir = dirOf(f)
          if (!patterns.some((pattern) => segmentMatch(pattern, dir))) continue
          try {
            const pkg = JSON.parse(ctx.readFile(f))
            if (pkg.version && pkg.version !== root.version && !RANGE.test(pkg.version)) {
              findings.push({ code: 'E_SUITE_DRIFT', path: f, message: `version ${pkg.version} != root ${root.version}` })
            }
          } catch {
            // not our file to judge
          }
        }
        return findings
      },
    },
  ],
}
