const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PermissionsBitField, Collection } = require('discord.js');

process.env.GEMINI_KEYS = process.env.GEMINI_KEYS || 'test-key';
const github = require('../utils/github');
const githubStore = require('../utils/githubStore');
const githubReminders = require('../utils/githubReminders');
const githubAnnouncements = require('../utils/githubAnnouncements');
const authGate = require('../utils/authGate');
const plugin = require('../plugins/githubPlugin');

const OWNER = '100000000000000001', ADMIN = '100000000000000002', USER = '100000000000000003', DEV = '100000000000000004';
const GUILD = '200000000000000001', OTHER_GUILD = '200000000000000002';
const ROLE_DEV = '300000000000000001';
const CHANNEL = '400000000000000001', PRIVATE_CHANNEL = '400000000000000002';
const MESSAGE = '500000000000000001';
const REPO = 'acme/widgets';

// --- fetch stub: records requests, answers from a route table ---

let requests, routes, realFetch, tmpDir, client, guild, sent;

function route(method, pathname, body, status = 200) {
    routes.push({ method, pathname, body, status });
}

function makeMember(id, { perms = [], roles = [] } = {}) {
    return {
        id, guild,
        user: { tag: `user${id}`, username: `user${id}` },
        permissions: new PermissionsBitField(perms),
        roles: { cache: new Collection(roles.map(r => [r, { id: r }])) }
    };
}

function ctx(userId, inGuild = guild) {
    return { client, user: { id: userId, tag: `user${userId}` }, guildId: inGuild?.id ?? null, guild: inGuild, reply: async () => { throw new Error('unexpected confirmation'); } };
}

const run = (name, args, grant) => plugin.find(t => t.name === name).execute(args, client, grant);
const decide = (name, args, c) => authGate.authorize(name, args, c);

beforeEach(async () => {
    requests = [];
    routes = [];
    sent = [];
    realFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        const { pathname } = new URL(url);
        requests.push({ method: options.method, pathname, body: options.body ? JSON.parse(options.body) : undefined, headers: options.headers });
        const match = routes.find(r => r.method === options.method && r.pathname === pathname);
        if (!match) throw new Error(`unexpected request ${options.method} ${pathname}`);
        if (match.status === 204) return new Response(null, { status: 204 });
        return new Response(JSON.stringify(match.body), { status: match.status, headers: { 'content-type': 'application/json' } });
    };
    process.env.GITHUB_TOKEN = 'test-token';
    delete process.env.BOT_OWNER_IDS;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'github-'));
    const members = new Map();
    guild = {
        id: GUILD, name: 'Acme', ownerId: OWNER,
        members: { fetch: async (id) => { if (!members.has(id)) throw new Error('Unknown Member'); return members.get(id); } }
    };
    members.set(ADMIN, makeMember(ADMIN, { perms: ['Administrator'] }));
    members.set(USER, makeMember(USER));
    members.set(DEV, makeMember(DEV, { roles: [ROLE_DEV] }));

    const readable = (member) => new PermissionsBitField(member.id === USER ? [] : ['ViewChannel', 'ReadMessageHistory']);
    const message = {
        id: MESSAGE, content: 'the login button\ndoes nothing', url: `https://discord.com/channels/${GUILD}/${PRIVATE_CHANNEL}/${MESSAGE}`,
        author: { tag: 'reporter', username: 'reporter' }, member: { displayName: 'Reporter' },
        channel: { name: 'staff' }, createdAt: new Date('2026-10-01T12:00:00Z'),
        attachments: new Collection([['1', { name: 'shot.png', url: 'https://cdn.example/shot.png' }]])
    };
    const channels = new Map([
        [CHANNEL, { id: CHANNEL, guildId: GUILD, send: async (m) => { sent.push(m); } }],
        [PRIVATE_CHANNEL, { id: PRIVATE_CHANNEL, guildId: GUILD, permissionsFor: readable, messages: { fetch: async () => message } }]
    ]);

    client = {
        configFiles: {
            github: path.join(tmpDir, 'github_config.json'), githubLinks: path.join(tmpDir, 'github_links.json'), githubSeen: path.join(tmpDir, 'github_seen.json'),
            tickets: path.join(tmpDir, 'tickets.json'), ticketConfig: path.join(tmpDir, 'ticket_config.json'),
            persona: path.join(tmpDir, 'persona.txt')
        },
        guilds: { cache: new Map([[GUILD, guild]]), fetch: async (id) => { if (id !== GUILD) throw new Error('Unknown Guild'); return guild; } },
        channels: { fetch: async (id) => { if (!channels.has(id)) throw new Error('Unknown Channel'); return channels.get(id); } }
    };
    await githubStore.setGuildConfig(client, GUILD, {
        repos: [REPO, 'acme/docs'], maintainer_role_ids: [ROLE_DEV], reminder_channel_id: CHANNEL, users: { [DEV]: 'devlogin' }
    });
});

