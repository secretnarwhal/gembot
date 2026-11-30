const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Collection, MessageFlagsBitField } = require('discord.js');

process.env.GEMINI_KEYS = process.env.GEMINI_KEYS || 'test-key';
const geminiManager = require('../utils/geminiManager');
const chimeIn = require('../utils/chimeIn');

const BOT_ID = '900000000000000001';
const CHANNEL = '800000000000000001';
const TICKET = '800000000000000002';
const NOW = Date.parse('2026-10-25T00:30:00Z');
const MINUTE = 60 * 1000;

let calls, decision, sent, history, original, dir, client;

function fakeMessage(id, content, { minutesAgo = 1, authorId = '2', bot = false } = {}) {
    return {
        id, content, system: false,
        createdAt: new Date(NOW - minutesAgo * MINUTE),
        createdTimestamp: NOW - minutesAgo * MINUTE,
        author: { id: authorId, bot, username: `user${authorId}`, displayName: `user${authorId}` },
        member: null, reference: null,
        attachments: new Collection(), stickers: new Collection(), embeds: [],
        flags: new MessageFlagsBitField(0), interactionMetadata: null
    };
}
const gem = (id, content, minutesAgo) => fakeMessage(id, content, { minutesAgo, authorId: BOT_ID, bot: true });

const fakeChannel = {
    id: CHANNEL, name: 'general', guild: { name: 'test server' },
    isTextBased: () => true,
    // Discord returns newest first
    messages: { fetch: async () => new Collection([...history].reverse().map(msg => [msg.id, msg])) },
    send: async (message) => sent.push(message)
};

const state = () => JSON.parse(fs.readFileSync(client.configFiles.chimeState, 'utf8'));
const setState = (value) => fs.writeFileSync(client.configFiles.chimeState, JSON.stringify(value));
const due = { next_check: new Date(NOW - MINUTE).toISOString(), follow_ups: 0 };

beforeEach(() => {
    calls = [];
    sent = [];
    history = [];
    decision = { message: 'lmao', keep_talking: false };
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chime-'));
    fs.writeFileSync(path.join(dir, 'persona.txt'), 'You are Gem.');
    client = {
        user: { id: BOT_ID },
        allowedChannels: [CHANNEL, TICKET],
        ticketChannelIds: new Set([TICKET]),
        configFiles: { persona: path.join(dir, 'persona.txt'), chimeState: path.join(dir, 'chime_state.json') },
        channels: { fetch: async (id) => (id === CHANNEL ? fakeChannel : null) }
    };
    original = geminiManager.generateContentWithRotation;
    geminiManager.generateContentWithRotation = async (contents, instruction, options) => {
        calls.push({ contents, instruction, options });
        return { text: JSON.stringify(decision) };
    };
});

