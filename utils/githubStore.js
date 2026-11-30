const fs = require('fs').promises;

/**
 * Persistence for the GitHub plugin, same whole-file JSON idiom as ticketStore.js.
 *
 *  github_config.json  per-server setup: which repos Gem may touch, who counts
 *                      as a maintainer, where and when PR reminders go, which channel is for issues, and
 *                      which Discord user is which GitHub login
 *  github_links.json   Discord message -> GitHub issue, so the same message
 *                      is never filed twice
 */

const DEFAULT_REMINDER = { time: '10:00', timezone: 'UTC', days: [1, 2, 3, 4, 5], stale_days: 3, ping_user_ids: [], last_sent: null };

const DEFAULT_GUILD_CONFIG = {
    repos: [],               // "owner/name"; the first one is the default
    maintainer_role_ids: [],
    reminder_channel_id: null,
    issues_channel_id: null,
    reminder: DEFAULT_REMINDER,
    users: {}                // Discord user ID -> GitHub login
};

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

function withDefaults(guildConfig) {
    return {
        ...DEFAULT_GUILD_CONFIG,
        ...guildConfig,
        reminder: { ...DEFAULT_REMINDER, ...(guildConfig?.reminder || {}) },
        users: { ...(guildConfig?.users || {}) }
    };
}

async function readConfig(client) {
    const config = await readJson(client.configFiles.github, { guilds: {} });
    if (!config.guilds) config.guilds = {};
    return config;
}

async function getGuildConfig(client, guildId) {
    const config = await readConfig(client);
    return withDefaults(config.guilds[guildId]);
}

async function setGuildConfig(client, guildId, patch) {
    const config = await readConfig(client);
    const existing = withDefaults(config.guilds[guildId]);
    config.guilds[guildId] = {
        ...existing,
        ...patch,
        reminder: { ...existing.reminder, ...(patch.reminder || {}) },
        users: patch.users || existing.users
    };
    await writeJson(client.configFiles.github, config);
    return config.guilds[guildId];
}

// --- Discord message -> issue links ---

async function getIssueLink(client, messageId) {
    const links = await readJson(client.configFiles.githubLinks, {});
    return Object.hasOwn(links, messageId) ? links[messageId] : null;
}

async function saveIssueLink(client, messageId, link) {
    const links = await readJson(client.configFiles.githubLinks, {});
    links[messageId] = link;
    await writeJson(client.configFiles.githubLinks, links);
}

module.exports = { DEFAULT_REMINDER, readConfig, getGuildConfig, setGuildConfig, getIssueLink, saveIssueLink };
