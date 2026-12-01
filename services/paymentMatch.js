// Rapprochement des déclarations de paiement des familles avec le REGISTRE des paiements reçus
// (ReceivedPayment), seule source de vérité. Déclenché à la déclaration de la famille ET à chaque
// ajout / correction dans le registre (ordre indifférent) ; idempotent.
//
// Validation automatique seulement si TOUT est vrai :
//   1. identifiant famille === identifiant du registre (après normalisation casse / espaces) ;
//   2. même opérateur ;
//   3. montant reçu ≥ montant de la facture (trop-perçu noté et signalé à l'équipe) ;
//   4. reçu entre (création de la facture − 10 min) et (maintenant + 10 min) ;
//   5. entrée du registre non rapprochée, de confiance "high" ; facture en statut submitted ;
//   6. capture famille (empreinte du fichier ou de l'image normalisée) jamais déclarée pour une autre facture ;
//   + capture famille lisible, avec le même identifiant que celui déclaré et sans autre destinataire ;
//   + expéditeur CORROBORÉ : chiffres visibles du numéro = téléphone de la famille, ou nom lu = nom
//     de la famille (nom complet + prénom ou son initiale) — sinon revue manuelle (vol d'identifiant) ;
//   + entrée du registre non suspecte (même image qu'une capture de famille, reçu déjà chargé) ;
//   + identifiant déclaré par aucune autre facture en vérification (ref_conflict) ;
//   + aucun membre de l'équipe partie à la facture, ni auteur / correcteur de l'entrée du registre
//     partie à la facture.
// Verrous atomiques (findOneAndUpdate conditionnels) : un reçu ne règle jamais deux factures, et une
// facture ne passe « payée » qu'une fois (validation automatique OU manuelle, jamais les deux).
// Jamais de refus automatique : sinon la facture reste « à vérifier » avec ses raisons.
const Invoice = require("../models/Invoice");
const ReceivedPayment = require("../models/ReceivedPayment");
const PaymentProof = require("../models/PaymentProof");
const AdminLog = require("../models/AdminLog");
const User = require("../models/User");
const Notification = require("../models/Notification");
const payment = require("./payment");
const { normalizeRef, ocrEquivalent, isNearMatch, phoneMatches, localNumber, nameMatches } = require("./paymentParsers");

const WINDOW_MS = 10 * 60 * 1000;
// Trop-perçu au-delà duquel la validation n'est jamais automatique (erreur de saisie, montant d'un autre paiement…).
const OVERPAY_AUTO_MAX = 1000;
const SCAN_LIMIT = 500;

const REASON_LABELS = {
  receipt_not_found: "Aucun paiement reçu avec cet identifiant pour l'instant",
  amount_too_low: "Montant reçu inférieur au montant de la facture",
  operator_mismatch: "Opérateur différent de celui du paiement reçu",
  date_out_of_range: "Paiement reçu en dehors de la période de la facture",
  ref_near_match: "Identifiant presque identique à un paiement reçu (erreur de lecture possible) : à vérifier",
  low_confidence: "Paiement reçu lu avec une confiance faible : à confirmer dans le registre",
  proof_reused: "Capture ou identifiant déjà utilisé pour une autre facture",
  recipient_mismatch: "Sur la capture de la famille, le destinataire ne semble pas être le numéro ISD",
  self_involved: "Facture d'un membre de l'équipe, ou paiement saisi / corrigé par un membre de l'équipe concerné",
  sender_mismatch: "L'expéditeur du paiement reçu n'est pas le téléphone de la famille (peut-être un proche) : à vérifier",
  proof_ref_mismatch: "L'identifiant lu sur la capture de la famille diffère de celui qu'elle a saisi",
  proof_unreadable: "Capture de la famille illisible ou absente : vérifiez-la avant de valider",
  sender_unverified: "Expéditeur non vérifiable (nom ou numéro absent ou différent) : vérifiez",
  suspicious_receipt: "Reçu suspect (même image qu'une capture de famille ou reçu déjà chargé) : validation manuelle uniquement",
  ref_conflict: "Même identifiant déclaré par une autre famille",
  large_overpayment: "Montant reçu nettement supérieur au montant dû : vérifiez avant de valider",
  proof_inconsistent: "Reçu incohérent (date de la référence différente de la date du reçu) : possiblement modifié, à vérifier",
};
const reasonLabels = (codes) => (codes || []).map((code) => ({ code, label: REASON_LABELS[code] || code }));

