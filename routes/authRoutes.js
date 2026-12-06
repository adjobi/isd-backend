const express = require("express");
const router = express.Router();
const { register, login } = require("../controllers/authController");
const authMiddleware = require("../middleware/authMiddleware");
const User = require("../models/User");
const IdentityCheck = require("../models/IdentityCheck");
const Report = require("../models/Report");
const { validateProfile, checkSplitContact, checkPricing, PUBLIC_PROFILE_FIELDS, SPLIT_PROFILE_FIELDS } = require("../validators/profile");
const sanctions = require("../services/sanctions");
const blocklist = require("../services/blocklist");
const photoScan = require("../services/photoScan");
const restricted = require("../middleware/restriction");
const trust = require("../services/trustContacts");

const PHOTO_REFUSED = "Photo refusée : elle contient un numéro, un email, un réseau social ou un code QR.";
const PHOTO_TOO_LARGE = "Photo trop grande : choisissez une image plus petite.";
const PHOTO_UNREADABLE = "Image illisible.";
const BUSY = "Réessayez dans un instant.";
const PHOTO_REASONS = { phone: "numéro", email: "email", handle: "@compte", link: "lien", social: "réseau social", qr: "code QR" };

// Profil renvoyé à l'utilisateur lui-même : jamais l'historique anti-fraude ni la date de fermeture.
// Contacts de confiance : jamais ici (seulement GET /api/trust-contacts/me) ; la nounou reçoit
// trustContactsComplete pour être prévenue AVANT de postuler.
function selfView(user) {
  const { bannedAt, fraudLog, contactStrikes, password, photoPrevious, identityHashes, trustContacts,
    trustContactsConsentAt, trustContactsConsentVersion, trustContactsUpdatedAt, ...rest } = user;
  // Suppression programmée : dates seulement (ni offres mises en pause, ni motif de suspension de l'équipe).
  const out = { ...rest, id: user._id, ...sanctions.publicSanction(user), deletion: require("../services/accountDeletion").publicDeletion(user.deletion) };
  if (user.role === "nanny") out.trustContactsComplete = trust.isComplete(user);
  return out;
}
// Modifications de profil limitées par compte (anti-abus, essais répétés de coordonnées).
const profileLimiter = require("../middleware/rateLimit")({
  windowMs: 60 * 60 * 1000,
  max: 30,
  key: (req) => req.user?.id,
  message: "Trop de modifications du profil en peu de temps. Réessayez dans une heure.",
});
const { NAME_CHANGED_REASON, rejectPendingUpdate } = require("../services/identity");

// ======================
// AUTH PUBLIC
// ======================
// Inscriptions limitées par adresse IP (contre la création de comptes en masse).
const registerLimiter = require("../middleware/rateLimit")({
  windowMs: 60 * 60 * 1000,
  max: 10,
  message: "Trop d'inscriptions depuis cette connexion. Réessayez dans une heure.",
});
router.post("/register", registerLimiter, register);
router.post("/login", login);

// ======================
// AUTH PROTECTED
// ======================
router.get("/me", authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("-password +trustContacts +trustContactsConsentAt").lean();
    if (!user) return res.status(404).json({ message: "Compte introuvable" });
    return res.json({ message: "Utilisateur connecté", user: selfView(user) });
  } catch (err) {
    console.error("GET /auth/me", err);
    return res.status(500).json({ message: "Impossible de charger le profil. Réessayez." });
  }
});

