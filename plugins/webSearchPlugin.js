const geminiManager = require('../utils/geminiManager');

/**
 * Live web access via Gemini's built-in Google Search and URL Context tools.
 *
 * Both run as a separate Gemini sub-call because Gemini 2.5 cannot combine
 * built-in tools with function calling in one request. Pages are fetched by
 * Google's servers, never by this machine.
 *
 * NOTE: never name a tool `google_search`, `url_context` or `code_execution`.
 * Those collide with Gemini's built-in tool names and every follow-up request
 * fails with a 500 INTERNAL (this is what broke the old googleSearchPlugin).
 */

const MAX_SOURCES = 8;

function researcherInstruction() {
    const now = new Date().toISOString().replace('T', ' ').substring(0, 16) + ' UTC';
    return `You are a precise research assistant. The current date and time is ${now}. ` +
        'Report what you find factually and specifically: names, numbers, dates, scores, prices. ' +
        'If sources disagree or information may be outdated, say so. Do not add opinions or filler.';
}

function extractSources(response) {
    const chunks = response?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
    const seen = new Set();
    const sources = [];
    for (const chunk of chunks) {
        const uri = chunk.web?.uri;
        if (!uri || seen.has(uri)) continue;
        seen.add(uri);
        sources.push({ title: chunk.web.title || uri, url: uri });
        if (sources.length >= MAX_SOURCES) break;
    }
    return sources;
}

module.exports = [
    {
        name: 'web_search',
        description: 'Search the live web with Google. Use this for anything current or that you are not certain about: news, sports, prices, releases, games, people, events, "today\'s" anything, or slang you don\'t recognize. Returns a factual summary plus source links.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'What to search for. Be specific and include dates or names where relevant.' }
            },
            required: ['query']
        },
        execute: async (args) => {
            const query = String(args.query || '').trim();
            if (!query) return { success: false, error: 'A search query is required.' };

            console.log(`[webSearchPlugin] Searching: ${query}`);
            const response = await geminiManager.generateContentWithRotation(
                [{ role: 'user', parts: [{ text: `Search the web and report the findings for: ${query}` }] }],
                researcherInstruction(),
                { tools: [{ googleSearch: {} }], model: geminiManager.searchModel }
            );

            if (!response?.text) return { success: false, error: 'The search returned no results.' };

            return {
                success: true,
                query,
                summary: response.text,
                searchQueries: response.candidates?.[0]?.groundingMetadata?.webSearchQueries || [],
                sources: extractSources(response)
            };
        }
    },
    {
        name: 'read_webpage',
        description: 'Read the contents of a specific public web page (http/https URL) and answer a question about it. Use this when a user shares a link, or to dig into a source returned by web_search.',
        inputSchema: {
            type: 'object',
            properties: {
                url: { type: 'string', description: 'The full http(s) URL to read.' },
                question: { type: 'string', description: 'What you want to know from the page. Defaults to a summary.' }
            },
            required: ['url']
        },
        execute: async (args) => {
            let url;
            try {
                url = new URL(String(args.url));
            } catch (e) {
                return { success: false, error: `Invalid URL: ${args.url}` };
            }
            if (!['http:', 'https:'].includes(url.protocol)) {
                return { success: false, error: 'Only http and https URLs can be read.' };
            }

            const question = args.question ? String(args.question) : 'Summarize the main content of this page.';
            console.log(`[webSearchPlugin] Reading: ${url.href}`);
            const response = await geminiManager.generateContentWithRotation(
                [{ role: 'user', parts: [{ text: `Read ${url.href}\n\n${question}` }] }],
                researcherInstruction(),
                { tools: [{ urlContext: {} }], model: geminiManager.searchModel }
            );

            const retrieval = response?.candidates?.[0]?.urlContextMetadata?.urlMetadata?.[0]?.urlRetrievalStatus;
            if (retrieval && retrieval !== 'URL_RETRIEVAL_STATUS_SUCCESS') {
                return { success: false, error: `Could not read that page (${retrieval}). It may be private, paywalled, or blocking crawlers.` };
            }
            if (!response?.text) return { success: false, error: 'The page returned no readable content.' };

            return { success: true, url: url.href, answer: response.text };
        }
    }
];
