// Suppression du compte par son titulaire (services/accountDeletion.js).
// GET    /api/account/deletion : demande en cours et ce qui l'empêcherait ;
// POST   /api/account/deletion : { password, reason? } → désactivation et délai de rétractation ;
// DELETE /api/account/deletion : annulation pendant le délai.
// Volontairement sans le middleware de restriction : un compte restreint ou en cours de
// suppression doit toujours pouvoir demander ou annuler.
const express = require("express");
const router = express.Router();
const auth = require("../middleware/authMiddleware");
const User = require("../models/User");
const deletion = require("../services/accountDeletion");

// Essais de mot de passe limités par compte.
const deletionLimiter = require("../middleware/rateLimit")({
  windowMs: 60 * 60 * 1000,
  max: 10,
  key: (req) => req.user?.id,
  message: "Trop d'essais en peu de temps. Réessayez dans une heure.",
});

const fail = (res, err) => {
  console.error("suppression de compte", err);
  return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
};

router.get("/deletion", auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("deletion isAdmin teamOnly").lean();
    if (!user) return res.status(404).json({ message: "Compte introuvable" });
    const pending = deletion.publicDeletion(user.deletion);
    const blockers = pending || user.isAdmin || user.teamOnly ? [] : deletion.blockerMessages(await deletion.blockersOf(req.user.id));
    return res.json({ deletion: pending, blockers, delayDays: deletion.DELAY_DAYS, allowed: !user.isAdmin && !user.teamOnly });
  } catch (err) {
    return fail(res, err);
  }
});

router.post("/deletion", auth, deletionLimiter, async (req, res) => {
  try {
    const r = await deletion.request(req.user.id, { password: req.body?.password, reason: req.body?.reason });
    return res.status(r.status).json(r.body);
  } catch (err) {
    return fail(res, err);
  }
});

router.delete("/deletion", auth, async (req, res) => {
  try {
    const r = await deletion.cancel(req.user.id);
    return res.status(r.status).json(r.body);
  } catch (err) {
    return fail(res, err);
  }
});

module.exports = router;
