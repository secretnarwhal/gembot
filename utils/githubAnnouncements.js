const { EmbedBuilder } = require('discord.js');
const github = require('./github');
const githubStore = require('./githubStore');
const githubReminders = require('./githubReminders');

/**
 * Announces new pull requests and issues as they appear on GitHub: PRs in the
 * server's reminder channel (with the auto-merge / link button), issues in its
 * issues channel. Announcements never ping anyone; pings are for the daily
 * reminder only.
 *
 * GitHub is polled rather than pushed to us, so there is no webhook to set up.
 * What has been announced is remembered per server and repo, so a restart
 * never repeats anything. The first time a repo is seen, everything already
 * open is announced once.
 */

const POLL_MS = 2 * 60 * 1000;
const MAX_PER_POLL = 10;       // a burst beyond this is announced on the next polls
const MAX_REMEMBERED = 500;
const NO_PINGS = { parse: [] };

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

async function readSeen(client) {
    try {
        return JSON.parse(await require('fs').promises.readFile(client.configFiles.githubSeen, 'utf8'));
    } catch (e) {
        return {};
    }
}

const writeSeen = (client, seen) =>
    require('fs').promises.writeFile(client.configFiles.githubSeen, JSON.stringify(seen, null, 4));

async function fetchChannel(client, guildId, channelId) {
    if (!channelId) return null;
    const channel = await client.channels.fetch(channelId).catch(() => null);
    return channel && channel.guildId === guildId && typeof channel.send === 'function' ? channel : null;
}

function issueEmbed(repo, issue, mention) {
    const labels = (issue.labels || []).map(l => l.name || l).filter(Boolean);
    const body = (issue.body || '').replace(/\r/g, '').trim();
    return new EmbedBuilder()
        .setTitle(clip(`🐛 ${repo} #${issue.number}: ${issue.title}`, 256))
        .setURL(issue.html_url)
        .setDescription(clip(body, 500) || '*No description.*')
        .addFields({ name: 'Opened by', value: mention(issue.user?.login), inline: true },
            ...(labels.length ? [{ name: 'Labels', value: clip(labels.join(', '), 200), inline: true }] : []))
        .setTimestamp(new Date(issue.created_at));
}

function pullEmbed(entry, mention, now) {
    const embed = new EmbedBuilder()
        .setTitle('🔀 New pull request')
        .setDescription(githubReminders.formatPull({ ...entry, stale: false }, mention, true))
        .setTimestamp(now);
    if (entry.head && entry.base) embed.setFooter({ text: `${entry.head} → ${entry.base}` });
    return embed;
}

/**
 * Announce whatever is new for one server. Returns how many posts went out.
 */
async function announceGuild(client, guildId, guildConfig, seen, now = new Date()) {
    const prChannel = await fetchChannel(client, guildId, guildConfig.reminder_channel_id);
    const issueChannel = await fetchChannel(client, guildId, guildConfig.issues_channel_id);
    if (!prChannel && !issueChannel) return 0;

    const discordIdByLogin = new Map(
        Object.entries(guildConfig.users || {}).map(([discordId, login]) => [String(login).toLowerCase(), discordId])
    );
    const mention = (login) => {
        const discordId = discordIdByLogin.get(String(login).toLowerCase());
        return discordId ? `<@${discordId}>` : `\`${login}\``;
    };

    let posted = 0;
    for (const repo of guildConfig.repos) {
        const key = `${guildId}:${repo.toLowerCase()}`;
        const state = seen[key] || { prs: [], issues: [] };
        const known = { prs: new Set(state.prs), issues: new Set(state.issues) };

        if (prChannel) {
            const pulls = (await github.listPulls(repo, { state: 'open', limit: 50 }))
                .filter(pull => !pull.draft && !known.prs.has(pull.number))
                .sort((a, b) => a.number - b.number).slice(0, MAX_PER_POLL);
            const repoInfo = pulls.length ? await github.getMergeSettings(repo).catch(() => null) : null;
            for (const pull of pulls) {
                known.prs.add(pull.number);
                seen[key] = { prs: [...known.prs].slice(-MAX_REMEMBERED), issues: [...known.issues].slice(-MAX_REMEMBERED) };
                await writeSeen(client, seen);   // remember first: a failed send is skipped, not repeated every poll

                const entry = githubReminders.pullEntry(repo, pull, repoInfo, guildConfig.reminder.stale_days, now);
                await prChannel.send({
                    embeds: [pullEmbed(entry, mention, now)],
                    components: githubReminders.buildButtons([entry]),
                    allowedMentions: NO_PINGS
                });
                posted++;
            }
        }

        if (issueChannel) {
            const issues = (await github.listIssues(repo, { state: 'open', limit: 50 }))
                .filter(issue => !known.issues.has(issue.number))
                .sort((a, b) => a.number - b.number).slice(0, MAX_PER_POLL);
            for (const issue of issues) {
                known.issues.add(issue.number);
                seen[key] = { prs: [...known.prs].slice(-MAX_REMEMBERED), issues: [...known.issues].slice(-MAX_REMEMBERED) };
                await writeSeen(client, seen);

                await issueChannel.send({ embeds: [issueEmbed(repo, issue, mention)], allowedMentions: NO_PINGS });
                posted++;
            }
        }
    }
    return posted;
}

async function tick(client, now = new Date()) {
    if (!github.isConfigured()) return;
    const config = await githubStore.readConfig(client);
    const seen = await readSeen(client);

    for (const guildId of Object.keys(config.guilds)) {
        try {
            const guildConfig = await githubStore.getGuildConfig(client, guildId);
            if (!guildConfig.repos.length) continue;
            const posted = await announceGuild(client, guildId, guildConfig, seen, now);
            if (posted) console.log(`[GitHubAnnouncements] ${guildId}: announced ${posted} new item(s)`);
        } catch (error) {
            console.error(`[GitHubAnnouncements] Failed for guild ${guildId}:`, error.message);
        }
    }
}

let timer = null;

function start(client) {
    if (timer) return;
    const run = () => tick(client).catch(error => console.error('[GitHubAnnouncements]', error));
    timer = setInterval(run, POLL_MS);
    timer.unref();
    run();
}

function stop() {
    clearInterval(timer);
    timer = null;
}

module.exports = { announceGuild, tick, start, stop };
