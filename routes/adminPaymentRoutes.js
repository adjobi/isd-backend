// Espace ISD — paiements Mobile Money reçus (monté par routes/adminRoutes.js sous /api/admin/payments,
// donc derrière auth + adminOnly : administrateur relu en base, session courte, double authentification).
//   POST   /receipts               capture du téléphone ISD → OCR → transactions du registre
//   GET    /receipts/:id/image     image du reçu (journalisé)
//   GET    /proofs/:id/image       capture envoyée par une famille (journalisé)
//   GET    /received?state=&page=  registre (unmatched | matched | low | overpaid)
//   POST   /received               saisie manuelle d'un paiement reçu
//   PUT    /received/:id           correction / confirmation (confiance → high)
//   DELETE /received/:id           seulement si non rapproché
//   GET    /review                 paiements déclarés non validés : raisons, capture famille, candidats
//   POST   /statements             relevé marchand CSV / XLSX → colonnes détectées + aperçu
//   POST   /statements/:id/preview aperçu recalculé avec un autre mapping
//   POST   /statements/:id/import  import des paiements entrants réussis dans le registre
// Toute modification du registre relance le rapprochement (services/paymentMatch.js).
const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
// Monté derrière auth + adminOnly (routes/adminRoutes.js) : toute écriture demande le droit « paiements ».
const { requireRight } = require("../middleware/admin");
const paymentsRight = requireRight("payments");
router.use((req, res, next) => (req.method === "GET" ? next() : paymentsRight(req, res, next)));
const Invoice = require("../models/Invoice");
const User = require("../models/User");
const AdminLog = require("../models/AdminLog");
const PaymentProof = require("../models/PaymentProof");
const PaymentReceipt = require("../models/PaymentReceipt");
const ReceivedPayment = require("../models/ReceivedPayment");
const MerchantStatement = require("../models/MerchantStatement");
const statements = require("../services/statementImport");
const paymentOcr = require("../services/paymentOcr");
const paymentMatch = require("../services/paymentMatch");
const parsers = require("../services/paymentParsers");
const { encryptBytes, decryptBytes } = require("../utils/identityCrypto");
const imageUpload = require("../middleware/imageUpload");
const { statementUpload } = require("../middleware/imageUpload");
const rateLimit = require("../middleware/rateLimit");

const OPERATORS = parsers.OPERATORS;
const PAGE_SIZE = 50;
const RECEIPT_DAYS = 90;

router.param("id", (req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ message: "Identifiant invalide" });
  return next();
});

const serverError = (res, err) => {
  console.error("admin paiements :", err?.name || "erreur", err?.code || "");
  return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
};
const audit = async (req, action, details = {}, invoice = null) => {
  try {
    await AdminLog.create({ admin: req.user.id, action, invoice, details, ip: req.ip || "" });
  } catch (err) {
    console.error("journal admin", action, err.message);
  }
};

// ---------- Forme commune d'une entrée du registre ----------
async function invoiceRefs(items) {
  const ids = [...new Set(items.map((r) => r.invoiceId).filter(Boolean).map(String))];
  if (!ids.length) return new Map();
  const list = await Invoice.find({ _id: { $in: ids } }).select("reference").lean();
  return new Map(list.map((i) => [String(i._id), i.reference]));
}
const serializeReceived = (r, refs = new Map()) => ({
  _id: r._id, operator: r.operator, transactionRef: r.transactionRef, amount: r.amount, receivedAt: r.receivedAt,
  senderMasked: r.senderMasked || null, confidence: r.confidence, source: r.source, receiptId: r.receiptId || null,
  invoiceId: r.invoiceId || null, invoiceReference: r.invoiceId ? refs.get(String(r.invoiceId)) || null : null,
  overpaidBy: r.overpaidBy || 0, matchedAt: r.matchedAt || null, createdAt: r.createdAt,
  suspicious: r.suspicious || null, suspiciousOverridden: !!r.suspiciousOverride?.by, receivedDateOnly: !!r.receivedDateOnly,
  statementId: r.statementId || null, inconsistent: !!r.inconsistent, lowReason: r.lowReason || null,
  verifiedOnIsdAccount: r.verifiedOnIsdAccount?.by ? { at: r.verifiedOnIsdAccount.at } : null,
});
async function receivedView(id, matched) {
  const r = await ReceivedPayment.findById(id).lean();
  if (!r) return null;
  const refs = await invoiceRefs([r]);
  const ref = r.invoiceId ? refs.get(String(r.invoiceId)) : null;
  return { received: serializeReceived(r, refs), matched: ref ? { invoiceReference: ref } : matched || null };
}

