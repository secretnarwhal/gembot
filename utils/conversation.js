const fs = require('fs').promises;
const { MessageFlags, embedLength } = require('discord.js');
const geminiManager = require('./geminiManager');
const authGate = require('./authGate');
const { stripEmojis } = require('./emoji');

/**
 * The shared "talk to Gem" engine used by both text triggers (events/messageCreate.js)
 * and the /gem command (commands/gem.js).
 *
 * Context sent to Gemini on every turn:
 *  - long-term notes on the user
 *  - LIVE channel history fetched from Discord (everything people said, not just
 *    the messages that invoked Gem)
 *  - the message being replied to, including its media
 *  - the current prompt, including its media
 */

const HISTORY_LIMIT = parseInt(process.env.CHANNEL_HISTORY_LIMIT, 10) || 100;
const HISTORY_LINE_MAX = 1500;
const MAX_TOOL_ROUNDS = 8;
// Gemini's inline request cap is 20MB and base64 adds ~33%
const MAX_INLINE_BYTES = 14 * 1024 * 1024;
const MAX_TEXT_FILE_CHARS = 50000;
// Discord's per-message embed limits, and how many embeds tools may add to one reply
const MAX_EMBEDS_PER_MESSAGE = 10;
const MAX_EMBED_CHARS_PER_MESSAGE = 6000;
const MAX_EMBEDS_PER_TURN = 10;
// Only ever download from Discord's own CDN / media proxy
const DISCORD_MEDIA_HOST = /(^|\.)discordapp\.(com|net)$/;
// What Gem answers when she decides to say nothing (told to stop, nothing to add)
const SILENT_REPLY = /^\[silent\]$/i;

// Types Gemini accepts as inline media (verified against the API)
const INLINE_MEDIA_TYPES = new Set([
    'image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif', 'image/gif',
    'video/mp4', 'video/mpeg', 'video/mov', 'video/quicktime', 'video/avi', 'video/x-msvideo',
    'video/x-flv', 'video/mpg', 'video/webm', 'video/wmv', 'video/x-ms-wmv', 'video/3gpp',
    'audio/wav', 'audio/x-wav', 'audio/mp3', 'audio/mpeg', 'audio/aiff', 'audio/aac',
    'audio/ogg', 'audio/flac', 'application/pdf'
]);

const TYPES_BY_EXTENSION = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
    heic: 'image/heic', heif: 'image/heif', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
    mpeg: 'video/mpeg', mpg: 'video/mpg', avi: 'video/avi', wmv: 'video/wmv', '3gp': 'video/3gpp',
    mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac', aac: 'audio/aac',
    aiff: 'audio/aiff', pdf: 'application/pdf'
};

// Sent to Gemini as plain text (Gemini rejects e.g. application/json as inline data)
const TEXT_TYPE = /^(text\/|application\/(json|xml|javascript|x-javascript|typescript|x-typescript|yaml|x-yaml|toml|x-sh|x-python|sql|csv|x-httpd-php))/;
const TEXT_EXTENSION = /\.(txt|md|markdown|json|jsonc|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|lua|sh|bash|zsh|ps1|bat|ya?ml|toml|ini|cfg|conf|xml|html?|css|scss|sql|csv|tsv|log|diff|patch)$/i;

// --- Small formatting helpers ---

function formatTime(date) {
    return date.toISOString().replace('T', ' ').substring(0, 16) + ' UTC';
}

function clip(text, max) {
    const value = String(text || '');
    return value.length > max ? `${value.slice(0, max)}… [truncated]` : value;
}

function oneLine(text, max) {
    return clip(String(text || '').replace(/\s+/g, ' ').trim(), max);
}

function normalizeType(contentType, name) {
    const declared = String(contentType || '').split(';')[0].trim().toLowerCase();
    if (declared && declared !== 'application/octet-stream') return declared;
    const extension = String(name || '').split('.').pop().toLowerCase();
    return TYPES_BY_EXTENSION[extension] || declared;
}

function attachmentKind(attachment) {
    if (attachment.duration != null && attachment.waveform) return 'voice message';
    const type = normalizeType(attachment.contentType, attachment.name);
    if (type.startsWith('image/')) return 'image';
    if (type.startsWith('video/')) return 'video';
    if (type.startsWith('audio/')) return 'audio';
    if (type === 'application/pdf') return 'PDF';
    return 'file';
}

