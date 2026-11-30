const fs = require('fs').promises;
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = require('discord.js');
const github = require('./github');
const githubStore = require('./githubStore');
const authGate = require('./authGate');

/**
 * Pull request reminders: a daily nudge in each server's reminder channel,
 * like an assistant checking in on what's waiting for review.
 *
 * The PR list itself is built from GitHub data, never by the model, so links
 * and numbers are always right. Gemini only writes the one-line opener.
 */

const TICK_MS = 60 * 1000;
const MAX_JITTER_MINUTES = 20;
const MAX_LISTED = 15;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const BUTTON_PREFIX = 'prauto';   // custom_id: prauto|owner/name|123
const BUTTONS_PER_ROW = 5;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

function isValidTimezone(timezone) {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: timezone });
        return true;
    } catch (e) {
        return false;
    }
}

// The wall-clock date, weekday and minutes-since-midnight in a timezone.
function localParts(now, timezone) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
        timeZone: timezone, hourCycle: 'h23', weekday: 'short',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
    }).formatToParts(now).map(p => [p.type, p.value]));
    return {
        date: `${parts.year}-${parts.month}-${parts.day}`,
        weekday: WEEKDAYS.indexOf(parts.weekday),
        minutes: Number(parts.hour) * 60 + Number(parts.minute)
    };
}

// A few minutes late, differently each day, so it doesn't land on the dot like a cron job.
function jitterMinutes(seed) {
    let hash = 0;
    for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    return hash % (MAX_JITTER_MINUTES + 1);
}

/**
 * @returns {string|null} the local date to record as sent, or null if no reminder is due
 */
function dueDate(reminder, guildId, now) {
    const match = TIME.exec(reminder.time || '');
    if (!match || !isValidTimezone(reminder.timezone)) return null;

    const local = localParts(now, reminder.timezone);
    if (reminder.last_sent === local.date) return null;
    if (!(reminder.days || []).includes(local.weekday)) return null;

    const target = Number(match[1]) * 60 + Number(match[2]) + jitterMinutes(`${guildId}:${local.date}`);
    return local.minutes >= target ? local.date : null;
}

// --- Building the reminder ---

// One open PR in the shape the reminder, announcement and buttons all use
function pullEntry(repo, pull, repoInfo, staleDays, now = new Date()) {
    const idleDays = Math.floor((now - new Date(pull.updated_at)) / DAY_MS);
    return {
        repo,
        number: pull.number,
        title: pull.title,
        url: pull.html_url,
        author: pull.user?.login,
        reviewers: (pull.requested_reviewers || []).map(r => r.login),
        head: pull.head?.ref,
        base: pull.base?.ref,
        ageDays: Math.floor((now - new Date(pull.created_at)) / DAY_MS),
        idleDays,
        stale: idleDays >= staleDays,
        autoMerge: github.autoMergeOptions(repoInfo, pull),
        autoMergeOn: Boolean(pull.auto_merge)
    };
}

async function collectPulls(repos, staleDays, now = new Date()) {
    const entries = [];
    for (const repo of repos) {
        const pulls = await github.listPulls(repo, { state: 'open', limit: 50 });
        // Only worth a lookup when there's a PR to offer the button on; a failed lookup just means "link only"
        const repoInfo = pulls.some(p => !p.draft) ? await github.getMergeSettings(repo).catch(() => null) : null;
        for (const pull of pulls) {
            if (!pull.draft) entries.push(pullEntry(repo, pull, repoInfo, staleDays, now));
        }
    }
    // Longest-waiting first
    return entries.sort((a, b) => b.idleDays - a.idleDays);
}

const days = (n) => (n === 0 ? 'today' : n === 1 ? '1 day' : `${n} days`);

function formatPull(pull, mention, showRepo) {
    const waiting = pull.reviewers.length
        ? `waiting on ${pull.reviewers.map(mention).join(', ')}`
        : 'no reviewer assigned';
    const age = pull.ageDays === 0 ? 'opened today' : `open ${days(pull.ageDays)}`;
    const idle = pull.stale ? ` · ⏳ quiet for ${days(pull.idleDays)}` : '';
    const title = pull.title.length > 80 ? `${pull.title.slice(0, 79)}…` : pull.title;
    return `**[${showRepo ? `${pull.repo} ` : ''}#${pull.number}](${pull.url})** ${title}\n` +
        `by ${mention(pull.author)} · ${waiting} · ${age}${idle}`;
}

