// packs/public/lane-shapes/index.mjs - S12: the gate declarations must match
// the CI lanes (issue #43).
//
// govstruct.config.json declares which companion tools gate the tree
// (`gates.packstruct` / `gates.crashtest` / `gates.poststruct`). Until this
// pack, nothing read that claim, so a stale flag could sit in the config
// while the workflow ran a different set of lanes - vant declared all three
// false while its test.yml ran all three, and govstruct declared two true
// while its test.yml ran neither.
//
// Three checks, because "a lane exists" and "a lane gates" are different
// claims:
//
//   gate-has-lane      a gate declared true has a lane that invokes the tool
//   lane-is-declared   a lane invokes no tool the config marks false
//   gate-lane-bites    at least one lane for a true gate can actually fail:
//                      it is triggered by push or pull_request (not only by
//                      hand or by tag), it is not `continue-on-error`, and
//                      it is not guarded by a literal `if: false`
//
// Only what the config FILE declares counts. The loader merges the suite
// defaults (`packstruct` and `crashtest` true), but a default is not a claim
// the tree made, so a config with no `gates` block is left alone. `govstruct
// init` writes all three false for a new project.
//
// The reader is a dependency-free YAML subset (block mappings and sequences,
// flow sequences and mappings, block scalars, quotes, comments) because a
// pack ships into hosts that may carry no dependencies. It reads steps, not
// prose: a step name, a comment line, or an install never counts as a lane.
// A construct the subset cannot read degrades to text, never to a wrong
// structure.

const TOOLS = ['packstruct', 'crashtest', 'poststruct']

// The command shapes that RUN a tool, never merely mention or install it.
function invoke(tool) {
  return new RegExp(
    `\\bnpx\\s+(?:-y\\s+|--yes\\s+)?${tool}(?:@\\S+)?\\b` +
      `|\\bnpm\\s+exec\\s+(?:--\\s+)?${tool}\\b` +
      `|\\b(?:pnpm|yarn)\\s+dlx\\s+${tool}\\b` +
      `|\\bbunx\\s+${tool}\\b` +
      `|\\b${tool}\\s+(?:lint|audit-conformance|audit|run|gate|check|verify|report)\\b` +
      `|\\bnode\\s+\\S*${tool}/(?:bin|dist|lib)\\S*` +
      `|\\bnode_modules/\\.bin/${tool}\\b`,
  )
}

const INVOKE = Object.fromEntries(TOOLS.map((tool) => [tool, invoke(tool)]))

// A step that `uses:` an action whose ref names the tool is a lane too (a
// published `packstruct` action is a real way to run it). The composite
// action's own steps are read separately.
const USES = Object.fromEntries(
  TOOLS.map((tool) => [tool, new RegExp(`(^|[/@])${tool}([-/@]|$)`, 'i')]),
)

const SCRIPT_REF =
  /\bnpm\s+(?:run|run-script)\s+([\w:.-]+)|\bnpm\s+test\b|\b(?:yarn|pnpm|bun)\s+(?:run\s+)?([\w:.-]+)\b/g

// ---------------------------------------------------------------- YAML subset

const KEY_LINE = /^([\w.$-]+):(?:\s+(.*))?$/
const BLOCK_SCALAR = /^[|>][+-]?\d*$/

/** Split on `sep` at depth 0, outside quotes. */
function splitTop(text, sep) {
  const out = []
  let depth = 0
  let quote = null
  let cur = ''
  for (const ch of text) {
    if (quote) {
      cur += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      cur += ch
      continue
    }
    if (ch === '[' || ch === '{') depth++
    if (ch === ']' || ch === '}') depth--
    if (ch === sep && depth === 0) {
      out.push(cur)
      cur = ''
      continue
    }
    cur += ch
  }
  out.push(cur)
  return out
}

/** Drop a trailing ` # comment` outside quotes. */
function stripComment(line) {
  let quote = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i)
    }
  }
  return line
}

