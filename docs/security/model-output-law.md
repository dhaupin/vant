---
version: 0.8.6
permalink: /security/model-output-law
layout: default
title: Model Output Is Not Authority
nav_order: 69
description: A model's text is untrusted input. It never chooses a path, a command or a module name without a gate, and a scan names every raw sink that would let it.
---

# Model Output Is Not Authority

> Model output is untrusted input. It is never an instruction and never a
> principal. Text a model wrote may become a value; it may not become the thing
> that decides what the runtime reads, runs or loads.

`lib/vaf.js` validates shapes and `lib/pipeline.js` gates capabilities, so the
structure is right. What was missing is the rule written down and a check that
keeps it true, because the failure does not arrive as a bug report. It arrives
as a helpful pull request that passes a model's string straight into a path.

## The three shapes the law forbids

| Shape | Example | Why it is not allowed |
|---|---|---|
| a model string as a **path** | `fs.readFileSync(path.join(root, args.file))` | `..` walks out of the tree, and a symlink walks further |
| a model string in a **command** | `exec('git log ' + args.ref)` | one string becomes two words, then a second command |
| a model string as a **module name** | `require(entry.module)` | a brain is data (#622); loading its text as code turns a memory into a program |

Each shape is allowed only when a gate sits on the same line or just above it.
The three gates are:

| Gate | Where | What it refuses |
|---|---|---|
| `assertArguments` | `lib/tool-payload.js:422`, called at `lib/mcp.js:6948` | an argument the tool's schema does not declare (`E_TOOL_ARGUMENT_UNKNOWN`) |
| `checkPathTraversal` | `lib/vaf.js:430` | `..`, absolute paths and shell characters (`VAF_PATH_BLOCKED`) |
| an allow-list | `lib/islands.js:346` (`RUNTIME_ISLANDS`), `lib/skills.js:171` (`_safeModulePath`) | a module name that is not a house module (`E_ISLAND_RUNTIME_UNKNOWN`, `E_SKILL_MODULE_REFUSED`) |

The capability gate (`lib/gate.js:169`) is a fourth layer, but it answers a
different question: not "is this input safe" but "may this install do it".

## What is measured, not assumed

Run against this tree with `mcp.execute`, in process:

| call | answer |
|---|---|
| `vant_config_get { key, bogus: 1 }` | refused, `E_TOOL_ARGUMENT_UNKNOWN` - "a field the schema does not declare is refused, never silently ignored" |
| `vant_storage_read { path: '../../etc/passwd' }` | refused, `VAF_PATH_BLOCKED` |
| `vant_storage_read { path: 'models/public/vant/identity.md' }` | resolves (the control) |
| `vant_health { bogus: 1 }` | resolves, and that is the documented contract: a tool that declares no `properties` is not a closed object, so "declared nothing" stays permissive |

The first row is the law working. The last row is the boundary of it: a tool
whose schema declares nothing accepts anything, so a new tool should declare its
properties. That is why `lib/tool-payload.js:402` treats "no `properties`" as
"not closed" rather than guessing.

## The scan

```bash
node scripts/model-authority-scan.js          # exit 1 on a finding
node scripts/model-authority-scan.js --json   # machine output
```

It reads `lib/` and `bin/` line by line and names three things:

- a **tainted token** (`args.`, `params.`, `body.`, `req.body`, `message.text`)
  on the same line as a path sink or a command sink, with no gate on that line
  or the three lines above it;
- a **dynamic module name**: `require(<not a literal>)` or
  `import(<not a literal>)`, with no allow-list helper up to twelve lines above;
- a **stale blessing**: a reviewed row whose line is gone, which fails the scan
  so a renamed function cannot leave a hole marked safe.

Comments and string literals are stripped before the match, so a returned
message that quotes `require(esm)` is not read as code.

On this tree it reports **0 findings** and **0 known gaps**. Two gaps it used
to carry were closed in vant#814:

| Was a gap | How it closed |
|---|---|
| `lib/connectors/sidecar.js` | `options.lang` reached `path.join(__dirname, 'connectors', lang + '-srv.jl')`, so a caller could name a script outside the tree. `lib/sidecar.js` now validates the language as a plain path segment (`assertLang`) and contains the derived path under `lib/connectors`; an explicit `srvPath` stays the caller's own path. `lib/compute.js` also refuses a language the connector table does not ship before it caches a sidecar connector, so subprocess and sidecar modes answer the same question. Pins: `tests/sidecar-lang-authority.test.js` S1/S6 |
| `bin/build-test.js` | the `run.js` probe is a literal specifier (`require('../run.js')`) behind an `existsSync` guard, so a static reader can prove the target. Pin: the scan itself (`tests/model-output-law.test.js` L5/L5b) |

## What this page does not claim

- **The scan grades the shape, not the data flow.** A value that crosses a
  function boundary is invisible to it. It is a second net under the payload
  gate and VAF, not a replacement for either.
- **A gate on the line above is a convention, not a proof.** The scan trusts
  `vaf` and `assertArguments` where they appear; that a call actually reaches
  the refused branch is the job of their own suites.
- **Semantics are not covered.** A payload that passes every gate is not a safe
  payload: whether the call may run is decided by the schema's declared types,
  VAF, the capability gate and escrow.

## Related

- [Tool Payloads](/vant/security/tool-payloads) - the size, duplicate-key, depth and undeclared-argument gate
- [VAF](/vant/security/vaf) - the input validator inside the chain
- [Known Gaps](/vant/security/known-gaps) - what Vant does not protect against
