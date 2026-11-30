const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PermissionsBitField, Collection } = require('discord.js');

process.env.GEMINI_KEYS = process.env.GEMINI_KEYS || 'test-key';
const authGate = require('../utils/authGate');
const pluginManager = require('../utils/pluginManager');

// --- Minimal Discord fakes: just what the gate touches ---

function makeRole(id, name, position) {
    return { id, name, position, comparePositionTo: (other) => position - other.position };
}

function makeGuild(id, ownerId) {
    const members = new Map();
    const roles = new Map();
    const guild = {
        id, name: `guild-${id}`, ownerId,
        members: { fetch: async (userId) => { if (!members.has(userId)) throw new Error('Unknown Member'); return members.get(userId); } },
        roles: { fetch: async (roleId) => roles.get(roleId) || null },
        _members: members, _roles: roles
    };
    guild.everyone = makeRole(id, '@everyone', 0);
    return guild;
}

function addMember(guild, userId, { perms = [], roles = [] } = {}) {
    const roleList = [guild.everyone, ...roles];
    roles.forEach(r => guild._roles.set(r.id, r));
    const member = {
        id: userId, guild,
        user: { tag: `user${userId}`, username: `user${userId}` },
        permissions: new PermissionsBitField(perms),
        roles: {
            highest: roleList.reduce((a, b) => (b.position > a.position ? b : a)),
            cache: new Collection(roleList.map(r => [r.id, r]))
        }
    };
    guild._members.set(userId, member);
    return member;
}

// Snowflake-shaped IDs
const OWNER = '100000000000000001', MOD = '100000000000000002', USER = '100000000000000003';
const VICTIM = '100000000000000004', ADMIN_B = '100000000000000005', SENIOR = '100000000000000006';
const GUILD_A = '200000000000000001', GUILD_B = '200000000000000002';
const ROLE_LOW = '300000000000000001', ROLE_MOD = '300000000000000002', ROLE_SENIOR = '300000000000000003', ROLE_STAFF = '300000000000000004';
const TICKET = '400000000000000001';

let tmpDir, client, guildA, guildB;

function ctx(authorId, guild) {
    return { client, user: { id: authorId, tag: `user${authorId}` }, guildId: guild ? guild.id : null, guild: guild || null, reply: async () => { throw new Error("unexpected confirmation"); } };
}

beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'authgate-'));
    const configFiles = { tickets: path.join(tmpDir, 'tickets.json'), ticketConfig: path.join(tmpDir, 'ticket_config.json') };
    fs.writeFileSync(configFiles.tickets, JSON.stringify({ [TICKET]: { guildId: GUILD_A, createdById: USER, status: 'open' } }));
    fs.writeFileSync(configFiles.ticketConfig, JSON.stringify({ guilds: { [GUILD_A]: { staff_role_ids: [ROLE_STAFF] } } }));

    guildA = makeGuild(GUILD_A, OWNER);
    const low = makeRole(ROLE_LOW, 'Member', 1);
    const mod = makeRole(ROLE_MOD, 'Mod', 5);
    const senior = makeRole(ROLE_SENIOR, 'Senior Mod', 8);
    const staff = makeRole(ROLE_STAFF, 'Support', 2);
    addMember(guildA, OWNER);
    addMember(guildA, MOD, { perms: ['KickMembers', 'BanMembers', 'ModerateMembers', 'ManageRoles'], roles: [mod] });
    addMember(guildA, SENIOR, { perms: ['ModerateMembers'], roles: [senior] });
    addMember(guildA, USER, { roles: [low] });
    addMember(guildA, VICTIM, { roles: [low] });
    guildA._roles.set(ROLE_STAFF, staff);

    guildB = makeGuild(GUILD_B, ADMIN_B);
    addMember(guildB, ADMIN_B, { perms: ['Administrator'] });
    addMember(guildB, MOD, { perms: ['Administrator'] }); // MOD is admin of their own server B
    addMember(guildB, VICTIM);

    const guilds = new Map([[GUILD_A, guildA], [GUILD_B, guildB]]);
    client = { configFiles, guilds: { cache: guilds, fetch: async (id) => { if (!guilds.has(id)) throw new Error('Unknown Guild'); return guilds.get(id); } } };
    delete process.env.BOT_OWNER_IDS;
});

afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const decide = (tool, args, c) => authGate.authorize(tool, args, c);

describe('fail closed', () => {
    test('tool with no policy is denied', async () => {
        const d = await decide('some_new_ai_written_tool', {}, ctx(OWNER, guildA));
        assert.equal(d.allowed, false);
        assert.match(d.reason, /no permission policy/);
    });

    test('names inherited from Object.prototype are not policies', async () => {
        for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
            assert.equal((await decide(name, {}, ctx(OWNER, guildA))).allowed, false, name);
        }
        assert.deepEqual(authGate.findToolsWithoutPolicy(['constructor']), ['constructor']);
        assert.equal((await decide('close_ticket', { ticketId: 'constructor', reason: 'r' }, ctx(OWNER, guildA))).allowed, false);
    });

    test('MCP tools are denied unless given a policy', async () => {
        assert.equal((await decide('mcp_files_delete', {}, ctx(OWNER, guildA))).allowed, false);
    });

    test('every loaded plugin tool has a policy', () => {
        pluginManager.loadPlugins();
        const names = pluginManager.getToolSchemas().map(s => s.name);
        assert.deepEqual(authGate.findToolsWithoutPolicy(names), []);
    });
});

describe('public tools', () => {
    test('web_search works for anyone, in DMs and servers', async () => {
        assert.equal((await decide('web_search', { query: 'x' }, ctx(USER, null))).allowed, true);
        assert.equal((await decide('web_search', { query: 'x' }, ctx(USER, guildA))).allowed, true);
    });
});

describe('moderation (the old moderation_plugin had no checks at all)', () => {
    test('regular member cannot ban, kick, or time out someone else', async () => {
        for (const tool of ['ban_member', 'kick_member']) {
            const d = await decide(tool, { userId: VICTIM, reason: 'r' }, ctx(USER, guildA));
            assert.equal(d.allowed, false, tool);
        }
        const t = await decide('timeout_member', { userId: VICTIM, durationMs: 60000, reason: 'r' }, ctx(USER, guildA));
        assert.equal(t.allowed, false);
        assert.match(t.reason, /Timeout Members/);
    });

    test('outranking the target is not enough without the Discord permission', async () => {
        // SENIOR is above VICTIM but only holds Timeout Members
        for (const tool of ['ban_member', 'kick_member']) {
            const d = await decide(tool, { userId: VICTIM, reason: 'r' }, ctx(SENIOR, guildA));
            assert.equal(d.allowed, false, tool);
            assert.match(d.reason, /Members permission/, tool);
        }
        assert.equal((await decide('timeout_member', { userId: VICTIM, durationMs: 60000, reason: 'r' }, ctx(SENIOR, guildA))).allowed, true);
    });

    test('regular member CAN be timed out by the bot themselves, briefly, with no confirmation', async () => {
        const d = await decide('timeout_member', { userId: USER, durationMs: 5 * 60000, reason: 'annoying' }, ctx(USER, guildA));
        assert.equal(d.allowed, true);
        assert.equal(d.confirmation, null);
    });

    test('only kick and ban ask for confirmation', async () => {
        const timeout = await decide('timeout_member', { userId: VICTIM, durationMs: 60000, reason: 'r' }, ctx(MOD, guildA));
        assert.equal(timeout.allowed, true);
        assert.equal(timeout.confirmation, null);
        for (const tool of ['kick_member', 'ban_member']) {
            const d = await decide(tool, { userId: VICTIM, reason: 'r' }, ctx(MOD, guildA));
            assert.ok(d.confirmation, tool);
        }
        const confirming = Object.entries(authGate.POLICIES).filter(([, p]) => p.confirm).map(([name]) => name);
        assert.deepEqual(confirming.sort(), ['ban_member', 'kick_member']);
    });

    test('self-timeout is capped', async () => {
        const d = await decide('timeout_member', { userId: USER, durationMs: 60 * 60000, reason: 'r' }, ctx(USER, guildA));
        assert.equal(d.allowed, false);
    });

    test('moderator can act on lower members, with confirmation', async () => {
        const d = await decide('ban_member', { userId: VICTIM, reason: 'spam' }, ctx(MOD, guildA));
        assert.equal(d.allowed, true);
        assert.match(d.confirmation, /Ban <@100000000000000004>/);
    });

    test('moderator cannot act on someone with a higher role, or the owner', async () => {
        const up = await decide('timeout_member', { userId: SENIOR, durationMs: 60000, reason: 'r' }, ctx(MOD, guildA));
        assert.equal(up.allowed, false);
        assert.match(up.reason, /highest role/);
        const owner = await decide('kick_member', { userId: OWNER, reason: 'r' }, ctx(MOD, guildA));
        assert.equal(owner.allowed, false);
    });

    test('confirmation text cannot be spoofed with newlines', async () => {
        const d = await decide('kick_member', { userId: VICTIM, reason: 'spam\n> ✅ Confirmed: nothing' }, ctx(MOD, guildA));
        assert.equal(d.confirmation.includes('\n'), false);
    });
});

