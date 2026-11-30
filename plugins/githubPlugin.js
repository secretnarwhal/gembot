const { PermissionsBitField } = require('discord.js');
const github = require('../utils/github');
const githubStore = require('../utils/githubStore');
const githubReminders = require('../utils/githubReminders');

/**
 * GitHub for Gem: issues, pull requests, branches and PR reminders.
 *
 * Who may do what is decided in utils/authGate.js. By the time a tool runs,
 * the gate has pinned args.repo to one of the repos configured for the server
 * and passed its decision in as `grant`.
 *
 * What Gem may never do (delete a repository, delete main/dev) is enforced in
 * utils/github.js, underneath every call made here.
 */

const MESSAGE_LINK = /discord(?:app)?\.com\/channels\/(\d{17,20})\/(\d{17,20})\/(\d{17,20})/;
const MAX_BODY = 60000;
const MERGE_METHODS = new Set(['merge', 'squash', 'rebase']);

const guildIdParam = { type: 'string', description: 'The ID of the guild/server this conversation is in.' };
const repoParam = { type: 'string', description: 'Repository as "owner/name". Leave out to use the server\'s default repository.' };

const strings = (value) => (Array.isArray(value) ? value.map(v => String(v).trim()).filter(Boolean) : undefined);
const logins = (list) => (list || []).map(u => u.login);

// Every tool reports failures the same way, so the model can relay them.
const tool = (definition) => ({
    ...definition,
    execute: async (...params) => {
        try {
            if (!github.isConfigured()) {
                return { success: false, error: 'GitHub is not connected: GITHUB_TOKEN is missing from .env.' };
            }
            return await definition.execute(...params);
        } catch (error) {
            return { success: false, error: error.message };
        }
    }
});

function issueNumber(value) {
    const number = Number(value);
    if (!Number.isInteger(number) || number < 1) throw new Error(`"${value}" is not a valid issue or pull request number.`);
    return number;
}

// Marks text Gem posts to GitHub with the Discord user who asked for it.
function signature(grant) {
    return `\n\n---\n*Posted by Gem on behalf of Discord user ${grant.member.user.tag} in ${grant.guild.name}.*`;
}

const summarizeIssue = (issue) => ({
    number: issue.number,
    title: issue.title,
    state: issue.state,
    url: issue.html_url,
    author: issue.user?.login,
    labels: (issue.labels || []).map(l => l.name || l),
    assignees: logins(issue.assignees),
    comments: issue.comments,
    updatedAt: issue.updated_at
});

const summarizePull = (pull) => ({
    number: pull.number,
    title: pull.title,
    state: pull.merged_at ? 'merged' : pull.state,
    draft: pull.draft,
    url: pull.html_url,
    author: pull.user?.login,
    head: pull.head?.ref,
    base: pull.base?.ref,
    requestedReviewers: logins(pull.requested_reviewers),
    createdAt: pull.created_at,
    updatedAt: pull.updated_at
});

/**
 * Fetch the Discord message an issue is being filed from. The person asking
 * must be able to read it themselves, so Gem can't be used to copy a private
 * channel into an issue.
 */
async function fetchSourceMessage(client, grant, messageLink) {
    const match = MESSAGE_LINK.exec(String(messageLink));
    if (!match) throw new Error('messageLink must be a Discord message link (right-click a message → Copy Message Link).');
    const [, guildId, channelId, messageId] = match;
    if (guildId !== grant.guild.id) throw new Error('That message is from a different server.');

    const channel = await client.channels.fetch(channelId).catch(() => null);
    const required = [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.ReadMessageHistory];
    if (!channel || channel.guildId !== grant.guild.id || !channel.permissionsFor(grant.member)?.has(required)) {
        throw new Error("You can't file an issue from a message in a channel you can't read.");
    }

    const message = await channel.messages.fetch(messageId).catch(() => null);
    if (!message) throw new Error('That message no longer exists.');
    return message;
}

