const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Collection } = require('discord.js');

process.env.GEMINI_KEYS = process.env.GEMINI_KEYS || 'test-key';
const conversation = require('../utils/conversation');
const scryfall = require('../utils/scryfall');
const messageCreate = require('../events/messageCreate');

const BOT_ID = '900000000000000001';
const CHANNEL = '800000000000000001';

let gemCalls, lookups, sent, originals, answer;

function fakeMessage(content, { channelId = CHANNEL, guild = true, attachments = [] } = {}) {
    return {
        id: '1', content,
        author: { id: '2', bot: false },
        guild: guild ? { id: '3' } : null,
        member: null,
        reference: null,
        attachments: new Collection(attachments.map((a, i) => [String(i), a])),
        embeds: [],
        mentions: { has: () => false, repliedUser: null },
        channel: { id: channelId, sendTyping: async () => { }, send: async (m) => sent.push(m), permissionsFor: () => ({ has: () => true }) },
        reply: async (m) => sent.push(m)
    };
}

const TICKET = '800000000000000002';
const client = { user: { id: BOT_ID }, allowedChannels: [CHANNEL, TICKET], ticketChannelIds: new Set([TICKET]) };

beforeEach(() => {
    gemCalls = [];
    lookups = [];
    sent = [];
    answer = { text: 'hi', embeds: [] };
    originals = { respond: conversation.respond, lookup: scryfall.lookupCardQueries };
    conversation.respond = async (turn) => { gemCalls.push(turn); return answer; };
    scryfall.lookupCardQueries = async (queries) => { lookups.push(queries); return { embeds: [], shownKeys: ['mtg:x:card'], errors: [] }; };
});

afterEach(() => {
    conversation.respond = originals.respond;
    scryfall.lookupCardQueries = originals.lookup;
});

describe('when Gem answers', () => {
    test('"gem" must be a word, not part of one', async () => {
        for (const text of ['our management sucks', 'great engagement', 'nice gemstone', 'gemini is cool']) {
            await messageCreate.execute(fakeMessage(text), client);
        }
        assert.equal(gemCalls.length, 0);

        await messageCreate.execute(fakeMessage('hey Gem, you there?'), client);
        assert.equal(gemCalls.length, 1);
    });

    test('ignores channels that are not allowed', async () => {
        await messageCreate.execute(fakeMessage('gem [[Sol Ring]]', { channelId: 'other' }), client);
        assert.equal(gemCalls.length + lookups.length, 0);
    });
});

describe('messages that do not call Gem', () => {
    test('are left alone, without a model call', async () => {
        for (const text of ['what time is it in tokyo', 'lol', 'stop talking do not reply']) {
            await messageCreate.execute(fakeMessage(text), client);
        }
        assert.equal(gemCalls.length, 0);
        assert.equal(sent.length, 0);
    });

    test('a reply to someone else is not a reply to Gem', async () => {
        const reply = fakeMessage('deadass remove it');
        reply.reference = { messageId: '9' };
        reply.mentions.repliedUser = { id: '7' };
        await messageCreate.execute(reply, client);
        assert.equal(gemCalls.length, 0);
    });

    test('"gem", @mentions, replies to Gem, DMs and ticket threads do call her', async () => {
        const mention = fakeMessage('you there?');
        mention.mentions.has = () => true;
        const reply = fakeMessage('why though');
        reply.reference = { messageId: '9' };
        reply.mentions.repliedUser = { id: BOT_ID };
        reply.fetchReference = async () => null;

        const callers = [fakeMessage('hey gem'), mention, reply, fakeMessage('hello', { guild: false }), fakeMessage('my game crashes', { channelId: TICKET })];
        for (const message of callers) {
            await messageCreate.execute(message, client);
        }
        assert.equal(gemCalls.length, 5);
    });

    test('a message with a [[card]] in it only shows the card', async () => {
        await messageCreate.execute(fakeMessage('is [[Sol Ring]] banned in commander?'), client);
        assert.equal(lookups.length, 1);
        assert.equal(gemCalls.length, 0);
    });
});

describe('when Gem says nothing', () => {
    test('nothing is posted', async () => {
        answer = null;
        await messageCreate.execute(fakeMessage('gem stop talking, do not reply'), client);
        assert.equal(gemCalls.length, 1);
        assert.equal(sent.length, 0);
    });
});

describe('[[card]] lookups', () => {
    test('work without mentioning Gem, and do not start a chat', async () => {
        await messageCreate.execute(fakeMessage('[[Sol Ring]]'), client);
        assert.equal(lookups.length, 1);
        assert.equal(gemCalls.length, 0);
    });

    test('a card-only DM gets cards, not a chat reply', async () => {
        await messageCreate.execute(fakeMessage('[[Sol Ring]] [[Opt]]', { guild: false }), client);
        assert.equal(lookups[0].length, 2);
        assert.equal(gemCalls.length, 0);
    });

    test('asking Gem about a card shows it and tells Gem it is already shown', async () => {
        await messageCreate.execute(fakeMessage('gem is [[Sol Ring]] banned in commander?'), client);
        assert.equal(lookups.length, 1);
        assert.equal(gemCalls.length, 1);
        assert.deepEqual(gemCalls[0].alreadyShown, ['mtg:x:card']);
    });
});
