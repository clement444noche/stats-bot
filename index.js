// =============================================
//   index.js — Bot Discord : rapports quotidiens des clics
//   GetAllMyLinks + GetMySocial équipe « Instagram » (VAs Insta)
//   et GetMySocial équipe « Manager twitter » (VAs Twitter)
// =============================================

require('dotenv').config();
const {
  Client, GatewayIntentBits, EmbedBuilder, Events, PermissionsBitField,
} = require('discord.js');
const cron = require('node-cron');
const gaml = require('./gaml');
const gms = require('./gms');
const pastilles = require('./pastilles');
const onboarding = require('./onboarding');
const subs = require('./subs');

// ── Label "Hier (29 sept.)" en heure de Paris ────────────────────────────────
function yesterdayLabel() {
  const d = new Date(Date.now() - 86400000);
  return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', timeZone: 'Europe/Paris' });
}

// ── Grille des primes hebdo (par lien, bornes incluses) ─────────────────────
// 0–330 clics : 0,02 $/clic ; au-delà, montant fixe par tranche
const PRIME_TRANCHES = [
  { min: 5000, prime: 275 },
  { min: 4400, prime: 230 },
  { min: 3800, prime: 190 },
  { min: 3200, prime: 155 },
  { min: 2600, prime: 130 },
  { min: 2000, prime: 110 },
  { min: 1331, prime: 85 },
  { min: 1001, prime: 65 },
  { min: 871, prime: 45 },
  { min: 731, prime: 30 },
  { min: 601, prime: 20 },
  { min: 471, prime: 10 },
  { min: 331, prime: 7 },
];

// Prime en centimes (évite les arrondis des nombres à virgule), calculée sur
// les clics RETENUS de la semaine du lien (coefficient du palier, voir plus bas)
function primeCents(clicks) {
  const retained = retainedClicks(clicks);
  const tranche = PRIME_TRANCHES.find(t => retained >= t.min);
  return tranche ? tranche.prime * 100 : retained * 2;
}

// Clics retenus d'une semaine complète d'un lien
const retainedClicks = weekClicks => applyCoef(weekClicks, coefOf(weekClicks));

// ── Coefficient par palier (salon #clics et primes de la compta) ────────────
// Coeff (en %) du palier atteint par le rythme de la semaine en cours (par
// lien), appliqué à tous ses clics — même résultat final que la simulation Excel
const CLICS_COEFS = [
  { min: 5000, coef: 60 },
  { min: 4400, coef: 70 },
  { min: 3800, coef: 75 },
  { min: 2600, coef: 85 },
  { min: 2000, coef: 70 },
  { min: 1331, coef: 85 },
  { min: 1001, coef: 80 },
  { min: 601, coef: 85 },
  { min: 471, coef: 90 },
];

const coefOf = weekClicks => CLICS_COEFS.find(t => weekClicks >= t.min)?.coef ?? 100;
const applyCoef = (clicks, coef) => Math.floor(clicks * coef / 100);

function dollars(cents) {
  return cents % 100 === 0
    ? `${cents / 100} $`
    : `${(cents / 100).toFixed(2).replace('.', ',')} $`;
}

const plural = n => `${n} clic${n !== 1 ? 's' : ''}`;