function displayName(msg) {
    return msg.member?.displayName || msg.author.displayName || msg.author.username;
}

function authorLabel(msg, botId) {
    if (msg.author.id === botId) {
        const asker = msg.interactionMetadata?.user?.id;
        return asker ? `Gem (you, answering /gem from <@${asker}>)` : 'Gem (you)';
    }
    return `${displayName(msg)} (<@${msg.author.id}>)${msg.author.bot ? ' [bot]' : ''}`;
}

function describeExtras(msg) {
    const extras = [];
    for (const attachment of msg.attachments.values()) extras.push(`[${attachmentKind(attachment)}: ${attachment.name}]`);
    for (const sticker of msg.stickers.values()) extras.push(`[sticker: ${sticker.name}]`);
    for (const embed of msg.embeds.slice(0, 2)) {
        const summary = embed.title || embed.description || embed.url;
        if (summary) extras.push(`[embed: ${oneLine(summary, 150)}]`);
    }
    return extras.join(' ');
}

/**
 * One transcript line. Continuation lines are indented so a multi-line message
 * can't pass itself off as a separate message from someone else.
 */
function formatMessage(msg, botId, byId = new Map()) {
    let header = `[${formatTime(msg.createdAt)}] ${authorLabel(msg, botId)}`;
    if (msg.reference?.messageId) {
        const target = byId.get(msg.reference.messageId);
        header += target
            ? ` ↪ replying to ${displayName(target)}: "${oneLine(target.content, 80)}"`
            : ' ↪ replying to an older message';
    }
    const body = [clip(msg.content, HISTORY_LINE_MAX), describeExtras(msg)].filter(Boolean).join(' ');
    return `${header}: ${(body || '[no text]').replace(/\n/g, '\n    ')}`;
}

// --- Live channel history ---

async function fetchChannelHistory(channel, beforeId, limit) {
    const collected = [];
    let before = beforeId || undefined;
    while (collected.length < limit) {
        const batch = await channel.messages.fetch({ limit: Math.min(100, limit - collected.length), before });
        if (batch.size === 0) break;
        collected.push(...batch.values());
        before = batch.last().id;
        if (batch.size < 100) break;
    }
    return collected.reverse(); // oldest first
}

async function buildHistoryText({ client, channel, beforeId, canReadHistory, excludeIds }) {
    if (!canReadHistory) return 'Not included: the person talking to you cannot read this channel\'s message history.';
    if (!channel?.messages) return 'Not available: I cannot read this channel.';

    let messages;
    try {
        messages = await fetchChannelHistory(channel, beforeId, HISTORY_LIMIT);
    } catch (error) {
        return 'Not available: I cannot read this channel.';
    }

    const visible = messages.filter(msg => !msg.system
        && !msg.flags.has(MessageFlags.Loading)
        && !excludeIds.has(msg.id));
    if (!visible.length) return 'No earlier messages in this channel.';

    const byId = new Map(visible.map(msg => [msg.id, msg]));
    return visible.map(msg => formatMessage(msg, client.user.id, byId)).join('\n');
}

// --- Media ---

async function downloadFromDiscord(url, maxBytes) {
    const { protocol, hostname } = new URL(url);
    if (protocol !== 'https:' || !DISCORD_MEDIA_HOST.test(hostname)) {
        throw new Error('not a Discord CDN URL');
    }
    const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`download failed (HTTP ${response.status})`);
    if (Number(response.headers.get('content-length')) > maxBytes) throw new Error('too large');
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw new Error('too large');
    return { buffer, contentType: response.headers.get('content-type') };
}

/**
 * Turn attachments (and embed images) into Gemini parts, within a shared byte budget.
 * Anything that can't be sent is described in a text note instead of silently vanishing.
 */
