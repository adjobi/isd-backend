// Suppression de compte à la demande de son titulaire (stores, loi 2013-450) :
// 1. demande (mot de passe) : compte désactivé, offres ouvertes fermées, délai de rétractation de 14 jours ;
// 2. annulation possible pendant le délai : tout est rétabli ;
// 3. à l'échéance, le planificateur ANONYMISE le compte (jamais de suppression du document) :
//    - effacé : nom, coordonnées, mot de passe, double authentification, photo, profil, contacts de
//      confiance, jeton de notification, notifications, préférences et événements du calendrier,
//      activité, dossiers d'identité, demandes d'aide, notes de l'équipe ;
//      texte des offres sans facture réglée ; candidatures en cours retirées ; discussions ouvertes fermées ;
//      factures non réglées annulées (aucune coordonnée n'a été échangée) ;
//    - conservé sans nom : factures et engagements (comptabilité), journal de l'équipe, avis publiés,
//      messages échangés (auteur « Compte supprimé ») ; liste d'interdiction d'un compte banni.
// Bloquants (la demande est refusée, ou l'anonymisation attend) : mission non terminée, salaire
// contesté non réglé, paiement en cours de vérification.
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const mongoose = require("mongoose");
const User = require("../models/User");
const Offer = require("../models/Offer");
const Invoice = require("../models/Invoice");
const Contract = require("../models/Contract");
const SalaryPayment = require("../models/SalaryPayment");
const { ChatSession } = require("../models/Chat");
const Notification = require("../models/Notification");
const AdminLog = require("../models/AdminLog");
const { stateOf } = require("./engagement");
const sanctions = require("./sanctions");

const DAY_MS = 24 * 3600 * 1000;
const DELAY_DAYS = 14;
const REMIND_DAYS = 2;
const REASON_MAX = 300;
const DELETED_NAME = "Compte supprimé";
const DISPUTE_DAYS = 120;
const BLOCKER_LABELS = {
  mission: "Une mission est en cours (ou en préavis) : elle doit être terminée avant la suppression.",
  salary: "Un salaire contesté n'est pas réglé : contactez le support ISD.",
  payment: "Un paiement est en cours de vérification par l'équipe ISD.",
};
// Collections effacées à l'anonymisation : [modèle, champ du compte].
const ERASED = [
  ["Notification", "userId"], ["CalendarPreference", "userId"], ["PersonalEvent", "userId"], ["UserActivity", "user"],
  ["IdentityCheck", "user"], ["SupportRequest", "user"], ["TeamNote", "user"],
];

// Modèles chargés ici (le planificateur peut tourner avant les routes qui les déclarent).
["CalendarPreference", "PersonalEvent", "UserActivity", "IdentityCheck", "SupportRequest", "TeamNote"].forEach((m) => require(`../models/${m}`));
const model = (name) => mongoose.model(name);
const partyOf = (id) => ({ $or: [{ family: id }, { provider: id }] });
const plusDays = (d, n) => new Date(new Date(d).getTime() + n * DAY_MS);

// Ce qui empêche la suppression, en clés (mission, salary, payment).
async function blockersOf(userId, now = new Date()) {
  const id = new mongoose.Types.ObjectId(String(userId));
  const [contracts, invoices] = await Promise.all([
    Contract.find(partyOf(id)).select("endedAt acceptedAt").lean(),
    Invoice.find({ ...partyOf(id), $or: [{ status: "submitted" }, { "gateway.status": "PENDING" }] }).select("_id").limit(1).lean(),
  ]);
  const out = [];
  const list = contracts || [];
  if (list.some((c) => stateOf(c, now) !== "ended")) out.push("mission");
  if (list.length) {
    const ids = list.map((c) => c._id);
    const disputed = await SalaryPayment.find({ contractId: { $in: ids }, status: "disputed", disputedAt: { $gte: new Date(now - DISPUTE_DAYS * DAY_MS) } }).select("contractId dueDate").lean();
    if (disputed?.length) {
      const received = await SalaryPayment.find({ contractId: { $in: ids }, status: "received" }).select("contractId dueDate").lean();
      const settled = new Set((received || []).map((p) => `${p.contractId}|${p.dueDate}`));
      if (disputed.some((p) => !settled.has(`${p.contractId}|${p.dueDate}`))) out.push("salary");
    }
  }
  if (invoices?.length) out.push("payment");
  return out;
}
const blockerMessages = (keys) => keys.map((k) => ({ key: k, message: BLOCKER_LABELS[k] }));

