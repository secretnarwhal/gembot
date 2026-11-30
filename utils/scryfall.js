const { EmbedBuilder } = require('discord.js');

/**
 * Scryfall API client (https://scryfall.com/docs/api), shared by the MTG plugin,
 * the /card command and [[card name]] lookups in chat.
 *
 * Scryfall's rules, enforced here so no caller has to think about them:
 *  - Every request sends an accurate User-Agent and an Accept header.
 *  - Hard rate limits: 2/second for /cards/search, /cards/named, /cards/random and
 *    /cards/collection, 10/second for everything else.
 *  - A 429 locks us out for 30 seconds, and ignoring 429s can get the bot banned,
 *    so after one we send nothing until the lockout has passed.
 *  - Cache responses (they ask for 24h; prices only update once a day anyway).
 */

const API_BASE = 'https://api.scryfall.com';
const USER_AGENT = 'GemBot/1.0 (Discord bot; +https://github.com/ryandu101/gembot)';
const REQUEST_TIMEOUT_MS = 10000;

// 10% over Scryfall's minimum spacing, so network jitter can't bunch requests up
const CARD_LANE_GAP_MS = 550;
const DEFAULT_LANE_GAP_MS = 110;
const CARD_ENDPOINT = /^\/cards\/(search|named|random|collection)$/;
// Refuse to queue past this rather than letting a burst of lookups pile up forever
const MAX_QUEUE_MS = 8000;
const LOCKOUT_MS = 30 * 1000;

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const NOT_FOUND_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 2000;

// [[card]] lookups in one message; more than this is almost always a paste accident
const MAX_CARD_QUERIES = 5;

class ScryfallError extends Error {
    constructor(message, status, type) {
        super(message);
        this.name = 'ScryfallError';
        this.status = status;
        this.type = type; // 'ambiguous' when a fuzzy name matched several cards
    }
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const state = {
    lanes: { card: { gapMs: CARD_LANE_GAP_MS, next: 0 }, default: { gapMs: DEFAULT_LANE_GAP_MS, next: 0 } },
    lockedUntil: 0,
    cache: new Map()
};

function lockoutError() {
    const seconds = Math.ceil((state.lockedUntil - Date.now()) / 1000);
    return new ScryfallError(`Scryfall asked us to slow down. Try again in ${seconds}s.`, 429);
}

// Reserve the next free slot in the lane; concurrent callers queue up behind each other.
async function waitForSlot(lane) {
    const now = Date.now();
    const slot = Math.max(now, lane.next);
    if (slot - now > MAX_QUEUE_MS) throw new ScryfallError('Too many card lookups at once. Try again in a few seconds.', 429);
    lane.next = slot + lane.gapMs;
    if (slot > now) await sleep(slot - now);
}

function cacheGet(key) {
    const entry = state.cache.get(key);
    if (!entry) return null;
    if (entry.expires <= Date.now()) {
        state.cache.delete(key);
        return null;
    }
    return entry;
}

function cacheSet(key, entry, ttlMs) {
    state.cache.delete(key);
    state.cache.set(key, { ...entry, expires: Date.now() + ttlMs });
    // Maps iterate in insertion order, so the first key is the oldest
    while (state.cache.size > CACHE_MAX_ENTRIES) state.cache.delete(state.cache.keys().next().value);
}

/**
 * GET an API path. Resolves to the parsed JSON body, or throws a ScryfallError.
 */
async function request(path, params = {}) {
    const url = new URL(path, API_BASE);
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    }

    const cached = cacheGet(url.href);
    if (cached) {
        if (cached.error) throw cached.error;
        return cached.value;
    }

    if (Date.now() < state.lockedUntil) throw lockoutError();
    await waitForSlot(CARD_ENDPOINT.test(url.pathname) ? state.lanes.card : state.lanes.default);
    if (Date.now() < state.lockedUntil) throw lockoutError();

