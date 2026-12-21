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
        // (vant#814) A provider call with no deadline is a promise held forever:
        // `generate` sat on a hung socket with nothing to time it out. The
        // signal is per call (AbortSignal.timeout), so one slow embed cannot
        // poison the next, and a self-hosted OpenAI-compatible endpoint keeps
        // working (a loopback baseUrl is legitimate here, which is why this
        // does not ride lib/network's internal-IP wall).
        this.timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 30000;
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
     * POST to the provider with the deadline this instance carries.
     * A timeout answers a TYPED refusal (NETWORK_TIMEOUT) instead of the raw
     * DOMException a bare fetch would leak, so a caller can tell a hung
     * provider from a bad key.
     */
    async _post(body) {
        try {
            return await fetch(`${this.baseUrl}/embeddings`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${this.apiKey}`
                },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(this.timeoutMs)
            });
        } catch (e) {
            if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
                throw new errors.VantError(
                    `OpenAI embed timed out after ${this.timeoutMs}ms (${this.name})`,
                    { code: errors.CODES.NETWORK_TIMEOUT, retryable: true,
                      details: { provider: this.name, timeoutMs: this.timeoutMs } }
                );
            }
            throw e;
        }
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

        const response = await this._post(body);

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

        const response = await this._post(body);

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