// Vue de la demande pour son titulaire.
const publicDeletion = (d) => (d?.requestedAt ? {
  requestedAt: d.requestedAt, effectiveAt: d.effectiveAt, suspended: !!d.suspendedAt,
} : null);

function notifyUser(userId, title, message, kind) {
  return Notification.create({ userId, type: "system_alert", title, message, metadata: { kind } }).catch((err) => console.error("suppression (notification)", err.message));
}

const dayLabel = (d) => new Date(d).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", timeZone: "Africa/Abidjan" });

// Demande : { status, body }.
async function request(userId, { password, reason } = {}, now = new Date()) {
  const user = await User.findById(userId).select("password role isAdmin teamOnly bannedAt deletedAt deletion");
  if (!user || user.deletedAt) return { status: 404, body: { message: "Compte introuvable" } };
  if (user.isAdmin || user.teamOnly) return { status: 403, body: { message: "Un compte de l'équipe ISD se ferme par un administrateur, pas depuis l'app." } };
  if (user.deletion?.requestedAt) return { status: 409, body: { message: "La suppression de votre compte est déjà programmée.", deletion: publicDeletion(user.deletion) } };
  if (typeof password !== "string" || !password) return { status: 400, body: { message: "Saisissez votre mot de passe pour confirmer.", errors: { password: "Mot de passe requis." } } };
  if (reason !== undefined && reason !== null && typeof reason !== "string") return { status: 400, body: { message: "Motif invalide.", errors: { reason: "Motif invalide." } } };
  const why = String(reason || "").trim();
  if (why.length > REASON_MAX) return { status: 400, body: { message: `Motif trop long (${REASON_MAX} caractères au plus).`, errors: { reason: "Motif trop long." } } };
  if (!(await bcrypt.compare(password, user.password || ""))) return { status: 400, body: { message: "Mot de passe incorrect.", errors: { password: "Mot de passe incorrect." } } };
  const blockers = await blockersOf(user._id, now);
  if (blockers.length) return { status: 409, body: { code: "deletion_blocked", message: BLOCKER_LABELS[blockers[0]], blockers: blockerMessages(blockers) } };

  const open = user.role === "family" ? await Offer.find({ family: user._id, status: "open" }).select("_id").lean() : [];
  const effectiveAt = plusDays(now, DELAY_DAYS);
  const deletion = { requestedAt: now, effectiveAt, reason: why, pausedOffers: (open || []).map((o) => o._id) };
  const done = await User.findOneAndUpdate({ _id: user._id, deletedAt: null, "deletion.requestedAt": { $exists: false } }, { $set: { deletion } }, { new: true }).select("deletion").lean();
  if (!done) return { status: 409, body: { message: "La suppression de votre compte est déjà programmée." } };
  if (deletion.pausedOffers.length) await Offer.updateMany({ _id: { $in: deletion.pausedOffers }, status: "open" }, { $set: { status: "closed" } });
  sanctions.invalidate(user._id);
  await notifyUser(user._id, "Suppression de votre compte programmée",
    `Votre compte sera supprimé le ${dayLabel(effectiveAt)}. D'ici là, il est désactivé et vous pouvez annuler depuis l'app.`, "account_deletion_requested");
  return { status: 200, body: { message: "Suppression programmée.", deletion: publicDeletion(done.deletion) } };
}

