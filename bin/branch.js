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

const args = process.argv.slice(2);
const action = args[0];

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
        switch (action) {
            case 'list':
            case 'ls':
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
                if (!createName) {
                    console.error('Usage: vant git-branch create <name>');
                    process.exit(2);
                }
                if (!isValidRefName(createName)) {
                    console.error('Invalid branch name: ' + createName);
                    process.exit(2);
                }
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
                if (!switchName) {
                    console.error('Usage: vant git-branch switch <name>');
                    process.exit(2);
                }
                if (!isValidRefName(switchName)) {
                    console.error('Invalid branch name: ' + switchName);
                    process.exit(2);
                }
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
                if (!deleteName) {
                    console.error('Usage: vant git-branch delete <name>');
                    process.exit(2);
                }
                if (!isValidRefName(deleteName)) {
                    console.error('Invalid branch name: ' + deleteName);
                    process.exit(2);
                }
                console.log('Deleting branch:', deleteName);
                try {
                    execFileSync('git', ['branch', '-D', deleteName], { encoding: 'utf8' });
                    console.log('✅ Branch deleted');
                } catch(e) {
                    console.log('Error deleting branch');
                }
                break;
                
            default:
                console.error('Unknown action:', action);   // (vant#825) a refusal belongs on stderr, not in the caller's pipe
                console.error('Run: vant git-branch --help');
                process.exit(2);
        }
    } catch(e) {
        console.error('Error:', e.message);
        process.exit(1);
    }
}

main();
