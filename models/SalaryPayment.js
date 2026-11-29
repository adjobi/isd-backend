const mongoose = require("mongoose");
const { Schema } = mongoose;

// Versement du salaire déclaré par la famille et confirmé par le prestataire. Simple aide-mémoire
// entre les parties : ISD n'intervient pas dans ce paiement (ce n'est pas une facture ISD).
const salaryPaymentSchema = new Schema(
  {
    contractId: { type: Schema.Types.ObjectId, ref: "Contract", required: true },
    offerId: { type: Schema.Types.ObjectId, ref: "Offer", required: true },
    dueDate: { type: String, required: true },
    periodFrom: { type: String, default: null },
    periodTo: { type: String, default: null },
    amount: { type: Number, required: true },
    method: { type: String, enum: ["cash", "mobile_money"], required: true },
    paidOn: { type: String, required: true },
    declaredAt: { type: Date, required: true },
    status: { type: String, enum: ["declared", "received", "disputed"], default: "declared" },
    receivedAt: { type: Date, default: null },
    disputedAt: { type: Date, default: null },
    disputeMessage: { type: String, default: "" },
    receiptNumber: { type: String, default: null },
    // Versement en vigueur (déclaré ou reçu) : un seul par échéance (index unique partiel).
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);
salaryPaymentSchema.index({ contractId: 1, dueDate: 1 }, { unique: true, partialFilterExpression: { active: true } });

module.exports = mongoose.model("SalaryPayment", salaryPaymentSchema);