// Annulation par le titulaire : offres rouvertes (celles fermées par la demande, encore sans accord).
async function cancel(userId) {
  const user = await User.findOneAndUpdate({ _id: userId, deletedAt: null, "deletion.requestedAt": { $exists: true } }, { $unset: { deletion: 1 } }, { new: false }).select("deletion").lean();
  if (!user) return { status: 404, body: { message: "Aucune suppression programmée." } };
  const paused = user.deletion?.pausedOffers || [];
  if (paused.length) await Offer.updateMany({ _id: { $in: paused }, status: "closed", acceptedProvider: null }, { $set: { status: "open" } });
  sanctions.invalidate(userId);
  await notifyUser(userId, "Suppression annulée", "Votre compte est rétabli : vos offres et votre profil sont de nouveau visibles.", "account_deletion_cancelled");
  return { status: 200, body: { message: "Suppression annulée : votre compte est rétabli.", deletion: null } };
}

async function audit(admin, action, details) {
  try {
    await AdminLog.create({ admin: admin || null, action, details });
  } catch (err) {
    console.error("journal", action, err.message);
  }
}

// Anonymisation (planificateur). Renvoie "done", "blocked" ou "skipped".
async function anonymize(userId, { io = null, now = new Date() } = {}) {
  const user = await User.findById(userId).select("role bannedAt deletedAt deletion").lean();
  if (!user || user.deletedAt || !user.deletion?.requestedAt || user.deletion.suspendedAt) return "skipped";
  if (new Date(user.deletion.effectiveAt) > now) return "skipped";
  const blockers = await blockersOf(user._id, now);
  if (blockers.length) {
    if (!user.deletion.blockedAt) await User.updateOne({ _id: user._id }, { $set: { "deletion.blockedAt": now, "deletion.blockers": blockers } });
    return "blocked";
  }
  const id = user._id;

  // Offres de la famille : fermées ; texte effacé sauf si une facture réglée (ou offerte) en dépend.
  if (user.role === "family") {
    const invoiced = new Set(((await Invoice.find({ family: id, status: { $in: ["paid", "waived"] } }).select("offerId").lean()) || []).map((i) => String(i.offerId)));
    const offers = (await Offer.find({ family: id }).select("_id").lean()) || [];
    await Offer.updateMany({ family: id, status: "open" }, { $set: { status: "closed" } });
    const free = offers.filter((o) => !invoiced.has(String(o._id))).map((o) => o._id);
    if (free.length) await Offer.updateMany({ _id: { $in: free } }, { $set: { description: "Offre supprimée." } });
  } else {
    // Candidatures en cours du prestataire : retirées.
    await Offer.updateMany({ applications: { $elemMatch: { provider: id, status: "pending" } } },
      { $set: { "applications.$[a].status": "withdrawn", "applications.$[a].stage": "withdrawn" } },
      { arrayFilters: [{ "a.provider": id, "a.status": "pending" }] });
  }

  // Discussions ouvertes : fermées, l'autre partie est prévenue dans la discussion.
  const chat = require("./chat");
  const sessions = (await ChatSession.find({ $or: [{ familyId: id }, { providerId: id }], status: { $in: ["discussion", "active", "agreement_reached", "invoice_sent"] } })) || [];
  for (const s of sessions) {
    try {
      await chat.closeSession(io, s, { reason: "account_deleted", by: "system", text: "Ce compte a été supprimé : la discussion est fermée." });
    } catch (err) {
      console.error("suppression (discussion)", err.message);
    }
  }

  // Factures non réglées : annulées (aucune coordonnée échangée) ; l'autre partie est prévenue.
  const unpaid = (await Invoice.find({ ...partyOf(id), status: { $in: ["pending", "rejected"] }, "gateway.status": { $ne: "PENDING" } }).select("family provider offerId amount").lean()) || [];
  for (const inv of unpaid) {
    const gesture = { kind: "cancelled", reason: "Compte supprimé par son titulaire", by: id, at: now, originalAmount: inv.amount };
    const ok = await Invoice.findOneAndUpdate({ _id: inv._id, status: { $in: ["pending", "rejected"] } }, { $set: { status: "cancelled", gesture } }).lean();
    const other = String(inv.family) === String(id) ? inv.provider : inv.family;
    if (ok && other) await chat.notify(other, "Mise en relation annulée", "L'autre personne a supprimé son compte : cette mise en relation et sa facture sont annulées.", inv.offerId, null, "booking_cancelled");
  }

  // Engagements conservés (comptabilité) : nom de ce compte retiré.
  const side = user.role === "family" ? "family" : "provider";
  await Contract.updateMany({ [side]: id }, { $set: { [`terms.${side}.firstName`]: DELETED_NAME, [`terms.${side}.lastName`]: "" }, $unset: { [`terms.${side}.commune`]: 1 } });

  for (const [name, field] of ERASED) await model(name).deleteMany({ [field]: id });

  const keepBan = !!user.bannedAt;
  const set = {
    firstName: DELETED_NAME, lastName: "", email: `supprime-${id}@supprime.isd`, phone: "supprimé",
    password: await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10),
    photo: "", photoPublic: false, photoStatus: "ok", bio: "", values: [], skills: [], subjects: [], pricingAmount: null,
    trustContacts: [], pushToken: null, city: "", commune: "", twoFactorEnabled: false, isProfileCompleted: false,
    availability: "away", lastLogin: null, deletedAt: now, "deletion.blockedAt": null, "deletion.blockers": [],
  };
  const unset = { twoFactor: 1, photoPrevious: 1, photoUpdatedAt: 1, trustContactsConsentAt: 1, trustContactsConsentVersion: 1, trustContactsUpdatedAt: 1, "deletion.pausedOffers": 1 };
  if (!keepBan) { set.identityHashes = []; set.fraudLog = []; }
  await User.updateOne({ _id: id }, { $set: set, $unset: unset });
  sanctions.invalidate(id);
  try { io?.in(`user:${id}`).disconnectSockets(true); } catch (err) { console.error("suppression (socket)", err.message); }
  await audit(null, "account_anonymized", { userId: String(id), role: user.role, requestedAt: user.deletion.requestedAt, banned: keepBan });
  return "done";
}

