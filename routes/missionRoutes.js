// Calendrier de mission (« Ma semaine ») : /api/missions/:offerId/…
// Accès strictement réservé aux deux parties d'une mission active ou en préavis ; tout est
// verrouillé à la fin effective (services/calendar/access.js).
const express = require("express");

const router = express.Router();
router.use(require("./mission/planning"));
router.use(require("./mission/tasks"));
router.use(require("./mission/presence"));
router.use(require("./mission/care"));
router.use(require("./mission/records"));

module.exports = router;
