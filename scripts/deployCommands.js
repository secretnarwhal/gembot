/**
 * Publish the bot's slash commands to Discord.
 *
 * Overwrites ALL global commands with the ones in commands/ (removing anything
 * stale, e.g. commands registered by another bot framework on this application),
 * and clears leftover per-server commands.
 *
 * Run after adding, removing or changing a command:  npm run deploy-commands
 */
const fs = require('fs');
const path = require('path');
try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch (e) { /* no .env: use the real environment */ }
const { REST, Routes } = require('discord.js');

const commandsDir = path.join(__dirname, '..', 'commands');
const commands = fs.readdirSync(commandsDir)
    .filter(file => file.endsWith('.js'))
    .map(file => require(path.join(commandsDir, file)).data.toJSON());

(async () => {
    const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
    const app = await rest.get(Routes.currentApplication());

    const before = await rest.get(Routes.applicationCommands(app.id));
    const published = await rest.put(Routes.applicationCommands(app.id), { body: commands });
    console.log(`Global commands: ${before.length} -> ${published.length} (${published.map(c => '/' + c.name).join(', ')})`);

    const guilds = await rest.get(Routes.userGuilds());
    for (const guild of guilds) {
        const guildCommands = await rest.get(Routes.applicationGuildCommands(app.id, guild.id));
        if (guildCommands.length) {
            await rest.put(Routes.applicationGuildCommands(app.id, guild.id), { body: [] });
            console.log(`Cleared ${guildCommands.length} stale server command(s) in ${guild.name}: ${guildCommands.map(c => '/' + c.name).join(', ')}`);
        }
    }
})().catch(error => {
    console.error('Failed to deploy commands:', error);
    process.exit(1);
});
