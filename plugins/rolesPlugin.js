const { PermissionsBitField } = require('discord.js');

/**
 * Utility to check if the bot itself has permission to manage roles
 */
async function checkBotPermissions(guild, client) {
    if (!guild.members.me) {
        if (client && client.user) {
            try { await guild.members.fetch(client.user.id); } catch (e) { }
        }
    }
    if (!guild.members.me) {
        throw new Error("Bot member not found in guild.");
    }
    if (!guild.members.me.permissions.has(PermissionsBitField.Flags.ManageRoles)) {
        throw new Error("Bot lacks the 'ManageRoles' permission in this server.");
    }
}

// Who may use these tools (Manage Roles, role hierarchy, no granting permissions
// you don't hold) is decided in utils/authGate.js. Only bot capability checks live here.

/**
 * Utility to parse permission string flags into bitfield flags safely
 */
function parsePermissions(permsArray) {
    if (!permsArray) return undefined;
    const permissions = [];
    for (const p of permsArray) {
        if (PermissionsBitField.Flags[p]) {
            permissions.push(PermissionsBitField.Flags[p]);
        }
    }
    return permissions;
}

module.exports = [
    {
        name: 'create_role',
        description: 'Create a new role in the current server with customizable colors and permissions.',
        inputSchema: {
            type: 'OBJECT',
            properties: {
                guildId: { type: 'STRING', description: 'The ID of the guild/server.' },
                name: { type: 'STRING', description: 'Name of the new role.' },
                color: { type: 'STRING', description: 'Hex color code for the role, e.g., #FF0000.' },
                permissions: {
                    type: 'ARRAY',
                    items: { type: 'STRING' },
                    description: 'Array of valid discord.js permission string flags, e.g., Administrator, ManageRoles.'
                }
            },
            required: ['guildId', 'name']
        },
        execute: async (args, client, grant) => {
            try {
                const { guild } = grant;
                await checkBotPermissions(guild, client);

                const roleOptions = {
                    name: args.name,
                    reason: 'Created via AI Agent Roles Plugin'
                };

                if (args.color) {
                    roleOptions.color = args.color;
                }
                if (args.permissions && Array.isArray(args.permissions)) {
                    roleOptions.permissions = parsePermissions(args.permissions);
                }

                const newRole = await guild.roles.create(roleOptions);
                return { success: true, message: `Role '${newRole.name}' created successfully with ID: ${newRole.id}` };
            } catch (error) {
                return { success: false, error: error.message };
            }
        }
    },
    {
        name: 'update_role',
        description: 'Update an existing role in the current server.',
        inputSchema: {
            type: 'OBJECT',
            properties: {
                guildId: { type: 'STRING', description: 'The ID of the guild/server.' },
                roleId: { type: 'STRING', description: 'The ID of the role to update.' },
                name: { type: 'STRING', description: 'New name of the role.' },
                color: { type: 'STRING', description: 'New hex color code for the role, e.g., #00FF00.' },
                permissions: {
                    type: 'ARRAY',
                    items: { type: 'STRING' },
                    description: 'New array of permission string flags.'
                }
            },
            required: ['guildId', 'roleId']
        },
        execute: async (args, client, grant) => {
            try {
                const { guild } = grant;
                await checkBotPermissions(guild, client);

                const role = await guild.roles.fetch(args.roleId).catch(() => null);
                if (!role) throw new Error(`Role ${args.roleId} not found.`);

                if (guild.members.me.roles.highest.position <= role.position) {
                    throw new Error("Bot's highest role is lower than or equal to the target role's position, so it cannot edit this role.");
                }

                const updateOptions = { reason: 'Updated via AI Agent Roles Plugin' };
                if (args.name) updateOptions.name = args.name;
                if (args.color) updateOptions.color = args.color;
                if (args.permissions && Array.isArray(args.permissions)) {
                    updateOptions.permissions = parsePermissions(args.permissions);
                }

                const updatedRole = await role.edit(updateOptions);
                return { success: true, message: `Role '${updatedRole.name}' updated successfully.` };
            } catch (error) {
                return { success: false, error: error.message };
            }
        }
    },
    {
        name: 'assign_role',
        description: 'Assign a role to a specific user in the server.',
        inputSchema: {
            type: 'OBJECT',
            properties: {
                guildId: { type: 'STRING', description: 'The ID of the guild/server.' },
                userId: { type: 'STRING', description: 'The ID of the user to assign the role to.' },
                roleId: { type: 'STRING', description: 'The ID of the role to assign.' }
            },
            required: ['guildId', 'userId', 'roleId']
        },
        execute: async (args, client, grant) => {
            try {
                const { guild } = grant;
                await checkBotPermissions(guild, client);

                const role = await guild.roles.fetch(args.roleId).catch(() => null);
                if (!role) throw new Error(`Role ${args.roleId} not found in this guild.`);

                if (guild.members.me.roles.highest.position <= role.position) {
                    throw new Error("Bot's highest role is lower than or equal to the target role's position, cannot assign it.");
                }

                let member = guild.members.cache.get(args.userId);
                if (!member) {
                    member = await guild.members.fetch(args.userId).catch(() => null);
                }
                if (!member) throw new Error(`Member ${args.userId} not found in this guild.`);

                await member.roles.add(role, 'Assigned via AI Agent Roles Plugin');
                return { success: true, message: `Role '${role.name}' assigned to user '${member.user.tag}' successfully.` };
            } catch (error) {
                return { success: false, error: error.message };
            }
        }
    },
    {
        name: 'remove_role',
        description: 'Remove a role from a specific user in the server.',
        inputSchema: {
            type: 'OBJECT',
            properties: {
                guildId: { type: 'STRING', description: 'The ID of the guild/server.' },
                userId: { type: 'STRING', description: 'The ID of the user to remove the role from.' },
                roleId: { type: 'STRING', description: 'The ID of the role to remove.' }
            },
            required: ['guildId', 'userId', 'roleId']
        },
        execute: async (args, client, grant) => {
            try {
                const { guild } = grant;
                await checkBotPermissions(guild, client);

                const role = await guild.roles.fetch(args.roleId).catch(() => null);
                if (!role) throw new Error(`Role ${args.roleId} not found in this guild.`);

                if (guild.members.me.roles.highest.position <= role.position) {
                    throw new Error("Bot's highest role is lower than or equal to the target role's position, cannot remove it.");
                }

                let member = guild.members.cache.get(args.userId);
                if (!member) {
                    member = await guild.members.fetch(args.userId).catch(() => null);
                }
                if (!member) throw new Error(`Member ${args.userId} not found in this guild.`);

                await member.roles.remove(role, 'Removed via AI Agent Roles Plugin');
                return { success: true, message: `Role '${role.name}' removed from user '${member.user.tag}' successfully.` };
            } catch (error) {
                return { success: false, error: error.message };
            }
        }
    },
    {
        name: 'list_roles',
        description: 'Get a list of all roles in the server along with their IDs, names, color, and hierarchy position. Use this to lookup an existing role ID by its name.',
        inputSchema: {
            type: 'OBJECT',
            properties: {
                guildId: { type: 'STRING', description: 'The ID of the guild/server.' }
            },
            required: ['guildId']
        },
        execute: async (args, client, grant) => {
            try {
                const { guild } = grant;

                // Fetch all roles map
                const rolesMap = await guild.roles.fetch();

                // Map to simplify data structure sent to AI preventing token spam
                const roleList = rolesMap.map(r => ({
                    id: r.id,
                    name: r.name,
                    color: r.hexColor,
                    position: r.position
                }));

                // Sort purely so it looks clean (highest position to lowest)
                roleList.sort((a, b) => b.position - a.position);

                return { success: true, roles: roleList };
            } catch (error) {
                return { success: false, error: error.message };
            }
        }
    }
];
