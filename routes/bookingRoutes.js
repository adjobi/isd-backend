const express = require("express");
const router = express.Router();
const bookingController = require("../controllers/bookingController");
const authMiddleware = require("../middleware/authMiddleware");
const restricted = require("../middleware/restriction");
// CREATE
// Réservations limitées par compte (anti-abus).
const bookingLimiter = require("../middleware/rateLimit")({
  windowMs: 60 * 60 * 1000, max: 10, key: (req) => req.user?.id,
  message: "Trop de réservations en peu de temps. Réessayez dans une heure.",
});
router.post("/", authMiddleware, restricted, bookingLimiter, bookingController.createBooking);
// FAMILY
router.get("/family", authMiddleware, bookingController.getFamilyBookings);
// PROVIDER
router.get("/provider", authMiddleware, bookingController.getProviderBookings);
// MISSIONS TERMINÉES (pour le profil enrichi)
router.get("/completed-missions", authMiddleware, bookingController.getCompletedMissions);
// ACTION
router.put("/:id/action", authMiddleware, bookingController.providerAction);
// FLOW
router.put("/:id/start", authMiddleware, bookingController.startService);
router.put("/:id/complete", authMiddleware, bookingController.completeService);
// CANCEL (rupture d'accord par la famille ou le prestataire)
router.put("/:id/cancel", authMiddleware, bookingController.cancelBooking);
// RETIRER DE L'HISTORIQUE (par profil, n'affecte pas l'autre partie)
router.put("/:id/hide", authMiddleware, bookingController.hideBooking);
// NOTER LA COLLABORATION (après une mission terminée)
router.post("/:id/review", authMiddleware, restricted, bookingController.submitReview);
module.exports = router;
module.exports.bookingLimiter = bookingLimiter;