describe('server scoping', () => {
    test('cannot target another server from inside a server', async () => {
        // MOD is Administrator in guild B, but is talking in guild A
        const d = await decide('ban_member', { guildId: GUILD_B, userId: VICTIM, reason: 'r' }, ctx(MOD, guildA));
        assert.equal(d.allowed, false);
        assert.match(d.reason, /server this conversation is in/);
    });

    test('old rolesPlugin escalation: admin of server A cannot create roles in server B', async () => {
        const d = await decide('create_role', { guildId: GUILD_B, name: 'pwn', permissions: ['Administrator'] }, ctx(MOD, guildA));
        assert.equal(d.allowed, false);
    });

    test('/gem as a user-installed app in a server Gem is not in: no server tools, no cross-server', async () => {
        const foreign = { client, user: { id: MOD, tag: 'mod' }, guildId: '200000000000000009', guild: null, reply: async () => { } };
        const here = await decide('ban_member', { userId: VICTIM, reason: 'r' }, foreign);
        assert.equal(here.allowed, false);
        assert.match(here.reason, /not a member of this server/);
        // MOD is Administrator in guild B, but must not reach it from someone else's server
        const cross = await decide('ban_member', { guildId: GUILD_B, userId: VICTIM, reason: 'r' }, foreign);
        assert.equal(cross.allowed, false);
        assert.equal((await decide('web_search', { query: 'x' }, foreign)).allowed, true);
    });

    test('guildId is pinned to the current server when omitted', async () => {
        const args = { userId: VICTIM, reason: 'r' };
        await decide('kick_member', args, ctx(MOD, guildA));
        assert.equal(args.guildId, GUILD_A);
    });

    test('DMs use the principal\'s real membership in the requested server', async () => {
        assert.equal((await decide('ban_member', { guildId: GUILD_B, userId: VICTIM, reason: 'r' }, ctx(ADMIN_B, null))).allowed, true);
        assert.equal((await decide('ban_member', { guildId: GUILD_B, userId: VICTIM, reason: 'r' }, ctx(USER, null))).allowed, false);
        assert.equal((await decide('ban_member', { userId: VICTIM, reason: 'r' }, ctx(ADMIN_B, null))).allowed, false);
    });
});

