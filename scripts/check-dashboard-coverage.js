#!/usr/bin/env node
/**
 * Dashboard tool coverage gate (PRD §12.2 / C6).
 *
 * Every tool registered in lib/mcp.js must have exactly one classification in
 * labs/dashboard-coverage.json:
 *   guided        - a dedicated dashboard page renders the tool's data/actions
 *   explorer-only - intentionally available through /tools only
 *   cli-only      - intentionally not exposed by the dashboard; reason names
 *                   the CLI command and owner decision
 *
 * The check reads the live registry, validates the map shape, and fails when a
 * tool is missing, unknown, has an invalid class, or a guided entry lacks its
 * module/page. Guided entries must also name a real dashboard module, match
 * its registry route, and be referenced by that module source. It also checks
 * the optional summary counts when present.
 *
 * Usage:
 *   node scripts/check-dashboard-coverage.js
 *   node scripts/check-dashboard-coverage.js --map path/to/map.json
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_MAP = path.join(ROOT, 'labs', 'dashboard-coverage.json');
const MODULES_DIR = path.join(ROOT, 'web', 'dashboard', 'src', 'modules');
const REGISTRY_FILE = path.join(ROOT, 'web', 'dashboard', 'src', 'frame', 'registry.ts');
const VALID_CLASSES = ['guided', 'explorer-only', 'cli-only'];

function loadCatalog() {
    process.env.VANT_GATE_QUIET = process.env.VANT_GATE_QUIET || '1';
    // (T1205-VANT-Z1KKV) Static catalog read, not a runtime sandbox: keep
    // default-deny state hydration from refusing the tool registry scan.
    if (process.env.VANT_GATE_STRICT === undefined) process.env.VANT_GATE_STRICT = '0';
    const mcp = require(path.join(ROOT, 'lib', 'mcp.js'));
    let tools;
    if (typeof mcp.listTools === 'function') {
        tools = mcp.listTools().map((tool) => tool && tool.name);
    } else if (mcp.methods && typeof mcp.methods.keys === 'function') {
        tools = [...mcp.methods.keys()];
    } else {
        throw new Error('lib/mcp.js exposes neither listTools() nor methods');
    }
    const names = [...new Set(tools.filter((name) => typeof name === 'string' && name.length > 0))].sort();
    if (names.length === 0) throw new Error('lib/mcp.js returned an empty tool catalog');
    return names;
}

function loadMap(mapPath) {
    const raw = fs.readFileSync(mapPath, 'utf8');
    return JSON.parse(raw);
}

function loadRegistryRoutes() {
    const source = fs.readFileSync(REGISTRY_FILE, 'utf8');
    const routes = new Map();
    const matcher = /\bid:\s*"([^"]+)"[\s\S]*?\broute:\s*"([^"]+)"/g;
    let match;
    while ((match = matcher.exec(source)) !== null) routes.set(match[1], match[2]);
    return routes;
}

function readModuleSource(moduleName) {
    const dir = path.join(MODULES_DIR, moduleName);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return null;
    const files = [];
    const walk = (current) => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const target = path.join(current, entry.name);
            if (entry.isDirectory()) walk(target);
            else if (/\.(tsx?|jsx?)$/.test(entry.name)) files.push(target);
        }
    };
    walk(dir);
    return files.sort().map((file) => fs.readFileSync(file, 'utf8')).join('\n');
}

function guidedContext() {
    let routes = new Map();
    let registryError = null;
    try {
        routes = loadRegistryRoutes();
    } catch (err) {
        registryError = err;
    }
    const sources = new Map();
    return {
        routes,
        registryError,
        sourceFor(moduleName) {
            if (!sources.has(moduleName)) sources.set(moduleName, readModuleSource(moduleName));
            return sources.get(moduleName);
        },
    };
}

function validateCoverage(map, tools) {
    const context = guidedContext();
    const errors = [];
    const toolSet = new Set(tools);
    if (!map || typeof map !== 'object' || Array.isArray(map)) {
        return { errors: ['coverage map must be a JSON object'], counts: { guided: 0, 'explorer-only': 0, 'cli-only': 0 } };
    }
    if (map.schema !== 1) errors.push(`schema must be 1 (got ${JSON.stringify(map.schema)})`);
    const classifications = map.classifications;
    if (!classifications || typeof classifications !== 'object' || Array.isArray(classifications)) {
        errors.push('classifications must be an object keyed by tool name');
        return { errors, counts: { guided: 0, 'explorer-only': 0, 'cli-only': 0 } };
    }

    const counts = { guided: 0, 'explorer-only': 0, 'cli-only': 0 };
    if (context.registryError) {
        errors.push(`cannot read dashboard module registry: ${context.registryError.message}`);
    }
    for (const [name, entry] of Object.entries(classifications)) {
        if (!toolSet.has(name)) errors.push(`unknown tool: ${name}`);
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            errors.push(`${name}: entry must be an object`);
            continue;
        }
        if (!VALID_CLASSES.includes(entry.class)) {
            errors.push(`${name}: invalid class ${JSON.stringify(entry.class)} (expected guided, explorer-only, or cli-only)`);
        } else {
            counts[entry.class] += 1;
        }
        if (typeof entry.reason !== 'string' || entry.reason.trim().length === 0) {
            errors.push(`${name}: missing one-line reason`);
        } else if (/[\r\n]/.test(entry.reason)) {
            errors.push(`${name}: reason must be one line`);
        }
        if (entry.class === 'guided') {
            if (typeof entry.module !== 'string' || entry.module.trim().length === 0) {
                errors.push(`${name}: guided entry missing module`);
            }
            if (typeof entry.page !== 'string' || !entry.page.startsWith('/')) {
                errors.push(`${name}: guided entry missing page`);
            }
            if (
                typeof entry.module === 'string' && entry.module.trim().length > 0 &&
                typeof entry.page === 'string' && entry.page.startsWith('/') &&
                !context.registryError
            ) {
                if (!context.routes.has(entry.module)) {
                    errors.push(`${name}: unknown module ${JSON.stringify(entry.module)}`);
                } else if (context.routes.get(entry.module) !== entry.page) {
                    errors.push(
                        `${name}: page ${JSON.stringify(entry.page)} does not match registry route ` +
                        `${JSON.stringify(context.routes.get(entry.module))} for module ${JSON.stringify(entry.module)}`
                    );
                }
                const source = context.sourceFor(entry.module);
                if (source === null) {
                    errors.push(`${name}: module ${JSON.stringify(entry.module)} has no source under web/dashboard/src/modules`);
                } else if (!source.includes(name)) {
                    errors.push(`${name}: module ${JSON.stringify(entry.module)} does not reference ${JSON.stringify(name)}`);
                }
            }
        }
    }

    const missing = tools.filter((name) => !Object.prototype.hasOwnProperty.call(classifications, name));
    if (missing.length > 0) {
        errors.push(`missing classification for ${missing.length} tool(s): ${missing.join(', ')}`);
    }

    if (map.counts && typeof map.counts === 'object' && !Array.isArray(map.counts)) {
        for (const key of VALID_CLASSES) {
            if (map.counts[key] !== counts[key]) {
                errors.push(`counts.${key} is ${JSON.stringify(map.counts[key])} but map has ${counts[key]}`);
            }
        }
    }

    return { errors, counts, missing };
}

function main(argv) {
    let mapPath = DEFAULT_MAP;
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') {
            console.log('Usage: node scripts/check-dashboard-coverage.js [--map <path>]');
            return 0;
        }
        if (arg === '--map') {
            const next = argv[i + 1];
            if (!next) {
                console.error('DASHBOARD COVERAGE: FAIL (--map needs a path)');
                return 1;
            }
            mapPath = path.resolve(process.cwd(), next);
            i += 1;
            continue;
        }
        console.error(`DASHBOARD COVERAGE: FAIL (unknown argument ${arg})`);
        return 1;
    }

    let tools;
    let map;
    try {
        tools = loadCatalog();
    } catch (err) {
        console.error(`DASHBOARD COVERAGE: FAIL (cannot read lib/mcp.js catalog: ${err.message})`);
        return 1;
    }
    try {
        map = loadMap(mapPath);
    } catch (err) {
        console.error(`DASHBOARD COVERAGE: FAIL (cannot read ${path.relative(ROOT, mapPath) || mapPath}: ${err.message})`);
        return 1;
    }

    const result = validateCoverage(map, tools);
    if (result.errors.length > 0) {
        console.error(`DASHBOARD COVERAGE: FAIL (${result.errors.length} problem${result.errors.length === 1 ? '' : 's'})`);
        for (const error of result.errors) console.error('  - ' + error);
        return 1;
    }

    console.log(
        `DASHBOARD COVERAGE: PASS (${tools.length} tools: ${result.counts.guided} guided, ` +
        `${result.counts['explorer-only']} explorer-only, ${result.counts['cli-only']} cli-only)`
    );
    return 0;
}

if (require.main === module) {
    process.exit(main(process.argv.slice(2)));
}

module.exports = { DEFAULT_MAP, VALID_CLASSES, loadCatalog, loadMap, validateCoverage, main };