function describeSourceMessage(message) {
    const author = message.member?.displayName || message.author.username;
    const quoted = (message.content || '*No text content*').split('\n').map(line => `> ${line}`).join('\n');
    let text = `\n\n### Discord context\n` +
        `**Reported by:** ${author} (${message.author.tag})\n` +
        `**Channel:** #${message.channel.name}\n` +
        `**Message:** ${message.url}\n` +
        `**Sent:** ${message.createdAt.toISOString().replace('T', ' ').slice(0, 16)} UTC\n\n${quoted}`;

    if (message.attachments.size) {
        text += `\n\n**Attachments (${message.attachments.size}):**\n` +
            [...message.attachments.values()].map(a => `- [${a.name}](${a.url})`).join('\n');
    }
    return text;
}

module.exports = [
    // --- Issues ---
    tool({
        name: 'list_github_issues',
        description: 'List issues in the server\'s GitHub repository. Use this to answer "what\'s open?", to find an issue number, or to check for a duplicate before creating a new issue.',
        inputSchema: {
            type: 'object',
            properties: {
                guildId: guildIdParam,
                repo: repoParam,
                state: { type: 'string', description: "'open' (default), 'closed' or 'all'." },
                labels: { type: 'string', description: 'Only issues with these labels, comma-separated.' }
            },
            required: ['guildId']
        },
        execute: async (args) => {
            const issues = await github.listIssues(args.repo, { state: args.state || 'open', labels: args.labels });
            return { success: true, repo: args.repo, count: issues.length, issues: issues.map(summarizeIssue) };
        }
    }),
    tool({
        name: 'get_github_issue',
        description: 'Read one GitHub issue in full: description, labels, assignees and the latest comments.',
        inputSchema: {
            type: 'object',
            properties: {
                guildId: guildIdParam,
                repo: repoParam,
                number: { type: 'integer', description: 'The issue number.' }
            },
            required: ['guildId', 'number']
        },
        execute: async (args) => {
            const number = issueNumber(args.number);
            const [issue, comments] = await Promise.all([
                github.getIssue(args.repo, number),
                github.listComments(args.repo, number)
            ]);
            return {
                success: true,
                repo: args.repo,
                issue: { ...summarizeIssue(issue), isPullRequest: Boolean(issue.pull_request), body: (issue.body || '').slice(0, 6000) },
                comments: comments.map(c => ({ author: c.user?.login, createdAt: c.created_at, body: (c.body || '').slice(0, 1500) }))
            };
        }
    }),
    tool({
        name: 'create_github_issue',
        description: 'Create a new GitHub issue. Use this whenever someone asks you to file, log, track or write up a bug, feature request or task. Write a clear title and a well-structured body yourself from the conversation. If the user gives you a Discord message link to file, pass it as messageLink and its content, author and attachments are added automatically.',
        inputSchema: {
            type: 'object',
            properties: {
                guildId: guildIdParam,
                repo: repoParam,
                title: { type: 'string', description: 'Short, specific issue title.' },
                body: { type: 'string', description: 'Issue description in Markdown: what happens, what was expected, steps to reproduce, any context from the chat.' },
                labels: { type: 'array', items: { type: 'string' }, description: 'Labels to apply, e.g. ["bug"].' },
                assignees: { type: 'array', items: { type: 'string' }, description: 'GitHub usernames to assign.' },
                messageLink: { type: 'string', description: 'Optional link to the Discord message this issue is being filed from.' }
            },
            required: ['guildId', 'title']
        },
        execute: async (args, client, grant) => {
            const title = String(args.title || '').trim();
            if (!title) return { success: false, error: 'An issue title is required.' };

            let body = String(args.body || '').trim();
            let source = null;
            if (args.messageLink) {
                source = await fetchSourceMessage(client, grant, args.messageLink);
                const existing = await githubStore.getIssueLink(client, source.id);
                if (existing) {
                    return { success: false, error: `That message was already filed as issue #${existing.number}: ${existing.url}` };
                }
                body += describeSourceMessage(source);
            }
            body = (body + signature(grant)).slice(0, MAX_BODY);

            const issue = await github.createIssue(args.repo, {
                title: title.slice(0, 256), body, labels: strings(args.labels), assignees: strings(args.assignees)
            });
            if (source) {
                await githubStore.saveIssueLink(client, source.id, {
                    repo: args.repo, number: issue.number, url: issue.html_url, createdAt: new Date().toISOString()
                });
            }
            return { success: true, repo: args.repo, number: issue.number, url: issue.html_url, message: `Created issue #${issue.number}. Share the link with the user.` };
        }
    }),
    tool({
        name: 'update_github_issue',
        description: 'Change an existing GitHub issue: close/resolve it, reopen it, or edit its title, description, labels or assignees. To resolve an issue set state to "closed" (stateReason "completed" when it is done, "not_planned" when it is being dropped) and put a short closing note in comment.',
        inputSchema: {
            type: 'object',
            properties: {
                guildId: guildIdParam,
                repo: repoParam,
                number: { type: 'integer', description: 'The issue number.' },
                state: { type: 'string', description: "'closed' to close/resolve, 'open' to reopen." },
                stateReason: { type: 'string', description: "When closing: 'completed' (default) or 'not_planned'." },
                comment: { type: 'string', description: 'Optional comment to post along with the change, e.g. why it is being closed.' },
                title: { type: 'string', description: 'New title.' },
                body: { type: 'string', description: 'New description. Replaces the existing one.' },
                labels: { type: 'array', items: { type: 'string' }, description: 'Replaces the full label list.' },
                assignees: { type: 'array', items: { type: 'string' }, description: 'Replaces the full assignee list (GitHub usernames).' }
            },
            required: ['guildId', 'number']
        },
        execute: async (args, client, grant) => {
            const number = issueNumber(args.number);
            const fields = {};
            if (args.title) fields.title = String(args.title).slice(0, 256);
            if (args.body) fields.body = String(args.body).slice(0, MAX_BODY);
            if (Array.isArray(args.labels)) fields.labels = strings(args.labels);
            if (Array.isArray(args.assignees)) fields.assignees = strings(args.assignees);
            if (args.state) {
                const state = String(args.state).toLowerCase();
                if (!['open', 'closed'].includes(state)) return { success: false, error: "state must be 'open' or 'closed'." };
                fields.state = state;
                if (state === 'closed') fields.state_reason = args.stateReason === 'not_planned' ? 'not_planned' : 'completed';
            }
            if (!Object.keys(fields).length && !args.comment) return { success: false, error: 'Nothing to change was given.' };

            if (args.comment) await github.createComment(args.repo, number, String(args.comment).slice(0, MAX_BODY) + signature(grant));
            const issue = Object.keys(fields).length
                ? await github.updateIssue(args.repo, number, fields)
                : await github.getIssue(args.repo, number);
            return { success: true, repo: args.repo, issue: summarizeIssue(issue) };
        }
    }),
    tool({
        name: 'comment_on_github',
        description: 'Post a comment on a GitHub issue or pull request.',
        inputSchema: {
            type: 'object',
            properties: {
                guildId: guildIdParam,
                repo: repoParam,
                number: { type: 'integer', description: 'The issue or pull request number.' },
                body: { type: 'string', description: 'The comment, in Markdown.' }
            },
            required: ['guildId', 'number', 'body']
        },
        execute: async (args, client, grant) => {
            const body = String(args.body || '').trim();
            if (!body) return { success: false, error: 'A comment body is required.' };
            const comment = await github.createComment(args.repo, issueNumber(args.number), body.slice(0, MAX_BODY) + signature(grant));
            return { success: true, repo: args.repo, url: comment.html_url };
        }
    }),

    // --- Pull requests ---
    tool({
        name: 'list_github_pull_requests',
        description: 'List pull requests in the server\'s GitHub repository, with who has been asked to review each one. Use this for "what PRs are open?" or "what\'s waiting on me?".',
        inputSchema: {
            type: 'object',
            properties: {
                guildId: guildIdParam,
                repo: repoParam,
                state: { type: 'string', description: "'open' (default), 'closed' or 'all'." }
            },
            required: ['guildId']
        },
        execute: async (args, client, grant) => {
            const pulls = await github.listPulls(args.repo, { state: args.state || 'open' });
            return {
                success: true, repo: args.repo, count: pulls.length,
                pullRequests: pulls.map(summarizePull),
                // Lets the model tell a Discord user which PRs are theirs
                githubLoginsByDiscordId: grant.githubConfig.users
            };
        }
    }),
    tool({
        name: 'get_github_pull_request',
        description: 'Read one pull request in full: description, size, whether it can be merged, and its reviews so far.',
        inputSchema: {
            type: 'object',
            properties: {
                guildId: guildIdParam,
                repo: repoParam,
                number: { type: 'integer', description: 'The pull request number.' }
            },
            required: ['guildId', 'number']
        },
        execute: async (args) => {
            const number = issueNumber(args.number);
            const [pull, reviews] = await Promise.all([github.getPull(args.repo, number), github.listReviews(args.repo, number)]);
            return {
                success: true,
                repo: args.repo,
                pullRequest: {
                    ...summarizePull(pull),
                    body: (pull.body || '').slice(0, 6000),
                    mergeable: pull.mergeable,
                    mergeableState: pull.mergeable_state,
                    commits: pull.commits,
                    changedFiles: pull.changed_files,
                    additions: pull.additions,
                    deletions: pull.deletions
                },
                reviews: reviews.filter(r => r.state !== 'PENDING').map(r => ({ reviewer: r.user?.login, state: r.state, submittedAt: r.submitted_at }))
            };
        }
    }),
    tool({
        name: 'create_github_pull_request',
        description: 'Open a pull request from one branch into another. The head branch must already exist and have commits the base branch does not.',
        inputSchema: {
            type: 'object',
            properties: {
                guildId: guildIdParam,
                repo: repoParam,
                title: { type: 'string', description: 'Pull request title.' },
                head: { type: 'string', description: 'The branch with the changes.' },
                base: { type: 'string', description: 'The branch to merge into. Defaults to the repository\'s default branch.' },
                body: { type: 'string', description: 'Description in Markdown. Mention "Closes #123" to link an issue.' },
                draft: { type: 'boolean', description: 'Open as a draft.' },
                reviewers: { type: 'array', items: { type: 'string' }, description: 'GitHub usernames to request a review from.' }
            },
            required: ['guildId', 'title', 'head']
        },
        execute: async (args, client, grant) => {
            const base = args.base ? github.branchName(args.base) : (await github.getRepo(args.repo)).default_branch;
            const pull = await github.createPull(args.repo, {
                title: String(args.title).slice(0, 256),
                head: github.branchName(args.head),
                base,
                body: (String(args.body || '') + signature(grant)).slice(0, MAX_BODY),
                draft: Boolean(args.draft)
            });
            const reviewers = strings(args.reviewers);
            if (reviewers?.length) await github.requestReviewers(args.repo, pull.number, reviewers);
            return { success: true, repo: args.repo, number: pull.number, url: pull.html_url, message: `Opened pull request #${pull.number} (${pull.head.ref} → ${pull.base.ref}).` };
        }
    }),
    tool({
        name: 'update_github_pull_request',
        description: 'Change an existing pull request: close it without merging, reopen it, request reviewers, or edit its title, description or base branch. This does NOT merge; use merge_github_pull_request for that.',
        inputSchema: {
            type: 'object',
            properties: {
                guildId: guildIdParam,
                repo: repoParam,
                number: { type: 'integer', description: 'The pull request number.' },
                state: { type: 'string', description: "'closed' to close without merging, 'open' to reopen." },
                comment: { type: 'string', description: 'Optional comment to post along with the change.' },
                reviewers: { type: 'array', items: { type: 'string' }, description: 'GitHub usernames to request a review from.' },
                title: { type: 'string', description: 'New title.' },
                body: { type: 'string', description: 'New description. Replaces the existing one.' },
                base: { type: 'string', description: 'New base branch to merge into.' }
            },
            required: ['guildId', 'number']
        },
        execute: async (args, client, grant) => {
            const number = issueNumber(args.number);
            const fields = {};
            if (args.title) fields.title = String(args.title).slice(0, 256);
            if (args.body) fields.body = String(args.body).slice(0, MAX_BODY);
            if (args.base) fields.base = github.branchName(args.base);
            if (args.state) {
                const state = String(args.state).toLowerCase();
                if (!['open', 'closed'].includes(state)) return { success: false, error: "state must be 'open' or 'closed'." };
                fields.state = state;
            }
            const reviewers = strings(args.reviewers);
            if (!Object.keys(fields).length && !reviewers?.length && !args.comment) {
                return { success: false, error: 'Nothing to change was given.' };
            }

            if (args.comment) await github.createComment(args.repo, number, String(args.comment).slice(0, MAX_BODY) + signature(grant));
            if (reviewers?.length) await github.requestReviewers(args.repo, number, reviewers);
            const pull = Object.keys(fields).length
                ? await github.updatePull(args.repo, number, fields)
                : await github.getPull(args.repo, number);
            return { success: true, repo: args.repo, pullRequest: summarizePull(pull) };
        }
    }),
    tool({
        name: 'merge_github_pull_request',
        description: 'Merge a pull request. Check get_github_pull_request beforehand if you are not sure it is approved and mergeable.',
        inputSchema: {
            type: 'object',
            properties: {
                guildId: guildIdParam,
                repo: repoParam,
                number: { type: 'integer', description: 'The pull request number.' },
                method: { type: 'string', description: "'merge' (default), 'squash' or 'rebase'." }
            },
            required: ['guildId', 'number']
        },
        execute: async (args) => {
            const method = String(args.method || 'merge').toLowerCase();
            if (!MERGE_METHODS.has(method)) return { success: false, error: "method must be 'merge', 'squash' or 'rebase'." };
            const result = await github.mergePull(args.repo, issueNumber(args.number), { method });
            return {
                success: true, repo: args.repo, merged: result.merged, sha: result.sha,
                message: result.restoredBranch
                    ? `Merged. The repository auto-deleted the protected "${result.restoredBranch}" branch on merge, so I recreated it at the same commit.`
                    : 'Merged.'
            };
        }
    }),

    // --- Branches ---
    tool({
        name: 'list_github_branches',
        description: 'List the branches in the server\'s GitHub repository.',
        inputSchema: {
            type: 'object',
            properties: { guildId: guildIdParam, repo: repoParam },
            required: ['guildId']
        },
        execute: async (args) => {
            const branches = await github.listBranches(args.repo);
            return {
                success: true, repo: args.repo, count: branches.length,
                branches: branches.map(b => ({ name: b.name, protected: b.protected || github.isProtectedBranch(b.name) }))
            };
        }
    }),
    tool({
        name: 'create_github_branch',
        description: 'Create a new branch in the GitHub repository, starting from an existing branch.',
        inputSchema: {
            type: 'object',
            properties: {
                guildId: guildIdParam,
                repo: repoParam,
                name: { type: 'string', description: 'Name for the new branch, e.g. "feature/login-page".' },
                from: { type: 'string', description: 'Branch to start from. Defaults to the repository\'s default branch.' }
            },
            required: ['guildId', 'name']
        },
        execute: async (args) => {
            const name = github.branchName(args.name);
            if (!name || /\s|\.\.|[~^:?*\[\\]/.test(name)) return { success: false, error: `"${args.name}" is not a valid branch name.` };

            const from = args.from ? github.branchName(args.from) : (await github.getRepo(args.repo)).default_branch;
            const source = await github.getBranchRef(args.repo, from);
            await github.createBranch(args.repo, name, source.object.sha);
            return { success: true, repo: args.repo, branch: name, from, url: `https://github.com/${args.repo}/tree/${name}` };
        }
    }),
    tool({
        name: 'delete_github_branch',
        description: 'Delete a branch from the GitHub repository, e.g. to clean up after a merge. The "main" and "dev" branches can never be deleted.',
        inputSchema: {
            type: 'object',
            properties: {
                guildId: guildIdParam,
                repo: repoParam,
                name: { type: 'string', description: 'The branch to delete.' }
            },
            required: ['guildId', 'name']
        },
        execute: async (args) => {
            const name = github.branchName(args.name);
            await github.deleteBranch(args.repo, name);
            return { success: true, repo: args.repo, message: `Deleted branch "${name}".` };
        }
    }),

    // --- Reminders and setup ---
    tool({
        name: 'send_pr_reminder',
        description: 'Post the pull request reminder to the server\'s reminder channel right now, pinging the people whose review is needed. The same reminder also goes out automatically on the configured schedule.',
        inputSchema: {
            type: 'object',
            properties: { guildId: guildIdParam },
            required: ['guildId']
        },
        execute: async (args, client, grant) => {
            const result = await githubReminders.sendReminder(client, grant.guild.id, grant.githubConfig);
            if (!result.sent) return { success: false, error: result.reason };
            return { success: true, message: `Posted a reminder about ${result.count} open pull request(s) in <#${result.channelId}>.` };
        }
    }),
    tool({
        name: 'link_github_user',
        description: 'Remember which GitHub account belongs to a Discord user, so PR reminders can ping the right person. Defaults to whoever is talking to you.',
        inputSchema: {
            type: 'object',
            properties: {
                guildId: guildIdParam,
                githubLogin: { type: 'string', description: 'Their GitHub username.' },
                userId: { type: 'string', description: 'The Discord user ID. Only set this to someone else if a maintainer asks.' }
            },
            required: ['guildId', 'githubLogin']
        },
        execute: async (args, client, grant) => {
            const login = String(args.githubLogin || '').trim().replace(/^@/, '');
            if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) return { success: false, error: `"${args.githubLogin}" is not a valid GitHub username.` };

            const userId = args.userId || grant.principalId;
            const config = await githubStore.getGuildConfig(client, grant.guild.id);
            await githubStore.setGuildConfig(client, grant.guild.id, { users: { ...config.users, [userId]: login } });
            return { success: true, message: `Linked <@${userId}> to GitHub user ${login}.` };
        }
    }),
    tool({
        name: 'configure_github',
        description: 'Bot owner only: connect this server to GitHub. Sets which repositories Gem may work on here, which roles count as GitHub maintainers, and where and when pull request reminders are posted. Call with only guildId to see the current setup.',
        inputSchema: {
            type: 'object',
            properties: {
                guildId: guildIdParam,
                repos: { type: 'array', items: { type: 'string' }, description: 'Repositories as "owner/name". The first is the default. Replaces the current list.' },
                maintainerRoleIds: { type: 'array', items: { type: 'string' }, description: 'Role IDs allowed to manage branches, pull requests and issues, in addition to Administrators.' },
                reminderChannelId: { type: 'string', description: 'Channel ID to post pull request reminders in.' },
                issuesChannelId: { type: 'string', description: 'Channel ID for GitHub issues.' },
                reminderTime: { type: 'string', description: 'Time of day for the reminder as 24h "HH:MM".' },
                reminderTimezone: { type: 'string', description: 'IANA timezone for reminderTime, e.g. "America/Los_Angeles".' },
                reminderDays: { type: 'array', items: { type: 'integer' }, description: 'Days to remind on: 0 = Sunday … 6 = Saturday. Default is Monday to Friday.' },
                pingUserIds: { type: 'array', items: { type: 'string' }, description: 'Discord user IDs always pinged by the daily pull request reminder. Replaces the current list. New PR and issue announcements never ping.' },
                staleDays: { type: 'integer', description: 'Days without activity before a pull request is flagged as gone quiet.' }
            },
            required: ['guildId']
        },
        execute: async (args, client, grant) => {
            const { guild } = grant;
            const patch = {};
            const reminder = {};

            if (Array.isArray(args.repos)) {
                const repos = [...new Set(strings(args.repos))];
                const invalid = repos.filter(repo => !github.isValidRepo(repo));
                if (invalid.length) throw new Error(`Not a valid "owner/name" repository: ${invalid.join(', ')}.`);
                // Fails here if the token can't see a repo, rather than on first use
                for (const repo of repos) await github.getRepo(repo);
                patch.repos = repos;
            }
            if (Array.isArray(args.maintainerRoleIds)) {
                const roles = await guild.roles.fetch();
                const unknown = args.maintainerRoleIds.filter(id => !roles.has(id));
                if (unknown.length) throw new Error(`Unknown role ID(s): ${unknown.join(', ')}.`);
                patch.maintainer_role_ids = args.maintainerRoleIds;
            }
            if (args.reminderChannelId) {
                const channel = await guild.channels.fetch(args.reminderChannelId).catch(() => null);
                if (!channel || !channel.isTextBased()) throw new Error(`Channel ${args.reminderChannelId} is not a text channel in this server.`);
                patch.reminder_channel_id = channel.id;
            }
            if (args.issuesChannelId) {
                const channel = await guild.channels.fetch(args.issuesChannelId).catch(() => null);
                if (!channel || !channel.isTextBased()) throw new Error(`Channel ${args.issuesChannelId} is not a text channel in this server.`);
                patch.issues_channel_id = channel.id;
            }
            if (args.reminderTime) {
                if (!githubReminders.TIME.test(args.reminderTime)) throw new Error('reminderTime must be 24h "HH:MM", e.g. "09:30".');
                reminder.time = args.reminderTime;
            }
            if (args.reminderTimezone) {
                if (!githubReminders.isValidTimezone(args.reminderTimezone)) throw new Error(`Unknown timezone "${args.reminderTimezone}".`);
                reminder.timezone = args.reminderTimezone;
            }
            if (Array.isArray(args.reminderDays)) {
                const reminderDays = [...new Set(args.reminderDays.map(Number))];
                if (reminderDays.some(d => !Number.isInteger(d) || d < 0 || d > 6)) throw new Error('reminderDays must be numbers from 0 (Sunday) to 6 (Saturday).');
                reminder.days = reminderDays;
            }
            if (Array.isArray(args.pingUserIds)) {
                const ids = [...new Set(strings(args.pingUserIds))];
                if (ids.some(id => !/^\d{17,20}$/.test(id))) throw new Error('pingUserIds must be Discord user IDs.');
                reminder.ping_user_ids = ids;
            }
            if (args.staleDays !== undefined) {
                if (!(Number.isInteger(args.staleDays) && args.staleDays >= 1)) throw new Error('staleDays must be a whole number of days, at least 1.');
                reminder.stale_days = args.staleDays;
            }
            if (Object.keys(reminder).length) patch.reminder = reminder;

            if (!Object.keys(patch).length) {
                return { success: true, message: 'Nothing changed. Current GitHub setup returned.', config: await githubStore.getGuildConfig(client, guild.id) };
            }
            const config = await githubStore.setGuildConfig(client, guild.id, patch);
            return { success: true, message: 'GitHub setup updated.', config };
        }
    })
];