// Planificateur : rappel 2 jours avant, puis anonymisation des demandes échues.
async function runDue(now = new Date(), { io = null } = {}) {
  const stats = { reminded: 0, anonymized: 0, blocked: 0 };
  const soon = await User.find({ deletedAt: null, "deletion.requestedAt": { $exists: true }, "deletion.suspendedAt": null, "deletion.remindedAt": null,
    "deletion.effectiveAt": { $gt: now, $lte: plusDays(now, REMIND_DAYS) } }).select("deletion").limit(200).lean();
  for (const u of soon || []) {
    const r = await User.updateOne({ _id: u._id, "deletion.remindedAt": null }, { $set: { "deletion.remindedAt": now } });
    if (r?.modifiedCount === 0) continue;
    await notifyUser(u._id, "Suppression de votre compte bientôt",
      `Votre compte sera supprimé le ${dayLabel(u.deletion.effectiveAt)}. Pour le garder, ouvrez l'app et annulez la suppression.`, "account_deletion_reminder");
    stats.reminded += 1;
  }
  const due = await User.find({ deletedAt: null, "deletion.requestedAt": { $exists: true }, "deletion.suspendedAt": null, "deletion.effectiveAt": { $lte: now } })
    .select("_id").limit(50).lean();
  for (const u of due || []) {
    try {
      const r = await module.exports.anonymize(u._id, { io, now });
      if (r === "done") stats.anonymized += 1;
      if (r === "blocked") stats.blocked += 1;
    } catch (err) {
      console.error("anonymisation d'un compte :", err?.name || "erreur", err?.code || "");
    }
  }
  return stats;
}

module.exports = {
  request, cancel, anonymize, runDue, blockersOf, blockerMessages, publicDeletion, audit,
  DELAY_DAYS, REMIND_DAYS, DELETED_NAME, BLOCKER_LABELS, ERASED,
};
