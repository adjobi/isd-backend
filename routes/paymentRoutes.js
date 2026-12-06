// Facture ISD, paiement (manuel ou CinetPay), coordonnées, récapitulatif des engagements et garantie de remplacement.
const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const auth = require("../middleware/authMiddleware");
const restricted = require("../middleware/restriction");
const Invoice = require("../models/Invoice");
const Contract = require("../models/Contract");
const Offer = require("../models/Offer");
const User = require("../models/User");
const Notification = require("../models/Notification");
const Report = require("../models/Report");
const MissionReview = require("../models/MissionReview");
const chat = require("../services/chat");
const { lastDayOf } = require("../services/calendar/time");
// Dernier jour travaillé, en toutes lettres (la mission prend fin à minuit, à la fin de ce jour).
const lastDayLabel = (at) => chat.formatDay(`${lastDayOf(at)}T00:00:00Z`);
const { maskName, hidePendingPhoto } = require("../utils/names");
const payment = require("../services/payment");
const cinetpay = require("../services/cinetpay");
const engagement = require("../services/engagement");
const reviews = require("../services/reviews");
const { maskForDisplay } = require("../validators/contact");
const { screenField, newContactReport, CONTACT_MESSAGE } = require("../validators/profile");
const sanctions = require("../services/sanctions");
const trust = require("../services/trustContacts");
const TrustCheck = require("../models/TrustCheck");
const PaymentProof = require("../models/PaymentProof");
const paymentOcr = require("../services/paymentOcr");
const paymentMatch = require("../services/paymentMatch");
const { analyzeFamilyProof, normalizeRef } = require("../services/paymentParsers");
const { encryptBytes, decryptBytes } = require("../utils/identityCrypto");
const imageUpload = require("../middleware/imageUpload");
const rateLimit = require("../middleware/rateLimit");

const OPERATORS = ["wave", "orange", "mtn", "moov"];
const MAX_DECLARATIONS = 5;
const PROOF_REQUIRED = "Ajoutez la capture de confirmation de votre paiement.";
const MAX_PENDING_PROOFS = 5;
const PROOF_NOT_FOUND = "Capture introuvable pour cette facture : ajoutez-la à nouveau.";
const CONTACT_FIELDS = "firstName lastName phone email city commune role";
const MISSION_ENDED = { code: "mission_ended", message: "Mission terminée : les coordonnées ne sont plus accessibles." };

router.param("offerId", (req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ message: "Identifiant invalide" });
  return next();
});

const serverError = (res, err) => {
  console.error("paiement", err);
  return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
};

// Facture de l'offre (créée si la date de début est convenue) et rôle de l'utilisateur.
async function loadInvoice(req, res) {
  let invoice = await Invoice.findOne({ offerId: req.params.offerId });
  if (!invoice) {
    // Discussion de l'accord conclu uniquement (jamais celle d'un autre candidat).
    const offer = await Offer.findById(req.params.offerId).select("acceptedProvider").lean();
    const session = offer?.acceptedProvider ? await chat.findSession(req.params.offerId, offer.acceptedProvider) : null;
    if (session && chat.participantRole(session, req.user.id) && session.startDate) {
      invoice = await payment.ensureInvoice(session, req.app.get("io"));
    }
  }
  const role = payment.invoiceRole(invoice, req.user.id);
  // Filet « prix convenu » : pour la famille (qui règle) seulement, jamais sur une lecture du prestataire.
  if (invoice && role === "family") invoice = await payment.refreshInvoice(invoice, req.app.get("io"));
  if (!invoice || !role) {
    res.status(404).json({ message: "Facture introuvable. Elle est créée quand la date de début est convenue dans le chat." });
    return {};
  }
  return { invoice, role };
}

// État du paiement vu par la famille : jamais le détail du registre ISD ni les raisons du rapprochement.
const FAMILY_REVIEW = {
  submitted: { state: "verifying", message: "Vérification en cours : vous serez prévenu(e) dès que votre paiement est confirmé." },
  paid: { state: "paid", message: "Paiement confirmé. Les coordonnées sont disponibles dans « Mission »." },
  rejected: { state: "rejected", message: "Paiement non confirmé : vérifiez votre transaction et déclarez-la à nouveau." },
};
const familyReview = (o) => (FAMILY_REVIEW[o.status] ? { ...FAMILY_REVIEW[o.status] } : null);

function serializeInvoice(invoice, role) {
  const o = typeof invoice.toObject === "function" ? invoice.toObject() : { ...invoice };
  const out = {
    _id: o._id, offerId: o.offerId, reference: o.reference, amount: o.amount, currency: o.currency,
    breakdown: o.breakdown, status: o.status, method: o.method, startDate: o.startDate, paidAt: o.paidAt,
    guaranteeUntil: o.guaranteeUntil, guaranteeUsedAt: o.guaranteeUsedAt, replacementOfferId: o.replacementOfferId,
    createdAt: o.createdAt,
  };
  if (role === "family") {
    out.declaration = o.declaration;
    out.review = familyReview(o);
    out.rejectReason = o.rejectReason;
    out.declarationsLeft = Math.max(0, MAX_DECLARATIONS - (o.declarationCount || 0));
  }
  return out;
}

// « 3 000 F » (espaces ordinaires).
const francs = (n) => `${String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, " ")} FCFA`;

// Procédure affichée à la famille (5 étapes).
const paymentSteps = (invoice) => [
  "Ouvrez votre application Mobile Money (Wave, Orange Money, MTN MoMo ou Moov Money).",
  `Envoyez exactement ${invoice ? francs(invoice.amount) : "le montant de la facture"} au numéro ISD.`,
  "Faites une capture de l'écran de confirmation de paiement (ou téléchargez le reçu de paiement).",
  "Ajoutez la capture (ou le reçu) ici.",
  "Vérifiez l'identifiant de transaction et l'opérateur, puis Envoyer.",
];

const paymentInfo = (invoice = null) => ({
  number: process.env.ISD_MOBILE_MONEY_NUMBER || null,
  operators: OPERATORS,
  automatic: cinetpay.isConfigured(),
  steps: paymentSteps(invoice),
});

