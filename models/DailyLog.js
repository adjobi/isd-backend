const mongoose = require("mongoose");
const { Schema } = mongoose;

// Résumé du jour (carnet de bord) rempli par le prestataire. Pas de photos.
const dailyLogSchema = new Schema(
  {
    contractId: { type: Schema.Types.ObjectId, ref: "Contract", required: true },
    offerId: { type: Schema.Types.ObjectId, ref: "Offer", required: true },
    date: { type: String, required: true },
    kind: { type: String, enum: ["nanny", "tutor"], required: true },
    // Nounou
    meals: { type: String, default: null },
    napMinutes: { type: Number, default: null },
    mood: { type: String, default: null },
    activities: { type: [String], default: [] },
    incidents: { type: String, default: "" },
    // Répétiteur
    notions: { type: String, default: "" },
    homework: { type: String, default: null },
    difficulty: { type: String, default: null },
    // Commun
    note: { type: String, default: "" },
    // Contenu effacé 30 jours après la fin de la mission (seul le nombre de résumés reste).
    contentPurgedAt: { type: Date, default: null },
  },
  { timestamps: true }
);
dailyLogSchema.index({ contractId: 1, date: 1 }, { unique: true });

module.exports = mongoose.model("DailyLog", dailyLogSchema);
