const mongoose = require("mongoose");
const { Schema } = mongoose;

// Réglages du calendrier d'une mission (un par récapitulatif Contract) : planning type versionné,
// proposition en attente, échéance du salaire, matières suivies (répétiteur).
const slotSchema = new Schema({
  days: { type: [Number], required: true }, // ISO : 1 = lundi … 7 = dimanche
  start: { type: String, required: true },  // "HH:MM" (Abidjan)
  end: { type: String, required: true },
  subjects: { type: [String], default: [] },
}, { _id: false });

const missionCalendarSchema = new Schema(
  {
    contractId: { type: Schema.Types.ObjectId, ref: "Contract", required: true, unique: true },
    offerId: { type: Schema.Types.ObjectId, ref: "Offer", required: true, index: true },
    family: { type: Schema.Types.ObjectId, ref: "User", required: true },
    provider: { type: Schema.Types.ObjectId, ref: "User", required: true },
    // Versions confirmées par les deux parties, chacune en vigueur à partir de effectiveFrom.
    versions: {
      type: [new Schema({
        slots: { type: [slotSchema], default: [] },
        effectiveFrom: { type: String, required: true },
        proposedBy: { type: String, enum: ["family", "provider"], required: true },
        confirmedAt: { type: Date, required: true },
      }, { _id: false })],
      default: [],
    },
    pending: {
      type: new Schema({
        slots: { type: [slotSchema], default: [] },
        effectiveFrom: { type: String, required: true },
        by: { type: String, enum: ["family", "provider"], required: true },
        at: { type: Date, required: true },
      }, { _id: false }),
      default: null,
    },
    // Rappel du salaire (ISD n'intervient pas dans ce paiement)
    salary: {
      type: new Schema({
        frequency: { type: String, enum: ["monthly", "weekly", "session"], required: true },
        dayOfMonth: { type: Number, default: null },
        weekday: { type: Number, default: null },
        setAt: { type: Date, default: null },
      }, { _id: false }),
      default: null,
    },
    subjects: {
      type: [new Schema({ name: { type: String, required: true }, objectives: { type: String, default: "" } }, { _id: false })],
      default: [],
    },
    subjectsUpdatedBy: { type: String, enum: ["family", "provider", null], default: null },
    subjectsUpdatedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

module.exports = mongoose.model("MissionCalendar", missionCalendarSchema);