afterEach(() => {
    geminiManager.generateContentWithRotation = original;
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('chiming in', () => {
    test('a channel seen for the first time waits a full rest, without a model call', async () => {
        history = [fakeMessage('1', 'anyone up?')];
        await chimeIn.tick(client, NOW);
        assert.equal(calls.length, 0);
        assert.equal(Date.parse(state()[CHANNEL].next_check), NOW + chimeIn.REST_MS);
        assert.equal(state()[TICKET], undefined, 'ticket threads are not on the schedule');
    });

    test('nothing happens before the timer is up', async () => {
        setState({ [CHANNEL]: { next_check: new Date(NOW + MINUTE).toISOString(), follow_ups: 0 } });
        history = [fakeMessage('1', 'anyone up?')];
        await chimeIn.tick(client, NOW);
        assert.equal(calls.length, 0);
    });

    test('a quiet or stale channel is skipped without a model call, and rests 5 hours', async () => {
        for (const messages of [
            [],
            [fakeMessage('1', 'night all', { minutesAgo: 120 })],
            [fakeMessage('1', 'what do yall think'), gem('2', 'i think ur wrong', 0)]
        ]) {
            history = messages;
            setState({ [CHANNEL]: due });
            await chimeIn.tick(client, NOW);
            assert.equal(Date.parse(state()[CHANNEL].next_check), NOW + chimeIn.REST_MS);
        }
        assert.equal(calls.length, 0);
        assert.equal(sent.length, 0);
    });

    test('Gem can look and stay quiet', async () => {
        decision = { message: '', keep_talking: true };
        history = [fakeMessage('1', 'u coming tonight?'), fakeMessage('2', 'ya at 9', { authorId: '3' })];
        setState({ [CHANNEL]: due });
        await chimeIn.tick(client, NOW);
        assert.equal(calls.length, 1);
        assert.equal(sent.length, 0);
        assert.equal(Date.parse(state()[CHANNEL].next_check), NOW + chimeIn.REST_MS);
    });

    test('she sees the conversation, with her persona and no tools', async () => {
        history = [fakeMessage('1', 'is a hot dog a sandwich'), gem('2', 'no', 20), fakeMessage('3', 'gem is wrong')];
        setState({ [CHANNEL]: due });
        await chimeIn.tick(client, NOW);
        const [{ contents, instruction, options }] = calls;
        assert.match(contents, /hot dog[\s\S]*Gem \(you\): no[\s\S]*gem is wrong/);
        assert.match(instruction, /^You are Gem\.[\s\S]*Chiming In/);
        assert.deepEqual(options.tools, []);
        assert.equal(options.config.responseMimeType, 'application/json');
        assert.deepEqual(sent, [{ content: 'lmao' }]);
    });

    test('her message never has emojis in it', async () => {
        decision = { message: `pineapple, fight me ${String.fromCodePoint(0x1F355, 0x2728)} (¬‿¬)`, keep_talking: false };
        history = [fakeMessage('1', 'whats the best pizza topping')];
        setState({ [CHANNEL]: due });
        await chimeIn.tick(client, NOW);
        assert.deepEqual(sent, [{ content: 'pineapple, fight me (¬‿¬)' }]);
    });

    test('done talking rests 5 hours; sticking around looks again soon', async () => {
        history = [fakeMessage('1', 'whats the best pizza topping')];
        setState({ [CHANNEL]: due });
        await chimeIn.tick(client, NOW);
        assert.equal(Date.parse(state()[CHANNEL].next_check), NOW + chimeIn.REST_MS);

        decision = { message: 'pineapple, fight me', keep_talking: true };
        setState({ [CHANNEL]: due });
        await chimeIn.tick(client, NOW);
        assert.deepEqual(state()[CHANNEL], { next_check: new Date(NOW + chimeIn.FOLLOW_UP_MS).toISOString(), follow_ups: 1 });
    });

    test('she cannot stick around forever', async () => {
        decision = { message: 'and another thing', keep_talking: true };
        history = [fakeMessage('1', 'go on')];
        setState({ [CHANNEL]: { ...due, follow_ups: chimeIn.MAX_FOLLOW_UPS } });
        await chimeIn.tick(client, NOW);
        assert.equal(sent.length, 1);
        assert.deepEqual(state()[CHANNEL], { next_check: new Date(NOW + chimeIn.REST_MS).toISOString(), follow_ups: 0 });
    });

    test('[silent], bad JSON or a failed call all mean quiet and a full rest', async (t) => {
        t.mock.method(console, 'error', () => { });
        history = [fakeMessage('1', 'hello?')];
        const answers = [
            async () => ({ text: JSON.stringify({ message: '[silent]', keep_talking: true }) }),
            async () => ({ text: 'sure!' }),
            async () => { throw new Error('All Gemini API keys exhausted.'); }
        ];
        for (const answer of answers) {
            geminiManager.generateContentWithRotation = answer;
            setState({ [CHANNEL]: due });
            await chimeIn.tick(client, NOW);
            assert.equal(Date.parse(state()[CHANNEL].next_check), NOW + chimeIn.REST_MS);
        }
        assert.equal(sent.length, 0);
    });
});
