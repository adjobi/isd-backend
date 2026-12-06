const mongoose = require("mongoose");

// Note interne de l'équipe ISD sur un compte (appel, promesse, suivi), avec rappel optionnel.
// Jamais renvoyée hors des routes de l'Espace ISD ; ni modifiée ni supprimée par l'application
// (c'est une trace : pour corriger, on ajoute une note).
// remindOn : jour du rappel « AAAA-MM-JJ » (heure d'Abidjan = UTC) ; dû dès ce jour-là.
const teamNoteSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    author: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    text: { type: String, required: true, maxlength: 1000 },
    remindOn: { type: String, default: null, match: /^\d{4}-\d{2}-\d{2}$/ },
    doneAt: { type: Date, default: null },
    doneBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
teamNoteSchema.index({ user: 1, createdAt: -1 });
// Rappels dus : pas encore faits, par jour.
teamNoteSchema.index({ remindOn: 1 }, { partialFilterExpression: { doneAt: null, remindOn: { $type: "string" } } });

module.exports = mongoose.model("TeamNote", teamNoteSchema);
