// Compte restreint (tentatives de partage de coordonnées, services/sanctions.js) : les routes
// d'écriture (chat, candidature, offre, négociation, profil, réservation, avis) sont refusées.
// Connexion, consultation et paiement restent permis. À placer après authMiddleware.
const sanctions = require("../services/sanctions");

module.exports = (req, res, next) => {
  const r = sanctions.restrictionOf(req.sanction);
  if (!r) return next();
  return res.status(403).json({ code: "restricted", until: r.until, banPending: r.banPending, message: r.message });
};
