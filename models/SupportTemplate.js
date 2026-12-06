const mongoose = require("mongoose");

// Réponse type de l'équipe ISD pour les demandes d'aide (« Messages » de l'Espace ISD).
// {prénom} est remplacé dans l'app par le prénom de la personne avant l'envoi.
const supportTemplateSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, maxlength: 60 },
    text: { type: String, required: true, maxlength: 1000 },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);
supportTemplateSchema.index({ title: 1 });

module.exports = mongoose.model("SupportTemplate", supportTemplateSchema);
