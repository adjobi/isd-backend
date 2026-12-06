// Anti-fraude : compteur unifié des tentatives de partage de coordonnées (chat, profil, offre,
// candidature, photo) et échelle de sanctions.
//   toutes les 3 tentatives → sanction suivante :
//     niveaux 1 et 2 : compte restreint 72 h (restrictedUntil) ;
//     niveau 3 et plus : restreint sans fin (banPending) + signalement « ban_review » : l'équipe ISD
//     confirme le bannissement (ou lève la restriction) dans l'Espace ISD.
//   Restreint : connexion, consultation et paiement permis ; écriture refusée (middleware/restriction.js).
//   Banni (bannedAt) : connexion et jetons refusés (middleware/authMiddleware.js).
// Le signal historique « contact_strikes » (tous les 5 refus) est conservé.
const mongoose = require("mongoose");
const User = require("../models/User");
const Report = require("../models/Report");
const Notification = require("../models/Notification");
const { maskContacts, containsChatContact } = require("../validators/contact");

const ATTEMPTS_PER_SANCTION = 3;
const RESTRICT_MS = 72 * 60 * 60 * 1000;
const BAN_LEVEL = 3;
const STRIKE_ALERT = 5;
const LOG_MAX = 50;
const EXCERPT_MAX = 160;

const ALERT = "⚠️ Coordonnées masquées. Partager un numéro, un email ou un réseau social avant le paiement de la facture ISD est interdit. Les tentatives de fraude sont sévèrement punies : vous risquez d'être banni de l'application.";
const ALERT_REFUSED = "⚠️ Contenu refusé. Partager un numéro, un email ou un réseau social avant le paiement de la facture ISD est interdit. Les tentatives de fraude sont sévèrement punies : vous risquez d'être banni de l'application.";
// Chaîne suspecte dans le chat sans numéro reconstitué : chiffres masqués, alerte, rien compté.
const ALERT_CHAIN = "⚠️ Par sécurité, les chiffres qui suivent un début de numéro sont masqués. Partager un numéro avant le paiement de la facture ISD est interdit et sévèrement puni.";
const BANNED_MESSAGE = "Ce compte a été fermé pour non-respect des règles d'ISD.";
const SOURCE_LABELS = {
  chat: "message dans une discussion",
  application: "message de candidature",
  offer: "texte d'une offre",
  profile: "profil",
  register: "inscription",
  photo: "photo de profil",
  booking: "demande de réservation",
  review: "avis public",
  contract: "précisions de fin de mission",
  replacement: "demande de remplacement",
};

// ---------- Champs soumis à la règle (décision ISD du 29/11/2026) ----------
// Tout texte saisi par un utilisateur et lu par un AUTRE utilisateur (ou public) passe par la même
// règle : numéro masqué (ou refus si un déguisement subsiste), email / lien / réseau / pseudo
// refusé, une tentative comptée par requête, l'alerte et l'échelle de sanctions ci-dessous.
//   profil (prénom, nom, ville, commune, présentation, compétences, valeurs, matières, photo),
//   inscription (refus seulement : pas encore de compte à sanctionner), offre (tous ses textes),
//   candidature (message), chat, réservation (description, ville), avis (refus : texte public),
//   précisions de fin de mission, raison d'un remplacement.
// EXEMPTÉS (vus seulement par l'équipe ISD) : demandes au support, pièce d'identité et selfie,
// identifiant de transaction Mobile Money, textes de l'Espace ISD, mesures d'audience (/visit).
// Les autres routes d'écriture ne prennent aucun texte libre (refus, retrait, annulation, dates…).

const formatDate = (d) => new Intl.DateTimeFormat("fr-FR", { dateStyle: "long", timeStyle: "short", timeZone: "Africa/Abidjan" }).format(new Date(d));

// Extrait conservé pour l'équipe : coordonnées masquées ; si un déguisement subsiste,
// chiffres et @ masqués aussi. Jamais de coordonnée en clair dans l'historique.
function safeExcerpt(text) {
  let s = maskContacts(String(text || "").replace(/\s+/g, " ").trim());
  // Coordonnée non masquable (email, lien, réseau, pseudo) ou identifiant collé à un numéro :
  // chaque mot suspect est remplacé.
  if (containsChatContact(s) || s.includes("•••")) {
    s = s.replace(/\S+/g, (w) => (/[@_.\d\p{Nd}]/u.test(w) || containsChatContact(w) ? "•••" : w));
    if (containsChatContact(s)) s = s.replace(/[\p{L}\p{N}]/gu, "•");
  }
  // Numéro réparti entre plusieurs champs ou fragments (« 0709 | 1025 | 24 ») : une fois les
  // fragments réunis, assez de chiffres pour former un numéro → tous les chiffres masqués.
  if ((s.match(/\p{Nd}/gu) || []).length >= 8) s = s.replace(/\p{Nd}/gu, "•");
  return s.length > EXCERPT_MAX ? `${s.slice(0, EXCERPT_MAX - 1)}…` : s;
}