// ── Clics par lien → clics par VA ───────────────────────────────────────────
// entries : [{ va, clicks }] avec clicks = null si erreur pour ce lien.
// Champs optionnels (rapport #clics) : retained, week, weekRetained.
function groupByVA(entries) {
  // Liens regroupés par VA (un VA peut avoir plusieurs liens)
  const byVA = new Map();
  for (const { va, clicks, reason, ...extra } of entries) {
    const name = va ?? '❓ Sans VA';
    const entry = byVA.get(name)
      ?? { name, links: [], errors: 0, reasons: new Set(), retained: 0, week: 0, weekRetained: 0 };
    if (clicks === null) {
      entry.errors++;
      if (reason) entry.reasons.add(reason);
    } else {
      entry.links.push(clicks);
      entry.retained += extra.retained ?? 0;
      entry.week += extra.week ?? 0;
      entry.weekRetained += extra.weekRetained ?? 0;
    }
    byVA.set(name, entry);
  }

  // Un seul lien en erreur suffit à afficher le VA en erreur : un chiffre
  // partiel passerait inaperçu (et fausserait la prime)
  const results = [...byVA.values()].map(e => ({
    name: e.name,
    links: e.links,
    reasons: [...e.reasons],
    clicks: e.errors ? null : e.links.reduce((s, c) => s + c, 0),
    prime: e.errors ? null : e.links.reduce((s, c) => s + primeCents(c), 0),
    retained: e.retained,
    week: e.week,
    weekRetained: e.weekRetained,
  }));

  // Tri par clics décroissants (les erreurs en bas)
  results.sort((a, b) => {
    if (a.clicks === null) return 1;
    if (b.clicks === null) return -1;
    return b.clicks - a.clicks;
  });
  return results;
}

async function getChannel(client, channelId, title) {
  // Erreurs levées : affichées par la commande manuelle, loguées par le cron
  if (!channelId) {
    throw new Error(`${title} : variable du salon non définie sur Railway.`);
  }

  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel) {
    throw new Error(`${title} : salon ${channelId} introuvable (le bot y a-t-il accès ?).`);
  }
  return channel;
}

// ── Clics par VA → message Discord ───────────────────────────────────────────
// withPrimes : prime calculée lien par lien puis additionnée par VA.
// withRetained : clics retenus de la veille + cumul de la semaine (#clics).
// retainedOnly : uniquement les clics retenus (salon des VAs, #clics-va).
// Renvoie les clics par VA (utilisés pour les pastilles).
async function postReport(client, channelId, title, entries,
  { withPrimes = false, withRetained = false, retainedOnly = false } = {}) {
  const channel = await getChannel(client, channelId, title);
  const results = groupByVA(entries);
  if (withPrimes) {
    // Tri sur les clics retenus (ceux affichés)
    const ret = r => r.links.reduce((s, c) => s + retainedClicks(c), 0);
    results.sort((a, b) => {
      if (a.clicks === null) return 1;
      if (b.clicks === null) return -1;
      return ret(b) - ret(a);
    });
  }
  if (retainedOnly) {
    results.sort((a, b) => {
      if (a.clicks === null) return 1;
      if (b.clicks === null) return -1;
      return b.retained - a.retained;
    });
  }

  const ok = results.filter(r => r.clicks !== null);
  const errors = results.length - ok.length;
  const teamTotal = ok.reduce((sum, r) => sum + r.clicks, 0);
  const primesTotal = ok.reduce((sum, r) => sum + r.prime, 0);

  const lines = results.map(r => {
    if (r.clicks === null) {
      return `👤 **${r.name}** → ❌ erreur${r.reasons.length ? ` _(${r.reasons.join(', ')})_` : ''}`;
    }
    if (retainedOnly) {
      return `👤 **${r.name}** → ${plural(r.retained)} • semaine : ${plural(r.weekRetained)}`;
    }
    if (withPrimes) {
      // Compta : uniquement les clics retenus, affichés comme « clics »
      const retained = r.links.reduce((s, c) => s + retainedClicks(c), 0);
      let line = `👤 **${r.name}** → ${plural(retained)} → 💵 **${dollars(r.prime)}**`;
      if (r.links.length > 1) {
        line += ` _(${r.links.map(c => `${retainedClicks(c)} → ${dollars(primeCents(c))}`).join(' + ')})_`;
      }
      return line;
    }
    let line = `👤 **${r.name}** → ${plural(r.clicks)}`;
    if (withRetained) {
      line += ` (${r.retained} retenus) • semaine : ${r.week} (${r.weekRetained} retenus)`;
    }
    return line;
  });

  let footer = `Total équipe : ${plural(teamTotal)}`;
  if (retainedOnly) {
    footer = `Total équipe : ${plural(ok.reduce((sum, r) => sum + r.retained, 0))}`;
  }
  if (withPrimes) {
    const retainedTotal = ok.reduce((sum, r) => sum + r.links.reduce((s, c) => s + retainedClicks(c), 0), 0);
    footer = `Total équipe : ${plural(retainedTotal)} • Total primes : ${dollars(primesTotal)}`;
  }
  if (withRetained) {
    const retainedTotal = ok.reduce((sum, r) => sum + r.retained, 0);
    footer += ` (${retainedTotal} retenus) • Retenus = coefficient selon ton rythme de la semaine`
      + ' (fixé définitivement le dimanche)';
  }
  if (errors) footer += ` • ⚠️ ${errors} VA en erreur, relancer la commande`;

  // Discord limite la description d'un embed à 4096 caractères : au-delà,
  // la liste est coupée en plusieurs messages (titre sur le 1er, total sur le dernier)
  const chunks = [];
  let current = '';
  for (const line of lines.length ? lines : ['_Aucun lien actif_']) {
    if (current && current.length + line.length + 1 > 4000) {
      chunks.push(current);
      current = '';
    }
    current += (current ? '\n' : '') + line;
  }
  chunks.push(current);

  for (const [i, chunk] of chunks.entries()) {
    const embed = new EmbedBuilder()
      .setDescription(chunk)
      .setColor(errors ? 0xED4245 : 0x57F287);
    if (i === 0) embed.setTitle(chunks.length > 1 ? `${title} (1/${chunks.length})` : title);
    else embed.setTitle(`Suite (${i + 1}/${chunks.length})`);
    if (i === chunks.length - 1) embed.setFooter({ text: footer }).setTimestamp();
    await channel.send({ embeds: [embed] });
  }
  console.log(`[${title}] Rapport envoyé — ${footer}`);
  return results;
}

