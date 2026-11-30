const mongoose = require("mongoose");
const { Schema } = mongoose;

// Statut d'une occurrence de tâche (créé au premier changement par le prestataire).
const taskOccurrenceSchema = new Schema(
  {
    taskId: { type: Schema.Types.ObjectId, ref: "MissionTask", required: true },
    contractId: { type: Schema.Types.ObjectId, ref: "Contract", required: true },
    date: { type: String, required: true },
    status: { type: String, enum: ["non_demarree", "en_cours", "terminee"], default: "non_demarree" },
    note: { type: String, default: "" },
    // « Tâche terminée » déjà envoyée pour cette occurrence (une seule fois, même après un retour arrière).
    doneNotifiedAt: { type: Date, default: null },
    history: {
      type: [new Schema({
        status: { type: String, required: true },
        by: { type: String, enum: ["family", "provider"], required: true },
        at: { type: Date, required: true },
      }, { _id: false })],
      default: [],
    },
  },
  { timestamps: true }
);
taskOccurrenceSchema.index({ taskId: 1, date: 1 }, { unique: true });
taskOccurrenceSchema.index({ contractId: 1, date: 1 });

module.exports = mongoose.model("TaskOccurrence", taskOccurrenceSchema);
