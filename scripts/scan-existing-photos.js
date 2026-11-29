// Contrôle des photos de profil DÉJÀ enregistrées (texte, QR), avec la même lecture locale que
// l'envoi d'une photo (services/photoScan.js). Aucune photo ni aucun compte n'est jamais modifié
// ou supprimé.
// Par défaut : aucune écriture en base, le résultat est seulement affiché.
// --report : seule écriture possible, la création d'un signalement « photo_review » pour l'équipe
//            ISD par photo suspecte ou illisible (sans doublon si un signalement ouvert existe déjà).
// Usage : node scripts/scan-existing-photos.js [--report]   (base locale)
//         sur le serveur en ligne, ajouter --production (choix explicite).
require("dotenv").config();
const mongoose = require("mongoose");
const User = require("../models/User");
const Report = require("../models/Report");
const photoScan = require("../services/photoScan");

const uri = process.env.MONGO_URI || "";
const production = process.argv.includes("--production");
const report = process.argv.includes("--report");

(async () => {
  if (!production && !/^mongodb:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(uri)) {
    console.error("Refusé : base distante. Sur le serveur en ligne, ajoutez --production.");
    process.exit(1);
  }
  try {
    await mongoose.connect(uri);
    const users = await User.find({ photo: { $regex: /^data:image\// } }).select("_id photo").lean();
    let flagged = 0;
    for (const u of users) {
      let r = await photoScan.scan(Buffer.from(u.photo.split(",")[1] || "", "base64"));
      while (r.result === "busy") r = await photoScan.scan(Buffer.from(u.photo.split(",")[1] || "", "base64"));
      const suspect = r.result === "contact";
      const unreadable = r.result !== "clean" && !suspect;
      if (unreadable) r.error = r.error || r.result;
      console.log(`${u._id} : ${suspect ? `SUSPECTE (${r.reasons.join(", ")})` : unreadable ? `à vérifier (${r.error})` : "ok"}`);
      if (!(suspect || unreadable)) continue;
      flagged += 1;
      if (!report) continue;
      const open = await Report.exists({ kind: "photo_review", against: u._id, status: "open" });
      if (open) continue;
      await Report.create({
        kind: "photo_review", against: u._id, byRole: "system", reason: "photo_review",
        comment: suspect
          ? `Photo de profil existante : coordonnées possibles détectées (${r.reasons.join(", ")}). À vérifier ; rien n'a été supprimé.`
          : `Photo de profil existante illisible automatiquement (${r.error}). À vérifier ; rien n'a été supprimé.`,
      });
    }
    console.log(`${users.length} photo(s) contrôlée(s), ${flagged} à vérifier${report ? " (signalées)" : " (aucun signalement créé : ajoutez --report)"}.`);
    await photoScan.shutdown();
    await mongoose.disconnect();
    process.exit(0);
  } catch (err) {
    console.error("Contrôle impossible :", err.message);
    process.exit(1);
  }
})();
