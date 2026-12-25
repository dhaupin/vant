#!/usr/bin/env node
const vaf = require("../lib/vaf");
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
    const args = ['log', '--pretty=format:%H---%s---%an---%aI', '-n', Math.min(Math.max(parseInt(limit) || DEFAULT_LIMIT, 1), 100)];
    if (since) {
        vaf.check(since, {type: 'string', name: 'since', maxLength: 20});
        if (/[^a-zA-Z0-9._-]/.test(since)) throw new Error('Invalid since'); args.push(since + '..HEAD');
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
    
    // Parse args
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--since' && args[i + 1]) {
            since = args[i + 1];
            i++;
        } else if (args[i] === '--format' && args[i + 1]) {
            format = args[i + 1];
            i++;
        } else if (args[i] === '--limit' && args[i + 1]) {
            limit = parseInt(args[i + 1]);
            i++;
        } else if (args[i].startsWith('--since=')) {
            since = args[i].split('=')[1];
        } else if (args[i].startsWith('--format=')) {
            format = args[i].split('=')[1];
        }
    }
    
    const entries = getLog(since, limit).map(parseEntry);
    
    if (format === 'short') {
        console.log(generateShort(entries));
    } else {
        console.log(generateMarkdown(entries, since));
    }
}

main();