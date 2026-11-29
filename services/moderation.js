// Ancienne interface du compteur de tentatives (conservée) : voir services/sanctions.js,
// qui compte désormais toutes les tentatives (chat, candidature, offre, profil, photo) et applique
// l'échelle de sanctions. Le signalement « contact_strikes » tous les 5 refus est conservé.
const sanctions = require("./sanctions");

async function recordContactStrike(userId, source, details = {}) {
  const r = await sanctions.recordAttempt(userId, { source, ...details });
  return r ? r.contactStrikes : null;
}

module.exports = { recordContactStrike, STRIKE_ALERT: sanctions.STRIKE_ALERT, SOURCE_LABELS: sanctions.SOURCE_LABELS };
