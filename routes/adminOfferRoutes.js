// Espace ISD : offres et discussions en attente (mises en relation à sauver).
// Monté sous /api/admin/offers, derrière auth + adminOnly (routes/adminRoutes.js).
// - nocandidate : offres publiques ouvertes sans aucune candidature depuis NOCANDIDATE_DAYS jours ;
// - unanswered : candidatures reçues sans réponse de la famille depuis UNANSWERED_DAYS jours ;
// - stalled : discussions avant accord (mission, salaire, date de début) sans message depuis
//   STALLED_DAYS jours (au-delà de STALLED_MAX_DAYS : considérées abandonnées, hors de la file).
// L'assistante relance déjà automatiquement (services/assistantScheduler.js) : ici, l'équipe voit
// l'ensemble et peut relancer à la main (texte fixe, aucun montant ni contenu de discussion).
// Aucune coordonnée renvoyée : noms et identifiants seulement.
const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const Offer = require("../models/Offer");
const AdminLog = require("../models/AdminLog");
const { ChatSession } = require("../models/Chat");
const chat = require("../services/chat");
const assistant = require("../services/assistant");
const { stageOf } = require("../services/applications");
const { requireRight } = require("../middleware/admin");
const { partiesOf } = require("./adminMissionRoutes");
const matching = require("../services/matching");
const Notification = require("../models/Notification");
const UserActivity = require("../models/UserActivity");
const { pageOf, paged, cut } = require("../utils/paging");
const Invoice = require("../models/Invoice");
const User = require("../models/User");
const offerModeration = require("../services/offerModeration");

const DAY_MS = 24 * 3600 * 1000;
const NOCANDIDATE_DAYS = 3;
const UNANSWERED_DAYS = 3;
const STALLED_DAYS = 5;
const STALLED_MAX_DAYS = 60;
const REMIND_GAP_MS = 72 * 3600 * 1000; // une relance de l'équipe par personne et par offre
const TEAM_INVITES_PER_DAY = 3; // invitations de l'équipe reçues par un même prestataire sur 24 h
const VIEWS = ["nocandidate", "unanswered", "stalled", "removed"];
const ago = (now, days) => new Date(now.getTime() - days * DAY_MS);
const daysSince = (now, d) => (d ? Math.floor((now - new Date(d)) / DAY_MS) : null);
const idOf = (v) => (v?._id ? String(v._id) : v ? String(v) : null);

// Candidature en attente de la famille (ni « Discuter » ni « Refuser »).
const appliedMatch = (before) => ({ status: "pending", stage: "applied", appliedAt: { $lt: before } });
const waitingApps = (offer, before) => (offer.applications || [])
  .filter((a) => stageOf(a) === "applied" && a.appliedAt && new Date(a.appliedAt) < before);

const FILTERS = {
  nocandidate: (now) => ({ status: "open", targetProvider: null, "applications.0": { $exists: false }, createdAt: { $lt: ago(now, NOCANDIDATE_DAYS) } }),
  unanswered: (now) => ({ status: "open", applications: { $elemMatch: appliedMatch(ago(now, UNANSWERED_DAYS)) } }),
  // Avant la date de début : la facture (et ses relances) prend le relais ensuite.
  removed: () => ({ "moderation.removedAt": { $ne: null } }),
  stalled: (now) => ({
    status: { $in: ["discussion", "active"] }, startDate: null, isPaid: false,
    $or: [
      { lastMessageAt: { $lt: ago(now, STALLED_DAYS), $gte: ago(now, STALLED_MAX_DAYS) } },
      { lastMessageAt: null, createdAt: { $lt: ago(now, STALLED_DAYS), $gte: ago(now, STALLED_MAX_DAYS) } },
    ],
  }),
};

const audit = async (req, action, details) => {
  try {
    await AdminLog.create({ admin: req.user.id, action, ip: req.ip || "", details });
  } catch (err) {
    console.error("journal admin", action, err.message);
  }
};

const serverError = (res, err) => {
  console.error("admin offers", err);
  return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
};

