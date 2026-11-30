const { PermissionsBitField } = require('discord.js');
const conversation = require('../utils/conversation');
const scryfall = require('../utils/scryfall');
const piBridge = require('../utils/piBridge');

// "gem" as a word, so "management", "engagement" or "gemstone" don't wake Gem up
const NAME_TRIGGER = /\bgem\b/i;

async function sendReplies(message, replies) {
    for (let i = 0; i < replies.length; i++) {
        if (i === 0) await message.reply(replies[i]);
        else await message.channel.send(replies[i]);
    }
}

/**
 * Answer [[Card Name]] references with card embeds, like the Scryfall bot.
 * @returns {Promise<string[]>} display keys of the cards shown
 */
async function postCardLookups(message, queries) {
    const { embeds, shownKeys, errors } = await scryfall.lookupCardQueries(queries);
    const text = errors.length ? `Couldn't find: ${errors.join('\n')}` : '';
    await sendReplies(message, conversation.buildReplies(text, embeds));
    return shownKeys;
}

module.exports = {
    name: 'messageCreate',
    async execute(message, client) {
        if (message.author.bot) return;

        // The owner's DMs are a persistent pi chat (/clear starts a new one)
        if (piBridge.handlesDM(message)) return piBridge.handleDM(message);

        const isDM = !message.guild;
        const isAllowedChannel = isDM || client.allowedChannels.includes(message.channel.id);

        if (!isAllowedChannel) return;

        const isReplyToBot = message.reference?.messageId &&
            message.mentions.repliedUser?.id === client.user.id;

        const containsMention = message.mentions.has(client.user) || NAME_TRIGGER.test(message.content);

        const cardQueries = scryfall.findCardQueries(message.content);
        // A message that is only [[card]] lookups gets the cards, not a chat reply
        const onlyCards = cardQueries.length > 0 && !scryfall.withoutCardQueries(message.content)
            && message.attachments.size === 0;
        // A support ticket thread is a conversation with Gem
        const isTicket = Boolean(client.ticketChannelIds?.has(message.channel.id));
        // Anything else is left alone here; Gem joins in on her own schedule (utils/chimeIn.js)
        const wantsGem = !onlyCards && (isDM || isTicket || isReplyToBot || containsMention);

        if (!cardQueries.length && !wantsGem) return;

        // Visual indicator that the bot is thinking
        await message.channel.sendTyping().catch(() => { });

        let alreadyShown = [];
        if (cardQueries.length) {
            try {
                alreadyShown = await postCardLookups(message, cardQueries);
            } catch (error) {
                console.error("Error looking up cards:", error);
            }
        }
        if (!wantsGem) return;

        try {
            // A person would see what this message replies to, so Gem should too
            const referenceMessage = message.reference?.messageId
                ? await message.fetchReference().catch(() => null)
                : null;

            const canReadHistory = isDM || Boolean(
                message.channel.permissionsFor(message.member)?.has(PermissionsBitField.Flags.ReadMessageHistory)
            );

            const answer = await conversation.respond({
                client,
                user: message.author,
                member: message.member,
                guildId: message.guild?.id || null,
                guild: message.guild,
                channel: message.channel,
                channelId: message.channel.id,
                content: message.content,
                attachments: [...message.attachments.values()],
                embeds: message.embeds,
                referenceMessage,
                historyBeforeId: message.id,
                canReadHistory,
                alreadyShown,
                reply: (options) => message.reply(options)
            });

            // Gem chose to say nothing, or the model returned nothing: either way, stay quiet
            if (!answer) return;

            await sendReplies(message, conversation.buildReplies(answer.text, answer.embeds));
        } catch (error) {
            console.error("Error in messageCreate:", error);
            message.reply(`An error occurred: ${error.message}`).catch(() => { });
        }
    }
};
