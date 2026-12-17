// FDM Monster MCP (3D printer farm). Two ports:
//   PORT (3002)            local use (e.g. Claude Code), no auth: publish it on 127.0.0.1 only
//   MCP_PUBLIC_PORT (3003) optional, for remote clients (claude.ai), with OAuth (src/public.js)
const express = require("express");
const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { ListToolsRequestSchema, CallToolRequestSchema } = require("@modelcontextprotocol/sdk/types.js");
const { tools, INSTRUCTIONS } = require("./src/tools.js");
const { version } = require("./package.json");

const byName = new Map(tools.map((t) => [t.name, t]));

function createMcpServer() {
  const server = new Server(
    { name: "fdm-monster-mcp", title: "FDM Monster", version },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(({ handler, ...t }) => t),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = byName.get(req.params.name);
    if (!tool) return { isError: true, content: [{ type: "text", text: `Unknown tool: ${req.params.name}` }] };
    try {
      const result = await tool.handler(req.params.arguments || {});
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (e) {
      console.error(`Error in ${tool.name}:`, e.message);
      return { isError: true, content: [{ type: "text", text: e.message }] };
    }
  });
  return server;
}

// Stateless: a new Server and transport per request.
async function handleMcp(req, res) {
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error("Error in /mcp:", e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
  }
}

function startLocalServer(port) {
  const app = express();
  app.disable("x-powered-by");
  app.all("/mcp", express.json({ limit: "4mb" }), handleMcp);
  app.get("/health", (_req, res) => res.json({ ok: true }));
  app.use((_req, res) => res.status(404).end());
  app.listen(port, () => console.error(`Local MCP (no auth) on port ${port}`));
}

if (require.main === module) {
  startLocalServer(process.env.PORT || 3002);
  if (process.env.MCP_PUBLIC_PORT && process.env.MCP_PUBLIC_URL) {
    require("./src/public.js").startPublicServer(createMcpServer);
  }
}

module.exports = { createMcpServer };