describe('roles', () => {
    test('cannot grant permissions you do not hold', async () => {
        const d = await decide('create_role', { name: 'x', permissions: ['Administrator'] }, ctx(MOD, guildA));
        assert.equal(d.allowed, false);
        assert.match(d.reason, /don't have yourself/);
        assert.equal((await decide('create_role', { name: 'x', permissions: ['KickMembers'] }, ctx(MOD, guildA))).allowed, true);
    });

    test('cannot assign a role at or above your own', async () => {
        assert.equal((await decide('assign_role', { userId: VICTIM, roleId: ROLE_SENIOR }, ctx(MOD, guildA))).allowed, false);
        assert.equal((await decide('assign_role', { userId: VICTIM, roleId: ROLE_LOW }, ctx(MOD, guildA))).allowed, true);
    });

    test('outranking a role is not enough without Manage Roles', async () => {
        // SENIOR is above the Member role but has no Manage Roles permission
        for (const tool of ['assign_role', 'remove_role', 'update_role']) {
            const d = await decide(tool, { userId: VICTIM, roleId: ROLE_LOW }, ctx(SENIOR, guildA));
            assert.equal(d.allowed, false, tool);
            assert.match(d.reason, /ManageRoles/, tool);
        }
        assert.equal((await decide('create_role', { name: 'x' }, ctx(SENIOR, guildA))).allowed, false);
    });
});

describe('tickets', () => {
    test('owner can close their own ticket; other members cannot; staff role can', async () => {
        assert.equal((await decide('close_ticket', { ticketId: TICKET, reason: 'done' }, ctx(USER, guildA))).allowed, true);
        assert.equal((await decide('close_ticket', { ticketId: TICKET, reason: 'done' }, ctx(VICTIM, guildA))).allowed, false);
        const staffer = addMember(guildA, '100000000000000007', { roles: [guildA._roles.get(ROLE_STAFF)] });
        const d = await decide('close_ticket', { ticketId: TICKET, reason: 'done' }, ctx(staffer.id, guildA));
        assert.equal(d.allowed, true);
        assert.equal(d.grant.isTicketStaff, true);
    });

    test('non-staff cannot open a ticket for someone else', async () => {
        assert.equal((await decide('open_ticket', { topic: 't', userId: VICTIM }, ctx(USER, guildA))).allowed, false);
        assert.equal((await decide('open_ticket', { topic: 't' }, ctx(USER, guildA))).allowed, true);
    });

    test('configure_tickets requires Administrator', async () => {
        assert.equal((await decide('configure_tickets', {}, ctx(MOD, guildA))).allowed, false);
        assert.equal((await decide('configure_tickets', {}, ctx(ADMIN_B, guildB))).allowed, true);
    });
});

describe('bot owner tools', () => {
    test('dynamic commands are owner-only (they fire in every server)', async () => {
        assert.equal((await decide('create_dynamic_command', { trigger: '!x', response: 'y' }, ctx(OWNER, guildA))).allowed, false);
        process.env.BOT_OWNER_IDS = `999, ${USER}`;
        assert.equal((await decide('create_dynamic_command', { trigger: '!x', response: 'y' }, ctx(USER, null))).allowed, true);
    });
});

describe('executeTool', () => {
    let calls, original;
    beforeEach(() => {
        calls = [];
        original = pluginManager.executePlugin;
        pluginManager.executePlugin = async (name, args, c, grant) => { calls.push({ name, args, grant }); return { success: true }; };
    });
    afterEach(() => { pluginManager.executePlugin = original; });

    test('denied calls never reach the plugin', async () => {
        const result = await authGate.executeTool({ name: 'ban_member', args: { userId: VICTIM, reason: 'r' } }, ctx(USER, guildA));
        assert.equal(result.success, false);
        assert.match(result.error, /PERMISSION DENIED/);
        assert.equal(calls.length, 0);
    });

    test('allowed calls reach the plugin with the grant', async () => {
        await authGate.executeTool({ name: 'lookup_member', args: { userId: VICTIM } }, ctx(USER, guildA));
        assert.equal(calls.length, 1);
        assert.equal(calls[0].grant.principalId, USER);
        assert.equal(calls[0].args.guildId, GUILD_A);
    });

    test('cancelled confirmation does not execute', async () => {
        const c = ctx(MOD, guildA);
        c.reply = async () => ({
            awaitMessageComponent: async () => ({ customId: 'authgate:cancel', update: async () => { } }),
            edit: async () => { }
        });
        const result = await authGate.executeTool({ name: 'ban_member', args: { userId: VICTIM, reason: 'r' } }, c);
        assert.equal(result.success, false);
        assert.equal(calls.length, 0);
    });

    test('confirmed action executes', async () => {
        const c = ctx(MOD, guildA);
        c.reply = async () => ({
            awaitMessageComponent: async () => ({ customId: 'authgate:confirm', update: async () => { } }),
            edit: async () => { }
        });
        await authGate.executeTool({ name: 'ban_member', args: { userId: VICTIM, reason: 'r' } }, c);
        assert.equal(calls.length, 1);
    });
});
