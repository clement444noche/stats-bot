// =============================================
//   gms.js — Client GetMySocial (via son serveur MCP HTTP)
// =============================================

const MCP_URL = 'https://mcp.getmysocial.com/mcp';

// Clé nettoyée (espaces, retours à la ligne, guillemets collés par erreur)
function apiKey() {
  return (process.env.GMS_API_KEY || '').trim().replace(/^["']|["']$/g, '').trim();
}

let sessionId = null;
let nextId = 1;

// Réponse JSON directe ou flux SSE ("data: {...}")
async function readRpc(res) {
  const text = await res.text();
  if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
    const lines = text.split('\n').filter(l => l.startsWith('data:'));
    for (const line of lines.reverse()) {
      try { return JSON.parse(line.slice(5).trim()); } catch {}
    }
    throw new Error(`GMS : réponse SSE illisible : ${text.slice(0, 200)}`);
  }
  return text ? JSON.parse(text) : null;
}

async function post(body) {
  const headers = {
    'Authorization': `Bearer ${apiKey()}`,
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;

  const res = await fetch(MCP_URL, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok && res.status !== 202) {
    const text = await res.text();
    throw new Error(`GMS ${res.status}: ${text.slice(0, 200)}`);
  }
  const sid = res.headers.get('mcp-session-id');
  if (sid) sessionId = sid;
  return res;
}

async function rpc(method, params = {}) {
  const res = await post({ jsonrpc: '2.0', id: nextId++, method, params });
  const msg = await readRpc(res);
  if (msg?.error) throw new Error(`GMS ${method}: ${msg.error.message}`);
  return msg?.result;
}

async function connect() {
  if (!apiKey()) throw new Error('GMS_API_KEY non défini sur Railway.');
  sessionId = null;
  await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'track-clics', version: '1.0.0' },
  });
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
}

async function listTools() {
  await connect();
  const result = await rpc('tools/list');
  return result?.tools ?? [];
}

