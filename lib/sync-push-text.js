'use strict';

/**
 * One source of truth for the `vant sync --push` precondition.
 *
 * Both the `vant init` cheat sheet and `vant sync --help` print this exact
 * sentence. tests/sync-push-precondition.test.js pins that the two outputs
 * still agree.
 */
const SYNC_PUSH_PRECONDITION = 'First make a git checkout with a remote: run `git init` and add a remote.';

function syncCheatSheetLines() {
    return [
        '  3. SLEEP  ' + SYNC_PUSH_PRECONDITION,
        '            Then: vant sync --push "message"   # commit + push the brain',
    ];
}

function syncHelpLines() {
    return [
        '  Before --push:',
        '    ' + SYNC_PUSH_PRECONDITION,
    ];
}

module.exports = { SYNC_PUSH_PRECONDITION, syncCheatSheetLines, syncHelpLines };
