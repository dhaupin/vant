---
version: 0.8.6
permalink: /security/tool-payloads
layout: default
title: Tool Payloads
nav_order: 68
description: A tool call is an untrusted JSON document. Size, duplicate keys, depth and undeclared arguments are refused before a handler can read them.
---

# Tool Payloads

A tool call is a JSON document written by someone else: a model provider, a
guest, an agent, a browser tab. The door used to parse it with the runtime's
`JSON.parse` and hand the object to the dispatcher, which checked only the
constraints the tool's schema **declares**.

## What was wrong

Measured on `10b3824e`, against a live MCP door and the in-process call:

| payload | before |
|---|---|
| an extra field the schema does not declare | 200, the tool ran, the field was ignored |
| `{"a":1,"a":2}` (duplicate key) | 200, arrived as `{a:2}` - the last one wins, silently |
| 1000 levels of nesting | 200, the nested object reached the handler |
| a 2 MB body | 413 (the door's own 1 MiB body cap) |
| 10 MB of arguments, in-process | accepted, the tool ran |

Two of these are parser-differential attacks: different JSON parsers disagree
about which duplicate wins, and a validator that ignores unknown fields is how
a "harmless" extra parameter becomes a behaviour change.

## The rule

`lib/tool-payload.js` is the one gate. A payload is refused when:

| check | bound | code | HTTP |
|---|---|---|---|
| whole payload | 1 MiB of characters in the text gate; the HTTP door body cap is 1 MiB of bytes | `E_TOOL_PAYLOAD_TOO_LARGE` | 413 |
| one object key written twice | never allowed | `E_TOOL_PAYLOAD_DUPLICATE_KEY` | 400 |
| nesting | 32 levels | `E_TOOL_PAYLOAD_INVALID` | 400 |
| keys in one object | 512 | `E_TOOL_PAYLOAD_INVALID` | 400 |
| items in one array | 10000 | `E_TOOL_PAYLOAD_INVALID` | 400 |
| one string | 524288 characters (512 Ki characters) | `E_TOOL_PAYLOAD_INVALID` | 400 |
| an argument the schema does not declare | refused when the schema declares its own `properties` | `E_TOOL_ARGUMENT_UNKNOWN` | 400 |

The duplicate-key and depth checks read the **text**, not the parsed value, so a
refusal happens before a 1000-deep object exists. `JSON.parse` is still the one
authority on the value; the tokenizer answers the questions it cannot (which
keys repeat, how deep the document is, how many keys or items a container holds,
and how long one string is).

`"a"` and `"\u0061"` are the same key, and are refused as a duplicate.

### Which schemas are closed

A tool that declares `properties` and does not opt out is a **closed** object:
an undeclared argument is a refusal, not a field to ignore.

- `{type:'object'}` with no `properties` - a legacy or schema-less tool - accepts
  anything. "Declared nothing" is not "declared closed".
- `additionalProperties: true` opts a tool back into permissive pass-through.

The refusal names the undeclared keys (the schema already publishes them) and
never echoes a value.

## Where it is wired

Both seams are in `lib/mcp.js`, the one dispatcher every door face rides
(`execute`, `call`, the `vant_call` handoff, the HTTP `/mcp/exec` door):

1. the door's body parse calls `toolPayload.parse()`, so the duplicate-key and
   depth refusals happen on the text;
2. `_executeTool` calls `toolPayload.assertArguments()` before the declared
   constraint validator, so an in-process `mcp.execute(name, args)` is bounded
   too - it previously had no cap at all.

The HTTP door's body read still refuses a body over 1 MiB (bytes) with 413 before this gate runs. Its status and message are unchanged.

## What is not covered

- **The stdio lane has the JSON text gate.** `bin/mcp.js` sends a JSON request
  through `parse()` before dispatch, so a duplicate key, an over-deep document
  or an over-size request is refused on the text and answered as JSON-RPC
  `-32700`. A YAML request goes through `lib/format.js` instead; the
  duplicate-key refusal is a JSON-lane guarantee, not a YAML one.
- **A value already parsed by someone else.** A caller that hands
  `assertArguments` an object has already lost any duplicate key the parser
  collapsed. The gate can bound the object; only the text gate can see a
  duplicate.
- **Semantics.** A payload that fits every bound is not a *safe* payload. The
  schema's declared types, `vaf`, the sandbox capability gate and escrow still
  decide whether the call may run.

## Related

- [VAF](/vant/security/vaf) - the input validator that runs inside the chain
- [Known Gaps](/vant/security/known-gaps) - what Vant does not protect against
- [Environment & Limits](/vant/security/environment) - the size caps per door
