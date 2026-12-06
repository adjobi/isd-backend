const mongoose = require("mongoose");

// Journal des actions de l'équipe ISD (qui a fait quoi, quand) : validation ou refus
// d'un paiement, changement des tarifs. Jamais modifié ni supprimé par l'application.
const adminLogSchema = new mongoose.Schema(
  {
    // Absent seulement pour une action du système (validation automatique d'un paiement, anonymisation d'un compte).
    admin: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, required: function required() { return !["payment_auto_validated", "account_anonymized"].includes(this.action); } },
    action: { type: String, enum: ["payment_confirmed", "payment_rejected", "pricing_updated", "report_handled", "review_hidden", "review_shown", "2fa_enabled", "2fa_disabled", "2fa_recovery_codes", "support_replied", "identity_viewed", "identity_approved", "identity_rejected", "user_banned", "restriction_lifted", "user_unbanned", "photo_approved", "photo_rejected", "contract_viewed", "payment_auto_validated", "receipt_uploaded", "received_payment_created", "received_payment_updated", "received_payment_deleted", "payment_proof_viewed", "payment_receipt_viewed", "statement_uploaded", "statement_imported", "payment_reminded", "user_viewed", "offer_reminded", "note_added", "note_reminder_done", "invoice_offered", "invoice_cancelled", "export_downloaded", "provider_nudged", "support_closed", "support_template_saved", "support_template_deleted", "offer_invited", "family_nudged", "guarantee_notified", "blocklist_checked", "account_anonymized", "deletion_suspended", "deletion_resumed", "offer_removed", "offer_restored", "chat_viewed", "chat_blocked_revealed", "availability_nudged"], required: true },
    invoice: { type: mongoose.Schema.Types.ObjectId, ref: "Invoice", default: null },
    details: { type: mongoose.Schema.Types.Mixed, default: {} },
    ip: { type: String, default: "" },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
adminLogSchema.index({ createdAt: -1 });
// Filtres du journal (membre, action) : la date reste le tri.
adminLogSchema.index({ admin: 1, createdAt: -1 });
adminLogSchema.index({ action: 1, createdAt: -1 });

module.exports = mongoose.model("AdminLog", adminLogSchema);
