// Contacts de confiance de la nounou (ses deux proches) : lecture et remplacement par elle-même.
// La famille les voit par GET /api/payments/:offerId/trust-contacts (engagements validés).
const express = require("express");
const router = express.Router();
const auth = require("../middleware/authMiddleware");
const restricted = require("../middleware/restriction");
const rateLimit = require("../middleware/rateLimit");
const User = require("../models/User");
const trust = require("../services/trustContacts");

const writeLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 5, key: (req) => req.user?.id,
  message: "Trop de modifications de vos contacts de confiance en peu de temps. Réessayez dans une heure.",
});

// Jamais le contenu saisi dans les journaux (noms, téléphones) : type d'erreur seulement.
const serverError = (res, err) => {
  console.error("contacts de confiance :", err?.name || "erreur", err?.code || "");
  return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
};

const meView = (user) => ({
  required: true,
  complete: trust.isComplete(user),
  contacts: trust.ownView(user?.trustContacts),
  consentAt: user?.trustContactsConsentAt || null,
  consentText: trust.CONSENT_TEXT,
  relations: trust.RELATIONS,
});

router.get("/me", auth, async (req, res) => {
  try {
    if (req.user.role !== "nanny") return res.json({ required: false });
    const user = await trust.loadNanny(req.user.id);
    if (!user) return res.status(404).json({ message: "Compte introuvable" });
    return res.json(meView(user));
  } catch (err) {
    return serverError(res, err);
  }
});

router.put("/me", auth, restricted, async (req, res) => {
  try {
    if (req.user.role !== "nanny") return res.status(403).json({ message: "Les contacts de confiance concernent uniquement les nounous." });
    const user = await trust.loadNanny(req.user.id);
    if (!user) return res.status(404).json({ message: "Compte introuvable" });
    const r = trust.validate(req.body, { ownPhone: user.phone });
    if (r.errors) {
      const keys = Object.keys(r.errors);
      return res.status(400).json({ message: keys.length === 1 ? r.errors[keys[0]] : "Merci de corriger les champs en surbrillance", errors: r.errors });
    }
    // Limite (5/h) comptée seulement pour un enregistrement valide : une saisie refusée ne bloque pas la nounou.
    const wait = writeLimiter.hit(req);
    if (wait) {
      res.set("Retry-After", String(wait));
      return res.status(429).json({ message: writeLimiter.message });
    }
    const hadNone = !(Array.isArray(user.trustContacts) && user.trustContacts.length);
    const { contacts, changed } = trust.assignIds(user.trustContacts, r.contacts);
    const now = new Date();
    await User.updateOne(
      { _id: req.user.id },
      { $set: { trustContacts: contacts, trustContactsConsentAt: now, trustContactsConsentVersion: trust.CONSENT_VERSION, trustContactsUpdatedAt: now } },
      { runValidators: true },
    );
    // Missions en cours : événement temps réel « trust:updated » à chaque enregistrement ; contact
    // modifié (nom, numéro ou lien) → avis neutre (1 par mission et par 24 h), case remise à zéro.
    try {
      // Premier ajout (ou réajout après retrait) : la famille est prévenue que les contacts sont disponibles.
      await trust.notifyChanged(req.app.get("io"), req.user.id, { notice: changed || hadNone, available: hadNone, now });
    } catch (err) {
      console.error("contacts de confiance (avis aux familles) :", err?.name || "erreur");
    }
    const saved = { ...user, trustContacts: contacts, trustContactsConsentAt: now };
    return res.json({ complete: trust.isComplete(saved), contacts: trust.ownView(contacts), consentAt: now });
  } catch (err) {
    if (err?.name === "ValidationError") return res.status(400).json({ message: "Merci de corriger les champs en surbrillance", errors: { contacts: "Contacts invalides." } });
    return serverError(res, err);
  }
});

// Retrait de ses contacts (ex. un proche ne souhaite plus être appelé) : permis même à un compte
// restreint (ses propres données). La barrière « avant de postuler » s'applique à nouveau ; les
// familles des missions en cours sont prévenues (avis neutre + trust:updated).
router.delete("/me", auth, async (req, res) => {
  try {
    if (req.user.role !== "nanny") return res.status(403).json({ message: "Les contacts de confiance concernent uniquement les nounous." });
    const user = await trust.loadNanny(req.user.id);
    if (!user) return res.status(404).json({ message: "Compte introuvable" });
    const had = Array.isArray(user.trustContacts) && user.trustContacts.length > 0;
    const now = new Date();
    await User.updateOne(
      { _id: req.user.id },
      { $unset: { trustContacts: 1 }, $set: { trustContactsConsentAt: null, trustContactsConsentVersion: null, trustContactsUpdatedAt: now } },
    );
    if (had) {
      try {
        await trust.notifyChanged(req.app.get("io"), req.user.id, { notice: true, now });
      } catch (err) {
        console.error("contacts de confiance (avis aux familles) :", err?.name || "erreur");
      }
    }
    return res.json({ complete: false, contacts: [], consentAt: null });
  } catch (err) {
    return serverError(res, err);
  }
});

module.exports = router;
module.exports.writeLimiter = writeLimiter;