// Dernière relance de l'équipe par (offre, personne relancée).
async function lastReminders(offerIds) {
  if (!offerIds.length) return () => null;
  const logs = await AdminLog.find({ action: "offer_reminded", "details.offerId": { $in: offerIds.map(String) } })
    .sort({ createdAt: -1 }).select("details createdAt").lean();
  const map = new Map();
  for (const l of logs || []) {
    const key = `${l.details?.offerId}|${l.details?.userId}`;
    if (!map.has(key)) map.set(key, l.createdAt);
  }
  return (offerId, userId) => (userId ? map.get(`${offerId}|${idOf(userId)}`) || null : null);
}
// Relance possible : aucune relance de l'équipe depuis REMIND_GAP_MS.
const remindable = (at, now) => !at || now - new Date(at) >= REMIND_GAP_MS;

// Situation d'une discussion (étape, qui doit agir), comme l'assistante.
function situationOf(session, offer) {
  const app = (offer?.applications || []).find((a) => idOf(a.provider) === idOf(session.providerId)) || null;
  return assistant.situation({ session, app, invoice: null, contract: null });
}

async function todayCounts(now = new Date()) {
  const [unanswered, stalled] = await Promise.all([
    Offer.countDocuments(FILTERS.unanswered(now)),
    ChatSession.countDocuments(FILTERS.stalled(now)),
  ]);
  return { offersUnanswered: unanswered, offersStalled: stalled };
}

async function counts(now) {
  const [nocandidate, unanswered, stalled, removed] = await Promise.all([
    Offer.countDocuments(FILTERS.nocandidate(now)),
    Offer.countDocuments(FILTERS.unanswered(now)),
    ChatSession.countDocuments(FILTERS.stalled(now)),
    Offer.countDocuments(FILTERS.removed()),
  ]);
  return { nocandidate, unanswered, stalled, removed };
}

const offerInfo = (o, now) => ({
  offerId: o._id, serviceType: o.serviceType, duration: o.duration, city: o.city || null,
  createdAt: o.createdAt || null, ageDays: daysSince(now, o.createdAt),
});