function scalar(raw) {
  const v = raw.trim()
  if (!v) return ''
  if (v.startsWith('[') && v.endsWith(']')) {
    return splitTop(v.slice(1, -1), ',')
      .map((s) => scalar(s))
      .filter((s) => s !== '')
  }
  if (v.startsWith('{') && v.endsWith('}')) {
    const out = {}
    for (const part of splitTop(v.slice(1, -1), ',')) {
      const m = part.match(/^\s*([\w.$-]+)\s*:\s*(.*)$/)
      if (m) out[m[1]] = scalar(m[2])
    }
    return out
  }
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1)
  if (v === 'true') return true
  if (v === 'false') return false
  if (v === 'null' || v === '~') return null
  if (/^-?\d+$/.test(v)) return Number(v)
  return v
}

/**
 * Parse the YAML subset a GitHub workflow uses. Returns plain objects,
 * arrays, scalars; a flow mapping becomes an object, a block scalar becomes
 * a string with its lines preserved (folded `>` is joined by newlines too -
 * the pack only asks whether a command is present).
 */
export function parseYaml(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n')
  let i = 0

  const indentOf = (l) => l.match(/^ */)[0].length
  const skippable = (l) => !l.trim() || /^\s*#/.test(l)
  const skip = () => {
    while (i < lines.length && skippable(lines[i])) i++
  }
  const peekIndent = () => {
    let j = i
    while (j < lines.length && skippable(lines[j])) j++
    return j < lines.length ? indentOf(lines[j]) : null
  }

  function blockScalar(parentIndent) {
    const out = []
    let cut = null
    while (i < lines.length) {
      const l = lines[i]
      if (!l.trim()) {
        out.push('')
        i++
        continue
      }
      const ind = indentOf(l)
      if (ind <= parentIndent) break
      if (cut === null) cut = ind
      out.push(l.slice(cut))
      i++
    }
    while (out.length && out[out.length - 1] === '') out.pop()
    return out.join('\n')
  }

  function mapping(indent) {
    const out = {}
    for (;;) {
      skip()
      if (i >= lines.length) break
      const line = lines[i]
      if (indentOf(line) !== indent) break
      const body = stripComment(line.slice(indent))
      const m = body.match(KEY_LINE)
      if (!m) break
      const key = m[1]
      const rest = (m[2] ?? '').trim()
      i++
      if (BLOCK_SCALAR.test(rest)) {
        out[key] = blockScalar(indent)
      } else if (rest === '') {
        const peek = peekIndent()
        out[key] = peek !== null && peek > indent ? node() : null
      } else {
        out[key] = scalar(rest)
      }
    }
    return out
  }

  function sequence(indent) {
    const out = []
    for (;;) {
      skip()
      if (i >= lines.length) break
      const line = lines[i]
      if (indentOf(line) !== indent) break
      const body = stripComment(line.slice(indent))
      if (!body.startsWith('-')) break
      const rest = body.slice(1).trim()
      i++
      if (rest === '') {
        const peek = peekIndent()
        out.push(peek !== null && peek > indent ? node() : null)
        continue
      }
      const m = rest.match(KEY_LINE)
      if (!m) {
        out.push(scalar(rest))
        continue
      }
      const item = {}
      const key = m[1]
      const val = (m[2] ?? '').trim()
      if (BLOCK_SCALAR.test(val)) {
        item[key] = blockScalar(indent + 2)
      } else if (val === '') {
        const peek = peekIndent()
        item[key] = peek !== null && peek > indent + 2 ? node() : null
      } else {
        item[key] = scalar(val)
      }
      Object.assign(item, mapping(indent + 2))
      out.push(item)
    }
    return out
  }

  function node() {
    skip()
    if (i >= lines.length) return null
    const indent = indentOf(lines[i])
    const body = lines[i].slice(indent)
    if (body.startsWith('-')) return sequence(indent)
    if (KEY_LINE.test(stripComment(body))) return mapping(indent)
    i++
    return scalar(stripComment(body))
  }

  return node()
}

// ------------------------------------------------------------- workflow model

function asString(v) {
  if (typeof v === 'string') return v
  if (v === false) return 'false'
  if (v === true) return 'true'
  return null
}

function isTrue(v) {
  return v === true || v === 'true'
}

