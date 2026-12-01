const mongoose = require("mongoose");

// Capture de confirmation envoyée par la famille (paiement Mobile Money au numéro ISD).
// N'est JAMAIS une preuve suffisante : elle pré-remplit l'identifiant, signale les erreurs
// (mauvais destinataire, montant insuffisant) et documente une contestation.
// Image chiffrée (même clé et mécanisme que les pièces d'identité, utils/identityCrypto.js),
// jamais renvoyée par défaut (select: false), jamais servie statiquement ; supprimée 90 jours après
// la décision sur la facture, ou 7 jours après l'envoi si elle n'a jamais été déclarée.
// Le texte lu par l'OCR n'est PAS conservé (données de tiers) : seulement les champs extraits.
const paymentProofSchema = new mongoose.Schema(
  {
    invoiceId: { type: mongoose.Schema.Types.ObjectId, ref: "Invoice", required: true },
    offerId: { type: mongoose.Schema.Types.ObjectId, ref: "Offer", required: true },
    family: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    kind: { type: String, enum: ["family_proof"], default: "family_proof" },
    file: { type: Buffer, select: false },
    hasFile: { type: Boolean, default: true },
    // Image ré-encodée (JPEG) ou reçu PDF conservé tel quel (couche texte lue, jamais exécuté).
    mime: { type: String, enum: ["image/jpeg", "image/png", "application/pdf"], required: true },
    size: { type: Number, default: 0 },
    sha256: { type: String, required: true },
    // Empreinte de l'image ré-encodée (normalisée) : détecte une capture ré-enregistrée / sans EXIF ;
    // pour un PDF : empreinte de son texte normalisé (même reçu ré-exporté).
    normSha256: { type: String, default: null },
    ocr: {
      status: { type: String, enum: ["done", "failed", "pending"], default: "pending" },
      transactionRef: { type: String, default: null },
      amount: { type: Number, default: null },
      recipientMatch: { type: Boolean, default: null },
      operator: { type: String, enum: ["wave", "orange", "mtn", "moov", null], default: null },
      at: { type: Date, default: null },
      rawLen: { type: Number, default: 0 },
      // Reçu incohérent (référence Orange dont la date / l'heure diffère du champ Date) : revue manuelle.
      inconsistent: { type: Boolean, default: false },
    },
    declaredAt: { type: Date, default: null },
    deleteAfter: { type: Date, default: null },
    purgedAt: { type: Date, default: null },
  },
  { timestamps: true }
);
paymentProofSchema.index({ invoiceId: 1, createdAt: -1 });
paymentProofSchema.index({ sha256: 1 });
paymentProofSchema.index({ normSha256: 1 });
paymentProofSchema.index({ hasFile: 1, deleteAfter: 1 });

module.exports = mongoose.model("PaymentProof", paymentProofSchema);
