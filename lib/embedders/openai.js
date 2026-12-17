/**
 * OpenAI Embedder
 *
 * Uses OpenAI's ada-002 embedding model
 * Requires OPENAI_API_KEY environment variable
 *
 * Dimension: 1536
 */

const errors = require('../error');  // (pass 169) backbone wiring: coded errors
// (vant#584) the one live model-provider call in this tree. The body is filtered
// BEFORE the request is built, so a token the agent read cannot ride along.
const egress = require('../egress-filter');

/**
 * Record local estimate vs provider-reported usage for one call (vant#634).
 * The provider reports a token count or it does not; a missing count is NOT
 * recorded as zero, because that would hide the one case the meter cannot see.
 * Metering never breaks the model call.
 */
function _meter(agentId, estimate, data, operation, provider) {
    const usage = data && data.usage;
    const actual = usage && Number.isFinite(usage.total_tokens) ? usage.total_tokens : null;
    if (actual === null) return;
    try {
        require('../escrow').recordUsage(agentId, { estimate, actual, operation, provider });
    } catch (e) { /* a metering fault must not fail an embedding */ }
}

class OpenAIEmbedder {
    constructor(options = {}) {
        this.dimension = 1536;
        this.name = 'openai';
        this.apiKey = options.apiKey || process.env.OPENAI_API_KEY;
        this.model = options.model || 'text-embedding-3-small';
        this.baseUrl = options.baseUrl || 'https://api.openai.com/v1';
        // (vant#634) The metering identity for this embedder. A caller can
        // name the agent that pays; an install-level caller falls back to the
        // environment or 'system'. The usage is recorded, never invented.
        this.agentId = options.agentId || process.env.VANT_AGENT_ID || 'system';
    }

    /**
     * Check if OpenAI is available
     * @returns {boolean}
     */
    isAvailable() {
        return !!this.apiKey;
    }

    /**
     * Generate embedding from text using OpenAI API
     * @param {string} text - Text to embed
     * @returns {Promise<number[]>} Embedding vector
     */
    async generate(text) {
        if (!this.isAvailable()) {
            throw new errors.VantError('OpenAI API key not available. Set OPENAI_API_KEY environment variable.', { code: errors.CODES.CONFIG_MISSING });
        }

        const body = egress.filterBody({ model: this.model, input: text }, {
            provider: this.name, action: 'embed:generate'
        }).body;

        const response = await fetch(`${this.baseUrl}/embeddings`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${this.apiKey}`
            },
            body: JSON.stringify(body)
        });

        if (!response.ok) {
            const error = await response.text();
            throw new errors.VantError(`OpenAI API error: ${response.status} - ${error}`, { code: errors.CODES.API_RESPONSE_ERROR, statusCode: response.status });
        }

        const data = await response.json();
        _meter(this.agentId, Math.ceil(String(text).length / 4), data, 'embed:generate', this.name);
        return data.data[0].embedding;
    }

    /**
     * Generate embeddings for multiple texts
     * @param {string[]} texts - Array of texts to embed
     * @returns {Promise<number[][]>} Array of embedding vectors
     */
    async generateBatch(texts) {
        if (!this.isAvailable()) {
            throw new errors.VantError('OpenAI API key not available. Set OPENAI_API_KEY environment variable.', { code: errors.CODES.CONFIG_MISSING });
        }

        const body = egress.filterBody({ model: this.model, input: texts }, {
            provider: this.name, action: 'embed:generateBatch'
        }).body;

        const response = await fetch(`${this.baseUrl}/embeddings`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${this.apiKey}`
            },
            body: JSON.stringify(body)
        });

        if (!response.ok) {
            const error = await response.text();
            throw new errors.VantError(`OpenAI API error: ${response.status} - ${error}`, { code: errors.CODES.API_RESPONSE_ERROR, statusCode: response.status });
        }

        const data = await response.json();
        const chars = texts.reduce((n, t) => n + String(t).length, 0);
        _meter(this.agentId, Math.ceil(chars / 4), data, 'embed:generateBatch', this.name);
        return data.data.map(item => item.embedding).sort((a, b) => a.index - b.index);
    }
}

module.exports = {
    OpenAIEmbedder,
    create: (options) => new OpenAIEmbedder(options)
};