// Appelle un outil et renvoie son contenu (JSON si possible, sinon texte)
async function callTool(name, args = {}) {
  const result = await rpc('tools/call', { name, arguments: args });
  const text = (result?.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n');
  // Erreur renvoyée par l'outil : on la remonte au lieu de la prendre pour des données
  if (result?.isError) throw new Error(`GMS ${name} : ${text.slice(0, 200)}`);
  if (result?.structuredContent) return result.structuredContent;
  try { return JSON.parse(text); } catch { return text; }
}

const TIMEZONE = 'Europe/Paris';

// Date d'hier (YYYY-MM-DD) en heure de Paris
function yesterdayDate() {
  return new Date(Date.now() - 86400000).toLocaleDateString('en-CA', { timeZone: TIMEZONE });
}

// Liste d'éléments quelle que soit l'enveloppe de la réponse
function itemsOf(data) {
  if (Array.isArray(data)) return data;
  return data?.data ?? data?.links ?? data?.items ?? data?.results ?? data?.metrics ?? [];
}

function nextCursorOf(data) {
  if (Array.isArray(data)) return null;
  if (data?.has_more === false) return null;
  return data?.next_cursor ?? data?.cursor ?? data?.pagination?.next_cursor ?? null;
}

// Tous les liens actifs. Le VA est le display_name du lien (ex. « Vianney »),
// name_user étant le nom du modèle (ex. « Lola »).
async function getLinks() {
  await connect();
  const links = [];
  let cursor;
  for (let page = 0; page < 50; page++) {
    const data = await callTool('list_links', { limit: 100, ...(cursor ? { cursor } : {}) });
    links.push(...itemsOf(data));
    cursor = nextCursorOf(data);
    if (!cursor) break;
  }
  return links
    .filter(l => !l.status || l.status === 'active')
    .map(l => ({
      id: l.id,
      va: l.display_name?.trim() || l.notes?.trim() || null,
      label: l.shortcode || l.id,
    }));
}

// Premier champ numérique qui porte les clics d'une ligne de métriques.
// Liens directs : chaque visite (pageviews) = un clic vers la destination,
// comme les visites comptées côté GetAllMyLinks.
const CLICK_FIELDS = ['pageviews', 'clicks', 'total_clicks', 'visits', 'total_visits', 'views'];
function clicksOf(row) {
  for (const f of CLICK_FIELDS) {
    const v = row?.[f] ?? row?.metrics?.[f] ?? row?.totals?.[f];
    if (typeof v === 'number') return v;
  }
  return null;
}

// Date (YYYY-MM-DD) il y a N jours, heure de Paris
function daysAgo(n) {
  return new Date(Date.now() - n * 86400000).toLocaleDateString('en-CA', { timeZone: TIMEZONE });
}

// Période du rapport : « hier » au sens de GetMySocial, heure de Paris
function yesterdayParams() {
  return { timeframe: 'yesterday', timezone: TIMEZONE };
}

// Clics d'hier pour une liste de liens → Map(linkId → clics)
function getYesterdayClicks(linkIds) {
  return getClicks(linkIds, yesterdayParams());
}

// Clics sur une période → Map(linkId → clics ou null si erreur).
// Un appel par lien : demander plusieurs liens d'un coup ne renvoie rien d'exploitable.
async function getClicks(linkIds, period) {
  const result = new Map();
  for (const linkId of linkIds) {
    try {
      const data = await callTool('get_link_metrics', { link_ids: [linkId], ...period });
      const row = itemsOf(data).find(r => (r.key ?? r.link_id ?? r.id) === linkId);
      // Pas de ligne pour ce lien sur la période = aucune visite
      result.set(linkId, row ? (clicksOf(row) ?? 0) : 0);
    } catch (err) {
      console.error(`[GMS] Erreur stats pour ${linkId}:`, err.message);
      result.set(linkId, null);
    }
  }
  return result;
}

// Pays retenus pour le rapport Twitter (codes ISO ; « UK » toléré pour GB)
const TARGET_COUNTRIES = ['US', 'GB', 'UK', 'AU', 'CA', 'NZ', 'IE'];

// GMS renvoie { country: "United States of America", country_code: "US", count }
function countryOf(row) {
  return String(row.country_code ?? row.code ?? row.key ?? row.country ?? '').toUpperCase();
}

// Clics d'un lien sur la période, limités aux pays ciblés (null si erreur)
async function getCountryClicks(linkId, period) {
  const data = await callTool('get_top_countries', { link_ids: [linkId], ...period, limit: 100 });
  return itemsOf(data)
    .filter(row => TARGET_COUNTRIES.includes(countryOf(row)))
    .reduce((sum, row) => sum + (clicksOf(row) ?? row.count ?? row.value ?? 0), 0);
}

// Clics des pays ciblés sur une période → Map(linkId → clics ou null si erreur)
async function getTargetClicks(linkIds, period) {
  const result = new Map();
  for (const linkId of linkIds) {
    try {
      result.set(linkId, await getCountryClicks(linkId, period));
    } catch (err) {
      console.error(`[GMS] Erreur pays pour ${linkId}:`, err.message);
      result.set(linkId, null);
    }
  }
  return result;
}

// Clics d'hier (rapport de 8h)
function getYesterdayTargetClicks(linkIds) {
  return getTargetClicks(linkIds, yesterdayParams());
}

// Clics du jour en cours, de minuit à maintenant (messages de 12h, 17h, 22h)
function getTodayTargetClicks(linkIds) {
  return getTargetClicks(linkIds, { timeframe: 'today', timezone: TIMEZONE });
}

// ── API REST v3 (équipes et stats par équipe) ──────────────────────────────
// Même clé que le MCP. Doc : https://getmysocial.com/docs (openapi-v3.json)
const REST_URL = 'https://api.getmysocial.com';

async function restGet(path, params = {}) {
  if (!apiKey()) throw new Error('GMS_API_KEY non défini sur Railway.');
  const url = new URL(path, REST_URL);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, v);
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${apiKey()}`, Accept: 'application/json' } });
    if (res.status === 429 && attempt < 3) {
      const wait = Math.min(Number(res.headers.get('retry-after')) || 5, 60);
      await new Promise(r => setTimeout(r, wait * 1000));
      continue;
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`GMS ${res.status} ${path} : ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  }
}

