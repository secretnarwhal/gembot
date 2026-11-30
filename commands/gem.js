const {
    SlashCommandBuilder, ApplicationIntegrationType, InteractionContextType,
    MessageFlags, PermissionsBitField
} = require('discord.js');
const conversation = require('../utils/conversation');

/**
 * /gem — talk to Gem from anywhere. Installable to a server or to a user account,
 * so it also works in DMs, group chats and servers Gem isn't a member of
 * (where the server allows external apps).
 */
module.exports = {
    data: new SlashCommandBuilder()
        .setName('gem')
        .setDescription('Ask Gem anything')
        .addStringOption(option => option
            .setName('prompt')
            .setDescription('What do you want to ask or say?')
            .setRequired(true)
            .setMaxLength(4000))
        .addAttachmentOption(option => option
            .setName('file')
            .setDescription('An image, video, audio clip, PDF or text file for Gem to look at'))
        .addBooleanOption(option => option
            .setName('private')
            .setDescription('Only you can see Gem\'s answer'))
        .setIntegrationTypes(ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall)
        .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel),

    async execute(interaction, client) {
        const prompt = interaction.options.getString('prompt', true);
        const file = interaction.options.getAttachment('file');
        const isPrivate = interaction.options.getBoolean('private') ?? false;
        const privacy = isPrivate ? { flags: MessageFlags.Ephemeral } : {};

        await interaction.deferReply(privacy);

        try {
            // Only readable when Gem can see the channel (not in servers/group DMs it isn't part of)
            const channel = interaction.channel
                || await client.channels.fetch(interaction.channelId).catch(() => null);
            const canReadHistory = interaction.guildId
                ? Boolean(interaction.memberPermissions?.has(PermissionsBitField.Flags.ReadMessageHistory))
                : true;

            const answer = await conversation.respond({
                client,
                user: interaction.user,
                member: interaction.member?.displayName ? interaction.member : null,
                guildId: interaction.guildId,
                guild: interaction.guild,
                channel,
                channelId: interaction.channelId,
                content: prompt,
                attachments: file ? [file] : [],
                referenceMessage: null,
                historyBeforeId: null,
                canReadHistory,
                reply: (options) => interaction.followUp({ ...options, ...privacy })
            });

            if (!answer) {
                return interaction.editReply("My response was blocked or empty. This might be due to safety filters.");
            }

            // Slash command arguments aren't visible in the channel, so show what was asked
            const asked = isPrivate ? '' : `> **${interaction.user.displayName}:** ${prompt.replace(/\s+/g, ' ').slice(0, 300)}${prompt.length > 300 ? '…' : ''}\n`;
            const replies = conversation.buildReplies((asked + answer.text).trim(), answer.embeds);

            await interaction.editReply(replies[0]);
            for (const reply of replies.slice(1)) {
                await interaction.followUp({ ...reply, ...privacy });
            }
        } catch (error) {
            console.error('Error in /gem:', error);
            await interaction.editReply(`An error occurred: ${error.message}`).catch(() => { });
        }
    }
};
