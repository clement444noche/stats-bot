// =============================================
//   onboarding.js — Accueil automatique des nouveaux VAs
//   Quand un manager donne le rôle « VA Insta » à quelqu'un :
//   1. le bot crée son salon 1:1 « 🏁nom-JJ-MM » dans la catégorie
//      « Canaux 1:1 VA (<manager>) » (format géré par les pastilles)
//   2. il y poste le message de bienvenue : 3 étapes (lire les salons, créer
//      le compte en 4G en s'enregistrant l'écran, envoyer la vidéo ici)
//   3. dès que le VA envoie sa vidéo (ou un lien Drive…) dans ce salon, le bot
//      répond avec le programme de warmup 24-48 h et prévient le manager
// =============================================

const {
  ChannelType, AuditLogEvent, PermissionsBitField, OverwriteType,
} = require('discord.js');

const ROLE_NAME = process.env.ONBOARDING_ROLE_NAME || 'VA Insta';
const AGENCY = process.env.AGENCY_NAME || 'Aura Hub';
// « Canaux 1:1 VA (Carl) », « Canaux 1:1 (Hermes) », « Canaux 1:1 Nael »…
// (pas « Canaux 1:1 Manageur » ni les catégories Twitter)
const CATEGORY_PATTERN = /^canaux 1:1 (?!.*(twitter|manag))/i;
const managerOf = cat => cat.name.match(/\(([^)]*)\)/)?.[1]
  ?? cat.name.replace(/^canaux 1:1\s*(va\s*)?/i, '');
const FLAG = '🏁';
const TRIAL_DAYS = 7;

// Salons cités dans le message, dans l'ordre (clé = nom normalisé).
// Les salons « VA instagram » sont privés : le bot ne les voit pas forcément,
// donc on cite leur identifiant (lien cliquable même sans accès du bot).
// Surcharge possible : ONBOARDING_CHANNEL_IDS="sop:123,formation:456"
const GUIDE_IDS = {
  sop: '1499104802645344286',
  formation: '1499104297697411222',
  remuneration: '1543596717931368558',
  preuvedepaiement: '1541409219587215410',
  infosurgentes: '1498799395943088362',
};
for (const pair of (process.env.ONBOARDING_CHANNEL_IDS || '').split(',')) {
  const [k, id] = pair.split(':').map(x => x?.trim());
  if (k && /^\d+$/.test(id ?? '')) GUIDE_IDS[k] = id;
}

const GUIDE_CHANNELS = [
  { key: 'sop', label: 'sop', desc: 'le fonctionnement de l\'agence et les consignes à respecter' },
  { key: 'formation', label: 'formation', desc: 'la formation pour bien démarrer' },
  { key: 'remuneration', label: 'remuneration', desc: 'notre système de rémunération' },
  { key: 'preuvedepaiement', label: 'preuve-de-paiement', desc: 'les preuves de paiement des VAs' },
  { key: 'infosurgentes', label: 'infos-urgentes', desc: 'les annonces importantes, à surveiller régulièrement' },
];

const CEO_NAMES = ['nathan', 'clem'];

