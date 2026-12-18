// Tools of the FDM Monster MCP.
// Stage 1, read-only: farm status, when printers get free, the queue, print history and stored files.
// Stage 2, the queue: add a file, print a past job again, reorder, remove from the queue, check the loaded filament.
// Nothing here starts, pauses or cancels a print: queue changes only (MCP_READ_ONLY=true hides them).
// The printer list of the API includes each printer's API key, user and password: they are never returned.
const api = require("./fdm.js");

const TZ = process.env.TZ || "UTC";
const LOCALE = process.env.LOCALE || "en-US";
const MIN = 60 * 1000;
const STALE_MS = 2 * MIN; // no message from the printer in this time → "not_responding"
const UNKNOWN_JOB_MINUTES = 60; // queued job without an estimate: takes one hour, like the queue timeline
const DEFAULT_NIGHT = { startMinute: 23 * 60, endMinute: 7 * 60 };
const TYPES = { 0: "OctoPrint", 1: "Moonraker (Klipper)", 2: "PrusaLink", 3: "Bambu" };

// ---------- helpers ----------
const round = (n, d = 0) => (n === null || n === undefined || Number.isNaN(n) ? undefined : Math.round(n * 10 ** d) / 10 ** d);
const norm = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[_\-.]+/g, " ").replace(/\s+/g, " ").trim();
const matchesAll = (haystack, text) => {
  const h = norm(haystack);
  return norm(text).split(" ").filter(Boolean).every((w) => h.includes(w));
};

// Drops null/undefined/""/{}/[] so answers spend fewer tokens.
function clean(obj) {
  if (Array.isArray(obj)) return obj.map(clean);
  if (!obj || typeof obj !== "object") return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const c = clean(v);
    if (c === null || c === undefined || c === "") continue;
    if (typeof c === "object" && !Array.isArray(c) && Object.keys(c).length === 0) continue;
    if (Array.isArray(c) && c.length === 0) continue;
    out[k] = c;
  }
  return out;
}

const dateFormat = new Intl.DateTimeFormat(LOCALE, {
  timeZone: TZ, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hourCycle: "h12",
});
const clockFormat = new Intl.DateTimeFormat(LOCALE, { hour: "numeric", minute: "2-digit", hourCycle: "h12" });
const when = (ms) => (ms === null || ms === undefined || Number.isNaN(ms) ? undefined : dateFormat.format(new Date(ms)));
const minuteOfDayLabel = (m) => clockFormat.format(new Date(2000, 0, 1, Math.floor(m / 60), m % 60));

