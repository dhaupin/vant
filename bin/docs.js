#!/usr/bin/env node
const vaf = require("../lib/vaf");
/**
 * docs.js - Docs management
 * 
 * Usage:
 *   vant docs build    - Stamp package version into docs frontmatter
 *   vant docs serve    - Serve docs locally (needs docsify installed)
 */

const { execSync } = require('child_process');
const path = require('path');

const args = process.argv.slice(2);
// (pass 92) -h/--help documents the subcommands instead of falling into the
// switch as an unknown command and exiting 1.
if (args[0] === '-h' || args[0] === '--help' || args[0] === 'help') {
    console.log('Usage: vant docs [build|serve]');
    console.log('');
    console.log('  build   Stamp the package version into the frontmatter of 8 core docs pages (default)');
    console.log('  serve   Serve docs locally with docsify (must be installed)');
    console.log('');
    console.log('The docs site builds in CI; build here runs vant docs-build.');
    process.exit(0);
}
const command = args[0] || 'build';

switch (command) {
  case 'build':
    console.log('Stamping docs version...');
    execSync('node bin/docs-build.js', { cwd: path.join(__dirname, '..') });
    console.log('Docs version stamped.');
    break;
    
  case 'serve':
    console.log('Serving docs at http://localhost:3000');
    console.log('(Install docsify globally: npm i -g docsify)');
    execSync('docsify serve docs', { cwd: path.join(__dirname, '..') });
    break;
    
  default:
    console.log('Usage: vant docs [build|serve]');
    console.log('  build   Stamp the package version into the frontmatter of 8 core docs pages (default)');
    console.log('  serve   Serve docs locally with docsify (must be installed)');
    process.exit(2);
}
