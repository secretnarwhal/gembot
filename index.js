const fs = require('fs');
const path = require('path');
try { process.loadEnvFile(path.join(__dirname, '.env')); } catch (e) { /* no .env: use the real environment */ }
const { Client, Collection, GatewayIntentBits, Partials } = require('discord.js');

// --- Configuration Loading ---
const SCRIPT_DIR = __dirname;
const CONFIG_FILES = {
    persona: path.join(SCRIPT_DIR, 'persona.txt'),
    kaomoji: path.join(SCRIPT_DIR, 'kaomoji.txt'),
    meta_persona: path.join(SCRIPT_DIR, 'meta_persona.txt'),
    channels: path.join(SCRIPT_DIR, 'channel_ids.json'),
    notes: path.join(SCRIPT_DIR, 'user_notes.json'),
    tickets: path.join(SCRIPT_DIR, 'open_tickets.json'),
    ticketConfig: path.join(SCRIPT_DIR, 'ticket_config.json'),
    ticketPersona: path.join(SCRIPT_DIR, 'ticket_persona.txt'),
    github: path.join(SCRIPT_DIR, 'github_config.json'),
    githubLinks: path.join(SCRIPT_DIR, 'github_links.json'),
    githubSeen: path.join(SCRIPT_DIR, 'github_seen.json'),
    chimeState: path.join(SCRIPT_DIR, 'chime_state.json')
};

// --- Bot Definition ---
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.DirectMessages,
    ],
    // DM channels aren't cached, so DM messages arrive as partials without this
    partials: [Partials.Channel],
    // Nothing the bot sends (AI replies, tools, dynamic commands) can ping
    // @everyone, @here or roles on a user's behalf. Plain user mentions only.
    allowedMentions: { parse: ['users'], repliedUser: true }
});

client.configFiles = CONFIG_FILES;

// Load allowed channels into memory
try {
    const channelData = JSON.parse(fs.readFileSync(CONFIG_FILES.channels, 'utf8'));
    client.allowedChannels = channelData.allowed_channel_ids || [];
} catch (e) {
    client.allowedChannels = [];
    console.log("No allowed channels found or channel_ids.json is missing.");
}

// Load known ticket threads into memory (used to pick the support persona)
try {
    const ticketData = JSON.parse(fs.readFileSync(CONFIG_FILES.tickets, 'utf8'));
    client.ticketChannelIds = new Set(Object.keys(ticketData));
} catch (e) {
    client.ticketChannelIds = new Set();
}

// --- Load Events ---
const pluginManager = require('./utils/pluginManager');
pluginManager.loadPlugins();

const authGate = require('./utils/authGate');
const missingPolicies = authGate.findToolsWithoutPolicy(pluginManager.getToolSchemas().map(s => s.name));
if (missingPolicies.length) {
    console.warn(`[AuthGate] No permission policy for: ${missingPolicies.join(', ')}. These tools will be denied until added to utils/authGate.js.`);
}
if (!process.env.BOT_OWNER_IDS) {
    console.warn('[AuthGate] BOT_OWNER_IDS is not set in .env, so owner-only tools (dynamic commands) are disabled.');
}

// --- Load Slash Commands (publish changes with `npm run deploy-commands`) ---
client.commands = new Collection();
const commandsPath = path.join(__dirname, 'commands');
if (fs.existsSync(commandsPath)) {
    for (const file of fs.readdirSync(commandsPath).filter(f => f.endsWith('.js'))) {
        const command = require(path.join(commandsPath, file));
        client.commands.set(command.data.name, command);
    }
}

const eventsPath = path.join(__dirname, 'events');
if (fs.existsSync(eventsPath)) {
    const eventFiles = fs.readdirSync(eventsPath).filter(file => file.endsWith('.js'));
    for (const file of eventFiles) {
        const filePath = path.join(eventsPath, file);
        const event = require(filePath);
        if (event.once) {
            client.once(event.name, (...args) => event.execute(...args, client));
        } else {
            client.on(event.name, (...args) => event.execute(...args, client));
        }
    }
}

if (!process.env.GITHUB_TOKEN) {
    console.warn('[GitHub] GITHUB_TOKEN is not set in .env, so GitHub tools and PR reminders are disabled.');
}

client.once('clientReady', () => {
    console.log(`✅ Logged in as ${client.user.tag}!`);
    require('./utils/githubReminders').start(client);
    require('./utils/githubAnnouncements').start(client);
    require('./utils/chimeIn').start(client);
});

client.login(process.env.DISCORD_TOKEN);