// ---------- Saisie / correction : validation des champs ----------
// Expéditeur : seuls 2 premiers et 2 derniers chiffres d'un numéro restent ; 40 caractères.
function maskSender(v) {
  if (v == null || v === "") return { value: null };
  if (typeof v !== "string") return { error: "Expéditeur invalide" };
  const t = v.replace(/\s+/g, " ").trim()
    .replace(/\+?\d(?:[\s.]?\d){5,}/g, (m) => { const d = (parsers.localNumber(m) || m.replace(/\D/g, "")); return `${d.slice(0, 2)} •• •• •• ${d.slice(-2)}`; })
    .replace(/\S+@\S+/g, "•••");
  if (t.length > 60) return { error: "Expéditeur : 60 caractères au plus" };
  return { value: t || null };
}
function readReceived(body, { partial = false, now = new Date() } = {}) {
  const b = body || {};
  const errors = {};
  const value = {};
  const has = (k) => b[k] !== undefined;
  if (!partial || has("operator")) {
    if (!OPERATORS.includes(b.operator)) errors.operator = "Choisissez l'opérateur";
    else value.operator = b.operator;
  }
  if (!partial || has("transactionRef")) {
    const ref = typeof b.transactionRef === "string" ? parsers.normalizeRef(b.transactionRef) : "";
    if (!/^[A-Z0-9.\-_]{4,40}$/.test(ref)) errors.transactionRef = "Identifiant invalide (lettres et chiffres, 4 à 40 caractères)";
    else value.transactionRef = ref;
  }
  if (!partial || has("amount")) {
    const a = typeof b.amount === "string" && /^\d+$/.test(b.amount.trim()) ? Number(b.amount) : b.amount;
    if (!Number.isInteger(a) || a < 1 || a > 10000000) errors.amount = "Montant invalide (FCFA, nombre entier)";
    else value.amount = a;
  }
  if (!partial || has("receivedAt")) {
    const d = typeof b.receivedAt === "string" && /^\d{4}-\d{2}-\d{2}T/.test(b.receivedAt) ? new Date(b.receivedAt) : null;
    if (!d || Number.isNaN(d.getTime())) errors.receivedAt = "Date et heure de réception invalides (ISO 8601)";
    else if (d.getTime() > now.getTime() + paymentMatch.WINDOW_MS) errors.receivedAt = "Date de réception dans le futur";
    else if (d.getTime() < now.getTime() - 400 * 86400000) errors.receivedAt = "Date de réception trop ancienne";
    else value.receivedAt = d;
  }
  if (has("senderMasked")) {
    const s = maskSender(b.senderMasked);
    if (s.error) errors.senderMasked = s.error;
    else value.senderMasked = s.value;
  }
  if (has("confidence") && b.confidence !== "high") errors.confidence = "Seule la confirmation (confiance « high ») est possible";
  return Object.keys(errors).length ? { errors } : { value };
}

// ================================
// REÇUS (captures du téléphone ISD)
// ================================
const receiptLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 30, key: (req) => (req.user?.id ? `receipt:${req.user.id}` : null),
  message: "Trop de reçus chargés en une heure. Réessayez plus tard.",
});

