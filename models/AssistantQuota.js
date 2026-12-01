const mongoose = require("mongoose");

// Compteurs de l'assistante ISD (services/assistant.js), communs à toutes les instances et
// conservés aux redémarrages :
// - "user:<id>:<AAAA-MM-JJTHH>" : questions d'un utilisateur dans l'heure (UTC) ;
// - "global:<AAAA-MM-JJ>" : appels à Claude du jour (UTC), plafond ASSISTANT_DAILY_MAX.
// Chaque compteur est effacé automatiquement par MongoDB à `expiresAt` (index TTL).
const assistantQuotaSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    count: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true, expires: 0 },
  },
  { versionKey: false }
);

module.exports = mongoose.model("AssistantQuota", assistantQuotaSchema);