// One button per listed PR: enable auto-merge where the repo allows it, otherwise a plain link.
function buildButtons(pulls) {
    const buttons = pulls.map(pull => {
        const customId = `${BUTTON_PREFIX}|${pull.repo}|${pull.number}`;
        if (pull.autoMergeOn) {
            return new ButtonBuilder().setCustomId(customId).setLabel(`Auto-merge on · #${pull.number}`)
                .setStyle(ButtonStyle.Success).setDisabled(true);
        }
        if (pull.autoMerge.method && customId.length <= 100) {
            return new ButtonBuilder().setCustomId(customId).setLabel(`Auto-merge #${pull.number}`)
                .setStyle(ButtonStyle.Primary);
        }
        return new ButtonBuilder().setURL(pull.url).setLabel(`Open #${pull.number}`).setStyle(ButtonStyle.Link);
    });

    const rows = [];
    for (let i = 0; i < buttons.length; i += BUTTONS_PER_ROW) {
        rows.push(new ActionRowBuilder().addComponents(buttons.slice(i, i + BUTTONS_PER_ROW)));
    }
    return rows;
}

async function writeOpener(client, pulls) {
    const fallback = pulls.length === 1
        ? 'Quick nudge: one pull request is waiting on a review.'
        : `Quick nudge: ${pulls.length} pull requests are waiting on reviews.`;
    try {
        const geminiManager = require('./geminiManager');
        const persona = await fs.readFile(client.configFiles.persona, 'utf8').catch(() => '');
        const facts = `${pulls.length} open pull request(s), ${pulls.filter(p => p.stale).length} gone quiet, ` +
            `oldest has been open ${days(Math.max(...pulls.map(p => p.ageDays)))}.`;
        const response = await geminiManager.generateContentWithRotation(
            [{ role: 'user', parts: [{ text: `You are posting your regular pull request reminder to the dev channel, like a helpful teammate. ${facts}\n\nWrite ONE short, casual opening sentence in your own voice. The PR list is attached separately, so do not list or name any PRs, people or links. No greetings to specific people, no markdown.` }] }],
            persona,
            { tools: [] }
        );
        const text = (response?.text || '').replace(/\s+/g, ' ').trim();
        return text && text.length <= 300 ? text : fallback;
    } catch (error) {
        return fallback;
    }
}

/**
 * @returns {Promise<{content: string, embeds: EmbedBuilder[], components: ActionRowBuilder[], allowedMentions: object, count: number}|null>}
 *          null when there is nothing worth reminding anyone about
 */
async function buildReminder(client, guildConfig, { opener = writeOpener, now = new Date() } = {}) {
    const pulls = await collectPulls(guildConfig.repos, guildConfig.reminder.stale_days, now);
    if (!pulls.length) return null;

    const discordIdByLogin = new Map(
        Object.entries(guildConfig.users || {}).map(([discordId, login]) => [String(login).toLowerCase(), discordId])
    );
    const mention = (login) => {
        const discordId = discordIdByLogin.get(String(login).toLowerCase());
        return discordId ? `<@${discordId}>` : `\`${login}\``;
    };

    const shown = pulls.slice(0, MAX_LISTED);
    const showRepo = guildConfig.repos.length > 1;
    const embed = new EmbedBuilder()
        .setTitle(`🔔 Open pull requests (${pulls.length})`)
        .setDescription(shown.map(p => formatPull(p, mention, showRepo)).join('\n\n').slice(0, 4096))
        .setTimestamp(now);
    if (pulls.length > shown.length) embed.setFooter({ text: `…and ${pulls.length - shown.length} more` });

    // Mentions inside embeds don't notify, so ping linked reviewers in the message itself
    const reviewers = [...new Set(shown.flatMap(p => p.reviewers)
        .map(login => discordIdByLogin.get(login.toLowerCase())).filter(Boolean))];
    // People who are always pinged on the daily reminder, whether or not they're a requested reviewer
    const standing = guildConfig.reminder.ping_user_ids || [];
    const pinged = [...new Set([...standing, ...reviewers])];
    const intro = await opener(client, pulls);

    return {
        content: pinged.length ? `${intro}\nReview needed from: ${pinged.map(id => `<@${id}>`).join(' ')}` : intro,
        embeds: [embed],
        components: buildButtons(shown),
        allowedMentions: { users: pinged, roles: [], parse: [] },
        count: pulls.length
    };
}

/**
 * Post the reminder to a server's reminder channel.
 * @returns {Promise<{sent: boolean, count: number, channelId?: string, reason?: string}>}
 */