function duration(minutes) {
  if (minutes === null || minutes === undefined || Number.isNaN(minutes)) return undefined;
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (h < 48) return r ? `${h} h ${r} min` : `${h} h`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

const materialOf = (meta) => {
  const t = meta?.filamentType;
  if (!t) return undefined;
  const list = (Array.isArray(t) ? t : String(t).split(/[;,]/)).map((x) => String(x).trim()).filter(Boolean);
  return [...new Set(list)].join(", ") || undefined;
};
const gramsOf = (meta) => round(meta?.totalFilamentUsedGrams ?? meta?.filamentUsedGrams, 1);
const slicerSecondsOf = (meta) => (meta?.gcodePrintTimeSeconds > 0 ? meta.gcodePrintTimeSeconds : null);

// Local "YYYY-MM-DD" or "YYYY-MM-DD HH:mm" → ms (the container runs with the local TZ).
function localDate(text, endOfDay = false) {
  const s = String(text).trim().replace(" ", "T");
  if (!/^\d{4}-\d{2}-\d{2}(T\d{1,2}:\d{2})?$/.test(s)) throw new Error(`Invalid date "${text}" (use YYYY-MM-DD or YYYY-MM-DD HH:mm)`);
  const d = new Date(s.length === 10 ? `${s}T${endOfDay ? "23:59:59.999" : "00:00"}` : s);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid date "${text}"`);
  return d.getTime();
}
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

// ---------- FDM Monster data ----------
async function printers() {
  const list = await api.get("/printer");
  // Safe fields only: /printer also returns the API key, user and password of every printer.
  return list.map((p) => ({
    id: p.id,
    name: p.name,
    enabled: !!p.enabled,
    disabledReason: p.disabledReason || undefined,
    type: TYPES[p.printerType] ?? `type ${p.printerType}`,
    // Machine model set on the printer (fork, "Machine model" field); the official version has none
    model: p.printerModel || undefined,
  }));
}

// "COREONE", "Prusa CORE One" and "Core One" are the same machine; "COREONEMMU3" is another one.
const normModel = (m) => String(m ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
  .replace(/[^a-z0-9]/g, "").replace(/^(original)?prusa/, "");
function modelMatch(printerModel, fileModel) {
  const p = normModel(printerModel);
  const f = normModel(fileModel);
  if (!p || !f) return "unknown";
  return p === f ? "match" : "mismatch";
}

async function socketOf(id) {
  try { return await api.get(`/printer/${id}/socket`); } catch (_) { return null; }
}

async function globalQueue() {
  const items = [];
  for (let page = 1; page <= 20; page++) {
    const r = await api.get("/print-queue", { page, pageSize: 200 });
    items.push(...(r.items || []));
    if (page >= (r.totalPages || 1)) break;
  }
  return items;
}

async function printingJobs() {
  // The slicer estimate of the file each printer prints (its most recent PRINTING job).
  const r = await api.get("/print-jobs/search-paged", { page: 1, pageSize: 100 });
  const byPrinter = new Map();
  for (const j of r.items || []) {
    if (j.status !== "PRINTING" && j.status !== "PAUSED") continue;
    if (!byPrinter.has(j.printerId)) byPrinter.set(j.printerId, j);
  }
  return byPrinter;
}

async function nightHours() {
  try {
    const s = await api.get("/settings");
    const f = s?.frontend || {};
    if (Number.isInteger(f.nightStartMinute) && Number.isInteger(f.nightEndMinute)) {
      return { startMinute: f.nightStartMinute, endMinute: f.nightEndMinute };
    }
  } catch (_) { /* defaults */ }
  return DEFAULT_NIGHT;
}

let filesCache = { t: 0, data: null };
async function storedFiles() {
  if (filesCache.data && Date.now() - filesCache.t < MIN) return filesCache.data;
  const r = await api.get("/file-storage");
  filesCache = { t: Date.now(), data: r.files || [] };
  return filesCache.data;
}

// Minutes left of a print, same order as the web queue timeline: the slicer estimate minus the time printed;
// else what the printer says; else a proportion of the time printed so far.
function minutesLeft(progress, fileSeconds) {
  const printTime = progress?.printTime;
  const done = Math.min(Math.max(progress?.completion ?? 0, 0), 100);
  if (fileSeconds > 0 && printTime != null && fileSeconds - printTime > 0) return (fileSeconds - printTime) / 60;
  if (progress?.printTimeLeft > 0) return progress.printTimeLeft / 60;
  if (printTime && done >= 5 && done < 100) return (printTime * (100 - done)) / done / 60;
  if (fileSeconds > 0) return (fileSeconds * (100 - done)) / 100 / 60;
  return null;
}

// Current state of a printer from its socket.
function currentState(p, socket, printing, now) {
  if (!p.enabled) return { state: "disabled" };
  const cur = socket?.current;
  if (!cur || !cur.payload || now - (cur.receivedAt || 0) > STALE_MS) return { state: "not_responding" };
  const payload = cur.payload;
  const flags = payload.state?.flags || {};
  if (flags.paused || flags.pausing) return { state: "paused", ...currentJob(payload, printing, now) };
  if (flags.printing || flags.cancelling || flags.finishing || flags.resuming) {
    return { state: flags.cancelling ? "cancelling" : "printing", ...currentJob(payload, printing, now) };
  }
  if (flags.error || flags.closedOrError) return { state: "error", detail: payload.state?.text || payload.state?.error || undefined };
  if (flags.operational === false) return { state: "disconnected", detail: payload.state?.text || undefined };
  return { state: "free", lastFile: payload.job?.file?.name || undefined };
}

function currentJob(payload, printing, now) {
  const base = (n) => String(n || "").split("/").pop();
  const file = payload.job?.file?.name || payload.job?.file?.path || printing?.fileName;
  const sameFile = printing && base(printing.fileName) === base(file);
  const fromJob = sameFile ? slicerSecondsOf(printing.metadata) : null;
  const fileSeconds = fromJob ?? (payload.job?.estimatedPrintTime > 0 ? payload.job.estimatedPrintTime : null);
  const left = minutesLeft(payload.progress, fileSeconds);
  const printTime = payload.progress?.printTime;
  let progress = payload.progress?.completion;
  let progressEstimated = false;
  if ((!progress || progress <= 0) && fileSeconds > 0 && printTime > 0) {
    // Klipper (Snapmaker U1) may report 0 % while printing: estimated from the time instead.
    progress = Math.min(99, (printTime / fileSeconds) * 100);
    progressEstimated = true;
  }
  return {
    file,
    jobId: sameFile ? printing.id : undefined,
    progressPercent: round(progress, 1),
    progressEstimated: progressEstimated || undefined,
    elapsed: printTime ? duration(printTime / 60) : undefined,
    timeLeft: duration(left),
    minutesLeft: round(left),
    endsAround: left !== null ? when(now + left * MIN) : undefined,
    grams: sameFile ? gramsOf(printing.metadata) : undefined,
    material: sameFile ? materialOf(printing.metadata) : undefined,
    _minutesLeft: left,
  };
}

async function farm() {
  const now = Date.now();
  const [list, queue, printing] = await Promise.all([printers(), globalQueue(), printingJobs().catch(() => new Map())]);
  const sockets = await Promise.all(list.map((p) => (p.enabled ? socketOf(p.id) : null)));
  const queueOf = new Map();
  for (const j of queue) {
    if (!queueOf.has(j.printerId)) queueOf.set(j.printerId, []);
    queueOf.get(j.printerId).push(j);
  }
  for (const l of queueOf.values()) l.sort((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0));
  const rows = list.map((p, i) => ({ p, ...currentState(p, sockets[i], printing.get(p.id), now), queue: queueOf.get(p.id) || [] }));
  return { now, rows, list };
}

function findPrinter(list, text) {
  if (text === undefined || text === null || text === "") return null;
  const t = String(text).trim();
  const byId = /^\d+$/.test(t) ? list.find((p) => p.id === Number(t)) : null;
  if (byId) return byId;
  const exact = list.filter((p) => norm(p.name) === norm(t));
  if (exact.length === 1) return exact[0];
  const found = list.filter((p) => matchesAll(p.name, t));
  if (found.length === 1) return found[0];
  const names = (ps) => ps.map((p) => `${p.name} (${p.id})`).join(", ");
  if (!found.length) throw new Error(`No printer matches "${text}". Printers: ${names(list)}`);
  throw new Error(`"${text}" matches several printers: ${names(found)}. Use the id.`);
}

// Positions are given from 1 (the official FDM Monster counts the queue from 0, the fork from 1).
const queueItem = (j, extra = {}) => clean({
  jobId: j.jobId,
  file: j.fileName,
  slicerTime: duration(j.estimatedTimeSeconds ? j.estimatedTimeSeconds / 60 : null),
  slicerMinutes: round(j.estimatedTimeSeconds ? j.estimatedTimeSeconds / 60 : null),
  grams: round(j.filamentGrams, 1),
  material: materialOf({ filamentType: j.filamentType }),
  colors: j.filamentColors || undefined,
  fileId: j.fileStorageId || undefined,
  queuedAt: when(j.createdAt ? Date.parse(j.createdAt) : null),
  ...extra,
});

// ---------- planning (same logic as the web queue timeline) ----------
function nextMinuteOfDay(t, minute) {
  const d = new Date(t);
  d.setHours(Math.floor(minute / 60), minute % 60, 0, 0);
  if (d.getTime() < t) d.setDate(d.getDate() + 1);
  return d.getTime();
}
function isNight(t, night) {
  const { startMinute: s, endMinute: e } = night;
  if (s === e) return false;
  const d = new Date(t);
  const m = d.getHours() * 60 + d.getMinutes();
  return s > e ? m >= s || m < e : m >= s && m < e;
}

function plan(row, now, countNight, night) {
  const busy = ["printing", "paused", "cancelling"].includes(row.state);
  let t = busy ? now + (row._minutesLeft ?? UNKNOWN_JOB_MINUTES) * MIN : now;
  const jobs = row.queue.map((j, i) => {
    let start = t;
    let waitsForMorning = false;
    if (countNight && isNight(start, night)) {
      start = nextMinuteOfDay(start, night.endMinute);
      waitsForMorning = true;
    }
    const minutes = j.estimatedTimeSeconds ? j.estimatedTimeSeconds / 60 : UNKNOWN_JOB_MINUTES;
    const end = start + minutes * MIN;
    t = end;
    return queueItem(j, {
      position: i + 1,
      starts: when(start),
      ends: when(end),
      waitsForMorning: waitsForMorning || undefined,
      needsToBeSent: i === 0 && row.state === "free" ? true : undefined,
      noEstimate: j.estimatedTimeSeconds ? undefined : true,
    });
  });
  return { freeAt: t, jobs };
}

// ---------- history ----------
function resultOf(job) {
  switch (job.status) {
    case "COMPLETED": return "completed";
    case "FAILED": return /cancel/i.test(job.statusReason || "") ? "cancelled" : "failed";
    case "UNKNOWN": return "unknown";
    case "PRINTING": return "printing";
    case "PAUSED": return "paused";
    default: return null; // QUEUED / PENDING: never printed
  }
}

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const PRINTER = { type: "string", description: "Printer name (or part of it) or id." };

// ---------- tools ----------
const tools = [
  {
    name: "get_farm_status",
    title: "Status of every printer",
    annotations: RO,
    description:
      "Current state of every printer of the farm: free, printing, paused, disconnected (OctoPrint answers but the " +
      "printer is not connected over USB), not_responding or disabled. For a printer that prints: file, progress, time " +
      "left and when it ends (from the slicer estimate). Also how many jobs each printer has queued. " +
      "The starting point for general questions ('how is the farm doing?', 'how long until X finishes?').",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      const { now, rows } = await farm();
      const count = {};
      for (const r of rows) count[r.state] = (count[r.state] || 0) + 1;
      return clean({
        now: when(now),
        count,
        printers: rows.map(({ p, queue, _minutesLeft, ...r }) => ({
          id: p.id,
          name: p.name,
          type: p.type,
          model: p.model,
          ...r,
          disabledReason: p.disabledReason,
          queued: queue.length,
          queuedTime: queue.length ? duration(queue.reduce((a, j) => a + (j.estimatedTimeSeconds || UNKNOWN_JOB_MINUTES * 60), 0) / 60) : undefined,
        })),
      });
    },
  },
  {
    name: "get_printer_availability",
    title: "When every printer gets free",
    annotations: RO,
    description:
      "Plan of the next hours of every printer, like the FDM Monster queue timeline: the current print ends, then its " +
      "queue in order (someone has to send every queued job). With count_night=true (default) a job that would start " +
      "in the configured night hours waits for the morning. Sorted from the first printer to get free to the last. " +
      "Use it for 'where do I print this?', 'which printer gets free first?', 'what is left for the night?'.",
    inputSchema: {
      type: "object",
      properties: {
        count_night: { type: "boolean", default: true, description: "Queued jobs do not start at night (nobody sends them)." },
        printer: PRINTER,
        printer_model: {
          type: "string",
          description: "Only printers of this machine model, e.g. the printerModel of a file from search_files ('Snapmaker U1', 'COREONE'). Printers with no model set are kept, marked modelNotSet.",
        },
      },
    },
    handler: async (a) => {
      const { now, rows, list } = await farm();
      const night = await nightHours();
      const countNight = a.count_night !== false;
      const only = findPrinter(list, a.printer);
      const result = rows
        .filter((r) => (!only || r.p.id === only.id) && r.state !== "disabled")
        .filter((r) => !a.printer_model || modelMatch(r.p.model, a.printer_model) !== "mismatch")
        .map((r) => {
          const available = ["free", "printing", "paused", "cancelling"].includes(r.state);
          const { freeAt, jobs } = plan(r, now, countNight, night);
          return clean({
            id: r.p.id,
            name: r.p.name,
            model: r.p.model,
            modelNotSet: a.printer_model && !r.p.model ? true : undefined,
            state: r.state,
            now: r.file ? { file: r.file, endsAround: r.endsAround, timeLeft: r.timeLeft } : undefined,
            queue: jobs,
            freeAt: available ? when(freeAt) : undefined,
            freeIn: available ? (freeAt <= now ? "now" : duration((freeAt - now) / MIN)) : undefined,
            note: available ? undefined : "Not responding or not connected: it cannot take jobs and when it gets free is unknown.",
            _freeAt: available ? freeAt : Infinity,
          });
        })
        .sort((x, y) => x._freeAt - y._freeAt)
        .map(({ _freeAt, ...r }) => r);
      return clean({
        now: when(now),
        nightHours: night.startMinute === night.endMinute ? "none" : `${minuteOfDayLabel(night.startMinute)} - ${minuteOfDayLabel(night.endMinute)}`,
        nightCounted: countNight,
        freeNow: result.filter((p) => p.state === "free" && !(p.queue || []).length).map((p) => p.name),
        printers: result,
      });
    },
  },
  {
    name: "get_queue",
    title: "Queued jobs",
    annotations: RO,
    description:
      "Jobs in the print queue, grouped by printer and in order: file, slicer time, grams, material and colors. " +
      "With 'printer' only that printer. For when each job would start use get_printer_availability.",
    inputSchema: { type: "object", properties: { printer: PRINTER } },
    handler: async (a) => {
      const [list, queue] = await Promise.all([printers(), globalQueue()]);
      const only = findPrinter(list, a.printer);
      const groups = list
        .filter((p) => !only || p.id === only.id)
        .map((p) => {
          const items = queue.filter((j) => j.printerId === p.id).sort((x, y) => (x.queuePosition ?? 0) - (y.queuePosition ?? 0));
          return {
            id: p.id,
            name: p.name,
            jobs: items.length,
            totalTime: duration(items.reduce((s, j) => s + (j.estimatedTimeSeconds || 0), 0) / 60),
            totalGrams: round(items.reduce((s, j) => s + (j.filamentGrams || 0), 0)),
            queue: items.map((j, i) => queueItem(j, { position: i + 1 })),
          };
        })
        .filter((g) => only || g.jobs);
      const withoutPrinter = queue.filter((j) => !list.some((p) => p.id === j.printerId));
      return clean({
        totalJobs: only ? groups[0]?.jobs ?? 0 : queue.length,
        printers: groups,
        withoutPrinter: only ? undefined : withoutPrinter.map((j) => queueItem(j)),
      });
    },
  },
  {
    name: "get_print_history",
    title: "Print history",
    annotations: RO,
    description:
      "What printed in a period: file, printer, start, end, real duration against the slicer estimate, result " +
      "(completed, failed, cancelled, unknown = the end was not recorded, printing) and grams. With a summary of the " +
      "printed time and counts per result and per printer. Last 24 hours by default. Dates are in local time. " +
      "Use it for 'what printed last night?', 'how many failed this week?', 'when did I print X?'.",
    inputSchema: {
      type: "object",
      properties: {
        hours: { type: "number", minimum: 1, maximum: 24 * 90, description: "Last N hours (default 24). Ignored when 'from' is given." },
        from: { type: "string", description: "Start, YYYY-MM-DD or YYYY-MM-DD HH:mm (local time)." },
        to: { type: "string", description: "End, YYYY-MM-DD (the whole day) or YYYY-MM-DD HH:mm. Default: now." },
        printer: PRINTER,
        file: { type: "string", description: "Words of the file name (all must match, accents and case ignored)." },
        result: { type: "string", enum: ["all", "completed", "failed", "cancelled", "unknown", "printing"], default: "all" },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50, description: "Most jobs listed (the summary counts all)." },
      },
    },
    handler: async (a) => {
      const now = Date.now();
      const from = a.from ? localDate(a.from) : now - (a.hours || 24) * 60 * MIN;
      const to = a.to ? localDate(a.to, true) : now;
      if (to <= from) throw new Error("'to' must be after 'from'.");
      const list = await printers();
      const only = findPrinter(list, a.printer);
      const jobs = [];
      for (let page = 1; page <= 15; page++) {
        // The API takes dates only (YYYY-MM-DD, UTC): ask with a day of margin and filter the time here.
        const r = await api.get("/print-jobs/search-paged", {
          page, pageSize: 200, startDate: utcDay(from - 24 * 60 * MIN), endDate: utcDay(to + 24 * 60 * MIN),
          searchPrinter: only ? only.id : undefined,
        });
        jobs.push(...(r.items || []));
        if (page >= (r.pages || 1)) break;
      }
      const nameOf = new Map(list.map((p) => [p.id, p.name]));
      let rows = jobs
        .filter((j) => j.startedAt)
        .map((j) => ({ j, res: resultOf(j), start: Date.parse(j.startedAt), end: j.endedAt ? Date.parse(j.endedAt) : null }))
        .filter((x) => x.res && x.start >= from && x.start <= to);
      if (a.file) rows = rows.filter((x) => matchesAll(x.j.fileName, a.file));
      const all = rows;
      if (a.result && a.result !== "all") rows = rows.filter((x) => x.res === a.result);

      const byResult = {};
      const byPrinter = {};
      let printedMinutes = 0;
      for (const x of all) {
        byResult[x.res] = (byResult[x.res] || 0) + 1;
        const n = nameOf.get(x.j.printerId) || x.j.printerName || `#${x.j.printerId}`;
        byPrinter[n] = byPrinter[n] || {};
        byPrinter[n][x.res] = (byPrinter[n][x.res] || 0) + 1;
        const end = x.res === "printing" ? now : x.end;
        if (end && end > x.start) printedMinutes += (end - x.start) / MIN;
      }

      const limit = a.limit || 50;
      return clean({
        period: `${when(from)} - ${when(to)}`,
        summary: { jobs: all.length, printedTime: duration(printedMinutes), byResult, byPrinter },
        showing: rows.length > limit ? `latest ${limit} of ${rows.length}` : undefined,
        jobs: rows.slice(0, limit).map(({ j, res, start, end }) => {
          const real = end ? (end - start) / MIN : res === "printing" ? (now - start) / MIN : null;
          const slicer = slicerSecondsOf(j.metadata) ? slicerSecondsOf(j.metadata) / 60 : null;
          const diff = real && slicer && res === "completed" ? real - slicer : null;
          return clean({
            jobId: j.id,
            printer: nameOf.get(j.printerId) || j.printerName,
            file: j.fileName,
            result: res,
            reason: j.statusReason || undefined,
            started: when(start),
            ended: when(end),
            duration: duration(real),
            slicerTime: duration(slicer),
            vsSlicer: diff === null ? undefined : Math.abs(diff) < 1 ? "same" : `${diff > 0 ? "+" : "-"}${duration(Math.abs(diff))}`,
            grams: gramsOf(j.metadata),
            material: materialOf(j.metadata),
            fileId: j.fileStorageId || j.matchedFileStorageId || undefined,
          });
        }),
      });
    },
  },
  {
    name: "search_files",
    title: "Search stored files",
    annotations: RO,
    description:
      "Search the files stored in FDM Monster (File Storage) by words of the name (all must match; case, accents and " +
      "underscores ignored), material, printer model it was sliced for, slicer or folder. Returns slicer time, grams, " +
      "material, colors per tool, printer model and slicer of every file. 'notSliced' marks a 3MF without G-code: it " +
      "cannot be printed.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words of the file name (e.g. 'pokeball name')." },
        material: { type: "string", description: "e.g. 'PLA', 'PETG'." },
        printer_model: { type: "string", description: "Model it was sliced for, e.g. 'U1', 'Core One', 'MK4S'." },
        slicer: { type: "string", description: "e.g. 'PrusaSlicer', 'Orca'." },
        folder: { type: "string", description: "Virtual folder (e.g. 'Customer/Instruments'), subfolders included." },
        sort: { type: "string", enum: ["recent", "name", "duration"], default: "recent" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
    },
    handler: async (a) => {
      const files = await storedFiles();
      // The official FDM Monster lists stored files by their storage id ("<uuid>.gcode"): the uploaded name is in the metadata.
      const nameOf = (f) => f.metadata?._originalFileName || f.fileName;
      const found = files.filter((f) => {
        const m = f.metadata || {};
        if (a.query && !matchesAll(nameOf(f), a.query)) return false;
        if (a.material && !matchesAll(materialOf(m), a.material)) return false;
        if (a.printer_model && !matchesAll(m.printerModel, a.printer_model)) return false;
        if (a.slicer && !matchesAll(`${m.slicerVersion || ""} ${m.generatedBy || ""}`, a.slicer)) return false;
        if (a.folder) {
          const c = norm(String(a.folder).replace(/^\/+|\/+$/g, ""));
          const p = norm(m._path || "");
          if (!(p === c || p.startsWith(`${c}/`))) return false;
        }
        return true;
      });
      const sort = a.sort || "recent";
      if (sort === "name") found.sort((x, y) => nameOf(x).localeCompare(nameOf(y)));
      else if (sort === "duration") found.sort((x, y) => (slicerSecondsOf(y.metadata) || 0) - (slicerSecondsOf(x.metadata) || 0));
      else found.sort((x, y) => Date.parse(y.createdAt) - Date.parse(x.createdAt));
      const limit = a.limit || 20;
      return clean({
        matches: found.length,
        totalFiles: files.length,
        showing: found.length > limit ? limit : undefined,
        files: found.slice(0, limit).map((f) => {
          const m = f.metadata || {};
          const sec = slicerSecondsOf(m);
          return clean({
            fileId: f.fileStorageId,
            name: nameOf(f),
            folder: m._path || undefined,
            slicerTime: duration(sec ? sec / 60 : null),
            slicerMinutes: round(sec ? sec / 60 : null),
            grams: gramsOf(m),
            material: materialOf(m),
            colors: m.filamentColors || undefined,
            printerModel: m.printerModel || undefined,
            slicer: m.slicerVersion || m.generatedBy || undefined,
            layerHeightMm: m.layerHeight || undefined,
            nozzleMm: m.nozzleDiameterMm || undefined,
            notSliced: f.fileFormat !== "gcode" && !sec ? true : undefined,
            uploaded: when(Date.parse(f.createdAt)),
          });
        }),
      });
    },
  },
];

