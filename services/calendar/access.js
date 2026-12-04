// Accès au calendrier d'une mission : strictement les deux parties (facture ISD réglée,
// engagements confirmés, mission active ou en préavis). Mission terminée : tout est archivé et
// verrouillé pour les parties, comme les coordonnées et les engagements (routes/paymentRoutes.js).
const mongoose = require("mongoose");
const Invoice = require("../../models/Invoice");
const Contract = require("../../models/Contract");
const rateLimit = require("../../middleware/rateLimit");
const { stateOf } = require("../engagement");
const t = require("./time");

const idOf = (v) => (v ? String(v._id || v) : null);
const NOT_READY = { code: "calendar_not_ready", message: "Le calendrier s'ouvre une fois la facture ISD réglée et les engagements confirmés par les deux parties." };
const ENDED = { code: "mission_ended", message: "Mission terminée : le calendrier est archivé." };
const FAMILY_ONLY = "Cette action est réservée à la famille.";
const PROVIDER_ONLY = "Cette action est réservée au prestataire.";
const AFTER_END = "Cette date est après la fin de la mission.";
const RATE_MESSAGE = "Trop d'actions en peu de temps. Réessayez dans un instant.";

const byUser = (req) => (req.user?.id ? `u:${req.user.id}` : null);
const limits = {
  write: rateLimit({ windowMs: 60 * 1000, max: 60, message: RATE_MESSAGE, key: byUser }),
  checkin: rateLimit({ windowMs: 10 * 60 * 1000, max: 20, message: RATE_MESSAGE, key: byUser }),
  child: rateLimit({ windowMs: 10 * 60 * 1000, max: 20, message: RATE_MESSAGE, key: byUser }),
  read: rateLimit({ windowMs: 60 * 1000, max: 240, message: RATE_MESSAGE, key: byUser }),
};
const resetLimits = () => Object.values(limits).forEach((l) => l.reset());

const validId = (id) => mongoose.Types.ObjectId.isValid(id) && String(id).length === 24;
function params(router, names = ["offerId", "id", "taskId"]) {
  for (const n of names) {
    router.param(n, (req, res, next, id) => (validId(id) ? next() : res.status(400).json({ message: "Identifiant invalide" })));
  }
  return router;
}

const roleOn = (invoice, userId) => {
  if (!invoice) return null;
  if (idOf(invoice.family) === String(userId)) return "family";
  if (idOf(invoice.provider) === String(userId)) return "provider";
  return null;
};

// Même contrôle partout (routes d'une mission et vues « Ma semaine ») : facture ISD réglée et
// parties de la facture identiques à celles du récapitulatif.
const partiesMatch = (invoice, contract) => !!invoice && !!contract && invoice.status === "paid"
  && idOf(contract.family) === idOf(invoice.family) && idOf(contract.provider) === idOf(invoice.provider);
const INVOICE_FIELDS = "offerId family provider status guaranteeUntil guaranteeUsedAt startDate";

// Contexte d'une mission pour l'utilisateur, ou réponse d'erreur envoyée (renvoie null).
async function loadMission(req, res, { allowEnded = false } = {}) {
  const offerId = req.params.offerId;
  const invoice = await Invoice.findOne({ offerId }).select(INVOICE_FIELDS).lean();
  const role = roleOn(invoice, req.user.id);
  if (!invoice || !role) { res.status(404).json({ message: "Mission introuvable" }); return null; }
  if (invoice.status !== "paid") { res.status(409).json(NOT_READY); return null; }
  const contract = await Contract.findOne({ offerId }).lean();
  if (!partiesMatch(invoice, contract)) { res.status(409).json(NOT_READY); return null; }
  const now = new Date();
  const state = stateOf(contract, now);
  if (state === "ended" && !allowEnded) { res.status(403).json(ENDED); return null; }
  if (state === "pending" && !allowEnded) { res.status(409).json(NOT_READY); return null; }
  return contextOf({ invoice, contract, role, state, now });
}

function contextOf({ invoice, contract, role, state, now = new Date() }) {
  const terms = contract.terms || {};
  return {
    invoice, contract, role, state, now, today: t.today(now),
    offerId: idOf(contract.offerId), contractId: idOf(contract._id),
    serviceType: terms.serviceType === "tutor" ? "tutor" : "nanny",
    startDate: terms.startDate ? t.dateOf(terms.startDate) : null,
    endedAt: contract.endedAt || null,
    familyId: idOf(contract.family), providerId: idOf(contract.provider),
    otherId: role === "family" ? idOf(contract.provider) : idOf(contract.family),
  };
}