async function collectMedia({ attachments = [], embeds = [] }, budget) {
    const parts = [];
    const notes = [];

    for (const attachment of attachments) {
        const type = normalizeType(attachment.contentType, attachment.name);
        const isText = TEXT_TYPE.test(type) || TEXT_EXTENSION.test(attachment.name || '');

        if (!isText && !INLINE_MEDIA_TYPES.has(type)) {
            notes.push(`[${attachment.name}: ${type || 'unknown type'} files can't be viewed]`);
            continue;
        }
        if (attachment.size > budget.remaining) {
            notes.push(`[${attachment.name}: too large to view (${Math.round(attachment.size / 1048576)} MB)]`);
            continue;
        }

        try {
            const { buffer } = await downloadFromDiscord(attachment.url, budget.remaining);
            budget.remaining -= buffer.length;
            if (isText) {
                parts.push({ text: `--- ATTACHED FILE: ${attachment.name} ---\n${clip(buffer.toString('utf8'), MAX_TEXT_FILE_CHARS)}\n--- END FILE ---` });
            } else {
                parts.push({ text: `[Attached ${attachmentKind(attachment)}: ${attachment.name}]` });
                parts.push({ inlineData: { data: buffer.toString('base64'), mimeType: type } });
            }
        } catch (error) {
            notes.push(`[${attachment.name}: couldn't be loaded (${error.message})]`);
        }
    }

    // Link previews, GIF pickers (Tenor) and bot embeds: send the image the user actually sees
    for (const embed of embeds.slice(0, 2)) {
        const url = embed.image?.proxyURL || embed.thumbnail?.proxyURL;
        if (!url) continue;
        try {
            const { buffer, contentType } = await downloadFromDiscord(url, Math.min(budget.remaining, 5 * 1024 * 1024));
            const type = normalizeType(contentType, new URL(url).pathname);
            if (!type.startsWith('image/') || !INLINE_MEDIA_TYPES.has(type)) continue;
            budget.remaining -= buffer.length;
            parts.push({ text: `[Embedded image${embed.title ? `: ${oneLine(embed.title, 100)}` : ''}]` });
            parts.push({ inlineData: { data: buffer.toString('base64'), mimeType: type } });
        } catch (error) {
            // Previews are best-effort
        }
    }

    return { parts, notes };
}

// --- Notes ---

async function readUserNotes(configFiles, userId) {
    try {
        const notesData = JSON.parse(await fs.readFile(configFiles.notes, 'utf8'));
        return notesData[userId] || 'No notes on this user yet.';
    } catch (e) {
        return 'No notes on this user yet.';
    }
}

async function updateNotesWithGemini(userId, userContent, botText, configFiles) {
    const metaPersona = await fs.readFile(configFiles.meta_persona, 'utf8').catch(() => "");

    let existingNotes = "No notes on this user yet.";
    let allNotes = {};
    try {
        allNotes = JSON.parse(await fs.readFile(configFiles.notes, 'utf8'));
        existingNotes = allNotes[userId] || existingNotes;
    } catch (e) { }

    const conciseSummary = `User Prompt: '${userContent.substring(0, 200)}'\nBot Response: '${botText.substring(0, 200)}'`;

    const updatePrompt = `**Existing Notes on User <@${userId}>:**\n${existingNotes}\n\n**Recent Conversation Summary:**\n${conciseSummary}\n\nPlease update the notes based on this new information. Follow your persona guidelines strictly: keep notes under 2000 characters, summarize rather than quote, focus on key facts and personality traits, and maintain the structured format with markdown headings.`;

    try {
        const response = await geminiManager.generateContentWithRotation([updatePrompt], metaPersona, { tools: [] });
        if (response && response.text) {
            let newNotes = response.text.trim();
            if (newNotes.length > 2000) newNotes = newNotes.substring(0, 1997) + "...";
            // Re-read so concurrent conversations don't overwrite each other's notes
            let latest = {};
            try { latest = JSON.parse(await fs.readFile(configFiles.notes, 'utf8')); } catch (e) { }
            latest[userId] = newNotes;
            await fs.writeFile(configFiles.notes, JSON.stringify(latest, null, 4));
        }
    } catch (e) {
        console.error(`Failed to update notes for ${userId}:`, e);
    }
}

// --- The engine ---

/**
 * Gem's system instruction for a channel: the ticket persona in support tickets,
 * otherwise the main persona plus her kaomoji list.
 */
async function readPersona(client, channelId) {
    const configFiles = client.configFiles;
    if (client.ticketChannelIds?.has(channelId)) return fs.readFile(configFiles.ticketPersona, 'utf8').catch(() => "");
    const [persona, kaomoji] = await Promise.all([
        fs.readFile(configFiles.persona, 'utf8').catch(() => ""),
        fs.readFile(configFiles.kaomoji, 'utf8').catch(() => "")
    ]);
    return kaomoji ? `${persona}\n\n${kaomoji}` : persona;
}