// ================================
// MES MISSIONS (factures où je suis famille ou prestataire)
// ================================
router.get("/mine", auth, async (req, res) => {
  try {
    const me = req.user.id;
    const invoices = await Invoice.find({ $or: [{ family: me }, { provider: me }] }).sort({ createdAt: -1 }).limit(50).lean();
    const list = await Promise.all(invoices.map(async (raw) => {
      // Facture à payer : recalculée si le salaire convenu a changé (filet de sécurité).
      const inv = raw.status === "pending" && payment.invoiceRole(raw, me) === "family" && typeof Invoice.hydrate === "function"
        ? (await payment.refreshInvoice(Invoice.hydrate(raw), req.app.get("io"))).toObject()
        : raw;
      const role = payment.invoiceRole(inv, me);
      const [offer, other, contract] = await Promise.all([
        Offer.findById(inv.offerId).select("description serviceType city agreedPrice duration").lean(),
        User.findById(role === "family" ? inv.provider : inv.family).select("firstName lastName photo photoStatus role").lean(),
        inv.status === "paid" ? Contract.findOne({ offerId: inv.offerId }).select("acceptedAt endedAt").lean() : null,
      ]);
      // État de la mission : à confirmer, en cours, fin programmée, terminée
      const mission = contract ? { state: engagement.stateOf(contract), endedAt: contract.endedAt } : null;
      const locked = mission?.state === "ended";
      if (mission) mission.locked = locked;
      // Nom complet de l'autre partie seulement une fois la facture ISD réglée, et plus après la fin.
      const shownOther = inv.status === "paid" && !locked ? hidePendingPhoto(other) : maskName(other);
      const shownOffer = locked && offer ? { ...offer, agreedPrice: undefined } : offer;
      return { ...serializeInvoice(inv, role), role, offer: shownOffer, other: shownOther, mission };
    }));
    return res.json(list);
  } catch (err) {
    return serverError(res, err);
  }
});

// ================================
// RETOUR APRÈS PAIEMENT CINETPAY (page affichée dans le navigateur)
// ================================
router.get("/cinetpay/return", (req, res) => {
  res.type("html").send("<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><title>ISD</title><body style='font-family:sans-serif;text-align:center;padding:48px 24px;background:#FBF5EC;color:#2B2420'><h2>Merci !</h2><p>Votre paiement est en cours de confirmation. Vous pouvez revenir dans l'application ISD.</p></body>");
});
router.post("/cinetpay/return", (req, res) => res.redirect(303, "return"));

// ================================
// NOTIFICATION CINETPAY (webhook) : le statut est revérifié auprès de CinetPay.
// ================================
router.post("/cinetpay/notify", express.urlencoded({ extended: false, limit: "20kb" }), async (req, res) => {
  try {
    const transactionId = String(req.body?.cpm_trans_id || "");
    if (!cinetpay.isConfigured() || !transactionId || String(req.body?.cpm_site_id || "") !== cinetpay.config().siteId) {
      return res.status(200).send("ignoré");
    }
    const invoice = await Invoice.findOne({ "gateway.transactionId": transactionId });
    if (!invoice || invoice.status === "paid") return res.status(200).send("ok");
    const check = await cinetpay.checkPayment(transactionId);
    invoice.gateway.status = check.status;
    if (check.accepted && check.currency === "XOF" && check.amount >= invoice.amount) {
      // Même bascule atomique que les autres validations (jamais deux fois markPaid).
      await Invoice.updateOne({ _id: invoice._id }, { $set: { "gateway.status": check.status } });
      await paymentMatch.settle(invoice._id, { method: "cinetpay", io: req.app.get("io"), anyUnpaid: true });
    } else {
      await invoice.save();
    }
    return res.status(200).send("ok");
  } catch (err) {
    console.error("cinetpay notify", err);
    return res.status(200).send("erreur"); // CinetPay réessaiera
  }
});

// ================================
// FACTURE D'UNE OFFRE
// ================================
router.get("/:offerId", auth, async (req, res) => {
  try {
    const { invoice, role } = await loadInvoice(req, res);
    if (!invoice) return undefined;
    return res.json({ invoice: serializeInvoice(invoice, role), role, payment: paymentInfo(invoice) });
  } catch (err) {
    return serverError(res, err);
  }
});

// ================================
// PAIEMENT MANUEL : la famille déclare son paiement Mobile Money
// ================================
// Toutes les tentatives comptent (y compris refus pour doublon) : 10 par heure et par compte.
const declareLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 10, key: (req) => (req.user?.id ? `declare:${req.user.id}` : null),
  message: "Trop de tentatives de déclaration. Réessayez dans une heure.",
});

