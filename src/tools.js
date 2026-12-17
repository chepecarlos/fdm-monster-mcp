// Tools of the FDM Monster MCP. Stage 1: READ-ONLY (farm status, when printers get free, the queue, print history
// and stored files). Nothing here sends a command to a printer or changes the queue.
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
  }));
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
      },
    },
    handler: async (a) => {
      const { now, rows, list } = await farm();
      const night = await nightHours();
      const countNight = a.count_night !== false;
      const only = findPrinter(list, a.printer);
      const result = rows
        .filter((r) => (!only || r.p.id === only.id) && r.state !== "disabled")
        .map((r) => {
          const available = ["free", "printing", "paused", "cancelling"].includes(r.state);
          const { freeAt, jobs } = plan(r, now, countNight, night);
          return clean({
            id: r.p.id,
            name: r.p.name,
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

const INSTRUCTIONS =
  "3D printer farm managed by FDM Monster (OctoPrint and Klipper/Moonraker printers, e.g. Snapmaker U1). " +
  "This server is READ-ONLY: it cannot send, pause or cancel prints or change the queue; when asked, say that for now " +
  "it is done in the FDM Monster web page. " +
  "For general questions start with get_farm_status; to decide where to print, get_printer_availability; " +
  "for what already printed, get_print_history; to find a file, search_files. " +
  "Times in the answers are already in the farm's local time. Times left are estimates (slicer time minus the time " +
  "printed). Answer in the user's language.";

module.exports = { tools, INSTRUCTIONS };