// ---------- État de sanction (cache court : une lecture en base toutes les 30 s par compte) ----------
const CACHE_MS = 30 * 1000;
const CACHE_MAX = 10000;
const cache = new Map();

// Lecture en base ; sans connexion (tests unitaires sans base), aucune sanction connue.
// Compte introuvable ou anonymisé : { deleted: true }, mis en cache comme le reste (30 s).
async function loadStatus(userId) {
  if (mongoose.connection.readyState !== 1) return null;
  const u = await User.findById(userId).select("bannedAt banPending restrictedUntil deletedAt deletion.requestedAt").lean();
  if (!u || u.deletedAt) return { deleted: true }; // compte anonymisé (services/accountDeletion.js)
  // Suppression programmée : compte désactivé (écritures refusées, middleware/restriction.js).
  return { bannedAt: u.bannedAt, banPending: u.banPending, restrictedUntil: u.restrictedUntil, deletionPending: !!u.deletion?.requestedAt };
}

async function getStatus(userId) {
  const id = String(userId || "");
  if (!id) return null;
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  let value = null;
  try {
    value = await module.exports.loadStatus(id);
  } catch (err) {
    console.error("état de sanction", err.message);
    return hit ? hit.value : null; // panne de base : jamais bloquer pour ça
  }
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(id, { value: value || null, at: Date.now() });
  return value || null;
}
const DELETED_MESSAGE = "Ce compte n'existe plus : reconnectez-vous.";
const invalidate = (userId) => cache.delete(String(userId || ""));
const clearCache = () => cache.clear();

// Restriction en cours, ou null.
function restrictionOf(u, now = new Date()) {
  if (!u || u.bannedAt) return null;
  if (u.banPending) {
    return {
      active: true, until: null, banPending: true,
      message: "Votre compte est restreint suite à des tentatives de partage de coordonnées, en attente d'une décision de l'équipe ISD.",
    };
  }
  if (u.restrictedUntil && new Date(u.restrictedUntil) > now) {
    return {
      active: true, until: new Date(u.restrictedUntil), banPending: false,
      message: `Votre compte est restreint jusqu'au ${formatDate(u.restrictedUntil)} suite à des tentatives de partage de coordonnées.`,
    };
  }
  return null;
}

// Champs exposés à l'utilisateur lui-même (GET /auth/me, connexion).
function publicSanction(u, now = new Date()) {
  return {
    fraudAttempts: u?.fraudAttempts || 0,
    sanctionLevel: u?.sanctionLevel || 0,
    restrictedUntil: u?.restrictedUntil || null,
    banPending: !!u?.banPending,
    restriction: restrictionOf(u, now),
  };
}

function sanctionFor(level, until) {
  if (level >= BAN_LEVEL) {
    return { level, type: "ban_pending", until: null, message: "Votre compte est restreint jusqu'à la décision de l'équipe ISD, qui peut le fermer définitivement." };
  }
  return {
    level, type: "restricted", until,
    message: `Votre compte est restreint pendant 72 h (jusqu'au ${formatDate(until)}) : vous pouvez consulter l'application et payer une facture, mais plus écrire, candidater ni publier.`,
  };
}

// refused : le contenu n'a pas été enregistré (« Contenu refusé ») ; sinon il l'a été, masqué.
function warningFor(attempts, sanction, refused = false) {
  const alert = refused ? ALERT_REFUSED : ALERT;
  if (sanction) return `${alert} ${sanction.message}`;
  const n = ((Math.max(attempts || 1, 1) - 1) % ATTEMPTS_PER_SANCTION) + 1;
  return `${alert} Avertissement ${n}/${ATTEMPTS_PER_SANCTION}`;
}

async function notifyUser(userId, title, message) {
  try {
    await Notification.create({ userId, type: "system_alert", title, message, metadata: { kind: "fraud_attempt" } });
  } catch (err) {
    console.error("notification anti-fraude", err.message);
  }
}