function stepModel(step) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) return null
  return {
    name: asString(step.name),
    run: typeof step.run === 'string' ? stripCommentLines(step.run) : null,
    uses: typeof step.uses === 'string' ? step.uses : null,
    if: asString(step.if),
    continueOnError: isTrue(step['continue-on-error']),
    workingDirectory: asString(step['working-directory']),
  }
}

/** Full-line shell comments are inert; a commented-out lane is not a lane. */
function stripCommentLines(cmd) {
  return cmd
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n')
}

function triggersOf(on) {
  if (on === null || on === undefined) return { names: [], push: null }
  if (typeof on === 'string') return { names: [on], push: on === 'push' ? {} : null }
  if (Array.isArray(on)) return { names: on.map(String), push: on.includes('push') ? {} : null }
  if (typeof on === 'object') {
    return { names: Object.keys(on), push: 'push' in on ? (on.push ?? {}) : null }
  }
  return { names: [], push: null }
}

export function workflowModel(file, text) {
  const doc = parseYaml(text) ?? {}
  const jobs = []
  if (doc.jobs && typeof doc.jobs === 'object' && !Array.isArray(doc.jobs)) {
    for (const [id, job] of Object.entries(doc.jobs)) {
      if (!job || typeof job !== 'object' || Array.isArray(job)) continue
      jobs.push({
        id,
        if: asString(job.if),
        continueOnError: isTrue(job['continue-on-error']),
        workingDirectory: asString(job.defaults?.run?.['working-directory']),
        steps: (Array.isArray(job.steps) ? job.steps : []).map(stepModel).filter(Boolean),
      })
    }
  }
  return { file, triggers: triggersOf(doc.on), jobs }
}

/** Every workflow plus every composite action's steps. */
export function readWorkflows(ctx) {
  const out = []
  for (const ext of ['.yml', '.yaml']) {
    if (ctx.exists('.github/workflows')) {
      for (const f of ctx.list('.github/workflows', { ext })) out.push(workflowModel(f, ctx.readFile(f)))
    }
    if (ctx.exists('.github/actions')) {
      for (const f of ctx.list('.github/actions', { ext })) {
        if (!/(^|\/)action\.ya?ml$/.test(f)) continue
        const doc = parseYaml(ctx.readFile(f)) ?? {}
        const steps = doc.runs?.steps
        out.push({
          file: f,
          triggers: { names: ['composite'], push: null },
          jobs: [
            {
              id: 'composite',
              if: null,
              continueOnError: false,
              workingDirectory: null,
              steps: (Array.isArray(steps) ? steps : []).map(stepModel).filter(Boolean),
            },
          ],
        })
      }
    }
  }
  return out
}

/**
 * true  - the workflow runs on a pull request or a branch push
 * false - it cannot gate (manual, schedule, tag-only, release)
 * 'unknown' - a reusable workflow or composite action: the caller's trigger
 *             governs, so the pack never claims it cannot gate
 */
export function gateScoped(triggers) {
  const { names, push } = triggers
  if (names.includes('workflow_call') || names.includes('composite')) return 'unknown'
  if (names.includes('pull_request') || names.includes('pull_request_target')) return true
  if (push !== null) {
    const branches = push.branches ?? push['branches-ignore']
    const tags = push.tags ?? push['tags-ignore']
    return Boolean(branches) || !tags
  }
  return false
}

function ifFalse(v) {
  if (v === 'false') return true
  if (typeof v !== 'string') return false
  const t = v.replace(/\s+/g, '').replace(/^\$\{\{/, '').replace(/\}\}$/, '')
  return t === 'false' || t === "'false'" || t === '"false"'
}

// ------------------------------------------------------------------- lanes

