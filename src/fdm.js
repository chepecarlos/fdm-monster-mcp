// Cliente mínimo de la API REST v2 de FDM Monster (fetch nativo de Node).
// FDM_API_KEY es opcional: hace falta solo si FDM Monster tiene el login activado
// (se crea en Ajustes → Llaves de API y se manda como "Authorization: Bearer").
const BASE = (process.env.FDM_URL || "http://fdm-monster:4000").replace(/\/+$/, "") + "/api/v2";
const API_KEY = process.env.FDM_API_KEY || "";
const TIMEOUT_MS = 15000;

class FdmError extends Error {}

async function request(method, path, { query, body } = {}) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  const headers = {};
  if (API_KEY) headers.Authorization = `Bearer ${API_KEY}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new FdmError(`No se pudo conectar con FDM Monster (${e.name === "TimeoutError" ? "tiempo agotado" : e.message})`);
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
  if (!res.ok) {
    const detail = data?.error || data?.message || text || res.statusText;
    throw new FdmError(`FDM Monster respondió ${res.status} en ${path}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  }
  return data;
}

module.exports = {
  FdmError,
  get: (path, query) => request("GET", path, { query }),
};
