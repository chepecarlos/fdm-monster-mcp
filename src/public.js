// MCP público para claude.ai (conector personalizado, modo voz) vía Tailscale Funnel.
//
// Personalización local (no viene del repo original). Se activa desde index.js
// solo si existen MCP_PUBLIC_PORT y MCP_PUBLIC_URL. Escucha en un puerto aparte
// del local y solo sirve:
//   /mcp                     Streamable HTTP sin estado, exige Bearer token
//   /.well-known/*, /register, /authorize, /token, /revoke   OAuth 2.1 (SDK)
//   /login                   formulario de contraseña (src/oauth.js)
// Todo lo demás → 404. Cada acceso queda en $OAUTH_DATA_DIR/access.log.
const express = require("express");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } = require("@modelcontextprotocol/sdk/server/auth/router.js");
const { requireBearerAuth } = require("@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js");
const { OAuthProvider } = require("./oauth.js");
const accessLog = require("./accesslog.js");

function startPublicServer(createMcpServer) {
  const port = process.env.MCP_PUBLIC_PORT;
  const publicUrl = new URL(process.env.MCP_PUBLIC_URL);
  const mcpUrl = new URL("/mcp", publicUrl);
  const dataDir = process.env.OAUTH_DATA_DIR || "/data";

  accessLog.init(dataDir);
  const provider = new OAuthProvider({
    password: process.env.MCP_LOGIN_PASSWORD,
    dataDir,
    log: accessLog.log,
  });

  const app = express();
  app.set("trust proxy", 1); // detrás de Tailscale Funnel (X-Forwarded-For)
  app.disable("x-powered-by");

  app.use(mcpAuthRouter({
    provider,
    issuerUrl: publicUrl,
    resourceServerUrl: mcpUrl,
    resourceName: "FDM Monster",
  }));
  app.use(provider.loginRouter());

  app.all("/mcp",
    requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) }),
    express.json({ limit: "4mb" }),
    (req, res) => handleMcp(req, res, createMcpServer, provider));

  app.use((req, res) => res.status(404).end());

  app.listen(port, () => {
    console.error(`MCP público (OAuth) en el puerto ${port} → ${mcpUrl.href}`);
  });
}

// Sin estado: un Server + transporte nuevos por petición (no hay sesiones que
// se pierdan si el contenedor se reinicia).
async function handleMcp(req, res, createMcpServer, provider) {
  const start = Date.now();
  const msgs = Array.isArray(req.body) ? req.body : [req.body];
  res.on("finish", () => {
    for (const m of msgs) {
      if (!m || !m.method || m.method.startsWith("notifications/")) continue;
      accessLog.log("mcp", {
        ip: req.ip,
        client: provider.clientName(req.auth?.clientId),
        method: m.method,
        tool: m.method === "tools/call" ? m.params?.name : undefined,
        args: m.method === "tools/call" ? accessLog.summarizeArgs(m.params?.arguments) : undefined,
        status: res.statusCode,
        ms: Date.now() - start,
      });
    }
  });

  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error("Error en /mcp público:", e);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
    }
  }
}

module.exports = { startPublicServer };