function scriptsAt(ctx, dir) {
  const clean = (dir ?? '').replace(/^\.\//, '').replace(/\/$/, '')
  // An expression path is unknowable at read time; npm walks up, so the root
  // scripts are the honest fallback rather than a missed lane.
  if (clean.includes('${{')) return scriptsAt(ctx, null)
  const path = clean ? `${clean}/package.json` : 'package.json'
  if (!ctx.exists(path)) return {}
  try {
    return JSON.parse(ctx.readFile(path)).scripts ?? {}
  } catch {
    return {}
  }
}

/** Every command plus the bodies of the npm scripts it references. */
function withScripts(commands, scripts) {
  const out = [...commands]
  const seen = new Set()
  const queue = []
  const refs = (text) => {
    for (const m of text.matchAll(SCRIPT_REF)) {
      const name = m[1] ?? (m[0].startsWith('npm test') ? 'test' : m[2])
      if (name && scripts[name]) queue.push(name)
    }
  }
  for (const c of commands) refs(c)
  while (queue.length) {
    const name = queue.shift()
    if (seen.has(name)) continue
    seen.add(name)
    out.push(scripts[name])
    refs(scripts[name])
  }
  return out
}

/** The lanes that invoke each tool, with the reasons a lane cannot gate. */
export function lanes(ctx) {
  const out = []
  for (const flow of readWorkflows(ctx)) {
    const scope = gateScoped(flow.triggers)
    for (const job of flow.jobs) {
      for (const step of job.steps) {
        const dir = step.workingDirectory ?? job.workingDirectory
        const text = [step.run ?? '', ...withScripts([step.run ?? ''], scriptsAt(ctx, dir))].join('\n')
        const reasons = []
        if (ifFalse(step.if) || ifFalse(job.if)) reasons.push('`if: false`')
        if (step.continueOnError || job.continueOnError) reasons.push('`continue-on-error`')
        if (scope === false) reasons.push('not triggered by push or pull_request')
        for (const tool of TOOLS) {
          const hit = INVOKE[tool].test(text) || (step.uses !== null && USES[tool].test(step.uses))
          if (hit) out.push({ tool, file: flow.file, job: job.id, step: step.name, reasons, live: reasons.length === 0 })
        }
      }
    }
  }
  return out
}

/** The gates the config file declares (never the loader's defaults). */
function declaredGates(ctx) {
  const gates = ctx.rawConfig?.gates ?? (ctx.rawConfig ? {} : ctx.config?.gates)
  return gates && typeof gates === 'object' && !Array.isArray(gates) ? gates : {}
}

function where(lane) {
  const step = lane.step ? ` step "${lane.step}"` : ''
  return `${lane.file} job "${lane.job}"${step}`
}

export default {
  checks: [
    {
      id: 'gate-has-lane',
      description: 'every gate the config declares true has a CI lane that invokes its tool',
      run: (ctx) => {
        const gates = declaredGates(ctx)
        const all = lanes(ctx)
        const findings = []
        for (const tool of TOOLS) {
          if (gates[tool] !== true) continue
          if (!all.some((l) => l.tool === tool)) {
            findings.push({
              code: 'E_GATE_UNLANED',
              message: `gates.${tool} is true but no CI lane invokes ${tool} (add the lane or set the gate false)`,
            })
          }
        }
        return findings
      },
    },
    {
      id: 'lane-is-declared',
      description: 'a CI lane that invokes a companion tool is declared in the config gates',
      run: (ctx) => {
        const gates = declaredGates(ctx)
        const findings = []
        for (const lane of lanes(ctx)) {
          if (gates[lane.tool] !== false) continue
          findings.push({
            code: 'E_GATE_LANE_UNDECLARED',
            message: `a CI lane invokes ${lane.tool} but gates.${lane.tool} is false (${where(lane)})`,
            path: lane.file,
          })
        }
        return findings
      },
    },
    {
      id: 'gate-lane-bites',
      description: 'a gate declared true has at least one lane that can actually fail',
      run: (ctx) => {
        const gates = declaredGates(ctx)
        const all = lanes(ctx)
        const findings = []
        for (const tool of TOOLS) {
          if (gates[tool] !== true) continue
          const mine = all.filter((l) => l.tool === tool)
          if (mine.length === 0 || mine.some((l) => l.live)) continue
          const detail = mine.map((l) => `${where(l)}: ${l.reasons.join(', ')}`).join('; ')
          findings.push({
            code: 'E_GATE_LANE_INERT',
            message: `gates.${tool} is true but its lane cannot gate: ${detail}`,
            path: mine[0].file,
          })
        }
        return findings
      },
    },
  ],
}