// Raison courte d'une erreur GAML, affichée dans le rapport
function errorReason(err) {
  const msg = String(err?.message ?? err);
  if (/GAML 429/.test(msg)) return 'limite de requêtes';
  const status = msg.match(/GAML (\d{3})/);
  if (status) return `GetAllMyLinks ${status[1]}`;
  if (/visites le/.test(msg)) return 'trop de visites';
  if (/timeout|aborted/i.test(msg)) return 'GetAllMyLinks trop lent';
  if (/fetch failed|ECONN|ETIMEDOUT|socket/i.test(msg)) return 'connexion';
  return msg.slice(0, 40);
}

// Clics de chaque lien, avec jusqu'à 2 nouvelles passes sur les liens en
// erreur (après 1 min de pause : limite GAML partagée avec le SaaS, panne passagère)
const RETRY_PASSES = 2;
const RETRY_PAUSE_MS = 60000;

async function collectClicks(links, getClicks, tag) {
  const results = new Map();
  let pending = links;
  for (let pass = 0; pass <= RETRY_PASSES && pending.length; pass++) {
    if (pass > 0) {
      console.warn(`[${tag}] ${pending.length} lien(s) en erreur, nouvel essai dans 1 min (passe ${pass + 1})`);
      await new Promise(r => setTimeout(r, RETRY_PAUSE_MS));
    }
    const failed = [];
    for (const [i, link] of pending.entries()) {
      if (i % 10 === 0) console.log(`[${tag}] Passe ${pass + 1} : lien ${i + 1}/${pending.length}`);
      try {
        results.set(link.id, { va: link.va, clicks: await getClicks(link) });
      } catch (err) {
        console.error(`[${tag}] Erreur pour ${link.va} (${link.label}):`, err.message);
        results.set(link.id, { va: link.va, clicks: null, reason: errorReason(err) });
        failed.push(link);
      }
    }
    pending = failed;
  }
  return links.map(l => results.get(l.id));
}