const idOf = (v) => (v == null ? null : String(v._id || v));

// Chiffres visibles d'un expéditeur masqué (« 07 •• •• •• 12 ») ; null si c'est un nom.
function senderPhone(senderMasked) {
  const m = /\b(\d{2})\s*•(?:[\s•])*(\d{2})\b/.exec(String(senderMasked || ""));
  return m ? { masked: true, prefix: m[1], suffix: m[2] } : null;
}
// Toutes les personnes de l'équipe qui ont créé, corrigé ou confirmé une entrée du registre.
const teamOf = (rp) => [rp.createdBy, rp.confirmedBy, ...(rp.history || []).map((h) => h.by)].filter(Boolean).map(idOf);

// Raisons de non-validation (liste vide : validation automatique possible).
// Nom lisible dans un expéditeur saisi par l'équipe (« Awa Koné 07 •• •• •• 01 »).
const nameInMasked = (v) => String(v || "").replace(/\d+/g, " ").replace(/[•·]/g, " ").replace(/\s+/g, " ").trim();

// Expéditeur : "ok" (corroboré), "mismatch" (numéro lisible différent, nom non concordant), "unverified".
function senderCheck(rp, parties) {
  const phone = senderPhone(rp.senderMasked);
  const phoneOk = !!phone && !!localNumber(parties.familyPhone) && phoneMatches(phone, parties.familyPhone) === true;
  const name = rp.senderName || nameInMasked(rp.senderMasked);
  const nameOk = !!name && nameMatches(name, { firstName: parties.familyFirstName, lastName: parties.familyLastName });
  if (phoneOk || nameOk) return "ok";
  if (phone && localNumber(parties.familyPhone)) return "mismatch";
  return "unverified";
}

const DAY_MS = 24 * 60 * 60 * 1000;
const dayOf = (t) => Math.floor(t / DAY_MS);

// parties : { familyPhone, familyFirstName, familyLastName, adminInvolved } (lus en base) ;
// refConflict : même identifiant déclaré par une autre facture en vérification.
function evaluate({ invoice, proof, proofReused, exact, nearMatches = [], parties = {}, refConflict = false, now = new Date() }) {
  const reasons = [];
  const add = (r) => { if (!reasons.includes(r)) reasons.push(r); };
  const declared = normalizeRef(invoice.declaration?.transactionRef);
  if (!proof || proof.ocr?.status !== "done" || !proof.ocr?.transactionRef) add("proof_unreadable");
  // Capture image lue par OCR : confusions connues tolérées (O/0, A/4, G/6…) ; PDF (texte natif) : strict.
  else if (normalizeRef(proof.ocr.transactionRef) !== declared
    && !(proof.mime !== "application/pdf" && ocrEquivalent(proof.ocr.transactionRef, declared))) add("proof_ref_mismatch");
  if (proof?.ocr?.recipientMatch === false) add("recipient_mismatch");
  if (proof?.ocr?.inconsistent) add("proof_inconsistent");
  if (proofReused) add("proof_reused");
  if (parties.adminInvolved) add("self_involved");
  if (refConflict) add("ref_conflict");
  if (!exact) {
    add(nearMatches.length ? "ref_near_match" : "receipt_not_found");
    return reasons;
  }
  if (exact.invoiceId && idOf(exact.invoiceId) !== idOf(invoice._id)) add("proof_reused");
  if (exact.confidence !== "high") add("low_confidence");
  if (exact.operator !== invoice.declaration?.operator) add("operator_mismatch");
  if (!(exact.amount >= invoice.amount)) add("amount_too_low");
  else if (exact.amount - invoice.amount > OVERPAY_AUTO_MAX) add("large_overpayment");
  const at = exact.receivedAt ? new Date(exact.receivedAt).getTime() : NaN;
  const from = new Date(invoice.createdAt || 0).getTime() - WINDOW_MS;
  const to = now.getTime() + WINDOW_MS;
  // Date lue sans heure : comparée au jour près (la confiance faible bloque déjà l'automatique).
  const inRange = exact.receivedDateOnly
    ? at >= 0 && dayOf(at) >= dayOf(from) && dayOf(at) <= dayOf(to)
    : at >= from && at <= to;
  if (!inRange) add("date_out_of_range");
  if (teamOf(exact).some((id) => id === idOf(invoice.family) || id === idOf(invoice.provider))) add("self_involved");
  const sender = senderCheck(exact, parties);
  if (sender === "mismatch") add("sender_mismatch");
  else if (sender === "unverified") add("sender_unverified");
  if (exact.suspicious) add("suspicious_receipt");
  if (exact.inconsistent) add("proof_inconsistent");
  return reasons;
}

