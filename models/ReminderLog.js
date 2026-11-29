const mongoose = require("mongoose");

// Rappels déjà envoyés par le planificateur (clé unique : jamais deux fois le même rappel,
// même après un redémarrage ou avec plusieurs instances). Effacés après 90 jours.
const reminderLogSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  at: { type: Date, default: Date.now, expires: 90 * 86400 },
});

module.exports = mongoose.model("ReminderLog", reminderLogSchema);