// ======================
// METTRE À JOUR DISPONIBILITÉ
// ======================
router.put("/availability", authMiddleware, async (req, res) => {
  try {
    const { availability } = req.body;
    if (!["available", "busy", "away", "holiday"].includes(availability)) {
      return res.status(400).json({ message: "Statut invalide" });
    }
    await User.findByIdAndUpdate(req.user.id, { availability, availabilityUpdatedAt: new Date(), availabilityRemindedAt: null });
    return res.json({ message: "Disponibilité mise à jour" });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
});

// ======================
// METTRE À JOUR LE PROFIL ENRICHI
// ======================
// Corps limité à 450 Ko (photo de 300 Ko max en base64) : voir PROFILE_BODY_LIMIT dans server.js.
router.put("/profile", authMiddleware, restricted, profileLimiter, async (req, res) => {
  try {
    const { updates, errors, contact } = validateProfile(req.body, req.user.role);
    // Statut choisi ou confirmé (même inchangé) : date à jour, relance « statut à vérifier » remise à zéro.
    if (updates.availability) { updates.availabilityUpdatedAt = new Date(); updates.availabilityRemindedAt = null; }
    let code;
    const current = await User.findById(req.user.id)
      .select(`firstName lastName isVerified phone photo role pricingType pricingAmount ${PUBLIC_PROFILE_FIELDS.join(" ")} +trustContacts`).lean();
    if (!current) return res.status(404).json({ message: "Compte introuvable" });
    checkPricing(updates, current, errors);

    // Nounou : le téléphone du compte ne peut pas être celui d'un de ses contacts de confiance.
    if (updates.phone && Array.isArray(current.trustContacts) && current.trustContacts.some((c) => trust.samePhone(c.phone, updates.phone))) {
      errors.phone = "Ce numéro est celui d'un de vos contacts de confiance : indiquez le vôtre.";
    }

    // Numéro réparti entre plusieurs champs (ou avec les textes déjà enregistrés) : refus.
    checkSplitContact({ data: updates, stored: current, fields: SPLIT_PROFILE_FIELDS, errors, contact });

    // Nouveau téléphone d'un compte fermé : refusé (message neutre).
    if (updates.phone && updates.phone !== current.phone && await blocklist.isBlocked({ phone: updates.phone })) {
      errors.phone = blocklist.BLOCKED_MESSAGE;
      code = "blocked_identity";
    }

    // Photo nouvelle : dimensions, lecture locale du texte et des codes QR.
    let photoPending = null;
    const newPhoto = !Object.keys(errors).length && updates.photo && (current.photo || "") !== updates.photo;
    if (newPhoto) {
      const scan = await photoScan.scan(Buffer.from(updates.photo.split(",")[1] || "", "base64"));
      if (scan.result === "busy") return res.status(503).json({ code: "busy", message: BUSY });
      if (scan.result === "too_large") return res.status(400).json({ code: "photo_too_large", message: PHOTO_TOO_LARGE, errors: { photo: PHOTO_TOO_LARGE } });
      if (scan.result === "unreadable") return res.status(400).json({ code: "photo_unreadable", message: PHOTO_UNREADABLE, errors: { photo: PHOTO_UNREADABLE } });
      if (scan.result === "contact") {
        errors.photo = PHOTO_REFUSED;
        code = "photo_contact";
        contact.refused.push("photo");
        contact.excerpts.push(`[photo refusée : ${scan.reasons.map((r) => PHOTO_REASONS[r] || r).join(", ")}]`);
      } else if (scan.result === "ocr_failed") {
        photoPending = scan.error || "erreur inconnue";
      }
    }

    // Coordonnées masquées ou refusées : une seule tentative comptée pour la requête.
    const onlyPhoto = contact.refused.length === 1 && contact.refused[0] === "photo" && !contact.masked.length;
    const moderation = await sanctions.moderate(req.user.id, contact, onlyPhoto ? "photo" : "profile", errors);
    if (Object.keys(errors).length > 0) {
      const keys = Object.keys(errors);
      const message = keys.length === 1 && (keys[0] === "photo" || code === "blocked_identity") ? errors[keys[0]] : "Merci de corriger les champs en surbrillance";
      return res.status(400).json({ message, errors, ...(code ? { code } : {}), ...(moderation ? { moderation } : {}) });
    }
    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ message: "Aucune modification à enregistrer" });
    }

    // Nom, prénom ou photo réellement modifiés : le badge « Vérifié » ne vaut plus. Il est retiré dans la
    // MÊME écriture que l'enregistrement du profil (jamais avant, jamais en tâche détachée).
    const wasVerified = !!current.isVerified;
    const nameChanged = (updates.firstName !== undefined && updates.firstName !== current.firstName)
      || (updates.lastName !== undefined && updates.lastName !== current.lastName);
    const photoChanged = updates.photo !== undefined && (updates.photo || "") !== (current.photo || "");
    const write = { $set: { ...updates } };
    if (nameChanged || photoChanged) {
      write.$set.isVerified = false;
      write.$unset = { verifiedAt: 1 };
    }
    // Photo : contrôlée → visible ; lecture impossible → « en vérification » (cachée aux autres),
    // l'ancienne photo est gardée pour être rétablie si l'équipe refuse la nouvelle.
    if (photoChanged) {
      write.$set.photoStatus = photoPending ? "pending_review" : "ok";
      if (photoPending) write.$set.photoPrevious = current.photo || "";
    }
    // Ancien téléphone gardé en HMAC (bloqué aussi si le compte est fermé un jour).
    if (updates.phone && current.phone && updates.phone !== current.phone) {
      const old = blocklist.entriesFor({ phone: current.phone }).map((e) => ({ ...e, at: new Date() }));
      if (old.length) write.$push = { identityHashes: { $each: old, $slice: -20 } };
    }
    const user = await User.findByIdAndUpdate(req.user.id, write, { new: true, runValidators: true })
      .select("-password +trustContacts +trustContactsConsentAt")
      .lean();
    if (!user) return res.status(404).json({ message: "Compte introuvable" });
    // Photo antérieure à la date de version : on la date maintenant pour son adresse publique.
    if (user.photo && !user.photoUpdatedAt) {
      user.photoUpdatedAt = new Date();
      await User.updateOne({ _id: user._id }, { $set: { photoUpdatedAt: user.photoUpdatedAt } });
    }
    // Nouveau nom : une demande de vérification en attente porte l'ancien nom, elle est annulée.
    let identityCancelled = false;
    if (nameChanged) {
      const r = await IdentityCheck.updateMany({ user: user._id, status: "pending" }, rejectPendingUpdate(NAME_CHANGED_REASON));
      identityCancelled = (r.modifiedCount || 0) > 0;
    }
    // Lecture automatique impossible : l'équipe ISD vérifie la photo (Espace ISD › Photos à vérifier).
    if (photoPending && photoChanged) {
      await Report.create({
        kind: "photo_review", against: user._id, byRole: "system", reason: "photo_review",
        comment: `Lecture automatique de la nouvelle photo de profil impossible (${photoPending}) : photo cachée aux autres utilisateurs jusqu'à votre décision.`,
      }).catch((err) => console.error("signalement photo_review", err.message));
    }
    const body = { message: "Profil mis à jour", user: selfView(user) };
    if (moderation) body.moderation = moderation;
    if (photoPending && photoChanged) body.notice = "Photo enregistrée : elle est en vérification par l'équipe ISD et reste cachée aux autres utilisateurs en attendant.";
    else if (identityCancelled) body.notice = `${NAME_CHANGED_REASON}.`;
    else if ((nameChanged || photoChanged) && wasVerified) {
      body.notice = "Profil modifié : refaites la vérification d'identité pour retrouver le badge « Identité vérifiée ».";
    }
    return res.json(body);
  } catch (err) {
    console.error("PUT /auth/profile", err);
    return res.status(500).json({ message: "Impossible d’enregistrer le profil. Réessayez." });
  }
});

module.exports = router;
module.exports.registerLimiter = registerLimiter;
module.exports.profileLimiter = profileLimiter;