// Instant (jour + heure) après la fin programmée de la mission (préavis) ?
const afterEnd = (ctx, date, time = "00:00") => !!ctx.endedAt && t.instant(date, time) >= new Date(ctx.endedAt);

function missionInfo(ctx, colorIndex = 0) {
  const terms = ctx.contract.terms || {};
  const other = ctx.role === "family" ? terms.provider : terms.family;
  const desc = String(terms.description || "").replace(/\s+/g, " ").trim();
  return {
    offerId: ctx.offerId, contractId: ctx.contractId, role: ctx.role, serviceType: ctx.serviceType, state: ctx.state,
    endedAt: ctx.endedAt, lastDay: t.lastDayOf(ctx.endedAt), startDate: ctx.startDate, colorIndex,
    title: desc.length > 60 ? `${desc.slice(0, 59)}…` : desc,
    other: { firstName: other?.firstName || "", lastName: other?.lastName || "" },
    ...(ctx.role === "provider" ? { familyLabel: familyLabel(terms.family) } : {}),
    agreedPrice: terms.agreedPrice || 0, unit: terms.unit || "month", subjects: terms.subjects || [],
  };
}

// Missions actives ou en préavis d'un utilisateur, avec une couleur stable (ordre de création),
// avec le même contrôle de facture et de parties que loadMission.
async function activeMissions(userId, now = new Date()) {
  const contracts = await Contract.find({ $or: [{ family: userId }, { provider: userId }] }).sort({ createdAt: 1 }).lean();
  if (!contracts.length) return [];
  const invoices = await Invoice.find({ offerId: { $in: contracts.map((c) => c.offerId) } }).select(INVOICE_FIELDS).lean();
  const byOffer = new Map(invoices.map((i) => [idOf(i.offerId), i]));
  const out = [];
  contracts.forEach((contract, i) => {
    const invoice = byOffer.get(idOf(contract.offerId));
    const role = roleOn(invoice, userId);
    if (!role || !partiesMatch(invoice, contract)) return;
    const state = stateOf(contract, now);
    if (state !== "active" && state !== "ending") return;
    out.push({ ctx: contextOf({ invoice, contract, role, state, now }), colorIndex: i % 6 });
  });
  return out;
}

// Nom propre lisible : « KOUASSI » → « Kouassi », « N'GUESSAN-ABO » → « N'Guessan-Abo ».
const properName = (s) => String(s || "").trim().toLowerCase().replace(/(^|[\s'’-])(\p{L})/gu, (m, sep, c) => sep + c.toUpperCase());

// Libellé d'une famille pour le prestataire : « Famille Kouassi » (nom de famille), sinon le prénom.
function familyLabel(p) {
  const last = properName(p?.lastName);
  if (last && last.toLowerCase() !== "famille") return `Famille ${last}`;
  const first = properName(p?.firstName);
  return first ? `Famille ${first}` : "La famille";
}

// Sujet des messages : « La famille Kouassi propose un planning », « Awa a pointé son arrivée ».
function nameOf(ctx, role = ctx.role) {
  const terms = ctx.contract.terms || {};
  if (role === "family") {
    const label = familyLabel(terms.family);
    return label === "La famille" ? label : `La f${label.slice(1)}`;
  }
  return terms.provider?.firstName || "Le prestataire";
}

// Couleur stable d'une mission pour un utilisateur (ordre de création de ses missions).
async function colorOf(userId, contractId) {
  const list = await Contract.find({ $or: [{ family: userId }, { provider: userId }] }).select("_id createdAt").sort({ createdAt: 1 }).lean();
  const i = list.findIndex((c) => idOf(c) === String(contractId));
  return i < 0 ? 0 : i % 6;
}

const forbid = (res, message) => res.status(403).json({ message });
const bad = (res, errors) => res.status(400).json({ message: Object.values(errors)[0], errors });

function serverError(res, err, where) {
  // Jamais le contenu saisi dans les journaux : seulement le type d'erreur et son code (pas err.message).
  console.error(`calendrier ${where} :`, err?.name || "erreur", err?.code || "");
  return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
}

module.exports = {
  NOT_READY, ENDED, FAMILY_ONLY, PROVIDER_ONLY, AFTER_END, RATE_MESSAGE, limits, resetLimits, params, validId, idOf, roleOn,
  loadMission, partiesMatch, contextOf, afterEnd, missionInfo, nameOf, familyLabel, colorOf, activeMissions, forbid, bad, serverError,
};