router.post("/:offerId/declare", auth, declareLimiter, async (req, res) => {
  try {
    const operator = req.body?.operator;
    // Exempté de la modération (décision ISD) : l'identifiant de transaction n'est vu que par l'équipe ISD.
    // Même normalisation que le registre : majuscules, sans aucun espace.
    const ref = typeof req.body?.transactionRef === "string" ? normalizeRef(req.body.transactionRef) : "";
    const errors = {};
    if (!OPERATORS.includes(operator)) errors.operator = "Choisissez l'opérateur utilisé";
    if (!/^[A-Z0-9.\-_]{4,40}$/.test(ref)) errors.transactionRef = "Identifiant de transaction invalide (lettres et chiffres, 4 à 40 caractères)";
    const proofId = req.body?.proofId;
    if (typeof proofId !== "string" || !mongoose.Types.ObjectId.isValid(proofId)) errors.proof = PROOF_REQUIRED;
    if (Object.keys(errors).length) return res.status(400).json({ message: errors.proof && Object.keys(errors).length === 1 ? PROOF_REQUIRED : "Vérifiez les informations saisies", errors });

    const { invoice, role } = await loadInvoice(req, res);
    if (!invoice) return undefined;
    if (role !== "family") return res.status(403).json({ message: "Seule la famille règle la facture ISD." });
    if (!["pending", "rejected"].includes(invoice.status)) {
      return res.status(409).json({ message: invoice.status === "submitted" ? "Paiement déjà déclaré : vérification en cours." : "Cette facture est déjà réglée." });
    }
    if ((invoice.declarationCount || 0) >= MAX_DECLARATIONS) {
      return res.status(429).json({ message: "Trop de déclarations. Contactez le support ISD." });
    }
    // Jamais deux rattachements : une facture déjà liée à un paiement reçu n'est pas redéclarée.
    if (invoice.receivedPaymentId) return res.status(409).json({ message: "Paiement déjà rattaché : vérification en cours." });
    // La capture doit appartenir à CETTE facture et à cette famille (et ne pas être supprimée).
    const proof = await PaymentProof.findOne({ _id: proofId, invoiceId: invoice._id, family: req.user.id, hasFile: true }).select("_id").lean();
    if (!proof) return res.status(400).json({ message: PROOF_NOT_FOUND, errors: { proof: PROOF_NOT_FOUND } });
    // Identifiant déjà rattaché à une facture payée (ou en cours de bascule) : 409. Déclaré par une
    // autre facture encore en vérification : accepté, les deux passent en revue (ref_conflict) —
    // une famille ne peut pas bloquer une autre en déclarant son identifiant en premier.
    const duplicate = await Invoice.findOne({
      _id: { $ne: invoice._id }, "declaration.transactionRef": ref,
      $or: [{ status: "paid" }, { status: "submitted", receivedPaymentId: { $ne: null } }],
    });
    if (duplicate) return res.status(409).json({ message: "Cet identifiant de transaction a déjà été utilisé.", errors: { transactionRef: "Déjà utilisé" } });

    const now = new Date();
    invoice.declaration = { operator, transactionRef: ref, at: now, proofId: proof._id };
    invoice.declarationCount = (invoice.declarationCount || 0) + 1;
    invoice.status = "submitted";
    invoice.method = "manual";
    invoice.rejectReason = null;
    invoice.review = { state: null, reasons: [], checkedAt: null };
    invoice.autoValidated = false;
    invoice.overpaidBy = 0;
    invoice.receivedPaymentId = null;
    await invoice.save();
    await PaymentProof.updateOne({ _id: proof._id }, { $set: { declaredAt: now, deleteAfter: null } });

    // Rapprochement immédiat avec le registre (un échec laisse la facture en vérification).
    let result = { autoValidated: false };
    try {
      result = await paymentMatch.reconcileInvoice(invoice._id, { io: req.app.get("io") });
      if (!result.autoValidated) await paymentMatch.reconcileRefPeers(invoice._id, ref, { io: req.app.get("io") });
    } catch (err) {
      console.error("rapprochement paiement :", err?.name || "erreur", err?.code || "");
    }
    if (!result.autoValidated) {
      await paymentMatch.notifyAdmins("Paiement déclaré : chargez le reçu ISD correspondant",
        `${payment.formatFCFA(invoice.amount)} · ${invoice.reference} · ${operator.toUpperCase()} ${ref}`, { offerId: invoice.offerId });
    }
    const fresh = (await Invoice.findById(invoice._id).lean().catch(() => null)) || invoice;
    return res.json({
      message: result.autoValidated ? "Paiement confirmé, merci !" : "Paiement déclaré. Vérification en cours.",
      invoice: serializeInvoice(fresh, role),
      autoValidated: !!result.autoValidated,
    });
  } catch (err) {
    if (err?.name === "VersionError") return res.status(409).json({ message: "La facture vient d'être modifiée. Réessayez." });
    return serverError(res, err);
  }
});

// ================================
// CAPTURE DE CONFIRMATION (famille) : lue par l'OCR local pour pré-remplir et prévenir les erreurs.
// Elle ne valide jamais seule un paiement (seul le registre ISD fait foi).
// ================================
const proofLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 10, key: (req) => (req.user?.id ? `proof:${req.user.id}` : null),
  message: "Trop de captures envoyées. Réessayez dans une heure.",
});
// Limite globale par adresse IP (plusieurs comptes derrière une même IP), avant même l'authentification.
const proofIpLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 30, key: (req) => `proof-ip:${req.ip || "inconnue"}`,
  message: "Trop de captures envoyées depuis cette connexion. Réessayez dans une heure.",
});
const PROOF_WARNINGS = {
  recipient_mismatch: () => "Le destinataire sur la capture ne semble pas être le numéro ISD. Vérifiez avant d'envoyer.",
  amount_too_low: (read, due) => `Le montant lu (${francs(read)}) est inférieur au montant dû (${francs(due)}).`,
  unreadable: () => "Nous n'avons pas pu lire la capture. Saisissez l'identifiant vous-même.",
};