const stateOf = (reasons) => (reasons.length === 1 && reasons[0] === "receipt_not_found" ? "waiting_receipt" : "mismatch");

// Entrées du registre non rapprochées dont l'identifiant diffère d'un caractère (confusion OCR).
async function nearMatchesOf(ref) {
  if (!ref) return [];
  const pool = await ReceivedPayment.find({ invoiceId: null }).sort({ createdAt: -1 }).limit(SCAN_LIMIT).lean();
  return pool.filter((rp) => isNearMatch(ref, rp.transactionRef));
}

// Capture déclarée pour une AUTRE facture (même fichier, ou même image une fois normalisée).
async function proofReusedFor(proof, invoiceId) {
  if (!proof) return false;
  const or = [{ sha256: proof.sha256 }];
  if (proof.normSha256) or.push({ normSha256: proof.normSha256 });
  return (await PaymentProof.countDocuments({ $or: or, invoiceId: { $ne: invoiceId }, declaredAt: { $ne: null } })) > 0;
}

async function notifyAdmins(title, message, metadata) {
  try {
    const admins = await User.find({ isAdmin: true }).select("_id").lean();
    for (const a of admins) {
      await Notification.create({ userId: a._id, title, message, type: "system_alert", metadata }).catch((e) => console.error("notification équipe", e.message));
    }
  } catch (err) {
    console.error("notification équipe", err.message);
  }
}

// Passage atomique « submitted → paid » (validation automatique ou manuelle), puis markPaid inchangé
// pour le reste (garantie, récapitulatif, coordonnées, messages). Le document est lu AVANT la bascule
// et la bascule exige sa version : markPaid l'enregistre ensuite sans conflit.
// receivedPaymentId : entrée du registre attendue sur la facture (null : aucune).
// anyUnpaid (CinetPay) : depuis tout statut non payé, sans condition sur le registre (comportement
// du webhook inchangé, seulement rendu atomique).
async function settle(invoiceId, { method = "manual", by = null, io = null, receivedPaymentId = null, anyUnpaid = false } = {}) {
  const doc = await Invoice.findById(invoiceId);
  if (!doc || (anyUnpaid ? doc.status === "paid" : doc.status !== "submitted")) return { ok: false, status: doc?.status || null };
  const now = new Date();
  const filter = anyUnpaid
    ? { _id: doc._id, status: { $ne: "paid" } }
    : { _id: doc._id, status: "submitted", receivedPaymentId: receivedPaymentId || null };
  if (doc.__v !== undefined) filter.__v = doc.__v;
  const gate = await Invoice.findOneAndUpdate(filter, {
    $set: { status: "paid", method, paidAt: now, verifiedBy: by, verifiedAt: by ? now : null, rejectReason: null },
  }, { new: true }).lean();
  if (!gate) return { ok: false, status: "changed" };
  await payment.markPaid(doc, { method, by, io });
  return { ok: true, invoice: doc };
}

