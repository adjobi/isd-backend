// Validation de PUT /api/auth/profile.
// Retourne { updates, errors } : seuls les champs autorisés pour le rôle sont repris.

const PHOTO_MAX_BYTES = 300 * 1024;
const BIO_MAX = 600;
const LIST_MAX_ITEMS = 12;
const ITEM_MAX = 40;
const PRICE_MIN = 500;
const PRICE_MAX = 2000000;

const PRICING_BY_ROLE = {
  nanny: ["month", "day", "hour"],
  tutor: ["hour", "session", "day", "month"],
};
const AVAILABILITY = ["available", "busy", "away", "holiday"];

// ---------- Coordonnées cachées dans du texte libre ----------
// Les coordonnées ne sont communiquées qu'après paiement. Dans les textes publics, chaque coordonnée
// localisable est MASQUÉE (« ••• ») et le reste est enregistré ; un déguisement qui subsiste après
// masquage fait refuser le champ. Même détecteur que le chat (validators/contact.js).
// Prénom / nom : toujours refusés (pas de masquage). Chaque cas est noté dans `contact`
// ({ masked, refused, excerpts }) : l'appelant compte UNE tentative par requête (services/sanctions.js).
const { containsChatContact, screenContact, onlyMasks, messageDigits, phoneAcrossMessages, mentionsSocialNetwork } = require("./contact");
const containsContact = (text) => containsChatContact(text);
const CONTACT_MESSAGE = "Pas de téléphone, email, lien ni réseau social ici : vos coordonnées sont partagées après paiement de la facture ISD.";

const newContactReport = () => ({ masked: [], refused: [], excerpts: [] });
const hasContactAttempt = (c) => !!c && (c.masked.length > 0 || c.refused.length > 0);

// Texte public : masqué, ou refusé (undefined + erreur) si un déguisement subsiste.
function screenField(value, field, errors, contact, message = CONTACT_MESSAGE) {
  const r = screenContact(value);
  if (!r.masked && !r.refused) return value;
  if (contact) contact.excerpts.push(value);
  if (r.refused) {
    errors[field] = message;
    if (contact && !contact.refused.includes(field)) contact.refused.push(field);
    return undefined;
  }
  if (contact && !contact.masked.includes(field)) contact.masked.push(field);
  return r.value;
}

// Numéro réparti entre plusieurs champs ou éléments de liste (« 07 07 07 » + « 07 07 ») :
// on contrôle l'ensemble des textes publics de la requête ET ceux déjà enregistrés (champs non
// modifiés). Un numéro reconstitué → refus de tous les champs publics de la requête.
//   data : valeurs validées de la requête ; stored : document actuel (ou null) ; fields : champs publics.
const piecesOf = (v) => (Array.isArray(v) ? v : [v]).filter((x) => typeof x === "string" && x);
function checkSplitContact({ data, stored, fields, errors, contact }) {
  const asked = fields.filter((f) => data[f] !== undefined && !errors[f]);
  if (!asked.length) return false;
  const news = asked.flatMap((f) => piecesOf(data[f]));
  const olds = stored ? fields.filter((f) => data[f] === undefined).flatMap((f) => piecesOf(stored[f])) : [];
  if (!news.length) return false;
  const joined = [...olds, ...news].join(" \n ");
  let found = containsChatContact(joined) && !containsChatContact(olds.join(" \n "));
  if (!found) {
    const frags = [...olds, ...news].map(messageDigits);
    for (let i = olds.length; i < frags.length && !found; i += 1) {
      if (!frags[i]) continue;
      found = phoneAcrossMessages([...frags.filter((_, k) => k !== i), frags[i]]);
    }
  }
  if (!found) return false;
  for (const f of asked) {
    errors[f] = CONTACT_MESSAGE;
    if (contact && !contact.refused.includes(f)) contact.refused.push(f);
  }
  if (contact) contact.excerpts.push(news.join(" | "));
  return true;
}

// ---------- Lecteurs ----------
const isStr = (v) => typeof v === "string";

