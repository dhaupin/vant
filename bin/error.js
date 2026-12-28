#!/usr/bin/env node
/**
 * Vant Error CLI
 * Error handling utilities
 * 
 * Usage:
 *   vant error list                 # List error types
 *   vant error code <code>         # Get error info
 *   vant error explain <code>      # Explain an error code
 *   vant error stats                # Show error stats
 *   vant error recent               # Show recent errors
 */

const args = process.argv.slice(2);
const subcmd = args[0] || 'list';

if (subcmd === '-h' || subcmd === '--help') {
    console.log(`
Vant Error CLI - Error handling

Usage:
  vant error list                   List error types
  vant error code <code>           Get error info
  vant error explain <code>        Explain an error code
  vant error stats                  Show error stats
  vant error recent                 Show recent errors
`);
    process.exit(0);
}

function run() {
    const error = require('../lib/error');
    
    if (subcmd === 'list' || subcmd === 'ls' || subcmd === 'all') {
        console.log('Error Codes:');
        const codes = error.CODES;
        Object.entries(codes).forEach(([name, code]) => {
            console.log(`  ${name}: ${code}`);
        });
    } else if (subcmd === 'code' || subcmd === 'info') {
        const code = args[1];
        if (!code) {
            console.error('Usage: vant error code <code>');
            process.exit(2);
        }
        const knownCode = Object.prototype.hasOwnProperty.call(error.CODES, code) ? error.CODES[code] : undefined;
        console.log('Error info:', knownCode || 'Unknown code');
    } else if (subcmd === 'stats') {
        const stats = error.getStats();
        console.log(JSON.stringify(stats, null, 2));
    } else if (subcmd === 'recent') {
        const recent = error.getRecent(10);
        console.log('Recent errors:', recent);
    } else if (subcmd === 'explain' || subcmd === 'describe') {
        const code = args[1];
        if (!code) {
            console.error('Usage: vant error explain <code>');
            process.exit(2);
        }
        const codeVal = Object.prototype.hasOwnProperty.call(error.CODES, code) ? error.CODES[code] : undefined;
        console.log(`Error ${code}: ${codeVal || 'Unknown'} - ${getErrorDescription(code, error)}`);
    } else {
        console.log('Usage: vant error <list|code|explain|stats|recent>');
        process.exit(2);
    }
}

function getErrorDescription(code, error) {
    const descriptions = {
        NOT_FOUND: 'Resource not found',
        STORAGE_NOT_FOUND: 'Storage location not found',
        NETWORK_ERROR: 'Network operation failed',
        AUTH_FAILED: 'Authentication failed',
        PERMISSION_DENIED: 'Permission denied',
        VALIDATION_ERROR: 'Input validation failed',
        RATE_LIMITED: 'Rate limit exceeded',
        TIMEOUT: 'Operation timed out'
    };
    if (Object.prototype.hasOwnProperty.call(descriptions, code)) return descriptions[code];
    const door = error && error.DOOR_MESSAGES;
    if (door && Object.prototype.hasOwnProperty.call(door, code)) return door[code];
    return 'No description available';
}

run();
