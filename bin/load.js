/**
 * Vant Loader (Node.js)
 * Load brain (default: models/private - agent's brain)
 * 
 * Usage: vant load [name] [-h|--help]
 *
 * Loads .yaml, .yml, .json, .md, and .txt brain files. With no name,
 * uses CONFIG MODEL_PATH or the active brain's private path. A name loads
 * models/<name> (for example public or private).
 */

// -h/--help: show help and exit
const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help') || args[0] === 'help') {
    console.log('Usage: vant load [name] [-h|--help]');
    console.log('');
    console.log('  Loads immediate brain files (.md, .json, .yaml, .yml, .txt) from the target directory.');
    console.log('  Only the top level is mapped: each file becomes one top-level key = its basename');
    console.log('  without extension. .md/.txt values are strings; .json/.yaml/.yml values are parsed');
    console.log('  and kept whole under that key, so nested keys stay nested (not flattened).');
    console.log('  Subdirectories are ignored (no recursion). Files sharing a basename overwrite that key.');
    console.log('  No name loads the active brain (or CONFIG MODEL_PATH).');
    console.log('  Pass a name such as public or private to load models/<name>.');
    console.log('');
    console.log('  -h, --help     Show this help');
    process.exit(0);
}
const badLoadFlag = args.find((a) => String(a).startsWith('-'));
if (badLoadFlag) {
    console.error('Unknown option: ' + badLoadFlag);
    console.error('Usage: vant load [name] [-h|--help]');
    console.error('Run `vant load --help` for usage.');
    process.exit(2);
}
if (args.length > 1) {
    console.error('Unexpected argument: ' + args[1]);
    console.error('Usage: vant load [name] [-h|--help]');
    console.error('Run `vant load --help` for usage.');
    process.exit(2);
}

const vaf = require("../lib/vaf");
const format = require("../lib/format");
const fs = require('fs');

// Lazy-load sandbox
let _sandbox = null;
function _getSandbox() {
    if (!_sandbox) { try { _sandbox = require("../lib/sandbox"); } catch (e) {} }
    return _sandbox;
}
// A fresh sandbox is allow-with-warning and an explicitly locked-down one
// is enforced - the same policy lib/gate.js applies to every lib write. The
// old inline probe read the STATIC verdict (canWrite is false by default),
// so every write CLI crashed with an uncaught "Write required" on a default
// install (bin/succession.js and bin/snapshot.js already special-cased it).
function _checkRead() { require('../lib/gate').requireCapability('canRead', { scope: 'load-cli' }); }
const path = require('path');

const MODELS_DIR = 'models';

/**
 * Load configuration (format.js - supports ini/yaml/json/md)
 */
async function loadConfig() {
    // Try multiple config filenames with format.js auto-detect
    const configFiles = ['config.yaml', 'config.yml', 'config.json', 'config.ini'];
    
    for (const configFile of configFiles) {
        if (fs.existsSync(configFile)) {
            try {
                const result = await format.loadFile(configFile);
                if (result.data) {
                    console.log(`✅ Loaded config: ${configFile}`);
                    return result.data;
                }
            } catch (e) {
                // Continue to next format
            }
        }
    }
    
    console.warn('⚠ No config file found, using defaults');
    // (pass 74, multibrain census) Default to the ACTIVE brain when the
    // brain module is reachable, not a flat models/private scan.
    let defaultPath = 'models/private';
    try { defaultPath = require('../lib/brain').getBrainPath(); } catch (e) { /* flat fallback */ }
    return { VANT_VERSION: 'unknown', MODEL_PATH: defaultPath };
}

/**
 * Determine which model to load (async - loads config)
 * Priority: config MODEL_PATH > argument > default (private - agent's brain)
 */
