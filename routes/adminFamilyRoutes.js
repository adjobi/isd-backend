// Espace ISD : familles à accompagner et relance par l'équipe.
// Monté sous /api/admin/families, derrière auth + adminOnly (routes/adminRoutes.js).
// - nooffer : inscrites depuis 3 à 90 jours, aucune offre publiée ;
// - closed : aucune offre ouverte, dernière offre fermée sans prestataire choisi il y a 2 à 60 jours.
// Aucune coordonnée ni description d'offre renvoyée.
const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const User = require("../models/User");
const Offer = require("../models/Offer");
const UserActivity = require("../models/UserActivity");
const AdminLog = require("../models/AdminLog");
const Notification = require("../models/Notification");
const { requireRight } = require("../middleware/admin");
const { pageOf, PAGE_SIZE } = require("../utils/paging");

const DAY_MS = 24 * 3600 * 1000;
const NOOFFER_DAYS = { min: 3, max: 90 };
const CLOSED_DAYS = { min: 2, max: 60 };
const NUDGE_GAP_MS = 7 * DAY_MS; // une relance de l'équipe par famille et par semaine
const SITUATIONS = ["all", "nooffer", "closed"];
const ago = (now, days) => new Date(now - days * DAY_MS);
const daysSince = (now, d) => Math.floor((now - new Date(d)) / DAY_MS);

const base = () => ({ role: "family", bannedAt: null, banPending: { $ne: true }, deletion: null, deletedAt: null, isAdmin: { $ne: true }, teamOnly: { $ne: true } });
const noOfferWindow = (now) => ({ $lt: ago(now, NOOFFER_DAYS.min), $gte: ago(now, NOOFFER_DAYS.max) });
const closedWindow = (now) => ({ $lt: ago(now, CLOSED_DAYS.min), $gte: ago(now, CLOSED_DAYS.max) });

// Dernière offre de chaque famille, pour celles dont la dernière offre est fermée sans prestataire
// choisi dans la fenêtre et qui n'ont aucune offre ouverte. → Map(familyId → infos de l'offre)
async function closedFamilies(now) {
  const rows = await Offer.aggregate([
    { $sort: { createdAt: -1 } },
    { $group: {
      _id: "$family",
      open: { $sum: { $cond: [{ $eq: ["$status", "open"] }, 1, 0] } },
      last: { $first: {
        _id: "$_id", status: "$status", acceptedProvider: "$acceptedProvider", closedAt: "$updatedAt", serviceType: "$serviceType",
        applications: { $size: { $ifNull: ["$applications", []] } }, invitations: { $size: { $ifNull: ["$invitations", []] } },
      } },
    } },
    { $match: { open: 0, "last.status": "closed", "last.acceptedProvider": null, "last.closedAt": closedWindow(now) } },
  ]);
  return new Map((rows || []).filter((r) => r._id).map((r) => [String(r._id), r.last]));
}

// Filtres utilisateurs par situation (closedIds : familles « offre fermée » ; withOffer : familles ayant publié).
function situationFilter(situation, now, closedIds, withOffer) {
  const nooffer = { createdAt: noOfferWindow(now), _id: { $nin: withOffer } };
  const closed = { _id: { $in: closedIds } };
  const s = situation === "nooffer" ? nooffer : situation === "closed" ? closed : { $or: [nooffer, closed] };
  return { $and: [base(), s] };
}

async function context(now) {
  const [closed, withOffer] = await Promise.all([closedFamilies(now), Offer.distinct("family")]);
  const closedIds = [...closed.keys()].map((id) => new mongoose.Types.ObjectId(id));
  return { closed, closedIds, withOffer: withOffer || [] };
}

const TEXTS = {
  nooffer: "Message de l'équipe ISD : publiez votre offre en 2 minutes. Les nounous et répétiteurs de votre ville sont prévenus aussitôt et vous recevez leurs candidatures dans l'app. Besoin d'aide ? Écrivez-nous depuis « Aide et contact ».",
  closed: "Message de l'équipe ISD : vous n'avez pas encore trouvé la bonne personne ? Republiez votre offre : l'équipe ISD peut aussi vous proposer des profils. Besoin d'aide ? Écrivez-nous depuis « Aide et contact ».",
};

const serverError = (res, err) => {
  console.error("admin families", err);
  return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
};

async function recentlyNudged(now) {
  const ids = (await AdminLog.distinct("details.userId", { action: "family_nudged", createdAt: { $gt: new Date(now - NUDGE_GAP_MS) } })) || [];
  return ids.filter((id) => mongoose.isValidObjectId(id)).map((id) => new mongoose.Types.ObjectId(String(id)));
}

async function todayCounts(now = new Date()) {
  const [ctx, nudged] = await Promise.all([context(now), recentlyNudged(now)]);
  const f = situationFilter("all", now, ctx.closedIds, ctx.withOffer);
  return { familiesToHelp: await User.countDocuments(nudged.length ? { $and: [f, { _id: { $nin: nudged } }] } : f) };
}

