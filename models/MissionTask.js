const mongoose = require("mongoose");
const { Schema } = mongoose;

// Tâche donnée par la famille au prestataire (éventuellement répétée). Les occurrences sont
// calculées ; seuls leurs statuts sont enregistrés (TaskOccurrence).
const missionTaskSchema = new Schema(
  {
    contractId: { type: Schema.Types.ObjectId, ref: "Contract", required: true, index: true },
    offerId: { type: Schema.Types.ObjectId, ref: "Offer", required: true },
    title: { type: String, required: true },
    details: { type: String, default: "" },
    date: { type: String, required: true },           // première occurrence
    time: { type: String, default: null },            // null : « dans la journée »
    durationMin: { type: Number, default: null },
    repeat: {
      kind: { type: String, enum: ["none", "workdays", "days", "weekly"], default: "none" },
      days: { type: [Number], default: [] },
      until: { type: String, default: null },
    },
    priority: { type: String, enum: ["normal", "important"], default: "normal" },
    icon: { type: String, default: "task" },
    reminder: { type: String, enum: ["none", "at", "15", "60"], default: "none" },
    templateKey: { type: String, default: null },
    stoppedFrom: { type: String, default: null },     // supprimée : plus d'occurrence à partir de ce jour
    history: {
      type: [new Schema({
        by: { type: String, enum: ["family", "provider"], required: true },
        action: { type: String, enum: ["created", "updated", "stopped"], required: true },
        at: { type: Date, required: true },
        fields: { type: [String], default: [] },
      }, { _id: false })],
      default: [],
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("MissionTask", missionTaskSchema);
