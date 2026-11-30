# Gembot Advanced Agentic System Architecture

## 1. Core Architecture Rules
The bot will evolve from a static event-driven architecture to a dynamic, tool-augmented agentic system.

### Hot-Reloading / Plugin System
- **Dynamic Module Loading**: A new `pluginManager.js` will handle loading modules from a `plugins/` directory.
- **Cache Invalidation**: To hot-reload, the manager will delete the `require.cache` entry for the module and re-require it.
- **Fallback Mechanism**: Every module must be validated upon load. If `require()` or the module's setup function throws an error, the error is caught, and the `pluginManager` retains the previous version of the module in memory (or safely disables it) to prevent crashing the Node process.
- **Execution Flow**: `messageCreate.js` will intercept messages. If a message is a direct tool invocation (e.g., admin command `!reload`), it is handled by the plugin manager. Otherwise, it delegates to Gemini, injecting the definitions of all dynamically loaded tools.

### MCP Client Integration
- **Bridging MCP and Gemini**: The bot will implement an MCP ecosystem using `@modelcontextprotocol/sdk`. 
- **Tool Translation**: The tool schemas provided by the MCP tools will be dynamically translated into the `tools` array format required by the `@google/genai` function calling API in `geminiManager.js`.
- **Function Calling**: When Gemini decides to use a tool, `geminiManager.js` will intercept the function call, route it through the MCP layer to execute the tool, and return the result back to Gemini to seamlessly complete the turn.

## 2. Finalized Tech Stack & Dependencies
- **Node.js**: v18+
- **Core App**: `discord.js` (v14.25.1)
- **AI Model**: `@google/genai` (v1.43.0)
- **MCP Protocol**: `@modelcontextprotocol/sdk` (Requires adding to `package.json`)
- **Dynamic Watcher (Optional)**: `chokidar` (For automatically triggering hot-reloads when files change).

## 3. Standard Operating Procedures (SOPs) for Sub-Agents

When an AI sub-agent is tasked with extending the bot's functionality or writing its own code:
1. **Isolation**: New code MUST be written as a separate file in the `plugins/` directory. Do NOT modify core event files like `messageCreate.js` or `index.js` unless fundamentally altering the routing architecture.
2. **Schema Definition**: Every new capability must export a valid MCP tool schema (name, description, inputSchema) and an `execute(args, client, grant, output)` function. `grant` is the permission decision from `utils/authGate.js`; `output.attachEmbeds(key, embeds)` adds embeds to Gem's reply. A tool does nothing until it has a policy in `utils/authGate.js`.
3. **Injection**: Write the code to the file system using file manipulation tools.
4. **Testing/Reloading**:
   - The sub-agent must invoke the hot-reload function (e.g., using a text command `!reload <plugin_name>` or an internal MCP debug tool).
   - If the bot returns a stack trace or syntax error, the sub-agent MUST read the error, correct the syntax in the plugin file, and reload again.
5. **No Restarts**: The Node.js process should remain alive. Sub-agents must not kill the process or write breaking changes to base files that require a hard reboot.

## 4. Step-by-Step Task Breakdown

### Phase 1: Core Framework & MVP
- **Task 1: Hot-Reloading Infrastructure**
  - Create `utils/pluginManager.js`.
  - Implement caching, error-catching, and reloading logic mapping to a `plugins/` directory.
  - Expose an admin-only hot-reload text command to cleanly reload plugins mid-execution.
- **Task 2: MCP Integration Bridge**
  - Install `@modelcontextprotocol/sdk`.
  - Create `utils/mcpClient.js` to instantiate an MCP service within the bot.
  - Refactor `geminiManager.js` to dynamically append MCP tools to the Gemini config payload.
- **Task 3: Refactor messageCreate.js & Execution Loop**
  - Update the event handler to capture function call responses from the Gemini API.
  - Implement a recursive or iterative execution loop: if Gemini requests a tool call, execute it via the `pluginManager` and pass the result back to Gemini until a final text response is produced.
- **Task 4: Phase 1 MVP Tools**
  - Implement `rolesPlugin.js`: Add/remove/manage colored roles dynamically via Discord API.
  - Implement `moderationPlugin.js`: Read server states (channels, members) and handle basic moderation tasks.
  - Implement `commandCreatorPlugin.js`: Provide a system for Gemini to dynamically define new simple text commands on the fly at an admin's request.