// ================================
// LISTE
// ================================
router.get("/", async (req, res) => {
  try {
    const now = new Date();
    const view = VIEWS.includes(req.query.view) ? req.query.view : "unanswered";
    const page = pageOf(req);
    const base = { view, counts: await counts(now), page, days: { nocandidate: NOCANDIDATE_DAYS, unanswered: UNANSWERED_DAYS, stalled: STALLED_DAYS, stalledMax: STALLED_MAX_DAYS } };

    if (view === "stalled") {
      const { items: sessions, hasMore } = cut(await paged(ChatSession.find(FILTERS.stalled(now))
        .select("offerId familyId providerId status startDate startDateProposal isPaid lastMessageAt createdAt updatedAt")
        .sort({ lastMessageAt: 1, createdAt: 1 }), page).lean());
      const offerIds = [...new Set(sessions.map((s) => String(s.offerId)))];
      const offers = offerIds.length ? await Offer.find({ _id: { $in: offerIds } }).select("serviceType duration city createdAt applications").lean() : [];
      const offerOf = new Map(offers.map((o) => [String(o._id), o]));
      const party = await partiesOf(sessions.map((s) => ({ family: s.familyId, provider: s.providerId })));
      const reminded = await lastReminders(offerIds);
      const items = sessions.filter((s) => offerOf.has(String(s.offerId))).map((s) => {
        const o = offerOf.get(String(s.offerId));
        const sit = situationOf(s, o);
        const since = s.lastMessageAt || s.createdAt;
        const at = { family: reminded(s.offerId, s.familyId), provider: reminded(s.offerId, s.providerId) };
        return {
          ...offerInfo(o, now), sessionId: s._id,
          family: party(s.familyId), provider: party(s.providerId),
          step: sit.step, actor: sit.actor, inactiveDays: daysSince(now, since),
          reminded: at, canRemind: { family: remindable(at.family, now), provider: remindable(at.provider, now) },
        };
      });
      return res.json({ ...base, items, hasMore });
    }

    if (view === "removed") {
      const { items: offers, hasMore } = cut(await paged(Offer.find(FILTERS.removed())
        .select("family serviceType duration city createdAt moderation").sort({ "moderation.removedAt": -1 }), page).lean());
      const party = await partiesOf(offers.map((o) => ({ family: o.family })));
      const authors = await User.find({ _id: { $in: [...new Set(offers.map((o) => idOf(o.moderation?.removedBy)).filter(Boolean))] } }).select("firstName lastName").lean();
      const authorOf = new Map((authors || []).map((u) => [String(u._id), `${u.firstName || ""} ${u.lastName || ""}`.trim() || "Équipe ISD"]));
      const items = offers.map((o) => ({
        ...offerInfo(o, now), family: party(o.family),
        removal: {
          at: o.moderation.removedAt, reason: o.moderation.reason, reasonLabel: offerModeration.REASONS[o.moderation.reason] || offerModeration.REASONS.other,
          note: o.moderation.note || "", by: authorOf.get(idOf(o.moderation.removedBy)) || "Équipe ISD",
        },
      }));
      return res.json({ ...base, items, hasMore, reasons: offerModeration.REASONS });
    }

    const sort = { createdAt: 1 };
    const { items: offers, hasMore } = cut(await paged(Offer.find(FILTERS[view](now))
      .select("family serviceType duration city createdAt applications invitations").sort(sort), page).lean());
    const before = ago(now, UNANSWERED_DAYS);
    const waiting = new Map(offers.map((o) => [String(o._id), view === "unanswered" ? waitingApps(o, before) : []]));
    const party = await partiesOf(offers.flatMap((o) => [{ family: o.family }, ...waiting.get(String(o._id)).map((a) => ({ provider: a.provider }))]));
    const reminded = await lastReminders(offers.map((o) => o._id));
    const items = offers.map((o) => {
      const apps = waiting.get(String(o._id));
      const at = reminded(o._id, o.family);
      const oldest = apps.map((a) => new Date(a.appliedAt)).sort((a, b) => a - b)[0] || null;
      return {
        ...offerInfo(o, now), family: party(o.family),
        invited: (o.invitations || []).length,
        invitedByTeam: (o.invitations || []).filter((i) => i.by === "team").length,
        waiting: view === "unanswered" ? { count: apps.length, oldestDays: daysSince(now, oldest), providers: apps.slice(0, 3).map((a) => party(a.provider)) } : null,
        reminded: { family: at }, canRemind: { family: remindable(at, now) },
      };
    });
    return res.json({ ...base, items, hasMore, reasons: offerModeration.REASONS });
  } catch (err) {
    return serverError(res, err);
  }
});

// ================================
// RELANCE PAR L'ÉQUIPE (Administrateur, Modération)
// ================================
// Corps : { to: "family" | "provider", providerId? } ; providerId = discussion arrêtée.
const TEXTS = {
  nocandidate: ["Votre offre attend des candidats",
    "Message de l'équipe ISD : votre offre n'a pas encore reçu de candidature. Invitez des prestataires suggérés ou précisez votre offre. Besoin d'aide ? Écrivez-nous depuis la rubrique Aide."],
  unanswered: ["Des candidatures vous attendent",
    "Message de l'équipe ISD : des prestataires attendent votre réponse. Consultez leur profil, puis choisissez « Discuter » ou « Refuser »."],
  stalled: "Votre discussion attend une réponse",
};

