const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

class MCPClientManager {
    constructor() {
        this.clients = new Map();
        this.serverTools = new Map(); // serverName -> Array of tool schemas
    }

    /**
     * Connects to an external MCP server via stdio transport
     * @param {string} serverName - Identifier for the server
     * @param {string} command - Path to the executable or CLI command
     * @param {string[]} args - Command arguments
     * @param {object} env - Environment variables
     */
    async connectServer(serverName, command, args = [], env = process.env) {
        try {
            const transport = new StdioClientTransport({
                command,
                args,
                env
            });

            const client = new Client(
                { name: "gembot", version: "1.0.0" },
                { capabilities: { tools: {} } }
            );

            await client.connect(transport);
            this.clients.set(serverName, client);

            console.log(`[MCPClientManager] Connected to ${serverName}`);

            // Fetch initial tools
            await this.refreshTools(serverName);

            return client;
        } catch (error) {
            console.error(`[MCPClientManager] Failed to connect to ${serverName}:`, error);
            throw error;
        }
    }

    /**
     * Refresh the tools list from a specific server
     * @param {string} serverName 
     */
    async refreshTools(serverName) {
        const client = this.clients.get(serverName);
        if (!client) throw new Error(`[MCPClientManager] No client for ${serverName}`);

        try {
            const response = await client.listTools();
            this.serverTools.set(serverName, response.tools || []);
            console.log(`[MCPClientManager] Loaded ${this.serverTools.get(serverName).length} tools from ${serverName}`);
        } catch (error) {
            console.error(`[MCPClientManager] Failed to refresh tools for ${serverName}:`, error);
        }
    }

    /**
     * Gets all loaded MCP tools across all servers
     */
    getAllTools() {
        const allTools = [];
        for (const [serverName, tools] of this.serverTools.entries()) {
            for (const tool of tools) {
                allTools.push({
                    serverName,
                    ...tool
                });
            }
        }
        return allTools;
    }

    /**
     * Translates MCP tool schemas into the format required by @google/genai
     * according to Agents.md specifications.
     */
    translateToGeminiTools() {
        const functionDeclarations = [];

        const tools = this.getAllTools();
        for (const tool of tools) {
            // Gemini schema strictly requires alphanumeric names with underscores
            // We namespace the tool name to avoid collisions: mcp_serverName_toolName
            const safeServerName = tool.serverName.replace(/[^a-zA-Z0-9_]/g, '');
            const safeToolName = tool.name.replace(/[^a-zA-Z0-9_]/g, '');
            const uniqueName = `mcp_${safeServerName}_${safeToolName}`;

            functionDeclarations.push({
                name: uniqueName,
                description: tool.description,
                parameters: tool.inputSchema || { type: "object", properties: {} } // Assumes valid JSON Schema representation
            });
        }

        return functionDeclarations.length > 0 ? [{ functionDeclarations }] : [];
    }

    /**
     * Calls a tool on a specific server
     * @param {string} serverName 
     * @param {string} toolName 
     * @param {object} args 
     */
    async callTool(serverName, toolName, args) {
        const client = this.clients.get(serverName);
        if (!client) throw new Error(`[MCPClientManager] No client active for ${serverName}`);

        return await client.callTool({
            name: toolName,
            arguments: args
        });
    }

    /**
     * Parses a Gemini function call to find the matching MCP server and calls it.
     * @param {string} functionName - format: mcp_serverName_toolName 
     * @param {object} args 
     */
    async handleGeminiFunctionCall(functionName, args) {
        const prefix = "mcp_";
        if (!functionName.startsWith(prefix)) return null;

        for (const tool of this.getAllTools()) {
            const safeServer = tool.serverName.replace(/[^a-zA-Z0-9_]/g, '');
            const safeTool = tool.name.replace(/[^a-zA-Z0-9_]/g, '');
            const uniqueName = `mcp_${safeServer}_${safeTool}`;

            if (uniqueName === functionName) {
                return await this.callTool(tool.serverName, tool.name, args);
            }
        }

        throw new Error(`[MCPClientManager] Tool ${functionName} not found mapped to any MCP server.`);
    }
}

module.exports = new MCPClientManager();