router.post("/receipts", receiptLimiter, imageUpload, async (req, res) => {
  try {
    const hint = req.upload.fields.operator;
    if (hint !== undefined && !OPERATORS.includes(hint)) return res.status(400).json({ message: "Opérateur inconnu", errors: { operator: "Opérateur inconnu" } });
    const result = await paymentOcr.analyze(req.upload.buf, { pool: "team" });
    if (result.error) return res.status(400).json({ message: result.error, errors: { image: result.error } });
    if (result.busy) return res.status(503).json({ message: "Lecture des captures très demandée : réessayez dans un instant." });

    const _id = new mongoose.Types.ObjectId();
    const file = encryptBytes(result.stored.buf, _id, "payment_receipt");
    if (!file) return res.status(503).json({ message: "Chargement de reçu indisponible : clé de chiffrement absente." });
    const now = new Date();
    const rawLen = result.ocr.text.length;
    const parsed = result.ocr.status === "done"
      ? parsers.parseTransactions(result.ocr.text, { operatorHint: hint || null, isdNumber: process.env.ISD_MOBILE_MONEY_NUMBER })
      : [];
    result.ocr.text = null; // le texte lu n'est jamais conservé

    // Même image qu'une capture de famille, ou reçu déjà chargé : transactions en confiance faible.
    const sameImage = { $or: [{ sha256: result.sha256 }, { normSha256: result.normSha256 }] };
    let suspicious = null;
    if (await PaymentProof.countDocuments(sameImage) > 0) suspicious = "same_as_family_proof";
    else if (await PaymentReceipt.countDocuments(sameImage) > 0) suspicious = "already_uploaded";

    await PaymentReceipt.create({
      _id, uploadedBy: req.user.id, file, hasFile: true, mime: result.stored.mime, size: result.stored.buf.length,
      sha256: result.sha256, normSha256: result.normSha256, ocr: { status: result.ocr.status, at: now, rawLen }, suspicious,
      deleteAfter: new Date(now.getTime() + RECEIPT_DAYS * 86400000),
    });

    // Paiements REÇUS seulement ; sans identifiant, rien n'est enregistré (saisie manuelle).
    // Reçu PAYEUR (Wave « Reçu de Transaction », PDF Orange MERCHPAY…) : entrant pour ISD seulement si
    // son bénéficiaire est ISD (numéro ISD ou ISD_MERCHANT_NAMES : direction "in"), sinon ignoré.
    // Transaction en échec ou annulée : ignorée.
    // Reçu payeur dont le bénéficiaire n'est pas encore reconnu (ISD_MERCHANT_NAMES vide, nom marchand
    // inconnu) : enregistré en « low » (payer_receipt) pour que l'équipe l'atteste, plutôt qu'ignoré sans
    // explication. Bénéficiaire clairement autre (recipientMatch false) : toujours ignoré.
    const payerUnknown = (t) => t.structured && t.payerReceipt !== false && t.recipientMatch === null;
    const usable = parsed
      .filter((t) => (t.direction !== "out" || payerUnknown(t)) && t.status !== "failed" && t.transactionRef && t.amount && t.operator)
      .map((t) => (payerUnknown(t) ? { ...t, payerReceipt: true } : t));
    const transactions = [];
    const ids = [];
    for (const t of usable) {
      let entry = await ReceivedPayment.findOne({ transactionRef: t.transactionRef }).lean();
      let duplicate = !!entry;
      if (!entry) {
        try {
          entry = (await ReceivedPayment.create({
            operator: t.operator, transactionRef: t.transactionRef, amount: t.amount, receivedAt: t.receivedAt,
            senderMasked: t.senderMasked, senderName: t.senderName, receivedDateOnly: t.receivedDateOnly, suspicious, inconsistent: !!t.inconsistent,
            // Reçu PAYEUR (acheteur / expéditeur / « vous avez payé » / bénéficiaire reconnu) : jamais
            // « high » d'office ; l'équipe doit attester l'avoir vu sur le compte ISD (PUT verifiedOnIsdAccount).
            source: "ocr", receiptId: _id, confidence: suspicious || t.payerReceipt ? "low" : t.confidence, createdBy: req.user.id,
            lowReason: t.payerReceipt ? "payer_receipt" : null,
            history: [{ at: now, by: req.user.id, action: "created" }],
          }));
          entry = typeof entry.toObject === "function" ? entry.toObject() : entry;
        } catch (err) {
          if (err?.code !== 11000) throw err;
          entry = await ReceivedPayment.findOne({ transactionRef: t.transactionRef }).lean();
          duplicate = true;
        }
      }
      if (!duplicate) ids.push(entry._id);
      // Idempotent ; une entrée "low" n'est jamais rapprochée (seules les raisons des factures changent).
      const { matched } = await paymentMatch.reconcileReceived(entry._id, { io: req.app.get("io") });
      transactions.push({
        id: entry._id, operator: entry.operator, transactionRef: entry.transactionRef, amount: entry.amount,
        receivedAt: entry.receivedAt, senderMasked: entry.senderMasked || null, confidence: entry.confidence,
        matched, duplicate, suspicious: entry.suspicious || suspicious || null, inconsistent: !!entry.inconsistent, lowReason: entry.lowReason || null,
      });
    }
    if (ids.length) await PaymentReceipt.updateOne({ _id }, { $set: { transactions: ids } });
    await audit(req, "receipt_uploaded", { receiptId: String(_id), ocr: result.ocr.status, read: parsed.length, created: ids.length, suspicious });
    const failedMessage = result.ocr.message ? `${result.ocr.message}.` : "Lecture impossible : saisissez le paiement manuellement.";
    return res.status(201).json({
      receiptId: _id, kind: result.kind === "pdf" ? "pdf" : "image", mime: result.stored.mime,
      ocr: { status: result.ocr.status }, suspicious, transactions, ignored: parsed.length - usable.length,
      ...(result.ocr.status !== "done" ? { message: failedMessage } : {}),
    });
  } catch (err) {
    return serverError(res, err);
  }
});

