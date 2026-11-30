const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.GEMINI_KEYS = process.env.GEMINI_KEYS || 'test-key';
const scryfall = require('../utils/scryfall');
const conversation = require('../utils/conversation');
const plugin = require('../plugins/scryfallPlugin');

const SHEOLDRED = {
    object: 'card', id: 'd67be074', name: 'Sheoldred, the Apocalypse', mana_cost: '{2}{B}{B}',
    type_line: 'Legendary Creature — Phyrexian Praetor',
    oracle_text: 'Deathtouch\nWhenever you draw a card, you gain 2 life.\nWhenever an opponent draws a card, they lose 2 life.',
    power: '4', toughness: '5', colors: ['B'], color_identity: ['B'],
    set: 'dmu', set_name: 'Dominaria United', collector_number: '107', rarity: 'mythic', artist: 'Chris Rahn',
    scryfall_uri: 'https://scryfall.com/card/dmu/107/sheoldred-the-apocalypse',
    rulings_uri: 'https://api.scryfall.com/cards/d67be074/rulings',
    image_uris: { normal: 'https://cards.scryfall.io/normal/sheol.jpg', large: 'https://cards.scryfall.io/large/sheol.jpg' },
    prices: { usd: '101.09', usd_foil: '107.00', usd_etched: null, eur: '81.65', tix: '7.00' },
    legalities: { standard: 'not_legal', modern: 'legal', commander: 'legal', vintage: 'legal' }
};

const DELVER = {
    object: 'card', id: 'delver1', name: 'Delver of Secrets // Insectile Aberration', layout: 'transform',
    type_line: 'Creature — Human Wizard // Creature — Human Insect', color_identity: ['U'],
    set: 'isd', set_name: 'Innistrad', collector_number: '51', rarity: 'common', artist: 'Nils Hamm',
    scryfall_uri: 'https://scryfall.com/card/isd/51/delver', prices: {}, legalities: {},
    card_faces: [
        { name: 'Delver of Secrets', mana_cost: '{U}', type_line: 'Creature — Human Wizard', oracle_text: 'At the beginning of your upkeep, look at the top card of your library.', power: '1', toughness: '1', colors: ['U'], image_uris: { normal: 'https://cards.scryfall.io/n/front.jpg', large: 'https://cards.scryfall.io/l/front.jpg' } },
        { name: 'Insectile Aberration', mana_cost: '', type_line: 'Creature — Human Insect', oracle_text: 'Flying', power: '3', toughness: '2', colors: ['U'], image_uris: { normal: 'https://cards.scryfall.io/n/back.jpg', large: 'https://cards.scryfall.io/l/back.jpg' } }
    ]
};

// --- fetch stub: records requests, answers from a route table ---

let requests, routes, realFetch;

function jsonResponse(status, body) {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
    requests = [];
    routes = [];
    realFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        requests.push({ url: new URL(url), headers: options.headers, at: Date.now() });
        const route = routes.find(r => r.match(new URL(url)));
        if (!route) throw new Error(`unexpected request ${url}`);
        return jsonResponse(route.status ?? 200, route.body);
    };
    // No rate-limit waits or cached answers leaking between tests
    scryfall._state.cache.clear();
    scryfall._state.lockedUntil = 0;
    for (const lane of Object.values(scryfall._state.lanes)) lane.next = 0;
});

afterEach(() => { globalThis.fetch = realFetch; });

const named = (body, status) => routes.push({ match: u => u.pathname === '/cards/named', body, status });

describe('[[card]] parsing', () => {
    test('names, set codes and view prefixes', () => {
        assert.deepEqual(scryfall.findCardQueries('try [[Sol Ring]] or [[ lightning bolt | lea ]]'), [
            { name: 'Sol Ring', set: undefined, view: 'card' },
            { name: 'lightning bolt', set: 'lea', view: 'card' }
        ]);
        assert.deepEqual(scryfall.findCardQueries('[[!Delver]] [[$Sol Ring]] [[#Sol Ring]] [[?Sol Ring]]').map(q => q.view),
            ['image', 'prices', 'legality', 'rulings']);
    });

    test('ignores code, blanks and duplicates, and caps the count', () => {
        assert.deepEqual(scryfall.findCardQueries('`[[Sol Ring]]` and ```\n[[Opt]]\n``` [[ ]] [[!]]'), []);
        assert.equal(scryfall.findCardQueries('[[Opt]] [[opt]]').length, 1);
        assert.equal(scryfall.findCardQueries('[[a1]] [[a2]] [[a3]] [[a4]] [[a5]] [[a6]] [[a7]]').length, 5);
    });

    test('tells card-only messages apart from ones that say something else', () => {
        assert.equal(scryfall.withoutCardQueries(' [[Sol Ring]] [[Opt]] '), '');
        assert.equal(scryfall.withoutCardQueries('gem is [[Sol Ring]] banned?'), 'gem is  banned?');
    });
});

