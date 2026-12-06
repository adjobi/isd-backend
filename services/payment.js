// Facture ISD, paiement, récapitulatif des engagements et garantie de remplacement.
const crypto = require("crypto");
const Invoice = require("../models/Invoice");
const Contract = require("../models/Contract");
const Offer = require("../models/Offer");
const User = require("../models/User");
const chat = require("./chat");
const { getPricing, computeFee } = require("./pricing");
const { COMMITMENTS } = require("./engagement");

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // sans 0/O ni 1/I
const newReference = () => `ISD-${Array.from(crypto.randomBytes(6), (b) => ALPHABET[b % ALPHABET.length]).join("")}`;
const formatFCFA = (n) => `${Number(n).toLocaleString("fr-FR")} FCFA`;
const idOf = chat.idOf;

// Crée la facture d'une offre conclue dont la date de début est convenue (idempotent).
// Offre de remplacement (garantie) : facture offerte, réglée immédiatement.
// Seule la discussion de l'accord conclu (offre × prestataire retenu) peut produire la facture.
async function ensureInvoice(session, io) {
  if (!session || session.status === "discussion") return null;
  const existing = await Invoice.findOne({ offerId: session.offerId });
  if (existing) return existing;
  const offer = await Offer.findById(session.offerId);
  if (!offer) return null;
  if (!offer.acceptedProvider || idOf(offer.acceptedProvider) !== idOf(session.providerId)) return null;
  const provider = await User.findById(session.providerId).select("pricingType").lean();
  const pricing = await getPricing();
  const fee = computeFee({
    agreedPrice: offer.agreedPrice || offer.price,
    unit: offer.agreedUnit || provider?.pricingType || "month", // unité figée à l'accord
    duration: offer.duration,
    waived: !!offer.feeWaived,
  }, pricing);
  const { amount, ...breakdown } = fee;

  let invoice;
  for (let attempt = 0; attempt < 3 && !invoice; attempt += 1) {
    try {
      invoice = await Invoice.create({
        offerId: offer._id, family: session.familyId, provider: session.providerId,
        reference: newReference(), breakdown, amount, startDate: session.startDate,
        status: amount === 0 ? "waived" : "pending",
      });
    } catch (err) {
      if (err?.code !== 11000) throw err;
      const again = await Invoice.findOne({ offerId: session.offerId });
      if (again) return again; // créée en parallèle ; sinon : collision de référence, on réessaie
    }
  }
  if (!invoice) throw new Error("Création de facture impossible");

  if (invoice.status === "waived") {
    await markPaid(invoice, { method: "waived", io });
    return invoice;
  }
  const msg = await chat.systemMessage(session,
    `🧾 Facture ISD : ${formatFCFA(invoice.amount)} (référence ${invoice.reference}).\n\nElle est réglée une seule fois par la famille. Dès le paiement confirmé, les coordonnées et le récapitulatif de vos engagements sont disponibles pour les deux parties.`,
    { type: "invoice", meta: { kind: "invoice", amount: invoice.amount, reference: invoice.reference } });
  chat.emitMessage(io, msg, session);
  await chat.notify(session.familyId, "Facture ISD disponible", `Montant : ${formatFCFA(invoice.amount)}. Réglez-la pour obtenir les coordonnées du prestataire.`, session.offerId, session._id);
  return invoice;
}

// Filet de sécurité « prix convenu » : une facture encore à payer (pending, aucun paiement déclaré ni
// paiement en ligne en cours) dont le salaire ou l'unité diffère de l'accord de l'offre est recalculée
// avec le même barème (computeFee inchangé). Jamais une facture submitted / paid / waived / rejected.
// Renvoie la facture (mise à jour ou non) ; une erreur ne bloque jamais la lecture.
// Idempotent (aucune écriture si la facture est déjà à jour) ; appelé pour la famille seulement.
const refreshable = (invoice) => invoice?.status === "pending"
  && !invoice.declaration?.transactionRef && !invoice.gateway?.transactionId && !(invoice.declarationCount > 0);