router.post("/:offerId/proof", proofIpLimiter, auth, proofLimiter, imageUpload, async (req, res) => {
  try {
    const { invoice, role } = await loadInvoice(req, res);
    if (!invoice) return undefined;
    if (role !== "family") return res.status(403).json({ message: "Seule la famille règle la facture ISD." });
    if (!["pending", "rejected"].includes(invoice.status)) {
      return res.status(409).json({ message: invoice.status === "submitted" ? "Paiement déjà déclaré : vérification en cours." : "Cette facture est déjà réglée." });
    }
    const result = await paymentOcr.analyze(req.upload.buf);
    if (result.error) return res.status(400).json({ message: result.error, errors: { image: result.error } });
    if (result.busy) return res.status(503).json({ message: "Lecture des captures très demandée : réessayez dans un instant." });

    const _id = new mongoose.Types.ObjectId();
    const file = encryptBytes(result.stored.buf, _id, "payment_proof");
    if (!file) return res.status(503).json({ message: "Envoi de capture indisponible pour le moment. Réessayez plus tard." });

    // Seuls les champs extraits sont gardés ; le texte lu est oublié ici.
    let read = { transactionRef: null, amount: null, operator: null, recipientMatch: null, inconsistent: false, found: false };
    const rawLen = result.ocr.text.length;
    if (result.ocr.status === "done") read = analyzeFamilyProof(result.ocr.text, { isdNumber: process.env.ISD_MOBILE_MONEY_NUMBER });
    result.ocr.text = null;
    const now = new Date();
    const ocr = {
      status: result.ocr.status, transactionRef: read.transactionRef, amount: read.amount,
      recipientMatch: read.recipientMatch, operator: read.operator, at: now, rawLen, inconsistent: !!read.inconsistent,
    };
    await PaymentProof.create({
      _id, invoiceId: invoice._id, offerId: invoice.offerId, family: req.user.id, file, hasFile: true,
      mime: result.stored.mime, size: result.stored.buf.length, sha256: result.sha256, normSha256: result.normSha256, ocr,
      deleteAfter: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
    });
    // Au plus MAX_PENDING_PROOFS captures non déclarées par facture : les plus anciennes sont supprimées.
    const pendingProofs = await PaymentProof.find({ invoiceId: invoice._id, declaredAt: null, hasFile: true }).select("_id createdAt").sort({ createdAt: -1 }).lean();
    for (const old of pendingProofs.filter((p) => String(p._id) !== String(_id)).slice(MAX_PENDING_PROOFS - 1)) {
      await PaymentProof.updateOne({ _id: old._id, declaredAt: null }, { $set: { hasFile: false, purgedAt: now }, $unset: { file: 1 } });
    }

    const warnings = [];
    if (ocr.recipientMatch === false) warnings.push({ code: "recipient_mismatch", message: PROOF_WARNINGS.recipient_mismatch() });
    if (ocr.amount != null && ocr.amount < invoice.amount) warnings.push({ code: "amount_too_low", message: PROOF_WARNINGS.amount_too_low(ocr.amount, invoice.amount) });
    // PDF scanné (sans couche texte) : message dédié (« envoyez une capture d'écran »).
    const readMessage = result.ocr.message ? `${result.ocr.message}.` : null;
    if (ocr.status !== "done" || !ocr.transactionRef) warnings.push({ code: "unreadable", message: readMessage || PROOF_WARNINGS.unreadable() });
    return res.status(201).json({
      proofId: _id,
      kind: result.kind === "pdf" ? "pdf" : "image",
      mime: result.stored.mime,
      ocr: { status: ocr.status, transactionRef: ocr.transactionRef, amount: ocr.amount, operator: ocr.operator, recipientMatch: ocr.recipientMatch, warnings },
      ...(readMessage ? { message: readMessage } : {}),
    });
  } catch (err) {
    return serverError(res, err);
  }
});

router.param("proofId", (req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ message: "Identifiant invalide" });
  return next();
});

// La famille revoit SA capture (jamais d'URL publique ; image en data URL, non mise en cache).
router.get("/:offerId/proof/:proofId/image", auth, async (req, res) => {
  try {
    const proof = await PaymentProof.findOne({ _id: req.params.proofId, offerId: req.params.offerId, family: req.user.id }).select("+file").lean();
    if (!proof) return res.status(404).json({ message: "Capture introuvable" });
    if (!proof.hasFile || !proof.file) return res.status(410).json({ message: "Capture supprimée (conservation limitée)." });
    const buf = decryptBytes(proof.file, proof._id, "payment_proof");
    if (!buf) return res.status(503).json({ message: "Capture illisible pour le moment." });
    res.set("Cache-Control", "no-store");
    if (proof.mime !== "application/pdf") return res.json({ kind: "image", image: `data:${proof.mime};base64,${buf.toString("base64")}`, mime: proof.mime });
    // Reçu PDF : texte seulement (extrait à la volée, jamais stocké) ; les octets ne sont jamais renvoyés.
    const view = await paymentOcr.pdfView(buf, { pool: "family" });
    if (view.busy) return res.status(503).json({ message: "Lecture très demandée : réessayez dans un instant." });
    return res.json({ ...view, mime: proof.mime });
  } catch (err) {
    return serverError(res, err);
  }
});

// ================================
// PAIEMENT AUTOMATIQUE (CinetPay) : lien de paiement
// ================================
router.post("/:offerId/checkout", auth, async (req, res) => {
  try {
    const { invoice, role } = await loadInvoice(req, res);
    if (!invoice) return undefined;
    if (role !== "family") return res.status(403).json({ message: "Seule la famille règle la facture ISD." });
    if (!["pending", "rejected"].includes(invoice.status)) return res.status(409).json({ message: "Cette facture n'est plus à payer." });
    if (!cinetpay.isConfigured()) return res.status(503).json({ message: "Le paiement automatique arrive bientôt. Utilisez le paiement Mobile Money." });
    const family = await User.findById(invoice.family).select("firstName lastName").lean();
    const transactionId = `${invoice.reference}-${Date.now().toString(36).toUpperCase()}`;
    const { paymentUrl } = await cinetpay.initPayment({ transactionId, amount: invoice.amount, description: `Mise en relation ISD ${invoice.reference}`, customer: family });
    invoice.gateway = { transactionId, paymentUrl, status: "PENDING" };
    await invoice.save();
    return res.json({ paymentUrl });
  } catch (err) {
    if (err?.gateway) {
      console.error("cinetpay init", err.gateway);
      return res.status(502).json({ message: "Le service de paiement ne répond pas. Réessayez ou utilisez le paiement Mobile Money." });
    }
    return serverError(res, err);
  }
});

// ================================
// COORDONNÉES DE L'AUTRE PARTIE : uniquement facture réglée
// ================================
router.get("/:offerId/contacts", auth, async (req, res) => {
  try {
    const { invoice, role } = await loadInvoice(req, res);
    if (!invoice) return undefined;
    if (invoice.status !== "paid") return res.status(403).json({ message: "Les coordonnées sont disponibles après le paiement de la facture ISD." });
    if (await payment.missionLocked(invoice.offerId)) return res.status(403).json(MISSION_ENDED);
    const other = await User.findById(role === "family" ? invoice.provider : invoice.family).select(CONTACT_FIELDS).lean();
    return res.json({ contact: other });
  } catch (err) {
    return serverError(res, err);
  }
});

