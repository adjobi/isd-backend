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
  },
  { timestamps: true }
);
absenceSchema.index({ contractId: 1, from: 1 });

module.exports = mongoose.model("Absence", absenceSchema);
