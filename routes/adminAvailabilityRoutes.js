// Espace ISD : statuts de disponibilité à vérifier (services/availabilityCheck.js).
// Monté sous /api/admin/availability, derrière auth + adminOnly. Aucune coordonnée renvoyée.
const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const User = require("../models/User");
const AdminLog = require("../models/AdminLog");
const check = require("../services/availabilityCheck");
const { requireRight } = require("../middleware/admin");
const { pageOf, PAGE_SIZE } = require("../utils/paging");

const DAY_MS = 24 * 3600 * 1000;
const daysSince = (now, d) => (d ? Math.floor((now - new Date(d)) / DAY_MS) : null);
const serverError = (res, err) => {
  console.error("admin availability", err);
  return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
};

async function counts(now, missionIds) {
  const entries = await Promise.all(check.KINDS.map(async (k) => [k, await User.countDocuments(check.filterOf(k, now, missionIds))]));
  return Object.fromEntries(entries);
}

// « Aujourd'hui » : prestataires à vérifier (inactifs ou statut ancien ; « en mission » est indicatif).
async function todayCounts(now = new Date()) {
  const missionIds = await check.onMission(now);
  const [inactive, long] = await Promise.all(["inactive", "long_status"].map((k) => User.countDocuments(check.filterOf(k, now, missionIds))));
  return { availabilityToCheck: inactive + long };
}

router.get("/", async (req, res) => {
  try {
    const now = new Date();
    const view = check.KINDS.includes(req.query.view) ? req.query.view : "inactive";
    const page = pageOf(req);
    const missionIds = await check.onMission(now);
    const sort = view === "long_status" ? { availabilityUpdatedAt: 1 } : view === "inactive" ? { lastActiveAt: 1 } : { availabilityUpdatedAt: 1, createdAt: 1 };
    const users = await User.find(check.filterOf(view, now, missionIds))
      .select("firstName lastName role availability availabilityUpdatedAt availabilityRemindedAt lastActiveAt commune city")
      .sort(sort).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE + 1).lean();
    const hasMore = users.length > PAGE_SIZE;
    const missions = new Set(missionIds);
    const items = users.slice(0, PAGE_SIZE).map((u) => ({
      _id: u._id, name: `${u.firstName || ""} ${u.lastName || ""}`.trim() || "Sans nom", role: u.role, place: u.commune || u.city || "",
      availability: u.availability, statusDays: daysSince(now, u.availabilityUpdatedAt), inactiveDays: daysSince(now, u.lastActiveAt),
      onMission: missions.has(String(u._id)), remindedAt: u.availabilityRemindedAt || null, canRemind: check.remindable(u, now),
    }));
    return res.json({
      view, counts: await counts(now, missionIds), items, page, hasMore,
      days: { inactive: check.INACTIVE_DAYS, longStatus: check.LONG_STATUS_DAYS, remindGap: check.REMIND_GAP_DAYS },
    });
  } catch (err) {
    return serverError(res, err);
  }
});

// Relance par l'équipe (texte fixe selon le cas) ; même délai que la relance automatique.
router.post("/:userId/remind", requireRight("followUp"), async (req, res) => {
  try {
    const { userId } = req.params;
    const kind = req.body?.kind;
    if (!mongoose.isValidObjectId(userId)) return res.status(404).json({ message: "Prestataire introuvable" });
    if (!check.KINDS.includes(kind)) return res.status(400).json({ message: "Cas inconnu." });
    const now = new Date();
    const user = await User.findOne({ $and: [check.filterOf(kind, now, await check.onMission(now)), { _id: userId }] }).select("_id availabilityRemindedAt").lean();
    if (!user) return res.status(409).json({ message: "Ce statut n'est plus à vérifier (il a été mis à jour entre-temps)." });
    if (!check.remindable(user, now)) return res.status(429).json({ message: `Déjà relancé il y a moins de ${check.REMIND_GAP_DAYS} jours.` });
    await check.remind(user, kind, now);
    await AdminLog.create({ admin: req.user.id, action: "availability_nudged", ip: req.ip || "", details: { userId: String(userId), kind } })
      .catch((err) => console.error("journal admin availability_nudged", err.message));
    return res.json({ message: "Relance envoyée.", remindedAt: now });
  } catch (err) {
    return serverError(res, err);
  }
});

module.exports = router;
module.exports.todayCounts = todayCounts;
