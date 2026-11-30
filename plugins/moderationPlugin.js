const { PermissionsBitField } = require('discord.js');

/**
 * Moderation & guild state. One tool per action so utils/authGate.js can apply
 * a separate permission policy to each. No user-permission checks live here.
 */

// Recorded in the server audit log, which otherwise only shows the bot.
function auditReason(reason, grant) {
    return `${reason} (via Gem, in conversation with ${grant.member.user.tag})`.slice(0, 512);
}

async function fetchMember(guild, userId) {
    return guild.members.cache.get(userId) || await guild.members.fetch(userId).catch(() => null);
}

function requireReason(args) {
    if (!args.reason || String(args.reason).trim() === '') {
        return { success: false, error: 'A reason must be provided for moderation actions.' };
    }
    return null;
}

const guildIdProp = { type: 'string', description: 'The ID of the Discord guild (server).' };

module.exports = [
    {
        name: 'get_server_info',
        description: 'Get basic information about the current server: name, member count, description, owner, creation date.',
        inputSchema: { type: 'object', properties: { guildId: guildIdProp }, required: ['guildId'] },
        execute: async (args, client, grant) => {
            const { guild } = grant;
            return {
                success: true,
                data: {
                    id: guild.id,
                    name: guild.name,
                    memberCount: guild.memberCount,
                    description: guild.description,
                    ownerId: guild.ownerId,
                    createdAt: guild.createdAt
                }
            };
        }
    },
    {
        name: 'list_channels',
        description: 'List the channels in the current server that the requesting user can see.',
        inputSchema: { type: 'object', properties: { guildId: guildIdProp }, required: ['guildId'] },
        execute: async (args, client, grant) => {
            const channels = await grant.guild.channels.fetch();
            const visible = channels
                .filter(c => c && c.permissionsFor(grant.member)?.has(PermissionsBitField.Flags.ViewChannel))
                .map(c => ({ id: c.id, name: c.name, type: c.type, parentId: c.parentId }));
            return { success: true, data: visible };
        }
    },
    {
        name: 'lookup_member',
        description: 'Look up a server member by user ID or username: display name, join date, roles.',
        inputSchema: {
            type: 'object',
            properties: {
                guildId: guildIdProp,
                userId: { type: 'string', description: 'The ID of the member to look up.' },
                username: { type: 'string', description: 'The username to search for, if userId is unknown.' }
            },
            required: ['guildId']
        },
        execute: async (args, client, grant) => {
            const { guild } = grant;
            let member = null;
            if (args.userId) {
                member = await fetchMember(guild, args.userId);
            } else if (args.username) {
                const found = await guild.members.fetch({ query: args.username, limit: 1 }).catch(() => null);
                member = found ? found.first() : null;
            }
            if (!member) return { success: false, error: 'Member not found.' };

            return {
                success: true,
                data: {
                    id: member.id,
                    username: member.user.username,
                    displayName: member.displayName,
                    joinedAt: member.joinedAt,
                    roles: member.roles.cache.map(r => ({ id: r.id, name: r.name })),
                    bot: member.user.bot
                }
            };
        }
    },
    {
        name: 'kick_member',
        description: 'Kick a member from the server. Requires a reason. The requesting user must have Kick Members permission; they will be asked to confirm.',
        inputSchema: {
            type: 'object',
            properties: {
                guildId: guildIdProp,
                userId: { type: 'string', description: 'The ID of the member to kick.' },
                reason: { type: 'string', description: 'Why the member is being kicked.' }
            },
            required: ['guildId', 'userId', 'reason']
        },
        execute: async (args, client, grant) => {
            const invalid = requireReason(args);
            if (invalid) return invalid;

            const member = await fetchMember(grant.guild, args.userId);
            if (!member) return { success: false, error: 'Member not found in the guild.' };
            if (!member.kickable) {
                return { success: false, error: 'I cannot kick this member. Their highest role may be above mine, or I lack the Kick Members permission.' };
            }

            await member.kick(auditReason(args.reason, grant));
            return { success: true, message: `Kicked ${member.user.username} for: ${args.reason}` };
        }
    },
    {
        name: 'ban_member',
        description: 'Ban a user from the server (works even if they already left). Requires a reason. The requesting user must have Ban Members permission; they will be asked to confirm.',
        inputSchema: {
            type: 'object',
            properties: {
                guildId: guildIdProp,
                userId: { type: 'string', description: 'The ID of the user to ban.' },
                reason: { type: 'string', description: 'Why the user is being banned.' }
            },
            required: ['guildId', 'userId', 'reason']
        },
        execute: async (args, client, grant) => {
            const invalid = requireReason(args);
            if (invalid) return invalid;

            const member = await fetchMember(grant.guild, args.userId);
            if (member && !member.bannable) {
                return { success: false, error: 'I cannot ban this member. Their highest role may be above mine, or I lack the Ban Members permission.' };
            }

            await grant.guild.members.ban(args.userId, { reason: auditReason(args.reason, grant) });
            return { success: true, message: `Banned user ${member ? member.user.username : args.userId} for: ${args.reason}` };
        }
    },
    {
        name: 'timeout_member',
        description: 'Time out a member so they cannot chat for a duration. Requires a reason. You may time out the person currently talking to you for up to 10 minutes on your own; timing out anyone else requires the requesting user to have Timeout Members permission. No confirmation is needed for timeouts, so use your own judgment.',
        inputSchema: {
            type: 'object',
            properties: {
                guildId: guildIdProp,
                userId: { type: 'string', description: 'The ID of the member to time out.' },
                durationMs: { type: 'number', description: 'Timeout duration in milliseconds (max 28 days).' },
                reason: { type: 'string', description: 'Why the member is being timed out.' }
            },
            required: ['guildId', 'userId', 'durationMs', 'reason']
        },
        execute: async (args, client, grant) => {
            const invalid = requireReason(args);
            if (invalid) return invalid;
            if (!args.durationMs || typeof args.durationMs !== 'number') {
                return { success: false, error: 'durationMs must be a valid number.' };
            }

            const member = await fetchMember(grant.guild, args.userId);
            if (!member) return { success: false, error: 'Member not found in the guild.' };
            if (!member.moderatable) {
                return { success: false, error: 'I cannot time out this member. Their highest role may be above mine, or I lack the Timeout Members permission.' };
            }

            await member.timeout(args.durationMs, auditReason(args.reason, grant));
            return { success: true, message: `Timed out ${member.user.username} for ${Math.round(args.durationMs / 1000)}s. Reason: ${args.reason}` };
        }
    }
];
