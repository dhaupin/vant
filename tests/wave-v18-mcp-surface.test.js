#!/usr/bin/env node
/**
 * Wave v18 MCP surface pins (T1230-VANT-EBKTS).
 *
 * The CLI lanes are covered; this suite exercises the MCP surface directly:
 *   M1  every registered tool is walked with missing, null, non-object,
 *       wrong-type, blank-required, nested-wrong, over-long and extra-key
 *       input through the real executor; a tripwire handler proves the schema
 *       gate refuses BEFORE any handler runs, and every schema-derived good
 *       payload is accepted by the validator.
 *   M2  live handler controls prove the refusal shapes (no raw TypeError, no
 *       false success for blank required fields, nested bad input or limits).
 *   M3  the HTTP door: good GET/POST, malformed JSON, null/array/scalar bodies,
 *       non-string tool/method, unknown/hidden tools, missing/wrong/blank
 *       args, extra arg, nested wrong, over-long payload, content type,
 *       oversized body and unknown route keep clear statuses and bodies.
 *   M4  HTTP auth: requireKey refuses missing/wrong credentials with 401 and
 *       accepts the valid key; GET /tools stays readable.
 *   M5  stdio: missing/malformed methods and bodies, bad params, unknown and
 *       hidden tools keep clean JSON-RPC errors; a valid call and a YAML call
 *       answer.
 *   M6  stdio framing: a chatty handler's stdout banner is routed to stderr;
 *       stdout holds exactly one JSON-RPC line.
 *
 * Run: node tests/wave-v18-mcp-surface.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');
const { spawnCollect } = require('./_child');

const ROOT = path.resolve(__dirname, '..');

// =========================================================================
// Child mode: runs inside the throwaway tree created by the parent.
// =========================================================================
if (process.argv.includes('--child')) {
    (async () => {
        const mcp = require(path.join(ROOT, 'lib', 'mcp'));
        const checks = [];
        const check = async (name, fn) => {
            try {
                const detail = await fn();
                checks.push({ name, ok: true, detail: detail || '' });
            } catch (e) {
                checks.push({ name, ok: false, detail: String((e && e.message) || e).slice(0, 1800) });
            }
        };

        // ---------- schema-derived minimal payload (for the good half) ----------
        const READ_PREF = /^(read|list|get|status|stats|state|peek|info|inspect|describe|verify|check|health|whoami|show|current|ls|query|corpus|trace|open|history)$/i;
        function stringFor(key, def) {
            if (Array.isArray(def.enum) && def.enum.length) {
                const read = def.enum.find(v => typeof v === 'string' && READ_PREF.test(v));
                return read !== undefined ? read : def.enum.find(v => typeof v === 'string') || String(def.enum[0]);
            }
            if (/(url|uri|href|endpoint)/i.test(key)) return 'http://127.0.0.1:1/wave18-probe';
            if (/(path|file|dir|root|destination)/i.test(key)) return 'wave18-probe';
            if (/(content|body|text|message|msg|query|q|prompt|code|title|insight|note|data|payload|value|reason|description|task|topic|thread|statement|answer)/i.test(key)) return 'wave18 probe';
            let s = 'wave18-probe';
            const min = Number(def.minLength) || 0;
            if (min > s.length) s = (s + '-' + 'x'.repeat(min)).slice(0, min);
            const max = Number(def.maxLength) || 0;
            if (max && s.length > max) s = s.slice(0, max);
            return s;
        }
        function valueFor(key, def) {
            def = def || {};
            if (def.default !== undefined) return def.default;
            const types = Array.isArray(def.type) ? def.type : (def.type ? [def.type] : null);
            let type = types ? (types.find(t => t !== 'null') || 'string') : null;
            if (!type && Array.isArray(def.oneOf) && def.oneOf.length) return valueFor(key, def.oneOf[0]);
            switch (type) {
                case 'string': return stringFor(key, def);
                case 'number':
                case 'integer': {
                    if (typeof def.minimum === 'number') return def.minimum;
                    if (typeof def.maximum === 'number' && def.maximum < 1) return def.maximum;
                    return 1;
                }
                case 'boolean': return false;
                case 'null': return null;
                case 'array': {
                    const n = Math.min(Math.max(Number(def.minItems) || 1, 1), 2);
                    return Array.from({ length: n }, () => valueFor(key, def.items || {}));
                }
                case 'object': {
                    const out = {};
                    const req = Array.isArray(def.required) ? def.required : [];
                    for (const k of req) out[k] = valueFor(k, (def.properties || {})[k] || {});
                    return out;
                }
                default: return 'wave18-probe';
            }
        }
        function minimalPayload(schema) {
            if (!schema || typeof schema !== 'object') return {};
            const props = schema.properties || {};
            const out = {};
            for (const key of (Array.isArray(schema.required) ? schema.required : [])) {
                out[key] = valueFor(key, props[key] || {});
            }
            return out;
        }
        const typesOf = (def) => def && def.type !== undefined ? (Array.isArray(def.type) ? def.type : [def.type]) : [];
        const kindOf = (v) => v === null ? 'null' : (Array.isArray(v) ? 'array' : typeof v);
        const typesMatch = (types, v) => types.some((t) => t === kindOf(v) || (t === 'integer' && kindOf(v) === 'number' && Number.isInteger(v)));
        function badValue(def) {
            const types = typesOf(def);
            const candidates = [12345, 'not-a-number', { __wave18_bad__: true }, ['bad'], true];
            for (const c of candidates) if (!typesMatch(types, c)) return c;
            return { __wave18_bad__: true };
        }

        // ---------- M1: every registered tool, gate before handler ----------
        await check('M1 every tool: good schema, missing/null/bad/nested/blank/extra refused before handler', async () => {
            const tools = mcp.listTools().slice().sort((a, b) => a.name.localeCompare(b.name));
            const failures = [];
            let badCalls = 0;
            const callSentinel = async (name, args) => {
                const def = mcp.methods.get(name);
                const original = def.handler;
                let reached = false;
                def.handler = async () => { reached = true; return { __wave18_probe_reached: true }; };
                try {
                    let result;
                    let thrown = null;
                    try { result = await mcp.execute(name, args); }
                    catch (e) { thrown = e; }
                    return { reached, result, thrown };
                } finally {
                    def.handler = original;
                }
            };
            const gate = async (name, label, args, expect) => {
                badCalls++;
                const o = await callSentinel(name, args);
                if (o.reached) {
                    failures.push(`${name} [${label}]: handler was reached`);
                    return;
                }
                if (o.result && o.result.error === 'rule blocked') return; // rules gate is a clear refusal
                if (expect === 'invalid') {
                    if (!(o.result && o.result.error === 'MCP_INPUT_INVALID' && o.result.isError === true)) {
                        const got = o.thrown ? `threw ${o.thrown.code}: ${o.thrown.message}` : JSON.stringify(o.result);
                        failures.push(`${name} [${label}]: expected MCP_INPUT_INVALID, got ${String(got).slice(0, 160)}`);
                    }
                } else if (expect === 'payload-invalid') {
                    if (!(o.thrown && o.thrown.code === 'E_TOOL_PAYLOAD_INVALID')) {
                        const got = o.thrown ? `threw ${o.thrown.code}` : JSON.stringify(o.result);
                        failures.push(`${name} [${label}]: expected E_TOOL_PAYLOAD_INVALID, got ${String(got).slice(0, 160)}`);
                    }
                } else if (expect === 'unknown-arg') {
                    if (!(o.thrown && o.thrown.code === 'E_TOOL_ARGUMENT_UNKNOWN')) {
                        const got = o.thrown ? `threw ${o.thrown.code}` : JSON.stringify(o.result);
                        failures.push(`${name} [${label}]: expected E_TOOL_ARGUMENT_UNKNOWN, got ${String(got).slice(0, 160)}`);
                    }
                }
            };

            for (const tool of tools) {
                const def = mcp.methods.get(tool.name);
                const schema = def.inputSchema || {};
                const props = schema.properties || {};
                const required = Array.isArray(schema.required) ? schema.required : [];
                const minimal = minimalPayload(schema);

                // Good half: the schema-derived payload must pass the validator.
                const goodProblems = mcp._validateToolInput(schema, minimal);
                if (goodProblems.length) failures.push(`${tool.name}: schema-derived good payload rejected: ${goodProblems.join('; ')}`);

                // Missing / null / non-object.
                await gate(tool.name, 'null', null, 'invalid');
                await gate(tool.name, 'string', 'bad', 'payload-invalid');
                await gate(tool.name, 'array', [], 'payload-invalid');
                await gate(tool.name, 'number', 42, 'payload-invalid');
                if (required.length) {
                    await gate(tool.name, 'missing-{}', {}, 'invalid');
                    await gate(tool.name, 'omitted', undefined, 'invalid');
                } else {
                    // No required keys: omitted args means an empty object. The
                    // handler may run; it must not leak a raw TypeError.
                    const o = await callSentinel(tool.name, undefined);
                    if (o.thrown && !(o.thrown.code && /^[A-Z][A-Z0-9_]+$/.test(o.thrown.code))) {
                        failures.push(`${tool.name} [omitted-optional]: raw throw ${o.thrown.message}`);
                    }
                }

                // Blank required strings (empty and whitespace-only).
                for (const key of required) {
                    const pdef = props[key] || {};
                    const types = typesOf(pdef);
                    if (typeof minimal[key] === 'string' && (types.length === 0 || types.includes('string'))) {
                        await gate(tool.name, `blank-${key}-empty`, { ...minimal, [key]: '' }, 'invalid');
                        await gate(tool.name, `blank-${key}-space`, { ...minimal, [key]: '   ' }, 'invalid');
                    }
                }

                // Wrong declared types / nested shapes / enum / constraints.
                for (const [key, pdef] of Object.entries(props)) {
                    if (!pdef || typeof pdef !== 'object') continue;
                    const types = typesOf(pdef);
                    if (types.length) {
                        await gate(tool.name, `wrong-type-${key}`, { ...minimal, [key]: badValue(pdef) }, 'invalid');
                    }
                    if (Array.isArray(pdef.enum) && pdef.enum.length) {
                        const enumBad = pdef.enum.includes('__wave18_enum__') ? 999999 : '__wave18_enum__';
                        await gate(tool.name, `bad-enum-${key}`, { ...minimal, [key]: enumBad }, 'invalid');
                    }
                    if (typeof pdef.maxLength === 'number' && types.includes('string')) {
                        await gate(tool.name, `overlong-${key}`, { ...minimal, [key]: 'x'.repeat(pdef.maxLength + 1) }, 'invalid');
                    }
                    if (Array.isArray(pdef.oneOf) || Array.isArray(pdef.anyOf)) {
                        const branches = pdef.oneOf || pdef.anyOf;
                        const candidates = [{ __wave18_bad_shape__: true }, 12345, 'not-a-number', ['bad'], true];
                        for (const cand of candidates) {
                            const okBranch = branches.some((branch) => mcp._validateToolInput(
                                { type: 'object', properties: { v: branch }, required: ['v'] }, { v: cand }).length === 0);
                            if (!okBranch) {
                                await gate(tool.name, `bad-oneOf-${key}`, { ...minimal, [key]: cand }, 'invalid');
                                break;
                            }
                        }
                    }
                    const nestedProps = pdef.properties && typeof pdef.properties === 'object' ? Object.entries(pdef.properties) : [];
                    if ((types.includes('object') || !types.length) && nestedProps.length) {
                        const nestedBad = {};
                        let anyTyped = false;
                        for (const [nk, np] of nestedProps) {
                            if (typesOf(np).length) anyTyped = true;
                            nestedBad[nk] = typesOf(np).length ? badValue(np) : { __wave18_bad__: true };
                        }
                        if (anyTyped) await gate(tool.name, `nested-${key}`, { ...minimal, [key]: nestedBad }, 'invalid');
                    }
                    const itemProps = pdef.items && pdef.items.properties && typeof pdef.items.properties === 'object'
                        ? Object.entries(pdef.items.properties) : [];
                    if (types.includes('array') && itemProps.length) {
                        const itemBad = {};
                        let anyTyped = false;
                        for (const [nk, np] of itemProps) {
                            if (typesOf(np).length) anyTyped = true;
                            itemBad[nk] = typesOf(np).length ? badValue(np) : { __wave18_bad__: true };
                        }
                        if (anyTyped) await gate(tool.name, `array-item-${key}`, { ...minimal, [key]: [itemBad] }, 'invalid');
                    }
                }

                // Unknown extra key on a closed schema.
                if (Object.keys(props).length > 0 && schema.additionalProperties !== true) {
                    await gate(tool.name, 'extra-key', { ...minimal, __wave18_extra__: 1 }, 'unknown-arg');
                }
            }

            assert.strictEqual(failures.length, 0,
                `${failures.length} bad-input gate failure(s): ` + failures.slice(0, 14).join(' | '));
            return `${tools.length} tools, ${badCalls} bad-input calls, every schema-derived good payload accepted`;
        });

        // ---------- M2: live handler controls ----------
        await check('M2 live controls: limits, nested types, blank fields and unknown tools refuse clearly', async () => {
            const cases = [
                ['tempo_receipts limit 0', 'tempo_receipts', { limit: 0 }, 'VAF_INPUT_INVALID'],
                ['nature_flick zero', 'nature_flick', { amount: 0 }, 'VAF_INPUT_INVALID'],
                ['market_skill_deliver overlong', 'market_skill_deliver', { tradeId: 'x', payload: 'x'.repeat(65537) }, 'MCP_INPUT_INVALID'],
                ['governance_decide nested bad', 'governance_decide', { topic: 'x', context: { benefitScore: 'bad' } }, 'MCP_INPUT_INVALID'],
                ['brain_load oneOf bad', 'brain_load', { brains: { a: 1 } }, 'MCP_INPUT_INVALID'],
                ['traveler_carry nested type', 'traveler_carry', { stations: [{ op: 'x', part: 5 }] }, 'MCP_INPUT_INVALID'],
                ['object_define type array', 'object_define', { id: 'x', kind: 'k', title: 't', schema: 5 }, 'MCP_INPUT_INVALID'],
                ['brain_list null params', 'brain_list', null, 'MCP_INPUT_INVALID'],
                ['brain_read omitted params', 'brain_read', undefined, 'MCP_INPUT_INVALID'],
                ['trust_can blank fields', 'trust_can', { entityId: ' ', action: ' ' }, 'MCP_INPUT_INVALID'],
                ['vant_memory_state blank', 'vant_memory_state', { key: ' ', value: ' ' }, 'MCP_INPUT_INVALID'],
                ['msg_send blank', 'msg_send', { channel: '', content: '' }, 'MCP_INPUT_INVALID'],
                ['unknown tool', 'tool_that_does_not_exist_wave18', {}, 'not found']
            ];
            for (const [label, name, args, code] of cases) {
                const r = args === undefined ? await mcp.execute(name) : await mcp.execute(name, args);
                assert(r && (r.error === code || r.code === code), `${label}: got ${JSON.stringify(r).slice(0, 220)}`);
                assert.strictEqual(r.isError, true, `${label}: refusal lacks isError: ${JSON.stringify(r).slice(0, 200)}`);
            }
            for (const [label, name, args, expectCode] of [
                ['non-object args', 'brain_list', 'bad', 'E_TOOL_PAYLOAD_INVALID'],
                ['extra argument', 'brain_read', { name: 'identity.md', extra: 1 }, 'E_TOOL_ARGUMENT_UNKNOWN']
            ]) {
                let err = null;
                try { await mcp.execute(name, args); } catch (e) { err = e; }
                assert(err && err.code === expectCode, `${label}: got ${err ? err.code + ' ' + err.message : 'no throw'}`);
                assert(err.statusCode >= 400 && err.statusCode < 500, `${label}: not a 4xx refusal`);
            }
            const good = await mcp.execute('brain_list', {});
            assert(good && Array.isArray(good.brains), 'good brain_list failed: ' + JSON.stringify(good).slice(0, 160));
            const read = await mcp.execute('brain_read', { name: 'identity' });
            assert(read && typeof read.content === 'string' && read.content.length > 0, 'good brain_read failed: ' + JSON.stringify(read).slice(0, 160));
            return `${cases.length} live refusals + good controls`;
        });

        // ---------- HTTP helpers ----------
        const httpReq = (port, method, reqPath, rawBody, extraHeaders) => new Promise((resolve) => {
            const body = rawBody === undefined ? null : (typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody));
            const headers = { ...(extraHeaders || {}) };
            if (body !== null) {
                if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
                headers['Content-Length'] = Buffer.byteLength(body);
            }
            const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
                let b = '';
                res.on('data', (c) => { b += c; });
                res.on('end', () => {
                    let json = null;
                    try { json = JSON.parse(b); } catch (e) { /* non-JSON */ }
                    resolve({ status: res.statusCode, headers: res.headers, body: b, json });
                });
            });
            req.on('error', (e) => resolve({ status: 0, error: e.message, body: 'ERR ' + e.message }));
            if (body !== null) req.write(body);
            req.end();
        });

        const srv = await mcp.start({ port: 0 });
        const port = srv.port;

        // ---------- M3: HTTP door ----------
        await check('M3 HTTP door: good calls, malformed bodies, bad tools/args, limits and routes', async () => {
            const post = (body, headers) => httpReq(port, 'POST', '/mcp/exec', body, headers);
            const get = (p) => httpReq(port, 'GET', p);

            const toolsRes = await get('/tools');
            assert.strictEqual(toolsRes.status, 200, '/tools status ' + toolsRes.status + ': ' + toolsRes.body.slice(0, 160));
            assert(Array.isArray(toolsRes.json), '/tools is not an array: ' + toolsRes.body.slice(0, 160));
            assert.strictEqual(toolsRes.json.length, mcp.listTools({ door: true }).length, '/tools exposed count differs');
            const mcpTools = await get('/mcp/tools');
            assert.strictEqual(mcpTools.status, 200);
            assert(mcpTools.json && Array.isArray(mcpTools.json.tools) && mcpTools.json.tools.length === toolsRes.json.length,
                '/mcp/tools shape differs');
            const health = await get('/health');
            assert.strictEqual(health.status, 200);
            assert(health.json && health.json.face === 'mcp' && health.json.status === 'ok', 'health identity: ' + health.body.slice(0, 160));

            const good = await post({ tool: 'brain_list', args: {} });
            assert.strictEqual(good.status, 200, 'good tool status ' + good.status + ': ' + good.body.slice(0, 200));
            assert(good.json && good.json.result && Array.isArray(good.json.result.brains), 'good tool result: ' + good.body.slice(0, 200));
            assert.strictEqual(good.json.result.isError, undefined, 'good result carries isError');
            const goodMethod = await post({ method: 'brain_current', params: {}, id: 77 });
            assert.strictEqual(goodMethod.status, 200);
            assert(goodMethod.json && goodMethod.json.result && typeof goodMethod.json.result.current === 'string',
                'method/params result: ' + goodMethod.body.slice(0, 200));

            const malformed = await post('{bad');
            assert.strictEqual(malformed.status, 400, 'malformed status ' + malformed.status + ': ' + malformed.body.slice(0, 160));
            assert(malformed.json && malformed.json.error && malformed.json.error.code === -32700
                && /invalid json/i.test(malformed.json.error.message), 'malformed shape: ' + malformed.body.slice(0, 200));

            for (const [label, raw] of [['null', 'null'], ['string', '"hi"'], ['array', '[]']]) {
                const r = await post(raw);
                assert.strictEqual(r.status, 400, `${label} body status ${r.status}: ${r.body.slice(0, 160)}`);
                assert(r.json && r.json.error && r.json.error.code === -32600
                    && /body must be a JSON object/i.test(r.json.error.message),
                    `${label} body shape: ${r.body.slice(0, 200)}`);
            }
            const missing = await post({ id: 5 });
            assert.strictEqual(missing.status, 400, 'missing tool status ' + missing.status);
            assert(missing.json && missing.json.error && missing.json.error.code === -32600
                && /missing tool or method/i.test(missing.json.error.message), 'missing tool shape: ' + missing.body.slice(0, 200));
            assert.strictEqual(missing.json.id, 5, 'missing tool reply dropped the id');
            for (const [label, payload] of [
                ['numeric tool', { tool: 123, args: {} }],
                ['object method', { method: {}, params: {} }],
                ['blank tool', { tool: '   ', args: {} }]
            ]) {
                const r = await post(payload);
                assert.strictEqual(r.status, 400, `${label} status ${r.status}: ${r.body.slice(0, 160)}`);
                assert(r.json && r.json.error && r.json.error.code === -32600
                    && /tool or method must be a non-empty string/i.test(r.json.error.message),
                    `${label} shape: ${r.body.slice(0, 220)}`);
            }

            for (const [label, payload] of [
                ['unknown tool', { tool: 'no_such_tool_wave18', args: {} }]
            ]) {
                const r = await post(payload);
                assert.strictEqual(r.status, 200, `${label} status ${r.status}: ${r.body.slice(0, 160)}`);
                assert(r.json && r.json.result && r.json.result.error === 'not found'
                    && r.json.result.isError === true && r.json.result.tool === payload.tool,
                    `${label} shape: ${r.body.slice(0, 220)}`);
            }
            // Under tier=all every registered tool is exposed; the tier-hidden
            // posture is the default core surface. Temporarily gate agent_spawn
            // core so the hidden and unknown answers are compared directly.
            {
                const prevTier = process.env.VANT_TOOL_TIER;
                process.env.VANT_TOOL_TIER = 'core';
                let hiddenRoute;
                try {
                    hiddenRoute = await post({ tool: 'agent_spawn', args: { name: 'x' } });
                } finally {
                    process.env.VANT_TOOL_TIER = prevTier;
                }
                assert.strictEqual(hiddenRoute.status, 200, 'hidden tool status ' + hiddenRoute.status + ': ' + hiddenRoute.body.slice(0, 160));
                assert(hiddenRoute.json && hiddenRoute.json.result && hiddenRoute.json.result.error === 'not found'
                    && hiddenRoute.json.result.isError === true && hiddenRoute.json.result.tool === 'agent_spawn',
                    'hidden tool shape: ' + hiddenRoute.body.slice(0, 220));
            }

            for (const [label, payload, pattern] of [
                ['missing required', { tool: 'brain_read', args: {} }, /missing required param: name/i],
                ['wrong required type', { tool: 'brain_read', args: { name: 5 } }, /expected string, got number/i],
                ['blank required', { tool: 'brain_read', args: { name: '   ' } }, /must not be empty/i],
                ['nested wrong type', { tool: 'governance_decide', args: { topic: 'x', context: { benefitScore: 'bad' } } }, /context\.benefitScore.*expected number/i],
                ['overlong payload', { tool: 'market_skill_deliver', args: { tradeId: 'x', payload: 'x'.repeat(65537) } }, /allows at most 65536 characters/i]
            ]) {
                const r = await post(payload);
                assert.strictEqual(r.status, 200, `${label} status ${r.status}: ${r.body.slice(0, 160)}`);
                const result = r.json && r.json.result;
                assert(result && result.error === 'MCP_INPUT_INVALID' && result.isError === true,
                    `${label} shape: ${r.body.slice(0, 220)}`);
                assert(Array.isArray(result.problems) && result.problems.some((p) => pattern.test(p)),
                    `${label} problems: ${JSON.stringify(result.problems)}`);
            }

            const extra = await post({ tool: 'brain_read', args: { name: 'identity.md', extra: 1 } });
            assert.strictEqual(extra.status, 400, 'extra arg status ' + extra.status + ': ' + extra.body.slice(0, 160));
            assert(extra.json && extra.json.code === 'E_TOOL_ARGUMENT_UNKNOWN' && typeof extra.json.message === 'string'
                && extra.json.message.length > 0, 'extra arg shape: ' + extra.body.slice(0, 220));
            assert(!/at Object\.|at async |TypeError:|ReferenceError:/.test(extra.body), 'extra arg leaked a stack');

            const badArgs = await post({ tool: 'brain_read', args: 'bad' });
            assert.strictEqual(badArgs.status, 400, 'string args status ' + badArgs.status + ': ' + badArgs.body.slice(0, 160));
            assert(badArgs.json && badArgs.json.code === 'E_TOOL_PAYLOAD_INVALID',
                'string args shape: ' + badArgs.body.slice(0, 220));

            const wrongCt = await post('{}', { 'Content-Type': 'text/plain' });
            assert.strictEqual(wrongCt.status, 415, 'content type status ' + wrongCt.status + ': ' + wrongCt.body.slice(0, 160));
            assert(/Unsupported Media Type/i.test(wrongCt.body), 'content type text: ' + wrongCt.body.slice(0, 160));

            const unknown = await httpReq(port, 'POST', '/no-such-route-wave18', '{}', {});
            assert.strictEqual(unknown.status, 404, 'unknown route status ' + unknown.status + ': ' + unknown.body.slice(0, 160));
            assert(unknown.json && unknown.json.error === 'not found' && Array.isArray(unknown.json.endpoints),
                'unknown route shape: ' + unknown.body.slice(0, 200));

            // Oversized body: the real body exceeds the 1 MiB limit and answers 413.
            const big = JSON.stringify({ tool: 'brain_list', args: { x: 'a'.repeat(1100000) } });
            const bigRes = await post(big);
            assert.strictEqual(bigRes.status, 413, 'oversized status ' + bigRes.status + ': ' + bigRes.body.slice(0, 160));
            assert(/too large/i.test(bigRes.body), 'oversized text: ' + bigRes.body.slice(0, 160));
            return 'GET /tools, GET /mcp/tools, GET /health, good tool/method, malformed/null/array/scalar bodies, bad tool/method, unknown/hidden, 5 arg refusals, extra/string args, content type, oversized, unknown route';
        });

        await mcp.stop();

        // ---------- M4: HTTP auth ----------
        await check('M4 HTTP auth: requireKey refuses missing/wrong keys with 401 and accepts the valid key', async () => {
            process.env.VANT_MCP_REQUIRE_KEY = 'true';
            process.env.VANT_AUTH_KEY = 'wave18-auth-secret-key';
            const srv2 = await mcp.start({ port: 0 });
            try {
                const post = (body, headers) => httpReq(srv2.port, 'POST', '/mcp/exec', body, headers);
                const goodBody = { tool: 'brain_list', args: {} };
                const noKey = await post(goodBody, {});
                assert.strictEqual(noKey.status, 401, 'missing auth status ' + noKey.status + ': ' + noKey.body.slice(0, 180));
                assert(noKey.json && noKey.json.error && typeof noKey.json.error.message === 'string' && noKey.json.error.message.length > 0,
                    'missing auth body: ' + noKey.body.slice(0, 180));
                const wrong = await post(goodBody, { 'x-api-key': 'wrong-key-wave18' });
                assert.strictEqual(wrong.status, 401, 'wrong auth status ' + wrong.status + ': ' + wrong.body.slice(0, 180));
                const valid = await post(goodBody, { 'x-api-key': 'wave18-auth-secret-key' });
                assert.strictEqual(valid.status, 200, 'valid key status ' + valid.status + ': ' + valid.body.slice(0, 180));
                assert(valid.json && valid.json.result && Array.isArray(valid.json.result.brains),
                    'valid key result: ' + valid.body.slice(0, 200));
                const toolsNoKey = await httpReq(srv2.port, 'GET', '/tools');
                assert.strictEqual(toolsNoKey.status, 200, 'GET /tools with auth on answered ' + toolsNoKey.status);
                assert(Array.isArray(toolsNoKey.json), 'GET /tools body changed: ' + toolsNoKey.body.slice(0, 160));
                return '401 missing, 401 wrong, 200 valid key, GET /tools readable';
            } finally {
                await mcp.stop();
                delete process.env.VANT_MCP_REQUIRE_KEY;
                delete process.env.VANT_AUTH_KEY;
            }
        });

        // ---------- stdio helpers ----------
        const stdio = (input, extraEnv) => spawnSync(process.execPath, [path.join(ROOT, 'bin', 'mcp.js'), '--stdio'], {
            cwd: process.cwd(), encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL', input,
            env: { ...process.env, VANT_ALLOW_SCRATCH_BRAIN: '1', ...(extraEnv || {}) }
        });
        const parseStdout = (r, label) => {
            assert(!r.error || r.error.code !== 'ETIMEDOUT', `${label}: stdio child timed out`);
            assert.strictEqual(r.status, 0, `${label}: exit ${r.status}: ${String(r.stderr || '').slice(-220)}`);
            const lines = String(r.stdout || '').split(/\r?\n/).filter((l) => l.length > 0);
            assert.strictEqual(lines.length, 1, `${label}: stdout held ${lines.length} line(s): ${String(r.stdout || '').slice(0, 220)}`);
            let parsed;
            try { parsed = JSON.parse(lines[0]); } catch (e) { assert.fail(`${label}: stdout is not JSON: ${lines[0].slice(0, 200)}`); }
            assert(!/\bTypeError:|\bReferenceError:/.test(String(r.stderr || '')), `${label}: raw error in stderr`);
            return parsed;
        };

        // ---------- M5: stdio JSON-RPC errors ----------
        await check('M5 stdio: good JSON/YAML, missing/malformed bodies/methods, bad params, hidden/unknown tools', async () => {
            const good = parseStdout(stdio(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'brain_list', params: {} })), 'good');
            assert.strictEqual(good.id, 1);
            assert(good.result && Array.isArray(good.result.brains), 'good stdio result: ' + JSON.stringify(good).slice(0, 180));

            const yaml = parseStdout(stdio('method: brain_list\nparams: {}\nid: 12\n'), 'yaml');
            assert.strictEqual(yaml.id, 12);
            assert(yaml.result && Array.isArray(yaml.result.brains), 'yaml stdio result: ' + JSON.stringify(yaml).slice(0, 180));

            const missingMethod = parseStdout(stdio(JSON.stringify({ jsonrpc: '2.0', id: 3 })), 'missing method');
            assert(missingMethod.error && missingMethod.error.code === -32600 && /method must be a non-empty string/i.test(missingMethod.error.message)
                && missingMethod.error.isError === true && missingMethod.id === 3, 'missing method: ' + JSON.stringify(missingMethod).slice(0, 220));
            const nullMethod = parseStdout(stdio(JSON.stringify({ jsonrpc: '2.0', id: 4, method: null, params: {} })), 'null method');
            assert(nullMethod.error && nullMethod.error.code === -32600 && nullMethod.id === 4, 'null method: ' + JSON.stringify(nullMethod).slice(0, 220));

            const nullBody = parseStdout(stdio('null'), 'null body');
            assert(nullBody.error && nullBody.error.code === -32600 && /invalid request/i.test(nullBody.error.message)
                && nullBody.error.isError === true, 'null body: ' + JSON.stringify(nullBody).slice(0, 220));
            const arrayBody = parseStdout(stdio('[]'), 'array body');
            assert(arrayBody.error && arrayBody.error.code === -32600 && /body must be a JSON object/i.test(arrayBody.error.message)
                && arrayBody.error.isError === true, 'array body: ' + JSON.stringify(arrayBody).slice(0, 220));

            const malformed = parseStdout(stdio('{bad'), 'malformed');
            assert(malformed.error && malformed.error.code === -32700 && malformed.error.reason === 'E_TOOL_PAYLOAD_INVALID'
                && malformed.error.isError === true, 'malformed: ' + JSON.stringify(malformed).slice(0, 220));
            const duplicate = parseStdout(stdio('{"jsonrpc":"2.0","id":11,"method":"brain_list","method":"brain_current","params":{}}'), 'duplicate');
            assert(duplicate.error && duplicate.error.code === -32700 && duplicate.error.reason === 'E_TOOL_PAYLOAD_DUPLICATE_KEY',
                'duplicate: ' + JSON.stringify(duplicate).slice(0, 220));

            const unknown = parseStdout(stdio(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'no_such_tool_wave18', params: {} })), 'unknown');
            assert(unknown.error && unknown.error.code === -32601 && /Method not found/i.test(unknown.error.message)
                && unknown.error.isError === true && unknown.id === 2, 'unknown method: ' + JSON.stringify(unknown).slice(0, 220));

            const hidden = parseStdout(stdio(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'agent_spawn', params: { name: 'x' } }), { VANT_TOOL_TIER: 'core' }), 'hidden');
            assert(hidden.result && hidden.result.error === 'not found' && hidden.result.isError === true && hidden.result.tool === 'agent_spawn',
                'hidden tool: ' + JSON.stringify(hidden).slice(0, 220));

            for (const [label, params, pattern] of [
                ['missing required', {}, /missing required param: name/i],
                ['wrong type', { name: 5 }, /expected string, got number/i],
                ['blank required', { name: '   ' }, /must not be empty/i],
                ['blank list params', null, /params must be an object, got null/i]
            ]) {
                const method = label === 'blank list params' ? 'brain_list' : 'brain_read';
                const r = parseStdout(stdio(JSON.stringify({ jsonrpc: '2.0', id: 6, method, params })), label);
                assert(r.result && r.result.error === 'MCP_INPUT_INVALID' && r.result.isError === true
                    && Array.isArray(r.result.problems) && r.result.problems.some((p) => pattern.test(p)),
                    `${label}: ${JSON.stringify(r).slice(0, 240)}`);
                assert.strictEqual(r.id, 6, `${label}: id lost`);
            }

            const extra = parseStdout(stdio(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'brain_read', params: { name: 'identity.md', extra: 1 } })), 'extra');
            assert(extra.error && extra.error.code === -32000 && extra.error.reason === 'E_TOOL_ARGUMENT_UNKNOWN'
                && extra.error.isError === true && extra.error.data && extra.error.data.status === 400
                && extra.id === 9, 'extra arg: ' + JSON.stringify(extra).slice(0, 240));

            const trailing = parseStdout(stdio('{"method":"brain_list"} garbage'), 'trailing');
            assert(trailing.error && trailing.error.code === -32700 && trailing.error.reason === 'E_TOOL_PAYLOAD_INVALID',
                'trailing: ' + JSON.stringify(trailing).slice(0, 220));
            return 'json/yaml good, 3 invalid requests, malformed/duplicate/trailing, unknown/hidden, 4 param refusals, extra arg, null list params';
        });

        // ---------- M6: stdio stdout framing ----------
        await check('M6 stdio framing: a chatty handler banner goes to stderr, stdout stays one JSON line', async () => {
            const r = stdio(JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'forum_enter', params: {} }));
            const parsed = parseStdout(r, 'forum_enter');
            assert(parsed.result && parsed.result.entered === true, 'forum_enter result: ' + JSON.stringify(parsed).slice(0, 220));
            assert(!/ENTERING GEOMETRIC FORUM SPACE/.test(String(r.stdout || '')), 'banner leaked onto stdout');
            assert(/ENTERING GEOMETRIC FORUM SPACE/.test(String(r.stderr || '')), 'banner was not routed to stderr: ' + String(r.stderr || '').slice(-220));
            return 'banner on stderr; one parseable JSON-RPC line on stdout';
        });

        const reportPath = process.env.WAVE18_MCP_REPORT;
        fs.writeFileSync(reportPath, JSON.stringify({ checks }, null, 2));
        process.exit(0);
    })().catch((e) => {
        const reportPath = process.env.WAVE18_MCP_REPORT;
        if (reportPath) {
            try {
                fs.writeFileSync(reportPath, JSON.stringify({ checks: [{ name: 'child harness', ok: false, detail: String((e && e.stack) || e) }] }, null, 2));
            } catch (_e) { /* parent reports spawn failure */ }
        }
        console.error('wave18 mcp child fatal:', (e && e.stack) || e);
        process.exit(0);
    });
} else {
    // =========================================================================
    // Parent: create a throwaway models tree, run the child inside it, grade.
    // =========================================================================
    (async () => {
        const tmpRoot = path.join(ROOT, 'tmp');
        fs.mkdirSync(tmpRoot, { recursive: true });
        const tree = fs.mkdtempSync(path.join(tmpRoot, 'wave18-mcp-'));
        const reportPath = path.join(tree, 'report.json');
        const brain = 'wave18-mcp-scratch';
        let report = null;
        try {
            fs.mkdirSync(path.join(tree, 'models', 'private', brain), { recursive: true });
            fs.mkdirSync(path.join(tree, 'models', 'public'), { recursive: true });
            const template = path.join(ROOT, 'models', 'public', 'vant');
            if (fs.existsSync(template)) fs.cpSync(template, path.join(tree, 'models', 'public', 'vant'), { recursive: true });
            fs.writeFileSync(path.join(tree, 'models', 'private', brain, 'identity.md'), '# Wave 18 MCP scratch\n');
            fs.writeFileSync(path.join(tree, 'models', 'state.json'), JSON.stringify({ stack: ['vant'], currentBrain: 'vant', mode: 'dual' }));
            fs.symlinkSync(path.join(ROOT, 'lib'), path.join(tree, 'lib'), 'dir');
            const env = {
                ...process.env,
                VANT_BRAIN: brain,
                VANT_ALLOW_SCRATCH_BRAIN: '1',
                VANT_GATE_STRICT: '0',
                VANT_GATE_QUIET: '1',
                VANT_BRAIN_QUIET: '1',
                VANT_AUDIT_QUIET: '1',
                VANT_TOOL_TIER: 'all',
                VANT_MCP_RATE_LIMIT: '0',
                WAVE18_MCP_REPORT: reportPath
            };
            delete env.VANT_MCP_REQUIRE_KEY;
            delete env.VANT_AUTH_KEY;
            delete env.VANT_MCP_API_KEY;
            delete env.VANT_API_KEY;
            delete env.VANT_SWEEP_INJECT_THROW;
            await spawnCollect(process.execPath, [__filename, '--child'], {
                cwd: tree, env, timeoutMs: 120000, label: 'wave18-mcp-child'
            });
            assert(fs.existsSync(reportPath), 'child wrote no report');
            report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
        } catch (e) {
            report = { checks: [{ name: 'child run', ok: false, detail: String((e && e.message) || e).slice(0, 1800) }] };
        } finally {
            try { fs.rmSync(tree, { recursive: true, force: true }); } catch (_e) { /* ignore */ }
        }

        let passed = 0;
        let failed = 0;
        console.log('\n=== T1230-VANT-EBKTS wave v18 MCP surface pins ===\n');
        for (const c of report.checks) {
            if (c.ok) {
                passed++;
                console.log('  ✓ ' + c.name);
                if (c.detail) console.log('      ' + c.detail);
            } else {
                failed++;
                console.log('  ✗ ' + c.name + ': ' + c.detail);
            }
        }
        console.log(`\n=== wave v18 MCP surface: ${passed} passed, ${failed} failed ===\n`);
        process.exit(failed > 0 ? 1 : 0);
    })();
}
