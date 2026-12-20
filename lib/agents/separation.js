/**
 * Separation of duties (T1006-VANT-3GZ7V).
 *
 * Adopted from mycelium's subagent governance: the agents that propose work and
 * the agents that bless it are different agents, because one agent that does
 * both is a rubber stamp with extra steps. Mycelium keeps `lane-scout`
 * (proposer), `break-hunter` (falsifier) and `vant-bridge` (contract) apart on
 * purpose - "Keeping them separate prevents one agent from both proposing and
 * blessing a lane."
 *
 * Vant had the vocabulary (delegate -> complete -> approve) and no rule: the
 * work layer recorded `approvedBy` but never compared it with the agent that
 * did the work, so a worker could sign off its own result and the receipt
 * looked exactly like a delegator's.
 *
 * This module is the ONE place that answers "may this actor bless this work",
 * so the rule can be graded in isolation and cannot be re-implemented slightly
 * differently at each door.
 */

/**
 * The duty classes a roster can be split over. A proto or agent descriptor may
 * declare duties; the rule is that no single actor declares both classes.
 *
 * `propose` - produce the change (write, commit, open a PR, build a lane).
 * `bless`   - accept it (approve, merge, sign off, certify).
 */
const DUTY_CLASSES = {
    propose: ['propose', 'write', 'commit', 'build', 'draft', 'open-pr', 'implement'],
    bless: ['bless', 'approve', 'merge', 'sign-off', 'signoff', 'certify', 'review', 'accept']
};

/** Which class a duty word belongs to, or null when the word is not a duty. */
function dutyClass(word) {
    const w = String(word || '').trim().toLowerCase();
    if (!w) return null;
    for (const [cls, words] of Object.entries(DUTY_CLASSES)) {
        if (words.includes(w)) return cls;
    }
    return null;
}

/**
 * Classify a declared duty list into its classes.
 * @param {string[]|string} duties
 * @returns {{propose:string[], bless:string[], unknown:string[]}}
 */
function classifyDuties(duties) {
    const list = Array.isArray(duties)
        ? duties
        : String(duties || '').split(/[,\s]+/).filter(Boolean);
    const out = { propose: [], bless: [], unknown: [] };
    for (const duty of list) {
        const cls = dutyClass(duty);
        if (cls) out[cls].push(String(duty).trim().toLowerCase());
        else out.unknown.push(String(duty).trim());
    }
    return out;
}

/**
 * Grade one agent descriptor (a proto or a roster row).
 *
 * A descriptor that declares both classes is refused: it is the actor that
 * proposes and blesses. An empty or absent duty list is not a violation - it
 * says nothing, and a gate that refuses silence teaches everyone to stay
 * silent. It is reported as `undeclared` instead.
 *
 * @param {{name?:string, duties?:string[]|string}} descriptor
 * @returns {{name:string, allowed:boolean, code:string|null, classes:object, reason:string|null}}
 */
function checkDescriptor(descriptor) {
    const name = (descriptor && descriptor.name) || '(unnamed)';
    const classes = classifyDuties((descriptor && descriptor.duties) || []);
    const declared = classes.propose.length + classes.bless.length;
    if (declared === 0) {
        return { name, allowed: true, code: null, undeclared: true, classes, reason: null };
    }
    if (classes.propose.length && classes.bless.length) {
        return {
            name,
            allowed: false,
            code: 'E_SELF_BLESSING_AGENT',
            undeclared: false,
            classes,
            reason:
                `${name} declares both propose (${classes.propose.join(', ')}) and bless ` +
                `(${classes.bless.join(', ')}); a proposer and an approver must be different agents`
        };
    }
    return { name, allowed: true, code: null, undeclared: false, classes, reason: null };
}

/**
 * May this actor sign off this work item?
 *
 * The only refusal is a PROVEN self-sign-off: the actor id equals the agent id
 * the work item runs on. An unattributed actor (`signerId` absent) is allowed
 * and reported as `attributed:false` - the receipt says nobody was named rather
 * than pretending the check ran. `workItem.stream` is the worker's agent id;
 * a queued row always carries it.
 *
 * @param {{signerId?:string, workItem?:object}} input
 * @returns {{allowed:boolean, code:string|null, reason:string|null, attributed:boolean, worker:string|null}}
 */
function signOffVerdict(input = {}) {
    const workItem = input.workItem;
    const signerId = input.signerId ? String(input.signerId) : null;
    if (!workItem || typeof workItem !== 'object') {
        return {
            allowed: false,
            code: 'E_NO_WORK',
            reason: 'there is no work item to sign off',
            attributed: Boolean(signerId),
            worker: null
        };
    }
    const worker = workItem.stream ? String(workItem.stream) : null;
    if (signerId && worker && signerId === worker) {
        return {
            allowed: false,
            code: 'E_SELF_SIGNOFF',
            reason:
                `agent ${signerId} did this work and may not sign off its own result; ` +
                'the delegator or a different reviewer must bless it',
            attributed: true,
            worker
        };
    }
    return { allowed: true, code: null, reason: null, attributed: Boolean(signerId), worker };
}

module.exports = {
    DUTY_CLASSES,
    dutyClass,
    classifyDuties,
    checkDescriptor,
    signOffVerdict
};
