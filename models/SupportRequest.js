const mongoose = require("mongoose");

// Demande d'aide envoyée à l'équipe ISD depuis l'app (« Aide et contact »).
// L'équipe répond dans l'Espace ISD ; la réponse arrive dans les notifications de l'utilisateur.
// Échange suivi : chacun écrit à son tour (thread) ; « reply » = réponse unique des anciennes demandes
// (lue comme le premier message de l'équipe, services/supportThread.js).
const supportRequestSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    role: { type: String, enum: ["family", "nanny", "tutor"], required: true },
    topic: { type: String, enum: ["payment", "mission", "account", "other"], required: true },
    message: { type: String, required: true, maxlength: 1000 },
    // open : l'équipe doit répondre ; answered : la personne peut répondre ; closed : échange terminé.
    status: { type: String, enum: ["open", "answered", "closed"], default: "open" },
    reply: {
      type: new mongoose.Schema({
        text: { type: String, maxlength: 1000 },
        by: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        at: Date,
      }, { _id: false }),
      default: null,
    },
    thread: {
      type: [new mongoose.Schema({
        from: { type: String, enum: ["user", "team"], required: true },
        text: { type: String, required: true, maxlength: 1000 },
        by: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        at: { type: Date, required: true },
      }, { _id: false })],
      default: [],
    },
    waitingSince: { type: Date, default: null }, // dernier message de la personne en attente de l'équipe
    lastTeamAt: { type: Date, default: null },
    closedAt: { type: Date, default: null },
    closedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);
// Liste admin par statut (et compteur des demandes ouvertes) ; « mes demandes » et limite horaire par utilisateur.
supportRequestSchema.index({ status: 1, createdAt: -1 });
supportRequestSchema.index({ user: 1, createdAt: -1 });

module.exports = mongoose.model("SupportRequest", supportRequestSchema);