// ── Rapport GetAllMyLinks (VAs Insta) → salon #clics ─────────────────────────
// ── Liens Insta passés sur GetMySocial (équipe « Instagram ») ──────────────
// Un appel par période pour toute l'équipe. En cas d'erreur, chaque lien est
// affiché en erreur (jamais de chiffre partiel), comme pour GAML.
async function gmsInstaEntries(periods, toClicks) {
  let links;
  try {
    links = await gms.getTeamLinks('insta');
  } catch (err) {
    console.error('[GMS Insta] Liens illisibles:', err.message);
    return [{ va: '⚠️ Liens Insta GetMySocial', clicks: null, reason: errorReason(err) }];
  }
  try {
    const maps = [];
    for (const [from, to] of periods) maps.push(await gms.getTeamTargetClicks('insta', from, to));
    return links.map(l => ({ va: l.va, clicks: toClicks(maps.map(m => m.get(gms.bareId(l.id)) ?? 0)) }));
  } catch (err) {
    console.error('[GMS Insta] Stats illisibles:', err.message);
    return links.map(l => ({ va: l.va, clicks: null, reason: errorReason(err) }));
  }
}

// Veille + cumul de la semaine (lundi → veille), même format que GAML
function gmsInstaDaily() {
  const yesterday = gaml.shiftDate(gaml.todayParis(), -1);
  const monday = gaml.mondayOf(yesterday);
  const days = Math.round((Date.parse(yesterday) - Date.parse(monday)) / 86400000) + 1;
  return gmsInstaEntries([[yesterday, yesterday], [monday, yesterday]], ([day, week]) => ({ day, week, days }));
}

// Un VA = un lien, mais pendant la migration il peut en avoir un sur GAML et un
// sur GMS : on additionne ses clics filtrés AVANT le coefficient et la prime.
// clicks : nombre, ou { day, week, days } (rapport quotidien). Une erreur sur un
// des liens met le VA entier en erreur. Les liens sans VA restent séparés.
function mergeByVA(entries) {
  const merged = new Map();
  const out = [];
  for (const e of entries) {
    if (!e.va) { out.push(e); continue; }
    // Même VA même si la casse ou les accents diffèrent entre GAML et GMS
    const key = e.va.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const cur = merged.get(key);
    if (!cur) { const copy = { ...e }; merged.set(key, copy); out.push(copy); continue; }
    if (cur.clicks === null || e.clicks === null) {
      cur.clicks = null;
      cur.reason = cur.reason ?? e.reason;
    } else if (typeof cur.clicks === 'number') {
      cur.clicks += e.clicks;
    } else {
      cur.clicks = { day: cur.clicks.day + e.clicks.day, week: cur.clicks.week + e.clicks.week, days: cur.clicks.days };
    }
  }
  return out;
}

async function sendGamlReport(client) {
  const links = await gaml.getLinks();
  const raw = mergeByVA([
    ...await collectClicks(links, l => gaml.getYesterdayAndWeekClicks(l.id), 'GAML'),
    ...await gmsInstaDaily(),
  ]);
  // Coeff choisi lien par lien avec le RYTHME de la semaine en cours (cumul
  // ramené à 7 jours) : stable toute la semaine pour un VA régulier, et égal
  // au coeff du vrai total le dimanche (rapport du lundi = simulation Excel)
  const entries = raw.map(e => {
    if (e.clicks === null) return e;
    const { day, week, days } = e.clicks;
    const coef = coefOf(Math.round(week / days * 7));
    return {
      va: e.va, clicks: day,
      retained: applyCoef(day, coef), week, weekRetained: applyCoef(week, coef),
    };
  });
  const title = `📊 Rapport Insta (🇺🇸🇬🇧🇨🇦🇦🇺🇳🇿🇮🇪) — Hier (${yesterdayLabel()})`;
  await postReport(client, process.env.REPORT_CHANNEL_ID, title, entries, { withRetained: true });

  // Même rapport pour les VAs (#clics-va), uniquement avec les clics retenus
  // (pas de confirmation en cas de succès : la commande peut être tapée dans #clics-va)
  if (!process.env.VA_REPORT_CHANNEL_ID) {
    return '⚠️ Rien dans #clics-va : la variable VA_REPORT_CHANNEL_ID n\'est pas définie sur Railway.';
  }
  await postReport(client, process.env.VA_REPORT_CHANNEL_ID, title, entries, { retainedOnly: true });
}