async function refreshInvoice(invoice, io) {
  if (!refreshable(invoice)) return invoice;
  try {
    const offer = await Offer.findById(invoice.offerId).select("agreedPrice agreedUnit duration feeWaived").lean();
    if (!offer?.agreedPrice || offer.feeWaived) return invoice;
    const b = invoice.breakdown || {};
    // Barème de la facture d'origine : une facture créée au pourcentage le reste (avec son taux),
    // et l'offre de lancement est évaluée à SA date de création (jamais une promotion gagnée ou
    // perdue entre-temps). Le forfait, lui, ne dépend pas du salaire.
    const current = await getPricing();
    const pricing = b.kind === "percent" ? { ...current, mode: "percent", ...(b.rate > 0 ? { rate: b.rate } : {}) }
      : b.kind === "flat" && b.baseFee > 0 ? { ...current, flatFee: b.baseFee } // forfait d'origine
        : current;
    const at = invoice.createdAt ? new Date(invoice.createdAt) : new Date();
    const fee = computeFee({ agreedPrice: offer.agreedPrice, unit: offer.agreedUnit || b.unit || "month", duration: offer.duration, waived: false }, pricing, at);
    if (fee.agreedPrice === b.agreedPrice && fee.unit === b.unit) return invoice;
    const { amount, ...breakdown } = fee;
    invoice.breakdown = breakdown;
    invoice.amount = amount;
    await invoice.save(); // concurrence optimiste : une déclaration simultanée l'emporte (VersionError)
    const session = await agreementSession(invoice).catch(() => null);
    if (session) {
      const msg = await chat.systemMessage(session,
        `🧾 Facture ISD mise à jour : ${formatFCFA(amount)} (salaire convenu : ${chat.priceLabel(fee.agreedPrice, fee.unit)}, référence ${invoice.reference}).`,
        { type: "invoice", meta: { kind: "invoice_updated", amount, reference: invoice.reference } });
      chat.emitMessage(io, msg, session);
    }
  } catch (err) {
    console.error("mise à jour de la facture", err.message);
  }
  return invoice;
}

// Termes du récapitulatif (figés au paiement) ; le préavis est choisi ensuite par les deux parties.
async function buildTerms(invoice, offer) {
  const [family, provider] = await Promise.all([
    User.findById(invoice.family).select("firstName lastName city commune").lean(),
    User.findById(invoice.provider).select("firstName lastName role pricingType").lean(),
  ]);
  return {
    family: { firstName: family?.firstName, lastName: family?.lastName, city: family?.city, commune: family?.commune },
    provider: { firstName: provider?.firstName, lastName: provider?.lastName, role: provider?.role },
    serviceType: offer?.serviceType,
    description: offer?.description,
    city: offer?.city,
    subjects: offer?.subjects || [],
    duration: offer?.duration,
    agreedPrice: offer?.agreedPrice || offer?.price || 0,
    unit: invoice.breakdown?.unit || provider?.pricingType || "month",
    startDate: invoice.startDate,
    fee: invoice.amount,
    reference: invoice.reference,
    guaranteeUntil: invoice.guaranteeUntil,
    noticeDays: null,
    commitments: COMMITMENTS,
  };
}

// Récapitulatif d'une facture réglée (idempotent).
async function ensureContract(invoice, offerDoc) {
  const existing = await Contract.findOne({ offerId: invoice.offerId });
  if (existing) return existing;
  const offer = offerDoc || await Offer.findById(invoice.offerId);
  try {
    return await Contract.create({ offerId: invoice.offerId, invoiceId: invoice._id, family: invoice.family, provider: invoice.provider, terms: await buildTerms(invoice, offer) });
  } catch (err) {
    if (err?.code === 11000) return Contract.findOne({ offerId: invoice.offerId });
    throw err;
  }
}

