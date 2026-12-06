// Volet « commercial » de l'assistante ISD : rapprocher offres et prestataires.
// - announce : à la publication d'une offre publique, les prestataires qui correspondent sont prévenus.
// - suggestions : profils proposés à la famille pour son offre (bouton « Inviter à postuler »).
// - invite : la famille (ou l'équipe ISD, opts.by = "team") invite un prestataire suggéré à postuler.
// Aucune IA, aucune donnée de la famille transmise : la notification ne contient ni nom, ni
// description, seulement le type de mission et la ville (celle du prestataire).
const User = require("../models/User");
const Offer = require("../models/Offer");
const Notification = require("../models/Notification");
const { PUBLIC_PROVIDER_FIELDS } = require("../controllers/nannyController");
const { maskNames } = require("../utils/names");

const ANNOUNCE_MAX = 20; // prestataires prévenus par offre
const ANNOUNCE_PER_DAY = 5; // annonces reçues par un même prestataire sur 24 h
const SUGGESTIONS = 5;
const INVITES_MAX = 10; // invitations par offre
const CANDIDATES = 200; // profils lus avant classement
const DAY_MS = 24 * 60 * 60 * 1000;

const { INACTIVE_DAYS } = require("./availabilityCheck");
const idOf = (v) => (v && v._id ? v._id : v)?.toString();
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const norm = (s) => String(s || "").normalize("NFD").replace(/\p{Mn}/gu, "").toLowerCase().trim();
const SERVICE = { nanny: "nounou", tutor: "répétiteur" };
const DURATION = { short: "mission courte", long: "longue durée" };

// Prestataires qui peuvent répondre à l'offre : bon métier, même ville, disponibles, compte en règle,
// une matière commune pour un répétiteur ; ni la famille, ni les candidats déjà présents.
function matchFilter(offer, also = [], now = new Date()) {
  const exclude = [idOf(offer.family), ...(offer.applications || []).map((a) => idOf(a.provider)), ...also].filter(Boolean);
  const filter = {
    role: offer.serviceType,
    bannedAt: null,
    banPending: { $ne: true },
    deletion: null, // suppression programmée : compte désactivé
    deletedAt: null,
    availability: "available",
    // Inactif depuis INACTIVE_DAYS jours : plus proposé (statut inchangé) ; activité inconnue (comptes
    // antérieurs au suivi) : toujours proposé.
    $or: [{ lastActiveAt: null }, { lastActiveAt: { $gte: new Date(now.getTime() - INACTIVE_DAYS * 24 * 3600 * 1000) } }],
    city: { $regex: `^\\s*${escapeRegex(String(offer.city || "").trim())}\\s*$`, $options: "i" },
    _id: { $nin: exclude },
  };
  if (offer.serviceType === "tutor" && Array.isArray(offer.subjects) && offer.subjects.length) filter.subjects = { $in: offer.subjects };
  return filter;
}

