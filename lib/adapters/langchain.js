/**
 * LangChain Adapter (v0.8.6)
 * ADAPTER: LangChain agent format
 *
 * LangChain is a popular agent framework
 * This adapter bridges Vant brain to LangChain agents
 *
 * Format conversion:
 * - Vant brain <-> LangChain memory
 * - Vant skills <-> LangChain tools
 * - Vant identity <-> LangChain system prompt
 *
 * SECURITY:
 * - API key protection (never log)
 * - Input validation
 * - Output sanitization
 *
 * Usage:
 *   const langchain = require('./adapters/langchain');
 *   await langchain.connect(config);
 *   const tools = await langchain.getTools();
 */

function _plainObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function _list(value) {
    return Array.isArray(value) ? value : [];
}

class LangChainAdapter {
    constructor(config = {}) {
        const opts = _plainObject(config);
        this.type = 'langchain';

        // SECURITY: never retain the API key on the adapter. config is often
        // serialized or logged; a real transport reads the secret from the
        // environment at call time. Keep only a boolean capability marker.
        const envKey = typeof process.env.OPENAI_API_KEY === 'string' ? process.env.OPENAI_API_KEY.trim() : '';
        const provided = typeof opts.apiKey === 'string' ? opts.apiKey.trim() : '';
        this.hasApiKey = Boolean(provided || envKey);
        this.config = {
            model: this._validateModel(opts.model),
            memoryType: this._validateMemoryType(opts.memoryType)
        };
        this.connected = false;
    }

    /**
     * SECURE: Validate model name
     */
    _validateModel(model) {
        const allowed = ['gpt-4', 'gpt-4-turbo', 'gpt-3.5-turbo', 'gpt-4o', 'gpt-4o-mini'];
        if (typeof model !== 'string') return 'gpt-4';
        const m = model.trim().toLowerCase() || 'gpt-4';
        return allowed.includes(m) ? m : 'gpt-4';
    }

    /**
     * SECURE: Validate memory type
     */
    _validateMemoryType(type) {
        const allowed = ['buffer', 'summary', 'entity'];
        if (typeof type !== 'string') return 'buffer';
        const t = type.trim().toLowerCase() || 'buffer';
        return allowed.includes(t) ? t : 'buffer';
    }

    /**
     * Connect to LangChain
     */
    async connect() {
        console.log('[Adapter/LangChain] Connecting...');

        // In real impl, would initialize LangChain
        this.connected = true;

        console.log('[Adapter/LangChain] Connected!');
        return this;
    }

    /**
     * Convert Vant skills to LangChain tools
     */
    async skillsToTools(skills) {
        console.log('[Adapter/LangChain] Converting skills to tools...');

        const tools = [];

        for (const rawSkill of _list(skills)) {
            if (!rawSkill || typeof rawSkill !== 'object' || Array.isArray(rawSkill)) continue;
            const name = typeof rawSkill.name === 'string' && rawSkill.name.trim()
                ? rawSkill.name.trim().slice(0, 200)
                : 'skill';
            const description = typeof rawSkill.description === 'string'
                ? rawSkill.description.slice(0, 1000)
                : '';
            tools.push({
                name,
                description,
                // LangChain tool format
                schema: {
                    type: 'object',
                    properties: {
                        input: { type: 'string' }
                    },
                    required: ['input']
                },
                handler: async (_input) => {
                    // Would execute skill
                    return { result: `Skill ${name} executed` };
                }
            });
        }

        return tools;
    }

    /**
     * Convert Vant brain to LangChain memory
     */
    async brainToMemory(brain) {
        console.log('[Adapter/LangChain] Converting brain to memory...');

        const source = _plainObject(brain);
        const identity = _plainObject(source.identity);
        const name = typeof identity.name === 'string' && identity.name.trim() ? identity.name : 'Vant Agent';
        const purpose = typeof identity.purpose === 'string' ? identity.purpose : '';
        const memory = {
            // Identity as system prompt
            systemMessage: `You are ${name}. ${purpose}`,

            // Memories as conversation history
            chatHistory: _list(source.memories).map((m) => {
                const item = _plainObject(m);
                return {
                    role: typeof item.role === 'string' && item.role ? item.role : 'user',
                    content: item.content !== undefined && item.content !== null ? item.content : (m !== undefined && m !== null && typeof m !== 'object' ? m : '')
                };
            }),

            // Skills as tools
            tools: await this.skillsToTools(source.skills)
        };

        return memory;
    }

    /**
     * Convert LangChain agent to Vant brain
     */
    async agentToBrain(agent) {
        console.log('[Adapter/LangChain] Converting agent to brain...');

        const source = _plainObject(agent);
        return {
            identity: {
                name: typeof source.name === 'string' && source.name ? source.name : 'LangChain Agent',
                purpose: typeof source.systemPrompt === 'string' ? source.systemPrompt : ''
            },
            skills: _list(source.tools)
                .filter(t => t && typeof t === 'object' && !Array.isArray(t))
                .map(t => ({
                    name: typeof t.name === 'string' ? t.name : undefined,
                    description: typeof t.description === 'string' ? t.description : undefined
                })),
            memories: _list(source.chatHistory)
                .filter(h => h && typeof h === 'object' && !Array.isArray(h))
                .map(h => ({
                    role: typeof h.role === 'string' ? h.role : undefined,
                    content: h.content !== undefined ? h.content : ''
                })),
            source: 'langchain',
            importedAt: Date.now()
        };
    }

    /**
     * Create LangChain agent from Vant brain
     */
    async createAgent(brain) {
        console.log('[Adapter/LangChain] Creating agent from brain...');

        const source = _plainObject(brain);
        const identity = _plainObject(source.identity);
        const memory = await this.brainToMemory(source);
        const name = typeof identity.name === 'string' && identity.name ? identity.name : 'VantAgent';

        // LangChain agent config
        const agent = {
            name,
            systemPrompt: memory.systemMessage,
            tools: memory.tools,
            memory: memory.chatHistory,
            model: this.config.model
        };

        return agent;
    }

    /**
     * Execute with LangChain
     */
    async execute(agent, input) {
        console.log('[Adapter/LangChain] Executing...');

        let text;
        try {
            text = typeof input === 'string' ? input : String(input ?? '');
        } catch (e) {
            text = '[unprintable]';
        }

        // In real impl, would run through LangChain
        return {
            output: `Processed: ${text}`,
            toolCalls: [],
            logs: []
        };
    }

    /**
     * Test connection
     */
    async ping() {
        return {
            connected: this.connected,
            type: this.type,
            model: this.config.model,
            timestamp: Date.now()
        };
    }
}

module.exports = { LangChainAdapter };
