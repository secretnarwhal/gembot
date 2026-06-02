basic ai chatbot that can handle moderation and other commands

can live search the web with google grounding

works with gemini API key

Before you begin, ensure you have the following installed and set up:
1.  **Node.js:** v18.0.0 or higher is required (v20+ recommended).
2.  **Discord Bot Token:** Create an application in the [Discord Developer Portal](https://discord.com/developers/applications).
    * **CRITICAL:** You *must* enable the **Message Content Intent**, **Server Members Intent**, and **Presence Intent** in the "Bot" tab of the developer portal.
3.  **Gemini API Key(s):** Obtain at least one API key from [Google AI Studio](https://aistudio.google.com/).

---

## Installation & Setup

### 1. Clone the Repository
```bash
git clone <your-repo-url>
cd gembot
```

### 2. Install Dependencies
```bash
npm install
```

### 3. Environment Variables (`.env`)
Create a file named `.env` in the root directory. This file is ignored by git to keep your credentials safe.
```env
# Your Discord Bot Token
DISCORD_TOKEN=your_discord_bot_token_here

# Comma-separated list of Gemini API keys for automatic rotation
GEMINI_KEYS=your_first_api_key,your_second_api_key,your_third_api_key
```

### 4. Create Configuration Files
The bot relies on several local files to manage state, memory, and permissions. Create the following files in the root directory of your project:

**`persona.txt`**
This dictates the main personality of your bot. Write your system prompt here.
> *Example:* `You are Gembot, a helpful, sarcastic, and highly intelligent AI assistant. Keep responses concise unless asked for details.`

**`meta_persona.txt`**
This dictates the personality of the *background task* that writes notes about users. 
> *Example:* `You are an analytical profiler. Summarize the user's personality, interests, and key facts based on the conversation history. Keep it under 2000 characters and use markdown.`

**`channel_ids.json`**
Defines which channels the bot is allowed to read and respond in. If you want the bot to only work in DMs, leave the array empty.
```json
{
  "allowed_channel_ids": [
    "123456789012345678",
    "987654321098765432"
  ]
}
```

**`chat_history.json`**
Initializes the short-term memory storage. Just create the file with an empty JSON object.
```json
{}
```

**`user_notes.json`**
Initializes the long-term user memory storage.
```json
{}
```

---

## Running the Bot

Once all dependencies are installed and configuration files are created, you can start the bot:

```bash
node index.js
```
*You should see `✅ Logged in as [YourBotName]!` in the console.*

---