// Images (journalisées avant d'être montrées ; journal indisponible → rien n'est montré).
// PDF : texte extrait à la volée (jamais stocké) ; les octets d'origine seulement avec ?original=1
// (usage probatoire, journalisé comme tel) — un PDF n'est jamais rendu par défaut.
async function sendImage(req, res, Model, field, action) {
  const doc = await Model.findById(req.params.id).select("+file").lean();
  if (!doc) return res.status(404).json({ message: "Capture introuvable" });
  if (!doc.hasFile || !doc.file) return res.status(410).json({ message: "Capture supprimée (conservation limitée)." });
  const isPdfDoc = doc.mime === "application/pdf";
  const original = isPdfDoc && req.query.original === "1";
  try {
    await AdminLog.create({ admin: req.user.id, action, invoice: doc.invoiceId || null, details: { id: String(doc._id), ...(isPdfDoc ? { pdf: true, original } : {}) }, ip: req.ip || "" });
  } catch (err) {
    console.error("journal admin", action, err.message);
    return res.status(503).json({ message: "Journal indisponible : image non affichée. Réessayez dans un instant." });
  }
  const buf = decryptBytes(doc.file, doc._id, field);
  if (!buf) return res.status(503).json({ message: "Image illisible : clé de chiffrement absente ou modifiée." });
  res.set("Cache-Control", "no-store");
  const dataUrl = `data:${doc.mime};base64,${buf.toString("base64")}`;
  if (!isPdfDoc) return res.json({ kind: "image", image: dataUrl, mime: doc.mime });
  const view = await paymentOcr.pdfView(buf, { pool: "team" });
  if (view.busy) return res.status(503).json({ message: "Lecture très demandée : réessayez dans un instant." });
  return res.json({ ...view, mime: doc.mime, ...(original ? { file: dataUrl } : {}) });
}
router.get("/receipts/:id/image", (req, res) => sendImage(req, res, PaymentReceipt, "payment_receipt", "payment_receipt_viewed").catch((err) => serverError(res, err)));
router.get("/proofs/:id/image", (req, res) => sendImage(req, res, PaymentProof, "payment_proof", "payment_proof_viewed").catch((err) => serverError(res, err)));

// ================================
// REGISTRE DES PAIEMENTS REÇUS
// ================================
const STATE_FILTERS = {
  unmatched: { invoiceId: null, confidence: "high" },
  matched: { invoiceId: { $ne: null } },
  low: { invoiceId: null, confidence: "low" },
  overpaid: { overpaidBy: { $gt: 0 } },
};

router.get("/received", async (req, res) => {
  try {
    const state = Object.keys(STATE_FILTERS).includes(req.query.state) ? req.query.state : "unmatched";
    const page = Math.min(1000, Math.max(1, Number.parseInt(req.query.page, 10) || 1));
    const rows = await ReceivedPayment.find(STATE_FILTERS[state]).sort({ receivedAt: -1, createdAt: -1 })
      .skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE + 1).lean();
    const items = rows.slice(0, PAGE_SIZE);
    const refs = await invoiceRefs(items);
    return res.json({ state, received: items.map((r) => serializeReceived(r, refs)), page, hasMore: rows.length > PAGE_SIZE });
  } catch (err) {
    return serverError(res, err);
  }
});

router.post("/received", async (req, res) => {
  try {
    const input = readReceived(req.body);
    if (input.errors) return res.status(400).json({ message: Object.values(input.errors)[0], errors: input.errors });
    const now = new Date();
    let entry;
    try {
      entry = await ReceivedPayment.create({
        ...input.value, source: "manual", confidence: "high", createdBy: req.user.id, confirmedBy: req.user.id,
        history: [{ at: now, by: req.user.id, action: "created" }],
      });
    } catch (err) {
      if (err?.code === 11000) return res.status(409).json({ message: "Cet identifiant de transaction est déjà dans le registre.", errors: { transactionRef: "Déjà enregistré" } });
      throw err;
    }
    await audit(req, "received_payment_created", { receivedPaymentId: String(entry._id), operator: entry.operator, amount: entry.amount });
    const { matched } = await paymentMatch.reconcileReceived(entry._id, { io: req.app.get("io") });
    return res.status(201).json(await receivedView(entry._id, matched));
  } catch (err) {
    return serverError(res, err);
  }
});

