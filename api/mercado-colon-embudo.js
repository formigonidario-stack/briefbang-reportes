// Embudo de Locatarios y Franquicias de Mercado Colón: Leads calificados e Interesados por
// semana. Meta no los tiene, así que se cargan desde el propio reporte (lápiz en "Detalle
// semanal") y se guardan en Upstash Redis (la misma base que usa el reporte de IUCBC).
// Variables de entorno (las agrega la integración de Upstash en Vercel):
//   KV_REST_API_URL / UPSTASH_REDIS_REST_URL
//   KV_REST_API_TOKEN / UPSTASH_REDIS_REST_TOKEN
//
// Redis:
//   mercado-colon:embudo  campo "Campaña|DD-MM-YYYY al DD-MM-YYYY" (la semana tal como la
//                         devuelve api/mercado-colon.js) → JSON { calificados, interesados, by, at }
//   mercado-colon:log     últimos cambios (quién, cuándo, qué)
//
// GET  → { embudo: [{ campana, semana, calificados, interesados, by, at }], log: [...] }
// POST → body { by, filas: [{ campana, semana, calificados, interesados }] }; null borra el dato.

const CAMPANAS = ["Locatarios", "Franquicias"];
const FIELDS = ["calificados", "interesados"];
const HASH = "mercado-colon:embudo";
const LOG = "mercado-colon:log";
const LOG_MAX = 300;

function redisConfig() {
  const clean = v => String(v || "").trim().replace(/^["']|["']$/g, "").trim();
  const url = clean(process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL).replace(/\/$/, "");
  const token = clean(process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN);
  if (!url || !token) throw new Error("Falta conectar la base de datos (Upstash Redis) al proyecto en Vercel.");
  return { url, token };
}

async function redis(commands) {
  const { url, token } = redisConfig();
  const res = await fetch(`${url}/pipeline`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(commands),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`Redis: ${body.error || res.status}`);
  const failed = body.find(r => r.error);
  if (failed) throw new Error(`Redis: ${failed.error}`);
  return body.map(r => r.result);
}

const isSemana = s => /^\d{2}-\d{2}-\d{4} al \d{2}-\d{2}-\d{4}$/.test(s || "");
function toCount(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`Valor inválido: ${v}`);
  return n;
}
const parse = s => { try { return JSON.parse(s); } catch { return {}; } };

async function readAll() {
  const [hash, log] = await redis([["HGETALL", HASH], ["LRANGE", LOG, "0", "49"]]);
  const embudo = [];
  for (let i = 0; i < (hash || []).length; i += 2) {
    const [campana, semana] = hash[i].split("|");
    embudo.push({ campana, semana, ...parse(hash[i + 1]) });
  }
  return { embudo, log: (log || []).map(parse) };
}

async function save(body) {
  const by = String(body.by || "").trim().slice(0, 60);
  if (!by) throw new Error("Falta indicar quién carga los datos.");
  const filas = body.filas || [];
  if (!filas.length) throw new Error("No hay cambios para guardar.");
  if (filas.length > 200) throw new Error("Demasiados cambios juntos.");
  const at = new Date().toISOString();
  const commands = [];
  const detalle = [];
  for (const r of filas) {
    if (!CAMPANAS.includes(r.campana) || !isSemana(r.semana)) throw new Error(`Fila inválida: ${r.campana} ${r.semana}`);
    const vals = {};
    for (const f of FIELDS) vals[f] = toCount(r[f]);
    const key = `${r.campana}|${r.semana}`;
    if (FIELDS.every(f => vals[f] == null)) commands.push(["HDEL", HASH, key]);
    else commands.push(["HSET", HASH, key, JSON.stringify({ ...vals, by, at })]);
    detalle.push(`${r.campana} ${r.semana}: calificados ${vals.calificados ?? "—"}, interesados ${vals.interesados ?? "—"}`);
  }
  commands.push(["LPUSH", LOG, JSON.stringify({ at, by, cambios: detalle.length, detalle: detalle.slice(0, 20).join("; ") })]);
  commands.push(["LTRIM", LOG, "0", String(LOG_MAX - 1)]);
  await redis(commands);
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body || "{}");
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    if (req.method === "POST") await save(await readBody(req));
    else if (req.method !== "GET") { res.status(405).json({ error: "Método no permitido" }); return; }
    res.status(200).json(await readAll());
  } catch (err) {
    const status = /Falta conectar/.test(err.message) ? 503 : /inválid|Falta indicar|No hay cambios|Demasiados/.test(err.message) ? 400 : 502;
    res.status(status).json({ error: err.message });
  }
};
