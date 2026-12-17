// OAuth 2.1 mínimo para publicar el MCP en claude.ai (conector personalizado).
//
// Un solo usuario: la "cuenta" es una contraseña (MCP_LOGIN_PASSWORD). claude.ai
// se registra solo (Dynamic Client Registration), abre /authorize, el usuario
// escribe la contraseña y recibe un código → tokens. PKCE lo valida el SDK.
//
// Clientes y tokens se guardan (los tokens como hash SHA-256) en un JSON en
// OAUTH_DATA_DIR para que reiniciar el contenedor no desconecte a claude.ai.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const express = require("express");
const { InvalidGrantError, InvalidTokenError } = require("@modelcontextprotocol/sdk/server/auth/errors.js");

const ACCESS_TTL = 60 * 60;               // 1 hora
const REFRESH_TTL = 90 * 24 * 60 * 60;    // 90 días (rota en cada uso)
const CODE_TTL = 5 * 60;                  // código de autorización: 5 min
const PENDING_TTL = 10 * 60;              // formulario de login: 10 min
const MAX_FAILS = 10;                     // contraseñas malas permitidas...
const FAIL_WINDOW = 15 * 60;              // ...por ventana de 15 min (bloqueo global)

const now = () => Math.floor(Date.now() / 1000);
const randomToken = () => crypto.randomBytes(32).toString("base64url");
const hash = (t) => crypto.createHash("sha256").update(t).digest("hex");
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

class OAuthProvider {
  constructor({ password, dataDir, log = () => {} }) {
    this.log = log;
    if (!password || password.length < 12) {
      throw new Error("MCP_LOGIN_PASSWORD es obligatoria (mínimo 12 caracteres) para el MCP público");
    }
    this.password = password;
    this.file = path.join(dataDir, "oauth.json");
    this.pending = new Map(); // id -> { clientId, params, exp }
    this.codes = new Map();   // code -> { clientId, params, exp }
    this.fails = [];          // timestamps de intentos fallidos
    this.db = { clients: {}, access: {}, refresh: {} };
    try {
      this.db = { ...this.db, ...JSON.parse(fs.readFileSync(this.file, "utf8")) };
    } catch (e) {
      if (e.code !== "ENOENT") console.error("oauth.json ilegible, se empieza vacío:", e.message);
    }
    fs.mkdirSync(dataDir, { recursive: true });

    const self = this;
    this.clientsStore = {
      getClient: (id) => self.db.clients[id],
      registerClient(client) {
        const full = { ...client, client_id: crypto.randomUUID(), client_id_issued_at: now() };
        self.db.clients[full.client_id] = full;
        self.save();
        self.log("register", { client_id: full.client_id, client: client.client_name || "sin nombre", redirect_uris: client.redirect_uris });
        return full;
      },
    };
  }

