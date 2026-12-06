// Espace ISD : prestataires à accompagner (photo, identité, profil incomplet) et relance par l'équipe.
// Monté sous /api/admin/providers, derrière auth + adminOnly (routes/adminRoutes.js).
// La photo et l'identité vérifiée font remonter un prestataire dans les suggestions aux familles
// (services/matching.js) ; un profil complet rassure. Aucune coordonnée renvoyée.
const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const User = require("../models/User");
const IdentityCheck = require("../models/IdentityCheck");
const UserActivity = require("../models/UserActivity");
const AdminLog = require("../models/AdminLog");
const Notification = require("../models/Notification");
const { requireRight } = require("../middleware/admin");
const { pageOf, PAGE_SIZE } = require("../utils/paging");

const DAY_MS = 24 * 3600 * 1000;
const MIN_DAYS = 7; // inscrits depuis plus de 7 jours
const MAX_DAYS = 180; // au-delà : comptes considérés comme abandonnés
const BIO_MIN = 30;
const NUDGE_GAP_MS = 7 * DAY_MS; // une relance de l'équipe par prestataire et par semaine
const GAPS = ["all", "photo", "identity", "profile"];
const PROVIDER_ROLES = ["nanny", "tutor"];

const base = (now) => ({
  role: { $in: PROVIDER_ROLES }, bannedAt: null, banPending: { $ne: true }, deletion: null, deletedAt: null, isAdmin: { $ne: true }, teamOnly: { $ne: true },
  createdAt: { $lt: new Date(now - MIN_DAYS * DAY_MS), $gte: new Date(now - MAX_DAYS * DAY_MS) },
});
const PHOTO_GAP = { $or: [{ photo: "" }, { photo: null }] };
const identityGap = (pending) => ({ isVerified: { $ne: true }, _id: { $nin: pending } });
const PROFILE_GAP = { $or: [
  { pricingAmount: null }, { commune: "" }, { commune: null },
  { $expr: { $lt: [{ $strLenCP: { $ifNull: ["$bio", ""] } }, BIO_MIN] } },
  { role: "tutor", subjects: { $size: 0 } },
] };
function gapFilter(gap, now, pending) {
  const g = gap === "photo" ? PHOTO_GAP : gap === "identity" ? identityGap(pending) : gap === "profile" ? PROFILE_GAP
    : { $or: [PHOTO_GAP, identityGap(pending), PROFILE_GAP] };
  return { $and: [base(now), g] };
}
// Pièces d'identité en attente de l'équipe : ce n'est pas au prestataire d'agir.
const pendingIdentity = async () => (await IdentityCheck.distinct("user", { status: "pending" })) || [];

// Manques d'un prestataire (champs projetés par la liste ou lus pour la relance).
function gapsOf(u, pendingSet) {
  const profile = [];
  if (u.pricingAmount == null) profile.push("tarif");
  if (!u.commune) profile.push("commune");
  if ((u.bioLen ?? String(u.bio || "").length) < BIO_MIN) profile.push("présentation");
  if (u.role === "tutor" && !(u.subjectsCount ?? (u.subjects || []).length)) profile.push("matières");
  return {
    photo: !(u.hasPhoto ?? !!u.photo),
    identity: !u.isVerified && !pendingSet.has(String(u._id)),
    profile,
  };
}
const hasGap = (g) => g.photo || g.identity || g.profile.length > 0;

// Texte fixe de la relance (aucune donnée personnelle).
const PROFILE_ASK = { tarif: "indiquez votre tarif", commune: "indiquez votre commune", "présentation": "présentez-vous en quelques lignes", "matières": "indiquez les matières que vous enseignez" };
function nudgeText(g) {
  const parts = [];
  if (g.photo) parts.push("ajoutez une photo de profil");
  if (g.identity) parts.push("envoyez votre pièce d'identité");
  for (const p of g.profile) parts.push(PROFILE_ASK[p]);
  return `Message de l'équipe ISD : pour être proposé·e en priorité aux familles, ${parts.join(", ")}. Cela ne prend que quelques minutes.`;
}

const serverError = (res, err) => {
  console.error("admin providers", err);
  return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
};

// Prestataires relancés il y a moins de 7 jours (identifiants en texte).
async function recentlyNudged(now) {
  return (await AdminLog.distinct("details.userId", { action: "provider_nudged", createdAt: { $gt: new Date(now - NUDGE_GAP_MS) } })) || [];
}

async function todayCounts(now = new Date()) {
  const [pending, nudged] = await Promise.all([pendingIdentity(), recentlyNudged(now)]);
  const excluded = nudged.filter((id) => mongoose.isValidObjectId(id)).map((id) => new mongoose.Types.ObjectId(String(id)));
  const f = gapFilter("all", now, pending);
  return { providersToHelp: await User.countDocuments(excluded.length ? { $and: [f, { _id: { $nin: excluded } }] } : f) };
}