router.put("/received/:id", async (req, res) => {
  try {
    const input = readReceived(req.body, { partial: true });
    if (input.errors) return res.status(400).json({ message: Object.values(input.errors)[0], errors: input.errors });
    const before = await ReceivedPayment.findById(req.params.id).lean();
    if (!before) return res.status(404).json({ message: "Paiement introuvable" });
    if (before.invoiceId) return res.status(409).json({ message: "Ce paiement est déjà rapproché d'une facture : il ne peut plus être modifié." });
    // Reçu suspect : confirmation seulement avec une dérogation explicite (journalisée). Même alors,
    // la facture passe en revue (suspicious_receipt) : la validation reste le geste « Valider ».
    const override = req.body?.overrideSuspicious === true;
    if (before.suspicious && !override && !before.suspiciousOverride?.by) {
      return res.status(409).json({
        code: "suspicious_receipt",
        message: "Reçu suspect (même image qu'une capture de famille ou reçu déjà chargé) : confirmez explicitement avec « overrideSuspicious ».",
      });
    }
    // Reçu payeur : « high » seulement si l'équipe atteste l'avoir vu sur le compte / portail ISD.
    const payerPending = before.lowReason === "payer_receipt" && !before.verifiedOnIsdAccount?.by;
    if (payerPending && req.body?.verifiedOnIsdAccount !== true) {
      return res.status(409).json({
        code: "payer_receipt",
        message: "Reçu côté payeur : confirmez l'avoir vu sur le compte ou le portail marchand ISD (« verifiedOnIsdAccount »).",
      });
    }
    const now = new Date();
    const fields = Object.keys(input.value);
    const set = { ...input.value, confidence: "high", confirmedBy: req.user.id };
    if (payerPending) set.verifiedOnIsdAccount = { by: req.user.id, at: now };
    if (input.value.receivedAt) set.receivedDateOnly = false;
    const overriding = before.suspicious && override && !before.suspiciousOverride?.by;
    if (overriding) set.suspiciousOverride = { by: req.user.id, at: now };
    if (!set.receivedAt && !before.receivedAt) return res.status(400).json({ message: "Indiquez la date et l'heure de réception", errors: { receivedAt: "Obligatoire pour confirmer" } });
    let entry;
    try {
      // Conditionnel : jamais sur une entrée rapprochée entre-temps.
      entry = await ReceivedPayment.findOneAndUpdate(
        { _id: before._id, invoiceId: null },
        { $set: set, $push: { history: { $each: [
          ...(overriding ? [{ at: now, by: req.user.id, action: "suspicion_overridden", fields: [] }] : []),
          ...(payerPending ? [{ at: now, by: req.user.id, action: "verified_on_isd_account", fields: [] }] : []),
          { at: now, by: req.user.id, action: before.confidence === "low" ? "confirmed" : "updated", fields },
        ] } } },
        { new: true },
      ).lean();
    } catch (err) {
      if (err?.code === 11000) return res.status(409).json({ message: "Cet identifiant de transaction est déjà dans le registre.", errors: { transactionRef: "Déjà enregistré" } });
      throw err;
    }
    if (!entry) return res.status(409).json({ message: "Ce paiement vient d'être rapproché d'une facture." });
    // Valeurs avant / après (journal interne de l'équipe).
    const pick = (r) => Object.fromEntries(["operator", "transactionRef", "amount", "receivedAt", "senderMasked", "confidence"].map((k) => [k, r[k] ?? null]));
    await audit(req, "received_payment_updated", {
      receivedPaymentId: String(entry._id), fields, confirmed: before.confidence === "low", before: pick(before), after: pick(entry),
      ...(overriding ? { overrideSuspicious: true, suspicious: before.suspicious } : {}),
      ...(payerPending ? { verifiedOnIsdAccount: true, verifiedAt: now } : {}),
    });
    const { matched } = await paymentMatch.reconcileReceived(entry._id, { io: req.app.get("io") });
    return res.json(await receivedView(entry._id, matched));
  } catch (err) {
    return serverError(res, err);
  }
});

router.delete("/received/:id", async (req, res) => {
  try {
    const entry = await ReceivedPayment.findById(req.params.id).lean();
    if (!entry) return res.status(404).json({ message: "Paiement introuvable" });
    if (entry.invoiceId) return res.status(409).json({ message: "Ce paiement est rapproché d'une facture : il ne peut pas être supprimé." });
    const r = await ReceivedPayment.deleteOne({ _id: entry._id, invoiceId: null });
    if (!r?.deletedCount) return res.status(409).json({ message: "Ce paiement vient d'être rapproché d'une facture." });
    await audit(req, "received_payment_deleted", { receivedPaymentId: String(entry._id), operator: entry.operator, transactionRef: entry.transactionRef, amount: entry.amount });
    return res.json({ message: "Paiement retiré du registre", deleted: true });
  } catch (err) {
    return serverError(res, err);
  }
});