// Facture réglée : coordonnées débloquées, récapitulatif créé, chat et parties prévenus. Idempotent.
// offered : mise en relation offerte par l'équipe (geste commercial) : message adapté.
async function markPaid(invoice, { method, by = null, io = null, offered = false } = {}) {
  if (invoice.status === "paid") return invoice;
  const pricing = await getPricing();
  const now = new Date();
  const start = invoice.startDate && invoice.startDate > now ? invoice.startDate : now;
  invoice.status = "paid";
  invoice.method = method;
  invoice.paidAt = now;
  invoice.verifiedBy = by;
  invoice.verifiedAt = by ? now : null;
  invoice.rejectReason = null;
  invoice.guaranteeUntil = new Date(start.getTime() + pricing.guaranteeDays * 86400000);
  await invoice.save();

  // La facture est réglée : les étapes suivantes ne doivent jamais l'annuler.
  // En cas d'échec, le récapitulatif est recréé à la première consultation (ensureContract).
  try {
    const offer = await Offer.findById(invoice.offerId);
    if (offer) { offer.paidAt = now; await offer.save(); }
    await ensureContract(invoice, offer);
  } catch (err) {
    console.error("après paiement (offre / récapitulatif)", err);
  }

  // Coordonnées débloquées dans la seule discussion de l'accord (offre × prestataire facturé).
  const session = await agreementSession(invoice).catch(() => null);
  if (session) {
    session.isPaid = true;
    session.infoRevealed = true;
    if (session.status !== "closed") session.status = "paid";
    await session.save();
    const msg = await chat.systemMessage(session,
      offered
        ? "✅ Mise en relation offerte par l'équipe ISD. Les coordonnées sont disponibles dans « Mission ». Confirmez-y ensemble vos engagements et la durée du préavis. Bonne collaboration !"
        : method === "waived"
        ? "✅ Mise en relation offerte au titre de la garantie de remplacement. Les coordonnées sont disponibles dans « Mission ». Confirmez-y ensemble vos engagements et la durée du préavis."
        : "✅ Facture ISD réglée, merci ! Les coordonnées sont maintenant disponibles dans « Mission ».\n\nDernière étape : confirmez-y chacun le récapitulatif de vos engagements, avec la durée de préavis que vous convenez ensemble. Bonne collaboration !",
      { meta: { kind: "paid" } });
    chat.emitMessage(io, msg, session);
    chat.emitSession(io, session);
  }
  for (const userId of [invoice.family, invoice.provider]) {
    await chat.notify(userId, "Mise en relation confirmée ✅", "Coordonnées disponibles. Confirmez maintenant vos engagements dans « Mission ».", invoice.offerId, session?._id);
  }
  return invoice;
}

// Discussion de l'accord d'une facture : (offre, prestataire facturé).
function agreementSession(invoice) {
  return chat.findSession(invoice.offerId, invoice.provider);
}

// Rôle de l'utilisateur sur une facture.
const invoiceRole = (invoice, userId) => {
  if (!invoice) return null;
  if (idOf(invoice.family) === String(userId)) return "family";
  if (idOf(invoice.provider) === String(userId)) return "provider";
  return null;
};

// ---------- Fin de mission : verrouillage ----------
// Une fois la mission terminée (Contract.endedAt passé, quel que soit le mode : commun accord,
// préavis écoulé, faute grave, remplacement), coordonnées et engagements ne sont plus montrés
// aux parties. Vérifié à la lecture (aucune tâche planifiée). L'équipe ISD garde l'accès complet.
const { stateOf } = require("./engagement");
const mongoose = require("mongoose");
async function loadContractEnd(offerId) {
  if (mongoose.connection.readyState !== 1) return null; // tests sans base : aucune fin connue
  return Contract.findOne({ offerId }).select("endedAt").lean();
}
async function missionLocked(offerId, now = new Date()) {
  const c = await module.exports.loadContractEnd(offerId);
  return !!c && stateOf(c, now) === "ended";
}
// Événement temps réel aux deux parties quand une fin prend effet immédiatement. La clé
// « locked:offer:<offre> » (ReminderLog) évite que le planificateur du calendrier le renvoie.
const lockedKey = (offerId) => `locked:offer:${String(offerId)}`;
function emitLocked(io, invoice) {
  if (!io || !invoice) return;
  for (const id of [invoice.family, invoice.provider]) if (id) io.to(`user:${String(id._id || id)}`).emit("mission:locked", { offerId: String(invoice.offerId) });
  if (mongoose.connection.readyState === 1) {
    require("../models/ReminderLog").create({ key: lockedKey(invoice.offerId) }).catch(() => {}); // déjà présente : rien à faire
  }
}

module.exports = { lockedKey, loadContractEnd, missionLocked, emitLocked, agreementSession, ensureInvoice, refreshInvoice, ensureContract, markPaid, buildTerms, invoiceRole, newReference, formatFCFA };
