// Anuncios de Meta de IUCBC agrupados por campaña, con su estado actual (pestaña
// "Anuncios en Meta" del reporte). Solo lectura, sin métricas.
//
// Variables de entorno (las mismas que api/iucbc.js): META_ACCESS_TOKEN, IUCBC_AD_ACCOUNT
//
// Qué anuncios entran: los que tuvieron gasto desde SINCE y los que están activos ahora,
// aunque todavía no hayan gastado. Los anuncios eliminados no los devuelve la API.
//
// Qué es "activo": effective_status ACTIVE y además la fecha de fin del conjunto o de la
// campaña no pasó. Meta deja en ACTIVE a los anuncios de campañas ya terminadas, así que
// el estado solo no alcanza.
//
// GET → { updatedAt, campaigns: [{ id, name, carreras, activos, ads: [{ id, name, carrera, activo, motivo, image, link }] }] }

const { metaCarreraOf, SINCE, META_API_VERSION, todayAR, clean, digits } = require("./iucbc");

const MOTIVOS = {
  PAUSED: "Anuncio pausado",
  ADSET_PAUSED: "Conjunto pausado",
  CAMPAIGN_PAUSED: "Campaña pausada",
  PENDING_REVIEW: "En revisión",
  IN_PROCESS: "En proceso",
  PREAPPROVED: "En revisión",
  DISAPPROVED: "Rechazado por Meta",
  WITH_ISSUES: "Con observaciones de Meta",
  PENDING_BILLING_INFO: "Pendiente de facturación",
};
// Sin gasto todavía, pero interesa verlos: están por salir o frenados por Meta.
const EN_TRAMITE = new Set(["PENDING_REVIEW", "IN_PROCESS", "PREAPPROVED"]);

async function graphAll(path, params, token) {
  const q = new URLSearchParams({ ...params, access_token: token });
  let url = `https://graph.facebook.com/${META_API_VERSION}/${path}?${q}`;
  const rows = [];
  while (url) {
    const res = await fetch(url);
    const body = await res.json();
    if (!res.ok || body.error) throw new Error(`Meta API: ${body.error ? body.error.message : `HTTP ${res.status}`}`);
    rows.push(...(body.data || []));
    url = body.paging && body.paging.next;
  }
  return rows;
}

// Meta devuelve fechas con offset "-0800" o "+0000"; las fechas vacías pueden venir como 1970.
function time(s) {
  const t = Date.parse(String(s || "").replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isFinite(t) && t > 0 ? t : null;
}

function estado(ad, now) {
  const st = ad.effective_status;
  if (st !== "ACTIVE") return { activo: false, motivo: MOTIVOS[st] || "No está corriendo" };
  const set = ad.adset || {}, camp = ad.campaign || {};
  const ends = [time(set.end_time), time(camp.stop_time)].filter(Boolean);
  const end = ends.length ? Math.min(...ends) : null;
  if (end && end <= now) return { activo: false, motivo: "Finalizado", fin: end };
  const start = Math.max(time(set.start_time) || 0, time(camp.start_time) || 0);
  if (start > now) return { activo: false, motivo: "Programado" };
  return { activo: true, motivo: "" };
}

// Las miniaturas son lo más lento de la API: se piden aparte, en tandas paralelas. Si una
// tanda falla, esos anuncios salen sin imagen en vez de romper la pestaña.
async function loadImages(account, ids, token) {
  const chunks = [];
  for (let i = 0; i < ids.length; i += 10) chunks.push(ids.slice(i, i + 10));
  const out = {};
  await Promise.allSettled(chunks.map(async chunk => {
    const rows = await graphAll(`${account}/ads`, {
      fields: "creative.thumbnail_width(480).thumbnail_height(480){thumbnail_url,image_url,instagram_permalink_url}",
      filtering: JSON.stringify([{ field: "ad.id", operator: "IN", value: chunk }]),
      limit: "25",
    }, token);
    rows.forEach(r => { if (r.creative) out[r.id] = r.creative; });
  }));
  return out;
}

async function loadAds() {
  const token = clean(process.env.META_ACCESS_TOKEN);
  const rawAccount = digits(process.env.IUCBC_AD_ACCOUNT);
  if (!token || !rawAccount) throw new Error("Faltan META_ACCESS_TOKEN o IUCBC_AD_ACCOUNT en Vercel.");
  const account = `act_${rawAccount}`;

  const [insights, activeCampaigns] = await Promise.all([
    graphAll(`${account}/insights`, {
      level: "ad",
      fields: "ad_id,campaign_id,spend",
      time_range: JSON.stringify({ since: SINCE, until: todayAR() }),
      limit: "500",
    }, token),
    graphAll(`${account}/campaigns`, {
      fields: "id,created_time",
      effective_status: JSON.stringify(["ACTIVE"]),
      limit: "200",
    }, token),
  ]);
  const spent = new Set(insights.filter(r => Number(r.spend) > 0).map(r => r.ad_id));
  const ids = new Set(insights.filter(r => Number(r.spend) > 0).map(r => r.campaign_id));
  // Campañas nuevas que todavía no gastaron (las viejas que siguen activas ya tienen gasto).
  activeCampaigns.filter(c => (c.created_time || "") >= SINCE).forEach(c => ids.add(c.id));
  if (!ids.size) return [];

  const ads = await graphAll(`${account}/ads`, {
    fields: "name,effective_status,created_time,preview_shareable_link," +
      "campaign{id,name,start_time,stop_time},adset{name,start_time,end_time}",
    filtering: JSON.stringify([{ field: "campaign.id", operator: "IN", value: [...ids] }]),
    limit: "200",
  }, token);

  const now = Date.now();
  const shown = ads
    .map(ad => ({ ad, e: estado(ad, now) }))
    .filter(({ ad, e }) => spent.has(ad.id) || e.activo || EN_TRAMITE.has(ad.effective_status));
  const images = await loadImages(account, shown.map(({ ad }) => ad.id), token);

  const campaigns = new Map();
  for (const { ad, e } of shown) {
    const camp = ad.campaign || {};
    const cr = images[ad.id] || {};
    const c = campaigns.get(camp.id) || { id: camp.id, name: camp.name, start: time(camp.start_time) || 0, ads: [] };
    c.ads.push({
      id: ad.id,
      name: ad.name,
      carrera: metaCarreraOf(camp.name, (ad.adset || {}).name),
      activo: e.activo,
      motivo: e.motivo,
      created: time(ad.created_time) || 0,
      image: cr.thumbnail_url || cr.image_url || "",
      link: cr.instagram_permalink_url || ad.preview_shareable_link || "",
    });
    campaigns.set(camp.id, c);
  }
  return [...campaigns.values()]
    .map(c => ({
      ...c,
      carreras: [...new Set(c.ads.map(a => a.carrera).filter(Boolean))],
      activos: c.ads.filter(a => a.activo).length,
      ads: c.ads.sort((a, b) => b.activo - a.activo || b.created - a.created),
    }))
    .sort((a, b) => (b.activos > 0) - (a.activos > 0) || b.start - a.start);
}

module.exports = async (req, res) => {
  try {
    const campaigns = await loadAds();
    res.setHeader("Cache-Control", "s-maxage=300, stale-while-revalidate=600");
    res.status(200).json({ updatedAt: new Date().toISOString(), since: SINCE, campaigns });
  } catch (err) {
    res.setHeader("Cache-Control", "no-store");
    res.status(502).json({ error: err.message });
  }
};
