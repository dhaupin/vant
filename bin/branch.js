#!/usr/bin/env node
/**
 * Vant Branch - Branch operations
 * 
 * Usage:
 *   vant git-branch list                # List branches
 *   vant git-branch create <name>      # Create branch
 *   vant git-branch switch <name>      # Switch branch
 *   vant git-branch delete <name>      # Delete branch
 *
 * `vant branch` is the brain branch manager (bin/branch-manager.js).
 */

const { rejectUnknownFlags, refuseUsage } = require('../lib/cli-args');
const args = process.argv.slice(2);
const action = args[0];
const USAGE = 'Usage: vant git-branch <list|create <name>|switch <name>|delete <name>>';
const HINT = 'Run `vant git-branch --help` for usage.';

// Show help
if (args.includes('--help') || args.includes('-h') || !action) {
    console.log(`
Vant Git Branch - repo branch operations

USAGE:
  vant git-branch list                  # List branches
  vant git-branch create <name>        # Create branch
  vant git-branch switch <name>         # Switch branch
  vant git-branch delete <name>         # Delete branch

EXAMPLES:
  vant git-branch list
  vant git-branch create feature-1
  vant git-branch switch feature-1
`);
    process.exit(0);
}

const { execSync, execFileSync } = require('child_process');

/** Git ref-name hygiene: refs are interpolated into shell strings below, so
 * restrict to characters git itself allows in branch names. Blocks injection
 * (`name; rm -rf /`) and option-like values (`--all`, `-D something`). */
function isValidRefName(name) {
    return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,100}$/.test(name)
        && !name.startsWith('-') && !name.includes('..');
}

function main() {
    try {
        rejectUnknownFlags(args, [], USAGE, HINT, 'Unknown action');
        switch (action) {
            case 'list':
            case 'ls':
                if (args.length > 1) refuseUsage('Unexpected argument: ' + args[1], 'Usage: vant git-branch list', HINT);
                console.log('Branches:');
                try {
                    const branches = execFileSync('git', ['branch', '--list'], { encoding: 'utf8' });
                    console.log(branches);
                } catch(e) {
                    console.log('  main (default)');
                }
                break;
                
            case 'create':
                const createName = args[1];
                if (!createName) refuseUsage('Missing branch name.', 'Usage: vant git-branch create <name>', HINT);
                if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant git-branch create <name>', HINT);
                if (!isValidRefName(createName)) refuseUsage('Invalid branch name: ' + createName, 'Usage: vant git-branch create <name>', HINT);
                console.log('Creating branch:', createName);
                try {
                    // (pass 246, issue #200) argv-routed even though the
                    // isValidRefName gate blocks shell metachars — the
                    // interpolated-string style must not survive anywhere.
                    execFileSync('git', ['checkout', '-b', createName], { encoding: 'utf8' });
                    console.log('✅ Branch created');
                } catch(e) {
                    console.log('Branch may already exist');
                }
                break;
                
            case 'switch':
            case 'checkout':
                const switchName = args[1];
                if (!switchName) refuseUsage('Missing branch name.', 'Usage: vant git-branch switch <name>', HINT);
                if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant git-branch switch <name>', HINT);
                if (!isValidRefName(switchName)) refuseUsage('Invalid branch name: ' + switchName, 'Usage: vant git-branch switch <name>', HINT);
                console.log('Switching to branch:', switchName);
                try {
                    execFileSync('git', ['checkout', switchName], { encoding: 'utf8' });
                    console.log('✅ Switched');
                } catch(e) {
                    console.log('Error switching branch');
                }
                break;
                
            case 'delete':
            case 'del':
                const deleteName = args[1];
                if (!deleteName) refuseUsage('Missing branch name.', 'Usage: vant git-branch delete <name>', HINT);
                if (args.length > 2) refuseUsage('Unexpected argument: ' + args[2], 'Usage: vant git-branch delete <name>', HINT);
                if (!isValidRefName(deleteName)) refuseUsage('Invalid branch name: ' + deleteName, 'Usage: vant git-branch delete <name>', HINT);
                console.log('Deleting branch:', deleteName);
                try {
                    execFileSync('git', ['branch', '-D', deleteName], { encoding: 'utf8' });
                    console.log('✅ Branch deleted');
                } catch(e) {
                    console.log('Error deleting branch');
                }
                break;
                
            default:
                refuseUsage('Unknown action: ' + action, USAGE, HINT);
        }
    } catch(e) {
        console.error('Error:', e.message);
        process.exit(1);
    }
}

main();