afterEach(() => {
    globalThis.fetch = realFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('hard limits (nothing can delete a repo, main or dev)', () => {
    test('deleting a repository is refused before any request is made', async () => {
        for (const p of [`/repos/${REPO}`, `/repos/${REPO}/`, `/repos/${REPO}?x=1`, '/repos/acme/%77idgets']) {
            await assert.rejects(github.request('DELETE', p), /never allowed to delete a repository/, p);
        }
        assert.equal(requests.length, 0);
    });

    test('main and dev cannot be deleted, however the name is spelled', async () => {
        for (const name of ['main', 'dev', 'Main', 'DEV', 'refs/heads/main', 'heads/dev', ' main ']) {
            await assert.rejects(github.deleteBranch(REPO, name), /never allowed to delete/, name);
        }
        await assert.rejects(github.request('DELETE', `/repos/${REPO}/git/refs/heads/main`), /never allowed/);
        await assert.rejects(github.request('DELETE', `/repos/${REPO}/git/refs/heads%2Fdev`), /never allowed/);
        await assert.rejects(github.request('POST', `/repos/${REPO}/branches/main/rename`, { new_name: 'x' }), /never allowed/);
        assert.equal(requests.length, 0);
    });

    test('other branches, including ones that merely contain "main" or "dev", can be deleted', async () => {
        for (const name of ['feature/login', 'dev-tools', 'maintenance', 'feature/dev']) {
            route('DELETE', `/repos/${REPO}/git/refs/heads/${name}`, null, 204);
            await github.deleteBranch(REPO, name);
        }
        assert.equal(requests.length, 4);
    });

    test('the gate denies deleting a protected branch', async () => {
        const d = await decide('delete_github_branch', { name: 'Main' }, ctx(ADMIN));
        assert.equal(d.allowed, false);
        assert.match(d.reason, /protected and can never be deleted/);

        const ok = await decide('delete_github_branch', { name: 'feature/login' }, ctx(ADMIN));
        assert.equal(ok.allowed, true);
        assert.equal(ok.confirmation, null);
    });

    test('the delete tool refuses even if called directly', async () => {
        const result = await run('delete_github_branch', { repo: REPO, name: 'dev' }, {});
        assert.equal(result.success, false);
        assert.match(result.error, /never allowed to delete/);
        assert.equal(requests.length, 0);
    });

    test('no tool or client function exists that deletes a repository', () => {
        assert.equal(plugin.some(t => /delete.*repo|repo.*delete/i.test(t.name)), false);
        assert.equal(Object.keys(github).some(k => /delete.*repo/i.test(k)), false);
    });

    test('merging dev into main restores dev if the repo auto-deleted it', async () => {
        route('GET', `/repos/${REPO}/pulls/7`, { number: 7, head: { ref: 'dev', sha: 'abc123', repo: { full_name: REPO } } });
        route('PUT', `/repos/${REPO}/pulls/7/merge`, { merged: true, sha: 'merged1' });
        route('GET', `/repos/${REPO}/git/ref/heads/dev`, { message: 'Not Found' }, 404);
        route('POST', `/repos/${REPO}/git/refs`, { ref: 'refs/heads/dev' }, 201);

        const result = await run('merge_github_pull_request', { repo: REPO, number: 7 }, {});
        assert.equal(result.success, true);
        assert.match(result.message, /recreated/);
        assert.deepEqual(requests.at(-1).body, { ref: 'refs/heads/dev', sha: 'abc123' });
    });
});

describe('who may do what', () => {
    test('a server with no repos configured gets nothing', async () => {
        await githubStore.setGuildConfig(client, GUILD, { repos: [] });
        const d = await decide('list_github_issues', {}, ctx(ADMIN));
        assert.equal(d.allowed, false);
        assert.match(d.reason, /isn't set up/);
    });

    test('the repo is pinned to the server\'s list, never taken from the model', async () => {
        const args = {};
        assert.equal((await decide('list_github_issues', args, ctx(USER))).allowed, true);
        assert.equal(args.repo, REPO);

        const byName = { repo: 'Docs' };
        await decide('list_github_issues', byName, ctx(USER));
        assert.equal(byName.repo, 'acme/docs');

        const d = await decide('create_github_issue', { repo: 'someone/private-repo', title: 't' }, ctx(ADMIN));
        assert.equal(d.allowed, false);
        assert.match(d.reason, /can only work on/);
    });

    test('members can read, file issues and comment, but not manage', async () => {
        for (const name of ['list_github_issues', 'get_github_pull_request', 'create_github_issue', 'comment_on_github']) {
            assert.equal((await decide(name, {}, ctx(USER))).allowed, true, name);
        }
        for (const name of ['update_github_issue', 'create_github_branch', 'delete_github_branch', 'create_github_pull_request',
            'update_github_pull_request', 'merge_github_pull_request', 'send_pr_reminder']) {
            assert.equal((await decide(name, { name: 'x' }, ctx(USER))).allowed, false, name);
        }
    });

    test('admins, maintainer roles and the bot owner can manage; merging needs no confirmation', async () => {
        for (const who of [ADMIN, DEV]) {
            assert.equal((await decide('create_github_branch', { name: 'x' }, ctx(who))).allowed, true);
            const merge = await decide('merge_github_pull_request', { number: 7, method: 'squash' }, ctx(who));
            assert.equal(merge.allowed, true);
            assert.equal(merge.confirmation, null);
        }
        process.env.BOT_OWNER_IDS = USER;
        assert.equal((await decide('update_github_issue', { number: 1 }, ctx(USER))).allowed, true);
    });

    test('only the bot owner can choose which repos a server gets', async () => {
        assert.equal((await decide('configure_github', { repos: ['x/y'] }, ctx(ADMIN))).allowed, false);
        process.env.BOT_OWNER_IDS = ADMIN;
        assert.equal((await decide('configure_github', { repos: ['x/y'] }, ctx(ADMIN))).allowed, true);
    });

    test('you can link your own GitHub account, maintainers can link anyone', async () => {
        assert.equal((await decide('link_github_user', { githubLogin: 'me' }, ctx(USER))).allowed, true);
        assert.equal((await decide('link_github_user', { githubLogin: 'x', userId: DEV }, ctx(USER))).allowed, false);
        assert.equal((await decide('link_github_user', { githubLogin: 'x', userId: USER }, ctx(DEV))).allowed, true);
    });
});

describe('issues', () => {
    const grantFor = (id) => ({ principalId: id, guild, member: makeMember(id) });

    test('create_github_issue files the issue and credits the Discord user', async () => {
        route('POST', `/repos/${REPO}/issues`, { number: 12, html_url: 'https://github.com/acme/widgets/issues/12' }, 201);
        const result = await run('create_github_issue', { repo: REPO, title: 'Login broken', body: 'Steps…', labels: ['bug'] }, grantFor(USER));

        assert.equal(result.number, 12);
        const { body, headers } = requests[0];
        assert.equal(body.title, 'Login broken');
        assert.deepEqual(body.labels, ['bug']);
        assert.match(body.body, /Steps…[\s\S]*on behalf of Discord user user100000000000000003 in Acme/);
        assert.equal(headers.Authorization, 'Bearer test-token');
    });

    test('filing from a Discord message includes its context and is never filed twice', async () => {
        route('POST', `/repos/${REPO}/issues`, { number: 13, html_url: 'https://github.com/acme/widgets/issues/13' }, 201);
        const messageLink = `https://discord.com/channels/${GUILD}/${PRIVATE_CHANNEL}/${MESSAGE}`;

        const first = await run('create_github_issue', { repo: REPO, title: 'Login', messageLink }, grantFor(ADMIN));
        assert.equal(first.success, true);
        assert.match(requests[0].body.body, /Reported by:\*\* Reporter \(reporter\)[\s\S]*> the login button\n> does nothing[\s\S]*\[shot\.png\]/);

        const second = await run('create_github_issue', { repo: REPO, title: 'Login', messageLink }, grantFor(ADMIN));
        assert.equal(second.success, false);
        assert.match(second.error, /already filed as issue #13/);
        assert.equal(requests.length, 1);
    });

    test('a message the asker cannot read, or from another server, is not copied into an issue', async () => {
        const hidden = await run('create_github_issue', { repo: REPO, title: 't', messageLink: `https://discord.com/channels/${GUILD}/${PRIVATE_CHANNEL}/${MESSAGE}` }, grantFor(USER));
        assert.match(hidden.error, /can't read/);
        const foreign = await run('create_github_issue', { repo: REPO, title: 't', messageLink: `https://discord.com/channels/${OTHER_GUILD}/${PRIVATE_CHANNEL}/${MESSAGE}` }, grantFor(ADMIN));
        assert.match(foreign.error, /different server/);
        assert.equal(requests.length, 0);
    });

    test('update_github_issue closes with a reason and a comment', async () => {
        route('POST', `/repos/${REPO}/issues/12/comments`, { html_url: 'c' }, 201);
        route('PATCH', `/repos/${REPO}/issues/12`, { number: 12, state: 'closed', labels: [], assignees: [] });
        const result = await run('update_github_issue', { repo: REPO, number: 12, state: 'closed', comment: 'Fixed in #14' }, grantFor(ADMIN));

        assert.equal(result.issue.state, 'closed');
        assert.match(requests[0].body.body, /^Fixed in #14/);
        assert.deepEqual(requests[1].body, { state: 'closed', state_reason: 'completed' });
    });

    test('list_github_issues leaves out pull requests', async () => {
        route('GET', `/repos/${REPO}/issues`, [{ number: 1, title: 'a' }, { number: 2, title: 'pr', pull_request: {} }]);
        const result = await run('list_github_issues', { repo: REPO }, {});
        assert.deepEqual(result.issues.map(i => i.number), [1]);
    });

    test('GitHub errors and a missing token come back as readable failures', async () => {
        route('POST', `/repos/${REPO}/issues`, { message: 'Validation Failed', errors: [{ message: 'label does not exist' }] }, 422);
        const failed = await run('create_github_issue', { repo: REPO, title: 't' }, grantFor(USER));
        assert.match(failed.error, /GitHub 422: Validation Failed \(label does not exist\)/);

        delete process.env.GITHUB_TOKEN;
        const off = await run('list_github_issues', { repo: REPO }, {});
        assert.match(off.error, /GITHUB_TOKEN is missing/);
    });
});

describe('branches and pull requests', () => {
    test('create_github_branch starts from the default branch', async () => {
        route('GET', `/repos/${REPO}`, { default_branch: 'main' });
        route('GET', `/repos/${REPO}/git/ref/heads/main`, { object: { sha: 'sha-main' } });
        route('POST', `/repos/${REPO}/git/refs`, {}, 201);

        const result = await run('create_github_branch', { repo: REPO, name: 'feature/login' }, {});
        assert.equal(result.success, true);
        assert.deepEqual(requests.at(-1).body, { ref: 'refs/heads/feature/login', sha: 'sha-main' });

        assert.equal((await run('create_github_branch', { repo: REPO, name: 'bad name' }, {})).success, false);
    });

    test('create_github_pull_request opens the PR and requests reviewers', async () => {
        route('POST', `/repos/${REPO}/pulls`, { number: 20, html_url: 'u', head: { ref: 'feature/login' }, base: { ref: 'dev' } }, 201);
        route('POST', `/repos/${REPO}/pulls/20/requested_reviewers`, {}, 201);
        const result = await run('create_github_pull_request',
            { repo: REPO, title: 'Login', head: 'feature/login', base: 'dev', reviewers: ['devlogin'] },
            { guild, member: makeMember(ADMIN) });

        assert.equal(result.number, 20);
        assert.equal(requests[0].body.base, 'dev');
        assert.deepEqual(requests[1].body, { reviewers: ['devlogin'] });
    });

    test('update_github_pull_request closes without merging', async () => {
        route('PATCH', `/repos/${REPO}/pulls/20`, { number: 20, state: 'closed' });
        const result = await run('update_github_pull_request', { repo: REPO, number: 20, state: 'closed' }, {});
        assert.equal(result.pullRequest.state, 'closed');
        assert.deepEqual(requests[0].body, { state: 'closed' });
    });
});

describe('pull request reminders', () => {
    const NOW = new Date('2026-10-05T15:00:00Z'); // a Monday
    const opener = async () => 'Morning, a few things are waiting.';
    const pulls = [
        { number: 3, title: 'Fresh', html_url: 'https://github.com/acme/widgets/pull/3', user: { login: 'someone' }, requested_reviewers: [{ login: 'DevLogin' }], created_at: '2026-10-05T10:00:00Z', updated_at: '2026-10-05T10:00:00Z' },
        { number: 2, title: 'Stale one', html_url: 'https://github.com/acme/widgets/pull/2', user: { login: 'devlogin' }, requested_reviewers: [], created_at: '2026-09-20T10:00:00Z', updated_at: '2026-09-25T10:00:00Z' },
        { number: 4, title: 'WIP', draft: true, html_url: 'x', user: { login: 'someone' }, requested_reviewers: [], created_at: '2026-10-01T10:00:00Z', updated_at: '2026-10-01T10:00:00Z' }
    ];

    test('dueDate respects time, timezone, weekdays and only fires once a day', () => {
        const reminder = { time: '10:00', timezone: 'America/New_York', days: [1, 2, 3, 4, 5], last_sent: null };
        // 13:30 UTC is 09:30 in New York: too early. 15:00 UTC is 11:00: due.
        assert.equal(githubReminders.dueDate(reminder, GUILD, new Date('2026-10-05T13:30:00Z')), null);
        assert.equal(githubReminders.dueDate(reminder, GUILD, NOW), '2026-10-05');
        assert.equal(githubReminders.dueDate({ ...reminder, last_sent: '2026-10-05' }, GUILD, NOW), null);
        assert.equal(githubReminders.dueDate(reminder, GUILD, new Date('2026-10-04T15:00:00Z')), null); // Sunday
        assert.equal(githubReminders.dueDate({ ...reminder, timezone: 'Not/AZone' }, GUILD, NOW), null);
    });

    test('the reminder lists open PRs, skips drafts, and pings linked reviewers only', async () => {
        route('GET', `/repos/${REPO}/pulls`, pulls);
        route('GET', `/repos/${REPO}`, { full_name: REPO, allow_auto_merge: false });
        route('GET', '/repos/acme/docs/pulls', []);
        const config = await githubStore.getGuildConfig(client, GUILD);
        const reminder = await githubReminders.buildReminder(client, config, { opener, now: NOW });

        assert.equal(reminder.count, 2);
        assert.match(reminder.content, new RegExp(`^Morning, a few things are waiting\\.\\nReview needed from: <@${DEV}>$`));
        assert.deepEqual(reminder.allowedMentions, { users: [DEV], roles: [], parse: [] });

        const description = reminder.embeds[0].data.description;
        assert.ok(description.indexOf('#2') < description.indexOf('#3'), 'longest-waiting first');
        assert.match(description, /Stale one\nby <@100000000000000004> · no reviewer assigned · open 15 days · ⏳ quiet for 10 days/);
        assert.match(description, /by `someone` · waiting on <@100000000000000004> · opened today/);
        assert.doesNotMatch(description, /WIP/);
    });

    test('standing ping users are always pinged on the reminder, alongside reviewers', async () => {
        const STANDING = '100000000000000009';
        route('GET', `/repos/${REPO}/pulls`, pulls);
        route('GET', `/repos/${REPO}`, { full_name: REPO, allow_auto_merge: false });
        route('GET', '/repos/acme/docs/pulls', []);
        await githubStore.setGuildConfig(client, GUILD, { reminder: { ping_user_ids: [STANDING] } });
        const config = await githubStore.getGuildConfig(client, GUILD);
        const reminder = await githubReminders.buildReminder(client, config, { opener, now: NOW });

        assert.match(reminder.content, new RegExp(`<@${STANDING}> <@${DEV}>$`));
        assert.deepEqual(reminder.allowedMentions.users, [STANDING, DEV]);
    });

    test('merge settings come from GraphQL when REST leaves them out', async () => {
        route('POST', '/graphql', { data: { repository: { nameWithOwner: REPO, autoMergeAllowed: true, deleteBranchOnMerge: false, mergeCommitAllowed: false, squashMergeAllowed: true, rebaseMergeAllowed: true } } });
        const settings = await github.getMergeSettings(REPO);
        assert.equal(settings.allow_auto_merge, true);
        assert.deepEqual(github.autoMergeOptions(settings, { head: { ref: 'f', repo: { full_name: REPO } } }), { method: 'squash' });
    });

    describe('announcements', () => {
        const ISSUES = '400000000000000009';
        const issue = (number, extra = {}) => ({ number, title: `Issue ${number}`, html_url: `https://github.com/${REPO}/issues/${number}`, body: 'it broke', user: { login: 'devlogin' }, labels: [{ name: 'bug' }], created_at: '2026-10-05T10:00:00Z', ...extra });
        let issuesSent;

        beforeEach(async () => {
            issuesSent = [];
            const original = client.channels.fetch;
            client.channels.fetch = async (id) => id === ISSUES
                ? { id: ISSUES, guildId: GUILD, send: async (m) => { issuesSent.push(m); } }
                : original(id);
            await githubStore.setGuildConfig(client, GUILD, { repos: [REPO], issues_channel_id: ISSUES });
        });

        const poll = async () => githubAnnouncements.tick(client, NOW);

        test('new PRs and issues are announced once, without pinging anyone', async () => {
            route('GET', `/repos/${REPO}/pulls`, [pulls[0], pulls[2]]);   // one real PR, one draft
            route('GET', `/repos/${REPO}`, { full_name: REPO, allow_auto_merge: false });
            route('GET', `/repos/${REPO}/issues`, [issue(5), { ...issue(6), pull_request: {} }]);

            await poll();
            await poll();

            assert.equal(sent.length, 1);
            assert.equal(issuesSent.length, 1);
            for (const message of [...sent, ...issuesSent]) {
                assert.deepEqual(message.allowedMentions, { parse: [] });
                assert.equal(message.content, undefined);
            }
            assert.equal(sent[0].components[0].components[0].data.label, 'Open #3');
            assert.match(issuesSent[0].embeds[0].data.title, /#5: Issue 5/);
            assert.match(issuesSent[0].embeds[0].data.fields[0].value, new RegExp(`<@${DEV}>`));
        });

        test('only items that appear later are announced after the first poll', async () => {
            route('GET', `/repos/${REPO}/pulls`, []);
            route('GET', `/repos/${REPO}/issues`, [issue(5)]);
            await poll();
            assert.equal(issuesSent.length, 1);

            routes = [];
            route('GET', `/repos/${REPO}/pulls`, []);
            route('GET', `/repos/${REPO}/issues`, [issue(7), issue(5)]);
            await poll();
            assert.equal(issuesSent.length, 2);
            assert.match(issuesSent[1].embeds[0].data.title, /#7/);
        });

        test('a channel in another server is never posted to', async () => {
            const original = client.channels.fetch;
            client.channels.fetch = async (id) => id === ISSUES ? { id, guildId: OTHER_GUILD, send: async (m) => { issuesSent.push(m); } } : original(id);
            route('GET', `/repos/${REPO}/pulls`, []);
            route('GET', `/repos/${REPO}/issues`, [issue(5)]);
            await poll();
            assert.equal(issuesSent.length, 0);
        });
    });

    describe('auto-merge buttons', () => {
        const repoInfo = { full_name: REPO, allow_auto_merge: true, delete_branch_on_merge: false };
        const open = (extra = {}) => ({ number: 7, state: 'open', draft: false, node_id: 'PR_node', head: { ref: 'feature/x', repo: { full_name: REPO } }, ...extra });

        test('autoMergeOptions offers a method only when it is safe and available', () => {
            assert.deepEqual(github.autoMergeOptions(repoInfo, open()), { method: 'merge' });
            assert.deepEqual(github.autoMergeOptions({ ...repoInfo, allow_merge_commit: false }, open()), { method: 'squash' });
            assert.match(github.autoMergeOptions({ ...repoInfo, allow_auto_merge: false }, open()).reason, /not enabled/);
            assert.match(github.autoMergeOptions(null, open()).reason, /not enabled/);
            assert.match(github.autoMergeOptions(repoInfo, open({ draft: true })).reason, /Draft/);
            assert.match(github.autoMergeOptions(repoInfo, open({ auto_merge: {} })).reason, /already/);
            // dev -> main with branch auto-delete would lose dev, and GitHub does that after we're gone
            const devHead = open({ head: { ref: 'dev', repo: { full_name: REPO } } });
            assert.match(github.autoMergeOptions({ ...repoInfo, delete_branch_on_merge: true }, devHead).reason, /protected "dev"/);
            assert.deepEqual(github.autoMergeOptions(repoInfo, devHead), { method: 'merge' });
        });

        test('the reminder offers auto-merge where available and a link everywhere else', async () => {
            route('GET', `/repos/${REPO}/pulls`, [
                { ...pulls[0], auto_merge: null, head: { ref: 'feature/a', repo: { full_name: REPO } } },
                { ...pulls[1], auto_merge: { merge_method: 'merge' }, head: { ref: 'feature/b', repo: { full_name: REPO } } }
            ]);
            route('GET', `/repos/${REPO}`, repoInfo);
            route('GET', '/repos/acme/docs/pulls', []);
            const config = await githubStore.getGuildConfig(client, GUILD);
            const { components } = await githubReminders.buildReminder(client, config, { opener, now: NOW });

            const buttons = components.flatMap(row => row.components.map(b => b.data));
            const byLabel = Object.fromEntries(buttons.map(b => [b.label, b]));
            assert.equal(byLabel['Auto-merge #3'].custom_id, `prauto|${REPO}|3`);
            assert.equal(byLabel['Auto-merge #3'].disabled, undefined);
            assert.equal(byLabel['Auto-merge on · #2'].disabled, true);

            route('GET', `/repos/${REPO}/pulls`, [pulls[0]]);
        });

        test('a repo without auto-merge gets link buttons', async () => {
            route('GET', `/repos/${REPO}/pulls`, [pulls[0]]);
            route('GET', `/repos/${REPO}`, { ...repoInfo, allow_auto_merge: false });
            route('GET', '/repos/acme/docs/pulls', []);
            const config = await githubStore.getGuildConfig(client, GUILD);
            const { components } = await githubReminders.buildReminder(client, config, { opener, now: NOW });
            const [button] = components[0].components.map(b => b.data);
            assert.equal(button.label, 'Open #3');
            assert.equal(button.url, pulls[0].html_url);
            assert.equal(button.custom_id, undefined);
        });

        function click(userId, customId = `prauto|${REPO}|7`) {
            const replies = [];
            const member = userId === ADMIN ? makeMember(ADMIN, { perms: ['Administrator'] })
                : userId === DEV ? makeMember(DEV, { roles: [ROLE_DEV] }) : makeMember(USER);
            return {
                replies, customId, guildId: GUILD, member,
                message: { components: [], edit: async () => { } },
                isButton: () => true, inGuild: () => true,
                reply: async (m) => { replies.push(m); },
                deferReply: async () => { },
                editReply: async (m) => { replies.push(m); }
            };
        }

        test('a maintainer click enables auto-merge through GraphQL', async () => {
            route('GET', `/repos/${REPO}`, repoInfo);
            route('GET', `/repos/${REPO}/pulls/7`, open());
            route('POST', '/graphql', { data: { enablePullRequestAutoMerge: { pullRequest: { number: 7 } } } });

            const interaction = click(DEV);
            await githubReminders.handleButton(interaction, client);

            const graphql = requests.findLast(r => r.pathname === '/graphql');
            assert.deepEqual(graphql.body.variables, { id: 'PR_node', method: 'MERGE' });
            assert.match(interaction.replies.at(-1), /Auto-merge is on for acme\/widgets #7/);
        });

        test('non-maintainers, unknown repos and GraphQL errors are refused', async () => {
            const denied = click(USER);
            await githubReminders.handleButton(denied, client);
            assert.match(denied.replies[0].content, /Only GitHub maintainers/);
            assert.equal(requests.length, 0);

            const stranger = click(ADMIN, 'prauto|evil/repo|7');
            await githubReminders.handleButton(stranger, client);
            assert.match(stranger.replies[0].content, /isn't set up/);
            assert.equal(requests.length, 0);

            route('GET', `/repos/${REPO}`, repoInfo);
            route('GET', `/repos/${REPO}/pulls/7`, open());
            route('POST', '/graphql', { errors: [{ message: 'Pull request is in clean status' }] });
            const failed = click(ADMIN);
            await githubReminders.handleButton(failed, client);
            assert.match(failed.replies.at(-1), /clean status/);
        });
    });

    test('tick posts once, records the day, and stays quiet when nothing is open', async () => {
        route('GET', `/repos/${REPO}/pulls`, pulls);
        route('GET', `/repos/${REPO}`, { full_name: REPO, allow_auto_merge: false });
        route('GET', '/repos/acme/docs/pulls', []);
        await githubReminders.tick(client, NOW, { opener });
        await githubReminders.tick(client, new Date(NOW.getTime() + 60000), { opener });
        assert.equal(sent.length, 1);
        assert.equal((await githubStore.getGuildConfig(client, GUILD)).reminder.last_sent, '2026-10-05');

        routes = [];
        route('GET', `/repos/${REPO}/pulls`, []);
        route('GET', '/repos/acme/docs/pulls', []);
        await githubReminders.tick(client, new Date('2026-10-06T15:00:00Z'), { opener });
        assert.equal(sent.length, 1);
    });
});