async function sendReminder(client, guildId, guildConfig, options) {
    if (!guildConfig.reminder_channel_id) return { sent: false, count: 0, reason: 'No reminder channel is configured.' };

    const channel = await client.channels.fetch(guildConfig.reminder_channel_id).catch(() => null);
    if (!channel || channel.guildId !== guildId || typeof channel.send !== 'function') {
        return { sent: false, count: 0, reason: 'The configured reminder channel no longer exists in this server.' };
    }

    const reminder = await buildReminder(client, guildConfig, options);
    if (!reminder) return { sent: false, count: 0, reason: 'There are no open pull requests to remind anyone about.' };

    const { count, ...message } = reminder;
    await channel.send(message);
    return { sent: true, count, channelId: channel.id };
}

// --- Auto-merge button ---

const ephemeral = (content) => ({ content, flags: MessageFlags.Ephemeral });

// Mark the clicked button as done so nobody clicks it again
async function markEnabled(message, customId) {
    const number = customId.split('|')[2];
    const rows = message.components.map(row => {
        const copy = ActionRowBuilder.from(row);
        for (const button of copy.components) {
            if (button.data.custom_id === customId) {
                button.setLabel(`Auto-merge on · #${number}`).setStyle(ButtonStyle.Success).setDisabled(true);
            }
        }
        return copy;
    });
    await message.edit({ components: rows });
}

/**
 * Handle a click on an "Auto-merge" button. Same rule as merging through Gem:
 * only GitHub maintainers, and only on repos configured for the server.
 */
async function handleButton(interaction, client) {
    const [, repo, rawNumber] = interaction.customId.split('|');
    const number = Number(rawNumber);

    if (!interaction.inGuild() || !interaction.member) {
        return interaction.reply(ephemeral('This button only works inside a server.'));
    }

    const config = await githubStore.getGuildConfig(client, interaction.guildId);
    if (!config.repos.some(r => r.toLowerCase() === String(repo).toLowerCase()) || !Number.isInteger(number) || number < 1) {
        return interaction.reply(ephemeral("This server isn't set up to work on that repository."));
    }
    if (!authGate.isGithubMaintainer(interaction.member, config)) {
        return interaction.reply(ephemeral('Only GitHub maintainers (server Administrators or a configured maintainer role) can enable auto-merge.'));
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
        const [repoInfo, pull] = await Promise.all([github.getMergeSettings(repo), github.getPull(repo, number)]);
        const options = github.autoMergeOptions(repoInfo, pull);
        if (!options.method) return await interaction.editReply(`Can't enable auto-merge on #${number}: ${options.reason}`);

        await github.enableAutoMerge(repo, number, options.method);
        await interaction.editReply(`Auto-merge is on for ${repo} #${number} (${options.method}). It will merge as soon as its required checks and reviews pass.`);
        await markEnabled(interaction.message, interaction.customId).catch(() => { });
    } catch (error) {
        await interaction.editReply(`Couldn't enable auto-merge on #${number}: ${error.message}`).catch(() => { });
    }
}

const isAutoMergeButton = (interaction) => interaction.isButton() && interaction.customId.startsWith(`${BUTTON_PREFIX}|`);

// --- Scheduler ---

async function tick(client, now = new Date(), options) {
    if (!github.isConfigured()) return;
    const config = await githubStore.readConfig(client);

    for (const guildId of Object.keys(config.guilds)) {
        try {
            const guildConfig = await githubStore.getGuildConfig(client, guildId);
            if (!guildConfig.reminder_channel_id || !guildConfig.repos.length) continue;

            const date = dueDate(guildConfig.reminder, guildId, now);
            if (!date) continue;

            // Record first: a failed send is skipped for the day rather than retried every minute
            await githubStore.setGuildConfig(client, guildId, { reminder: { last_sent: date } });
            const result = await sendReminder(client, guildId, guildConfig, { ...options, now });
            console.log(`[GitHubReminders] ${guildId}: ${result.sent ? `reminded about ${result.count} PR(s)` : result.reason}`);
        } catch (error) {
            console.error(`[GitHubReminders] Reminder failed for guild ${guildId}:`, error.message);
        }
    }
}

let timer = null;

function start(client) {
    if (timer) return;
    timer = setInterval(() => { tick(client).catch(error => console.error('[GitHubReminders]', error)); }, TICK_MS);
    timer.unref();
}

function stop() {
    clearInterval(timer);
    timer = null;
}

module.exports = { pullEntry, formatPull, BUTTON_PREFIX, isAutoMergeButton, handleButton, buildButtons, TIME, isValidTimezone, localParts, dueDate, collectPulls, buildReminder, sendReminder, tick, start, stop };
