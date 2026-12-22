// Minimal client of the FDM Monster REST API v2 (Node's own fetch).
// FDM_API_KEY is optional: only needed when FDM Monster has login enabled
// (created in Settings > API keys, sent as "Authorization: Bearer").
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
    throw new FdmError(`Could not reach FDM Monster (${e.name === "TimeoutError" ? "timed out" : e.message})`);
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
  if (!res.ok) {
    const detail = data?.error || data?.message || text || res.statusText;
    throw new FdmError(`FDM Monster answered ${res.status} on ${path}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  }
  return data;
}

module.exports = {
  FdmError,
  get: (path, query) => request("GET", path, { query }),
  post: (path, body) => request("POST", path, { body: body ?? {} }),
  put: (path, body) => request("PUT", path, { body: body ?? {} }),
  patch: (path, body) => request("PATCH", path, { body: body ?? {} }),
  del: (path) => request("DELETE", path),
};
