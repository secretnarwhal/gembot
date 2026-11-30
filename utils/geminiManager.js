const { GoogleGenAI } = require('@google/genai');
const pluginManager = require('./pluginManager');
const mcpClient = require('./mcpClient');

// Main chat model and the model used for web search / page reading sub-calls.
// Search stays on 2.5 by default: Gemini 3 search grounding has no free-tier quota.
const CHAT_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const SEARCH_MODEL = process.env.GEMINI_SEARCH_MODEL || 'gemini-2.5-flash';

const TRANSIENT_STATUSES = new Set([500, 502, 503, 504]);
const TRANSIENT_RETRIES = 2;

const SAFETY_SETTINGS = [
    { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
    { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
    { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
    { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" }
];

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

class GeminiManager {
    constructor() {
        // Parse the comma-separated keys from the .env file
        this.keys = (process.env.GEMINI_KEYS || '').split(',').map(k => k.trim()).filter(k => k);
        this.currentIndex = 0;
        this.chatModel = CHAT_MODEL;
        this.searchModel = SEARCH_MODEL;
        if (this.keys.length === 0) {
            throw new Error("No Gemini API keys found in .env");
        }
    }

    getClient() {
        return new GoogleGenAI({ apiKey: this.keys[this.currentIndex] });
    }

    rotateKey() {
        this.currentIndex = (this.currentIndex + 1) % this.keys.length;
        console.log(`Switched to API Key index ${this.currentIndex}`);
    }

    /**
     * Every custom tool the chat model may call: local plugins plus MCP tools.
     * Built-in Gemini tools (googleSearch, urlContext) are deliberately NOT mixed in
     * here -- Gemini 2.5 rejects built-in tools combined with function calling, so
     * search runs as a sub-call inside plugins/webSearchPlugin.js instead.
     */
    getFunctionTools() {
        const declarations = [...pluginManager.getToolSchemas()];
        const mcpSchemas = mcpClient.translateToGeminiTools();
        if (mcpSchemas.length > 0 && mcpSchemas[0].functionDeclarations) {
            declarations.push(...mcpSchemas[0].functionDeclarations);
        }
        return declarations.length > 0 ? [{ functionDeclarations: declarations }] : [];
    }

    /**
     * @param {Array|string} contents
     * @param {string} personaText - system instruction
     * @param {object} [options]
     * @param {Array} [options.tools] - override the tool list ([] for no tools)
     * @param {string} [options.model] - override the model
     * @param {object} [options.config] - extra generation config (temperature, maxOutputTokens, ...)
     */
    async generateContentWithRotation(contents, personaText, options = {}) {
        const tools = options.tools ?? this.getFunctionTools();
        const config = {
            systemInstruction: personaText,
            safetySettings: SAFETY_SETTINGS,
            ...options.config
        };
        if (tools.length > 0) config.tools = tools;

        let lastError = null;
        let transientFailures = 0;

        for (let attempt = 0; attempt < this.keys.length; attempt++) {
            try {
                return await this.getClient().models.generateContent({
                    model: options.model || this.chatModel,
                    contents,
                    config
                });
            } catch (error) {
                if (error.status === 429) {
                    // Rate limited/quota exhausted: rotate the key and try again
                    console.log(`Key index ${this.currentIndex} is rate limited/exhausted.`);
                    lastError = error;
                    this.rotateKey();
                } else if (TRANSIENT_STATUSES.has(error.status) && transientFailures < TRANSIENT_RETRIES) {
                    // Gemini overload / internal hiccup: back off and retry on the same key
                    transientFailures++;
                    console.log(`Gemini returned ${error.status}, retrying (${transientFailures}/${TRANSIENT_RETRIES})...`);
                    await sleep(1000 * transientFailures);
                    attempt--;
                } else {
                    throw error;
                }
            }
        }

        throw new Error(`All Gemini API keys exhausted. Last error: ${lastError?.message}`);
    }
}

module.exports = new GeminiManager();