// ================================
// LISTE
// ================================
router.get("/onboarding", async (req, res) => {
  try {
    const now = new Date();
    const situation = SITUATIONS.includes(req.query.situation) ? req.query.situation : "all";
    const page = pageOf(req);
    const ctx = await context(now);
    const [counts, rows] = await Promise.all([
      Promise.all(SITUATIONS.map(async (s) => [s, await User.countDocuments(situationFilter(s, now, ctx.closedIds, ctx.withOffer))])).then(Object.fromEntries),
      User.find(situationFilter(situation, now, ctx.closedIds, ctx.withOffer)).select("firstName lastName city commune createdAt")
        .sort({ createdAt: -1 }).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE + 1).lean(),
    ]);
    const list = (rows || []).slice(0, PAGE_SIZE);
    const ids = list.map((u) => u._id);
    const [activity, logs] = await Promise.all([
      ids.length ? UserActivity.aggregate([{ $match: { user: { $in: ids } } }, { $group: { _id: "$user", day: { $max: "$day" } } }]) : [],
      ids.length ? AdminLog.find({ action: "family_nudged", "details.userId": { $in: ids.map(String) } }).sort({ createdAt: -1 }).select("details createdAt").lean() : [],
    ]);
    const lastDay = new Map((activity || []).map((a) => [String(a._id), a.day]));
    const lastNudge = new Map();
    for (const l of logs || []) if (!lastNudge.has(String(l.details?.userId))) lastNudge.set(String(l.details?.userId), l.createdAt);
    const items = list.map((u) => {
      const off = ctx.closed.get(String(u._id));
      const at = lastNudge.get(String(u._id)) || null;
      return {
        _id: u._id, name: `${u.firstName || ""} ${u.lastName || ""}`.trim() || "Sans nom", commune: u.commune || "", city: u.city || "",
        createdAt: u.createdAt, ageDays: daysSince(now, u.createdAt), lastActiveDay: lastDay.get(String(u._id)) || null,
        situation: off ? "closed" : "nooffer",
        lastOffer: off ? { serviceType: off.serviceType, closedDays: daysSince(now, off.closedAt), applications: off.applications, invitations: off.invitations } : null,
        nudgedAt: at, canNudge: !at || now - new Date(at) >= NUDGE_GAP_MS,
      };
    });
    return res.json({ situation, counts, items, page, hasMore: (rows || []).length > PAGE_SIZE, days: { nooffer: NOOFFER_DAYS, closed: CLOSED_DAYS } });
  } catch (err) {
    return serverError(res, err);
  }
});

// ================================
// RELANCE (Administrateur, Modération)
// ================================
// Situation actuelle d'une famille (null : plus rien à relancer).
async function situationOf(u, now) {
  const offers = await Offer.find({ family: u._id }).sort({ createdAt: -1 }).limit(20).select("status acceptedProvider updatedAt").lean();
  if (!offers?.length) {
    const t = new Date(u.createdAt);
    return t < ago(now, NOOFFER_DAYS.min) && t >= ago(now, NOOFFER_DAYS.max) ? "nooffer" : null;
  }
  if (offers.some((o) => o.status === "open")) return null;
  const last = offers[0];
  const w = closedWindow(now);
  const at = new Date(last.updatedAt);
  return last.status === "closed" && !last.acceptedProvider && at < w.$lt && at >= w.$gte ? "closed" : null;
}

router.post("/:userId/nudge", requireRight("followUp"), async (req, res) => {
  try {
    const id = req.params.userId;
    if (!mongoose.isValidObjectId(id)) return res.status(404).json({ message: "Compte introuvable" });
    const now = new Date();
    const u = await User.findById(id).select("role bannedAt banPending isAdmin teamOnly createdAt").lean();
    if (!u) return res.status(404).json({ message: "Compte introuvable" });
    if (u.role !== "family" || u.bannedAt || u.banPending || u.isAdmin || u.teamOnly) return res.status(409).json({ message: "Ce compte n'est pas une famille active." });
    const situation = await situationOf(u, now);
    if (!situation) return res.status(409).json({ message: "Cette famille n'est plus à accompagner (offre publiée ou mise en relation en cours)." });
    const recent = await AdminLog.findOne({ action: "family_nudged", "details.userId": String(id), createdAt: { $gt: new Date(now - NUDGE_GAP_MS) } }).select("createdAt").lean();
    if (recent) return res.status(429).json({ message: "Cette famille a déjà été relancée il y a moins de 7 jours." });
    try {
      await Notification.create({
        userId: id, type: "system_alert", title: situation === "closed" ? "Trouvez la bonne personne avec ISD" : "Publiez votre offre sur ISD",
        message: TEXTS[situation], metadata: { kind: "family_nudge", situation },
      });
    } catch (err) {
      console.error("relance famille (notification)", err.message);
      return res.status(500).json({ message: "Notification non envoyée. Réessayez." });
    }
    try {
      await AdminLog.create({ admin: req.user.id, action: "family_nudged", ip: req.ip || "", details: { userId: String(id), situation } });
    } catch (err) {
      console.error("journal admin family_nudged", err.message);
    }
    return res.json({ message: "Relance envoyée à la famille.", nudgedAt: now, situation });
  } catch (err) {
    return serverError(res, err);
  }
});

module.exports = router;
module.exports.todayCounts = todayCounts;
module.exports.situationFilter = situationFilter;
module.exports.TEXTS = TEXTS;
