const mongoose = require("mongoose");

// Facture ISD : frais de mise en relation payés une seule fois par la famille.
const invoiceSchema = new mongoose.Schema(
  {
    offerId: { type: mongoose.Schema.Types.ObjectId, ref: "Offer", required: true, unique: true },
    family: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    provider: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    reference: { type: String, required: true, unique: true },

    // Calcul du montant (figé à la création)
    breakdown: {
      agreedPrice: { type: Number, default: 0 },
      unit: { type: String, default: "month" },
      monthlyEstimate: { type: Number, default: 0 },
      rate: { type: Number, default: 0 },
      kind: { type: String, enum: ["percent", "flat", "waived"], default: "percent" },
      baseFee: { type: Number, default: 0 },
      discount: { type: Number, default: 0 },
      discountLabel: { type: String, default: null },
    },
    amount: { type: Number, required: true },
    currency: { type: String, default: "XOF" },
    startDate: { type: Date, default: null },

    // pending : à payer · submitted : paiement déclaré, en vérification ·
    // paid : réglée · rejected : déclaration refusée (à refaire) · waived : offerte (garantie)
    status: { type: String, enum: ["pending", "submitted", "paid", "rejected", "waived", "cancelled"], default: "pending" },
    method: { type: String, enum: ["manual", "cinetpay", "waived", null], default: null },

    // Paiement manuel : déclaration de la famille, vérification par un administrateur
    declaration: {
      operator: { type: String, enum: ["wave", "orange", "mtn", "moov", null], default: null },
      transactionRef: { type: String, default: null },
      at: { type: Date, default: null },
      // Capture de confirmation envoyée par la famille (PaymentProof), obligatoire depuis la v1 du
      // paiement avec capture ; null pour les déclarations antérieures.
      proofId: { type: mongoose.Schema.Types.ObjectId, ref: "PaymentProof", default: null },
    },
    // Rapprochement automatique avec le registre des paiements reçus (services/paymentMatch.js).
    // Défauts neutres : aucune migration des factures existantes.
    review: {
      state: { type: String, enum: ["waiting_receipt", "mismatch", null], default: null },
      reasons: { type: [String], default: [] },
      checkedAt: { type: Date, default: null },
    },
    autoValidated: { type: Boolean, default: false },
    receivedPaymentId: { type: mongoose.Schema.Types.ObjectId, ref: "ReceivedPayment", default: null },
    overpaidBy: { type: Number, default: 0 },
    declarationCount: { type: Number, default: 0 },
    verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    verifiedAt: { type: Date, default: null },
    rejectReason: { type: String, default: null },

    // Paiement automatique (CinetPay)
    gateway: {
      transactionId: { type: String, default: null },
      paymentUrl: { type: String, default: null },
      status: { type: String, default: null },
    },

    paidAt: { type: Date, default: null },

    // Relances de l'équipe ISD pour une facture non réglée (champ facultatif : aucune migration).
    reminders: {
      count: { type: Number, default: 0 },
      lastAt: { type: Date, default: null },
      lastBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    },

    // Geste commercial de l'équipe ISD (Espace ISD) : mise en relation offerte (montant ramené à 0,
    // montant d'origine gardé ici) ou facture annulée. Motif réservé à l'équipe. Facultatif.
    gesture: {
      type: new mongoose.Schema({
        kind: { type: String, enum: ["offered", "cancelled"], required: true },
        reason: { type: String, maxlength: 300, required: true },
        by: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
        at: { type: Date, required: true },
        originalAmount: { type: Number, default: 0 },
      }, { _id: false }),
      default: undefined,
    },

    // Garantie de remplacement
    guaranteeUntil: { type: Date, default: null },
    guaranteeUsedAt: { type: Date, default: null },
    replacementOfferId: { type: mongoose.Schema.Types.ObjectId, ref: "Offer", default: null },
  },
  { timestamps: true, optimisticConcurrency: true }
);
invoiceSchema.index({ status: 1, updatedAt: -1 });
invoiceSchema.index({ "gateway.transactionId": 1 });

module.exports = mongoose.model("Invoice", invoiceSchema);
