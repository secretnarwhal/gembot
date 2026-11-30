const fs = require('fs');
const path = require('path');

// Gemini's built-in tool names. A function declared with one of these names makes
// every follow-up request fail with a 500 INTERNAL, so refuse to load them.
const RESERVED_TOOL_NAMES = new Set(['google_search', 'google_search_retrieval', 'url_context', 'code_execution', 'google_maps', 'file_search', 'computer_use']);

class PluginManager {
    constructor() {
        this.pluginsDir = path.join(__dirname, '../plugins');
        this.plugins = new Map();

        // Ensure plugins directory exists
        if (!fs.existsSync(this.pluginsDir)) {
            fs.mkdirSync(this.pluginsDir, { recursive: true });
        }
    }

    // Load or reload all plugins
    loadPlugins() {
        if (!fs.existsSync(this.pluginsDir)) return;

        const files = fs.readdirSync(this.pluginsDir).filter(file => file.endsWith('.js'));
        for (const file of files) {
            this.loadPlugin(file);
        }
    }

    // Load a single plugin with fallback mechanism
    loadPlugin(filename) {
        const fullPath = path.join(this.pluginsDir, filename);
        let pluginName = path.basename(filename, '.js');
        const oldPlugin = this.plugins.get(pluginName);

        try {
            // Hot-reloading: delete cache
            const resolvePath = require.resolve(fullPath);
            if (require.cache[resolvePath]) {
                delete require.cache[resolvePath];
            }

            // Require the new version
            const plugin = require(fullPath);

            let toolsArray = [];
            if (Array.isArray(plugin)) {
                toolsArray = plugin;
            } else if (plugin.tools && Array.isArray(plugin.tools)) {
                toolsArray = plugin.tools;
            } else if (plugin.schema && typeof plugin.execute === 'function') {
                toolsArray = [plugin];
            } else {
                throw new Error(`Plugin ${pluginName} does not export a valid tool format.`);
            }

            // Validate and normalize tools
            for (const tool of toolsArray) {
                // Determine if schema is nested or flat
                let normalizedSchema = tool.schema;
                if (!normalizedSchema && tool.name && tool.description) {
                    normalizedSchema = {
                        name: tool.name,
                        description: tool.description,
                        parameters: tool.inputSchema || tool.parameters || { type: 'object', properties: {} }
                    };
                    tool.schema = normalizedSchema; // Save nested schema for execute logic
                }

                if (!tool.schema || typeof tool.schema !== 'object') {
                    throw new Error(`Plugin ${pluginName} has a tool missing a valid schema.`);
                }

                // Gemini expects 'parameters', but MCP uses 'inputSchema'
                if (tool.schema.inputSchema && !tool.schema.parameters) {
                    tool.schema.parameters = tool.schema.inputSchema;
                    delete tool.schema.inputSchema;
                }

                if (typeof tool.execute !== 'function') {
                    throw new Error(`Plugin ${pluginName} has a tool missing an execute function.`);
                }

                const toolName = tool.schema.name;
                if (RESERVED_TOOL_NAMES.has(toolName)) {
                    throw new Error(`Tool name "${toolName}" is reserved by Gemini. Rename it.`);
                }
                for (const other of this.plugins.values()) {
                    if (other.name !== pluginName && other.tools.some(t => t.schema.name === toolName)) {
                        throw new Error(`Tool name "${toolName}" is already defined by plugin ${other.name}.`);
                    }
                }
            }

            // Save the valid plugin
            this.plugins.set(pluginName, {
                name: pluginName,
                path: fullPath,
                tools: toolsArray
            });
            console.log(`[PluginManager] Loaded plugin: ${pluginName}`);
            return true;
        } catch (error) {
            console.error(`[PluginManager] Failed to load plugin ${pluginName}: ${error.message}`);
            // Fallback mechanism: keep the old plugin if it exists, otherwise disable
            if (oldPlugin) {
                console.log(`[PluginManager] Retaining previous version of ${pluginName}.`);
                this.plugins.set(pluginName, oldPlugin);
            } else {
                this.plugins.delete(pluginName);
            }
            return false;
        }
    }

    // Get all schemas for Gemini tool config
    getToolSchemas() {
        const schemas = [];
        for (const plugin of this.plugins.values()) {
            for (const tool of plugin.tools) {
                schemas.push(tool.schema);
            }
        }
        return schemas;
    }

    // Execute a plugin by name. Only utils/authGate.js may call this: it is the
    // permission check, and `grant` is its decision (who is asking, their member, etc).
    // `output` lets a tool add embeds to Gem's reply (see conversation.createTurnOutput).
    async executePlugin(toolName, args, client, grant, output) {
        let toolToExecute = null;
        for (const plugin of this.plugins.values()) {
            for (const tool of plugin.tools) {
                if (tool.schema.name === toolName) {
                    toolToExecute = tool;
                    break;
                }
            }
            if (toolToExecute) break;
        }

        if (!toolToExecute) {
            throw new Error(`Plugin tool ${toolName} not found or not active.`);
        }
        return await toolToExecute.execute(args, client, grant, output);
    }
}

module.exports = new PluginManager();
