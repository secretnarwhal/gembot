function ensureSetup(client) {
    if (!client.dynamicCommands) {
        client.dynamicCommands = new Map();
    }

    if (!client.dynamicCommandListenerAttached) {
        client.on('messageCreate', async (message) => {
            if (message.author.bot) return;
            if (!client.dynamicCommands) return;

            const content = message.content.trim();
            // Since they are prefix commands, we match the exact start or exact match.
            // Let's do exact match for simplicity as requested "simple text-based response commands".
            for (const [trigger, response] of client.dynamicCommands.entries()) {
                if (content.toLowerCase().startsWith(trigger.toLowerCase())) {
                    try {
                        await message.reply(response);
                    } catch (err) {
                        console.error("[DynamicCommand] Error replying:", err);
                    }
                    return;
                }
            }
        });
        client.dynamicCommandListenerAttached = true;
        console.log("[DynamicCommandManager] Event listener attached.");
    }
}

module.exports = [
    {
        schema: {
            name: "list_dynamic_commands",
            description: "List all active dynamic text-based response commands.",
            parameters: {
                type: "object",
                properties: {}
            }
        },
        async execute(args, client) {
            ensureSetup(client);
            if (client.dynamicCommands.size === 0) {
                return { result: "No dynamic commands are currently active." };
            }
            const commands = Array.from(client.dynamicCommands.entries()).map(([t, r]) => `Trigger: ${t} -> Response: ${r}`);
            return { result: "Active commands:\n" + commands.join("\n") };
        }
    },
    {
        schema: {
            name: "create_dynamic_command",
            description: "Create a new dynamic text-based response command.",
            parameters: {
                type: "object",
                properties: {
                    trigger: { type: "string", description: "The exact prefix or word to trigger the command (e.g., !hello)" },
                    response: { type: "string", description: "The text the bot should reply with" }
                },
                required: ["trigger", "response"]
            }
        },
        async execute(args, client) {
            ensureSetup(client);
            if (!args.trigger || !args.response) {
                throw new Error("Trigger and response are required.");
            }
            client.dynamicCommands.set(args.trigger, args.response);
            return { result: `Success! Command '${args.trigger}' has been created.` };
        }
    },
    {
        schema: {
            name: "delete_dynamic_command",
            description: "Delete an existing dynamic text-based response command.",
            parameters: {
                type: "object",
                properties: {
                    trigger: { type: "string", description: "The trigger of the command to delete" }
                },
                required: ["trigger"]
            }
        },
        async execute(args, client) {
            ensureSetup(client);
            if (!args.trigger) {
                throw new Error("Trigger is required to delete a command.");
            }
            if (client.dynamicCommands.has(args.trigger)) {
                client.dynamicCommands.delete(args.trigger);
                return { result: `Success! Command '${args.trigger}' has been deleted.` };
            } else {
                return { result: `Command '${args.trigger}' was not found.` };
            }
        }
    }
];