// mask : true → numéro masqué, autre coordonnée refusée ; false → nom (refus, même un nom de
// réseau seul) ; refuse: true → texte public affiché tel quel (avis) : toute coordonnée refusée.
function readText(v, { field, min = 0, max, label, errors, contact, publicText = true, mask = true, refuse = false, message = CONTACT_MESSAGE }) {
  if (!isStr(v)) { errors[field] = `${label} invalide`; return undefined; }
  const s = v.trim().replace(/\s+/g, " ");
  if (s.length < min) { errors[field] = min === 1 ? `${label} est obligatoire` : `${label} : ${min} caractères minimum`; return undefined; }
  if (s.length > max) { errors[field] = `${label} : ${max} caractères maximum`; return undefined; }
  if (!publicText) return s;
  if (!mask) {
    // Prénom / nom : même un nom de réseau seul est refusé.
    if (containsContact(s) || mentionsSocialNetwork(s)) {
      errors[field] = CONTACT_MESSAGE;
      if (contact) { contact.refused.push(field); contact.excerpts.push(s); }
      return undefined;
    }
    return s;
  }
  if (refuse) {
    const r = screenContact(s);
    if (r.masked || r.refused) {
      errors[field] = message;
      if (contact) { if (!contact.refused.includes(field)) contact.refused.push(field); contact.excerpts.push(s); }
      return undefined;
    }
    return s;
  }
  return screenField(s, field, errors, contact, message);
}

function readList(v, { field, label, errors, contact }) {
  if (!Array.isArray(v) || !v.every(isStr)) { errors[field] = `${label} invalide`; return undefined; }
  const items = [...new Set(v.map((s) => s.trim().replace(/\s+/g, " ")).filter(Boolean))];
  if (items.length > LIST_MAX_ITEMS) { errors[field] = `${LIST_MAX_ITEMS} éléments maximum`; return undefined; }
  if (items.some((s) => s.length > ITEM_MAX)) { errors[field] = `Chaque élément : ${ITEM_MAX} caractères maximum`; return undefined; }
  const out = [];
  for (const item of items) {
    const value = screenField(item, field, errors, contact);
    if (value === undefined) return undefined;
    if (!onlyMasks(value)) out.push(value); // élément réduit à « ••• » : retiré
  }
  return [...new Set(out)];
}