// « Mialitíana » → « mialitiana »
function normalize(name) {
  return String(name ?? '')
    .normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Nom de salon Discord : « Jean Paul ! » → « jean-paul »
function slug(name) {
  return String(name ?? '')
    .normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    || 'va';
}

// Partie « nom » d'un salon 1:1 (sans emojis ni date ni annotation)
function channelBase(name) {
  return name.replace(/^[^\p{L}\p{N}]*/u, '');
}

function trialEndLabel() {
  const d = new Date(Date.now() + TRIAL_DAYS * 86400000);
  const [day, month] = d.toLocaleDateString('fr-FR', {
    day: 'numeric', month: 'numeric', timeZone: 'Europe/Paris',
  }).split('/');
  return `${Number(day)}-${Number(month)}`;
}

// Salons cités : texte, annonces ou forum (un salon converti en annonces
// ne doit pas casser le lien)
const GUIDE_TYPES = new Set([
  ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildMedia,
]);

// Salon dont le nom (sans emojis) vaut la clé, sinon commence par elle
function findGuideChannel(guild, key) {
  const texts = guild.channels.cache.filter(c => GUIDE_TYPES.has(c.type));
  return texts.find(c => normalize(c.name) === key)
    ?? texts.find(c => normalize(c.name).startsWith(key))
    ?? null;
}

function findCeos(guild) {
  const ids = (process.env.CEO_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (ids.length) return ids.map(id => `<@${id}>`);
  return CEO_NAMES.map(n => {
    const m = guild.members.cache.find(mem =>
      !mem.user.bot && [mem.displayName, mem.user.username, mem.user.globalName]
        .some(x => normalize(x) === n));
    return m ? `<@${m.id}>` : `@${n[0].toUpperCase()}${n.slice(1)}`;
  });
}

// Qui a donné le rôle ? (journal d'audit, il faut la permission
// « Voir les logs du serveur »). L'entrée arrive parfois quelques secondes
// après l'événement : jusqu'à 4 essais. null si introuvable.
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function managerFromAudit(member, role) {
  for (let i = 0; i < 4; i++) {
    if (i) await sleep(2500);
    try {
      const logs = await member.guild.fetchAuditLogs({ type: AuditLogEvent.MemberRoleUpdate, limit: 25 });
      const entry = logs.entries.find(e =>
        e.target?.id === member.id
        && Date.now() - e.createdTimestamp < 10 * 60_000
        && e.changes.some(c => c.key === '$add' && c.new?.some(r => r.id === role.id)));
      if (entry) {
        // Rôle donné par un bot ou par le VA lui-même (accueil Discord) : inutilisable
        if (!entry.executor || entry.executor.bot || entry.executor.id === member.id) return null;
        return await member.guild.members.fetch(entry.executor.id).catch(() => null);
      }
    } catch (err) {
      console.warn('[Onboarding] Journal d\'audit illisible :', err.message);
      return null;
    }
  }
  return null;
}

// Plan B : qui a invité le VA ? (message d'InviteLogger dans #arrivées :
// « @VA just joined. They were invited by naeljordan34 … »)
async function managerFromInvite(member) {
  const ch = member.guild.channels.cache.find(c => c.isTextBased?.() && normalize(c.name) === 'arrivees');
  if (!ch) return null;
  const msgs = await ch.messages.fetch({ limit: 100 }).catch(() => null);
  const m = msgs?.find(x => x.content.includes(`<@${member.id}>`) && /invited by/i.test(x.content))
    ?? msgs?.find(x => x.embeds.some(e => `${e.description ?? ''}`.includes(member.id) && /invited by/i.test(e.description ?? '')));
  const text = m ? `${m.content} ${m.embeds.map(e => e.description ?? '').join(' ')}` : '';
  const inviter = text.match(/invited by\s+\**([^\s*]+)/i)?.[1];
  if (!inviter) return null;
  const key = normalize(inviter);
  return member.guild.members.cache.find(x => !x.user.bot
    && [x.user.username, x.displayName, x.user.globalName].some(n => normalize(n) === key)) ?? null;
}

async function findManager(member, role) {
  const fromAudit = await managerFromAudit(member, role);
  if (fromAudit && pickCategory(member.guild, fromAudit)) return { manager: fromAudit, via: 'journal d\'audit' };
  const fromInvite = await managerFromInvite(member).catch(() => null);
  if (fromInvite && pickCategory(member.guild, fromInvite)) return { manager: fromInvite, via: 'invitation' };
  return { manager: fromAudit ?? fromInvite ?? null, via: fromAudit ? 'journal d\'audit' : fromInvite ? 'invitation' : null };
}

// Catégorie du manager (« Canaux 1:1 VA (Carl) ») ; null si aucune
function pickCategory(guild, manager) {
  if (!manager) return null;
  // Pseudo du manager + son rôle « Manager VA Insta Carl » → « carl »
  const fromRoles = manager.roles.cache
    .map(r => r.name.match(/^manager va insta (.+)$/i)?.[1]).filter(Boolean);
  // Sans les « h » : « Nahel » et « Nael » désignent la même personne
  const loose = x => normalize(x).replace(/h/g, '');
  const names = [manager.displayName, manager.user.username, manager.user.globalName, ...fromRoles]
    .map(loose).filter(n => n.length >= 3);
  return guild.channels.cache.find(c => {
    if (c.type !== ChannelType.GuildCategory || !CATEGORY_PATTERN.test(c.name)) return false;
    const n = loose(managerOf(c));
    return n.length >= 3 && names.some(x => x.includes(n) || n.includes(x));
  }) ?? null;
}

// Prévient les managers quand l'onboarding échoue (#chat-commun-manager,
// sinon le salon compta du bot)
async function alertManagers(guild, text) {
  const targets = [
    guild.channels.cache.find(c => c.type === ChannelType.GuildText && normalize(c.name) === 'chatcommunmanager'),
    process.env.COMPTA_CHANNEL_ID && guild.channels.cache.get(process.env.COMPTA_CHANNEL_ID),
  ].filter(Boolean);
  for (const ch of targets) {
    try { await ch.send({ content: text, allowedMentions: { parse: [] } }); return; } catch (err) {
      console.warn(`[Onboarding] Alerte impossible dans #${ch.name} :`, err.message);
    }
  }
  console.error('[Onboarding] Alerte non envoyée :', text);
}

// Permissions qui manquent au bot pour créer un salon dans la catégorie
function missingPerms(category) {
  const F = PermissionsBitField.Flags;
  const perms = category.permissionsFor(category.guild.members.me);
  const need = { ViewChannel: 'Voir les salons', ManageChannels: 'Gérer les salons', ManageRoles: 'Gérer les permissions', SendMessages: 'Envoyer des messages' };
  return Object.entries(need).filter(([k]) => !perms?.has(F[k])).map(([, v]) => v);
}

// Salon 1:1 déjà existant pour ce VA (nom ou accès perso)
function findExistingChannel(guild, member) {
  const name = slug(member.displayName);
  return guild.channels.cache.find(c => {
    if (c.type !== ChannelType.GuildText || !c.parent || !CATEGORY_PATTERN.test(c.parent.name)) return false;
    if (c.permissionOverwrites.cache.has(member.id)) return true;
    // Même nom mais ancien VA parti (🚪) ou salon réservé à quelqu'un d'autre
    if (c.name.includes('🚪')) return false;
    if (c.permissionOverwrites.cache.some(o => o.type === OverwriteType.Member && o.id !== member.id
      && o.id !== guild.members.me.id)) return false;
    const base = channelBase(c.name);
    return base === name || base.startsWith(`${name}-`);
  }) ?? null;
}

function buildMessage(guild, member, manager) {
  const [ceo1, ceo2] = findCeos(guild);
  const guides = GUIDE_CHANNELS.map(g => {
    const id = GUIDE_IDS[g.key] ?? findGuideChannel(guild, g.key)?.id;
    if (!id) console.warn(`[Onboarding] Salon « ${g.label} » introuvable (${guild.channels.cache.size} salons en cache)`);
    return `• ${id ? `<#${id}>` : `#${g.label}`} — ${g.desc}`;
  });

  // Jamais de « je » : le VA pourrait croire que le bot est son manager
  const mgr = manager ? `<@${manager.id}>` : 'ton manager';
  const managerLine = manager
    ? `👤 Ton manager est ${mgr}. Il est là pour t'accompagner afin que tu puisses bien performer et progresser au sein de l'agence.`
    : '👤 Ton manager va te rejoindre ici très vite. Il est là pour t\'accompagner afin que tu puisses bien performer et progresser au sein de l\'agence.';

  return [
    `Hey <@${member.id}> 👋`,
    '',
    `Bienvenue chez **${AGENCY}** ! 🤝`,
    '',
    managerLine,
    `${ceo1} et ${ceo2} sont les CEO de l'agence.`,
    '',
    `🎯 **${STEPS_MARK}**`,
    '',
    '**1️⃣ Lis ces salons, dans l\'ordre :**',
    ...guides,
    '',
    '**2️⃣ Crée ton compte Instagram en 4G** 📱',
    '• Coupe le **Wi-Fi** : la création se fait uniquement en 4G/5G, sans VPN',
    '• **Lance l\'enregistrement d\'écran AVANT d\'ouvrir Instagram** et arrête-le seulement une fois le compte créé',
    '• Au début de la vidéo, ouvre le centre de contrôle pour qu\'on voie que le Wi-Fi est coupé',
    '• Ton @ : pars du prénom du modèle en le modifiant un peu (pour Lola : loly, lola, loli, lolxy…), puis ajoute quelques lettres après. Exemple : **lolix.hetp**',
    '• **Ne mets pas de photo de profil** : on te l\'enverra plus tard',
    '',
    '**3️⃣ Envoie la vidéo ici** 🎥',
    'Dépose l\'enregistrement d\'écran dans ce salon (trop lourd pour Discord ? envoie un lien Google Drive).',
    'Dès que ta vidéo est reçue, tu recevras ici ton **programme de warmup** pour les 24 à 48 h suivantes.',
    '',
    `❓ **Bloqué sur une étape ?** Écris-le ici, ${mgr} te répondra 💪`,
    '',
    'Bonne intégration ! 🔥',
  ].join('\n');
}

// Crée (ou retrouve) le salon 1:1 et y poste le message
// Recharge la liste des salons depuis Discord (le cache peut être incomplet)
async function refreshChannels(guild) {
  await guild.channels.fetch().catch(err => console.warn('[Onboarding] Salons non rechargés :', err.message));
}

async function onboard(member, { manager = undefined } = {}) {
  const guild = member.guild;
  await refreshChannels(guild);
  const role = guild.roles.cache.find(r => r.name === ROLE_NAME);
  let via = 'commande';
  if (manager === undefined) ({ manager, via } = role ? await findManager(member, role) : { manager: null, via: null });

  let channel = findExistingChannel(guild, member);
  let created = false;

  if (!channel) {
    const category = pickCategory(guild, manager);
    if (!category) {
      const who = manager ? `**${manager.displayName}** (trouvé via ${via}) n'a pas de catégorie « Canaux 1:1 » à son nom`
        : "le bot n'a pas trouvé qui a donné le rôle (ni dans le journal d'audit, ni dans #arrivées)";
      await alertManagers(guild, `⚠️ Rôle « ${ROLE_NAME} » donné à <@${member.id}>, mais ${who}. `
        + `Un admin peut lancer \`!onboarding @${member.displayName} @Manager\` pour créer son salon et envoyer le message.`);
      throw new Error(manager ? `pas de catégorie 1:1 pour ${manager.displayName}` : 'manager introuvable');
    }

    // Sans permissionOverwrites, Discord synchronise le salon avec la
    // catégorie (mêmes accès managers/CEO) ; il est ajouté en bas
    const missing = missingPerms(category);
    if (missing.length) {
      await alertManagers(guild, `⚠️ Rôle « ${ROLE_NAME} » donné à <@${member.id}>, mais le bot n'a pas ces droits dans « ${category.name} » : `
        + `**${missing.join(', ')}**. Ajoute le rôle Track Clics à la catégorie avec ces permissions, puis lance \`!onboarding @${member.displayName} @Manager\`.`);
      throw new Error(`droits manquants dans ${category.name} : ${missing.join(', ')}`);
    }

    const reason = `Onboarding de ${member.user.tag} (rôle ${ROLE_NAME})`;
    channel = await guild.channels.create({
      name: `${FLAG}${slug(member.displayName)}-${trialEndLabel()}`,
      type: ChannelType.GuildText,
      parent: category.id,
      reason,
    });
    created = true;

  }

  // Accès du VA (aussi pour un salon déjà créé mais resté sans lui) :
  // uniquement des permissions que le bot possède lui-même (Discord refuse
  // qu'un bot accorde une permission qu'il n'a pas)
  if (!channel.permissionOverwrites.cache.has(member.id)) {
    const F = PermissionsBitField.Flags;
    const botPerms = guild.members.me.permissions;
    const wanted = [F.ViewChannel, F.SendMessages, F.ReadMessageHistory, F.EmbedLinks, F.AttachFiles, F.AddReactions];
    const allow = Object.fromEntries(wanted.filter(p => botPerms.has(p))
      .map(p => [Object.keys(F).find(k => F[k] === p), true]));
    await channel.permissionOverwrites.create(member.id, allow,
      { reason: `Onboarding de ${member.user.tag} (rôle ${ROLE_NAME})`, type: OverwriteType.Member });
  }

  await channel.send({
    content: buildMessage(guild, member, manager),
    allowedMentions: { parse: ['users'] },
  });
  return { channel, created, manager, via };
}

// ── Étape suivante : la vidéo de création du compte ─────────────────────────
const WARMUP_MARK = 'Programme de warmup';
// Présent uniquement dans le nouveau message d'accueil (les anciens VAs qui
// postent un reel ne doivent pas recevoir le warmup)
const STEPS_MARK = 'Tes 3 étapes pour démarrer';

function buildWarmupMessage(vaId, managerId) {
  const mgr = managerId ? `<@${managerId}>` : 'ton manager';
  return [
    `🎥 Vidéo bien reçue <@${vaId}>, merci ! ${mgr} va la vérifier.`,
    '',
    `🔥 **${WARMUP_MARK} de ton compte : 24 à 48 h**`,
    'Le but : qu\'Instagram voie ton compte comme celui d\'une vraie personne et comprenne qu\'il s\'intéresse aux **créatrices de contenu**. '
      + 'Pendant tout le warmup : **4G uniquement, jamais de Wi-Fi ni de VPN**.',
    '',
    '**📅 Chaque jour du warmup**',
    '• Fais **3 à 5 sessions de 5 à 15 min**, réparties dans la journée',
    '• Utilise Instagram normalement : scroll le fil et les reels, regarde des stories',
    '• Interagis avec des créatrices de contenu : regarde leurs vidéos **jusqu\'à la fin**, c\'est ce qui montre à Instagram ce qui t\'intéresse',
    '• Like leurs reels, mais comme un humain : quelques likes par session, jamais à la chaîne',
    '',
    '**👥 Abonnements : 5 maximum** sur tout le warmup',
    '',
    `**🖼️ Photo de profil : ne la mets pas maintenant.** Pendant ton warmup, on prépare ton drive (photo de profil et contenu). Tu la mettras quand ${mgr} te l'aura envoyé.`,
    '',
    '**❌ À éviter**',
    '• Le Wi-Fi ou un VPN, même quelques minutes',
    '• Trop de likes ou d\'abonnements',
    '• Poster, envoyer des DM ou mettre un lien dans ta bio avant le feu vert de ton manager',
    '',
    `✅ **Au bout de 24 h / 48 h**, préviens ${mgr} ici avec le @ de ton compte : il le valide, t'envoie ton drive et ton lien, et tu commences à poster.`,
  ].join('\n');
}

// Vidéo jointe, ou lien vers une vidéo hébergée (fichier trop lourd)
const VIDEO_EXT = /\.(mp4|mov|m4v|webm|3gp|mkv|avi)$/i;
const VIDEO_HOSTS = /(drive\.google\.com|streamable\.com|dropbox\.com|wetransfer\.com|we\.tl|youtu\.?be|vimeo\.com|icloud\.com|imgur\.com|mega\.nz)/i;
function hasVideo(message) {
  return message.attachments.some(a => a.contentType?.startsWith('video/') || VIDEO_EXT.test(a.name ?? ''))
    || VIDEO_HOSTS.test(message.content);
}

// Salons 1:1 où le warmup a déjà été envoyé (évite de relire l'historique)
const warmupDone = new Set();

async function maybeSendWarmup(message) {
  const { channel, author } = message;
  if (author.bot || !message.guild || warmupDone.has(channel.id)) return;
  if (!channel.parent || !CATEGORY_PATTERN.test(channel.parent.name)) return;
  if (!hasVideo(message)) return;

  // Le message d'accueil du bot doit s'adresser à l'auteur de la vidéo
  const history = await channel.messages.fetch({ limit: 100 });
  const mine = history.filter(m => m.author.id === message.client.user.id);
  if (mine.some(m => m.content.includes(WARMUP_MARK))) { warmupDone.add(channel.id); return; }
  const welcome = mine.find(m => m.content.startsWith(`Hey <@${author.id}>`) && m.content.includes(STEPS_MARK));
  if (!welcome) return;

  const managerId = welcome.content.match(/Ton manager est <@!?(\d+)>/)?.[1] ?? null;
  warmupDone.add(channel.id);
  await channel.send({
    content: buildWarmupMessage(author.id, managerId),
    allowedMentions: { users: [author.id, ...(managerId ? [managerId] : [])] },
  });
  console.log(`[Onboarding] Warmup envoyé dans #${channel.name} (${author.tag})`);
}

// !onboarding-diag @VA [@Manager] : ce que le bot voit, sans rien créer
async function diagnose(guild, member, forcedManager) {
  await refreshChannels(guild);
  const role = guild.roles.cache.find(r => r.name === ROLE_NAME);
  const lines = [`🔎 **Diagnostic onboarding de ${member.displayName}**`];
  lines.push(role ? `• Rôle « ${ROLE_NAME} » : ${member.roles.cache.has(role.id) ? 'oui' : '**non**'}` : `• ❌ Rôle « ${ROLE_NAME} » introuvable sur le serveur`);
  const audit = role ? await managerFromAudit(member, role) : null;
  lines.push(`• Journal d'audit (10 dernières min) : ${audit ? audit.displayName : 'rien d\'utilisable'}`);
  const invite = await managerFromInvite(member).catch(() => null);
  lines.push(`• Invitation (#arrivées) : ${invite ? invite.displayName : 'rien'}`);
  const manager = forcedManager ?? audit ?? invite;
  const cats = guild.channels.cache.filter(c => c.type === ChannelType.GuildCategory && CATEGORY_PATTERN.test(c.name));
  lines.push(`• Catégories 1:1 reconnues : ${cats.map(c => `« ${c.name} »`).join(', ') || '**aucune**'}`);
  const cat = manager ? pickCategory(guild, manager) : null;
  lines.push(`• Manager retenu : ${manager ? manager.displayName : '**aucun**'} → catégorie : ${cat ? `« ${cat.name} »` : '**aucune**'}`);
  if (cat) {
    const miss = missingPerms(cat);
    lines.push(`• Droits du bot dans cette catégorie : ${miss.length ? `**il manque ${miss.join(', ')}**` : 'OK'}`);
  }
  const existing = findExistingChannel(guild, member);
  lines.push(`• Salon existant : ${existing ? `<#${existing.id}>` : 'aucun (il sera créé)'}`);
  return lines.join('\n');
}

// Évite un double envoi si Discord émet deux événements rapprochés
const inProgress = new Set();

function register(client) {
  client.on('messageCreate', message => {
    maybeSendWarmup(message).catch(err => console.error('[Onboarding] Erreur warmup :', err));
  });

  client.on('guildMemberUpdate', async (oldMember, newMember) => {
    const role = newMember.guild.roles.cache.find(r => r.name === ROLE_NAME);
    if (!role) return;
    if (oldMember.roles.cache.has(role.id) || !newMember.roles.cache.has(role.id)) return;
    if (inProgress.has(newMember.id)) return;

    inProgress.add(newMember.id);
    try {
      const { channel, created, manager, via } = await onboard(newMember);
      console.log(`[Onboarding] ${newMember.user.tag} → #${channel.name}`
        + `${created ? ' (créé)' : ' (existant)'}, manager : ${manager?.displayName ?? 'inconnu'} (${via})`);
    } catch (err) {
      console.error(`[Onboarding] Erreur pour ${newMember.user.tag} :`, err);
      // Les cas prévus ont déjà leur alerte ; les autres (Discord refuse…) aussi
      if (!/^(pas de catégorie|manager introuvable|droits manquants)/.test(err.message)) {
        await alertManagers(newMember.guild, `⚠️ Onboarding de <@${newMember.id}> en échec : \`${err.message}\`. `
          + `Un admin peut relancer avec \`!onboarding @${newMember.displayName} @Manager\`.`);
      }
    } finally {
      setTimeout(() => inProgress.delete(newMember.id), 30_000);
    }
  });
}

module.exports = {
  register, onboard, diagnose, buildMessage, buildWarmupMessage, refreshChannels, hasVideo, ROLE_NAME,
};
