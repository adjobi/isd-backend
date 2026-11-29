const mongoose = require("mongoose");
const { Schema } = mongoose;

// Absence du prestataire, jour off de la famille, ou congé planifié (accepté par l'autre partie).
const absenceSchema = new Schema(
  {
    contractId: { type: Schema.Types.ObjectId, ref: "Contract", required: true },
    offerId: { type: Schema.Types.ObjectId, ref: "Offer", required: true },
    kind: { type: String, enum: ["absence", "day_off", "leave"], required: true },
    by: { type: String, enum: ["family", "provider"], required: true },
    from: { type: String, required: true },
    to: { type: String, required: true },
    reason: { type: String, enum: ["maladie", "urgence_familiale", "autre", null], default: null },
    message: { type: String, default: "" },
    status: { type: String, enum: ["declared", "proposed", "accepted", "declined", "cancelled"], required: true },
    respondedAt: { type: Date, default: null },
    // Absence en vigueur (déclarée, proposée ou acceptée) : pas deux fois la même (index unique partiel).
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);
absenceSchema.index({ contractId: 1, from: 1 });
absenceSchema.index({ contractId: 1, by: 1, kind: 1, from: 1 }, { unique: true, partialFilterExpression: { active: true } });

module.exports = mongoose.model("Absence", absenceSchema);
