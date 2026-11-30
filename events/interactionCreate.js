const { MessageFlags } = require('discord.js');
const githubReminders = require('../utils/githubReminders');

module.exports = {
    name: 'interactionCreate',
    async execute(interaction, client) {
        if (interaction.isAutocomplete()) {
            const command = client.commands.get(interaction.commandName);
            try {
                await command?.autocomplete?.(interaction, client);
            } catch (error) {
                console.error(`Error in /${interaction.commandName} autocomplete:`, error);
            }
            return;
        }

        // Auto-merge buttons on PR reminders outlive any collector, so they're routed here
        if (githubReminders.isAutoMergeButton(interaction)) {
            try {
                await githubReminders.handleButton(interaction, client);
            } catch (error) {
                console.error('Error in auto-merge button:', error);
            }
            return;
        }

        // Other buttons (e.g. authGate confirmations) are handled by their own collectors
        if (!interaction.isChatInputCommand()) return;

        const command = client.commands.get(interaction.commandName);
        if (!command) {
            await interaction.reply({ content: 'That command no longer exists.', flags: MessageFlags.Ephemeral }).catch(() => { });
            return;
        }

        try {
            await command.execute(interaction, client);
        } catch (error) {
            console.error(`Error in /${interaction.commandName}:`, error);
        }
    }
};
