/**
 * CrewAI Connector (v0.8.6)
 * CONNECTOR: crewAI multi-agent format
 *
 * crewAI does multi-agent orchestration
 * This connector bridges Vant to crewAI crews
 *
 * crewAI concepts:
 * - Agents: specialized AI roles
 * - Tasks: work to be done
 * - Crew: team of agents
 * - Process: sequential/hierarchical
 *
 * SECURITY:
 * - Input validation
 * - Rate limiting
 * - Output sanitization
 *
 * Usage:
 *   const crewai = require('./connectors/crewai');
 *   const crew = await crewai.createCrew(brain);
const vaf = require('../vaf');
 *   const vaf = require('../vaf');
 */

const vaf = require('../vaf');

class CrewAIConnector {
    constructor(config = {}) {
        this.type = 'crewai';

        // SECURE: Validate process type
        const allowedProcess = ['sequential', 'hierarchical'];
        const process = allowedProcess.includes(config.process)
            ? config.process
            : 'sequential';

        this.config = {
            process,
            verbose: !!config.verbose
        };
        this.connected = false;
    }

    /**
     * Connect to crewAI
     */
    async connect() {
        console.log('[Connector/CrewAI] Connecting...');

        // In real impl, would initialize crewAI
        this.connected = true;

        console.log('[Connector/CrewAI] Connected!');
        return this;
    }

    /**
     * Convert Vant brain to crewAI agent
     */
    brainToAgent(brain, role = 'Assistant') {
        console.log('[Connector/CrewAI] Converting brain to agent...');

        // (connectors body walk) Every `|| []` below was a NON-ARRAY guard: a
        // hostile brain with `values: 'x'` or `skills: 'x'` reached
        // `.join`/`.map` on a string and threw a raw TypeError out of a pure
        // formatter. A brain we cannot read is an empty brain, never a crash.
        brain = brain && typeof brain === 'object' ? brain : {};
        const values = Array.isArray(brain.values) ? brain.values : [];
        // null/primitive entries in a hostile skill list cannot be formatted
        const skills = (Array.isArray(brain.skills) ? brain.skills : [])
            .filter(s => s && typeof s === 'object');

        return {
            role: role,
            goal: brain.identity?.purpose || 'Help the user',
            backstory: `
Agent identity: ${brain.identity?.name || 'Vant'}
Purpose: ${brain.identity?.purpose || 'Assist and help'}

Values: ${values.join(', ')}

Capabilities:
${skills.map(s => `- ${s.name}: ${s.description}`).join('\n')}
            `.trim(),
            tools: skills.map(s => ({
                name: s.name,
                description: s.description,
                func: async (_input) => {
                    return { result: `Skill ${s.name} executed` };
                }
            })),
            memory: brain.memories?.length > 0,
            verbose: this.config.verbose
        };
    }

    /**
     * Convert Vant tasks to crewAI tasks
     */
    brainToTasks(brain) {
        console.log('[Connector/CrewAI] Converting brain to tasks...');

        const tasks = [];
        const intentions = Array.isArray(brain?.intentions) ? brain.intentions : [];

        // Convert intentions to tasks. `intention.what || intention` handed the
        // raw OBJECT to crewAI whenever an intention had no `what` - a task
        // description that is not a string. Stringify it here, where the shape
        // is known, and drop the ones that say nothing.
        for (const intention of intentions) {
            const what = (intention && typeof intention === 'object') ? intention.what : intention;
            const description = typeof what === 'string' ? what.trim() : '';
            if (!description) continue;
            tasks.push({
                description,
                expectedOutput: 'Completed task',
                agent: 'assistant'
            });
        }

        // Default task if no intentions
        if (tasks.length === 0) {
            tasks.push({
                description: 'Assist the user with their goals',
                expectedOutput: 'Helpful response',
                agent: 'assistant'
            });
        }

        return tasks;
    }

    /**
     * Create crewAI crew from Vant brain
     */
    async createCrew(brain) {
        console.log('[Connector/CrewAI] Creating crew...');

        const agents = [this.brainToAgent(brain, 'assistant')];
        const tasks = this.brainToTasks(brain);

        const crew = {
            agents,
            tasks,
            process: this.config.process,
            verbose: this.config.verbose
        };

        return crew;
    }

    /**
     * Execute crew
     */
    async execute(crew, input) {
        console.log('[Connector/CrewAI] Executing crew...');

        // In real impl, would run through crewAI
        return {
            result: `Crew executed: ${input}`,
            tasks: crew.tasks.length,
            agents: crew.agents.length
        };
    }