/**
 * @param {object} turn
 * @param {import('discord.js').Client} turn.client
 * @param {import('discord.js').User} turn.user - who is talking to Gem (the permission principal)
 * @param {string|null} turn.guildId
 * @param {import('discord.js').Guild|null} turn.guild - null if not in a server, or the bot isn't in it
 * @param {object|null} turn.channel - channel to read live history from (may be null)
 * @param {string} turn.channelId
 * @param {string} turn.content - the prompt text
 * @param {Array} turn.attachments - Discord Attachment objects on the prompt
 * @param {Array} [turn.embeds]
 * @param {import('discord.js').Message|null} turn.referenceMessage - message being replied to
 * @param {string|null} turn.historyBeforeId - fetch history before this message ID (null = latest)
 * @param {Set<string>} [turn.excludeIds] - message IDs to leave out of history
 * @param {boolean} turn.canReadHistory - whether the user may see this channel's history
 * @param {(options: object) => Promise<import('discord.js').Message>} turn.reply - post a message (used for confirmations)
 * @param {string[]} [turn.alreadyShown] - display keys already posted for this message (e.g. [[card]] lookups)
 * @returns {Promise<{text: string, embeds: import('discord.js').EmbedBuilder[]}|null>} Gem's reply, or null if the model returned nothing
 */
async function respond(turn) {
    const { client, user, guild, channelId } = turn;
    const configFiles = client.configFiles;
    const excludeIds = turn.excludeIds || new Set();

    const persona = await readPersona(client, channelId);

    if (turn.referenceMessage) excludeIds.add(turn.referenceMessage.id);
    const [userNotes, historyText] = await Promise.all([
        readUserNotes(configFiles, user.id),
        buildHistoryText({ client, channel: turn.channel, beforeId: turn.historyBeforeId, canReadHistory: turn.canReadHistory, excludeIds })
    ]);

    const now = formatTime(new Date());
    const serverNote = guild
        ? `[System Note: You are currently operating in Server: "${guild.name}" (Guild ID: ${guild.id}). Use this Guild ID for any server-related tool calls.]`
        : turn.guildId
            ? '[System Note: You were invoked as a user-installed app in a server you are not a member of. Server tools are unavailable here.]'
            : '[System Note: This is a private conversation, not a server channel.]';

    const parts = [{
        text: `### My Long-Term Notes on <@${user.id}>:\n${userNotes}\n\n` +
            `--- BEGIN CHANNEL HISTORY (live, most recent messages in this channel, oldest first) ---\n${historyText}\n--- END CHANNEL HISTORY ---\n\n` +
            `[System Note: The current date and time is ${now}. Your training data is older than this, so use web_search for anything current.]\n${serverNote}\n` +
            `[System Note: You never have to answer. If you are told to stop talking, be quiet or not reply, or you have nothing worth adding, answer with exactly [silent] and nothing will be posted.]\n`
    }];

    const budget = { remaining: MAX_INLINE_BYTES };
    const current = await collectMedia({ attachments: turn.attachments, embeds: turn.embeds }, budget);

    if (turn.referenceMessage) {
        const ref = turn.referenceMessage;
        const refMedia = await collectMedia({ attachments: [...ref.attachments.values()], embeds: ref.embeds }, budget);
        parts.push({ text: `\n--- THE CURRENT PROMPT IS A REPLY TO THIS MESSAGE ---\n${formatMessage(ref, client.user.id)}` });
        parts.push(...refMedia.parts);
        if (refMedia.notes.length) parts.push({ text: refMedia.notes.join('\n') });
        parts.push({ text: '--- END REPLIED-TO MESSAGE ---' });
    }

    const userContent = turn.content || '[No text, just attachments]';
    const name = turn.member?.displayName || user.displayName || user.username;
    parts.push({ text: `\n--- BEGIN CURRENT USER PROMPT (respond to this) ---\n${name} (<@${user.id}>): ${userContent}` });
    parts.push(...current.parts);
    if (current.notes.length) parts.push({ text: current.notes.join('\n') });
    parts.push({ text: '--- END CURRENT USER PROMPT ---' });

    const contents = [{ role: 'user', parts }];

    // Tool permissions are always evaluated for `user`, no matter what the model,
    // channel history, files or web pages say.
    const output = createTurnOutput(turn.alreadyShown);
    const toolContext = { client, user, guildId: turn.guildId, guild, reply: turn.reply, output };
    let response = await geminiManager.generateContentWithRotation(contents, persona);
    let toolRounds = 0;

    while (response?.functionCalls?.length) {
        if (++toolRounds > MAX_TOOL_ROUNDS) {
            return "I got stuck in a loop of tool calls, so I stopped. Try rephrasing?";
        }
        contents.push(response.candidates[0].content);

        const functionResponses = [];
        for (const call of response.functionCalls) {
            const result = await authGate.executeTool(call, toolContext);
            functionResponses.push({ functionResponse: { name: call.name, response: result } });
        }
        contents.push({ role: 'user', parts: functionResponses });

        response = await geminiManager.generateContentWithRotation(contents, persona);
    }

    if (!response?.text && !output.embeds.length) return null;
    const raw = (response?.text || '').replace(/\[Image of[^\]]+\]/g, '').trim();
    const text = stripEmojis(raw).trim();
    // Saying nothing on purpose, or nothing but emojis
    if (SILENT_REPLY.test(text) || (raw && !text)) return output.embeds.length ? { text: '', embeds: output.embeds } : null;
    const botText = text || (output.embeds.length ? '' : "Done!");

    if (botText) updateNotesWithGemini(user.id, userContent, botText, configFiles).catch(console.error);
    return { text: botText, embeds: output.embeds };
}

