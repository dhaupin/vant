'use strict';

/**
 * Operator capability migration rules (one home for boot + init).
 *
 * Persisted orgchart.operatorCapabilities can come from an older install that
 * did not know about a newer capability. Each rule bumps
 * OPERATOR_CAPABILITY_MIGRATION_VERSION and upgrades only the legacy shape it
 * names; explicit false values always stay false.
 */

const OPERATOR_CAPABILITY_MIGRATION_VERSION = 2;

const MIGRATION_RULES = Object.freeze([
    Object.freeze({
        version: 1,
        id: 'can-delete-from-legacy-write',
        when: (caps) => caps.canWrite === true && caps.canDelete === undefined,
        apply: (caps) => Object.assign({}, caps, { canDelete: true })
    }),
    Object.freeze({
        version: 2,
        id: 'can-trade-from-legacy-write',
        when: (caps) => caps.canWrite === true && caps.canTrade === undefined,
        apply: (caps) => Object.assign({}, caps, { canTrade: true })
    })
]);

function migrateOperatorCapabilities(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return {
            capabilities: {},
            changed: false,
            version: OPERATOR_CAPABILITY_MIGRATION_VERSION
        };
    }
    let capabilities = Object.assign({}, input);
    let changed = false;
    for (const rule of MIGRATION_RULES) {
        if (rule.when(capabilities)) {
            capabilities = rule.apply(capabilities);
            changed = true;
        }
    }
    return {
        capabilities,
        changed,
        version: OPERATOR_CAPABILITY_MIGRATION_VERSION
    };
}

module.exports = {
    OPERATOR_CAPABILITY_MIGRATION_VERSION,
    MIGRATION_RULES,
    migrateOperatorCapabilities
};
