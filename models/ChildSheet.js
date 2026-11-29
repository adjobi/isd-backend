const mongoose = require("mongoose");
const { Schema } = mongoose;

// Fiche enfant (famille → prestataire). Données de santé de mineurs : contenu CHIFFRÉ
// (utils/childCrypto.js), jamais renvoyé par défaut (select: false), jamais journalisé,
// jamais montré à l'équipe ISD, supprimé 30 jours après la fin de la mission (planificateur).
const childSheetSchema = new Schema(
  {
    contractId: { type: Schema.Types.ObjectId, ref: "Contract", required: true, unique: true },
    offerId: { type: Schema.Types.ObjectId, ref: "Offer", required: true },
    data: { type: String, required: true, select: false },
    consentAt: { type: Date, required: true },
    consentVersion: { type: String, required: true },
    consentBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    consentTextHash: { type: String, required: true }, // SHA-256 du texte de consentement affiché
    // Seconde sécurité à côté du planificateur : suppression automatique (index TTL) à la fin
    // effective de la mission + 30 jours.
    expireAt: { type: Date, default: null },
  },
  { timestamps: true }
);

childSheetSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("ChildSheet", childSheetSchema);
