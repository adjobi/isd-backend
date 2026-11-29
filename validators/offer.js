// Validation des offres et des montants de négociation.
// Coordonnées dans les textes (description, ville, matières, message de candidature) : masquées
// (« ••• »), ou refusées si un déguisement subsiste ; voir validators/profile.js (screenField).
const { screenField, newContactReport } = require("./profile");
const { onlyMasks } = require("./contact");

const PRICE_MIN = 500;
const PRICE_MAX = 2000000;
const DESCRIPTION_MIN = 20;
const DESCRIPTION_MAX = 600;
const MESSAGE_MAX = 300;
const MAX_COUNTERS = 3; // contre-propositions par partie et par candidature
const AMOUNT_STEP = 500; // montants négociés et budgets : multiples de 500 FCFA
const CONTACT_MESSAGE = "Pas de téléphone, email, lien ni réseau social : les coordonnées sont partagées après paiement de la facture ISD.";

const isStr = (v) => typeof v === "string";
const clean = (s) => s.trim().replace(/\s+/g, " ");

// Montant de négociation : entier en FCFA.
function readAmount(v) {
  if (typeof v !== "number" || !Number.isInteger(v) || v < PRICE_MIN || v > PRICE_MAX) {
    return { error: `Montant entre ${PRICE_MIN} et ${PRICE_MAX.toLocaleString("fr-FR")} FCFA` };
  }
  if (v % AMOUNT_STEP !== 0) return { error: `Le montant doit être un multiple de ${AMOUNT_STEP} FCFA.` };
  return { value: v };
}

// Message facultatif joint à une candidature. { value, contact } ou { error, contact }.
function readMessage(v) {
  const contact = newContactReport();
  if (v === undefined || v === null || v === "") return { value: "", contact };
  if (!isStr(v)) return { error: "Message invalide", contact };
  const s = clean(v);
  if (s.length > MESSAGE_MAX) return { error: `${MESSAGE_MAX} caractères maximum`, contact };
  const errors = {};
  const value = screenField(s, "message", errors, contact, CONTACT_MESSAGE);
  if (value === undefined) return { error: CONTACT_MESSAGE, contact };
  return { value, contact };
}

// Création (partial=false) ou modification (partial=true) d'une offre.
function validateOffer(body, { partial = false, serviceType: currentType } = {}) {
  const errors = {};
  const data = {};
  const contact = newContactReport();
  if (!body || typeof body !== "object" || Array.isArray(body)) return { data, errors: { body: "Requête invalide" }, contact };
  const has = (k) => body[k] !== undefined && body[k] !== null;

  if (!partial) {
    if (["nanny", "tutor"].includes(body.serviceType)) data.serviceType = body.serviceType;
    else errors.serviceType = "Choisissez une nounou ou un répétiteur";
  }
  const type = data.serviceType || currentType;

  if (!partial || has("description")) {
    if (!isStr(body.description)) errors.description = "Décrivez votre besoin";
    else {
      const d = clean(body.description);
      if (d.length < DESCRIPTION_MIN) errors.description = `${DESCRIPTION_MIN} caractères minimum`;
      else if (d.length > DESCRIPTION_MAX) errors.description = `${DESCRIPTION_MAX} caractères maximum`;
      else {
        const value = screenField(d, "description", errors, contact, CONTACT_MESSAGE);
        if (value !== undefined) data.description = value;
      }
    }
  }
  if (!partial || has("duration")) {
    if (["short", "long"].includes(body.duration)) data.duration = body.duration;
    else errors.duration = "Choisissez la durée de la mission";
  }
  if (!partial || has("city")) {
    if (!isStr(body.city) || clean(body.city).length < 2 || clean(body.city).length > 60) errors.city = "Indiquez la ville de la mission";
    else {
      const value = screenField(clean(body.city), "city", errors, contact, CONTACT_MESSAGE);
      if (value !== undefined) data.city = value;
    }
  }
  if (has("price")) {
    if (body.price === 0) data.price = 0;
    else {
      const a = readAmount(body.price);
      if (a.error) errors.price = a.error; else data.price = a.value;
    }
  } else if (!partial) data.price = 0;

  if (has("subjects")) {
    const v = body.subjects;
    if (!Array.isArray(v) || !v.every(isStr)) errors.subjects = "Matières invalides";
    else {
      const items = [...new Set(v.map(clean).filter(Boolean))];
      if (type !== "tutor" && items.length) errors.subjects = "Les matières concernent les répétiteurs";
      else if (items.length > 12 || items.some((s) => s.length > 40)) errors.subjects = "Matières invalides";
      else {
        const out = [];
        for (const item of items) {
          const value = screenField(item, "subjects", errors, contact, CONTACT_MESSAGE);
          if (value === undefined) break;
          if (!onlyMasks(value)) out.push(value);
        }
        if (!errors.subjects) data.subjects = [...new Set(out)];
      }
    }
  } else if (!partial) data.subjects = [];

  return { data, errors, contact };
}

// La validation a-t-elle refusé des coordonnées ? (compteur de tentatives, services/moderation.js)
const hasContactError = (errors) => Object.values(errors || {}).includes(CONTACT_MESSAGE);

module.exports = { validateOffer, readAmount, readMessage, hasContactError, MAX_COUNTERS, AMOUNT_STEP, PRICE_MIN, PRICE_MAX, CONTACT_MESSAGE };