// ── Rapport compta hebdo Insta → salon compta (lundi 00h10) ─────────────────
function frDate(iso) {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

async function getLastWeekEntries() {
  const week = gaml.lastWeek();
  const links = await gaml.getLinks();
  const entries = mergeByVA([
    ...await collectClicks(links, l => gaml.getLastWeekClicks(l.id, week), 'Compta'),
    ...await gmsInstaEntries([[week.from, week.to]], ([clicks]) => clicks),
  ]);
  return { week, entries };
}

const comptaTitle = week =>
  `💰 Compta Insta (🇺🇸🇬🇧🇨🇦🇦🇺🇳🇿🇮🇪) — Semaine du lundi ${frDate(week.from)} au dimanche ${frDate(week.to)}`;

async function sendComptaReport(client) {
  const { week, entries } = await getLastWeekEntries();
  const results = await postReport(client, process.env.COMPTA_CHANNEL_ID,
    comptaTitle(week), entries, { withPrimes: true });
  await sendPastilles(client, results, week.from)
    .catch(err => console.error('[Pastilles] Erreur:', err));
}

// Aperçu de la compta dans le salon de la commande (pastilles non touchées)
async function sendComptaPreview(client, channelId) {
  const { week, entries } = await getLastWeekEntries();
  await postReport(client, channelId, `🧪 Aperçu — ${comptaTitle(week)}`, entries, { withPrimes: true });
}

// ── Pastilles des salons 1:1 VA (après la compta) → récap dans le salon compta
async function sendPastilles(client, results, monday, { dryRun = false } = {}) {
  const channel = await getChannel(client, process.env.COMPTA_CHANNEL_ID, 'Pastilles');
  try {
    const { lines, problems, redStreaks, redExits } =
      await pastilles.updatePastilles(channel, results, monday, { dryRun });
    const body = [
      ...(lines.length ? lines : ['_Aucune pastille à changer_']),
      ...(redStreaks.length
        ? ['', '🚨 **En rouge depuis 2 semaines ou plus** _(clics de cette semaine ← semaines d\'avant)_ :', ...redStreaks]
        : []),
      ...(redExits.length ? ['', '✅ **Sortis du rouge :**', ...redExits] : []),
      ...(problems.length ? ['', ...problems] : []),
    ].join('\n');
    const embed = new EmbedBuilder()
      .setTitle(dryRun ? '🧪 Pastilles — simulation (rien n\'a été modifié)' : '🎨 Pastilles des salons VA mises à jour')
      .setDescription(body.slice(0, 4000))
      .setColor(problems.length ? 0xFEE75C : 0x57F287)
      .setTimestamp();
    await channel.send({ embeds: [embed] });
  } catch (err) {
    await channel.send(`❌ Pastilles non mises à jour : \`${err.message}\``);
    throw err;
  }
}

// Commandes !pastilles / !pastilles-simu : recalcule la semaine sans reposter la compta
async function runPastilles(client, dryRun) {
  const { week, entries } = await getLastWeekEntries();
  await sendPastilles(client, groupByVA(entries), week.from, { dryRun });
}

// ── Rapport GetMySocial (VAs Twitter) → salon Twitter ───────────────────────
async function sendGmsReport(client) {
  // Uniquement l'équipe « Manager twitter » (les liens Insta sont aussi sur GMS)
  const links = await gms.getLinksOfTeam('twitter');
  // Uniquement les clics venant des US, du UK, d'Australie et du Canada
  const clicks = await gms.getYesterdayTargetClicks(links.map(l => l.id));
  // null = erreur GetMySocial pour ce lien (affichée « ❌ erreur »)
  const entries = links.map(l => ({ va: l.va, clicks: clicks.get(l.id) ?? null }));
  await postReport(client, process.env.GMS_REPORT_CHANNEL_ID,
    `🐦 Rapport Twitter (🇺🇸🇬🇧🇨🇦🇦🇺🇳🇿🇮🇪) — Hier (${yesterdayLabel()})`, entries);
}

// ── Point du jour Twitter (12h, 17h, 22h) : clics depuis minuit ─────────────
async function sendGmsTodayReport(client) {
  const links = await gms.getLinksOfTeam('twitter');
  const clicks = await gms.getTodayTargetClicks(links.map(l => l.id));
  const entries = links.map(l => ({ va: l.va, clicks: clicks.get(l.id) ?? null }));
  const now = new Date();
  const day = now.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', timeZone: 'Europe/Paris' });
  const time = now.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' })
    .replace(':', 'h');
  await postReport(client, process.env.GMS_REPORT_CHANNEL_ID,
    `🐦 Clics Twitter du jour (🇺🇸🇬🇧🇨🇦🇦🇺🇳🇿🇮🇪) — Aujourd'hui (${day}) à ${time}`, entries);
}

// ── Client Discord ───────────────────────────────────────────────────────────
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers, // onboarding : détecter le rôle « VA Insta »
  ],
});

