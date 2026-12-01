const mongoose = require("mongoose");

// Relevé du compte marchand ISD (CSV ou XLSX exporté du portail Wave Business / Orange Money…),
// chargé par l'équipe : aperçu des colonnes détectées, puis import des paiements ENTRANTS réussis
// dans le registre (ReceivedPayment, source "statement").
// Les lignes lues (données de tiers : noms, numéros) sont chiffrées (même clé que les captures,
// utils/identityCrypto.js), jamais renvoyées telles quelles, et effacées dès l'import (compteurs et
// empreinte gardés) ; le relevé est supprimé 90 jours après l'envoi (index TTL + purge du planificateur).
const merchantStatementSchema = new mongoose.Schema(
  {
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    format: { type: String, enum: ["csv", "xlsx"], required: true },
    size: { type: Number, default: 0 },
    filename: { type: String, default: "", maxlength: 120 },
    sha256: { type: String, required: true },
    // Lignes du fichier (tableau de tableaux de textes), chiffrées ; effacées à l'échéance.
    rows: { type: Buffer, select: false },
    hasRows: { type: Boolean, default: true },
    headerRow: { type: Number, default: 0 },
    columns: { type: [String], default: [] },
    // Correspondance détectée (noms de colonnes) : reprise pour toute clé absente du mapping envoyé.
    mapping: { type: mongoose.Schema.Types.Mixed, default: {} },
    operator: { type: String, enum: ["wave", "orange", "mtn", "moov", null], default: null },
    total: { type: Number, default: 0 },
    status: { type: String, enum: ["uploaded", "importing", "imported"], default: "uploaded" },
    // Verrou d'import : repris s'il a plus de 10 minutes (import interrompu).
    importingAt: { type: Date, default: null },
    // Attestations de l'équipe à l'import (journalisées) : export du portail ISD ; relevé sans colonne
    // de statut ou de sens ne contenant que des paiements entrants réussis.
    exportedFromIsdPortal: { by: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null }, at: { type: Date, default: null } },
    successfulIncomingOnly: { type: Boolean, default: false },
    importedAt: { type: Date, default: null },
    importedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    result: {
      imported: { type: Number, default: 0 },
      duplicates: { type: Number, default: 0 },
      ignored: { type: Number, default: 0 },
      low: { type: Number, default: 0 },
      matched: { type: Number, default: 0 },
    },
    deleteAfter: { type: Date, required: true },
  },
  { timestamps: true }
);
merchantStatementSchema.index({ deleteAfter: 1 }, { expireAfterSeconds: 0 });
merchantStatementSchema.index({ sha256: 1 });

module.exports = mongoose.model("MerchantStatement", merchantStatementSchema);
