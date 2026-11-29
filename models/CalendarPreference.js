const mongoose = require("mongoose");
const { Schema } = mongoose;

// Préférences d'alertes du calendrier (catégories coupées, heures calmes).
const calendarPreferenceSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    muted: { type: [String], default: [] },
    quietHours: {
      start: { type: String, default: "21:00" },
      end: { type: String, default: "06:00" },
    },
    localReminders: { type: Boolean, default: true },
  },
  { timestamps: true }
);

module.exports = mongoose.model("CalendarPreference", calendarPreferenceSchema);