// Toutes les pages d'une liste v3 ({ data, has_more, next_cursor })
async function restList(path, params = {}) {
  const items = [];
  let cursor;
  for (let page = 0; page < 50; page++) {
    const data = await restGet(path, { ...params, limit: 100, cursor });
    items.push(...(data?.data ?? []));
    if (!data?.has_more || !data?.next_cursor) break;
    cursor = data.next_cursor;
  }
  return items;
}

// Équipes GMS : les liens Insta sont dans l'équipe « Instagram », ceux de
// Twitter dans « Manager twitter » (le domaine ne suffit pas : des liens Insta
// sont encore sur heresmy.social). Noms modifiables sur Railway.
const TEAMS = {
  insta: () => process.env.GMS_INSTA_TEAM || 'Instagram',
  twitter: () => process.env.GMS_TWITTER_TEAM || 'Manager twitter',
};

const norm = s => String(s ?? '').trim().toLowerCase();
// « lnk_<24 hex> » ou « <24 hex> » → « <24 hex> » (comparaison MCP / REST)
const bareId = id => String(id ?? '').replace(/^[a-z]+_/i, '').toLowerCase();

async function getTeamId(kind) {
  const name = TEAMS[kind]();
  const teams = await restList('/v3/teams');
  const team = teams.find(t => norm(t.name) === norm(name));
  if (!team) {
    throw new Error(`équipe GMS « ${name} » introuvable (équipes : ${teams.map(t => t.name).join(', ') || 'aucune'})`);
  }
  return team.id;
}

// Liens actifs d'une équipe : [{ id, va, label }]
async function getTeamLinks(kind) {
  const teamId = await getTeamId(kind);
  const links = await restList('/v3/links', { team_id: teamId });
  return links
    .filter(l => !l.status || l.status === 'active')
    .map(l => ({
      id: l.id,
      va: l.display_name?.trim() || l.notes?.trim() || null,
      label: l.shortcode || l.id,
    }));
}

// Liens MCP (rapport Twitter) limités à une équipe
async function getLinksOfTeam(kind) {
  const ids = new Set((await getTeamLinks(kind)).map(l => bareId(l.id)));
  return (await getLinks()).filter(l => ids.has(bareId(l.id)));
}

// Clics des pays ciblés de chaque lien d'une équipe, du start au end inclus
// (heure de Paris) : un seul appel pour toute l'équipe → Map(id lien → clics)
const REST_COUNTRIES = 'US,GB,CA,AU,NZ,IE';
async function getTeamTargetClicks(kind, start, end) {
  const teamId = await getTeamId(kind);
  const rows = await restList('/v3/analytics/links', {
    team_id: teamId,
    timeframe_type: 'custom',
    start_date: start,
    end_date: end,
    timezone: TIMEZONE,
    country: REST_COUNTRIES,
  });
  const result = new Map();
  for (const r of rows) result.set(bareId(r.key), clicksOf(r) ?? 0);
  return result;
}

// Clics d'UN lien sur une journée : pays ciblés et toutes visites (!compta-verif)
async function getLinkDayClicks(linkId, date) {
  const base = { link_id: linkId, timeframe_type: 'custom', start_date: date, end_date: date, timezone: TIMEZONE };
  const [all, target] = await Promise.all([
    restGet('/v3/analytics/links', base),
    restGet('/v3/analytics/links', { ...base, country: REST_COUNTRIES }),
  ]);
  const pick = d => clicksOf((d?.data ?? []).find(r => bareId(r.key) === bareId(linkId))) ?? 0;
  return { total: pick(all), target: pick(target) };
}

module.exports = {
  connect, listTools, callTool, getLinks, getYesterdayClicks, getClicks,
  getYesterdayTargetClicks, getTodayTargetClicks, yesterdayParams, daysAgo, TIMEZONE,
  getTeamLinks, getLinksOfTeam, getTeamTargetClicks, getLinkDayClicks, bareId, TEAMS,
};