const NAME_RE = /^[\p{L}][\p{L}' .-]*$/u;
function readName(v, field, label, errors, contact) {
  const s = readText(v, { field, min: 1, max: 50, label, errors, contact, mask: false });
  if (s !== undefined && !NAME_RE.test(s)) { errors[field] = `${label} : lettres uniquement`; return undefined; }
  return s;
}

// Numéros ivoiriens : 10 chiffres (01, 05, 07 mobiles ; 21, 25, 27 fixes). Stocké en +225XXXXXXXXXX.
function readPhone(v, errors) {
  if (!isStr(v)) { errors.phone = "Téléphone invalide"; return undefined; }
  let d = v.replace(/[^\d]/g, "");
  if (d.startsWith("00225")) d = d.slice(5);
  else if (d.startsWith("225") && d.length === 13) d = d.slice(3);
  if (!/^(01|05|07|21|25|27)\d{8}$/.test(d)) { errors.phone = "Numéro ivoirien à 10 chiffres (ex : 07 00 00 00 00)"; return undefined; }
  return `+225${d}`;
}

// Photo : "" pour la supprimer, sinon data URI JPEG / PNG, 300 Ko max, contenu vérifié.
function readPhoto(v, errors) {
  if (v === "") return "";
  const m = isStr(v) && /^data:image\/(jpeg|jpg|png);base64,([A-Za-z0-9+/]+={0,2})$/.exec(v);
  if (!m) { errors.photo = "La photo doit être une image JPEG ou PNG"; return undefined; }
  const buf = Buffer.from(m[2], "base64");
  if (buf.length > PHOTO_MAX_BYTES) { errors.photo = "Photo trop lourde (300 Ko maximum)"; return undefined; }
  const isJpeg = buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPng = buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (!isJpeg && !isPng) { errors.photo = "Le fichier envoyé n’est pas une image valide"; return undefined; }
  return `data:image/${isPng ? "png" : "jpeg"};base64,${m[2]}`;
}

// Textes publics d'un profil (contrôle des numéros répartis entre champs).
const PUBLIC_PROFILE_FIELDS = ["bio", "city", "commune", "skills", "values", "subjects"];
// Contrôle des numéros répartis : textes publics + prénom et nom (« zéro sept zéro neuf » + « dix… »).
const SPLIT_PROFILE_FIELDS = ["firstName", "lastName", ...PUBLIC_PROFILE_FIELDS];

const PROVIDER_ONLY = ["skills", "values", "pricingType", "pricingAmount", "availability", "photoPublic"];

function validateProfile(body, role) {
  const errors = {};
  const updates = {};
  const contact = newContactReport();
  const has = (k) => body && Object.prototype.hasOwnProperty.call(body, k) && body[k] !== undefined;
  const isProvider = role === "nanny" || role === "tutor";

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { updates, errors: { body: "Requête invalide" }, contact };
  }

  // Champs réservés à un autre rôle : refus explicite plutôt qu'ignorés en silence.
  for (const k of PROVIDER_ONLY) if (!isProvider && has(k)) errors[k] = "Champ non modifiable pour ce profil";
  if (role !== "tutor" && has("subjects")) errors.subjects = "Champ non modifiable pour ce profil";

  if (has("firstName")) updates.firstName = readName(body.firstName, "firstName", "Le prénom", errors, contact);
  if (has("lastName")) updates.lastName = readName(body.lastName, "lastName", "Le nom", errors, contact);
  if (has("phone")) updates.phone = readPhone(body.phone, errors);
  if (has("city")) updates.city = readText(body.city, { field: "city", min: 2, max: 60, label: "La ville", errors, contact });
  if (has("commune")) updates.commune = readText(body.commune, { field: "commune", min: 0, max: 60, label: "La commune", errors, contact });
  if (has("bio")) updates.bio = readText(body.bio, { field: "bio", min: 0, max: BIO_MAX, label: "La présentation", errors, contact });
  if (has("photo")) {
    updates.photo = readPhoto(body.photo, errors);
    if (updates.photo !== undefined) updates.photoUpdatedAt = updates.photo ? new Date() : null;
  }

  if (isProvider) {
    if (has("skills")) updates.skills = readList(body.skills, { field: "skills", label: "Compétences", errors, contact });
    if (has("values")) updates.values = readList(body.values, { field: "values", label: "Valeurs", errors, contact });
    if (has("photoPublic")) {
      if (typeof body.photoPublic === "boolean") updates.photoPublic = body.photoPublic;
      else errors.photoPublic = "Valeur invalide";
    }
    if (has("availability")) {
      if (AVAILABILITY.includes(body.availability)) updates.availability = body.availability;
      else errors.availability = "Disponibilité invalide";
    }
    if (has("pricingType")) {
      if (PRICING_BY_ROLE[role].includes(body.pricingType)) updates.pricingType = body.pricingType;
      else errors.pricingType = "Unité de tarif invalide";
    }
    if (has("pricingAmount")) {
      const n = body.pricingAmount;
      if (typeof n === "number" && Number.isInteger(n) && n >= PRICE_MIN && n <= PRICE_MAX) updates.pricingAmount = n;
      else errors.pricingAmount = `Tarif entre ${PRICE_MIN} et ${PRICE_MAX.toLocaleString("fr-FR")} FCFA`;
    }
    // Fourchette selon l'unité : contrôlée par la route (l'unité enregistrée peut servir), voir checkPricing.
  }
  if (role === "tutor" && has("subjects")) {
    updates.subjects = readList(body.subjects, { field: "subjects", label: "Matières", errors, contact });
    if (updates.subjects && updates.subjects.length === 0) errors.subjects = "Indiquez au moins une matière";
  }

  for (const k of Object.keys(updates)) if (updates[k] === undefined) delete updates[k];
  return { updates, errors, contact };
}

const hasContactError = (errors) => Object.values(errors || {}).includes(CONTACT_MESSAGE);

// Tarif d'un prestataire : fourchette réaliste selon l'unité (validators/salary.js).
// Contrôlé dès que le montant ou l'unité change ; l'autre valeur vient du profil enregistré.
// Un tarif déjà enregistré hors fourchette n'est pas touché tant qu'il n'est pas modifié.
function checkPricing(updates, stored, errors) {
  if (updates.pricingAmount === undefined && updates.pricingType === undefined) return;
  if (errors.pricingAmount || errors.pricingType) return;
  const amount = updates.pricingAmount ?? stored?.pricingAmount;
  const unit = updates.pricingType ?? stored?.pricingType ?? "month";
  if (typeof amount !== "number") return;
  // L'application renvoie tout le formulaire : un tarif identique à celui enregistré n'est pas recontrôlé.
  if (amount === stored?.pricingAmount && unit === (stored?.pricingType ?? "month")) return;
  const r = require("./salary").readSalary(amount, unit, "tarif");
  if (r.error) errors.pricingAmount = r.error;
}

module.exports = {
  checkPricing,
  validateProfile, readText, readList, readName, readPhone, screenField, newContactReport, hasContactAttempt, checkSplitContact,
  PUBLIC_PROFILE_FIELDS, SPLIT_PROFILE_FIELDS,
  containsContact, hasContactError, CONTACT_MESSAGE, PHOTO_MAX_BYTES,
};