onboarding.register(client);
subs.register(client, isAdmin); // export CSV Infloww déposé dans un salon « subs »

client.once(Events.ClientReady, () => {
  console.log(`✅ Bot connecté en tant que ${client.user.tag}`);
  console.log(`📡 Serveurs : ${client.guilds.cache.size}`);

  // Membres en cache : sans ça, Discord n'envoie pas l'ajout de rôle
  // des membres jamais vus depuis le démarrage
  for (const guild of client.guilds.cache.values()) {
    guild.members.fetch()
      .then(m => console.log(`👥 ${guild.name} : ${m.size} membres en cache (onboarding « ${onboarding.ROLE_NAME} »)`))
      .catch(err => console.error('[Onboarding] Membres illisibles (Server Members Intent activé ?) :', err.message));
  }

  // ── Cron : rapports quotidiens à 8h heure de Paris ──────────────────────
  cron.schedule('0 8 * * *', async () => {
    console.log('[Cron] Déclenchement des rapports quotidiens...');
    await sendGamlReport(client).catch(err => console.error('[Cron] Erreur rapport GAML:', err));
    await sendGmsReport(client).catch(err => console.error('[Cron] Erreur rapport GMS:', err));
  }, {
    timezone: 'Europe/Paris',
  });

  console.log('⏰ Rapports quotidiens programmés à 8h (Paris)');

  // ── Cron : point du jour Twitter à 12h, 17h et 22h heure de Paris ───────
  cron.schedule('0 12,17,22 * * *', () => {
    console.log('[Cron] Déclenchement du point du jour Twitter...');
    sendGmsTodayReport(client).catch(err => console.error('[Cron] Erreur point du jour Twitter:', err));
  }, {
    timezone: 'Europe/Paris',
  });

  console.log('⏰ Point du jour Twitter programmé à 12h, 17h et 22h (Paris)');

  // ── Cron : compta hebdo Insta le lundi à 00h10 heure de Paris ───────────
  cron.schedule('10 0 * * 1', () => {
    console.log('[Cron] Déclenchement du rapport compta hebdo...');
    sendComptaReport(client).catch(err => console.error('[Cron] Erreur rapport compta:', err));
  }, {
    timezone: 'Europe/Paris',
  });

  console.log('⏰ Rapport compta programmé le lundi à 00h10 (Paris)');
});

// ── Commandes admin : !rapport (Insta), !rapport-twitter, !compta ───────────
function isAdmin(message) {
  return message.member?.permissions.has(PermissionsBitField.Flags.Administrator);
}

