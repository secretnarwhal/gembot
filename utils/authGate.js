const { PermissionsBitField, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = require('discord.js');
const pluginManager = require('./pluginManager');
const mcpClient = require('./mcpClient');
const ticketStore = require('./ticketStore');
const github = require('./github');
const githubStore = require('./githubStore');

/**
 * THE permission gate. Every tool call the AI makes goes through executeTool(),
 * and this file is the single source of truth for who may do what.
 *
 * Rules the gate enforces:
 *  - The principal is always the human who started the turn (message author or /gem user).
 *    Never the model, never anything inside tool arguments.
 *  - Permissions are the principal's real Discord permissions in the TARGET server,
 *    plus role hierarchy, so the bot can never be used to exceed them.
 *  - Inside a server, tools may only act on that server (no cross-server actions).
 *  - Fail closed: a tool with no policy below is denied. New plugins (including
 *    AI-written ones) do nothing until a human adds their policy here.
 *  - Kicks and bans need a button confirmation from the principal, so
 *    instructions smuggled in via chat history, files or web pages can't
 *    silently borrow a moderator's authority. Everything else runs on the
 *    permission checks alone.
 *
 * Plugins still check the BOT's own capabilities (bot role position, missing
 * bot permissions). They must not make their own user-permission decisions.
 */

const SNOWFLAKE = /^\d{17,20}$/;
const SCOPES = new Set(['any', 'owner', 'guild', 'ticket']);
const SELF_TIMEOUT_MAX_MS = 10 * 60 * 1000;
const CONFIRM_TIMEOUT_MS = 60 * 1000;

const botOwnerIds = () => new Set(
    (process.env.BOT_OWNER_IDS || '').split(',').map(id => id.trim()).filter(Boolean)
);

// Model-written text shown in a confirmation prompt: one line, bounded length.
function clip(text, max = 200) {
    const oneLine = String(text ?? 'none given').replace(/\s+/g, ' ').trim();
    return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function formatDuration(ms) {
    const seconds = Math.round(Number(ms) / 1000);
    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
    if (seconds < 86400) return `${Math.round(seconds / 3600)} h`;
    return `${Math.round(seconds / 86400)} days`;
}

// --- Policy building blocks ---
// Checks return a denial reason string, or null to allow.
// They are called as check(args, grant, ctx).

function isGuildOwner(member) {
    return member.id === member.guild.ownerId;
}

async function fetchTarget(guild, userId) {
    if (!SNOWFLAKE.test(String(userId || ''))) return null;
    return guild.members.fetch(userId).catch(() => null);
}

async function outranksTarget(args, grant) {
    if (!SNOWFLAKE.test(String(args.userId || ''))) return 'a valid target userId is required';
    if (args.userId === grant.principalId) return "you can't use this on yourself";

    const target = await fetchTarget(grant.guild, args.userId);
    if (!target) return null; // Not in the server (e.g. pre-emptive ban): nothing to outrank
    if (isGuildOwner(target)) return 'nobody can moderate the server owner';
    if (isGuildOwner(grant.member)) return null;
    if (grant.member.roles.highest.comparePositionTo(target.roles.highest) <= 0) {
        return `your highest role must be above ${target.user.tag}'s highest role`;
    }
    return null;
}

async function outranksRole(args, grant) {
    if (!SNOWFLAKE.test(String(args.roleId || ''))) return 'a valid roleId is required';
    const role = await grant.guild.roles.fetch(args.roleId).catch(() => null);
    if (!role) return `role ${args.roleId} does not exist in this server`;
    if (isGuildOwner(grant.member)) return null;
    if (grant.member.roles.highest.comparePositionTo(role) <= 0) {
        return `your highest role must be above the "${role.name}" role`;
    }
    return null;
}

// Stops a Manage Roles user minting a role with permissions they don't have.
async function holdsGrantedPermissions(args, grant) {
    if (args.permissions === undefined) return null;
    if (!Array.isArray(args.permissions)) return 'permissions must be an array of permission names';
    const unknown = args.permissions.filter(p => !Object.hasOwn(PermissionsBitField.Flags, p));
    if (unknown.length) return `unknown permission name(s): ${unknown.join(', ')}`;
    const missing = grant.member.permissions.missing(args.permissions);
    if (missing.length) return `you can't grant permissions you don't have yourself: ${missing.join(', ')}`;
    return null;
}

// The bot may time out whoever is talking to it for a short while (persona feature).
// Timing out anyone else needs real Timeout Members permission + hierarchy.
async function timeoutRule(args, grant) {
    const duration = Number(args.durationMs);
    if (args.userId === grant.principalId) {
        if (!(duration > 0 && duration <= SELF_TIMEOUT_MAX_MS)) {
            return `the person talking to me can only be timed out for up to ${formatDuration(SELF_TIMEOUT_MAX_MS)}`;
        }
        grant.selfTimeout = true;
        return null;
    }
    if (!grant.member.permissions.has(PermissionsBitField.Flags.ModerateMembers)) {
        return 'timing out other members requires the Timeout Members permission';
    }
    return outranksTarget(args, grant);
}

async function ticketOwnerOrStaff(args, grant) {
    if (grant.ticket.createdById === grant.principalId || grant.isTicketStaff) return null;
    return 'only the ticket owner or ticket staff can do that';
}

async function openTicketRule(args, grant) {
    if (!args.userId || args.userId === grant.principalId || grant.isTicketStaff) return null;
    return 'only ticket staff can open a ticket on behalf of another user';
}

// --- GitHub ---
// The bot's GitHub token may reach more repos than a server should touch, so a
// server only ever works on the repos the bot owner configured for it.

// Administrators, the bot owner and the configured maintainer roles.
function isGithubMaintainer(member, config) {
    return botOwnerIds().has(member.id)
        || member.permissions.has(PermissionsBitField.Flags.Administrator)
        || config.maintainer_role_ids.some(roleId => member.roles.cache.has(roleId));
}

async function githubAccess(args, grant, ctx) {
    const config = await githubStore.getGuildConfig(ctx.client, grant.guild.id);
    if (!config.repos.length) {
        return "GitHub isn't set up for this server yet (the bot owner can do that with configure_github)";
    }
    grant.githubConfig = config;
    grant.isGithubMaintainer = grant.isBotOwner || isGithubMaintainer(grant.member, config);
    return null;
}

// Pins args.repo to one of the server's configured repos (the first by default).
async function githubRepo(args, grant, ctx) {
    const denied = await githubAccess(args, grant, ctx);
    if (denied) return denied;

    const { repos } = grant.githubConfig;
    const wanted = String(args.repo || '').trim().toLowerCase();
    const repo = wanted
        ? repos.find(r => r.toLowerCase() === wanted || r.toLowerCase().split('/')[1] === wanted)
        : repos[0];
    if (!repo) return `this server can only work on: ${repos.join(', ')}`;
    args.repo = repo;
    return null;
}

async function githubMaintainer(args, grant) {
    return grant.isGithubMaintainer ? null : 'only GitHub maintainers (server Administrators or a configured maintainer role) can do that';
}

// Also enforced underneath every API call in utils/github.js; denying here
// means the user is told why instead of the call failing later.
async function deletableBranch(args) {
    if (!github.branchName(args.name)) return 'a branch name is required';
    return github.isProtectedBranch(args.name)
        ? `the "${github.branchName(args.name)}" branch is protected and can never be deleted`
        : null;
}

async function linkGithubUserRule(args, grant) {
    if (!args.userId || args.userId === grant.principalId) return null;
    if (!SNOWFLAKE.test(String(args.userId))) return 'a valid userId is required';
    return grant.isGithubMaintainer ? null : 'only GitHub maintainers can link an account for someone else';
}

async function botOwnerOnly(args, grant) {
    return grant.isBotOwner ? null : 'only the bot owner can use this';
}

const all = (...checks) => async (args, grant, ctx) => {
    for (const check of checks) {
        const reason = await check(args, grant, ctx);
        if (reason) return reason;
    }
    return null;
};

const githubRead = { scope: 'guild', check: githubRepo };
const githubWrite = { scope: 'guild', check: all(githubRepo, githubMaintainer) };

// --- THE POLICY TABLE ---
// scope:   'any' (anyone, anywhere) | 'owner' (BOT_OWNER_IDS only)
//          'guild' (member of the target server) | 'ticket' (server resolved from args.ticketId)
// perms:   Discord permission flags the principal must hold in that server
// check:   extra rule, returns a denial reason or null
// confirm: (args, grant) => summary string to require a button confirmation, or null

const POLICIES = {
    // Public
    web_search: { scope: 'any' },
    read_webpage: { scope: 'any' },
    search_mtg_cards: { scope: 'any' },
    show_mtg_card: { scope: 'any' },
    list_dynamic_commands: { scope: 'any' },

    // Bot owner: these affect every server the bot is in
    create_dynamic_command: { scope: 'owner' },
    delete_dynamic_command: { scope: 'owner' },

    // Any server member (same info Discord already shows members)
    get_server_info: { scope: 'guild' },
    list_channels: { scope: 'guild' },
    lookup_member: { scope: 'guild' },
    list_roles: { scope: 'guild' },

    // Tickets
    open_ticket: { scope: 'guild', check: openTicketRule },
    list_tickets: { scope: 'guild' },
    reply_ticket: { scope: 'ticket', check: ticketOwnerOrStaff },
    close_ticket: { scope: 'ticket', check: ticketOwnerOrStaff },
    configure_tickets: { scope: 'guild', perms: ['Administrator'] },

    // Moderation
    kick_member: {
        scope: 'guild', perms: ['KickMembers'], check: outranksTarget,
        confirm: (args) => `Kick <@${args.userId}> — reason: ${clip(args.reason)}`
    },
    ban_member: {
        scope: 'guild', perms: ['BanMembers'], check: outranksTarget,
        confirm: (args) => `Ban <@${args.userId}> — reason: ${clip(args.reason)}`
    },
    timeout_member: { scope: 'guild', check: timeoutRule },

    // Roles
    create_role: {
        scope: 'guild', perms: ['ManageRoles'], check: holdsGrantedPermissions
    },
    update_role: {
        scope: 'guild', perms: ['ManageRoles'], check: all(outranksRole, holdsGrantedPermissions)
    },
    assign_role: {
        scope: 'guild', perms: ['ManageRoles'], check: outranksRole
    },
    remove_role: {
        scope: 'guild', perms: ['ManageRoles'], check: outranksRole
    },

    // GitHub: any member of a connected server can look, file issues and comment
    list_github_issues: githubRead,
    get_github_issue: githubRead,
    list_github_pull_requests: githubRead,
    get_github_pull_request: githubRead,
    list_github_branches: githubRead,
    create_github_issue: githubRead,
    comment_on_github: githubRead,
    link_github_user: { scope: 'guild', check: all(githubAccess, linkGithubUserRule) },

    // GitHub: maintainers manage issues, branches and pull requests
    update_github_issue: githubWrite,
    create_github_branch: githubWrite,
    create_github_pull_request: githubWrite,
    update_github_pull_request: githubWrite,
    send_pr_reminder: { scope: 'guild', check: all(githubAccess, githubMaintainer) },
    merge_github_pull_request: githubWrite,
    delete_github_branch: { scope: 'guild', check: all(githubRepo, githubMaintainer, deletableBranch) },

    // GitHub: the token is the bot owner's, so only they decide which repos a server gets
    configure_github: { scope: 'guild', check: botOwnerOnly }
};

// --- Scope resolution ---

async function resolveGuild(requestedGuildId, ctx) {
    const { client } = ctx;
    if (ctx.guildId) {
        if (requestedGuildId && requestedGuildId !== ctx.guildId) {
            return { reason: 'tools can only act on the server this conversation is in' };
        }
        // guild is null when Gem is used as a user-installed app in a server it isn't in
        const guild = ctx.guild || client.guilds.cache.get(ctx.guildId);
        return guild ? { guild } : { reason: "I'm not a member of this server, so server tools don't work here" };
    }
    if (!SNOWFLAKE.test(String(requestedGuildId || ''))) {
        return { reason: 'no server specified; ask the user which server they mean' };
    }
    const guild = await client.guilds.fetch(requestedGuildId).catch(() => null);
    return guild ? { guild } : { reason: "that server doesn't exist or I'm not in it" };
}

/**
 * Decide whether ctx's principal may run toolName with args.
 * May normalize args in place (e.g. pinning guildId to the current server).
 *
 * @returns {Promise<{allowed: true, grant: object, confirmation: string|null} | {allowed: false, reason: string}>}
 */
async function authorize(toolName, args, ctx) {
    const deny = (reason) => ({ allowed: false, reason });
    const principalId = ctx.user?.id;
    if (!principalId) return deny('could not identify who is asking');

    // hasOwn, not POLICIES[name]: names like "constructor" must not match Object.prototype
    const policy = Object.hasOwn(POLICIES, toolName) ? POLICIES[toolName] : null;
    if (!policy || !SCOPES.has(policy.scope)) return deny(`"${toolName}" has no permission policy, so it is disabled`);

    const grant = { principalId, isBotOwner: botOwnerIds().has(principalId) };

    if (policy.scope === 'owner' && !grant.isBotOwner) {
        return deny('only the bot owner can use this');
    }

    if (policy.scope === 'guild' || policy.scope === 'ticket') {
        let requestedGuildId = args.guildId;
        if (policy.scope === 'ticket') {
            const tickets = await ticketStore.readTickets(ctx.client);
            if (!SNOWFLAKE.test(String(args.ticketId || '')) || !Object.hasOwn(tickets, args.ticketId)) {
                return deny(`no ticket found with ID ${args.ticketId}`);
            }
            grant.ticket = tickets[args.ticketId];
            requestedGuildId = grant.ticket.guildId;
        }

        const { guild, reason } = await resolveGuild(requestedGuildId, ctx);
        if (!guild) return deny(reason);

        const member = await guild.members.fetch(principalId).catch(() => null);
        if (!member) return deny(`you are not a member of ${guild.name}`);

        if (policy.perms) {
            const missing = member.permissions.missing(policy.perms);
            if (missing.length) return deny(`you need the ${missing.join(', ')} permission in ${guild.name}`);
        }

        const ticketConfig = await ticketStore.getGuildConfig(ctx.client, guild.id);
        grant.guild = guild;
        grant.member = member;
        grant.isTicketStaff = member.permissions.has(PermissionsBitField.Flags.Administrator)
            || (ticketConfig.staff_role_ids || []).some(roleId => member.roles.cache.has(roleId));

        if (policy.scope === 'guild') args.guildId = guild.id;
    }

    if (policy.check) {
        const reason = await policy.check(args, grant, ctx);
        if (reason) return deny(reason);
    }

    return { allowed: true, grant, confirmation: policy.confirm ? policy.confirm(args, grant) : null };
}

// --- Confirmation ---

async function requestConfirmation(ctx, summary) {
    const principalId = ctx.user.id;
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('authgate:confirm').setLabel('Confirm').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId('authgate:cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary)
    );

    const prompt = await ctx.reply({
        content: `⚠️ <@${principalId}>, confirm this action:\n> ${summary}`,
        components: [row],
        allowedMentions: { users: [principalId], roles: [], repliedUser: false }
    });

    try {
        const click = await prompt.awaitMessageComponent({
            time: CONFIRM_TIMEOUT_MS,
            filter: (interaction) => {
                if (interaction.user.id === principalId) return true;
                interaction.reply({ content: 'Only the person who asked can confirm this.', flags: MessageFlags.Ephemeral }).catch(() => { });
                return false;
            }
        });
        const confirmed = click.customId === 'authgate:confirm';
        await click.update({ content: `${confirmed ? '✅ Confirmed' : '❌ Cancelled'}:\n> ${summary}`, components: [] }).catch(() => { });
        return confirmed;
    } catch (e) {
        await prompt.edit({ content: `⌛ Timed out, nothing was done:\n> ${summary}`, components: [] }).catch(() => { });
        return false;
    }
}

// --- The single entry point for running a tool ---

function logDecision(toolName, ctx, outcome) {
    const where = ctx.guildId ? `guild ${ctx.guildId}` : 'DM';
    console.log(`[AuthGate] ${outcome} ${toolName} for ${ctx.user?.tag} (${ctx.user?.id}) in ${where}`);
}

/**
 * @param {{name: string, args?: object}} call - function call from the model
 * @param {object} ctx - built by the caller from the Discord event, never from model output
 * @param {import('discord.js').Client} ctx.client
 * @param {import('discord.js').User} ctx.user - the human who is talking to Gem
 * @param {string|null} ctx.guildId - server the conversation is in (null for DMs)
 * @param {import('discord.js').Guild|null} ctx.guild - null if Gem isn't a member of that server
 * @param {(options: object) => Promise<import('discord.js').Message>} ctx.reply - posts the confirmation prompt
 * @param {object} [ctx.output] - from conversation.createTurnOutput(), lets tools add embeds to the reply
 */
async function executeTool(call, ctx) {
    const args = { ...(call.args || {}) };

    let decision;
    try {
        decision = await authorize(call.name, args, ctx);
    } catch (error) {
        decision = { allowed: false, reason: `permission check failed (${error.message})` };
    }
    if (!decision.allowed) {
        logDecision(call.name, ctx, `DENY (${decision.reason})`);
        return { success: false, error: `PERMISSION DENIED for the user who asked (not a bot problem): ${decision.reason}.` };
    }

    if (decision.confirmation) {
        const confirmed = await requestConfirmation(ctx, decision.confirmation);
        if (!confirmed) {
            logDecision(call.name, ctx, 'NOT CONFIRMED');
            return { success: false, error: 'The user did not confirm this action, so it was NOT performed.' };
        }
        // Permissions may have changed while the prompt was open
        decision = await authorize(call.name, args, ctx);
        if (!decision.allowed) {
            logDecision(call.name, ctx, `DENY after confirm (${decision.reason})`);
            return { success: false, error: `PERMISSION DENIED for the user who asked (not a bot problem): ${decision.reason}.` };
        }
    }

    logDecision(call.name, ctx, 'ALLOW');
    try {
        if (call.name.startsWith('mcp_')) {
            return await mcpClient.handleGeminiFunctionCall(call.name, args);
        }
        return await pluginManager.executePlugin(call.name, args, ctx.client, decision.grant, ctx.output);
    } catch (error) {
        console.error(`Error executing tool ${call.name}:`, error);
        return { success: false, error: error.message };
    }
}

function findToolsWithoutPolicy(toolNames) {
    return toolNames.filter(name => !Object.hasOwn(POLICIES, name));
}

module.exports = { isGithubMaintainer, executeTool, authorize, findToolsWithoutPolicy, POLICIES, SELF_TIMEOUT_MAX_MS };
