const mongoose = require("mongoose");
const { Schema } = mongoose;

// Pointage du prestataire (sans géolocalisation) : un par créneau, horodatage serveur.
const checkInSchema = new Schema(
  {
    contractId: { type: Schema.Types.ObjectId, ref: "Contract", required: true },
    offerId: { type: Schema.Types.ObjectId, ref: "Offer", required: true },
    date: { type: String, required: true },
    slotStart: { type: String, required: true },
    slotEnd: { type: String, required: true },
    // Heures retenues (éventuellement corrigées, à ± 3 h des heures serveur, 3 corrections au plus).
    arrivedAt: { type: Date, required: true },
    leftAt: { type: Date, default: null },
    // Heures serveur d'origine : posées une seule fois (arrivée à la création, départ au pointage),
    // jamais modifiées par une correction. La famille voit les deux.
    serverArrivedAt: { type: Date, required: true, immutable: true },
    serverLeftAt: { type: Date, default: null },
    corrections: {
      type: [new Schema({
        field: { type: String, enum: ["arrivedAt", "leftAt"], required: true },
        from: { type: Date, default: null },
        to: { type: Date, required: true },
        reason: { type: String, required: true },
        at: { type: Date, required: true },
      }, { _id: false })],
      default: [],
    },
  },
  { timestamps: true }
);
checkInSchema.index({ contractId: 1, date: 1, slotStart: 1 }, { unique: true });

module.exports = mongoose.model("CheckIn", checkInSchema);