// ================================
// PAIEMENTS À VÉRIFIER (déclarés, non validés automatiquement) ; Valider / Refuser inchangés
// ================================
async function candidatesFor(inv) {
  const ref = parsers.normalizeRef(inv.declaration?.transactionRef);
  const out = new Map();
  const add = (r, why) => { if (!out.has(String(r._id))) out.set(String(r._id), { ...r, why }); };
  const exact = ref ? await ReceivedPayment.findOne({ transactionRef: ref }).lean() : null;
  if (exact) add(exact, "same_ref");
  for (const r of await paymentMatch.nearMatchesOf(ref)) add(r, "near_ref");
  const from = new Date(new Date(inv.createdAt || 0).getTime() - paymentMatch.WINDOW_MS);
  const similar = await ReceivedPayment.find({ invoiceId: null, amount: { $gte: inv.amount }, receivedAt: { $gte: from } })
    .sort({ receivedAt: -1 }).limit(5).lean();
  for (const r of similar) add(r, "same_amount");
  return [...out.values()].slice(0, 8).map((r) => ({
    _id: r._id, operator: r.operator, transactionRef: r.transactionRef, amount: r.amount, receivedAt: r.receivedAt,
    confidence: r.confidence, senderMasked: r.senderMasked || null, matched: !!r.invoiceId, why: r.why, suspicious: r.suspicious || null,
  }));
}

router.get("/review", async (req, res) => {
  try {
    const invoices = await Invoice.find({ status: "submitted", autoValidated: { $ne: true } }).sort({ updatedAt: 1 }).limit(100).lean();
    const list = await Promise.all(invoices.map(async (inv) => {
      const [family, proof] = await Promise.all([
        User.findById(inv.family).select("firstName lastName").lean(),
        inv.declaration?.proofId ? PaymentProof.findById(inv.declaration.proofId).lean() : null,
      ]);
      const reused = await paymentMatch.proofReusedFor(proof, inv._id);
      const reasons = inv.review?.reasons || [];
      return {
        _id: inv._id, offerId: inv.offerId, reference: inv.reference, amount: inv.amount, createdAt: inv.createdAt,
        family: family ? { firstName: family.firstName, lastName: family.lastName } : null,
        declaration: inv.declaration, declarationCount: inv.declarationCount || 0,
        reasons, reasonLabels: paymentMatch.reasonLabels(reasons), state: inv.review?.state || null, checkedAt: inv.review?.checkedAt || null,
        proof: proof ? { _id: proof._id, ocr: proof.ocr, hasImage: !!proof.hasFile, reused } : null,
        candidates: await candidatesFor(inv),
      };
    }));
    return res.json({ invoices: list });
  } catch (err) {
    return serverError(res, err);
  }
});

// ================================
// RELEVÉS DU COMPTE MARCHAND (CSV / XLSX)
// ================================
const STATEMENT_DAYS = 90;
const PREVIEW_ROWS = 20;
const MAX_STORED_JSON = 12 * 1024 * 1024; // sous la limite de 16 Mo d'un document
const statementLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 20, key: (req) => (req.user?.id ? `statement:${req.user.id}` : null),
  message: "Trop de relevés chargés en une heure. Réessayez plus tard.",
});
const readOperator = (v) => (v === undefined || v === null || v === "" ? { value: null } : OPERATORS.includes(v) ? { value: v } : { error: "Opérateur inconnu" });

const statementActionLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 30, key: (req) => (req.user?.id ? `statement-action:${req.user.id}` : null),
  message: "Trop d'aperçus ou d'imports de relevé en une heure. Réessayez plus tard.",
});
const IMPORT_LOCK_MS = 10 * 60 * 1000;

function previewOf(rows, layout, mapping, operator, successfulIncomingOnly = false) {
  const all = statements.interpretAll(rows, layout, mapping, { operator, successfulIncomingOnly });
  const ok = all.filter((x) => x.row.ok);
  return {
    mapping,
    rows: all.slice(0, PREVIEW_ROWS).map((x) => statements.previewRow(x.row, x.line)),
    total: all.length,
    importable: ok.length,
    ignored: all.length - ok.length,
    low: ok.filter((x) => x.row.confidence === "low").length,
    ...statements.unrecognizedOf(all),
    // Sans colonne de statut ou de sens : « high » seulement avec l'attestation successfulIncomingOnly.
    needsSuccessfulIncomingOnly: !(mapping.status && mapping.direction),
  };
}

// Relevé chargé, non importé et encore conservé : { doc, rows, layout } ; sinon 404 / 409 / 410 envoyé.
async function loadStatement(req, res) {
  const doc = await MerchantStatement.findById(req.params.id).select("+rows").lean();
  if (!doc) { res.status(404).json({ message: "Relevé introuvable" }); return null; }
  if (doc.status === "imported") { res.status(409).json({ message: "Ce relevé a déjà été importé." }); return null; }
  if (!doc.hasRows || !doc.rows || new Date(doc.deleteAfter) <= new Date()) {
    res.status(410).json({ message: "Relevé expiré (conservé 90 jours) : chargez-le à nouveau." });
    return null;
  }
  const buf = decryptBytes(doc.rows, doc._id, "merchant_statement");
  if (!buf) { res.status(503).json({ message: "Relevé illisible : clé de chiffrement absente ou modifiée." }); return null; }
  let rows;
  try { rows = JSON.parse(buf.toString("utf8")); } catch { rows = null; }
  if (!Array.isArray(rows)) { res.status(410).json({ message: "Relevé illisible : chargez-le à nouveau." }); return null; }
  return { doc, rows, layout: { headerRow: doc.headerRow, columns: doc.columns } };
}
// Nom du fichier (journal) : sans chemin, sans caractère de contrôle.
const cleanFilename = (f) => statements.safeCell(String(f || "").split(/[\\/]/).pop()).slice(0, 120);

