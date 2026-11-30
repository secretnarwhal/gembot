const { ChannelType, EmbedBuilder } = require('discord.js');
const ticketStore = require('../utils/ticketStore');
const { stripEmojis } = require('../utils/emoji');

/**
 * Support tickets as private threads, driven by the AI.
 *
 * Opening a ticket registers the new thread in client.allowedChannels, so the
 * normal messageCreate.js flow lets Gem keep chatting inside it with no extra
 * tool -- reply_ticket exists only for posting into a ticket from elsewhere.
 *
 * Who may do what (ticket owner vs staff, Administrator for configuration) is
 * decided in utils/authGate.js, which passes its decision in as `grant`.
 */

/**
 * Look up a ticket by its thread ID, returning both the record and the key.
 */
async function getTicket(client, ticketId) {
    const tickets = await ticketStore.readTickets(client);
    const ticket = tickets[ticketId];
    if (!ticket) throw new Error(`No ticket found with ID ${ticketId}.`);
    return { tickets, ticket };
}

module.exports = [
    {
        name: 'open_ticket',
        description: 'Open a new private support ticket thread for a user with a bug, account problem, or anything needing staff follow-up, or who explicitly asks for a ticket. The thread is private to the ticket opener, staff and you. Use this instead of only talking about the problem.',
        inputSchema: {
            type: 'OBJECT',
            properties: {
                guildId: { type: 'STRING', description: 'The ID of the guild/server to open the ticket in.' },
                topic: { type: 'STRING', description: 'Short summary of the issue, used for the thread name, e.g. "cant access voice channels".' },
                details: { type: 'STRING', description: 'Fuller description of the issue, posted as the opening message in the ticket thread.' },
                userId: { type: 'STRING', description: 'The user the ticket is for. Defaults to whoever is talking to you. Only set this to someone else if you are staff opening a ticket on their behalf.' }
            },
            required: ['guildId', 'topic']
        },
        execute: async (args, client, grant) => {
            try {
                const { guild } = grant;
                const guildConfig = await ticketStore.getGuildConfig(client, guild.id);
                const ownerId = args.userId || grant.principalId;

                const owner = guild.members.cache.get(ownerId) || await guild.members.fetch(ownerId).catch(() => null);
                if (!owner) throw new Error(`User ${ownerId} is not a member of this server.`);

                const parent = await ticketStore.resolveParentChannel(client, guild, guildConfig);
                ticketStore.checkThreadPermissions(guild, parent);

                const thread = await parent.threads.create({
                    name: ticketStore.clampName(`ticket-${stripEmojis(args.topic).trim()}`),
                    type: ChannelType.PrivateThread,
                    invitable: false,
                    autoArchiveDuration: 10080,
                    reason: `Support ticket for ${owner.user.tag}`
                });

                await thread.members.add(ownerId);

                const embed = new EmbedBuilder()
                    .setTitle('🎫 Support Ticket')
                    .setDescription(stripEmojis(args.details || args.topic))
                    .addFields(
                        { name: 'Opened by', value: `<@${ownerId}>`, inline: true },
                        { name: 'Topic', value: stripEmojis(args.topic).slice(0, 1024), inline: true }
                    )
                    .setTimestamp();

                const opening = await thread.send({ content: `<@${ownerId}>`, embeds: [embed] });
                await opening.pin().catch(() => { });

                const tickets = await ticketStore.readTickets(client);
                const now = new Date().toISOString();
                tickets[thread.id] = {
                    guildId: guild.id,
                    createdById: ownerId,
                    claimedById: null,
                    status: 'open',
                    topic: args.topic,
                    createdAt: now,
                    closedAt: null,
                    closedById: null,
                    closedReason: null,
                    lastMessageAt: now
                };
                await ticketStore.writeTickets(client, tickets);
                await ticketStore.registerTicketChannel(client, thread.id);

                return {
                    success: true,
                    ticketId: thread.id,
                    message: `Ticket opened: <#${thread.id}> (ID ${thread.id}) for <@${ownerId}>. You can talk to them directly in that thread now.`
                };
            } catch (error) {
                return { success: false, error: error.message };
            }
        }
    },
    {
        name: 'reply_ticket',
        description: 'Post a message into an existing open ticket thread from outside it, e.g. you are in a DM or another channel and need to relay an update. You do NOT need this to reply while you are already inside the ticket thread -- just answer normally there.',
        inputSchema: {
            type: 'OBJECT',
            properties: {
                ticketId: { type: 'STRING', description: 'The ticket ID, which is the Discord thread ID.' },
                message: { type: 'STRING', description: 'The message to post into the ticket thread.' }
            },
            required: ['ticketId', 'message']
        },
        execute: async (args, client) => {
            try {
                const { tickets, ticket } = await getTicket(client, args.ticketId);
                if (ticket.status !== 'open') {
                    return { success: false, error: `Ticket ${args.ticketId} is closed. Reopen it before posting.` };
                }

                const thread = await client.channels.fetch(args.ticketId).catch(() => null);
                if (!thread) throw new Error(`Ticket thread ${args.ticketId} no longer exists.`);
                if (thread.archived) await thread.setArchived(false).catch(() => { });

                await thread.send(stripEmojis(args.message).slice(0, 2000));

                ticket.lastMessageAt = new Date().toISOString();
                tickets[args.ticketId] = ticket;
                await ticketStore.writeTickets(client, tickets);

                return { success: true, message: `Posted into ticket <#${args.ticketId}>.` };
            } catch (error) {
                return { success: false, error: error.message };
            }
        }
    },
    {
        name: 'close_ticket',
        description: 'Close a support ticket: posts a closing summary in the thread, then archives and locks it. Use when the issue is resolved or the ticket owner or staff asks to close it.',
        inputSchema: {
            type: 'OBJECT',
            properties: {
                ticketId: { type: 'STRING', description: 'The ticket ID, which is the Discord thread ID.' },
                reason: { type: 'STRING', description: 'Short reason the ticket is being closed, posted into the thread.' }
            },
            required: ['ticketId', 'reason']
        },
        execute: async (args, client, grant) => {
            try {
                const { tickets, ticket } = await getTicket(client, args.ticketId);
                if (ticket.status === 'closed') {
                    return { success: false, error: `Ticket ${args.ticketId} is already closed.` };
                }

                const thread = await client.channels.fetch(args.ticketId).catch(() => null);
                if (thread) {
                    if (thread.archived) await thread.setArchived(false).catch(() => { });

                    const embed = new EmbedBuilder()
                        .setTitle('📦 Ticket Closed')
                        .setDescription(stripEmojis(args.reason).slice(0, 4096))
                        .addFields({ name: 'Closed by', value: `<@${grant.principalId}>`, inline: true })
                        .setTimestamp();
                    await thread.send({ embeds: [embed] }).catch(() => { });

                    // Locking needs Manage Threads; fall back to archiving alone.
                    await thread.edit({ archived: true, locked: true, reason: args.reason })
                        .catch(async () => { await thread.edit({ archived: true, reason: args.reason }).catch(() => { }); });
                }

                ticket.status = 'closed';
                ticket.closedAt = new Date().toISOString();
                ticket.closedById = grant.principalId;
                ticket.closedReason = args.reason;
                tickets[args.ticketId] = ticket;
                await ticketStore.writeTickets(client, tickets);

                return { success: true, message: `Ticket ${args.ticketId} closed and archived.` };
            } catch (error) {
                return { success: false, error: error.message };
            }
        }
    },
    {
        name: 'list_tickets',
        description: 'List support tickets in a server. Staff see every ticket; everyone else only ever sees their own.',
        inputSchema: {
            type: 'OBJECT',
            properties: {
                guildId: { type: 'STRING', description: 'The ID of the guild/server.' },
                status: { type: 'STRING', description: "Filter by status: 'open', 'closed', or 'all'. Defaults to 'open'." }
            },
            required: ['guildId']
        },
        execute: async (args, client, grant) => {
            try {
                const status = (args.status || 'open').toLowerCase();
                const tickets = await ticketStore.readTickets(client);

                const list = Object.entries(tickets)
                    .filter(([, t]) => t.guildId === grant.guild.id)
                    .filter(([, t]) => status === 'all' || t.status === status)
                    // Never trust the model to filter: non-staff only ever see their own.
                    .filter(([, t]) => grant.isTicketStaff || t.createdById === grant.principalId)
                    .map(([id, t]) => ({
                        ticketId: id,
                        openedBy: t.createdById,
                        topic: t.topic,
                        status: t.status,
                        createdAt: t.createdAt,
                        closedReason: t.closedReason
                    }));

                return { success: true, viewerIsStaff: grant.isTicketStaff, count: list.length, tickets: list };
            } catch (error) {
                return { success: false, error: error.message };
            }
        }
    },
    {
        name: 'configure_tickets',
        description: 'Admin only: set which channel new ticket threads are created under, and/or which roles count as ticket staff. Optional -- tickets work without this via an auto-created #tickets channel and Administrator-only staff.',
        inputSchema: {
            type: 'OBJECT',
            properties: {
                guildId: { type: 'STRING', description: 'The ID of the guild/server.' },
                parentChannelId: { type: 'STRING', description: 'ID of an existing text channel to create ticket threads under.' },
                staffRoleIds: {
                    type: 'ARRAY',
                    items: { type: 'STRING' },
                    description: 'Role IDs that count as ticket staff, in addition to Administrators.'
                }
            },
            required: ['guildId']
        },
        execute: async (args, client, grant) => {
            try {
                const { guild } = grant;
                const patch = {};

                if (args.parentChannelId) {
                    const channel = await guild.channels.fetch(args.parentChannelId).catch(() => null);
                    if (!channel || channel.type !== ChannelType.GuildText) {
                        throw new Error(`Channel ${args.parentChannelId} is not a text channel in this server.`);
                    }
                    patch.parent_channel_id = channel.id;
                }

                if (Array.isArray(args.staffRoleIds)) {
                    const roles = await guild.roles.fetch();
                    const unknown = args.staffRoleIds.filter(id => !roles.has(id));
                    if (unknown.length) throw new Error(`Unknown role ID(s): ${unknown.join(', ')}.`);
                    patch.staff_role_ids = args.staffRoleIds;
                }

                if (!Object.keys(patch).length) {
                    const current = await ticketStore.getGuildConfig(client, guild.id);
                    return { success: true, message: 'Nothing changed. Current ticket config returned.', config: current };
                }

                const config = await ticketStore.setGuildConfig(client, guild.id, patch);
                return { success: true, message: 'Ticket configuration updated.', config };
            } catch (error) {
                return { success: false, error: error.message };
            }
        }
    }
];