router.post("/:offerId/remind", requireRight("followUp"), async (req, res) => {
  try {
    const { offerId } = req.params;
    const { to, providerId } = req.body || {};
    if (!mongoose.isValidObjectId(offerId)) return res.status(404).json({ message: "Offre introuvable" });
    if (!["family", "provider"].includes(to)) return res.status(400).json({ message: "Destinataire invalide.", errors: { to: "Choisissez la famille ou le prestataire." } });
    if (providerId != null && !mongoose.isValidObjectId(providerId)) return res.status(400).json({ message: "Prestataire invalide." });
    if (to === "provider" && !providerId) return res.status(400).json({ message: "Prestataire manquant." });
    const now = new Date();

    const offer = await Offer.findById(offerId).select("family status targetProvider applications").lean();
    if (!offer) return res.status(404).json({ message: "Offre introuvable" });

    let kind;
    let session = null;
    let sit = null;
    if (providerId) {
      session = await ChatSession.findOne({ offerId, providerId });
      if (!session || session.status === "closed" || session.startDate || session.isPaid) {
        return res.status(409).json({ message: "Cette discussion n'est plus en attente : rien à relancer." });
      }
      sit = situationOf(session, offer);
      kind = "stalled";
    } else {
      if (offer.status !== "open") return res.status(409).json({ message: "Cette offre est fermée : rien à relancer." });
      if (!(offer.applications || []).length && !offer.targetProvider) kind = "nocandidate";
      else if (waitingApps(offer, now).length) kind = "unanswered";
      else return res.status(409).json({ message: "Aucune candidature n'attend la réponse de la famille." });
    }

    const userId = to === "family" ? (session?.familyId || offer.family) : session.providerId;
    const recent = await AdminLog.findOne({
      action: "offer_reminded", "details.offerId": String(offerId), "details.userId": idOf(userId),
      createdAt: { $gt: new Date(now.getTime() - REMIND_GAP_MS) },
    }).select("createdAt").lean();
    if (recent) return res.status(429).json({ message: "Cette personne a déjà été relancée pour cette offre il y a moins de 72 h." });

    let title;
    let text;
    if (kind === "stalled") {
      title = TEXTS.stalled;
      text = `Message de l'équipe ISD : ${assistant.nextStep(sit, to)}`;
      try {
        const msg = await chat.systemMessage(session, text, { visibleTo: to, meta: { kind: "team_reminder", step: sit.step } });
        chat.emitMessage(req.app.get("io"), msg, session);
      } catch (err) {
        console.error("relance offre (chat)", err.message);
      }
    } else {
      [title, text] = TEXTS[kind];
    }
    await chat.notify(userId, title, text, String(offerId), session?._id || null, kind === "stalled" ? "chat_message" : "system_alert");

    try {
      await AdminLog.create({
        admin: req.user.id, action: "offer_reminded", ip: req.ip || "",
        details: { offerId: String(offerId), userId: idOf(userId), to, kind, step: sit?.step || null, providerId: providerId ? String(providerId) : null },
      });
    } catch (err) {
      console.error("journal admin offer_reminded", err.message);
    }
    return res.json({ message: to === "family" ? "Relance envoyée à la famille." : "Relance envoyée au prestataire.", remindedAt: now });
  } catch (err) {
    return serverError(res, err);
  }
});

// ================================
// PROPOSER DES PRESTATAIRES (lecture : toute l'équipe ; invitation : Administrateur, Modération)
// ================================
// Offre ouverte et publique (pas une proposition directe à un prestataire).
async function invitableOffer(req, res, lean = true) {
  if (!mongoose.isValidObjectId(req.params.offerId)) { res.status(404).json({ message: "Offre introuvable" }); return null; }
  const q = Offer.findById(req.params.offerId);
  const offer = lean ? await q.lean() : await q;
  if (!offer) { res.status(404).json({ message: "Offre introuvable" }); return null; }
  if (offer.status !== "open" || offer.targetProvider) { res.status(409).json({ message: "Cette offre n'est plus ouverte aux candidatures." }); return null; }
  return offer;
}
// Prestataires invités par l'équipe sur les dernières 24 h → nombre d'invitations.
async function teamInvitesToday(providerIds, now) {
  if (!providerIds.length) return new Map();
  const logs = await AdminLog.find({ action: "offer_invited", "details.providerId": { $in: providerIds.map(String) }, createdAt: { $gt: new Date(now - DAY_MS) } })
    .select("details").lean();
  const m = new Map();
  for (const l of logs || []) m.set(String(l.details?.providerId), (m.get(String(l.details?.providerId)) || 0) + 1);
  return m;
}
const invitesLeft = (offer) => Math.max(0, matching.INVITES_MAX - (offer.invitations || []).length);