    /**
     * Import crewAI crew to Vant brain
     *
     * SECURITY: Validate imported data
     */
    async importCrew(crew) {
        console.log('[Connector/CrewAI] Importing crew...');

        // SECURE: Validate input structure.
        // (secopps) `typeof crew === 'object'` admits ARRAYS (and any class
        // instance), and an array has no `.agents`, so `importCrew([])`
        // succeeded and imported an EMPTY brain. A crew is a plain object or
        // nothing; anything else is refused typed.
        const isPlainObject = !!crew && typeof crew === 'object' && !Array.isArray(crew) &&
            (Object.getPrototypeOf(crew) === Object.prototype || Object.getPrototypeOf(crew) === null);
        if (!isPlainObject) {
            throw new (require('../error').VantError)('Invalid crew format: expected a plain object', { code: (require('../error').CODES.VAF_INPUT_INVALID) });
        }

        // SECURE: Limit agents to prevent DoS
        const maxAgents = 10;
        const rawAgents = Array.isArray(crew.agents) ? crew.agents : [];
        const agents = rawAgents.slice(0, maxAgents);

        // (round-24) A CLIP IS PART OF THE RECORD'S TRUTH - identity too.
        // Round 23 flagged the skill bodies; the identity (name 100, purpose
        // 1000), the tool NAMES (100) and the structural caps were still
        // silent, so an import that lost half its purpose or five tools read
        // as complete. Every flag is added ONLY when its cap actually bit,
        // so an uncapped import keeps exactly the shape it had.
        const rawRole = typeof agents[0]?.role === 'string' ? agents[0].role : '';
        const rawGoal = typeof agents[0]?.goal === 'string' ? agents[0].goal : '';
        const safeRole = this._sanitizeString(agents[0]?.role, 'role');
        const safeGoal = this._sanitizeString(agents[0]?.goal, 'text');
        const identity = {
            name: safeRole.slice(0, 100) || 'CrewAI Agent',
            purpose: safeGoal.slice(0, 1000) || ''
        };
        if (identity.name.length < rawRole.length || identity.name.length < safeRole.length) {
            identity.nameTruncated = true;
            identity.nameLength = rawRole.length || safeRole.length;
        }
        if (identity.purpose.length < rawGoal.length || identity.purpose.length < safeGoal.length) {
            identity.purposeTruncated = true;
            identity.purposeLength = rawGoal.length || safeGoal.length;
        }

        const rawTools = Array.isArray(agents[0]?.tools) ? agents[0].tools : [];
        const tools = rawTools.slice(0, 20);

        // SECURE: Sanitize all imported data
        const brain = {
            identity,
            // (connectors body walk) `(tools || [])` admitted a STRING: a string
            // has `.slice`, has no `.map`, so `importCrew({agents:[{tools:'x'}]})`
            // threw a raw TypeError instead of importing. Only a real array of
            // tools is a tool list.
            // (round-23) A CLIP IS PART OF THE RECORD'S TRUTH. A tool
            // description longer than the cap was cut silently, so a record
            // carried a partial body that read as the whole thing (same
            // family as the round-21 clipped ledger). When the sanitised
            // value does not fit, the record now SAYS so and keeps the
            // original length; an unclipped record is byte-identical to
            // before (no extra keys), so nothing that consumes the normal
            // shape changes.
            skills: tools.map(t => {
                const safeName = this._sanitizeString(t && t.name, 'skill');
                const safeDescription = this._sanitizeString(t && t.description, 'text');
                const skill = {
                    name: safeName.slice(0, 100),
                    description: safeDescription.slice(0, 500)
                };
                const rawName = (t && typeof t.name === 'string') ? t.name : '';
                // Either arm can shorten the name: the 100 cap here, or the
                // 1000 cap inside _sanitizeString.
                if (skill.name.length < rawName.length || skill.name.length < safeName.length) {
                    skill.nameTruncated = true;
                    skill.nameLength = rawName.length || safeName.length;
                }
                const rawDescription = (t && typeof t.description === 'string') ? t.description : '';
                // Either arm can shorten the body: the 500 cap here, or the
                // 5000 cap inside _sanitizeString. Both leave a partial body,
                // and the caller can only tell if we say so.
                if (skill.description.length < rawDescription.length ||
                    skill.description.length < safeDescription.length) {
                    skill.descriptionTruncated = true;
                    skill.descriptionLength = rawDescription.length || safeDescription.length;
                }
                return skill;
            }),
            memories: [],
            source: 'crewai',
            importedAt: Date.now()
        };
        // (round-24) STRUCTURAL caps are counted, not silent: the record says
        // how many tools/agents the import dropped.
        if (rawTools.length > tools.length) brain.toolsOmitted = rawTools.length - tools.length;
        if (rawAgents.length > agents.length) brain.agentsOmitted = rawAgents.length - agents.length;

        return brain;
    }

    /**
     * SECURE: Sanitize string input
     */
    _sanitizeString(str, type = 'text') {
        if (!str || typeof str !== 'string') return '';

        // Use vaf for sanitization
        let safe = vaf.sanitizeString(str, { type });
        if (type === 'text') {
            safe = vaf.escapeHtml(safe);
        }
        return safe.trim().slice(0, type === 'text' ? 5000 : 1000);
    }

    /**
     * Test connection
     */
    async ping() {
        return {
            connected: this.connected,
            type: this.type,
            timestamp: Date.now()
        };
    }
}

module.exports = { CrewAIConnector };
