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
const { pageOf, paged, cut } = require("../utils/paging");

const DAY_MS = 24 * 3600 * 1000;
const NOCANDIDATE_DAYS = 3;
const UNANSWERED_DAYS = 3;
const STALLED_DAYS = 5;
const STALLED_MAX_DAYS = 60;
const REMIND_GAP_MS = 72 * 3600 * 1000; // une relance de l'équipe par personne et par offre
const VIEWS = ["nocandidate", "unanswered", "stalled"];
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
  stalled: (now) => ({
    status: { $in: ["discussion", "active"] }, startDate: null, isPaid: false,
    $or: [
      { lastMessageAt: { $lt: ago(now, STALLED_DAYS), $gte: ago(now, STALLED_MAX_DAYS) } },
      { lastMessageAt: null, createdAt: { $lt: ago(now, STALLED_DAYS), $gte: ago(now, STALLED_MAX_DAYS) } },
    ],
  }),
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
  const [nocandidate, unanswered, stalled] = await Promise.all([
    Offer.countDocuments(FILTERS.nocandidate(now)),
    Offer.countDocuments(FILTERS.unanswered(now)),
    ChatSession.countDocuments(FILTERS.stalled(now)),
  ]);
  return { nocandidate, unanswered, stalled };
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
        waiting: view === "unanswered" ? { count: apps.length, oldestDays: daysSince(now, oldest), providers: apps.slice(0, 3).map((a) => party(a.provider)) } : null,
        reminded: { family: at }, canRemind: { family: remindable(at, now) },
      };
    });
    return res.json({ ...base, items, hasMore });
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

module.exports = router;
module.exports.todayCounts = todayCounts;
module.exports.VIEWS = VIEWS;
module.exports.FILTERS = FILTERS;