// ---------- stage 2: the queue ----------
// Queue changes only: a queued job waits until someone sends it to the printer, nothing here starts a print.
const READ_ONLY = /^(1|true|yes)$/i.test(process.env.MCP_READ_ONLY || "");
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const MAX_COPIES = 10;
const fileNameOf = (f) => f.metadata?._originalFileName || f.fileName;

async function queueOfPrinter(printerId) {
  return (await globalQueue())
    .filter((j) => j.printerId === printerId)
    .sort((x, y) => (x.queuePosition ?? 0) - (y.queuePosition ?? 0));
}

async function queuedJob(jobId) {
  const queue = await globalQueue();
  const job = queue.find((j) => j.jobId === Number(jobId));
  if (!job) throw new Error(`Job ${jobId} is not in the queue (it may be printing, done or removed). See get_queue.`);
  return job;
}

function requirePrinter(list, text) {
  if (text === undefined || text === null || text === "") throw new Error("Say which printer (name or id).");
  const p = findPrinter(list, text);
  if (!p.enabled) throw new Error(`${p.name} is disabled${p.disabledReason ? ` (${p.disabledReason})` : ""}: enable it in FDM Monster first.`);
  return p;
}

async function findStoredFile(text) {
  const files = await storedFiles();
  const t = String(text ?? "").trim();
  if (!t) throw new Error("Say which file (fileId from search_files, or words of its name).");
  const byId = files.find((f) => f.fileStorageId === t);
  if (byId) return byId;
  const exact = files.filter((f) => norm(fileNameOf(f)) === norm(t));
  if (exact.length === 1) return exact[0];
  const found = files.filter((f) => matchesAll(fileNameOf(f), t));
  if (found.length === 1) return found[0];
  if (!found.length) throw new Error(`No stored file matches "${text}". Use search_files.`);
  const sample = found.slice(0, 10).map((f) => `${fileNameOf(f)}${f.metadata?._path ? ` [${f.metadata._path}]` : ""} (fileId ${f.fileStorageId})`);
  throw new Error(`"${text}" matches ${found.length} files: ${sample.join("; ")}${found.length > 10 ? "; …" : ""}. Use the fileId.`);
}

