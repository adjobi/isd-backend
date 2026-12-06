// Rôles de l'équipe ISD dans l'Espace ISD. Un compte administrateur sans rôle enregistré est
// « admin » (comptes existants : aucune migration). Le rôle se donne uniquement par
// scripts/make-admin.js, jamais depuis l'app.
const ROLES = ["admin", "finance", "moderation", "viewer"];
const ROLE_LABELS = { admin: "Administrateur", finance: "Finances", moderation: "Modération", viewer: "Lecture seule" };
// Noms acceptés par le script (français ou clé).
const ROLE_ALIASES = { administrateur: "admin", finances: "finance", moderation: "moderation", "modération": "moderation", lecture: "viewer", "lecture-seule": "viewer" };

// Droits : payments (factures, relances, paiements reçus, relevés), moderation (identités, photos,
// signalements, sanctions, avis, messages), identityImages (pièces d'identité), pricing (tarifs),
// followUp (relance des familles et prestataires dont l'offre ou la discussion attend),
// notes (notes internes sur une fiche et rappels marqués « fait »),
// teamActivity (activité de l'équipe : actions par membre, délais de réponse aux messages).
const CAN = {
  admin: { payments: true, moderation: true, identityImages: true, pricing: true, followUp: true, notes: true, teamActivity: true },
  finance: { payments: true, moderation: false, identityImages: false, pricing: false, followUp: false, notes: true, teamActivity: false },
  moderation: { payments: false, moderation: true, identityImages: true, pricing: false, followUp: true, notes: true, teamActivity: false },
  viewer: { payments: false, moderation: false, identityImages: false, pricing: false, followUp: false, notes: false, teamActivity: false },
};

const roleOf = (user) => (ROLES.includes(user?.adminRole) ? user.adminRole : "admin");
const can = (role, right) => !!CAN[ROLES.includes(role) ? role : "admin"][right];
const readRole = (s) => {
  const k = String(s || "").trim().toLowerCase();
  return ROLES.includes(k) ? k : ROLE_ALIASES[k] || null;
};

module.exports = { ROLES, ROLE_LABELS, CAN, roleOf, can, readRole };