// ================================
// LISTE
// ================================
router.get("/onboarding", async (req, res) => {
  try {
    const now = new Date();
    const gap = GAPS.includes(req.query.gap) ? req.query.gap : "all";
    const page = pageOf(req);
    const pending = await pendingIdentity();
    const pendingSet = new Set(pending.map(String));
    const [counts, rows] = await Promise.all([
      Promise.all(GAPS.map(async (g) => [g, await User.countDocuments(gapFilter(g, now, pending))])).then(Object.fromEntries),
      User.aggregate([
        { $match: gapFilter(gap, now, pending) },
        { $sort: { createdAt: -1 } },
        { $skip: (page - 1) * PAGE_SIZE },
        { $limit: PAGE_SIZE + 1 },
        { $project: {
          firstName: 1, lastName: 1, role: 1, city: 1, commune: 1, createdAt: 1, isVerified: 1, pricingAmount: 1,
          hasPhoto: { $gt: [{ $strLenCP: { $ifNull: ["$photo", ""] } }, 0] },
          bioLen: { $strLenCP: { $ifNull: ["$bio", ""] } },
          subjectsCount: { $size: { $ifNull: ["$subjects", []] } },
        } },
      ]),
    ]);
    const list = (rows || []).slice(0, PAGE_SIZE);
    const ids = list.map((u) => u._id);
    const [activity, logs] = await Promise.all([
      ids.length ? UserActivity.aggregate([{ $match: { user: { $in: ids } } }, { $group: { _id: "$user", day: { $max: "$day" } } }]) : [],
      ids.length ? AdminLog.find({ action: "provider_nudged", "details.userId": { $in: ids.map(String) } }).sort({ createdAt: -1 }).select("details createdAt").lean() : [],
    ]);
    const lastDay = new Map((activity || []).map((a) => [String(a._id), a.day]));
    const lastNudge = new Map();
    for (const l of logs || []) if (!lastNudge.has(String(l.details?.userId))) lastNudge.set(String(l.details?.userId), l.createdAt);
    const items = list.map((u) => {
      const at = lastNudge.get(String(u._id)) || null;
      return {
        _id: u._id, name: `${u.firstName || ""} ${u.lastName || ""}`.trim() || "Sans nom", role: u.role,
        commune: u.commune || "", city: u.city || "", createdAt: u.createdAt,
        ageDays: Math.floor((now - new Date(u.createdAt)) / DAY_MS), lastActiveDay: lastDay.get(String(u._id)) || null,
        gaps: gapsOf(u, pendingSet), nudgedAt: at, canNudge: !at || now - new Date(at) >= NUDGE_GAP_MS,
      };
    });
    return res.json({ gap, counts, items, page, hasMore: (rows || []).length > PAGE_SIZE, days: { min: MIN_DAYS, max: MAX_DAYS } });
  } catch (err) {
    return serverError(res, err);
  }
});

// ================================
// RELANCE (Administrateur, Modération)
// ================================
router.post("/:userId/nudge", requireRight("followUp"), async (req, res) => {
  try {
    const id = req.params.userId;
    if (!mongoose.isValidObjectId(id)) return res.status(404).json({ message: "Compte introuvable" });
    const now = new Date();
    const u = await User.findById(id).select("role bannedAt banPending isVerified pricingAmount commune bio subjects photo").lean();
    if (!u) return res.status(404).json({ message: "Compte introuvable" });
    if (!PROVIDER_ROLES.includes(u.role) || u.bannedAt || u.banPending) return res.status(409).json({ message: "Ce compte n'est pas un prestataire actif." });
    const pending = await IdentityCheck.exists({ user: id, status: "pending" });
    const g = gapsOf(u, new Set(pending ? [String(id)] : []));
    if (!hasGap(g)) return res.status(409).json({ message: "Ce profil est complet : rien à relancer." });
    const recent = await AdminLog.findOne({ action: "provider_nudged", "details.userId": String(id), createdAt: { $gt: new Date(now - NUDGE_GAP_MS) } }).select("createdAt").lean();
    if (recent) return res.status(429).json({ message: "Ce prestataire a déjà été relancé il y a moins de 7 jours." });

    const identityOnly = g.identity && !g.photo && !g.profile.length;
    try {
      await Notification.create({ userId: id, title: "Complétez votre profil ISD", message: nudgeText(g), type: "system_alert", metadata: { kind: "profile_nudge", identityOnly } });
    } catch (err) {
      console.error("relance prestataire (notification)", err.message);
      return res.status(500).json({ message: "Notification non envoyée. Réessayez." });
    }
    try {
      await AdminLog.create({
        admin: req.user.id, action: "provider_nudged", ip: req.ip || "",
        details: { userId: String(id), photo: g.photo, identity: g.identity, profile: g.profile },
      });
    } catch (err) {
      console.error("journal admin provider_nudged", err.message);
    }
    return res.json({ message: "Relance envoyée au prestataire.", nudgedAt: now });
  } catch (err) {
    return serverError(res, err);
  }
});

module.exports = router;
module.exports.todayCounts = todayCounts;
module.exports.gapsOf = gapsOf;
module.exports.nudgeText = nudgeText;
module.exports.gapFilter = gapFilter;