describe('API client', () => {
    test('sends the headers Scryfall requires and caches the answer', async () => {
        named(SHEOLDRED);
        const card = await scryfall.getCard('sheoldred apoc');
        assert.equal(card.name, 'Sheoldred, the Apocalypse');
        assert.equal(requests[0].url.searchParams.get('fuzzy'), 'sheoldred apoc');
        assert.match(requests[0].headers['User-Agent'], /^GemBot\/\d/);
        assert.equal(requests[0].headers.Accept, 'application/json');

        await scryfall.getCard('sheoldred apoc');
        assert.equal(requests.length, 1, 'second lookup should come from cache');
    });

    test('spaces out card endpoint requests to respect the 2/second limit', async () => {
        routes.push({ match: u => u.pathname === '/cards/named', body: SHEOLDRED });
        await Promise.all([scryfall.getCard('a'), scryfall.getCard('b'), scryfall.getCard('c')]);
        const gaps = requests.slice(1).map((r, i) => r.at - requests[i].at);
        for (const gap of gaps) assert.ok(gap >= 500, `requests only ${gap}ms apart`);
    });

    test('ambiguous names and misses become friendly errors', async () => {
        named({ object: 'error', status: 404, type: 'ambiguous', details: 'Too many cards match ambiguous name “bolt”.' }, 404);
        await assert.rejects(scryfall.getCard('bolt'), (error) => error instanceof scryfall.ScryfallError && error.type === 'ambiguous');
    });

    test('a 429 stops all requests until the lockout passes', async () => {
        named({ object: 'error', status: 429, details: 'slow down' }, 429);
        await assert.rejects(scryfall.getCard('a'), /slow down/i);
        await assert.rejects(scryfall.getCard('b'), /Try again in \d+s/);
        assert.equal(requests.length, 1, 'nothing may be sent during the lockout');
    });

    test('search with no results is an empty list, not an error', async () => {
        routes.push({ match: u => u.pathname === '/cards/search', status: 404, body: { object: 'error', status: 404, details: 'Your query didn’t match any cards.' } });
        const result = await scryfall.searchCards('zzqqxx');
        assert.equal(result.total, 0);
        assert.deepEqual(result.cards, []);
    });

    test('autocomplete never throws and skips 1-character input', async () => {
        assert.deepEqual(await scryfall.autocomplete('l'), []);
        assert.equal(requests.length, 0);
        routes.push({ match: u => u.pathname === '/cards/autocomplete', status: 500, body: { object: 'error', details: 'boom' } });
        assert.deepEqual(await scryfall.autocomplete('light'), []);
    });
});

describe('card embeds', () => {
    test('card view has cost, text, stats, thumbnail and printing', () => {
        const [embed] = scryfall.cardEmbeds(SHEOLDRED).map(e => e.data);
        assert.equal(embed.title, 'Sheoldred, the Apocalypse {2}{B}{B}');
        assert.equal(embed.url, SHEOLDRED.scryfall_uri);
        assert.match(embed.description, /Deathtouch[\s\S]*\*\*4\/5\*\*$/);
        assert.equal(embed.thumbnail.url, SHEOLDRED.image_uris.normal);
        assert.match(embed.footer.text, /Dominaria United \(DMU\) #107 · mythic · Illus\. Chris Rahn/);
    });

    test('double-faced cards show both faces', () => {
        const [embed] = scryfall.cardEmbeds(DELVER).map(e => e.data);
        assert.match(embed.description, /\*\*Delver of Secrets\*\* \{U\}[\s\S]*\*\*Insectile Aberration\*\*[\s\S]*Flying/);
        const images = scryfall.cardEmbeds(DELVER, 'image').map(e => e.data);
        assert.deepEqual(images.map(e => e.image.url), ['https://cards.scryfall.io/l/front.jpg', 'https://cards.scryfall.io/l/back.jpg']);
        assert.equal(images[0].url, images[1].url, 'same URL makes Discord merge them into one embed');
    });

    test('*/* power and toughness cannot break the markdown', () => {
        const [embed] = scryfall.cardEmbeds({ ...SHEOLDRED, power: '*', toughness: '1+*' }).map(e => e.data);
        assert.match(embed.description, /\*\*\\\*\/1\+\\\*\*\*$/);
    });

    test('prices, legality and rulings views', () => {
        assert.match(scryfall.cardEmbeds(SHEOLDRED, 'prices')[0].data.description, /USD: \$101\.09\nUSD foil: \$107\.00\nEUR: €81\.65\nMTGO: 7\.00 tix/);
        const fields = scryfall.cardEmbeds(SHEOLDRED, 'legality')[0].data.fields;
        assert.deepEqual(fields.find(f => f.name === 'Modern'), { name: 'Modern', value: '✅ Legal', inline: true });
        const rulings = [{ published_at: '2022-09-09', comment: 'Sheoldred triggers on each card drawn.' }];
        assert.match(scryfall.cardEmbeds(SHEOLDRED, 'rulings', rulings)[0].data.description, /2022-09-09.*each card drawn/);
    });
});

describe('show_mtg_card tool', () => {
    const show = plugin.find(t => t.name === 'show_mtg_card');

    test('attaches the card to the reply once and returns its data', async () => {
        named(SHEOLDRED);
        const output = conversation.createTurnOutput();
        const first = await show.execute({ name: 'sheoldred' }, null, {}, output);
        assert.equal(first.displayed, true);
        assert.equal(first.card.legalities.modern, 'legal');
        assert.equal(output.embeds.length, 1);

        const again = await show.execute({ name: 'sheoldred' }, null, {}, output);
        assert.equal(again.displayed, false);
        assert.match(again.note, /already shown/);
        assert.equal(output.embeds.length, 1);
    });

    test('does not repeat a card already posted from a [[card]] lookup', async () => {
        named(SHEOLDRED);
        const output = conversation.createTurnOutput([scryfall.displayKey(SHEOLDRED, 'card')]);
        const result = await show.execute({ name: 'sheoldred' }, null, {}, output);
        assert.equal(result.displayed, false);
        assert.equal(output.embeds.length, 0);
    });

    test('ambiguous names come back with a hint instead of throwing', async () => {
        named({ object: 'error', status: 404, type: 'ambiguous', details: 'Too many cards match.' }, 404);
        const result = await show.execute({ name: 'bolt' }, null, {}, conversation.createTurnOutput());
        assert.equal(result.success, false);
        assert.match(result.hint, /search_mtg_cards/);
    });
});