  save() {
    const t = now();
    for (const k of ["access", "refresh"]) {
      for (const [h, v] of Object.entries(this.db[k])) if (v.exp < t) delete this.db[k][h];
    }
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(this.db, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  // GET /authorize (ya validado por el SDK) → página de login
  async authorize(client, params, res) {
    const id = randomToken();
    this.pending.set(id, { clientId: client.client_id, params, exp: now() + PENDING_TTL });
    res.type("html").send(loginPage({ id, clientName: client.client_name }));
  }

  // POST /login → valida contraseña y redirige a claude.ai con el código
  loginRouter() {
    const router = express.Router();
    router.post("/login", express.urlencoded({ extended: false }), (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      const pend = this.pending.get(req.body.id);
      if (!pend || pend.exp < now()) {
        this.pending.delete(req.body.id);
        return res.status(400).type("html").send(messagePage("La solicitud expiró. Vuelve a conectar desde claude.ai."));
      }
      const t = now();
      this.fails = this.fails.filter((f) => f > t - FAIL_WINDOW);
      if (this.fails.length >= MAX_FAILS) {
        this.log("login_blocked", { ip: req.ip, client: this.clientName(pend.clientId) });
        return res.status(429).type("html").send(messagePage("Demasiados intentos fallidos. Espera 15 minutos."));
      }
      if (!safeEqual(req.body.password || "", this.password)) {
        this.fails.push(t);
        this.log("login_fail", { ip: req.ip, client: this.clientName(pend.clientId), fails: `${this.fails.length}/${MAX_FAILS}` });
        return res.status(401).type("html").send(loginPage({ id: req.body.id, error: "Contraseña incorrecta" }));
      }
      this.pending.delete(req.body.id);
      const code = randomToken();
      this.codes.set(code, { clientId: pend.clientId, params: pend.params, exp: t + CODE_TTL });
      const url = new URL(pend.params.redirectUri);
      url.searchParams.set("code", code);
      if (pend.params.state) url.searchParams.set("state", pend.params.state);
      this.log("login_ok", { ip: req.ip, client: this.clientName(pend.clientId) });
      res.redirect(302, url.href);
    });
    return router;
  }

  async challengeForAuthorizationCode(client, code) {
    const c = this.codes.get(code);
    if (!c || c.clientId !== client.client_id || c.exp < now()) throw new InvalidGrantError("Código inválido o expirado");
    return c.params.codeChallenge;
  }

  async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
    const c = this.codes.get(code);
    this.codes.delete(code); // un solo uso
    if (!c || c.clientId !== client.client_id || c.exp < now()) throw new InvalidGrantError("Código inválido o expirado");
    if (redirectUri && redirectUri !== c.params.redirectUri) throw new InvalidGrantError("redirect_uri no coincide");
    this.log("token", { grant: "authorization_code", client: this.clientName(client.client_id) });
    return this.issueTokens(client.client_id, c.params.scopes || []);
  }

  async exchangeRefreshToken(client, refreshToken) {
    const h = hash(refreshToken);
    const r = this.db.refresh[h];
    if (!r || r.clientId !== client.client_id || r.exp < now()) throw new InvalidGrantError("Refresh token inválido");
    delete this.db.refresh[h]; // rotación
    return this.issueTokens(client.client_id, r.scopes);
  }

  clientName(clientId) {
    const c = clientId && this.db.clients[clientId];
    return c ? `${c.client_name || "sin nombre"} (${clientId.slice(0, 8)})` : clientId;
  }

  issueTokens(clientId, scopes) {
    const access = randomToken();
    const refresh = randomToken();
    const t = now();
    this.db.access[hash(access)] = { clientId, scopes, exp: t + ACCESS_TTL };
    this.db.refresh[hash(refresh)] = { clientId, scopes, exp: t + REFRESH_TTL };
    this.save();
    return {
      access_token: access,
      token_type: "bearer",
      expires_in: ACCESS_TTL,
      refresh_token: refresh,
      scope: scopes.join(" ") || undefined,
    };
  }

  async verifyAccessToken(token) {
    const a = this.db.access[hash(token)];
    if (!a || a.exp < now()) throw new InvalidTokenError("Token inválido o expirado");
    return { token, clientId: a.clientId, scopes: a.scopes, expiresAt: a.exp };
  }

  async revokeToken(client, { token }) {
    const h = hash(token);
    for (const k of ["access", "refresh"]) {
      if (this.db[k][h]?.clientId === client.client_id) delete this.db[k][h];
    }
    this.save();
  }
}

const STYLE = `body{font-family:system-ui,sans-serif;background:#f4f5f7;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:16px}
main{background:#fff;padding:28px;border-radius:12px;box-shadow:0 2px 12px #0002;max-width:360px;width:100%}
h1{font-size:1.2rem;margin:0 0 8px}p{color:#555;font-size:.95rem}
input{width:100%;box-sizing:border-box;padding:10px;font-size:1rem;margin:8px 0 14px;border:1px solid #ccc;border-radius:8px}
button{width:100%;padding:11px;font-size:1rem;background:#cd5029;color:#fff;border:0;border-radius:8px;cursor:pointer}
.err{color:#b00020;font-weight:600}`;

function loginPage({ id, clientName, error }) {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>FDM Monster · MCP</title><style>${STYLE}</style></head><body><main>
<h1>FDM Monster · Acceso MCP</h1>
<p>${escapeHtml(clientName || "Una aplicación")} pide acceso para ver tus impresoras, la cola y el historial de FDM Monster.</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/login">
<input type="hidden" name="id" value="${escapeHtml(id)}">
<label>Contraseña<input type="password" name="password" autofocus required autocomplete="current-password"></label>
<button type="submit">Autorizar</button>
</form></main></body></html>`;
}

function messagePage(msg) {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>FDM Monster · MCP</title><style>${STYLE}</style></head><body><main><p>${escapeHtml(msg)}</p></main></body></html>`;
}

module.exports = { OAuthProvider };