// ================================
// CONTACTS DE CONFIANCE DE LA NOUNOU : facture réglée ET engagements validés par les deux parties
// (mission active ou en préavis). Famille : noms, téléphones, cases « J'ai appelé » et sa note.
// Nounou : où en sont les appels (prénom et lien seulement). Plus rien après la fin de la mission.
// ================================
// Contexte, ou réponse d'erreur envoyée (renvoie {}). Lecture seule (aucune facture créée ici).
async function loadTrust(req, res) {
  const invoice = await Invoice.findOne({ offerId: req.params.offerId }).lean();
  const role = payment.invoiceRole(invoice, req.user.id);
  if (!invoice || !role) { res.status(404).json({ message: "Mission introuvable" }); return {}; }
  const offer = await Offer.findById(invoice.offerId).select("serviceType").lean();
  const contract = invoice.status === "paid" ? await Contract.findOne({ offerId: invoice.offerId }).lean() : null;
  const serviceType = contract?.terms?.serviceType || offer?.serviceType;
  if (serviceType !== "nanny") { res.status(404).json({ ...trust.NOT_APPLICABLE }); return {}; }
  const partiesMatch = !!contract && String(contract.family) === String(invoice.family) && String(contract.provider) === String(invoice.provider);
  if (invoice.status !== "paid" || !partiesMatch) { res.status(403).json({ ...trust.NOT_READY }); return {}; }
  const state = engagement.stateOf(contract);
  if (state === "ended") { res.status(403).json(MISSION_ENDED); return {}; }
  // Engagements confirmés par les DEUX parties (une fin programmée sans double confirmation ne suffit pas).
  if (!engagement.bothAccepted(contract) || (state !== "active" && state !== "ending")) { res.status(403).json({ ...trust.NOT_READY }); return {}; }
  const nanny = await trust.loadNanny(contract.provider);
  return { invoice, role, contract, nanny };
}

router.get("/:offerId/trust-contacts", auth, async (req, res) => {
  try {
    const { role, contract, nanny } = await loadTrust(req, res);
    if (!contract) return undefined;
    return res.json(trust.missionView(nanny, await trust.checksOf(contract._id), role));
  } catch (err) {
    return trustError(res, err);
  }
});

const trustError = (res, err) => {
  // Jamais de nom, numéro ni note dans les journaux.
  console.error("contacts de confiance :", err?.name || "erreur", err?.code || "");
  return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
};

router.param("contactId", (req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ message: "Identifiant invalide" });
  return next();
});

// « J'ai appelé » (et note facultative) : famille seulement. La nounou est prévenue à la première
// coche de chaque contact (sans nom ni note). Historique conservé.
const trustCheckLimiter = require("../middleware/rateLimit")({
  windowMs: 60 * 60 * 1000, max: 60, key: (req) => req.user?.id,
  message: "Trop de mises à jour en peu de temps. Réessayez dans une heure.",
});
router.put("/:offerId/trust-contacts/:contactId/check", auth, restricted, trustCheckLimiter, async (req, res) => {
  try {
    const called = req.body?.called;
    const note = trust.readNote(req.body?.note);
    const errors = {};
    if (typeof called !== "boolean") errors.called = "Réponse invalide.";
    if (note.error) errors.note = note.error;
    if (Object.keys(errors).length) return res.status(400).json({ message: Object.values(errors)[0], errors });

    const { role, contract, nanny } = await loadTrust(req, res);
    if (!contract) return undefined;
    if (role !== "family") return res.status(403).json({ message: "Seule la famille coche les appels des contacts de confiance." });
    if (!trust.isComplete(nanny)) return res.status(409).json({ code: "trust_contacts_missing", message: trust.MISSING_MESSAGE });
    const contact = nanny.trustContacts.find((c) => String(c._id) === String(req.params.contactId));
    if (!contact) return res.status(404).json({ message: "Contact introuvable. Rechargez la page." });

    const now = new Date();
    const key = { contractId: contract._id, contactId: contact._id };
    const existing = await TrustCheck.findOne(key).lean();
    const set = { calledAt: called ? existing?.calledAt || now : null };
    if (!note.keep) set.note = note.value;
    const changed = !existing || !!existing.calledAt !== called;
    await TrustCheck.findOneAndUpdate(key, {
      $set: set,
      $setOnInsert: { offerId: contract.offerId, family: contract.family, provider: contract.provider },
      ...(changed ? { $push: { history: { $each: [{ called, at: now }], $slice: -50 } } } : {}),
    }, { upsert: true, new: true, setDefaultsOnInsert: true });
    // Première coche de ce contact : la nounou est prévenue une seule fois.
    if (called) {
      // Instantané minimal figé (prénom, nom, lien, numéro masqué) : trace ISD si le contact change.
      const first = await TrustCheck.findOneAndUpdate({ ...key, firstCalledAt: null }, { $set: { firstCalledAt: now, snapshot: trust.snapshotOf(contact) } }, { new: true });
      if (first) await chat.notify(contract.provider, trust.CALLED.title, trust.CALLED.message, contract.offerId, null, "system_alert");
    }
    return res.json(trust.missionView(nanny, await trust.checksOf(contract._id), "family"));
  } catch (err) {
    if (err?.code === 11000) return res.status(409).json({ message: "Mise à jour simultanée : réessayez." });
    return trustError(res, err);
  }
});

// ================================
// RÉCAPITULATIF DES ENGAGEMENTS (modèle Contract) : ISD retrace l'accord des deux parties
// ================================
const NOT_YET = "Le récapitulatif des engagements est disponible après le paiement de la facture ISD.";
const ROLE_NAME = { family: "La famille", provider: "Le prestataire" };

// Mission terminée : carte de fin seulement (ni noms, adresse, horaires, salaire, engagements,
// préavis, ni précisions écrites) ; avis et garantie de remplacement restent possibles.
function lockedContract(c, invoice, now) {
  const t = c.termination;
  return {
    _id: c._id, offerId: c.offerId, state: "ended", locked: true,
    endedAt: c.endedAt, lastDay: lastDayOf(c.endedAt), endReason: c.endReason || null, endedBy: c.endedBy || null,
    termination: t ? { mode: t.mode, by: t.by, reasonLabel: engagement.REASON_LABELS[t.reason] || "", effectiveAt: t.effectiveAt || c.endedAt, lastDay: lastDayOf(t.effectiveAt || c.endedAt) } : null,
    replacementAllowed: engagement.replacementAllowed(invoice, c, now),
  };
}