    let response;
    try {
        response = await fetch(url, {
            headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
    } catch (error) {
        throw new ScryfallError(`Couldn't reach Scryfall (${error.message}).`, 0);
    }

    if (response.status === 429) {
        state.lockedUntil = Date.now() + LOCKOUT_MS;
        console.warn('[Scryfall] 429 Too Many Requests: pausing all requests for 30s.');
        throw lockoutError();
    }

    const body = await response.json().catch(() => null);
    if (!response.ok || !body || body.object === 'error') {
        const error = new ScryfallError(body?.details || `Scryfall returned HTTP ${response.status}.`, response.status, body?.type);
        if (response.status === 404) cacheSet(url.href, { error }, NOT_FOUND_TTL_MS);
        throw error;
    }

    cacheSet(url.href, { value: body }, CACHE_TTL_MS);
    return body;
}

// --- Endpoints ---

/** One card by (fuzzy) name, optionally a specific set's printing. */
async function getCard(name, { set } = {}) {
    return request('/cards/named', { fuzzy: name, set });
}

/** Full-text search using Scryfall's search syntax. */
async function searchCards(query, { order, dir, unique, page } = {}) {
    try {
        const list = await request('/cards/search', { q: query, order, dir, unique, page });
        return { total: list.total_cards, hasMore: list.has_more, cards: list.data, warnings: list.warnings || [] };
    } catch (error) {
        // Scryfall answers "no results" with a 404
        if (error.status === 404) return { total: 0, hasMore: false, cards: [], warnings: [error.message] };
        throw error;
    }
}

/** Up to 20 card names for type-ahead. Never throws: autocomplete is best-effort. */
async function autocomplete(query) {
    if (String(query || '').trim().length < 2) return [];
    try {
        return (await request('/cards/autocomplete', { q: query })).data || [];
    } catch (error) {
        return [];
    }
}

async function getRulings(card) {
    if (!card.rulings_uri) return [];
    const { pathname } = new URL(card.rulings_uri);
    return (await request(pathname)).data || [];
}

// --- Card presentation ---

const VIEWS = ['card', 'image', 'prices', 'legality', 'rulings'];

// Prefix a [[query]] with one of these, like the official Scryfall bot
const VIEW_PREFIXES = { '!': 'image', '$': 'prices', '#': 'legality', '?': 'rulings' };

const COLOR_HEX = { W: 0xF8F6D8, U: 0x0E68AB, B: 0x7B6F72, R: 0xD3202A, G: 0x00733E };
const MULTICOLOR_HEX = 0xCFB53B;
const COLORLESS_HEX = 0xA8A8A8;

const FORMATS = [
    ['standard', 'Standard'], ['pioneer', 'Pioneer'], ['modern', 'Modern'], ['legacy', 'Legacy'],
    ['vintage', 'Vintage'], ['commander', 'Commander'], ['pauper', 'Pauper'], ['brawl', 'Brawl'],
    ['historic', 'Historic'], ['timeless', 'Timeless'], ['oathbreaker', 'Oathbreaker'], ['penny', 'Penny']
];
const LEGALITY_LABELS = { legal: '✅ Legal', not_legal: '➖ Not legal', banned: '⛔ Banned', restricted: '⚠️ Restricted' };

const PRICES = [
    ['usd', 'USD', '$'], ['usd_foil', 'USD foil', '$'], ['usd_etched', 'USD etched', '$'],
    ['eur', 'EUR', '€'], ['eur_foil', 'EUR foil', '€'], ['tix', 'MTGO', '', ' tix']
];

function clip(text, max) {
    const value = String(text ?? '');
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function faces(card) {
    return card.card_faces?.length ? card.card_faces : [card];
}

function cardColor(card) {
    const colors = card.colors ?? faces(card)[0].colors ?? [];
    if (colors.length > 1) return MULTICOLOR_HEX;
    return COLOR_HEX[colors[0]] ?? COLORLESS_HEX;
}

// Front image, plus the back for double-faced cards (split cards share one image)
function cardImages(card, size = 'large') {
    if (card.image_uris) return [card.image_uris[size]];
    return faces(card).map(face => face.image_uris?.[size]).filter(Boolean);
}

function stats(face) {
    if (face.power != null) return `${face.power}/${face.toughness}`;
    if (face.loyalty != null) return `Loyalty: ${face.loyalty}`;
    if (face.defense != null) return `Defense: ${face.defense}`;
    return '';
}

function faceText(face) {
    const statsText = stats(face);
    return [
        `*${face.type_line}*`,
        face.oracle_text,
        face.flavor_text && `_${face.flavor_text.replace(/\n/g, '_\n_')}_`,
        // Escaped so */* power/toughness can't break the bold
        statsText && `**${statsText.replace(/\*/g, '\\*')}**`
    ].filter(Boolean).join('\n');
}

function cardText(card) {
    const all = faces(card);
    if (all.length === 1) return faceText(card);
    return all.map(face => `**${face.name}** ${face.mana_cost || ''}\n${faceText(face)}`.trim()).join('\n\n');
}

function manaCost(card) {
    return card.mana_cost ?? faces(card).map(face => face.mana_cost).filter(Boolean).join(' // ');
}

function baseEmbed(card) {
    const cost = manaCost(card);
    return new EmbedBuilder()
        .setTitle(clip(`${card.name}${cost ? ` ${cost}` : ''}`, 256))
        .setURL(card.scryfall_uri)
        .setColor(cardColor(card))
        .setFooter({ text: clip(`${card.set_name} (${card.set.toUpperCase()}) #${card.collector_number} · ${card.rarity}${card.artist ? ` · Illus. ${card.artist}` : ''}`, 2048) });
}

function formatPrice(card, [key, label, prefix, suffix = '']) {
    const value = card.prices?.[key];
    return value ? `${label}: ${prefix}${value}${suffix}` : null;
}

/**
 * Discord embeds for a card. Double-faced cards in the image view come back as two
 * embeds sharing a URL, which Discord shows as one embed with both faces.
 *
 * @param {object} card - Scryfall card object
 * @param {'card'|'image'|'prices'|'legality'|'rulings'} [view]
 * @param {object[]} [rulings] - required for the rulings view
 */
function cardEmbeds(card, view = 'card', rulings = []) {
    const embed = baseEmbed(card);
    const [image, backImage] = cardImages(card, view === 'image' ? 'large' : 'normal');

    if (view === 'image') {
        if (image) embed.setImage(image);
        if (!backImage) return [embed];
        return [embed, new EmbedBuilder().setURL(card.scryfall_uri).setImage(backImage)];
    }

    if (image) embed.setThumbnail(image);

    if (view === 'prices') {
        const lines = PRICES.map(price => formatPrice(card, price)).filter(Boolean);
        embed.setDescription(lines.length ? lines.join('\n') : 'No price data for this printing.');
    } else if (view === 'legality') {
        embed.addFields(FORMATS
            .filter(([key]) => card.legalities?.[key])
            .map(([key, label]) => ({ name: label, value: LEGALITY_LABELS[card.legalities[key]] || card.legalities[key], inline: true })));
    } else if (view === 'rulings') {
        const text = rulings.length
            ? rulings.map(r => `• *${r.published_at}:* ${r.comment}`).join('\n\n')
            : 'No rulings for this card.';
        embed.setDescription(clip(text, 4096));
    } else {
        embed.setDescription(clip(cardText(card), 4096));
    }
    return [embed];
}

function plainText(card) {
    const all = faces(card);
    return all.map(face => [
        all.length > 1 && `${face.name} ${face.mana_cost || ''}`.trim(),
        face.type_line,
        face.oracle_text,
        stats(face)
    ].filter(Boolean).join('\n')).join('\n//\n');
}

/** A compact, model-friendly summary of a card. */
function summarizeCard(card, { full = false } = {}) {
    const summary = {
        name: card.name,
        manaCost: manaCost(card) || null,
        typeLine: card.type_line,
        text: clip(plainText(card), full ? 3000 : 300),
        set: `${card.set_name} (${card.set.toUpperCase()})`,
        rarity: card.rarity,
        priceUsd: card.prices?.usd || card.prices?.usd_foil || null,
        url: card.scryfall_uri
    };
    if (full) {
        summary.colorIdentity = card.color_identity;
        summary.releasedAt = card.released_at;
        summary.artist = card.artist;
        summary.prices = Object.fromEntries(Object.entries(card.prices || {}).filter(([, v]) => v));
        summary.legalities = Object.fromEntries(FORMATS
            .filter(([key]) => card.legalities?.[key])
            .map(([key]) => [key, card.legalities[key]]));
    }
    return summary;
}

/** Scryfall web search link for a query. */
function searchUrl(query) {
    return `https://scryfall.com/search?q=${encodeURIComponent(query)}`;
}

// --- [[card name]] lookups in chat ---

/**
 * Find [[card]] references in a message, Scryfall-bot style:
 *   [[Sol Ring]]  [[Sol Ring|C21]] (set)  [[!Sol Ring]] image  [[$...]] prices
 *   [[#...]] legality  [[?...]] rulings
 * Code blocks and inline code are ignored.
 */
function findCardQueries(content) {
    const text = String(content || '').replace(/```[\s\S]*?```|`[^`\n]*`/g, '');
    const queries = [];
    const seen = new Set();
    for (const match of text.matchAll(/\[\[([^[\]\n]{1,150})\]\]/g)) {
        let raw = match[1].trim();
        const view = VIEW_PREFIXES[raw[0]] || 'card';
        if (VIEW_PREFIXES[raw[0]]) raw = raw.slice(1).trim();
        const [name, set] = raw.split('|').map(part => part.trim());
        if (!name) continue;

        const key = `${name.toLowerCase()}|${(set || '').toLowerCase()}|${view}`;
        if (seen.has(key)) continue;
        seen.add(key);
        queries.push({ name, set: set || undefined, view });
        if (queries.length >= MAX_CARD_QUERIES) break;
    }
    return queries;
}

/** Strip [[card]] references, to tell whether anything else was said. */
function withoutCardQueries(content) {
    return String(content || '').replace(/\[\[[^[\]\n]{1,150}\]\]/g, '').trim();
}

/** A stable identity for "this card, shown this way", used to avoid posting it twice. */
function displayKey(card, view) {
    return `mtg:${card.id}:${view}`;
}

/**
 * Resolve [[card]] queries into embeds, plus a line for each one that failed.
 * @returns {Promise<{embeds: EmbedBuilder[], shownKeys: string[], errors: string[]}>}
 */
async function lookupCardQueries(queries) {
    // In parallel: the rate-limit lanes still space out when each request is sent
    const results = await Promise.all(queries.map(async (query) => {
        try {
            const card = await getCard(query.name, { set: query.set });
            const rulings = query.view === 'rulings' ? await getRulings(card) : [];
            return { embeds: cardEmbeds(card, query.view, rulings), key: displayKey(card, query.view) };
        } catch (error) {
            if (!(error instanceof ScryfallError)) throw error;
            return { error: `**${clip(query.name, 100)}**${query.set ? ` (${clip(query.set, 10)})` : ''}: ${error.message}` };
        }
    }));
    return {
        embeds: results.flatMap(r => r.embeds || []),
        shownKeys: results.filter(r => r.key).map(r => r.key),
        errors: results.filter(r => r.error).map(r => r.error)
    };
}

module.exports = {
    ScryfallError,
    VIEWS,
    getCard,
    searchCards,
    autocomplete,
    getRulings,
    cardEmbeds,
    summarizeCard,
    searchUrl,
    findCardQueries,
    withoutCardQueries,
    displayKey,
    lookupCardQueries,
    // For tests: rate-limit and cache state
    _state: state,
    USER_AGENT
};
