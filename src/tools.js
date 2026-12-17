// Herramientas del MCP de FDM Monster. Etapa 1: SOLO LECTURA (estado de la granja, cuándo se libera cada
// impresora, la cola, el historial y los archivos). Nada aquí manda órdenes a una impresora ni cambia la cola.
// Nunca se devuelven las llaves, usuarios ni contraseñas de las impresoras que trae /printer.
const api = require("./fdm.js");

const TZ = process.env.TZ || "America/El_Salvador";
const MIN = 60 * 1000;
const STALE_MS = 2 * MIN; // sin mensajes de la impresora en este tiempo → "sin respuesta"
const UNKNOWN_JOB_MINUTES = 60; // trabajo en cola sin estimado: ocupa una hora, como en la línea de tiempo
const DEFAULT_NIGHT = { startMinute: 23 * 60, endMinute: 7 * 60 };
const TIPOS = { 0: "OctoPrint", 1: "Moonraker (Klipper)", 2: "PrusaLink", 3: "Bambu" };

// ---------- utilidades ----------
const round = (n, d = 0) => (n === null || n === undefined || Number.isNaN(n) ? undefined : Math.round(n * 10 ** d) / 10 ** d);
const norm = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[_\-.]+/g, " ").replace(/\s+/g, " ").trim();
const matchesAll = (haystack, texto) => {
  const h = norm(haystack);
  return norm(texto).split(" ").filter(Boolean).every((w) => h.includes(w));
};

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

const fmtFecha = new Intl.DateTimeFormat("es", {
  timeZone: TZ, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hourCycle: "h12",
});
const fmtHoraSola = new Intl.DateTimeFormat("es", { timeZone: TZ, hour: "numeric", minute: "2-digit", hourCycle: "h12" });
const hora = (ms) => (ms === null || ms === undefined || Number.isNaN(ms) ? undefined : fmtFecha.format(new Date(ms)));
const minutoDelDia = (m) => fmtHoraSola.format(new Date(2000, 0, 1, Math.floor(m / 60), m % 60));

