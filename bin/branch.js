#!/usr/bin/env node
/**
 * Vant Branch - Branch operations
 * 
 * Usage:
 *   vant branch list                # List branches
 *   vant branch create <name>      # Create branch
 *   vant branch switch <name>      # Switch branch
 *   vant branch delete <name>      # Delete branch
 */

const args = process.argv.slice(2);
const action = args[0];

// Show help
if (args.includes('--help') || args.includes('-h') || !action) {
    console.log(`
Vant Branch - Branch operations

USAGE:
  vant branch list                  # List branches
  vant branch create <name>        # Create branch
  vant branch switch <name>       # Switch branch
  vant branch delete <name>       # Delete branch

EXAMPLES:
  vant branch list
  vant branch create feature-1
  vant branch switch feature-1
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
                    console.error('Usage: vant branch create <name>');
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
                    console.error('Usage: vant branch switch <name>');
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
                    console.error('Usage: vant branch delete <name>');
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
                console.error('Run: vant branch --help');
                process.exit(2);
        }
    } catch(e) {
        console.error('Error:', e.message);
        process.exit(1);
    }
}

main();
