const mongoose = require("mongoose");

// Registre des paiements reçus sur le numéro ISD : SEULE source de vérité de la validation
// automatique. Alimenté par l'équipe (capture ou PDF du téléphone / portail marchand ISD, relevé
// marchand CSV / XLSX importé, ou saisie manuelle).
// Une entrée de confiance "low" n'est jamais rapprochée tant que l'équipe ne l'a pas confirmée.
// invoiceId n'est posé que par une mise à jour conditionnelle (invoiceId: null) : un reçu ne
// règle jamais deux factures.
const historySchema = new mongoose.Schema(
  {
    at: { type: Date, default: Date.now },
    by: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    action: { type: String, enum: ["created", "updated", "confirmed", "matched", "released", "suspicion_overridden", "verified_on_isd_account"], required: true },
    fields: [{ type: String }],
    invoiceId: { type: mongoose.Schema.Types.ObjectId, ref: "Invoice", default: null },
  },
  { _id: false }
);

const receivedPaymentSchema = new mongoose.Schema(
  {
    operator: { type: String, enum: ["wave", "orange", "mtn", "moov"], required: true },
    // Normalisé : majuscules, sans espaces.
    transactionRef: { type: String, required: true, unique: true },
    amount: { type: Number, required: true, min: 1 },
    receivedAt: { type: Date, default: null },
    senderMasked: { type: String, default: null, maxlength: 60 },
    // Nom lu sur le reçu (normalisé), seulement pour vérifier l'expéditeur au rapprochement ; jamais
    // renvoyé par l'API, effacé au rapprochement ou 90 jours après l'ajout (services/paymentRetention.js).
    senderName: { type: String, default: null, maxlength: 60 },
    // Date lue sans heure : comparée au jour près, confiance faible.
    receivedDateOnly: { type: Boolean, default: false },
    // Image identique à une capture de famille ou reçu déjà chargé : jamais de validation automatique.
    suspicious: { type: String, enum: ["same_as_family_proof", "already_uploaded", null], default: null },
    suspiciousOverride: {
      by: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      at: { type: Date, default: null },
    },
    source: { type: String, enum: ["ocr", "manual", "statement"], required: true },
    receiptId: { type: mongoose.Schema.Types.ObjectId, ref: "PaymentReceipt", default: null },
    statementId: { type: mongoose.Schema.Types.ObjectId, ref: "MerchantStatement", default: null },
    // Empreinte du fichier de relevé (gardée après la purge du relevé, journal de validation).
    statementSha256: { type: String, default: null },
    // Reçu incohérent (référence datée ≠ champ Date) : confiance faible, raison proof_inconsistent.
    inconsistent: { type: Boolean, default: false },
    confidence: { type: String, enum: ["high", "low"], required: true },
    // Raison d'une confiance faible imposée : "payer_receipt" = reçu côté PAYEUR (acheteur, expéditeur,
    // « vous avez payé ») ; ne passe en "high" que si l'équipe atteste l'avoir vu sur le compte ISD.
    lowReason: { type: String, enum: ["payer_receipt", null], default: null },
    verifiedOnIsdAccount: {
      by: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      at: { type: Date, default: null },
    },
    invoiceId: { type: mongoose.Schema.Types.ObjectId, ref: "Invoice", default: null },
    matchedAt: { type: Date, default: null },
    overpaidBy: { type: Number, default: 0 },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    confirmedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    history: { type: [historySchema], default: [] },
  },
  { timestamps: true }
);
receivedPaymentSchema.index({ invoiceId: 1, confidence: 1, receivedAt: -1 });
receivedPaymentSchema.index({ receiptId: 1 });

module.exports = mongoose.model("ReceivedPayment", receivedPaymentSchema);
