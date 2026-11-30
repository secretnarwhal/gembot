const { SlashCommandBuilder, ApplicationIntegrationType, InteractionContextType } = require('discord.js');
const scryfall = require('../utils/scryfall');

/**
 * /card — look up a Magic: The Gathering card on Scryfall, with name autocomplete.
 * The same lookups work in chat as [[Card Name]] (see events/messageCreate.js).
 */
module.exports = {
    data: new SlashCommandBuilder()
        .setName('card')
        .setDescription('Look up a Magic: The Gathering card')
        .addStringOption(option => option
            .setName('name')
            .setDescription('Card name (misspellings are fine)')
            .setRequired(true)
            .setMaxLength(150)
            .setAutocomplete(true))
        .addStringOption(option => option
            .setName('view')
            .setDescription('What to show (default: card text and image)')
            .addChoices(
                { name: 'Card', value: 'card' },
                { name: 'Full image', value: 'image' },
                { name: 'Prices', value: 'prices' },
                { name: 'Format legality', value: 'legality' },
                { name: 'Rulings', value: 'rulings' }
            ))
        .addStringOption(option => option
            .setName('set')
            .setDescription('Set code for a specific printing, e.g. DMU')
            .setMaxLength(10))
        .setIntegrationTypes(ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall)
        .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel),

    async autocomplete(interaction) {
        const typed = interaction.options.getFocused();
        const names = await scryfall.autocomplete(typed);
        await interaction.respond(names.slice(0, 25).map(name => ({ name: name.slice(0, 100), value: name.slice(0, 100) })));
    },

    async execute(interaction) {
        const name = interaction.options.getString('name', true);
        const view = interaction.options.getString('view') ?? 'card';
        const set = interaction.options.getString('set') ?? undefined;

        // Lookups can queue behind Scryfall's rate limit, past Discord's 3 second reply window
        await interaction.deferReply();

        try {
            const { embeds, errors } = await scryfall.lookupCardQueries([{ name, set, view }]);
            if (errors.length) {
                await interaction.editReply(`Couldn't find that card. ${errors.join('\n')}`);
                return;
            }
            await interaction.editReply({ embeds });
        } catch (error) {
            console.error('Error in /card:', error);
            await interaction.editReply('Something went wrong looking that card up.').catch(() => { });
        }
    }
};
