// Datos del reporte de Mercado Colón leídos en vivo desde la Marketing API de Meta
// (antes venían de un Google Sheet cargado a mano).
//
// Variables de entorno en Vercel:
//   META_ACCESS_TOKEN          token del usuario del sistema (BriefBang App, permiso ads_read)
//   MERCADO_COLON_AD_ACCOUNT   act_1646545253526806
//
// Devuelve filas por semana (lunes a domingo, cortada en el cambio de mes):
//   Locatarios / Franquicias (embudo de leads): { campana, mes, semana, inversion, leads }
//   Orgánico / Branding (resultados):           { campana, mes, semana, objetivo, inversion, resultado, contenido }
//
// Clasificación por nombre de campaña en Meta: la campaña va al grupo cuyo nombre contiene
// (sin importar mayúsculas ni tildes): "locatario", "franquicia", "organico", "branding".
// Campañas sin ninguna de esas palabras (las primeras de la cuenta): objetivo de Leads →
// Locatarios; el resto → Orgánico.
// En Orgánico y Branding el resultado es el que Meta reporta para el objetivo de
// optimización y el contenido es el nombre del anuncio.

const API_VERSION = "v21.0";
const SINCE = "2026-10-01"; // inicio de la pauta de Mercado Colón
const TZ = "America/Argentina/Buenos_Aires";

const MESES = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];

// Nombre legible del resultado que devuelve Meta (results[].indicator).
const OBJETIVOS = {
  total_profile_visits: "Visitas al perfil y a la página",
  profile_visit_view: "Visitas al perfil y a la página",
  reach: "Alcance",
  impressions: "Impresiones",
  link_click: "Clics en el enlace",
  landing_page_view: "Visitas a la página de destino",
  video_thruplay_watched_actions: "Reproducciones de video (ThruPlay)",
  post_engagement: "Interacciones con la publicación",
  "onsite_conversion.messaging_conversation_started_7d": "Conversaciones iniciadas",
};
const LEAD_ACTIONS = ["lead", "onsite_conversion.lead_grouped"];

// Grupo del reporte → palabra que tiene que aparecer en el nombre de la campaña en Meta.
const GRUPOS = [
  { campana: "Locatarios", key: "locatarios", match: "locatario", tipo: "leads" },
  { campana: "Franquicias", key: "franquicias", match: "franquicia", tipo: "leads" },
  { campana: "Organico", key: "organico", match: "organic", tipo: "resultados" },
  { campana: "Branding", key: "branding", match: "branding", tipo: "resultados" },
];
const normalizar = s => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const isLeadsObjective = o => o === "OUTCOME_LEADS" || o === "LEAD_GENERATION";

function grupoDe(campaignName, objective) {
  const n = normalizar(campaignName);
  const g = GRUPOS.find(x => n.includes(x.match));
  if (g) return g;
  return GRUPOS.find(x => x.campana === (isLeadsObjective(objective) ? "Locatarios" : "Organico"));
}

const pad = n => String(n).padStart(2, "0");
const dmy = d => `${pad(d.getUTCDate())}-${pad(d.getUTCMonth() + 1)}-${d.getUTCFullYear()}`;
const isoToDate = s => new Date(s + "T00:00:00Z");

function todayAR() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date()); // YYYY-MM-DD
}

// Semana lunes-domingo cortada en el cambio de mes, igual que las filas del Sheet.
function bucketOf(dateStr) {
  const d = isoToDate(dateStr);
  const monday = new Date(d);
  monday.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  const sunday = new Date(monday);
  sunday.setUTCDate(monday.getUTCDate() + 6);
  const monthStart = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  const monthEnd = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
  const start = monday < monthStart ? monthStart : monday;
  const end = sunday > monthEnd ? monthEnd : sunday;
  return { mes: MESES[d.getUTCMonth()], semana: `${dmy(start)} al ${dmy(end)}` };
}

const num = v => (v == null || v === "" ? 0 : Number(v) || 0);
const actionValue = (actions, types) => {
  for (const t of types) {
    const a = (actions || []).find(x => x.action_type === t);
    if (a) return num(a.value);
  }
  return 0;
};

async function fetchAllInsights(account, token, until) {
  const params = new URLSearchParams({
    level: "ad",
    time_increment: "1",
    time_range: JSON.stringify({ since: SINCE, until }),
    fields: "campaign_name,objective,ad_name,spend,actions,results",
    limit: "500",
    access_token: token,
  });
  let url = `https://graph.facebook.com/${API_VERSION}/${account}/insights?${params}`;
  const rows = [];
  while (url) {
    const res = await fetch(url);
    const body = await res.json();
    if (!res.ok || body.error) {
      const msg = body.error ? body.error.message : `HTTP ${res.status}`;
      throw new Error(`Meta API: ${msg}`);
    }
    rows.push(...(body.data || []));
    url = body.paging && body.paging.next;
  }
  return rows;
}

function toRecords(daily) {
  const rows = new Map();
  for (const r of daily) {
    const spend = num(r.spend);
    const { mes, semana } = bucketOf(r.date_start);
    const grupo = grupoDe(r.campaign_name, r.objective);
    const campana = grupo.campana;
    if (grupo.tipo === "leads") {
      const k = `${campana}|${mes}|${semana}`;
      const row = rows.get(k) || { campana, mes, semana, inversion: 0, leads: 0 };
      row.inversion += spend;
      row.leads += actionValue(r.actions, LEAD_ACTIONS);
      rows.set(k, row);
    } else {
      const res = (r.results || [])[0];
      const indicator = res ? res.indicator : "";
      const resultado = res ? num(((res.values || [])[0] || {}).value) : 0;
      const objetivo = OBJETIVOS[indicator] || indicator || "Sin objetivo";
      const contenido = (r.ad_name || "").trim();
      const k = `${campana}|${mes}|${semana}|${objetivo}|${contenido}`;
      const row = rows.get(k) || { campana, mes, semana, objetivo, inversion: 0, resultado: 0, contenido };
      row.inversion += spend;
      row.resultado += resultado;
      rows.set(k, row);
    }
  }
  const round = row => ({ ...row, inversion: Math.round(row.inversion * 100) / 100 });
  const all = [...rows.values()].filter(r => r.inversion > 0 || r.leads > 0 || r.resultado > 0).map(round);
  return Object.fromEntries(GRUPOS.map(g => [g.key, all.filter(r => r.campana === g.campana)]));
}

module.exports = async (req, res) => {
  // Tolera valores pegados con espacios/comillas y el ID de cuenta con o sin "act_".
  const clean = v => String(v || "").trim().replace(/^["']|["']$/g, "").trim();
  const token = clean(process.env.META_ACCESS_TOKEN);
  const rawAccount = clean(process.env.MERCADO_COLON_AD_ACCOUNT).replace(/^act_/i, "").replace(/\D/g, "");
  const account = rawAccount ? `act_${rawAccount}` : "";
  if (!token || !account) {
    res.status(500).json({ error: "Faltan META_ACCESS_TOKEN o MERCADO_COLON_AD_ACCOUNT en Vercel." });
    return;
  }
  try {
    const until = todayAR();
    const daily = await fetchAllInsights(account, token, until);
    const data = toRecords(daily);
    // Cache en el edge de Vercel: 15 min fresco, hasta 1 h sirviendo el anterior mientras refresca.
    res.setHeader("Cache-Control", "s-maxage=900, stale-while-revalidate=3600");
    res.status(200).json({ ...data, updatedAt: new Date().toISOString(), until });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
};
