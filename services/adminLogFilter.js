// Journal des actions de l'équipe : filtres (membre, catégorie ou action, période, personne, facture).
// Toutes les valeurs viennent de la requête : validées ici, jamais injectées telles quelles.
const mongoose = require("mongoose");
const AdminLog = require("../models/AdminLog");
const Invoice = require("../models/Invoice");
const { CATEGORIES } = require("../routes/adminTeamRoutes");

const DAY_MS = 24 * 3600 * 1000;
const MAX_RANGE_DAYS = 366;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const REFERENCE_RE = /^ISD-[A-Z0-9]{3,16}$/;
const ACTIONS = AdminLog.schema.path("action").enumValues;

// Jour civil (Abidjan = UTC) : "AAAA-MM-JJ" → début du jour ; null si invalide.
function dayStart(s) {
  if (typeof s !== "string" || !DATE_RE.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : d;
}

// Renvoie { filter, applied } ou { error } (message en français, pour un 400).
async function buildFilter(query = {}) {
  const and = [];
  const applied = {};
  const str = (k) => (typeof query[k] === "string" && query[k].trim() ? query[k].trim() : null);

  const admin = str("admin");
  if (admin) {
    if (admin === "system") and.push({ admin: null });
    else if (mongoose.isValidObjectId(admin)) and.push({ admin: new mongoose.Types.ObjectId(admin) });
    else return { error: "Membre de l'équipe inconnu." };
    applied.admin = admin;
  }

  const category = str("category");
  if (category) {
    if (CATEGORIES[category]) and.push({ action: { $in: CATEGORIES[category] } });
    else if (category === "other") and.push({ action: { $nin: Object.values(CATEGORIES).flat() } });
    else if (ACTIONS.includes(category)) and.push({ action: category });
    else return { error: "Catégorie ou action inconnue." };
    applied.category = category;
  }

  const fromS = str("from");
  const toS = str("to");
  const from = fromS ? dayStart(fromS) : null;
  const to = toS ? dayStart(toS) : null;
  if ((fromS && !from) || (toS && !to)) return { error: "Date invalide (format attendu : AAAA-MM-JJ)." };
  if (from && to && to < from) return { error: "La date de fin précède la date de début." };
  if (from && to && (to - from) / DAY_MS > MAX_RANGE_DAYS) return { error: `Période trop longue (${MAX_RANGE_DAYS} jours au plus).` };
  if (from || to) {
    and.push({ createdAt: { ...(from ? { $gte: from } : {}), ...(to ? { $lt: new Date(to.getTime() + DAY_MS) } : {}) } });
    if (fromS) applied.from = fromS;
    if (toS) applied.to = toS;
  }

  // Personne concernée : comme la fiche (actions sur le compte ou sur ses factures).
  const userId = str("userId");
  if (userId) {
    if (!mongoose.isValidObjectId(userId)) return { error: "Personne inconnue." };
    const invoices = await Invoice.find({ $or: [{ family: userId }, { provider: userId }] }).select("_id").lean();
    and.push({ $or: [{ "details.userId": userId }, { "details.providerId": userId }, { invoice: { $in: (invoices || []).map((i) => i._id) } }] });
    applied.userId = userId;
  }

  const refRaw = str("reference");
  if (refRaw) {
    // « isd abc234 », « ISD ABC234 » ou « ISDABC234 » : même référence que « ISD-ABC234 ».
    const reference = refRaw.toUpperCase().replace(/\s+/g, "").replace(/^ISD-?/, "ISD-");
    if (!REFERENCE_RE.test(reference)) return { error: "Référence de facture invalide (ex. ISD-ABC234)." };
    const invoice = await Invoice.findOne({ reference }).select("_id").lean();
    and.push({ $or: [{ "details.reference": reference }, ...(invoice ? [{ invoice: invoice._id }] : [])] });
    applied.reference = reference;
  }

  return { filter: and.length ? { $and: and } : {}, applied };
}

module.exports = { buildFilter, MAX_RANGE_DAYS };