async function getModelPath(args) {
    if (args[2]) vaf.check(args[2], {type: "string", name: "version", maxLength: 20});
    const config = await loadConfig();  // async
    // Default to the ACTIVE brain (pass 74); config MODEL_PATH still wins
    let modelPath = config.MODEL_PATH || (() => { try { return require('../lib/brain').getBrainPath(); } catch (e) { return 'models/private'; } })();
    
    // SECURITY: Validate MODEL_PATH (block path traversal)
    if (modelPath.startsWith('/') || modelPath.includes('..')) {
        console.error(`⚠ Invalid MODEL_PATH: ${modelPath}`);
        modelPath = 'models/private';
    }
    
    if (args[2]) {
        // (R-6/O-9) arg becomes a path segment — charset-validate it
        // (vaf.check alone allows 'sub/dir'; segment must be a single name)
        const name = args[2];
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) || name.includes('..')) {
            console.error(`\u26a0 Invalid model name: ${name}`);
            return 'models/private';
        }
        return `models/${name}`;
    }
    return modelPath;
}

/**
 * Load model files - supports .md and .txt for backward compat
 */
function loadModel(modelPath) {
    // SECURITY: Validate path is within allowed directory
    const resolved = path.resolve(modelPath);
    const allowed = path.resolve('models');
    if (!resolved.startsWith(allowed + path.sep) && resolved !== allowed) {
        console.error(`⚠ Path traversal blocked: ${modelPath}`);
        return null;
    }

    if (!fs.existsSync(modelPath)) {
        console.error(`⚠ Model not found: ${modelPath}`);
        return null;
    }

    // (fs→storage migration) brain-file reads go through FileStorage so the
    // sandbox + vaf security chain gates every read. Enumeration stays on fs
    // (documented readdir-withFileTypes exception); content reads are routed.
    const store = new (require('../lib/storage').FileStorage)({ basePath: allowed });

    const files = fs.readdirSync(modelPath).filter(f => {
        const filePath = path.join(modelPath, f);
        const ext = path.extname(f).toLowerCase();
        const isFile = fs.statSync(filePath).isFile();
        return isFile && ['.md', '.txt', '.json', '.yaml', '.yml'].includes(ext);
    });

    const model = Object.create(null);
    files.forEach(file => {
        const filePath = path.join(modelPath, file);
        const content = store.read(path.relative(allowed, path.resolve(filePath)), 'utf8');
        if (content === null) return;
        const ext = path.extname(file).toLowerCase();
        const name = path.basename(file, ext);
        
        if (ext === '.json') {
            try {
                model[name] = JSON.parse(content);
            } catch (e) {
                model[name] = content;
            }
        } else if (ext === '.yaml' || ext === '.yml') {
            try {
                const yaml = require('yaml');
                model[name] = yaml.parse(content);
            } catch (e) {
                model[name] = content;
            }
        } else {
            model[name] = content;
        }
    });

    return model;
}

// Main execution (async)
(async () => {
    _checkRead();
    const modelPath = await getModelPath(process.argv);
    const model = loadModel(modelPath);

    if (model) {
        // (pass 131) Say "Brain", matching the docs and every other
        // surface - `vant load` loads the brain, not a "model".
        console.log(`✅ Brain loaded: ${modelPath}`);
        console.log(`  Files: ${Object.keys(model).join(', ')}`);
        
        if (model.identity || model.identity_md) {
            // An .md identity loads as a string (see the readdir loop above), so `.MODEL`
            // is undefined and the line printed "unknown" for a perfectly good brain.
            // A .json identity may still carry a MODEL field; prefer it, then fall back
            // to the first non-empty line of the markdown.
            const raw = model.identity?.MODEL || model.identity_md?.MODEL
                || (typeof model.identity === 'string' ? model.identity : '')
                || (typeof model.identity_md === 'string' ? model.identity_md : '');
            const label = String(raw).split('\n').map((l) => l.trim())
                .filter((l) => l && !l.startsWith('<!--'))[0];
            console.log(`  Identity: ${label ? label.replace(/^#+\s*/, '').slice(0, 80) : 'unknown'}`);
        }
    } else {
        console.error('❌ Failed to load brain');
        process.exit(1);
    }
})();

module.exports = { loadConfig, getModelPath, loadModel };
