'use strict';

/**
 * The ACTIVE brain's directory, resolved the same way the libs resolve it
 * (VANT_BRAIN > models/state.json currentBrain > 'vant').
 *
 * Suites used to hardcode `models/private/vant`, which made the wall honest
 * only on a tree whose active brain happens to be `vant`: any operator using
 * the multi-brain feature (or a second brain) saw 16 suites fail while the
 * libs under test wrote to a different directory. Resolve, never assume.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function activeBrainName() {
    if (process.env.VANT_BRAIN) return process.env.VANT_BRAIN;
    try {
        const state = JSON.parse(fs.readFileSync(path.join(ROOT, 'models', 'state.json'), 'utf8'));
        if (state && typeof state.currentBrain === 'string' && state.currentBrain) return state.currentBrain;
    } catch (_e) { /* no stack: the historical single-brain default */ }
    return 'vant';
}

function brainPath(...parts) {
    return path.join(ROOT, 'models', 'private', activeBrainName(), ...parts);
}

module.exports = { ROOT, activeBrainName, brainPath };
