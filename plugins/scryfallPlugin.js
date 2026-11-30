const scryfall = require('../utils/scryfall');

/**
 * Magic: The Gathering card lookups via Scryfall.
 *
 * show_mtg_card posts the card as an embed under Gem's reply; search_mtg_cards only
 * returns data, so the model can pick which results (if any) are worth showing.
 * Rate limits and caching live in utils/scryfall.js.
 */

const DEFAULT_RESULTS = 10;
const MAX_RESULTS = 20;
const MAX_RULINGS = 15;

function failure(error) {
    if (!(error instanceof scryfall.ScryfallError)) throw error;
    const result = { success: false, error: error.message };
    if (error.type === 'ambiguous') {
        result.hint = 'Several cards match that name. Ask which one they mean, or use search_mtg_cards to list the candidates.';
    }
    return result;
}

module.exports = [
    {
        name: 'search_mtg_cards',
        description: 'Search Magic: The Gathering cards on Scryfall. Use this for questions like "best blue 1-drops in Modern", "what cards have flash and flying", or anything about current cards, formats and legality. Do not rely on memory for card text or legality; it changes. ' +
            'Takes Scryfall search syntax, e.g. c:u (color), id:wubrg (commander color identity), t:dragon (type), o:"draw a card" (rules text), mv<=2 (mana value), pow>=4, f:modern (legal in format), banned:commander, r:mythic, s:dmu (set), is:commander, usd<1, year>=2023. ' +
            'Combine terms with spaces (AND), "or", parentheses and - for negation. Returns card summaries plus a link to the full results. Nothing is shown to the user; call show_mtg_card for cards worth displaying.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'A Scryfall search query, e.g. c:g t:creature mv<=3 f:pioneer o:"enters"' },
                order: {
                    type: 'string',
                    enum: ['name', 'edhrec', 'released', 'usd', 'cmc', 'power', 'rarity'],
                    description: 'Sort order. edhrec = most popular in Commander first; released = newest first. Defaults to name.'
                },
                limit: { type: 'number', description: `How many results to return (1-${MAX_RESULTS}). Defaults to ${DEFAULT_RESULTS}.` }
            },
            required: ['query']
        },
        execute: async (args) => {
            const query = String(args.query || '').trim();
            if (!query) return { success: false, error: 'A search query is required.' };
            const limit = Math.min(Math.max(Math.round(Number(args.limit)) || DEFAULT_RESULTS, 1), MAX_RESULTS);
            // Scryfall sorts dates and prices ascending by default; newest/priciest first is what people mean
            const dir = ['released', 'usd'].includes(args.order) ? 'desc' : undefined;

            try {
                const results = await scryfall.searchCards(query, { order: args.order, dir });
                return {
                    success: true,
                    query,
                    totalMatches: results.total,
                    cards: results.cards.slice(0, limit).map(card => scryfall.summarizeCard(card)),
                    allResultsUrl: scryfall.searchUrl(query),
                    warnings: results.warnings
                };
            } catch (error) {
                return failure(error);
            }
        }
    },
    {
        name: 'show_mtg_card',
        description: 'Look up one Magic: The Gathering card by name and show it to the user as a card embed with its image, like the Scryfall bot. Misspellings and partial names are fine ("jac bele" finds Jace Beleren). ' +
            'Returns the full card data too, so use it to answer questions about a specific card. Views: card (text + image, default), image (big card image), prices, legality (per format), rulings (official rulings, also returned to you). ' +
            'Set display to false to read the card without posting it.',
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'The card name, exact or approximate.' },
                set: { type: 'string', description: 'Optional set code for a specific printing, e.g. "dmu" or "lea".' },
                view: { type: 'string', enum: scryfall.VIEWS, description: 'What to show. Defaults to card.' },
                display: { type: 'boolean', description: 'Post the card embed for the user. Defaults to true.' }
            },
            required: ['name']
        },
        execute: async (args, client, grant, output) => {
            const name = String(args.name || '').trim();
            if (!name) return { success: false, error: 'A card name is required.' };
            const view = scryfall.VIEWS.includes(args.view) ? args.view : 'card';
            const set = args.set ? String(args.set).trim() : undefined;

            try {
                const card = await scryfall.getCard(name, { set });
                const rulings = view === 'rulings' ? await scryfall.getRulings(card) : [];
                const result = { success: true, card: scryfall.summarizeCard(card, { full: true }) };
                if (view === 'rulings') {
                    result.rulings = rulings.slice(0, MAX_RULINGS).map(r => ({ date: r.published_at, text: r.comment }));
                }

                if (args.display === false || !output) {
                    result.displayed = false;
                    return result;
                }
                const status = output.attachEmbeds(scryfall.displayKey(card, view), scryfall.cardEmbeds(card, view, rulings));
                result.displayed = status === 'attached';
                if (status === 'duplicate') result.note = 'This card is already shown to the user; do not show it again.';
                if (status === 'full') result.note = 'Too many cards shown in this reply; mention this one by name instead.';
                return result;
            } catch (error) {
                return failure(error);
            }
        }
    }
];
