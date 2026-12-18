---
version: 0.8.6
permalink: /security/prompt-templates
layout: default
title: Prompt Templates
nav_order: 66
description: A system prompt is policy. Every shipped template is hashed, the integrity resolver refuses a silent brain copy, and the digest travels on the audit row and in the bundle.
---

# Prompt Templates

A system prompt is policy. An edit to one changes every decision the agent makes, and it looks like a one-line diff in a file nobody reads closely.

## What is in the tree

The shipped prompts are the agent prototypes:

```text
models/public/<brain>/agents/vant-agent-<id>/AGENT.md
```

26 of them ship today. `lib/prompt-template.js` catalogues and hashes them; `lib/agents/protos.js` is the loader that reads them for agent prototypes.

## The digest

`catalogue()` hashes every template with `lib/hash.js` (sha256 of the file bytes). A hash proves the bytes did not change. It does not prove the text is good, and it cannot prove that a provider used the prompt it received.

The versioned manifest is `models/public/vant/agents/templates.json`. It lists `{ sha256, bytes, source, rel }` per id, in sorted order, with no clock in it: two trees with the same prompts produce the same file.

## Shadowing is refused in resolve()

`lib/agents/protos.js` searches `models/private/...` before `models/public/...`, so a brain-local copy of an id can replace the shipped prompt in that loader. The integrity surface, `lib/prompt-template.js`, refuses that shape in `resolve(id)` unless an operator approves it:

```text
E_PROMPT_TEMPLATE_SHADOWED   (403)
  shipped 14207d075280…
  local   9be01c44f311…
```

An operator approves a replacement on purpose:

```js
require('./lib/prompt-template').allowLocal('general', { by: 'operator@example.com' });
```

The approval writes a `template:override` audit row FIRST (both digests and the operator), then `models/private/<brain>/state/prompt-overrides.json`. An approval with no operator identity is refused, and one that cannot be audited does not take effect (`E_PROMPT_TEMPLATE_UNAUDITED`). An override names the shipped digest it approved, so a later edit of the shipped file does not inherit the old approval.

## The digest on the row

`record(id)` resolves the prompt and appends a `template:used` row with `{ id, sha256, source, shadowed, overrideBy, by }`. "Which prompt said this?" is a query, not a guess.

## In the bundle

`vant export bundle` writes the digests into `provenance.json`: the hash per template id, which ones are local, the shadowed ids and the approved overrides. The file is in the L-hash chain, so editing a digest fails `vant export verify` with `E_BUNDLE_TAMPERED`.

## The gate

`node tests/prompt-template.test.js` grades six pins. The maintenance pin (P4) checks two things:

- A template whose bytes moved is DRIFT against the manifest, by id, with both digests.
- A template the manifest does not name is UNTRACKED.

To accept a change, regenerate the manifest and write the note by hand:

```bash
node tests/prompt-template.test.js --rebuild
# then add to CHANGELOG.md:
#   template: general 14207d075280… -> 9be01c44f311…
```

## Refusals

| Code | Status | Meaning |
|---|---|---|
| `E_PROMPT_TEMPLATE_SHADOWED` | 403 | a brain copy would replace a shipped template without an approval |
| `E_PROMPT_TEMPLATE_UNKNOWN` | 404 (missing id) / 400 (unusable or path-shaped id) | the id names no template, or is not a valid id |
| `E_PROMPT_TEMPLATE_UNAUDITED` | 500 | the approval row could not be written, so the approval did not take effect |

## What this does not do

- It does not score a prompt. A digest is integrity, not quality.
- It does not cover prompts built at runtime from the brain (`lib/adapters/langchain.js` composes an identity line). Those have no file to hash.
- It does not guard every template reader yet. `lib/agents/protos.js` still reads private and public templates directly; callers that resolve a template through `lib/prompt-template.js` get the shadow refusal.
- It does not tie a provider's answer to the prompt. Vant has no provider-signed response channel.
