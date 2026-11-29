const mongoose = require("mongoose");
const { Schema } = mongoose;

// Journal du consentement de la famille pour la fiche enfant (donné, renouvelé, retiré).
// AUCUN contenu de la fiche : seulement qui, quoi, quand, quelle version du texte.
const childConsentLogSchema = new Schema({
  contractId: { type: Schema.Types.ObjectId, ref: "Contract", required: true, index: true },
  offerId: { type: Schema.Types.ObjectId, ref: "Offer", required: true },
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
  action: { type: String, enum: ["given", "renewed", "withdrawn"], required: true },
  version: { type: String, required: true },
  textHash: { type: String, required: true },
  at: { type: Date, default: Date.now },
});

module.exports = mongoose.model("ChildConsentLog", childConsentLogSchema);