function serializeContract(doc, invoice, now = new Date()) {
  const c = typeof doc?.toObject === "function" ? doc.toObject() : { ...doc };
  if (engagement.stateOf(c, now) === "ended") return lockedContract(c, invoice, now);
  const t = c.termination ? { ...c.termination, reasonLabel: engagement.REASON_LABELS[c.termination.reason] || "", lastDay: lastDayOf(c.termination.effectiveAt) } : null;
  return {
    ...c,
    lastDay: lastDayOf(c.endedAt), // dernier jour travaillé (AAAA-MM-JJ) : c'est lui qu'on affiche
    state: engagement.stateOf(c, now),
    noticeDays: engagement.noticeDaysOf(c),
    termination: t,
    locked: false,
    terms: { ...c.terms, guaranteeUntil: invoice.guaranteeUntil, commitments: c.terms?.commitments || engagement.COMMITMENTS },
    replacementAllowed: engagement.replacementAllowed(invoice, c, now),
  };
}

// Message ISD dans le chat de la mission (sans bloquer l'action en cas d'échec).
async function tellChat(io, invoice, text, meta, { close = false } = {}) {
  try {
    const session = await payment.agreementSession(invoice);
    if (!session) return;
    if (close && session.status !== "closed") {
      session.status = "closed";
      session.closedReason = "mission_ended";
      session.closedBy = "system";
      await session.save();
    }
    const msg = await chat.systemMessage(session, text, { meta });
    chat.emitMessage(io, msg, session);
    if (close) chat.emitSession(io, session);
  } catch (err) {
    console.error("chat engagements", err);
  }
}

const noticeLabel = (n) => (n === 0 ? "sans préavis" : `${n} jour${n > 1 ? "s" : ""} de préavis`);

async function loadContract(req, res) {
  const { invoice, role } = await loadInvoice(req, res);
  if (!invoice) return {};
  if (invoice.status !== "paid") { res.status(403).json({ message: NOT_YET }); return {}; }
  const contract = await payment.ensureContract(invoice);
  if (!contract) { res.status(404).json({ message: "Récapitulatif introuvable" }); return {}; }
  return { invoice, role, contract };
}

const contractError = (res, r) => res.status(r.status).json({ message: r.error, ...(r.field ? { errors: { [r.field]: r.error } } : {}) });
const handleConcurrency = (res, err) => {
  if (err?.name === "VersionError") return res.status(409).json({ message: "L'autre partie vient d'agir sur cette mission. Rechargez et réessayez." });
  return serverError(res, err);
};

// Avis de la famille sur la mission (visible aussi par le prestataire).
// Anciens avis : coordonnées jamais montrées (texte retiré s'il en contient une autre qu'un numéro).
const serializeReview = (r) => (r ? { rating: r.rating, comment: maskForDisplay(r.comment || ""), status: r.status, createdAt: r.createdAt, updatedAt: r.updatedAt } : null);
async function reviewState(contract) {
  const opensAt = reviews.reviewOpensAt(contract);
  // Engagements pas encore confirmés : aucun avis possible, rien à chercher.
  const review = opensAt ? await MissionReview.findOne({ contractId: contract._id }).lean() : null;
  return { review: serializeReview(review), reviewOpensAt: opensAt, canReview: reviews.canReview(contract) };
}

router.get("/:offerId/contract", auth, async (req, res) => {
  try {
    const { invoice, role, contract } = await loadContract(req, res);
    if (!contract) return undefined;
    return res.json({ contract: serializeContract(contract, invoice), role, ...(await reviewState(contract)) });
  } catch (err) {
    return serverError(res, err);
  }
});

// Donner (ou corriger) son avis : famille uniquement, après une semaine de mission ou à sa fin.
router.put("/:offerId/review", auth, restricted, async (req, res) => {
  try {
    const { role, contract } = await loadContract(req, res);
    if (!contract) return undefined;
    if (role !== "family") return res.status(403).json({ message: "Seule la famille peut donner un avis sur la mission." });
    if (!reviews.canReview(contract)) {
      return res.status(409).json({ message: `Vous pourrez donner votre avis après ${reviews.REVIEW_AFTER_DAYS} jours de mission.` });
    }
    const contact = newContactReport();
    const input = reviews.readReview(req.body, contact);
    if (input.errors) {
      const moderation = await sanctions.moderate(req.user.id, contact, "review", input.errors);
      return res.status(400).json({ message: Object.values(input.errors)[0], errors: input.errors, ...(moderation ? { moderation } : {}) });
    }
    const existing = await MissionReview.findOne({ contractId: contract._id });
    if (existing?.status === "hidden") {
      return res.status(409).json({ message: "Cet avis a été retiré par l'équipe ISD. Contactez-nous pour en parler." });
    }
    const provider = await User.findById(contract.provider).select("role serviceType").lean();
    const review = existing || new MissionReview({
      contractId: contract._id, offerId: contract.offerId, family: contract.family, provider: contract.provider,
      serviceType: provider?.serviceType || (provider?.role === "tutor" ? "tutor" : "nanny"),
    });
    review.rating = input.rating;
    review.comment = input.comment;
    await review.save();
    await reviews.refreshProviderRating(contract.provider);
    if (!existing) {
      await Notification.create({
        userId: contract.provider, type: "system_alert", title: "Nouvel avis sur votre profil",
        message: `La famille vous a donné ${input.rating} étoile${input.rating > 1 ? "s" : ""}.`, metadata: { offerId: contract.offerId },
      }).catch(() => {});
    }
    return res.status(existing ? 200 : 201).json({ review: serializeReview(review) });
  } catch (err) {
    if (err?.code === 11000) return res.status(409).json({ message: "Votre avis vient d'être enregistré. Rechargez la page." });
    return serverError(res, err);
  }
});