router.get("/:offerId/suggestions", async (req, res) => {
  try {
    const offer = await invitableOffer(req, res);
    if (!offer) return undefined;
    const now = new Date();
    const list = await matching.teamSuggestions(offer);
    const ids = list.map((p) => p._id);
    const [activity, today] = await Promise.all([
      ids.length ? UserActivity.aggregate([{ $match: { user: { $in: ids } } }, { $group: { _id: "$user", day: { $max: "$day" } } }]) : [],
      teamInvitesToday(ids, now),
    ]);
    const lastDay = new Map((activity || []).map((a) => [String(a._id), a.day]));
    const left = invitesLeft(offer);
    const providers = list.map((p) => {
      const capped = (today.get(String(p._id)) || 0) >= TEAM_INVITES_PER_DAY;
      return { ...p, lastActiveDay: lastDay.get(String(p._id)) || null, dailyCapReached: capped, canInvite: !p.invitedBy && left > 0 && !capped };
    });
    return res.json({ offer: offerInfo(offer, now), providers, invitesLeft: left, max: matching.INVITES_MAX });
  } catch (err) {
    return serverError(res, err);
  }
});

router.post("/:offerId/invite/:providerId", requireRight("followUp"), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.providerId)) return res.status(404).json({ message: "Prestataire introuvable" });
    const offer = await invitableOffer(req, res, false);
    if (!offer) return undefined;
    const now = new Date();
    const providerId = req.params.providerId;
    if (((await teamInvitesToday([providerId], now)).get(String(providerId)) || 0) >= TEAM_INVITES_PER_DAY) {
      return res.status(429).json({ message: `Ce prestataire a déjà reçu ${TEAM_INVITES_PER_DAY} invitations de l'équipe en 24 h. Réessayez demain.` });
    }
    const refused = await matching.invite(offer, providerId, now, { by: "team", adminId: req.user.id });
    if (refused) return res.status(refused.status).json({ message: refused.message });
    try {
      await AdminLog.create({ admin: req.user.id, action: "offer_invited", ip: req.ip || "", details: { offerId: String(offer._id), providerId: String(providerId) } });
    } catch (err) {
      console.error("journal admin offer_invited", err.message);
    }
    // La famille est prévenue une fois par 24 h et par offre (texte fixe, aucun nom de prestataire).
    try {
      const already = await Notification.exists({ userId: offer.family, "metadata.kind": "offer_team_invites", "metadata.offerId": String(offer._id), createdAt: { $gt: new Date(now - DAY_MS) } });
      if (!already) {
        await Notification.create({
          userId: offer.family, type: "system_alert", title: "L'équipe ISD vous aide",
          message: "L'équipe ISD a invité des prestataires à postuler à votre offre. Vous serez prévenu·e dès qu'une candidature arrive.",
          metadata: { offerId: String(offer._id), kind: "offer_team_invites" },
        });
      }
    } catch (err) {
      console.error("notification famille (invitations de l'équipe)", err.message);
    }
    return res.status(201).json({ message: "Invitation envoyée au prestataire.", invitesLeft: invitesLeft(offer) });
  } catch (err) {
    return serverError(res, err);
  }
});