/**
 * What tools add to Gem's reply besides text. Passed to every tool as its 4th argument.
 * @param {string[]} [alreadyShown] - display keys already posted, so they aren't repeated
 */
function createTurnOutput(alreadyShown = []) {
    const shown = new Set(alreadyShown);
    const embeds = [];
    return {
        embeds,
        /**
         * Show embeds under Gem's reply.
         * @param {string} key - identifies what is shown, so the same thing is never posted twice
         * @returns {'attached'|'duplicate'|'full'}
         */
        attachEmbeds(key, newEmbeds) {
            if (shown.has(key)) return 'duplicate';
            if (embeds.length + newEmbeds.length > MAX_EMBEDS_PER_TURN) return 'full';
            shown.add(key);
            embeds.push(...newEmbeds);
            return 'attached';
        }
    };
}

/**
 * Split text into Discord-sized chunks, preferring newline boundaries.
 */
function splitMessage(text, max = 2000) {
    const chunks = [];
    let remaining = text;
    while (remaining.length > max) {
        let cut = remaining.lastIndexOf('\n', max);
        if (cut < max / 2) cut = remaining.lastIndexOf(' ', max);
        if (cut < max / 2) cut = max;
        chunks.push(remaining.slice(0, cut));
        remaining = remaining.slice(cut).replace(/^\n/, '');
    }
    if (remaining) chunks.push(remaining);
    return chunks;
}

/**
 * Group embeds into as few messages as Discord allows (10 embeds / 6000 characters each).
 */
function packEmbeds(embeds) {
    const groups = [];
    let group = [];
    let chars = 0;
    for (const embed of embeds) {
        const size = embedLength(embed.data ?? embed);
        if (group.length && (group.length >= MAX_EMBEDS_PER_MESSAGE || chars + size > MAX_EMBED_CHARS_PER_MESSAGE)) {
            groups.push(group);
            group = [];
            chars = 0;
        }
        group.push(embed);
        chars += size;
    }
    if (group.length) groups.push(group);
    return groups;
}

/**
 * Turn reply text + embeds into the list of messages to send, in order.
 * Embeds ride on the last text message where they fit.
 */
function buildReplies(text, embeds = []) {
    const replies = text ? splitMessage(text).map(content => ({ content })) : [];
    const groups = packEmbeds(embeds);
    if (replies.length && groups.length) replies[replies.length - 1].embeds = groups.shift();
    for (const group of groups) replies.push({ embeds: group });
    return replies;
}

module.exports = {
    respond, readPersona, splitMessage, buildReplies, packEmbeds, createTurnOutput,
    formatMessage, collectMedia, normalizeType, HISTORY_LIMIT, SILENT_REPLY
};
