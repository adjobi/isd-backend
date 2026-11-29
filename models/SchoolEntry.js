const mongoose = require("mongoose");
const { Schema } = mongoose;

// Suivi scolaire (répétiteur) : appréciation d'une séance par matière, ou note de contrôle.
const schoolEntrySchema = new Schema(
  {
    contractId: { type: Schema.Types.ObjectId, ref: "Contract", required: true },
    offerId: { type: Schema.Types.ObjectId, ref: "Offer", required: true },
    kind: { type: String, enum: ["session", "grade"], required: true },
    date: { type: String, required: true },
    subject: { type: String, required: true },
    rating: { type: Number, default: null },  // séance : 1 (difficile) … 4 (très bien)
    comment: { type: String, default: "" },
    score: { type: Number, default: null },   // contrôle
    outOf: { type: Number, default: null },
    label: { type: String, default: "" },
    by: { type: String, enum: ["family", "provider"], required: true },
  },
  { timestamps: true }
);
schoolEntrySchema.index({ contractId: 1, date: -1 });

module.exports = mongoose.model("SchoolEntry", schoolEntrySchema);
