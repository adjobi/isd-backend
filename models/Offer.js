const mongoose = require("mongoose");

const offerSchema = new mongoose.Schema(
  {
    // Famille qui publie l'offre
    family: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    // Si renseigné : offre privée/directe visible uniquement par ce prestataire.
    // Si absent : offre publique, visible par tous les prestataires du bon serviceType.
    targetProvider: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    // Type de service recherché
    serviceType: {
      type: String,
      enum: ["nanny", "tutor"],
      required: true,
    },
    // Infos de l'offre
    description: {
      type: String,
      required: true,
    },
    duration: {
      type: String,
      enum: ["short", "long"],
      required: true,
    },
    price: {
      type: Number,
      default: 0,
    },
    // Tutor only
    subjects: {
      type: [String],
      default: [],
    },
    city: {
      type: String,
      required: true,
    },
    // Statut de l'offre
    status: {
      type: String,
      enum: ["open", "closed"],
      default: "open",
    },
    // Retrait par l'équipe ISD (services/offerModeration.js) : offre fermée, motif montré à la
    // famille ; la note et l'auteur restent internes. Absent tant que l'offre n'a jamais été retirée.
    moderation: {
      type: new mongoose.Schema({
        removedAt: { type: Date, default: null },
        removedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
        reason: { type: String, default: null },
        note: { type: String, default: "", maxlength: 300 },
        restoredAt: { type: Date, default: null },
        restoredBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      }, { _id: false }),
      default: undefined,
    },
    // Accord conclu (candidature acceptée) : base de la facture ISD (Phase 5)
    acceptedProvider: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    agreedPrice: { type: Number, default: null },
    // Unité du salaire convenu (figée à l'accord : base de la facture ISD)
    agreedUnit: { type: String, enum: ["hour", "day", "session", "month", null], default: null },
    acceptedAt: { type: Date, default: null },
    // Facture ISD réglée (Phase 5)
    paidAt: { type: Date, default: null },
    // Offre republiée au titre de la garantie de remplacement : mise en relation gratuite
    replacementOf: { type: mongoose.Schema.Types.ObjectId, ref: "Offer", default: null },
    feeWaived: { type: Boolean, default: false },
    // Prestataires invités à postuler par la famille (services/matching.js) : jamais montré aux prestataires.
    invitations: [
      {
        _id: false,
        provider: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
        at: { type: Date, default: Date.now },
        // Qui a invité : la famille (suggestions) ou l'équipe ISD (Espace ISD). Absent = famille.
        by: { type: String, enum: ["family", "team"], default: "family" },
        byUser: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      },
    ],
    // Candidatures reçues : étapes (services/applications.js), accord sur la mission,
    // puis négociation du salaire dans la discussion privée famille × prestataire.
    applications: [
      {
        provider: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
        },
        // Statut historique (toujours tenu à jour) : pending tant que la candidature est en cours.
        status: {
          type: String,
          enum: ["pending", "accepted", "rejected", "withdrawn"],
          default: "pending",
        },
        // Étape : applied → discussion → salary → accepted | rejected | withdrawn
        stage: {
          type: String,
          enum: ["applied", "discussion", "salary", "accepted", "rejected", "withdrawn"],
          default: "applied",
        },
        // Discussion privée (ChatSession) ouverte par « Discuter »
        sessionId: { type: mongoose.Schema.Types.ObjectId, ref: "ChatSession", default: null },
        discussionAt: { type: Date, default: null },
        // « Je suis d'accord sur la mission » : date de confirmation de chaque partie
        missionAgreed: {
          family: { type: Date, default: null },
          provider: { type: Date, default: null },
        },
        // Anti-abus : nombre de changements d'accord et dernier changement de chaque partie
        missionToggles: { type: Number, default: 0 },
        missionLastToggle: {
          family: { type: Date, default: null },
          provider: { type: Date, default: null },
        },
        // Salaire actuellement sur la table et auteur de cette proposition :
        // c'est à l'autre partie de répondre (accepter, contre-proposer ou refuser).
        proposedPrice: { type: Number, default: null },
        lastOfferBy: { type: String, enum: ["family", "provider", null], default: null },
        history: [
          {
            _id: false,
            by: { type: String, enum: ["family", "provider"], required: true },
            amount: { type: Number, required: true },
            unit: { type: String, enum: ["hour", "day", "session", "month"], default: "month" },
            at: { type: Date, default: Date.now },
          },
        ],
        // Carte « proposition de prix » en cours dans le chat (mise à jour à la réponse)
        priceCardId: { type: mongoose.Schema.Types.ObjectId, default: null },
        message: { type: String, default: "" },
        appliedAt: {
          type: Date,
          default: Date.now,
        },
        closedAt: { type: Date, default: null },
        closedReason: { type: String, default: null },
      },
    ],
  },
  { timestamps: true, optimisticConcurrency: true }
);

module.exports = mongoose.model("Offer", offerSchema);
