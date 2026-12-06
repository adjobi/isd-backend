// Compte restreint (tentatives de partage de coordonnées, services/sanctions.js) : les routes
// d'écriture (chat, candidature, offre, négociation, profil, réservation, avis) sont refusées.
// Connexion, consultation et paiement restent permis. Même refus pendant une suppression programmée. À placer après authMiddleware.
const sanctions = require("../services/sanctions");

const DELETION_MESSAGE = "La suppression de votre compte est programmée : annulez-la depuis votre profil pour continuer à utiliser ISD.";

module.exports = (req, res, next) => {
  // Suppression programmée (services/accountDeletion.js) : compte désactivé, consultation seule.
  if (req.sanction?.deletionPending) return res.status(403).json({ code: "deletion_pending", message: DELETION_MESSAGE });
  const r = sanctions.restrictionOf(req.sanction);
  if (!r) return next();
  return res.status(403).json({ code: "restricted", until: r.until, banPending: r.banPending, message: r.message });
};
