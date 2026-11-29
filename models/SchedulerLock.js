const mongoose = require("mongoose");

// Verrou du planificateur interne : une seule instance du serveur exécute une tâche à la fois.
const schedulerLockSchema = new mongoose.Schema(
  {
    _id: { type: String },
    owner: { type: String, required: true },
    until: { type: Date, required: true },
  },
  { timestamps: true }
);

module.exports = mongoose.model("SchedulerLock", schedulerLockSchema);
