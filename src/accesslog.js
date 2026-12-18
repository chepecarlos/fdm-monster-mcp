// Access log of the public MCP: one JSON line per event in $OAUTH_DATA_DIR/access.log
// (and on stderr → `docker logs`). Rotates to access.log.1 past MAX_BYTES (one old copy kept).
//
// Events: register (a client such as claude.ai registers), login_ok / login_fail / login_blocked,
// token (issued/refreshed), mcp (every request to /mcp: JSON-RPC method, tool, short arguments,
// HTTP status and duration).
const fs = require("fs");
const path = require("path");

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_ARGS = 300; // characters of arguments kept per call

let file = null;

function init(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  file = path.join(dataDir, "access.log");
}

function rotate() {
  try {
    if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, file + ".1");
  } catch (_) { /* does not exist yet */ }
}

function log(event, fields = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), event, ...fields });
  console.error(`[access] ${line}`);
  if (!file) return;
  try {
    rotate();
    fs.appendFileSync(file, line + "\n", { mode: 0o600 });
  } catch (e) {
    console.error("Could not write access.log:", e.message);
  }
}

function summarizeArgs(args) {
  if (!args || typeof args !== "object" || Object.keys(args).length === 0) return undefined;
  const s = JSON.stringify(args);
  return s.length > MAX_ARGS ? s.slice(0, MAX_ARGS) + "…" : s;
}

module.exports = { init, log, summarizeArgs };