// A file sliced for another machine is refused unless the user confirmed it (ignore_model_mismatch).
function checkFileFor(printer, file, ignoreMismatch) {
  const m = file.metadata || {};
  if (file.fileFormat !== "gcode" && !slicerSecondsOf(m)) {
    throw new Error(`${fileNameOf(file)} is a 3MF project without sliced G-code: it cannot be printed. Slice it and upload the G-code.`);
  }
  const match = modelMatch(printer.model, m.printerModel);
  if (match === "mismatch" && !ignoreMismatch) {
    throw new Error(
      `${fileNameOf(file)} was sliced for ${m.printerModel} and ${printer.name} is ${printer.model}. Nothing was queued. ` +
      "Ask the user; only if they confirm, call again with ignore_model_mismatch=true.",
    );
  }
  return clean({
    match,
    fileModel: m.printerModel || undefined,
    printerModel: printer.model,
    note: match === "unknown" ? (printer.model ? "The file does not say its printer model." : "The printer has no model set, so it could not be checked.") : undefined,
  });
}

// Moves the given jobs to a position (from 1) of the printer's queue, keeping the order of the others.
async function moveJobs(printerId, jobIds, position) {
  const queue = await queueOfPrinter(printerId);
  const ids = queue.map((j) => j.jobId);
  const moving = ids.filter((id) => jobIds.includes(id));
  const rest = ids.filter((id) => !jobIds.includes(id));
  const at = Math.min(Math.max(Math.trunc(position) - 1, 0), rest.length);
  const order = [...rest.slice(0, at), ...moving, ...rest.slice(at)];
  if (order.some((id, i) => id !== ids[i])) await api.put(`/print-queue/${printerId}/reorder`, { jobIds: order });
  return order;
}

