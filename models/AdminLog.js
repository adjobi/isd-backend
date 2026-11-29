const mongoose = require("mongoose");

// Journal des actions de l'équipe ISD (qui a fait quoi, quand) : validation ou refus
// d'un paiement, changement des tarifs. Jamais modifié ni supprimé par l'application.
const adminLogSchema = new mongoose.Schema(
  {
    admin: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    action: { type: String, enum: ["payment_confirmed", "payment_rejected", "pricing_updated", "report_handled", "review_hidden", "review_shown", "2fa_enabled", "2fa_disabled", "2fa_recovery_codes", "support_replied", "identity_viewed", "identity_approved", "identity_rejected", "user_banned", "restriction_lifted", "user_unbanned", "photo_approved", "photo_rejected", "contract_viewed"], required: true },
    invoice: { type: mongoose.Schema.Types.ObjectId, ref: "Invoice", default: null },
    details: { type: mongoose.Schema.Types.Mixed, default: {} },
    ip: { type: String, default: "" },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
adminLogSchema.index({ createdAt: -1 });

module.exports = mongoose.model("AdminLog", adminLogSchema);
