// Espace ISD : suppressions de compte demandées par leurs titulaires (services/accountDeletion.js).
// Monté sous /api/admin/deletions (routes/adminRoutes.js, derrière auth + adminOnly).
// L'équipe ne supprime jamais à la place de la personne : elle suit les demandes et peut seulement
// SUSPENDRE une demande (litige, signalement en cours), puis la reprendre. Tout est journalisé.
const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const User = require("../models/User");
const { requireRight } = require("../middleware/admin");
const deletion = require("../services/accountDeletion");
const { pageOf, PAGE_SIZE } = require("../utils/paging");

const VIEWS = ["pending", "done"];
const REASON_MAX = 300;
const pendingFilter = () => ({ deletedAt: null, "deletion.requestedAt": { $exists: true } });
const doneFilter = () => ({ deletedAt: { $ne: null } });
const nameOf = (u) => `${u.firstName || ""} ${u.lastName || ""}`.trim() || "Sans nom";

const serverError = (res, err) => {
  console.error("admin suppressions", err);
  return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
};

// À suivre : demandes suspendues, ou échues mais bloquées (mission, salaire, paiement).
async function todayCounts() {
  const n = await User.countDocuments({ ...pendingFilter(), $or: [{ "deletion.suspendedAt": { $ne: null } }, { "deletion.blockedAt": { $ne: null } }] });
  return { deletionsToFollow: n || 0 };
}

router.get("/", async (req, res) => {
  try {
    const now = new Date();
    const view = VIEWS.includes(req.query.view) ? req.query.view : "pending";
    const page = pageOf(req);
    const [pendingCount, doneCount] = await Promise.all([User.countDocuments(pendingFilter()), User.countDocuments(doneFilter())]);
    const counts = { pending: pendingCount || 0, done: doneCount || 0 };
    let items;
    if (view === "pending") {
      const list = (await User.find(pendingFilter()).select("firstName lastName role deletion bannedAt")
        .sort({ "deletion.effectiveAt": 1 }).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE + 1).lean()) || [];
      items = [];
      for (const u of list.slice(0, PAGE_SIZE)) {
        const d = u.deletion || {};
        // Bloquants actuels (recalculés) : ce qui retiendrait l'anonymisation à l'échéance.
        const blockers = deletion.blockerMessages(await deletion.blockersOf(u._id, now));
        items.push({
          _id: u._id, name: nameOf(u), role: u.role, banned: !!u.bannedAt,
          requestedAt: d.requestedAt, effectiveAt: d.effectiveAt, reason: d.reason || "", due: new Date(d.effectiveAt) <= now,
          suspended: d.suspendedAt ? { at: d.suspendedAt, reason: d.suspendReason || "" } : null,
          blockedAt: d.blockedAt || null, blockers,
        });
      }
      return res.json({ view, counts, items, page, hasMore: list.length > PAGE_SIZE, delayDays: deletion.DELAY_DAYS });
    }
    // Comptes anonymisés : date et rôle seulement.
    const list = (await User.find(doneFilter()).select("role deletedAt deletion.requestedAt bannedAt")
      .sort({ deletedAt: -1 }).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE + 1).lean()) || [];
    items = list.slice(0, PAGE_SIZE).map((u) => ({ _id: u._id, role: u.role, deletedAt: u.deletedAt, requestedAt: u.deletion?.requestedAt || null, banned: !!u.bannedAt }));
    return res.json({ view, counts, items, page, hasMore: list.length > PAGE_SIZE, delayDays: deletion.DELAY_DAYS });
  } catch (err) {
    return serverError(res, err);
  }
});

const readReason = (body) => {
  const r = body?.reason;
  if (typeof r !== "string" || !r.trim()) return { error: "Indiquez le motif de la suspension." };
  if (r.trim().length > REASON_MAX) return { error: `Motif trop long (${REASON_MAX} caractères au plus).` };
  return { reason: r.trim() };
};

router.post("/:userId/suspend", requireRight("moderation"), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.userId)) return res.status(404).json({ message: "Demande introuvable" });
    const r = readReason(req.body);
    if (r.error) return res.status(400).json({ message: r.error, errors: { reason: r.error } });
    const now = new Date();
    const u = await User.findOneAndUpdate({ _id: req.params.userId, ...pendingFilter(), "deletion.suspendedAt": null },
      { $set: { "deletion.suspendedAt": now, "deletion.suspendedBy": req.user.id, "deletion.suspendReason": r.reason } }, { new: true }).select("deletion").lean();
    if (!u) return res.status(409).json({ message: "Aucune demande en cours à suspendre (déjà suspendue, annulée ou exécutée)." });
    await deletion.audit(req.user.id, "deletion_suspended", { userId: String(req.params.userId), reason: r.reason });
    return res.json({ message: "Demande suspendue : le compte reste désactivé, rien ne sera effacé tant qu'elle est suspendue.", suspended: { at: now, reason: r.reason } });
  } catch (err) {
    return serverError(res, err);
  }
});

router.post("/:userId/resume", requireRight("moderation"), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.userId)) return res.status(404).json({ message: "Demande introuvable" });
    const u = await User.findOneAndUpdate({ _id: req.params.userId, ...pendingFilter(), "deletion.suspendedAt": { $ne: null } },
      { $set: { "deletion.suspendedAt": null, "deletion.suspendedBy": null, "deletion.suspendReason": "" } }, { new: true }).select("deletion").lean();
    if (!u) return res.status(409).json({ message: "Cette demande n'est pas suspendue." });
    await deletion.audit(req.user.id, "deletion_resumed", { userId: String(req.params.userId) });
    return res.json({ message: "Demande reprise : le compte sera anonymisé à l'échéance (ou au prochain passage si elle est dépassée)." });
  } catch (err) {
    return serverError(res, err);
  }
});

module.exports = router;
module.exports.todayCounts = todayCounts;
