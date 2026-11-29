const mongoose = require("mongoose");
const { Schema } = mongoose;

// Événement personnel (indisponibilité, rendez-vous) : visible de son seul auteur.
const personalEventSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    title: { type: String, required: true },
    date: { type: String, required: true },
    start: { type: String, default: null },
    end: { type: String, default: null },
    kind: { type: String, enum: ["unavailable", "appointment", "other"], default: "other" },
    note: { type: String, default: "" },
  },
  { timestamps: true }
);
personalEventSchema.index({ userId: 1, date: 1 });

module.exports = mongoose.model("PersonalEvent", personalEventSchema);