// Facture verrouillée sur un reçu : bascule atomique, journal, trop-perçu signalé.
async function finalize(invoiceId, io) {
  const inv = await Invoice.findById(invoiceId).lean();
  if (!inv || inv.status !== "submitted" || !inv.receivedPaymentId || !inv.autoValidated) return false;
  const r = await settle(invoiceId, { method: "manual", io, receivedPaymentId: inv.receivedPaymentId });
  if (!r.ok) return false;
  const rp = await ReceivedPayment.findById(inv.receivedPaymentId).lean().catch(() => null);
  try {
    await AdminLog.create({
      admin: null, action: "payment_auto_validated", invoice: inv._id,
      details: {
        reference: inv.reference, receivedPaymentId: idOf(inv.receivedPaymentId), proofId: idOf(inv.declaration?.proofId),
        overpaidBy: inv.overpaidBy || 0, registryCreatedBy: idOf(rp?.createdBy), registryConfirmedBy: idOf(rp?.confirmedBy), registrySource: rp?.source || null,
        // Origine exacte de la preuve côté ISD : relevé (identifiant + empreinte) ou reçu attesté.
        registryReceiptId: idOf(rp?.receiptId), registryStatementId: idOf(rp?.statementId), registryStatementSha256: rp?.statementSha256 || null,
        registryVerifiedOnIsdAccount: rp?.verifiedOnIsdAccount?.by ? { by: idOf(rp.verifiedOnIsdAccount.by), at: rp.verifiedOnIsdAccount.at } : null,
      },
    });
  } catch (err) {
    console.error("journal admin payment_auto_validated", err.message);
  }
  // Petit trop-perçu (≤ OVERPAY_AUTO_MAX) validé automatiquement : à VÉRIFIER, jamais un ordre de
  // remboursement (seule une validation manuelle déclenche l'avis « à rembourser »).
  if (inv.overpaidBy > 0) {
    await notifyAdmins("Trop-perçu à vérifier", `${payment.formatFCFA(inv.overpaidBy)} reçus en plus · ${inv.reference} (validation automatique)`, { offerId: inv.offerId, invoiceId: String(inv._id) });
  }
  return true;
}

// Libère un reçu pris par une facture qui n'a finalement pas été réglée par lui.
const releaseReceived = (rpId, invoiceId, now = new Date()) => ReceivedPayment.findOneAndUpdate(
  { _id: rpId, invoiceId },
  { $set: { invoiceId: null, matchedAt: null, overpaidBy: 0 }, $push: { history: { at: now, action: "released", invoiceId } } },
);

async function partiesOf(invoice) {
  const users = await User.find({ _id: { $in: [invoice.family, invoice.provider].filter(Boolean) } }).select("isAdmin phone firstName lastName").lean();
  const family = users.find((u) => idOf(u._id) === idOf(invoice.family));
  return {
    familyPhone: family?.phone || null, familyFirstName: family?.firstName || null, familyLastName: family?.lastName || null,
    adminInvolved: users.some((u) => u.isAdmin),
  };
}