// Confirmation des engagements avec la durée de préavis retenue (proposer une autre durée
// annule la confirmation de l'autre partie, qui doit confirmer à nouveau).
router.post("/:offerId/contract/accept", auth, async (req, res) => {
  try {
    const { invoice, role, contract } = await loadContract(req, res);
    if (!contract) return undefined;
    // Nounou sans ses deux contacts de confiance : pas de confirmation des engagements.
    if (role === "provider" && !(await trust.requireComplete(req, res))) return undefined;
    const r = engagement.applyAccept(contract, role, req.body?.noticeDays);
    if (r.error) return contractError(res, r);
    if (!r.noop) {
      contract.markModified("terms");
      contract.markModified("acceptedAt");
      await contract.save();
      const other = role === "family" ? invoice.provider : invoice.family;
      const who = ROLE_NAME[role];
      const io = req.app.get("io");
      if (r.active) {
        await chat.notify(other, "Engagements confirmés ✅", `${who} a confirmé à son tour : vos engagements sont en vigueur (${noticeLabel(r.notice)}).`, invoice.offerId);
        await tellChat(io, invoice, `🤝 Engagements confirmés par les deux parties, avec ${noticeLabel(r.notice)}. Ils sont consultables à tout moment dans « Mission ».`, { kind: "engagements_confirmed" });
      } else if (r.proposed) {
        await chat.notify(other, "Préavis à confirmer", `${who} propose ${noticeLabel(r.notice)}. Confirmez ou proposez une autre durée dans « Mission ».`, invoice.offerId);
        await tellChat(io, invoice, `${who} propose ${noticeLabel(r.notice)} pour mettre fin à la mission. L'autre partie peut confirmer ou proposer une autre durée dans « Mission ».`, { kind: "notice_proposed" });
      } else {
        await chat.notify(other, "Engagements à confirmer", `${who} a confirmé le récapitulatif (${noticeLabel(r.notice)}). À vous de le confirmer dans « Mission ».`, invoice.offerId);
      }
    }
    return res.json({ contract: serializeContract(contract, invoice) });
  } catch (err) {
    return handleConcurrency(res, err);
  }
});

// Fin de mission : d'un commun accord (date proposée), avec préavis, ou immédiate pour faute grave.
router.post("/:offerId/contract/end", auth, async (req, res) => {
  try {
    const { invoice, role, contract } = await loadContract(req, res);
    if (!contract) return undefined;
    // Précisions (vues par l'autre partie) : numéro masqué, autre coordonnée refusée, tentative comptée.
    const body = { ...(req.body || {}) };
    const contact = newContactReport();
    if (typeof body.comment === "string" && body.comment.trim()) {
      const errors = {};
      const value = screenField(body.comment.trim().replace(/\s+/g, " "), "comment", errors, contact);
      if (errors.comment) {
        const moderation = await sanctions.moderate(req.user.id, contact, "contract", errors);
        return res.status(400).json({ message: CONTACT_MESSAGE, errors, ...(moderation ? { moderation } : {}) });
      }
      body.comment = value;
    }
    const now = new Date();
    const r = engagement.planEnd(contract, role, body, now);
    if (r.error) return contractError(res, r);

    contract.termination = r.termination;
    if (r.termination.mode !== "mutual") {
      contract.endedAt = r.termination.effectiveAt;
      contract.endReason = r.termination.mode;
      contract.endedBy = role;
    }
    await contract.save();

    const io = req.app.get("io");
    const other = role === "family" ? invoice.provider : invoice.family;
    const who = ROLE_NAME[role];
    const label = engagement.REASON_LABELS[r.termination.reason].toLowerCase();
    const day = lastDayLabel(r.termination.effectiveAt);
    if (r.termination.mode === "mutual") {
      await chat.notify(other, "Proposition de fin de mission", `${who} propose de terminer la mission le ${day}. Répondez dans « Mission ».`, invoice.offerId);
      await tellChat(io, invoice, `${who} propose de terminer la mission d'un commun accord le ${day} (motif : ${label}). L'autre partie peut accepter ou refuser dans « Mission ».`, { kind: "end_proposed" });
    } else if (r.termination.mode === "serious") {
      payment.emitLocked(io, invoice);
      await Report.create({ offerId: invoice.offerId, contractId: contract._id, by: req.user.id, byRole: role, against: other, reason: r.termination.reason, comment: r.termination.comment });
      await chat.notify(other, "Fin de mission", `${who} a mis fin à la mission immédiatement et a signalé un problème grave à ISD. L'équipe ISD peut vous contacter.`, invoice.offerId);
      await tellChat(io, invoice, `${who} a mis fin à la mission avec effet immédiat pour un problème grave (motif : ${label}). L'équipe ISD a été prévenue et pourra contacter chacun d'entre vous.`, { kind: "ended" }, { close: true });
    } else if (r.endNow) {
      payment.emitLocked(io, invoice);
      await chat.notify(other, "Fin de mission", `${who} a mis fin à la mission (motif : ${label}).`, invoice.offerId);
      await tellChat(io, invoice, `${who} a mis fin à la mission (motif : ${label}). Aucun préavis n'avait été convenu.`, { kind: "ended" });
    } else {
      await chat.notify(other, "Préavis de fin de mission", `${who} met fin à la mission avec ${noticeLabel(r.termination.noticeDays)} : dernier jour le ${day}.`, invoice.offerId);
      await tellChat(io, invoice, `${who} met fin à la mission en respectant le préavis convenu de ${r.termination.noticeDays} jour${r.termination.noticeDays > 1 ? "s" : ""}. La mission se termine le ${day} (motif : ${label}).`, { kind: "end_notice" });
    }
    const moderation = await sanctions.moderate(req.user.id, contact, "contract");
    return res.status(201).json({ contract: serializeContract(contract, invoice, now), ...(moderation ? { moderation } : {}) });
  } catch (err) {
    return handleConcurrency(res, err);
  }
});