function duracion(minutos) {
  if (minutos === null || minutos === undefined || Number.isNaN(minutos)) return undefined;
  const m = Math.max(0, Math.round(minutos));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (h < 48) return r ? `${h} h ${r} min` : `${h} h`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

const materialDe = (meta) => {
  const t = meta?.filamentType;
  if (!t) return undefined;
  const list = (Array.isArray(t) ? t : String(t).split(/[;,]/)).map((x) => String(x).trim()).filter(Boolean);
  return [...new Set(list)].join(", ") || undefined;
};
const gramosDe = (meta) => round(meta?.totalFilamentUsedGrams ?? meta?.filamentUsedGrams, 1);
const segundosLaminador = (meta) => (meta?.gcodePrintTimeSeconds > 0 ? meta.gcodePrintTimeSeconds : null);

// Fecha local "AAAA-MM-DD" o "AAAA-MM-DD HH:mm" → ms (el contenedor corre con TZ local).
function fechaLocal(texto, finDelDia = false) {
  const s = String(texto).trim().replace(" ", "T");
  if (!/^\d{4}-\d{2}-\d{2}(T\d{1,2}:\d{2})?$/.test(s)) throw new Error(`Fecha no válida: "${texto}" (usa AAAA-MM-DD o AAAA-MM-DD HH:mm)`);
  const d = new Date(s.length === 10 ? `${s}T${finDelDia ? "23:59:59.999" : "00:00"}` : s);
  if (Number.isNaN(d.getTime())) throw new Error(`Fecha no válida: "${texto}"`);
  return d.getTime();
}

const diaUtc = (ms) => new Date(ms).toISOString().slice(0, 10);

// ---------- datos de FDM Monster ----------
async function impresoras() {
  const list = await api.get("/printer");
  // Solo campos seguros: /printer también trae apiKey, usuario y contraseña de cada impresora.
  return list.map((p) => ({
    id: p.id,
    nombre: p.name,
    habilitada: !!p.enabled,
    motivo_deshabilitada: p.disabledReason || undefined,
    tipo: TIPOS[p.printerType] ?? `tipo ${p.printerType}`,
  }));
}

async function socketDe(id) {
  try { return await api.get(`/printer/${id}/socket`); } catch (_) { return null; }
}

async function colaGlobal() {
  const items = [];
  for (let page = 1; page <= 20; page++) {
    const r = await api.get("/print-queue", { page, pageSize: 200 });
    items.push(...(r.items || []));
    if (page >= (r.totalPages || 1)) break;
  }
  return items;
}

async function trabajosImprimiendo() {
  // El estimado del laminador del archivo que imprime cada impresora (el trabajo PRINTING más reciente).
  const r = await api.get("/print-jobs/search-paged", { page: 1, pageSize: 100 });
  const porImpresora = new Map();
  for (const j of r.items || []) {
    if (j.status !== "PRINTING" && j.status !== "PAUSED") continue;
    if (!porImpresora.has(j.printerId)) porImpresora.set(j.printerId, j);
  }
  return porImpresora;
}

async function horasDeNoche() {
  try {
    const s = await api.get("/settings");
    const f = s?.frontend || {};
    if (Number.isInteger(f.nightStartMinute) && Number.isInteger(f.nightEndMinute)) {
      return { startMinute: f.nightStartMinute, endMinute: f.nightEndMinute };
    }
  } catch (_) { /* valores por defecto */ }
  return DEFAULT_NIGHT;
}

let archivosCache = { t: 0, data: null };
async function archivos() {
  if (archivosCache.data && Date.now() - archivosCache.t < MIN) return archivosCache.data;
  const r = await api.get("/file-storage");
  archivosCache = { t: Date.now(), data: r.files || [] };
  return archivosCache.data;
}

// Minutos que le faltan a una impresión, misma prioridad que la línea de tiempo de la web:
// estimado del laminador menos lo impreso; si no, lo que dice la impresora; si no, proporción.
function minutosRestantes(progress, fileSeconds) {
  const printTime = progress?.printTime;
  const done = Math.min(Math.max(progress?.completion ?? 0, 0), 100);
  if (fileSeconds > 0 && printTime != null && fileSeconds - printTime > 0) return (fileSeconds - printTime) / 60;
  if (progress?.printTimeLeft > 0) return progress.printTimeLeft / 60;
  if (printTime && done >= 5 && done < 100) return (printTime * (100 - done)) / done / 60;
  if (fileSeconds > 0) return (fileSeconds * (100 - done)) / 100 / 60;
  return null;
}

// Estado actual de una impresora a partir de su socket.
function estadoActual(p, socket, imprimiendo, now) {
  if (!p.habilitada) return { estado: "deshabilitada" };
  const cur = socket?.current;
  if (!cur || !cur.payload || now - (cur.receivedAt || 0) > STALE_MS) return { estado: "sin_respuesta" };
  const payload = cur.payload;
  const flags = payload.state?.flags || {};
  if (flags.paused || flags.pausing) {
    return { estado: "pausada", ...trabajoActual(payload, imprimiendo, now) };
  }
  if (flags.printing || flags.cancelling || flags.finishing || flags.resuming) {
    return { estado: flags.cancelling ? "cancelando" : "imprimiendo", ...trabajoActual(payload, imprimiendo, now) };
  }
  if (flags.error || flags.closedOrError) return { estado: "error", detalle: payload.state?.text || payload.state?.error || undefined };
  if (flags.operational === false) return { estado: "desconectada", detalle: payload.state?.text || undefined };
  return { estado: "libre", ultimo_archivo: payload.job?.file?.name || undefined };
}

function trabajoActual(payload, imprimiendo, now) {
  const base = (n) => String(n || "").split("/").pop();
  const archivo = payload.job?.file?.name || payload.job?.file?.path || imprimiendo?.fileName;
  const fromJob = imprimiendo && base(imprimiendo.fileName) === base(archivo) ? segundosLaminador(imprimiendo.metadata) : null;
  const fileSeconds = fromJob ?? (payload.job?.estimatedPrintTime > 0 ? payload.job.estimatedPrintTime : null);
  const restante = minutosRestantes(payload.progress, fileSeconds);
  const printTime = payload.progress?.printTime;
  let avance = payload.progress?.completion;
  let avanceAprox = false;
  if ((!avance || avance <= 0) && fileSeconds > 0 && printTime > 0) {
    // Klipper (U1) a veces manda 0 % mientras imprime: se calcula por tiempo.
    avance = Math.min(99, (printTime / fileSeconds) * 100);
    avanceAprox = true;
  }
  return {
    archivo,
    job_id: imprimiendo && base(imprimiendo.fileName) === base(archivo) ? imprimiendo.id : undefined,
    avance_pct: round(avance, 1),
    avance_aproximado: avanceAprox || undefined,
    lleva: printTime ? duracion(printTime / 60) : undefined,
    restante: duracion(restante),
    restante_min: round(restante),
    termina_aprox: restante !== null ? hora(now + restante * MIN) : undefined,
    gramos: gramosDe(imprimiendo?.metadata),
    material: materialDe(imprimiendo?.metadata),
    _restanteMin: restante,
  };
}

async function granja() {
  const now = Date.now();
  const [lista, cola, imprimiendo] = await Promise.all([impresoras(), colaGlobal(), trabajosImprimiendo().catch(() => new Map())]);
  const sockets = await Promise.all(lista.map((p) => (p.habilitada ? socketDe(p.id) : null)));
  const colaPor = new Map();
  for (const j of cola) {
    if (!colaPor.has(j.printerId)) colaPor.set(j.printerId, []);
    colaPor.get(j.printerId).push(j);
  }
  for (const l of colaPor.values()) l.sort((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0));
  const filas = lista.map((p, i) => ({ p, ...estadoActual(p, sockets[i], imprimiendo.get(p.id), now), cola: colaPor.get(p.id) || [] }));
  return { now, filas, cola, lista };
}

function buscarImpresora(lista, texto) {
  if (texto === undefined || texto === null || texto === "") return null;
  const t = String(texto).trim();
  const byId = /^\d+$/.test(t) ? lista.find((p) => p.id === Number(t)) : null;
  if (byId) return byId;
  const exact = lista.filter((p) => norm(p.nombre) === norm(t));
  if (exact.length === 1) return exact[0];
  const found = lista.filter((p) => matchesAll(p.nombre, t));
  if (found.length === 1) return found[0];
  if (!found.length) throw new Error(`No hay ninguna impresora "${texto}". Impresoras: ${lista.map((p) => `${p.nombre} (${p.id})`).join(", ")}`);
  throw new Error(`"${texto}" coincide con varias impresoras: ${found.map((p) => `${p.nombre} (${p.id})`).join(", ")}. Usa el id.`);
}

const itemCola = (j, extra = {}) => clean({
  posicion: j.queuePosition,
  job_id: j.jobId,
  archivo: j.fileName,
  tiempo: duracion(j.estimatedTimeSeconds ? j.estimatedTimeSeconds / 60 : null),
  tiempo_min: round(j.estimatedTimeSeconds ? j.estimatedTimeSeconds / 60 : null),
  gramos: round(j.filamentGrams, 1),
  material: materialDe({ filamentType: j.filamentType }),
  colores: j.filamentColors || undefined,
  file_id: j.fileStorageId || undefined,
  en_cola_desde: hora(j.createdAt ? Date.parse(j.createdAt) : null),
  ...extra,
});

// ---------- planificación (misma lógica que la línea de tiempo de la web) ----------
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

function planear(fila, now, contarNoche, night) {
  const ocupada = ["imprimiendo", "pausada", "cancelando"].includes(fila.estado);
  let t = now;
  if (ocupada) t = now + (fila._restanteMin ?? UNKNOWN_JOB_MINUTES) * MIN;
  const trabajos = fila.cola.map((j, i) => {
    let start = t;
    let esperaManana = false;
    if (contarNoche && isNight(start, night)) {
      start = nextMinuteOfDay(start, night.endMinute);
      esperaManana = true;
    }
    const minutos = j.estimatedTimeSeconds ? j.estimatedTimeSeconds / 60 : UNKNOWN_JOB_MINUTES;
    const end = start + minutos * MIN;
    t = end;
    return itemCola(j, {
      posicion: i + 1,
      empieza: hora(start),
      termina: hora(end),
      espera_la_manana: esperaManana || undefined,
      hay_que_enviarlo: i === 0 && fila.estado === "libre" ? true : undefined,
      tiempo_sin_estimado: j.estimatedTimeSeconds ? undefined : true,
    });
  });
  return { libreA: t, trabajos };
}

// ---------- historial ----------
function resultado(job) {
  switch (job.status) {
    case "COMPLETED": return "completado";
    case "FAILED": return /cancel/i.test(job.statusReason || "") ? "cancelado" : "fallido";
    case "UNKNOWN": return "desconocido";
    case "PRINTING": return "imprimiendo";
    case "PAUSED": return "pausado";
    default: return null; // QUEUED / PENDING: no se imprimieron
  }
}

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

// ---------- herramientas ----------
const tools = [
  {
    name: "resumen_granja",
    title: "Estado de todas las impresoras",
    annotations: RO,
    description:
      "Estado actual de cada impresora de la granja: libre, imprimiendo, pausada, desconectada (OctoPrint responde pero la " +
      "impresora no está conectada por USB), sin respuesta o deshabilitada. Para las que imprimen: archivo, avance, cuánto " +
      "falta y a qué hora termina (con el estimado del laminador). También cuántos trabajos tiene en cola cada una. " +
      "Es el punto de partida para cualquier pregunta general ('¿cómo va la granja?', '¿cuánto le falta a Lihua?').",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      const { now, filas } = await granja();
      const conteo = {};
      for (const f of filas) conteo[f.estado] = (conteo[f.estado] || 0) + 1;
      return clean({
        hora_actual: hora(now),
        conteo,
        impresoras: filas.map(({ p, cola, _restanteMin, ...f }) => ({
          id: p.id,
          nombre: p.nombre,
          tipo: p.tipo,
          ...f,
          motivo_deshabilitada: p.motivo_deshabilitada,
          en_cola: cola.length,
          cola_tiempo_total: cola.length ? duracion(cola.reduce((a, j) => a + (j.estimatedTimeSeconds || UNKNOWN_JOB_MINUTES * 60), 0) / 60) : undefined,
        })),
      });
    },
  },
  {
    name: "proximas_libres",
    title: "Cuándo se libera cada impresora",
    annotations: RO,
    description:
      "Plan de las próximas horas de cada impresora, igual que la línea de tiempo de FDM Monster: termina lo que imprime, " +
      "luego su cola en orden (cada trabajo de la cola alguien tiene que enviarlo). Con contar_noche=true (por defecto) un " +
      "trabajo que tocaría empezar en las horas de noche configuradas espera a la mañana. Ordenadas de la que se libera " +
      "primero a la última. Úsala para '¿dónde mando esto?', '¿qué impresora se desocupa primero?', '¿qué queda para la noche?'.",
    inputSchema: {
      type: "object",
      properties: {
        contar_noche: { type: "boolean", default: true, description: "Si los trabajos de la cola no empiezan de noche (nadie los envía)." },
        impresora: { type: "string", description: "Solo esta impresora (nombre o id)." },
      },
    },
    handler: async (a) => {
      const { now, filas, lista } = await granja();
      const night = await horasDeNoche();
      const contarNoche = a.contar_noche !== false;
      const solo = buscarImpresora(lista, a.impresora);
      const plan = filas
        .filter((f) => !solo || f.p.id === solo.id)
        .filter((f) => f.estado !== "deshabilitada")
        .map((f) => {
          const disponible = ["libre", "imprimiendo", "pausada", "cancelando"].includes(f.estado);
          const { libreA, trabajos } = planear(f, now, contarNoche, night);
          return clean({
            id: f.p.id,
            nombre: f.p.nombre,
            estado: f.estado,
            ahora: f.archivo ? { archivo: f.archivo, termina_aprox: f.termina_aprox, restante: f.restante } : undefined,
            cola: trabajos,
            libre_a: disponible ? hora(libreA) : undefined,
            libre_en: disponible ? (libreA <= now ? "ya" : duracion((libreA - now) / MIN)) : undefined,
            nota: disponible ? undefined : "No responde o no está conectada: no se sabe cuándo se libera ni puede recibir trabajos.",
            _libreA: disponible ? libreA : Infinity,
          });
        })
        .sort((x, y) => x._libreA - y._libreA)
        .map(({ _libreA, ...r }) => r);
      return clean({
        hora_actual: hora(now),
        horas_de_noche: night.startMinute === night.endMinute ? "sin horas de noche" : `${minutoDelDia(night.startMinute)} a ${minutoDelDia(night.endMinute)}`,
        noche_contada: contarNoche,
        libres_ahora: plan.filter((p) => p.estado === "libre" && !(p.cola || []).length).map((p) => p.nombre),
        impresoras: plan,
      });
    },
  },
  {
    name: "ver_cola",
    title: "Trabajos en cola",
    annotations: RO,
    description:
      "Trabajos en la cola de impresión, agrupados por impresora y en orden: archivo, tiempo del laminador, gramos, " +
      "material y colores. Con 'impresora' muestra solo esa. Para saber a qué hora empezaría cada uno usa proximas_libres.",
    inputSchema: {
      type: "object",
      properties: { impresora: { type: "string", description: "Nombre o id de la impresora." } },
    },
    handler: async (a) => {
      const [lista, cola] = await Promise.all([impresoras(), colaGlobal()]);
      const solo = buscarImpresora(lista, a.impresora);
      const grupos = lista
        .filter((p) => !solo || p.id === solo.id)
        .map((p) => {
          const items = cola.filter((j) => j.printerId === p.id).sort((x, y) => (x.queuePosition ?? 0) - (y.queuePosition ?? 0));
          return {
            id: p.id,
            nombre: p.nombre,
            trabajos: items.length,
            tiempo_total: duracion(items.reduce((s, j) => s + (j.estimatedTimeSeconds || 0), 0) / 60),
            gramos_total: round(items.reduce((s, j) => s + (j.filamentGrams || 0), 0)),
            cola: items.map((j) => itemCola(j)),
          };
        })
        .filter((g) => solo || g.trabajos);
      const sinImpresora = cola.filter((j) => !lista.some((p) => p.id === j.printerId));
      return clean({
        total_trabajos: solo ? grupos[0]?.trabajos ?? 0 : cola.length,
        impresoras: grupos,
        sin_impresora: solo ? undefined : sinImpresora.map((j) => itemCola(j)),
      });
    },
  },
  {
    name: "historial_trabajos",
    title: "Historial de impresiones",
    annotations: RO,
    description:
      "Qué se imprimió en un periodo: archivo, impresora, inicio, fin, duración real contra el estimado del laminador, " +
      "resultado (completado, fallido, cancelado, desconocido = no se registró el final, imprimiendo) y gramos. " +
      "Incluye un resumen con horas impresas y conteos por resultado y por impresora. Por defecto las últimas 24 horas. " +
      "Las fechas van en hora local. Úsala para '¿qué salió anoche?', '¿cuántas fallaron esta semana?', '¿cuándo imprimí X?'.",
    inputSchema: {
      type: "object",
      properties: {
        horas: { type: "number", minimum: 1, maximum: 24 * 90, description: "Últimas N horas (por defecto 24). Se ignora si se da 'desde'." },
        desde: { type: "string", description: "Inicio, AAAA-MM-DD o AAAA-MM-DD HH:mm (hora local)." },
        hasta: { type: "string", description: "Fin, AAAA-MM-DD (incluye todo ese día) o AAAA-MM-DD HH:mm. Por defecto ahora." },
        impresora: { type: "string", description: "Nombre o id de la impresora." },
        archivo: { type: "string", description: "Parte del nombre del archivo (todas las palabras, sin importar acentos)." },
        resultado: { type: "string", enum: ["todos", "completado", "fallido", "cancelado", "desconocido", "imprimiendo"], default: "todos" },
        limite: { type: "integer", minimum: 1, maximum: 200, default: 50, description: "Máximo de trabajos en la lista (el resumen cuenta todos)." },
      },
    },
    handler: async (a) => {
      const now = Date.now();
      const desde = a.desde ? fechaLocal(a.desde) : now - (a.horas || 24) * 60 * MIN;
      const hasta = a.hasta ? fechaLocal(a.hasta, true) : now;
      if (hasta <= desde) throw new Error("'hasta' tiene que ser después de 'desde'.");
      const lista = await impresoras();
      const solo = buscarImpresora(lista, a.impresora);
      const jobs = [];
      for (let page = 1; page <= 15; page++) {
        const r = await api.get("/print-jobs/search-paged", {
          // La API solo acepta fechas (AAAA-MM-DD, en UTC): se pide un día de margen y se filtra la hora aquí.
          page, pageSize: 200, startDate: diaUtc(desde - 24 * 60 * MIN), endDate: diaUtc(hasta + 24 * 60 * MIN),
          searchPrinter: solo ? solo.id : undefined,
        });
        jobs.push(...(r.items || []));
        if (page >= (r.pages || 1)) break;
      }
      const nombreDe = new Map(lista.map((p) => [p.id, p.nombre]));
      let filas = jobs
        .filter((j) => j.startedAt)
        .map((j) => ({ j, res: resultado(j), ini: Date.parse(j.startedAt), fin: j.endedAt ? Date.parse(j.endedAt) : null }))
        .filter((x) => x.res && x.ini >= desde && x.ini <= hasta);
      if (a.archivo) filas = filas.filter((x) => matchesAll(x.j.fileName, a.archivo));
      const todas = filas;
      if (a.resultado && a.resultado !== "todos") filas = filas.filter((x) => x.res === a.resultado);

      const conteo = {};
      const porImpresora = {};
      let minutosImpresos = 0;
      for (const x of todas) {
        conteo[x.res] = (conteo[x.res] || 0) + 1;
        const n = nombreDe.get(x.j.printerId) || x.j.printerName || `#${x.j.printerId}`;
        porImpresora[n] = porImpresora[n] || {};
        porImpresora[n][x.res] = (porImpresora[n][x.res] || 0) + 1;
        const end = x.res === "imprimiendo" ? now : x.fin;
        if (end && end > x.ini) minutosImpresos += (end - x.ini) / MIN;
      }

      const limite = a.limite || 50;
      return clean({
        periodo: `${hora(desde)} → ${hora(hasta)}`,
        resumen: {
          trabajos: todas.length,
          tiempo_impreso: duracion(minutosImpresos),
          por_resultado: conteo,
          por_impresora: porImpresora,
        },
        mostrando: filas.length > limite ? `los ${limite} más recientes de ${filas.length}` : undefined,
        trabajos: filas.slice(0, limite).map(({ j, res, ini, fin }) => {
          const real = fin ? (fin - ini) / MIN : res === "imprimiendo" ? (now - ini) / MIN : null;
          const lam = segundosLaminador(j.metadata) ? segundosLaminador(j.metadata) / 60 : null;
          return clean({
            job_id: j.id,
            impresora: nombreDe.get(j.printerId) || j.printerName,
            archivo: j.fileName,
            resultado: res,
            motivo: j.statusReason || undefined,
            inicio: hora(ini),
            fin: hora(fin),
            duracion: duracion(real),
            laminador: duracion(lam),
            diferencia_vs_laminador: real && lam && res === "completado" ? (Math.abs(real - lam) < 1 ? "igual" : `${real >= lam ? "+" : "-"}${duracion(Math.abs(real - lam))}`) : undefined,
            gramos: gramosDe(j.metadata),
            material: materialDe(j.metadata),
            file_id: j.fileStorageId || j.matchedFileStorageId || undefined,
          });
        }),
      });
    },
  },
  {
    name: "buscar_archivos",
    title: "Buscar archivos",
    annotations: RO,
    description:
      "Busca en los archivos guardados en FDM Monster (Archivos): por palabras del nombre (todas deben aparecer, sin importar " +
      "mayúsculas, acentos ni guiones bajos), material, modelo de impresora para el que se laminó, laminador o carpeta. " +
      "Devuelve tiempo, gramos, material, colores por herramienta, modelo de impresora y laminador de cada archivo. " +
      "Un archivo 'sin_laminar' es un 3MF sin G-code: no se puede imprimir.",
    inputSchema: {
      type: "object",
      properties: {
        texto: { type: "string", description: "Palabras del nombre del archivo (ej. 'pokebola nombre')." },
        material: { type: "string", description: "Ej. 'PLA', 'PETG'." },
        modelo_impresora: { type: "string", description: "Modelo para el que se laminó, ej. 'U1', 'Core One', 'MK4S'." },
        laminador: { type: "string", description: "Ej. 'PrusaSlicer', 'Orca'." },
        carpeta: { type: "string", description: "Carpeta virtual (ej. 'Cliente/Instrumentos'); incluye subcarpetas." },
        orden: { type: "string", enum: ["reciente", "nombre", "duracion"], default: "reciente" },
        limite: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
    },
    handler: async (a) => {
      const files = await archivos();
      let found = files.filter((f) => {
        const m = f.metadata || {};
        if (a.texto && !matchesAll(`${f.fileName} ${m._originalFileName || ""}`, a.texto)) return false;
        if (a.material && !matchesAll(materialDe(m), a.material)) return false;
        if (a.modelo_impresora && !matchesAll(m.printerModel, a.modelo_impresora)) return false;
        if (a.laminador && !matchesAll(`${m.slicerVersion || ""} ${m.generatedBy || ""}`, a.laminador)) return false;
        if (a.carpeta) {
          const c = norm(String(a.carpeta).replace(/^\/+|\/+$/g, ""));
          const p = norm(m._path || "");
          if (!(p === c || p.startsWith(`${c}/`))) return false;
        }
        return true;
      });
      const orden = a.orden || "reciente";
      if (orden === "nombre") found.sort((x, y) => x.fileName.localeCompare(y.fileName, "es"));
      else if (orden === "duracion") found.sort((x, y) => (segundosLaminador(y.metadata) || 0) - (segundosLaminador(x.metadata) || 0));
      else found.sort((x, y) => Date.parse(y.createdAt) - Date.parse(x.createdAt));
      const limite = a.limite || 20;
      return clean({
        coincidencias: found.length,
        total_archivos: files.length,
        mostrando: found.length > limite ? limite : undefined,
        archivos: found.slice(0, limite).map((f) => {
          const m = f.metadata || {};
          const seg = segundosLaminador(m);
          return clean({
            file_id: f.fileStorageId,
            nombre: f.fileName,
            carpeta: m._path || undefined,
            tiempo: duracion(seg ? seg / 60 : null),
            tiempo_min: round(seg ? seg / 60 : null),
            gramos: gramosDe(m),
            material: materialDe(m),
            colores: m.filamentColors || undefined,
            modelo_impresora: m.printerModel || undefined,
            laminador: m.slicerVersion || m.generatedBy || undefined,
            altura_capa_mm: m.layerHeight || undefined,
            boquilla_mm: m.nozzleDiameterMm || undefined,
            sin_laminar: f.fileFormat !== "gcode" && !seg ? true : undefined,
            subido: hora(Date.parse(f.createdAt)),
          });
        }),
      });
    },
  },
];

const INSTRUCTIONS =
  "Granja de impresoras 3D en FDM Monster (OctoPrint y Klipper/Moonraker, p. ej. Snapmaker U1). " +
  "Este servidor es de SOLO LECTURA: no puede enviar trabajos, pausar, cancelar ni cambiar la cola; si el usuario lo pide, " +
  "dile que por ahora se hace desde la web de FDM Monster. " +
  "Para preguntas generales empieza por resumen_granja; para decidir dónde imprimir, proximas_libres; " +
  "para lo que ya se imprimió, historial_trabajos; para encontrar un archivo, buscar_archivos. " +
  "Las horas que devuelven las herramientas ya están en la hora local del usuario (formato 12 h). " +
  "Los tiempos restantes son estimados (laminador menos lo impreso).";

module.exports = { tools, INSTRUCTIONS };
