const fs = require('fs').promises;
const { PermissionsBitField, ChannelType } = require('discord.js');

/**
 * Shared persistence + domain helpers for the tickets plugin.
 *
 * Follows the same whole-file read-modify-write idiom already used for
 * chat_history.json / user_notes.json in events/messageCreate.js.
 */

const MAX_CHANNEL_NAME = 100;

async function readJson(filePath, fallback) {
    try {
        return JSON.parse(await fs.readFile(filePath, 'utf8'));
    } catch (e) {
        return fallback;
    }
}

async function writeJson(filePath, data) {
    await fs.writeFile(filePath, JSON.stringify(data, null, 4));
}

// --- Ticket registry (open_tickets.json) ---

async function readTickets(client) {
    return await readJson(client.configFiles.tickets, {});
}

async function writeTickets(client, data) {
    await writeJson(client.configFiles.tickets, data);
}

// --- Per-guild ticket config (ticket_config.json) ---

async function readTicketConfig(client) {
    const config = await readJson(client.configFiles.ticketConfig, { guilds: {} });
    if (!config.guilds) config.guilds = {};
    return config;
}

async function writeTicketConfig(client, data) {
    await writeJson(client.configFiles.ticketConfig, data);
}

async function getGuildConfig(client, guildId) {
    const config = await readTicketConfig(client);
    return config.guilds[guildId] || { parent_channel_id: null, staff_role_ids: [] };
}

async function setGuildConfig(client, guildId, patch) {
    const config = await readTicketConfig(client);
    const existing = config.guilds[guildId] || { parent_channel_id: null, staff_role_ids: [] };
    config.guilds[guildId] = { ...existing, ...patch };
    await writeTicketConfig(client, config);
    return config.guilds[guildId];
}

/**
 * Make a ticket thread visible to the AI: add it to the in-memory allow-list
 * (so messageCreate.js responds in it immediately, no restart needed), mark it
 * as a ticket channel (so messageCreate.js picks the calmer ticket persona),
 * and persist the allow-list to channel_ids.json so it survives a restart.
 */
async function registerTicketChannel(client, channelId) {
    if (!Array.isArray(client.allowedChannels)) client.allowedChannels = [];
    if (!client.allowedChannels.includes(channelId)) {
        client.allowedChannels.push(channelId);
    }

    if (!client.ticketChannelIds) client.ticketChannelIds = new Set();
    client.ticketChannelIds.add(channelId);

    const data = await readJson(client.configFiles.channels, {});
    if (!Array.isArray(data.allowed_channel_ids)) data.allowed_channel_ids = [];
    if (!data.allowed_channel_ids.includes(channelId)) {
        data.allowed_channel_ids.push(channelId);
        await writeJson(client.configFiles.channels, data);
    }
}

// Ticket staff (Administrator or a configured staff role) is decided in utils/authGate.js.

// --- Parent channel resolution ---

function clampName(name) {
    const cleaned = String(name || 'ticket')
        .toLowerCase()
        .replace(/[^a-z0-9\- ]/g, '')
        .trim()
        .replace(/\s+/g, '-') || 'ticket';
    return cleaned.slice(0, MAX_CHANNEL_NAME);
}

/**
 * Where ticket threads live. Configured channel wins; otherwise adopt an
 * existing #tickets channel; otherwise create one and remember it.
 */
async function resolveParentChannel(client, guild, guildConfig) {
    if (guildConfig && guildConfig.parent_channel_id) {
        const configured = await guild.channels.fetch(guildConfig.parent_channel_id).catch(() => null);
        if (configured && configured.type === ChannelType.GuildText) return configured;
    }

    const existing = guild.channels.cache.find(
        c => c.type === ChannelType.GuildText && c.name.toLowerCase() === 'tickets'
    );
    if (existing) {
        await setGuildConfig(client, guild.id, { parent_channel_id: existing.id });
        return existing;
    }

    if (!guild.members.me) {
        await guild.members.fetch(client.user.id).catch(() => { });
    }
    if (!guild.members.me || !guild.members.me.permissions.has(PermissionsBitField.Flags.ManageChannels)) {
        throw new Error(
            "No tickets channel exists and I lack the 'Manage Channels' permission to create one. " +
            "Grant that permission, or have an admin run configure_tickets with an existing channel ID."
        );
    }

    const created = await guild.channels.create({
        name: 'tickets',
        type: ChannelType.GuildText,
        reason: 'Auto-created to host support ticket threads'
    });
    await setGuildConfig(client, guild.id, { parent_channel_id: created.id });
    return created;
}

/**
 * Verify the bot can actually open and talk in private threads under a parent.
 */
function checkThreadPermissions(guild, parent) {
    const me = guild.members.me;
    if (!me) throw new Error('Bot member not found in guild.');

    const perms = parent.permissionsFor(me);
    if (!perms) throw new Error(`Cannot resolve my permissions in #${parent.name}.`);

    const required = [
        ['ViewChannel', 'View Channel'],
        ['SendMessages', 'Send Messages'],
        ['CreatePrivateThreads', 'Create Private Threads'],
        ['SendMessagesInThreads', 'Send Messages in Threads']
    ];
    const missing = required
        .filter(([flag]) => !perms.has(PermissionsBitField.Flags[flag]))
        .map(([, label]) => label);

    if (missing.length) {
        throw new Error(`I'm missing these permissions in #${parent.name}: ${missing.join(', ')}.`);
    }
}

module.exports = {
    readTickets,
    writeTickets,
    readTicketConfig,
    writeTicketConfig,
    getGuildConfig,
    setGuildConfig,
    registerTicketChannel,
    resolveParentChannel,
    checkThreadPermissions,
    clampName
};
