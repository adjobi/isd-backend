// Avant le paiement de la facture ISD, seuls le prénom et l'initiale du nom sont montrés
// (« Kouassi » → « K. ») : le nom complet est disponible avec les coordonnées après paiement.
function lastNameInitial(lastName) {
  const s = String(lastName || "").trim();
  if (!s) return "";
  return `${Array.from(s)[0].toLocaleUpperCase("fr-FR")}.`;
}

// Copie d'un utilisateur (objet simple) avec le nom réduit à son initiale.
// Un identifiant (non peuplé) est renvoyé tel quel.
// Textes publics d'un profil masqués aussi à l'affichage (sécurité : données antérieures au masquage).
const PUBLIC_TEXT = ["bio", "city", "commune"];
const PUBLIC_LISTS = ["skills", "values", "subjects"];
function maskProfileText(user) {
  const { maskForDisplay: maskContacts, onlyMasks } = require("../validators/contact");
  const out = { ...user };
  for (const k of PUBLIC_TEXT) if (typeof out[k] === "string") out[k] = maskContacts(out[k]);
  for (const k of PUBLIC_LISTS) if (Array.isArray(out[k])) out[k] = out[k].map(maskContacts).filter((v) => !onlyMasks(v));
  return out;
}

// Photo « en vérification » (lecture automatique impossible) : jamais montrée aux autres.
function hidePendingPhoto(user) {
  if (!user || typeof user !== "object" || user.photoStatus !== "pending_review") return user;
  return { ...user, photo: "" };
}

function maskName(user) {
  if (!user || typeof user !== "object" || !("lastName" in user)) return user;
  return { ...hidePendingPhoto(maskProfileText(user)), lastName: lastNameInitial(user.lastName) };
}

// Document Mongoose ou objet : version simple, nom réduit à l'initiale.
const toPlain = (v) => (v && typeof v.toObject === "function" ? v.toObject() : v);
const maskNames = (list) => (Array.isArray(list) ? list.map((u) => maskName(toPlain(u))) : list);

module.exports = { lastNameInitial, maskName, maskNames, maskProfileText, hidePendingPhoto, toPlain };