async function queueAnswer(printer, ids, mark = "new") {
  const queue = await queueOfPrinter(printer.id);
  return queue.map((j, i) => queueItem(j, { position: i + 1, [mark]: ids.includes(j.jobId) ? true : undefined }));
}

async function addFileToQueue(printer, file, copies, position) {
  const n = Math.min(Math.max(Math.trunc(copies || 1), 1), MAX_COPIES);
  const ids = [];
  for (let i = 0; i < n; i++) {
    const job = await api.post(`/print-queue/${printer.id}/from-file`, { fileStorageId: file.fileStorageId, addToQueue: true });
    ids.push(job.id);
  }
  if (position) await moveJobs(printer.id, ids, position);
  return ids;
}

const COPIES = { type: "integer", minimum: 1, maximum: MAX_COPIES, default: 1, description: "How many copies to queue." };
const POSITION = { type: "integer", minimum: 1, description: "Place in the printer's queue, 1 = next. Default: at the end." };
const IGNORE_MODEL = {
  type: "boolean",
  default: false,
  description: "Queue even if the file was sliced for another machine model. Only after the user confirmed it.",
};

const queueTools = [
  {
    name: "add_to_queue",
    title: "Add a stored file to a printer's queue",
    annotations: WRITE,
    description:
      "Queue a stored file (File Storage) on a printer, at the end or at a position, one or more copies. It does NOT " +
      "start the print: queued jobs wait until someone sends them. Refuses a 3MF without G-code and, when the printer " +
      "has a machine model set, a file sliced for another model (unless ignore_model_mismatch after the user agrees). " +
      "Find the file first with search_files and the printer with get_printer_availability. Tell the user what was queued.",
    inputSchema: {
      type: "object",
      properties: {
        printer: PRINTER,
        file: { type: "string", description: "fileId from search_files (best), or words of the file name if only one file matches." },
        copies: COPIES,
        position: POSITION,
        ignore_model_mismatch: IGNORE_MODEL,
      },
      required: ["printer", "file"],
    },
    handler: async (a) => {
      const printer = requirePrinter(await printers(), a.printer);
      const file = await findStoredFile(a.file);
      const modelCheck = checkFileFor(printer, file, a.ignore_model_mismatch === true);
      const ids = await addFileToQueue(printer, file, a.copies, a.position);
      return clean({
        queued: { printer: printer.name, file: fileNameOf(file), copies: ids.length, jobIds: ids },
        modelCheck,
        queue: await queueAnswer(printer, ids),
      });
    },
  },
  {
    name: "reprint_job",
    title: "Print a past job again",
    annotations: WRITE,
    description:
      "Queue again the file of a past job (jobId from get_print_history), on the same printer or another one. Needs the " +
      "file to still be in File Storage. Like add_to_queue it does NOT start the print and checks the machine model.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "integer", description: "jobId of the past job (get_print_history)." },
        printer: { type: "string", description: "Printer name or id. Default: the printer of the past job." },
        copies: COPIES,
        position: POSITION,
        ignore_model_mismatch: IGNORE_MODEL,
      },
      required: ["job_id"],
    },
    handler: async (a) => {
      const job = await api.get(`/print-jobs/${Number(a.job_id)}`);
      const files = await storedFiles();
      const file =
        (job.fileStorageId && files.find((f) => f.fileStorageId === job.fileStorageId)) ||
        files.find((f) => norm(fileNameOf(f)) === norm(job.fileName));
      if (!file) throw new Error(`The file of job ${a.job_id} (${job.fileName}) is not in File Storage anymore: upload it again to print it.`);
      const list = await printers();
      const printer = requirePrinter(list, a.printer ?? job.printerId);
      const modelCheck = checkFileFor(printer, file, a.ignore_model_mismatch === true);
      const ids = await addFileToQueue(printer, file, a.copies, a.position);
      return clean({
        queued: { printer: printer.name, file: fileNameOf(file), copies: ids.length, jobIds: ids, from: `job ${job.id}` },
        modelCheck,
        queue: await queueAnswer(printer, ids),
      });
    },
  },
  {
    name: "move_in_queue",
    title: "Move a queued job",
    annotations: { ...WRITE, idempotentHint: true },
    description: "Move a queued job (jobId from get_queue) to another place of its printer's queue: 1 = next, a big number = last.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "integer", description: "jobId of the queued job (get_queue)." },
        position: { type: "integer", minimum: 1, description: "New place, 1 = next." },
      },
      required: ["job_id", "position"],
    },
    handler: async (a) => {
      const job = await queuedJob(a.job_id);
      const printer = (await printers()).find((p) => p.id === job.printerId) || { id: job.printerId, name: job.printerName };
      await moveJobs(job.printerId, [job.jobId], a.position);
      return clean({ moved: { jobId: job.jobId, file: job.fileName, printer: printer.name }, queue: await queueAnswer(printer, [job.jobId], "moved") });
    },
  },
  {
    name: "remove_from_queue",
    title: "Take a job out of the queue",
    annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    description:
      "Take a queued job (jobId from get_queue) out of its printer's queue. The stored file is kept and can be queued " +
      "again. Only queued jobs: it never touches a job that is printing. Confirm with the user which job first.",
    inputSchema: {
      type: "object",
      properties: { job_id: { type: "integer", description: "jobId of the queued job (get_queue)." } },
      required: ["job_id"],
    },
    handler: async (a) => {
      const job = await queuedJob(a.job_id);
      await api.del(`/print-queue/${job.printerId}/${job.jobId}`);
      const printer = (await printers()).find((p) => p.id === job.printerId) || { id: job.printerId, name: job.printerName };
      return clean({ removed: { jobId: job.jobId, file: job.fileName, printer: printer.name }, queue: await queueAnswer(printer, []) });
    },
  },
  {
    name: "check_loaded_filament",
    title: "Filament loaded vs. what a queued job needs",
    annotations: RO,
    description:
      "For a queued job (jobId from get_queue): the filament each tool of the file needs (type, color, grams) against " +
      "what is loaded in the printer, and the tool head FDM Monster would use. Works with Snapmaker U1 (tool heads) and " +
      "OctoPrint printers with the Spoolman plugin; other printers or the official FDM Monster: not available.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "integer", description: "jobId of the queued job (get_queue)." },
        printer: { type: "string", description: "Check against another printer (name or id). Default: the job's printer." },
      },
      required: ["job_id"],
    },
    handler: async (a) => {
      const job = await queuedJob(a.job_id);
      const list = await printers();
      const printer = a.printer ? findPrinter(list, a.printer) : list.find((p) => p.id === job.printerId);
      if (!printer) throw new Error(`The printer of job ${job.jobId} was not found.`);
      let r;
      try {
        r = await api.get(`/print-queue/${printer.id}/filament-mapping/${job.jobId}`);
      } catch (e) {
        // The job was just found in the queue, so a 404 means this FDM Monster has no such endpoint (official version)
        if (/answered 404/.test(e.message)) {
          return { supported: false, note: "This FDM Monster version cannot read the loaded filament." };
        }
        throw e;
      }
      if (!r?.supported) return { supported: false, printer: printer.name, note: "This printer does not report its loaded filament (only Snapmaker U1, or OctoPrint with Spoolman)." };
      const headOf = new Map((r.loaded || []).map((h) => [h.head, h]));
      // "PLA" and "PLA PLUS" / "Hyper PLA Plus" are the same family: only a different family (PLA vs PETG) is a problem
      const words = (x) => norm(x).split(" ").filter(Boolean);
      const typeCheck = (need, have) => {
        if (!need || !have || norm(need) === norm(have)) return "same";
        const n = words(need), h = words(have);
        return n.some((w) => h.includes(w)) ? "similar" : "different";
      };
      const tools = (r.required || []).map((slot) => {
        const pick = (r.suggested || []).find((s) => s.tool === slot.tool);
        const head = pick?.head === null || pick?.head === undefined ? null : headOf.get(pick.head);
        const type = head?.loaded ? typeCheck(slot.type, head.type) : null;
        const problem = !head || !head.loaded ? "nothing loaded for this tool" : type === "different" ? `needs ${slot.type}, loaded ${head.type}` : undefined;
        return clean({
          tool: slot.tool + 1,
          needs: clean({ type: slot.type, color: slot.color, grams: round(slot.grams, 1) }),
          head: head ? head.head + 1 : undefined,
          loaded: head ? clean({ type: head.type, color: head.color, vendor: head.vendor, name: head.name, remainingGrams: round(head.remainingGrams, 0) }) : undefined,
          typeNote: type === "similar" ? `needs ${slot.type}, loaded ${head.type} (same family)` : undefined,
          lowFilament: head?.remainingGrams != null && slot.grams != null && head.remainingGrams < slot.grams ? true : undefined,
          problem,
        });
      });
      return clean({
        supported: true,
        printer: printer.name,
        machine: r.machineType,
        file: job.fileName,
        ok: tools.every((t) => !t.problem && !t.lowFilament),
        tools,
        loadedHeads: (r.loaded || []).map((h) => clean({ head: h.head + 1, loaded: h.loaded, type: h.type, color: h.color, name: h.name, remainingGrams: round(h.remainingGrams, 0) })),
        note: "Colors are hex: compare them by eye (close shades usually mean the same filament). Tools and heads are counted from 1.",
      });
    },
  },
];

const INSTRUCTIONS =
  "3D printer farm managed by FDM Monster (OctoPrint and Klipper/Moonraker printers, e.g. Snapmaker U1). " +
  "For general questions start with get_farm_status; to decide where to print, get_printer_availability; " +
  "for what already printed, get_print_history; to find a file, search_files. " +
  (READ_ONLY
    ? "This server is READ-ONLY: it cannot change the queue or send, pause or cancel prints; say that it is done in " +
      "the FDM Monster web page. "
    : "It can change the queue (add_to_queue, reprint_job, move_in_queue, remove_from_queue) but it cannot send, " +
      "pause or cancel prints: a queued job waits until someone sends it from the FDM Monster web page. Before " +
      "changing the queue be sure of the file and the printer (ask when several match) and afterwards say what " +
      "changed. Never set ignore_model_mismatch without the user's OK. ") +
  "Times in the answers are already in the farm's local time. Times left are estimates (slicer time minus the time " +
  "printed). Answer in the user's language.";

module.exports = { tools: READ_ONLY ? tools : [...tools, ...queueTools], INSTRUCTIONS };