router.post("/statements", statementLimiter, statementUpload, async (req, res) => {
  try {
    const op = readOperator(req.upload.fields.operator);
    if (op.error) return res.status(400).json({ message: op.error, errors: { operator: op.error } });
    const read = await statements.readStatement(req.upload.buf);
    if (read.error) return res.status(400).json({ message: read.error, errors: { file: read.error } });
    const layout = statements.detectLayout(read.rows);
    if (!layout) {
      const message = "Colonnes non reconnues : le relevé doit avoir un en-tête avec au moins l'identifiant de transaction et le montant.";
      return res.status(400).json({ message, errors: { file: message } });
    }
    const width = layout.columns.length;
    const rows = read.rows.map((r) => r.slice(0, width));
    const total = rows.length - layout.headerRow - 1;
    if (total <= 0) return res.status(400).json({ message: statements.ERR.empty, errors: { file: statements.ERR.empty } });
    if (total > statements.MAX_ROWS) return res.status(400).json({ message: statements.ERR.tooMany, errors: { file: statements.ERR.tooMany } });
    const json = Buffer.from(JSON.stringify(rows), "utf8");
    if (json.length > MAX_STORED_JSON) return res.status(400).json({ message: "Relevé trop volumineux : découpez-le.", errors: { file: "Trop volumineux" } });

    const _id = new mongoose.Types.ObjectId();
    const enc = encryptBytes(json, _id, "merchant_statement");
    if (!enc) return res.status(503).json({ message: "Import de relevé indisponible : clé de chiffrement absente." });
    const sha = statements.sha256(req.upload.buf);
    const alreadyUploaded = (await MerchantStatement.countDocuments({ sha256: sha })) > 0;
    const now = new Date();
    const filename = cleanFilename(req.upload.filename);
    await MerchantStatement.create({
      _id, uploadedBy: req.user.id, format: read.format, size: req.upload.buf.length, filename, sha256: sha, rows: enc, hasRows: true,
      headerRow: layout.headerRow, columns: layout.columns, mapping: layout.mapping, operator: op.value, total,
      deleteAfter: new Date(now.getTime() + STATEMENT_DAYS * 86400000),
    });
    const preview = previewOf(rows, layout, layout.mapping, op.value);
    await audit(req, "statement_uploaded", {
      statementId: String(_id), filename, sha256: sha, format: read.format, total, importable: preview.importable, alreadyUploaded, formulasIgnored: read.formulas || 0,
    });
    return res.status(201).json({
      statementId: _id, format: read.format, operator: op.value, columns: layout.columns,
      samples: statements.columnSamples(rows, layout), ...preview, alreadyUploaded, formulasIgnored: read.formulas || 0,
    });
  } catch (err) {
    return serverError(res, err);
  }
});

router.post("/statements/:id/preview", statementActionLimiter, async (req, res) => {
  try {
    const op = readOperator(req.body?.operator);
    if (op.error) return res.status(400).json({ message: op.error, errors: { operator: op.error } });
    const loaded = await loadStatement(req, res);
    if (!loaded) return undefined;
    const { doc, rows, layout } = loaded;
    const m = statements.readMapping(req.body?.mapping ?? doc.mapping, doc.columns, doc.mapping || {});
    if (m.errors) return res.status(400).json({ message: "Vérifiez la correspondance des colonnes", errors: m.errors });
    const operator = op.value || doc.operator || null;
    return res.json({
      statementId: doc._id, format: doc.format, operator, columns: doc.columns, samples: statements.columnSamples(rows, layout),
      ...previewOf(rows, layout, m.mapping, operator, req.body?.successfulIncomingOnly === true), status: doc.status,
    });
  } catch (err) {
    return serverError(res, err);
  }
});

