// Leads reales de Mercado Colón: las filas que Meta Lead Ads va escribiendo en un Google Sheet
// por campaña (Locatarios y Franquicias). Se leen como CSV desde el servidor; el navegador nunca
// ve el ID del Sheet, y este endpoint queda detrás de la contraseña del reporte (middleware.js).
//
// Variables de entorno en Vercel (el ID es lo que va entre /d/ y /edit en el link del Sheet;
// también acepta el link entero). NO poner los IDs en el código: el repo es público.
//   MERCADO_COLON_SHEET_LOCATARIOS
//   MERCADO_COLON_SHEET_FRANQUICIAS
//   (opcional) MERCADO_COLON_SHEET_LOCATARIOS_GID / _FRANQUICIAS_GID   pestaña, si no es la primera
//
// El Sheet tiene que poder leerse con el link (Compartir → "Cualquier persona con el enlace").
//
// GET → { locatarios: { leads, preguntas }, franquicias: { leads, preguntas }, updatedAt }
//   lead: { id, fecha (ISO), nombre, email, telefono, plataforma, anuncio, conjunto, organico, estado,
//           respuestas: { [pregunta]: respuesta } }
//   preguntas: [{ texto, opciones }] en el orden del Sheet. opciones = true si es de opción fija
//              (todas las respuestas son valores de Meta sin espacios), false si es texto libre.

const SHEETS = [
  { key: "locatarios", env: "MERCADO_COLON_SHEET_LOCATARIOS" },
  { key: "franquicias", env: "MERCADO_COLON_SHEET_FRANQUICIAS" },
];

// Columnas estándar del export de Meta Lead Ads (todo lo demás es una pregunta del formulario).
const META_COLS = new Set([
  "id", "created_time", "ad_id", "ad_name", "adset_id", "adset_name", "campaign_id", "campaign_name",
  "form_id", "form_name", "is_organic", "platform", "lead_status", "inbox_url",
]);
const NAME_COLS = ["full_name", "nombre_completo", "first_name", "nombre"];
const EMAIL_COLS = ["email", "correo_electronico", "correo"];
const PHONE_COLS = ["phone_number", "número_de_whatsapp", "numero_de_whatsapp", "whatsapp", "telefono", "teléfono", "número_de_teléfono"];

const clean = v => String(v || "").trim().replace(/^["']|["']$/g, "").trim();
function sheetId(raw) {
  const v = clean(raw);
  const m = v.match(/\/d\/([a-zA-Z0-9_-]{20,})/);
  return m ? m[1] : v;
}

// Parser de CSV (RFC 4180): comillas, comillas dobles escapadas y saltos de línea dentro de celdas.
function parseCSV(text) {
  const rows = [];
  let row = [], field = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += ch;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim() !== ""));
}

const norm = s => String(s || "").trim().toLowerCase();
// "¿qué_rubro_te_interesa?" → "¿Qué rubro te interesa?"
function preguntaLegible(col) {
  const t = col.replace(/_/g, " ").replace(/\s+/g, " ").trim();
  return t.replace(/^(¿?)(\p{L})/u, (_, q, l) => q + l.toUpperCase());
}
// Opciones fijas de Meta vienen sin espacios y con guiones bajos ("no,_estoy_por_iniciar", "otro"):
// se pasan a espacios con mayúscula inicial. Texto libre (tiene espacios) o handles (@...) quedan igual.
function respuestaLegible(v) {
  const t = String(v || "").trim();
  if (!t || /\s/.test(t) || t.includes("@")) return t;
  const s = t.replace(/_/g, " ").replace(/\s+,/g, ",");
  return s.charAt(0).toUpperCase() + s.slice(1);
}
const sinPrefijo = v => String(v || "").trim().replace(/^[a-z]{1,3}:/i, ""); // "p:+54…", "l:123…", "ag:…"

function toLeads(csv) {
  const rows = parseCSV(csv);
  if (!rows.length) return { leads: [], preguntas: [] };
  const header = rows[0].map(h => h.trim());
  const idx = names => header.findIndex(h => names.includes(norm(h)));
  const col = {
    id: idx(["id"]), fecha: idx(["created_time"]), anuncio: idx(["ad_name"]), conjunto: idx(["adset_name"]),
    plataforma: idx(["platform"]), organico: idx(["is_organic"]), estado: idx(["lead_status"]),
    nombre: idx(NAME_COLS), email: idx(EMAIL_COLS), telefono: idx(PHONE_COLS),
  };
  const contacto = new Set([col.nombre, col.email, col.telefono]);
  const preguntaCols = header
    .map((h, i) => ({ h, i }))
    .filter(({ h, i }) => h && !META_COLS.has(norm(h)) && !contacto.has(i));
  const textos = preguntaCols.map(p => preguntaLegible(p.h));

  const get = (r, i) => (i >= 0 && i < r.length ? r[i].trim() : "");
  const seen = new Set();
  const leads = [];
  for (const r of rows.slice(1)) {
    const id = sinPrefijo(get(r, col.id));
    const fechaRaw = get(r, col.fecha);
    const fecha = fechaRaw && !isNaN(Date.parse(fechaRaw)) ? new Date(fechaRaw).toISOString() : "";
    const key = id || `${fechaRaw}|${get(r, col.email)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const respuestas = {};
    preguntaCols.forEach((p, k) => { respuestas[textos[k]] = respuestaLegible(get(r, p.i)); });
    const plat = norm(get(r, col.plataforma));
    leads.push({
      id,
      fecha,
      nombre: get(r, col.nombre),
      email: get(r, col.email),
      telefono: sinPrefijo(get(r, col.telefono)),
      plataforma: plat === "ig" ? "Instagram" : plat === "fb" ? "Facebook" : get(r, col.plataforma),
      anuncio: get(r, col.anuncio),
      conjunto: get(r, col.conjunto),
      organico: norm(get(r, col.organico)) === "true",
      estado: get(r, col.estado),
      respuestas,
    });
  }
  leads.sort((a, b) => (b.fecha || "").localeCompare(a.fecha || ""));
  const preguntas = preguntaCols.map((p, k) => ({
    texto: textos[k],
    opciones: rows.slice(1).every(r => { const v = get(r, p.i); return !v || (!/\s/.test(v) && !v.includes("@")); }),
  }));
  return { leads, preguntas };
}

async function fetchSheet(id, gid) {
  const url = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(id)}/export?format=csv${gid ? `&gid=${encodeURIComponent(gid)}` : ""}`;
  const res = await fetch(url, { redirect: "follow" });
  const type = res.headers.get("content-type") || "";
  if (!res.ok || !type.includes("text/csv")) {
    throw new Error(res.status === 404
      ? "No se encontró el Sheet (revisá el ID en Vercel)."
      : "No se pudo leer el Sheet: tiene que estar compartido como \"Cualquier persona con el enlace\".");
  }
  return res.text();
}

module.exports = async (req, res) => {
  const out = {};
  await Promise.all(SHEETS.map(async s => {
    const id = sheetId(process.env[s.env]);
    if (!id) { out[s.key] = { leads: [], preguntas: [], error: `Falta ${s.env} en Vercel.` }; return; }
    try {
      out[s.key] = toLeads(await fetchSheet(id, clean(process.env[`${s.env}_GID`])));
    } catch (err) {
      out[s.key] = { leads: [], preguntas: [], error: err.message };
    }
  }));
  // Los datos son personales: que no los guarde ningún cache compartido. Se leen en cada carga.
  res.setHeader("Cache-Control", "private, no-store");
  res.status(200).json({ ...out, updatedAt: new Date().toISOString() });
};