const COMMANDS = {
  '!rapport': client => sendGamlReport(client),
  '!rapport-twitter': client => sendGmsReport(client),
  '!twitter-jour': client => sendGmsTodayReport(client),
  '!compta': client => sendComptaReport(client),
  '!compta-apercu': (client, message) => sendComptaPreview(client, message.channel.id),
  '!pastilles': client => runPastilles(client, false),
  '!pastilles-simu': client => runPastilles(client, true),
};

// ── !compta-verif <VA> : détail de la compta d'un VA, jour par jour ─────────
// Pour répondre à une contestation : visites, clics par pays et prime par lien
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  const text = message.content.trim();
  if (!/^!compta-verif\b/.test(text)) return;
  if (!isAdmin(message)) return message.reply({ content: '❌ Réservé aux admins.' });

  const name = text.replace(/^!compta-verif/, '').trim();
  if (!name) return message.reply('Écris le nom du VA après la commande, par exemple : `!compta-verif Mickael`');

  try {
    const same = l => (l.va ?? '').toLowerCase() === name.toLowerCase();
    const links = (await gaml.getLinks()).filter(same);
    const gmsLinks = (await gms.getTeamLinks('insta').catch(() => [])).filter(same)
      .map(l => ({ ...l, gms: true }));
    links.push(...gmsLinks);
    if (!links.length) return message.reply(`❌ Aucun lien actif avec la note « ${name} ».`);

    const week = gaml.lastWeek();
    await message.reply(`⏳ Vérification de ${name} (${links.length} lien${links.length > 1 ? 's' : ''}, ≈ ${links.length * 10} s)...`);

    let clicksTotal = 0;
    for (const link of links) {
      if (link.gms) {
        // Lien GetMySocial : visites et clics pays par jour (pas de détail par pays)
        const days = [];
        for (let date = week.from; date <= week.to; date = gaml.shiftDate(date, 1)) {
          days.push({ date, ...(await gms.getLinkDayClicks(link.id, date)) });
        }
        const clicks = days.reduce((s, d) => s + d.target, 0);
        const prime = primeCents(clicks);
        clicksTotal += clicks;
        const out = `${name} — lien GetMySocial ${link.label} — semaine du ${frDate(week.from)} au ${frDate(week.to)}\n\n`
          + `jour       | visites | clics pays\n`
          + days.map(d => `${d.date} | ${String(d.total).padStart(7)} | ${d.target}`).join('\n')
          + `\nTOTAL      | ${String(days.reduce((s, d) => s + d.total, 0)).padStart(7)} | ${clicks}`
          + `\n\nPrime de ce lien : ${clicks} clics × ${coefOf(clicks)} % `
          + `= ${retainedClicks(clicks)} retenus → ${dollars(prime)}`;
        await message.channel.send('```\n' + out.slice(0, 1900) + '\n```');
        continue;
      }
      const days = await gaml.getLastWeekDetail(link.id, week);
      const sum = f => days.reduce((s, d) => s + f(d), 0);
      const clicks = sum(d => d.target);
      const prime = primeCents(clicks);
      clicksTotal += clicks;

      const COLS = ['US', 'UK', 'CA', 'AU', 'NZ', 'IE'];
      const row = (date, total, c, target) =>
        `${date} | ${String(total).padStart(6)} | ${String(c.US).padStart(4)} | `
        + COLS.slice(1).map(k => String(c[k]).padStart(3)).join(' | ') + ` | ${target}`;
      const totals = Object.fromEntries(COLS.map(k => [k, sum(d => d.byCountry[k])]));

      const out = `${name} — lien ${link.label} — semaine du ${frDate(week.from)} au ${frDate(week.to)}\n\n`
        + `jour       | visites |   US |  UK |  CA |  AU |  NZ |  IE | clics pays\n`
        + days.map(d => row(d.date, d.total, d.byCountry, d.target)).join('\n')
        + `\n${row('TOTAL     ', sum(d => d.total), totals, clicks)}`
        + `\n\nPrime de ce lien : ${clicks} clics × ${coefOf(clicks)} % `
        + `= ${retainedClicks(clicks)} retenus → ${dollars(prime)}`;
      await message.channel.send('```\n' + out.slice(0, 1900) + '\n```');
    }
    // Plusieurs liens (GAML + GMS pendant la migration) : clics additionnés,
    // puis un seul coefficient et une seule prime, comme dans la compta
    if (links.length > 1) {
      await message.channel.send(`💵 **${name} : ${clicksTotal} clics au total × ${coefOf(clicksTotal)} % `
        + `= ${retainedClicks(clicksTotal)} retenus → prime ${dollars(primeCents(clicksTotal))}** `
        + '_(prime calculée sur l\'addition des liens, c\'est celle de la compta)_');
    }
  } catch (err) {
    console.error('[!compta-verif] Erreur:', err);
    await message.reply(`❌ Erreur : \`${err.message}\``);
  }
});