// Import : { mapping?, operator?, exportedFromIsdPortal: true (obligatoire), successfulIncomingOnly? }.
router.post("/statements/:id/import", statementActionLimiter, async (req, res) => {
  let locked = null;
  try {
    const op = readOperator(req.body?.operator);
    if (op.error) return res.status(400).json({ message: op.error, errors: { operator: op.error } });
    if (req.body?.exportedFromIsdPortal !== true) {
      const message = "Confirmez que ce relevé a été exporté du compte / portail marchand ISD.";
      return res.status(400).json({ message, errors: { exportedFromIsdPortal: message } });
    }
    const successfulIncomingOnly = req.body?.successfulIncomingOnly === true;
    const loaded = await loadStatement(req, res);
    if (!loaded) return undefined;
    const { doc, rows, layout } = loaded;
    const m = statements.readMapping(req.body?.mapping ?? doc.mapping, doc.columns, doc.mapping || {});
    if (m.errors) return res.status(400).json({ message: "Vérifiez la correspondance des colonnes", errors: m.errors });
    const operator = op.value || doc.operator || null;
    const all = statements.interpretAll(rows, layout, m.mapping, { operator, successfulIncomingOnly });
    const unrec = statements.unrecognizedOf(all);
    if (unrec.importBlocked) {
      const message = statements.UNRECOGNIZED_MESSAGE(unrec.unrecognized, all.length);
      return res.status(400).json({ message, errors: { mapping: message } });
    }
    // Verrou : un relevé n'est importé qu'une fois ; un import interrompu (> 10 min) peut être repris.
    const now = new Date();
    locked = await MerchantStatement.findOneAndUpdate(
      { _id: doc._id, $or: [{ status: "uploaded" }, { status: "importing", importingAt: { $lt: new Date(now.getTime() - IMPORT_LOCK_MS) } }] },
      { $set: { status: "importing", importingAt: now } },
      { new: true },
    ).lean();
    if (!locked) return res.status(409).json({ message: doc.status === "importing" ? "Import de ce relevé en cours." : "Ce relevé a déjà été importé." });

    const counts = { imported: 0, duplicates: 0, ignored: 0, low: 0 };
    const created = [];
    for (const { row, line } of all) {
      if (!row.ok) { counts.ignored += 1; continue; }
      if (await ReceivedPayment.countDocuments({ transactionRef: row.ref }) > 0) { counts.duplicates += 1; continue; }
      try {
        const entry = await ReceivedPayment.create({
          operator: row.operator, transactionRef: row.ref, amount: row.amount, receivedAt: row.receivedAt,
          receivedDateOnly: !row.hasTime, senderMasked: row.senderMasked, senderName: row.senderName,
          source: "statement", statementId: doc._id, statementSha256: doc.sha256, confidence: row.confidence, createdBy: req.user.id,
          history: [{ at: now, by: req.user.id, action: "created" }],
        });
        created.push({ _id: entry._id, transactionRef: row.ref, line });
        counts.imported += 1;
        if (row.confidence === "low") counts.low += 1;
      } catch (err) {
        if (err?.code !== 11000) throw err;
        counts.duplicates += 1;
      }
    }

    // Rapprochement : seulement les entrées dont l'identifiant est (presque) celui d'une facture en vérification.
    const pending = await Invoice.find({ status: "submitted", receivedPaymentId: null }).select("declaration.transactionRef").limit(500).lean();
    const declared = pending.map((i) => parsers.normalizeRef(i.declaration?.transactionRef)).filter(Boolean);
    const matched = [];
    for (const c of created) {
      if (!declared.some((ref) => ref === c.transactionRef || parsers.isNearMatch(ref, c.transactionRef))) continue;
      const r = await paymentMatch.reconcileReceived(c._id, { io: req.app.get("io") });
      if (r.matched) matched.push({ invoiceReference: r.matched.invoiceReference, transactionRef: c.transactionRef, line: c.line });
    }
    // Lignes chiffrées effacées dès l'import (compteurs, mapping et empreinte gardés).
    await MerchantStatement.updateOne({ _id: doc._id }, {
      $set: {
        status: "imported", importedAt: new Date(), importedBy: req.user.id, mapping: m.mapping, operator, hasRows: false,
        exportedFromIsdPortal: { by: req.user.id, at: now }, successfulIncomingOnly, result: { ...counts, matched: matched.length },
      },
      $unset: { rows: 1 },
    });
    locked = null;
    await audit(req, "statement_imported", {
      statementId: String(doc._id), filename: doc.filename || "", sha256: doc.sha256, exportedFromIsdPortal: true, successfulIncomingOnly,
      ...counts, matched: matched.length, operator,
    });
    return res.json({ statementId: doc._id, ...counts, matched });
  } catch (err) {
    if (locked) await MerchantStatement.updateOne({ _id: locked._id, status: "importing" }, { $set: { status: "uploaded", importingAt: null } }).catch(() => {});
    return serverError(res, err);
  }
});

module.exports = router;
module.exports.STATE_FILTERS = STATE_FILTERS;
module.exports.receiptLimiter = receiptLimiter;
module.exports.statementLimiter = statementLimiter;
module.exports.statementActionLimiter = statementActionLimiter;
module.exports.readReceived = readReceived;