router.post("/:offerId/contract/end/respond", auth, async (req, res) => {
  try {
    const { accept } = req.body || {};
    if (typeof accept !== "boolean") return res.status(400).json({ message: "Réponse invalide" });
    const { invoice, role, contract } = await loadContract(req, res);
    if (!contract) return undefined;
    const now = new Date();
    const r = engagement.applyEndResponse(contract, role, accept, now);
    if (r.error) return contractError(res, r);
    contract.termination = r.termination;
    if (accept) {
      contract.endedAt = r.endedAt;
      contract.endReason = "mutual";
      contract.endedBy = r.termination.by;
    }
    await contract.save();

    const io = req.app.get("io");
    const proposer = r.termination.by === "family" ? invoice.family : invoice.provider;
    const day = lastDayLabel(r.termination.effectiveAt);
    if (accept) {
      if (new Date(r.endedAt) <= now) payment.emitLocked(io, invoice);
      await chat.notify(proposer, "Fin de mission acceptée", `La mission se termine d'un commun accord le ${day}.`, invoice.offerId);
      await tellChat(io, invoice, `🤝 Fin de mission convenue d'un commun accord : dernier jour le ${day}. Merci à tous les deux pour cette collaboration.`, { kind: "end_agreed" });
    } else {
      await chat.notify(proposer, "Fin de mission refusée", "Votre proposition de fin n'a pas été acceptée. Échangez dans le chat ou mettez fin à la mission avec le préavis convenu.", invoice.offerId);
      await tellChat(io, invoice, "La proposition de fin de mission n'a pas été acceptée : la mission continue. Vous pouvez en reparler dans ce chat.", { kind: "end_declined" });
    }
    return res.json({ contract: serializeContract(contract, invoice, now) });
  } catch (err) {
    return handleConcurrency(res, err);
  }
});

// Retrait d'une proposition de fin d'un commun accord (par son auteur, tant qu'elle est sans réponse).
router.post("/:offerId/contract/end/cancel", auth, async (req, res) => {
  try {
    const { invoice, role, contract } = await loadContract(req, res);
    if (!contract) return undefined;
    const t = contract.termination;
    if (!t || t.status !== "proposed") return res.status(409).json({ message: "Aucune proposition de fin en attente." });
    if (t.by !== role) return res.status(403).json({ message: "Seul l'auteur de la proposition peut la retirer." });
    contract.termination = null;
    await contract.save();
    const other = role === "family" ? invoice.provider : invoice.family;
    await chat.notify(other, "Proposition de fin retirée", `${ROLE_NAME[role]} a retiré sa proposition : la mission continue.`, invoice.offerId);
    await tellChat(req.app.get("io"), invoice, `${ROLE_NAME[role]} a retiré sa proposition de fin de mission : la mission continue.`, { kind: "end_cancelled" });
    return res.json({ contract: serializeContract(contract, invoice) });
  } catch (err) {
    return handleConcurrency(res, err);
  }
});

// ================================
// GARANTIE DE REMPLACEMENT : l'offre est republiée, la prochaine mise en relation est offerte
// ================================
router.post("/:offerId/replacement", auth, async (req, res) => {
  try {
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().replace(/\s+/g, " ") : "";
    if (reason.length < 10 || reason.length > 300) return res.status(400).json({ message: "Expliquez la raison en 10 à 300 caractères", errors: { reason: "10 à 300 caractères" } });

    const { invoice, role } = await loadInvoice(req, res);
    if (!invoice) return undefined;
    if (role !== "family") return res.status(403).json({ message: "Seule la famille peut demander un remplacement." });
    // Raison (non conservée, jamais montrée) : même règle que partout — numéro masqué, autre
    // coordonnée refusée, tentative comptée.
    const contact = newContactReport();
    const reasonErrors = {};
    screenField(reason, "reason", reasonErrors, contact);
    if (reasonErrors.reason) {
      const moderation = await sanctions.moderate(req.user.id, contact, "replacement", reasonErrors);
      return res.status(400).json({ message: CONTACT_MESSAGE, errors: reasonErrors, ...(moderation ? { moderation } : {}) });
    }
    if (invoice.status !== "paid") return res.status(409).json({ message: "La garantie s'applique après le paiement de la facture." });
    if (invoice.guaranteeUsedAt) return res.status(409).json({ message: "La garantie a déjà été utilisée pour cette mission." });
    const contract = await Contract.findOne({ offerId: invoice.offerId });
    if (!engagement.replacementAllowed(invoice, contract)) return res.status(409).json({ message: "La période de garantie est terminée." });

    const offer = await Offer.findById(invoice.offerId);
    if (!offer) return res.status(404).json({ message: "Offre introuvable" });
    const replacement = await Offer.create({
      family: offer.family, serviceType: offer.serviceType, description: offer.description, duration: offer.duration,
      price: offer.agreedPrice || offer.price || 0, subjects: offer.subjects || [], city: offer.city,
      status: "open", applications: [], replacementOf: offer._id, feeWaived: true,
    });
    invoice.guaranteeUsedAt = new Date();
    invoice.replacementOfferId = replacement._id;
    await invoice.save();

    // Mission déjà terminée ou en préavis : sa date de fin reste celle convenue.
    const alreadyEnding = !!contract?.endedAt;
    if (contract && !alreadyEnding) {
      contract.endedAt = new Date();
      contract.endReason = "replacement";
      contract.endedBy = "family";
      await contract.save();
      payment.emitLocked(req.app.get("io"), invoice);
    }

    const io = req.app.get("io");
    const session = await payment.agreementSession(invoice);
    if (session && !alreadyEnding) {
      session.status = "closed";
      session.closedReason = "replacement";
      session.closedBy = "family";
      await session.save();
      const msg = await chat.systemMessage(session, "La famille a demandé un remplacement au titre de la garantie ISD. Cette mission prend fin ; merci pour votre engagement.", { meta: { kind: "replacement" } });
      chat.emitMessage(io, msg, session);
      chat.emitSession(io, session);
    }
    if (!alreadyEnding) await chat.notify(invoice.provider, "Fin de mission", "La famille a demandé un remplacement au titre de la garantie ISD. D'autres offres vous attendent.", invoice.offerId);
    const moderation = await sanctions.moderate(req.user.id, contact, "replacement");
    return res.status(201).json({ message: "Votre offre est republiée. La prochaine mise en relation est offerte.", replacementOfferId: replacement._id, ...(moderation ? { moderation } : {}) });
  } catch (err) {
    if (err?.name === "VersionError") return res.status(409).json({ message: "La facture vient d'être modifiée. Réessayez." });
    return serverError(res, err);
  }
});

module.exports = router;
module.exports.trustCheckLimiter = trustCheckLimiter;
module.exports.proofLimiter = proofLimiter;
module.exports.proofIpLimiter = proofIpLimiter;
module.exports.declareLimiter = declareLimiter;