// ================================
// RETIRER UNE OFFRE / LA REMETTRE EN LIGNE (Administrateur, Modération)
// ================================
// Corps : { reason (clé de offerModeration.REASONS), note? (interne, jamais montrée à la famille) }.
router.post("/:offerId/remove", requireRight("moderation"), async (req, res) => {
  try {
    const { offerId } = req.params;
    if (!mongoose.isValidObjectId(offerId)) return res.status(404).json({ message: "Offre introuvable" });
    const reason = req.body?.reason;
    const note = req.body?.note === undefined || req.body?.note === null ? "" : req.body.note;
    const errors = {};
    if (typeof reason !== "string" || !offerModeration.REASONS[reason]) errors.reason = "Choisissez un motif.";
    if (typeof note !== "string" || note.trim().length > offerModeration.NOTE_MAX) errors.note = `Note trop longue (${offerModeration.NOTE_MAX} caractères au plus).`;
    if (Object.keys(errors).length) return res.status(400).json({ message: Object.values(errors)[0], errors });
    const offer = await Offer.findById(offerId);
    if (!offer) return res.status(404).json({ message: "Offre introuvable" });
    if (offerModeration.isRemoved(offer)) return res.status(409).json({ message: "Cette offre est déjà retirée." });
    if (offer.acceptedProvider || (offer.applications || []).some((a) => a.status === "accepted") || await Invoice.exists({ offerId: offer._id })) {
      return res.status(409).json({ message: "Cette offre a un accord conclu : la mise en relation se traite depuis Factures ou Missions, pas en retirant l'offre." });
    }
    if (offer.status !== "open") return res.status(409).json({ message: "Cette offre est déjà fermée par la famille." });
    const now = new Date();
    const io = req.app.get("io");
    const { closePending } = require("./offerRoutes");
    const sendNotices = closePending(offer, "L'équipe ISD a retiré cette offre.", io, { by: "system", closeReason: "offer_removed" });
    offer.status = "closed";
    offer.moderation = { removedAt: now, removedBy: req.user.id, reason, note: note.trim(), restoredAt: null, restoredBy: null };
    await offer.save();
    await sendNotices();
    const label = offerModeration.REASONS[reason];
    try {
      await Notification.create({
        userId: offer.family, type: "system_alert", title: "Votre offre a été retirée",
        message: `L'équipe ISD a retiré votre offre. Motif : ${label}. Vous pensez que c'est une erreur ? Écrivez-nous depuis la rubrique Aide.`,
        metadata: { kind: "offer_removed", offerId: String(offer._id) },
      });
    } catch (err) {
      console.error("retrait d'offre (notification)", err.message);
    }
    await audit(req, "offer_removed", { offerId: String(offer._id), userId: idOf(offer.family), reason, note: note.trim() });
    return res.json({ message: "Offre retirée : la famille et les candidats sont prévenus.", removal: { at: now, reason, reasonLabel: label } });
  } catch (err) {
    return serverError(res, err);
  }
});

router.post("/:offerId/restore", requireRight("moderation"), async (req, res) => {
  try {
    const { offerId } = req.params;
    if (!mongoose.isValidObjectId(offerId)) return res.status(404).json({ message: "Offre introuvable" });
    const now = new Date();
    const offer = await Offer.findOneAndUpdate({ _id: offerId, "moderation.removedAt": { $ne: null }, acceptedProvider: null },
      { $set: { status: "open", "moderation.removedAt": null, "moderation.restoredAt": now, "moderation.restoredBy": req.user.id } }, { new: true }).select("family").lean();
    if (!offer) return res.status(409).json({ message: "Cette offre n'est pas retirée (ou a été remise en ligne entre-temps)." });
    try {
      await Notification.create({
        userId: offer.family, type: "system_alert", title: "Votre offre est de nouveau en ligne",
        message: "L'équipe ISD a remis votre offre en ligne. Les prestataires peuvent de nouveau postuler.",
        metadata: { kind: "offer_restored", offerId: String(offerId) },
      });
    } catch (err) {
      console.error("remise en ligne (notification)", err.message);
    }
    await audit(req, "offer_restored", { offerId: String(offerId), userId: idOf(offer.family) });
    return res.json({ message: "Offre remise en ligne : la famille est prévenue." });
  } catch (err) {
    return serverError(res, err);
  }
});

module.exports = router;
module.exports.todayCounts = todayCounts;
module.exports.VIEWS = VIEWS;
module.exports.FILTERS = FILTERS;