// Classement (fonction pure) : même commune que la famille, identité vérifiée, note, matières en commun.
function score(p, offer, familyCommune) {
  let s = 0;
  if (familyCommune && norm(p.commune) === norm(familyCommune)) s += 3;
  if (p.isVerified) s += 2;
  s += Math.max(0, Math.min(5, Number(p.rating) || 0)) * 0.5;
  if (offer.serviceType === "tutor") {
    const wanted = new Set((offer.subjects || []).map(norm));
    s += Math.min(2, (p.subjects || []).filter((x) => wanted.has(norm(x))).length * 0.5);
  }
  if (p.photo && p.photoStatus === "ok") s += 0.5;
  return s;
}
const rank = (list, offer, familyCommune) =>
  [...list].sort((a, b) => score(b, offer, familyCommune) - score(a, offer, familyCommune) || new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

async function familyCommune(offer) {
  const fam = await User.findById(offer.family).select("commune").lean();
  return fam?.commune || "";
}

// Offre de remplacement (garantie) : le prestataire remplacé n'est jamais reproposé à la famille.
async function formerProviders(offer) {
  if (!offer?.replacementOf) return [];
  const original = await Offer.findById(offer.replacementOf).select("acceptedProvider").lean();
  return original?.acceptedProvider ? [idOf(original.acceptedProvider)] : [];
}

// Profils correspondants, classés.
async function candidates(offer, fields = PUBLIC_PROVIDER_FIELDS) {
  const former = await formerProviders(offer);
  const [list, commune] = await Promise.all([
    User.find(matchFilter(offer, former)).select(fields).limit(CANDIDATES).lean(),
    familyCommune(offer),
  ]);
  return rank(list || [], offer, commune);
}

// À la publication : prévient au plus ANNOUNCE_MAX prestataires (ANNOUNCE_PER_DAY annonces par
// prestataire sur 24 h). Renvoie le nombre de prestataires prévenus. Jamais pour une offre directe.
async function announce(offer, now = new Date()) {
  if (!offer || offer.targetProvider || offer.status !== "open") return 0;
  const ranked = await candidates(offer, "_id commune isVerified rating subjects photo photoStatus createdAt");
  if (!ranked.length) return 0;
  const recent = await Notification.find({
    userId: { $in: ranked.map((p) => p._id) }, "metadata.kind": "offer_match", createdAt: { $gt: new Date(now.getTime() - DAY_MS) },
  }).select("userId").lean();
  const count = new Map();
  for (const n of recent || []) count.set(idOf(n.userId), (count.get(idOf(n.userId)) || 0) + 1);
  const chosen = ranked.filter((p) => (count.get(idOf(p._id)) || 0) < ANNOUNCE_PER_DAY).slice(0, ANNOUNCE_MAX);
  if (!chosen.length) return 0;
  const what = `${SERVICE[offer.serviceType] || "mission"}, ${DURATION[offer.duration] || "mission"}`;
  await Notification.insertMany(chosen.map((p) => ({
    userId: p._id, type: "booking_request",
    title: "Nouvelle offre près de chez vous",
    message: `Une famille de ${String(offer.city).trim()} cherche : ${what}. Consultez l'offre et postulez si elle vous convient.`,
    metadata: { offerId: idOf(offer._id), kind: "offer_match" },
  })));
  return chosen.length;
}

// Suggestions pour la famille : profils publics (nom réduit à l'initiale), avec « déjà invité ».
async function suggestions(offer) {
  const ranked = (await candidates(offer)).slice(0, SUGGESTIONS);
  const invited = new Map((offer.invitations || []).map((i) => [idOf(i.provider), i.by || "family"]));
  return maskNames(ranked).map((p) => ({ ...p, invited: invited.has(idOf(p._id)), invitedBy: invited.get(idOf(p._id)) || null }));
}

// Pour l'équipe ISD : les TEAM_SUGGESTIONS meilleurs profils (nom complet, sans coordonnées ni photo).
const TEAM_SUGGESTIONS = 10;
const TEAM_FIELDS = "firstName lastName role commune city isVerified rating subjects photo photoStatus createdAt";
async function teamSuggestions(offer) {
  const ranked = (await candidates(offer, TEAM_FIELDS)).slice(0, TEAM_SUGGESTIONS);
  const invited = new Map((offer.invitations || []).map((i) => [idOf(i.provider), i.by || "family"]));
  return ranked.map((p) => ({
    _id: p._id, name: `${p.firstName || ""} ${p.lastName || ""}`.trim() || "Sans nom", role: p.role,
    commune: p.commune || "", city: p.city || "", isVerified: !!p.isVerified, rating: Number(p.rating) || 0,
    hasPhoto: !!p.photo && p.photoStatus === "ok", subjects: p.subjects || [],
    invitedBy: invited.get(idOf(p._id)) || null,
  }));
}

// Invitation à postuler : contrôles puis notification. Renvoie { status, message } en cas de refus.
async function invite(offer, providerId, now = new Date(), { by = "family", adminId = null } = {}) {
  if (offer.status !== "open") return { status: 409, message: "Cette offre est fermée." };
  if (offer.targetProvider) return { status: 409, message: "Cette proposition est déjà adressée à un prestataire." };
  const invitations = offer.invitations || [];
  if (invitations.some((i) => idOf(i.provider) === String(providerId))) return { status: 409, message: "Ce prestataire est déjà invité." };
  if (invitations.length >= INVITES_MAX) return { status: 409, message: `${INVITES_MAX} prestataires ont déjà été invités pour cette offre.` };
  if ((offer.applications || []).some((a) => idOf(a.provider) === String(providerId))) return { status: 409, message: "Ce prestataire a déjà postulé." };
  // Mêmes critères que les suggestions : on n'invite qu'un profil qui correspond à l'offre
  // (jamais le prestataire remplacé au titre de la garantie).
  const former = await formerProviders(offer);
  const match = former.includes(String(providerId)) ? null : await User.findOne({ ...matchFilter(offer), _id: providerId }).select("_id").lean();
  if (!match) return { status: 404, message: "Ce prestataire n'est pas disponible pour cette offre." };
  const team = by === "team";
  offer.invitations = [...invitations, team ? { provider: providerId, at: now, by: "team", byUser: adminId } : { provider: providerId, at: now }];
  await offer.save();
  const what = `${SERVICE[offer.serviceType] || "mission"} à ${String(offer.city).trim()}`;
  await Notification.create({
    userId: providerId, type: "booking_request",
    title: team ? "L'équipe ISD vous propose une offre" : "Une famille vous invite à postuler",
    message: team
      ? `L'équipe ISD vous propose une offre de ${what} qui correspond à votre profil. Consultez-la et postulez si elle vous convient.`
      : `Votre profil correspond à une offre de ${what}. Consultez-la et postulez si elle vous convient.`,
    metadata: { offerId: idOf(offer._id), kind: "offer_invite", ...(team ? { by: "team" } : {}) },
  });
  return null;
}

module.exports = { announce, suggestions, teamSuggestions, invite, TEAM_SUGGESTIONS, matchFilter, score, rank, ANNOUNCE_MAX, ANNOUNCE_PER_DAY, SUGGESTIONS, INVITES_MAX };
