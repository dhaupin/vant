#!/usr/bin/env node
/**
 * Vant Changelog
 * Generate session changelog from git history
 * 
 * Usage: vant changelog
 *        vant changelog --since v0.7.0
 *        vant changelog --format=short
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const DEFAULT_LIMIT = 20;

/**
 * Get git log since tag
 */
function getLog(since = null, limit = DEFAULT_LIMIT) {
    const args = ['log', '--pretty=format:%H---%s---%an---%aI', '-n', limit];
    if (since) {
        args.push(since + '..HEAD');
    }
    
    try {
        const log = spawnSync('git', args, { encoding: 'utf8' }).stdout;
        return log.trim().split('\n').filter(l => l);
    } catch (e) {
        return [];
    }
}

/**
 * Parse log entry
 */
function parseEntry(line) {
    const [hash, subject, author, date] = line.split('---');
    return { hash, subject, author, date };
}

/**
 * Generate markdown changelog
 */
function generateMarkdown(entries, since = null) {
    let md = '# Vant Changelog\n\n';
    
    if (since) {
        md += `Since: ${since}\n\n`;
    }
    
    md += '## Changes\n\n';
    
    if (entries.length === 0) {
        md += 'No changes found.\n';
        return md;
    }
    
    entries.forEach(e => {
        md += `- \`${e.hash}\` ${e.subject} (${e.date.split(' ')[0]})\n`;
    });
    
    return md;
}

/**
 * Generate short format
 */
function generateShort(entries) {
    if (entries.length === 0) return 'No changes found.';
    
    return entries.map(e => `${e.hash} ${e.subject}`).join('\n');
}

/**
 * Get all tags
 */
function getTags() {
    try {
        const tags = execSync('tag -l', { encoding: 'utf8' });
        return tags.trim().split('\n').filter(t => t);
    } catch (e) {
        return [];
    }
}

/**
 * Main
 */
function usageError(message) {
    if (message) console.error(message);
    console.error('Usage: vant changelog [--since <ref>] [--format markdown|short] [--limit <n>]');
    process.exit(2);
}

function main() {
    // slice(2), not slice(3): the dispatcher spawns [script, ...argv.slice(3)],
    // so a child's FIRST user argument is argv[2]. slice(3) dropped it —
    // `vant changelog --since X` silently rendered the unfiltered log (the
    // same shape fixed in bin/watch.js and bin/summary.js, pass 93).
    const args = process.argv.slice(2);
    if (args.includes('-h') || args.includes('--help')) {
        console.log(`
Vant Changelog - generate a changelog from git history

Usage:
  vant changelog [options]

Options:
  --since <ref>      Only commits after <ref> (for example v0.7.0)
  --format <mode>    markdown (default) or short
  --limit <n>        Maximum commits, 1-100 (default: 20)
  -h, --help         Show this help
`);
        process.exit(0);
    }
    let since = null;
    let format = 'markdown';
    let limit = DEFAULT_LIMIT;
    
    // Parse the WHOLE argv before running git. Missing values, unknown flags
    // and invalid option values are usage refusals (exit 2), never defaults.
    const takeValue = (name, arg, i) => {
        if (arg === name) {
            const next = args[i + 1];
            if (next === undefined || next === '' || String(next).startsWith('--')) {
                usageError(name + ' needs a value');
            }
            return { value: String(next), nextIndex: i + 1 };
        }
        return { value: arg.slice(name.length + 1), nextIndex: i };
    };
    for (let i = 0; i < args.length; i++) {
        const arg = String(args[i]);
        if (arg === '--since' || arg.startsWith('--since=')) {
            const { value, nextIndex } = takeValue('--since', arg, i);
            i = nextIndex;
            if (value.length === 0 || value.length > 20 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
                usageError('Invalid --since value: ' + JSON.stringify(value) + ' (a ref of 1-20 letters, digits, ., _ or -)');
            }
            since = value;
        } else if (arg === '--format' || arg.startsWith('--format=')) {
            const { value, nextIndex } = takeValue('--format', arg, i);
            i = nextIndex;
            if (value !== 'markdown' && value !== 'short') {
                usageError('Invalid --format value: ' + JSON.stringify(value) + ' (use markdown or short)');
            }
            format = value;
        } else if (arg === '--limit' || arg.startsWith('--limit=')) {
            const { value, nextIndex } = takeValue('--limit', arg, i);
            i = nextIndex;
            if (!/^[0-9]+$/.test(String(value))) {
                usageError('Invalid --limit value: ' + JSON.stringify(value) + ' (a whole number from 1 to 100)');
            }
            const n = Number(value);
            if (!Number.isSafeInteger(n) || n < 1 || n > 100) {
                usageError('Invalid --limit value: ' + JSON.stringify(value) + ' (a whole number from 1 to 100)');
            }
            limit = n;
        } else if (arg.startsWith('-')) {
            usageError('Unknown option: ' + arg);
        }
        // Plain extra words are ignored: changelog has no verb table (the
        // refusal census pins this positional-first contract).
    }
    
    const entries = getLog(since, limit).map(parseEntry);
    
    if (format === 'short') {
        console.log(generateShort(entries));
    } else {
        console.log(generateMarkdown(entries, since));
    }
}

main();