// Rapprochement d'une facture. Renvoie { autoValidated, state, reasons }.
async function reconcileInvoice(invoiceId, { io = null, now = new Date() } = {}) {
  const invoice = await Invoice.findById(invoiceId).lean();
  if (!invoice) return { autoValidated: false, skipped: true };
  if (invoice.status === "paid") return { autoValidated: !!invoice.autoValidated, skipped: true };
  if (invoice.status !== "submitted") return { autoValidated: false, skipped: true };
  // Verrouillée sur un reçu mais pas encore réglée (échec en cours de route) : on termine.
  if (invoice.receivedPaymentId && invoice.autoValidated) {
    return { autoValidated: await finalize(invoice._id, io), state: null, reasons: [] };
  }
  if (invoice.receivedPaymentId) return { autoValidated: false, skipped: true };

  const ref = normalizeRef(invoice.declaration?.transactionRef);
  const proof = invoice.declaration?.proofId ? await PaymentProof.findById(invoice.declaration.proofId).lean() : null;
  const [proofReused, exact, parties, conflicts] = await Promise.all([
    proofReusedFor(proof, invoice._id),
    ref ? ReceivedPayment.findOne({ transactionRef: ref }).lean() : null,
    partiesOf(invoice),
    ref ? Invoice.countDocuments({ _id: { $ne: invoice._id }, "declaration.transactionRef": invoice.declaration.transactionRef, status: "submitted" }) : 0,
  ]);
  const nearMatches = exact ? [] : await nearMatchesOf(ref);
  let reasons = evaluate({ invoice, proof, proofReused, exact, nearMatches, parties, refConflict: conflicts > 0, now });

  if (!reasons.length) {
    const overpaidBy = Math.max(0, exact.amount - invoice.amount);
    // Verrou 1 : le reçu (jamais deux factures).
    const claimed = await ReceivedPayment.findOneAndUpdate(
      { _id: exact._id, invoiceId: null, confidence: "high" },
      { $set: { invoiceId: invoice._id, matchedAt: now, overpaidBy, senderName: null }, $push: { history: { at: now, action: "matched", invoiceId: invoice._id } } },
      { new: true },
    ).lean();
    if (claimed) {
      // Verrou 2 : la facture (toujours en vérification, même déclaration, pas encore rapprochée).
      const locked = await Invoice.findOneAndUpdate(
        { _id: invoice._id, status: "submitted", receivedPaymentId: null, "declaration.transactionRef": invoice.declaration.transactionRef },
        { $set: { receivedPaymentId: exact._id, autoValidated: true, overpaidBy, review: { state: null, reasons: [], checkedAt: now } } },
        { new: true },
      ).lean();
      if (!locked) {
        await releaseReceived(exact._id, invoice._id, now);
        return { autoValidated: false, skipped: true };
      }
      return { autoValidated: await finalize(invoice._id, io), state: null, reasons: [] };
    }
    reasons = ["proof_reused"]; // reçu pris entre-temps par une autre facture
  }

  const state = stateOf(reasons);
  await Invoice.updateOne(
    { _id: invoice._id, status: "submitted", receivedPaymentId: null },
    { $set: { review: { state, reasons, checkedAt: now } } },
  );
  return { autoValidated: false, state, reasons };
}

// Après un ajout / une correction dans le registre : factures en vérification concernées
// (identifiant identique, ou presque identique pour mettre à jour la suggestion à l'équipe).
// Renvoie { matched: { invoiceReference } | null }.
async function reconcileReceived(receivedId, { io = null, now = new Date() } = {}) {
  const rp = await ReceivedPayment.findById(receivedId).lean();
  if (!rp) return { matched: null };
  if (rp.invoiceId) {
    const inv = await Invoice.findById(rp.invoiceId).select("reference").lean();
    return { matched: inv ? { invoiceReference: inv.reference } : null };
  }
  const pending = await Invoice.find({ status: "submitted", receivedPaymentId: null }).sort({ updatedAt: 1 }).limit(SCAN_LIMIT).lean();
  const concerned = pending.filter((inv) => {
    const ref = normalizeRef(inv.declaration?.transactionRef);
    return ref && (ref === rp.transactionRef || isNearMatch(ref, rp.transactionRef));
  });
  let matched = null;
  for (const inv of concerned) {
    const r = await reconcileInvoice(inv._id, { io, now });
    if (r.autoValidated && !matched) matched = { invoiceReference: inv.reference };
  }
  return { matched };
}

// Autres factures en vérification ayant déclaré le même identifiant : réévaluées (ref_conflict).
async function reconcileRefPeers(invoiceId, ref, { io = null, now = new Date() } = {}) {
  if (!ref) return;
  const peers = await Invoice.find({ _id: { $ne: invoiceId }, "declaration.transactionRef": ref, status: "submitted" }).select("_id").limit(20).lean();
  for (const p of peers) await reconcileInvoice(p._id, { io, now });
}