// Compte UNE tentative (appeler une seule fois par requête). Ne fait jamais échouer l'action en cours.
// Renvoie { attempts, contactStrikes, sanction, warning } ou null.
async function recordAttempt(userId, { source, fields = [], excerpt = "", refused = false } = {}, now = new Date()) {
  if (!userId) return null;
  try {
    const entry = { source, at: now, fields: fields.map(String), excerpt: safeExcerpt(excerpt) };
    const user = await User.findByIdAndUpdate(
      userId,
      { $inc: { fraudAttempts: 1, contactStrikes: 1 }, $push: { fraudLog: { $each: [entry], $slice: -LOG_MAX } } },
      { new: true },
    ).select("+contactStrikes fraudAttempts sanctionLevel restrictedUntil banPending bannedAt role").lean();
    if (!user) return null;
    const attempts = user.fraudAttempts || 0;
    const strikes = user.contactStrikes || 0;

    if (strikes > 0 && strikes % STRIKE_ALERT === 0) {
      await Report.create({
        kind: "contact_strikes", against: userId, byRole: "system", reason: "contact_strikes", strikes,
        comment: `${strikes} tentatives de partage de coordonnées (dernière : ${SOURCE_LABELS[source] || source}).`,
      }).catch((err) => console.error("signalement contact_strikes", err.message));
    }

    let sanction = null;
    if (attempts > 0 && attempts % ATTEMPTS_PER_SANCTION === 0) {
      const level = attempts / ATTEMPTS_PER_SANCTION;
      if (level > (user.sanctionLevel || 0)) {
        const until = level >= BAN_LEVEL ? null : new Date(now.getTime() + RESTRICT_MS);
        const set = level >= BAN_LEVEL ? { sanctionLevel: level, banPending: true, restrictedUntil: null } : { sanctionLevel: level, restrictedUntil: until };
        // Conditionnel : deux requêtes simultanées n'appliquent la sanction qu'une fois.
        const r = await User.updateOne({ _id: userId, sanctionLevel: { $lt: level } }, { $set: set });
        if (!r || r.modifiedCount !== 0) {
          sanction = sanctionFor(level, until);
          if (level >= BAN_LEVEL) {
            await Report.create({
              kind: "ban_review", against: userId, byRole: "system", reason: "ban_review", strikes: attempts,
              comment: `${attempts} tentatives de partage de coordonnées (dernière : ${SOURCE_LABELS[source] || source}). Compte restreint : confirmez le bannissement ou levez la restriction.`,
            }).catch((err) => console.error("signalement ban_review", err.message));
          }
        }
      }
    }
    invalidate(userId);
    const warning = warningFor(attempts, sanction, refused);
    await notifyUser(userId, sanction ? "Compte restreint" : refused ? "Contenu refusé" : "Coordonnées masquées", warning);
    return { attempts, contactStrikes: strikes, sanction, warning };
  } catch (err) {
    console.error("compteur anti-fraude", err.message);
    return null;
  }
}

// Objet `moderation` des réponses.
function moderationPayload(result, { masked = false, refused = false, fields = [] } = {}) {
  return {
    masked, refused, fields,
    warning: warningFor(result?.attempts || 1, result?.sanction || null, refused),
    attempts: result?.attempts ?? null,
    sanction: result?.sanction || null,
  };
}

// Après validation d'une requête : `contact` = { masked, refused, excerpts } (validators/profile.js).
// Compte une tentative s'il y a lieu et renvoie l'objet `moderation`, ou null.
// `errors` (erreurs de validation de la requête) : si la requête est refusée pour une autre raison
// qu'un refus de coordonnées (ex. tarif invalide), rien n'est enregistré → rien n'est compté.
async function moderate(userId, contact, source, errors = null) {
  if (!contact || (!contact.masked.length && !contact.refused.length)) return null;
  if (errors && Object.keys(errors).length > 0 && !contact.refused.length) return null;
  const fields = [...new Set([...contact.masked, ...contact.refused])];
  const refused = contact.refused.length > 0;
  const result = await recordAttempt(userId, { source, fields, excerpt: contact.excerpts.join(" | "), refused });
  return moderationPayload(result, { masked: contact.masked.length > 0, refused: contact.refused.length > 0, fields });
}

module.exports = {
  moderate,
  ALERT, ALERT_REFUSED, ALERT_CHAIN, BANNED_MESSAGE, SOURCE_LABELS, ATTEMPTS_PER_SANCTION, RESTRICT_MS, BAN_LEVEL, STRIKE_ALERT, LOG_MAX,
  recordAttempt, moderationPayload, restrictionOf, publicSanction, sanctionFor, warningFor, safeExcerpt, formatDate,
  loadStatus, getStatus, invalidate, clearCache, DELETED_MESSAGE,
};