// ── !onboarding-apercu [warmup] : affiche le message de bienvenue (ou de warmup) ici, sans rien créer
// ── !onboarding @VA [@Manager] : lance l'onboarding à la main (salon + message)
// ── !onboarding-diag @VA [@Manager] : explique ce qui bloque, sans rien créer
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || !message.guild) return;
  const text = message.content.trim();
  if (!/^!onboarding(-apercu)?/.test(text)) return;
  if (!isAdmin(message)) return message.reply({ content: '❌ Réservé aux admins.' });

  try {
    if (text.startsWith('!onboarding-apercu')) {
      const target = message.mentions.members.first() ?? message.member;
      await onboarding.refreshChannels(message.guild);
      const warmup = /\bwarmup\b/i.test(text);
      return await message.channel.send({
        content: warmup
          ? onboarding.buildWarmupMessage(target.id, message.member.id)
          : onboarding.buildMessage(message.guild, target, message.member),
        allowedMentions: { parse: [] }, // aperçu : personne n'est notifié
      });
    }
    if (text.startsWith('!onboarding-diag')) {
      const dIds = [...text.matchAll(/<@!?(\d+)>/g)].map(m => m[1]);
      const who = dIds[0] && message.mentions.members.get(dIds[0]);
      if (!who) return message.reply('Mentionne le VA, par exemple : `!onboarding-diag @James` (ajoute `@Manager` pour tester un manager précis)');
      const forced = dIds[1] ? message.mentions.members.get(dIds[1]) : null;
      return await message.reply({ content: await onboarding.diagnose(message.guild, who, forced), allowedMentions: { parse: [] } });
    }
    // !onboarding @VA [@Manager] : mentions dans l'ordre du message
    const ids = [...text.matchAll(/<@!?(\d+)>/g)].map(m => m[1]);
    const target = ids[0] && message.mentions.members.get(ids[0]);
    if (!target) return message.reply('Mentionne le VA (et son manager si ce n’est pas toi), par exemple : `!onboarding @James @Carl`');
    const manager = (ids[1] && message.mentions.members.get(ids[1])) || message.member;
    const { channel, created } = await onboarding.onboard(target, { manager });
    await message.reply(`✅ Message envoyé dans <#${channel.id}>${created ? ' (salon créé)' : ' (salon existant)'}.`);
  } catch (err) {
    console.error('[!onboarding] Erreur:', err);
    await message.reply(`❌ Erreur : \`${err.message}\``);
  }
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  const command = message.content.trim();
  if (!COMMANDS[command]) return;
  if (!isAdmin(message)) {
    return message.reply({ content: '❌ Réservé aux admins.' });
  }

  try {
    await message.reply('⏳ Génération du rapport...');
    const done = await COMMANDS[command](client, message);
    if (typeof done === 'string') await message.reply(done);
  } catch (err) {
    console.error(`[${command}] Erreur:`, err);
    await message.reply(`❌ Erreur : \`${err.message}\``);
  }
});

// ── Lancement ────────────────────────────────────────────────────────────────
client.login(process.env.DISCORD_TOKEN);
