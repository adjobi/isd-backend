const mongoose = require("mongoose");

// Capture chargée par l'équipe ISD depuis le téléphone ISD (SMS ou écran de réception).
// Image chiffrée comme les pièces d'identité, jamais servie statiquement, supprimée 90 jours après
// le dernier rapprochement de ses transactions (ou 90 jours après l'envoi si aucune n'a servi).
// Le texte lu n'est pas conservé : seules les transactions extraites (ReceivedPayment) restent.
const paymentReceiptSchema = new mongoose.Schema(
  {
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    file: { type: Buffer, select: false },
    hasFile: { type: Boolean, default: true },
    mime: { type: String, enum: ["image/jpeg", "image/png", "application/pdf"], required: true },
    size: { type: Number, default: 0 },
    sha256: { type: String, required: true },
    // Empreinte de l'image ré-encodée (normalisée) : détecte une capture ré-enregistrée / sans EXIF ;
    // pour un PDF : empreinte de son texte normalisé.
    normSha256: { type: String, default: null },
    ocr: {
      status: { type: String, enum: ["done", "failed", "pending"], default: "pending" },
      at: { type: Date, default: null },
      rawLen: { type: Number, default: 0 },
    },
    suspicious: { type: String, enum: ["same_as_family_proof", "already_uploaded", null], default: null },
    transactions: [{ type: mongoose.Schema.Types.ObjectId, ref: "ReceivedPayment" }],
    deleteAfter: { type: Date, default: null },
    purgedAt: { type: Date, default: null },
  },
  { timestamps: true }
);
paymentReceiptSchema.index({ hasFile: 1, createdAt: 1 });
paymentReceiptSchema.index({ sha256: 1 });
paymentReceiptSchema.index({ normSha256: 1 });

module.exports = mongoose.model("PaymentReceipt", paymentReceiptSchema);
