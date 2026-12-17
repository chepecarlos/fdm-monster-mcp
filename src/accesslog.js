// Registro de accesos del MCP público: una línea JSON por evento en
// $OAUTH_DATA_DIR/access.log (y también en stdout → `docker logs`).
// Rota a access.log.1 al pasar de MAX_BYTES (se conserva solo una copia vieja).
//
// Eventos: register (claude.ai se registra), login_ok / login_fail / login_blocked,
// token (emisión/renovación), mcp (cada petición a /mcp: método JSON-RPC,
// herramienta y argumentos resumidos, código HTTP y duración).
const fs = require("fs");
const path = require("path");

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_ARGS = 300; // caracteres de argumentos que se guardan por llamada

let file = null;

function init(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  file = path.join(dataDir, "access.log");
}

function rotate() {
  try {
    if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, file + ".1");
  } catch (_) { /* aún no existe */ }
}

function log(event, fields = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), event, ...fields });
  console.error(`[acceso] ${line}`);
  if (!file) return;
  try {
    rotate();
    fs.appendFileSync(file, line + "\n", { mode: 0o600 });
  } catch (e) {
    console.error("No se pudo escribir access.log:", e.message);
  }
}

function summarizeArgs(args) {
  if (!args || typeof args !== "object" || Object.keys(args).length === 0) return undefined;
  const s = JSON.stringify(args);
  return s.length > MAX_ARGS ? s.slice(0, MAX_ARGS) + "…" : s;
}

module.exports = { init, log, summarizeArgs };
