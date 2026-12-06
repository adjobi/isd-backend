// Retrait d'une offre par l'équipe ISD (modération) : motifs affichés à la famille.
// La note interne de l'équipe n'est jamais renvoyée à la famille ni aux prestataires.
const REASONS = {
  inappropriate: "Contenu inapproprié",
  contact: "Coordonnées ou tentative de contourner ISD",
  fraud: "Offre frauduleuse ou trompeuse",
  out_of_scope: "Hors du champ d'ISD (ni garde d'enfants ni cours)",
  duplicate: "Doublon d'une autre offre",
  other: "Autre motif",
};
const NOTE_MAX = 300;
const isRemoved = (offer) => !!offer?.moderation?.removedAt;

// Ce que voit la famille : date et motif (jamais la note ni le membre de l'équipe).
const publicModeration = (m) => (m?.removedAt ? { removedAt: m.removedAt, reason: m.reason, reasonLabel: REASONS[m.reason] || REASONS.other } : null);

module.exports = { REASONS, NOTE_MAX, isRemoved, publicModeration };
