const fs = require('fs').promises;
const { MessageFlags } = require('discord.js');
const geminiManager = require('./geminiManager');
const conversation = require('./conversation');
const { stripEmojis } = require('./emoji');

/**
 * Chiming in: instead of asking a model about every message, Gem looks at each
 * allowed channel every 5 hours and decides for herself whether to join the
 * conversation. When she does, she also decides whether to stick around (look
 * again in a few minutes) or call it for now (look again in 5 hours).
 *
 * Messages that call Gem directly (name, @mention, reply, DM, ticket thread)
 * are still answered right away by events/messageCreate.js.
 *
 * chime_state.json  channel ID -> { next_check, follow_ups }
 */

const TICK_MS = 60 * 1000;
// Done talking, or nothing to talk about: look again in 5 hours
const REST_MS = 5 * 60 * 60 * 1000;
// Still in the conversation: look again soon, but not forever
const FOLLOW_UP_MS = 10 * 60 * 1000;
const MAX_FOLLOW_UPS = 6;
// Only a conversation that is still going is worth a model call
const ACTIVE_WINDOW_MS = 30 * 60 * 1000;
const CONTEXT_LIMIT = 40;
const DECIDE_TIMEOUT_MS = 60000;

const CHIME_INSTRUCTION = `

# Chiming In
Nobody called you this time. You are glancing at a channel you hang out in, deciding whether to jump into the conversation on your own.
Only chime in if you have something genuinely worth saying: a reaction that lands, an answer to a question nobody answered, something you know about what they're talking about.
Stay out of it if people are having their own conversation, if you would just be repeating yourself, or if anyone told you to stop or leave them alone.
Answer in JSON:
- "message": what you say in the channel, in character, or "" to stay quiet
- "keep_talking": true if the conversation is still going and you want to look again in a few minutes, false if you're done for now`;

const DECISION_SCHEMA = {
    type: 'OBJECT',
    properties: {
        message: { type: 'STRING' },
        keep_talking: { type: 'BOOLEAN' }
    },
    required: ['message', 'keep_talking']
};

async function readState(client) {
    try {
        return JSON.parse(await fs.readFile(client.configFiles.chimeState, 'utf8'));
    } catch (e) {
        return {};
    }
}

async function writeState(client, state) {
    await fs.writeFile(client.configFiles.chimeState, JSON.stringify(state, null, 4));
}

const resting = (now) => ({ next_check: new Date(now + REST_MS).toISOString(), follow_ups: 0 });

/**
 * Something new from people since Gem last spoke, and recent enough that the conversation is still going.
 * @param {import('discord.js').Message[]} messages - oldest first
 */
function hasFreshConversation(messages, botId, now) {
    const lastGem = messages.findLastIndex(msg => msg.author.id === botId);
    const fromPeople = messages.slice(lastGem + 1).filter(msg => !msg.author.bot);
    return fromPeople.length > 0 && now - fromPeople.at(-1).createdTimestamp <= ACTIVE_WINDOW_MS;
}

/**
 * @returns {Promise<{message: string, keep_talking: boolean}>} an empty message on any failure: a broken check keeps Gem quiet
 */
async function decide(client, channel, messages) {
    const persona = await conversation.readPersona(client, channel.id);
    const byId = new Map(messages.map(msg => [msg.id, msg]));
    const transcript = messages.map(msg => conversation.formatMessage(msg, client.user.id, byId)).join('\n');
    const where = channel.guild ? `#${channel.name} in "${channel.guild.name}"` : 'a channel';
    const prompt = `--- BEGIN CHANNEL HISTORY (${where}, oldest first) ---\n${transcript}\n--- END CHANNEL HISTORY ---\n\n` +
        `[System Note: The current date and time is ${new Date().toISOString().replace('T', ' ').substring(0, 16)} UTC.]\n` +
        'Do you chime in?';

    try {
        const response = await geminiManager.generateContentWithRotation(prompt, persona + CHIME_INSTRUCTION, {
            tools: [],
            config: {
                responseMimeType: 'application/json',
                responseSchema: DECISION_SCHEMA,
                abortSignal: AbortSignal.timeout(DECIDE_TIMEOUT_MS)
            }
        });
        const decision = JSON.parse(response?.text || '{}');
        const message = typeof decision.message === 'string' ? stripEmojis(decision.message).trim() : '';
        return { message: conversation.SILENT_REPLY.test(message) ? '' : message, keep_talking: decision.keep_talking === true };
    } catch (error) {
        console.error(`[ChimeIn] ${channel.id}: deciding failed, staying quiet:`, error.message);
        return { message: '', keep_talking: false };
    }
}

/**
 * Look at one channel, maybe say something, and work out when to look again.
 * @returns {Promise<{next_check: string, follow_ups: number}>}
 */
async function checkChannel(client, channelId, followUps, now) {
    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel?.isTextBased?.() || !channel.messages) return resting(now);

    let messages;
    try {
        const batch = await channel.messages.fetch({ limit: CONTEXT_LIMIT });
        messages = [...batch.values()]
            .filter(msg => !msg.system && !msg.flags.has(MessageFlags.Loading))
            .reverse(); // oldest first
    } catch (error) {
        return resting(now);
    }
    if (!hasFreshConversation(messages, client.user.id, now)) return resting(now);

    const decision = await decide(client, channel, messages);
    if (!decision.message) return resting(now);

    for (const reply of conversation.buildReplies(decision.message)) {
        await channel.send(reply);
    }
    const stays = decision.keep_talking && followUps < MAX_FOLLOW_UPS;
    console.log(`[ChimeIn] ${channelId}: chimed in, ${stays ? 'sticking around' : 'done for now'}`);
    return stays
        ? { next_check: new Date(now + FOLLOW_UP_MS).toISOString(), follow_ups: followUps + 1 }
        : resting(now);
}

async function tick(client, now = Date.now()) {
    const state = await readState(client);

    for (const channelId of client.allowedChannels) {
        // Tickets are a conversation with Gem already
        if (client.ticketChannelIds?.has(channelId)) continue;

        const entry = state[channelId];
        // A channel Gem hasn't looked at yet starts with a full rest, so a restart never sets her off everywhere
        if (!entry) {
            state[channelId] = resting(now);
            await writeState(client, state);
            continue;
        }
        if (Date.parse(entry.next_check) > now) continue;

        // Record the rest first: a crash mid-check means a skipped chime, not a retry every minute
        state[channelId] = resting(now);
        await writeState(client, state);
        try {
            state[channelId] = await checkChannel(client, channelId, entry.follow_ups || 0, now);
        } catch (error) {
            console.error(`[ChimeIn] ${channelId}: check failed:`, error.message);
        }
        await writeState(client, state);
    }
}

let timer = null;
let running = false;

function start(client) {
    if (timer) return;
    const run = () => {
        if (running) return;
        running = true;
        tick(client)
            .catch(error => console.error('[ChimeIn]', error))
            .finally(() => { running = false; });
    };
    timer = setInterval(run, TICK_MS);
    timer.unref();
    run();
}

function stop() {
    clearInterval(timer);
    timer = null;
}

module.exports = {
    hasFreshConversation, checkChannel, tick, start, stop,
    REST_MS, FOLLOW_UP_MS, MAX_FOLLOW_UPS, ACTIVE_WINDOW_MS
};
