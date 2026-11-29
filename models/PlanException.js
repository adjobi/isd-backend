const mongoose = require("mongoose");
const { Schema } = mongoose;

// Exception ponctuelle au planning : créneau annulé, déplacé ou ajouté (une date).
const planExceptionSchema = new Schema(
  {
    contractId: { type: Schema.Types.ObjectId, ref: "Contract", required: true },
    offerId: { type: Schema.Types.ObjectId, ref: "Offer", required: true },
    kind: { type: String, enum: ["cancel", "move", "extra"], required: true },
    date: { type: String, required: true },  // créneau concerné (ou ajouté)
    start: { type: String, required: true },
    end: { type: String, default: null },
    toDate: { type: String, default: null }, // déplacement
    toStart: { type: String, default: null },
    toEnd: { type: String, default: null },
    by: { type: String, enum: ["family", "provider"], required: true },
    status: { type: String, enum: ["proposed", "confirmed", "declined", "withdrawn"], required: true },
    respondedAt: { type: Date, default: null },
  },
  { timestamps: true }
);
planExceptionSchema.index({ contractId: 1, date: 1 });
planExceptionSchema.index({ contractId: 1, toDate: 1 });

module.exports = mongoose.model("PlanException", planExceptionSchema);
