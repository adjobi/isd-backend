const mongoose = require("mongoose");

// Liste d'interdiction : téléphones et emails des comptes fermés (bannis), jamais en clair.
// hash = HMAC-SHA256(clé serveur, valeur normalisée) : voir services/blocklist.js.
const blocklistSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ["phone", "email"], required: true },
    hash: { type: String, required: true, unique: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    by: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
blocklistSchema.index({ user: 1 });

module.exports = mongoose.model("Blocklist", blocklistSchema);
