const mongoose = require("mongoose");
const { Schema } = mongoose;

// Bilan mensuel automatique du suivi scolaire (un par mission et par mois).
const schoolReportSchema = new Schema(
  {
    contractId: { type: Schema.Types.ObjectId, ref: "Contract", required: true },
    offerId: { type: Schema.Types.ObjectId, ref: "Offer", required: true },
    month: { type: String, required: true }, // "YYYY-MM"
    sessions: { type: Number, default: 0 },
    bySubject: { type: [Schema.Types.Mixed], default: [] },
    priorities: { type: [String], default: [] },
  },
  { timestamps: true }
);
schoolReportSchema.index({ contractId: 1, month: 1 }, { unique: true });

module.exports = mongoose.model("SchoolReport", schoolReportSchema);
