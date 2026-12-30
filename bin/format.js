#!/usr/bin/env node
/**
 * Vant Format CLI
 * Format detection and conversion
 *
 * Usage:
 *   vant format detect <string>     # Detect format
 *   vant format parse <string>      # Parse string to object
 *   vant format serialize <obj>     # Serialize object to string
 *   vant format detect-path <file>  # Detect format from file path
 *   vant format pipeline <file>     # Full pipeline (detect, parse, serialize)
 */

const fs = require('fs');
const format = require('../lib/format');

const args = process.argv.slice(2);
const subcmd = args[0] || 'help';
const USAGE = `
Vant Format CLI - Format detection and conversion

Usage:
  vant format detect <string>      Detect format (json, yaml, markdown, text)
  vant format parse <string>       Parse string to object
  vant format serialize <obj>      Serialize JSON object to string
  vant format detect-path <file>   Detect format from file extension
  vant format pipeline <file>      Full pipeline (detect, parse, serialize)
`;

function usage(message, line) {
    if (message) console.error(message);
    console.error(line || 'Usage: vant format <detect|parse|serialize|detect-path|pipeline> ...');
    process.exit(2);
}

if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help'
    || args.includes('-h') || args.includes('--help')) {
    console.log(USAGE);
    process.exit(0);
}

function textArg(rest, line) {
    let literal = false;
    const words = [];
    for (const token of rest) {
        if (!literal && token === '--') { literal = true; continue; }
        if (!literal && String(token).startsWith('-')) usage('Unknown option: ' + token, line);
        words.push(String(token));
    }
    const text = words.join(' ');
    if (!text.trim()) usage(null, line);
    return text;
}

function fileArg(rest, line) {
    let literal = false;
    const pos = [];
    for (const token of rest) {
        if (!literal && token === '--') { literal = true; continue; }
        if (!literal && String(token).startsWith('-')) usage('Unknown option: ' + token, line);
        pos.push(String(token));
    }
    if (pos.length === 0) usage(null, line);
    if (pos.length > 1) usage('Unexpected argument: ' + pos[1], line);
    if (!pos[0].trim()) usage(null, line);
    return pos[0];
}

function run() {
    if (subcmd === 'detect') {
        const line = 'Usage: vant format detect <string>';
        const str = textArg(args.slice(1), line);
        console.log('Detected:', format.detect(str));
    } else if (subcmd === 'parse') {
        const line = 'Usage: vant format parse <string>';
        const str = textArg(args.slice(1), line);
        console.log(JSON.stringify(format.parse(str), null, 2));
    } else if (subcmd === 'serialize') {
        const line = 'Usage: vant format serialize <obj>';
        const str = textArg(args.slice(1), line);
        let obj;
        try {
            obj = JSON.parse(str);
        } catch (e) {
            usage('Invalid JSON: ' + ((e && e.message) || String(e)), line);
        }
        console.log(format.serialize(obj));
    } else if (subcmd === 'detect-path') {
        const line = 'Usage: vant format detect-path <file>';
        const file = fileArg(args.slice(1), line);
        console.log('Detected:', format.detectFromPath(file));
    } else if (subcmd === 'pipeline') {
        const line = 'Usage: vant format pipeline <file>';
        const file = fileArg(args.slice(1), line);
        let content;
        try {
            content = fs.readFileSync(file, 'utf8');
        } catch (e) {
            console.error('Could not read file ' + JSON.stringify(file) + ': ' + ((e && e.message) || String(e)));
            console.error('Check the path and try again.');
            process.exit(1);
        }
        console.log(JSON.stringify(format.prepare(content), null, 2));
    } else {
        usage('Unknown subcommand: ' + subcmd + ' (try: detect, parse, serialize, detect-path, pipeline)',
            'Usage: vant format <detect|parse|serialize|detect-path|pipeline> ...');
    }
}

try {
    run();
} catch (e) {
    console.error('format: ' + ((e && e.message) || String(e)));
    process.exit(1);
}