// Validation MANUELLE par l'équipe (route existante) : l'entrée du registre de même identifiant,
// si elle existe et n'est rattachée à rien, est rattachée atomiquement à la facture ; sinon un
// avertissement accompagne la validation. Renvoie { ok, status?, warnings, receivedPaymentId }.
const WARNINGS = {
  no_received_payment: "Aucun paiement reçu avec cet identifiant dans le registre : vérifiez le compte Mobile Money ISD.",
  received_payment_taken: "Le paiement reçu de même identifiant est déjà rattaché à une autre facture.",
  amount_too_low: "Le paiement reçu rattaché est inférieur au montant de la facture.",
  suspicious_receipt: "Le paiement reçu rattaché provient d'un reçu suspect (même image qu'une capture de famille ou reçu déjà chargé).",
};
async function confirmManual(invoiceId, { by, io = null, now = new Date() } = {}) {
  const inv = await Invoice.findById(invoiceId).lean();
  if (!inv || inv.status !== "submitted") return { ok: false, status: inv?.status || null, warnings: [] };
  const warnings = [];
  const warn = (code) => warnings.push({ code, message: WARNINGS[code] });
  let rpId = inv.receivedPaymentId || null;
  let claimedHere = false;
  const ref = normalizeRef(inv.declaration?.transactionRef);
  if (!rpId && ref) {
    const rp = await ReceivedPayment.findOne({ transactionRef: ref }).lean();
    if (!rp) warn("no_received_payment");
    else if (rp.invoiceId && idOf(rp.invoiceId) !== idOf(inv._id)) warn("received_payment_taken");
    else {
      const overpaidBy = Math.max(0, rp.amount - inv.amount);
      const claimed = await ReceivedPayment.findOneAndUpdate(
        { _id: rp._id, invoiceId: null },
        { $set: { invoiceId: inv._id, matchedAt: now, overpaidBy, senderName: null }, $push: { history: { at: now, by, action: "matched", invoiceId: inv._id } } },
        { new: true },
      ).lean();
      if (!claimed) warn("received_payment_taken");
      else {
        const locked = await Invoice.findOneAndUpdate(
          { _id: inv._id, status: "submitted", receivedPaymentId: null },
          { $set: { receivedPaymentId: rp._id, overpaidBy } },
          { new: true },
        ).lean();
        if (!locked) {
          await releaseReceived(rp._id, inv._id, now);
          return { ok: false, status: "changed", warnings };
        }
        rpId = rp._id;
        claimedHere = true;
        if (rp.amount < inv.amount) warn("amount_too_low");
        if (rp.suspicious) warn("suspicious_receipt");
      }
    }
  }
  const r = await settle(inv._id, { method: "manual", by, io, receivedPaymentId: rpId });
  if (r.ok) {
    const fresh = await Invoice.findById(inv._id).select("overpaidBy reference offerId").lean();
    if (fresh?.overpaidBy > 0) {
      await notifyAdmins("Trop-perçu à rembourser", `${payment.formatFCFA(fresh.overpaidBy)} à rembourser · ${fresh.reference}`, { offerId: fresh.offerId, invoiceId: String(inv._id) });
    }
  }
  if (!r.ok && claimedHere) {
    await Invoice.updateOne({ _id: inv._id, status: "submitted", receivedPaymentId: rpId }, { $set: { receivedPaymentId: null, overpaidBy: 0 } });
    await releaseReceived(rpId, inv._id, now);
  }
  return { ok: r.ok, status: r.status, warnings, receivedPaymentId: rpId };
}

// Reprise (planificateur) : factures verrouillées sur un reçu mais jamais finalisées (arrêt du
// serveur ou erreur entre le verrou et la bascule). Renvoie le nombre de factures réglées.
async function resumeLocked({ io = null } = {}) {
  const stuck = await Invoice.find({ status: "submitted", autoValidated: true, receivedPaymentId: { $ne: null } }).select("_id").limit(100).lean();
  let done = 0;
  for (const { _id } of stuck) {
    try {
      if (await finalize(_id, io)) done += 1;
    } catch (err) {
      console.error("reprise validation automatique :", err?.name || "erreur", err?.code || "");
    }
  }
  return done;
}

module.exports = {
  reconcileInvoice, reconcileReceived, reconcileRefPeers, confirmManual, senderCheck, settle, resumeLocked, evaluate, nearMatchesOf, proofReusedFor,
  notifyAdmins, senderPhone, REASON_LABELS, reasonLabels, WARNINGS, WINDOW_MS, OVERPAY_AUTO_MAX,
};
