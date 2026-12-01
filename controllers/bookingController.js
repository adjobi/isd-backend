const mongoose = require("mongoose");
const Booking = require("../models/Booking");
const Offer = require("../models/Offer");
const User = require("../models/User");
const sanctions = require("../services/sanctions");
const { readText, newContactReport, checkSplitContact } = require("../validators/profile");
const { readAmount } = require("../validators/offer");
const reviews = require("../services/reviews");
const Notification = require("../models/Notification");
const BookingReview = require("../models/BookingReview");
const { maskName, toPlain } = require("../utils/names");
const trust = require("../services/trustContacts");

// Autre partie d'une réservation : profil public seulement (jamais téléphone, email ni mot de passe),
// nom réduit à l'initiale (pas de facture ISD réglée sur une réservation).
const PUBLIC_USER = "firstName lastName photo photoStatus role city commune availability rating isVerified";
// Réservation issue d'une offre conclue : le salaire est TOUJOURS celui de l'accord
// (offer.agreedPrice / agreedUnit), jamais un prix envoyé par l'app.
const OFFER_PRICE_FIELDS = "agreedPrice agreedUnit family acceptedProvider";
function withAgreedPrice(o) {
  const offer = o?.offerId;
  if (!offer || typeof offer !== "object" || !("agreedPrice" in offer)) return o;
  const out = { ...o, offerId: offer._id };
  if (offer.agreedPrice) {
    out.price = offer.agreedPrice;
    out.pricingType = offer.agreedUnit || o.pricingType;
  }
  return out;
}
const maskBooking = (b, field) => {
  const o = withAgreedPrice(toPlain(b));
  return o && o[field] && typeof o[field] === "object" ? { ...o, [field]: maskName(o[field]) } : o;
};

// ======================
// HELPER: notifier l'autre partie (DB + socket temps réel)
// ======================
async function notifyUser(req, { userId, title, message, type, bookingId }) {
  const notification = await Notification.create({
    userId,
    title,
    message,
    type,
    relatedBookingId: bookingId,
    channel: "inapp",
  });

  const io = req.app.get("io");
  const onlineUsers = req.app.get("onlineUsers");
  const socketId = onlineUsers?.get(String(userId));
  if (io && socketId) {
    io.to(socketId).emit("new_notification", notification);
  }
  return notification;
}

// ======================
// CREATE BOOKING
// ======================
// Ancien parcours « réservation » : famille uniquement, prestataire réel et actif, textes contrôlés
// comme les offres (numéros masqués, autres coordonnées refusées, tentative comptée).
exports.createBooking = async (req, res) => {
  try {
    if (req.user.role !== "family") return res.status(403).json({ message: "Réservé aux familles" });
    const io = req.app.get("io");
    const onlineUsers = req.app.get("onlineUsers") || new Map();
    const body = req.body || {};
    const { providerId, offerId } = body;
    let { price, pricingType } = body;
    const errors = {};
    const contact = newContactReport();

    let provider = null;
    if (!mongoose.isValidObjectId(providerId)) errors.providerId = "Prestataire invalide";
    else {
      provider = await User.findById(providerId).select("role bannedAt banPending").lean();
      if (!provider || !["nanny", "tutor"].includes(provider.role) || provider.bannedAt || provider.banPending) errors.providerId = "Prestataire introuvable";
    }
    const description = body.description === undefined || body.description === null || body.description === ""
      ? "" : readText(body.description, { field: "description", min: 0, max: 600, label: "La description", errors, contact });
    const city = readText(typeof body.city === "string" ? body.city : "", { field: "city", min: 2, max: 60, label: "La ville", errors, contact });
    checkSplitContact({ data: { description: description || undefined, city }, stored: null, fields: ["description", "city"], errors, contact });

    let linkedOffer = null;
    if (offerId !== undefined && offerId !== null && offerId !== "") {
      if (!mongoose.isValidObjectId(offerId)) return res.status(400).json({ message: "Offre invalide" });
      const offer = await Offer.findById(offerId).select(OFFER_PRICE_FIELDS).lean();
      if (!offer || String(offer.family) !== String(req.user.id)) return res.status(404).json({ message: "Offre introuvable" });
      linkedOffer = offer._id;
      if (offer.agreedPrice) {
        price = offer.agreedPrice;
        pricingType = offer.agreedUnit || pricingType;
      }
    }
    if (!linkedOffer || !price) {
      const a = readAmount(price);
      if (a.error) errors.price = a.error;
    }
    if (pricingType !== undefined && !["hour", "day", "session", "month"].includes(pricingType)) errors.pricingType = "Unité de tarif invalide";

    const moderation = await sanctions.moderate(req.user.id, contact, "booking", errors);
    if (Object.keys(errors).length) {
      return res.status(400).json({ message: "Merci de corriger les champs en surbrillance", errors, ...(moderation ? { moderation } : {}) });
    }
    const booking = await Booking.create({
      familyId: req.user.id,
      providerId,
      serviceType: provider.role,
      description,
      city,
      price,
      ...(pricingType ? { pricingType } : {}),
      ...(linkedOffer ? { offerId: linkedOffer } : {}),
      status: "pending",
    });
    const providerSocket = onlineUsers.get(String(providerId));
    if (providerSocket && io) {
      io.to(providerSocket).emit("new_booking", {
        message: "Nouvelle demande de réservation",
        booking,
      });
    }
    return res.status(201).json({
      message: "Booking envoyé + notification live",
      booking,
      ...(moderation ? { moderation } : {}),
    });
  } catch (error) {
    console.error("createBooking", error);
    return res.status(500).json({ message: "Réservation impossible pour le moment. Réessayez." });
  }
};

// ======================
// FAMILY BOOKINGS
// Exclut les réservations que la famille a retirées de son historique.
// ======================
exports.getFamilyBookings = async (req, res) => {
  try {
    const bookings = await Booking.find({
      familyId: req.user.id,
      familyHidden: { $ne: true },
    }).populate("providerId", PUBLIC_USER).populate("offerId", OFFER_PRICE_FIELDS);
    res.json(bookings.map((b) => maskBooking(b, "providerId")));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ======================
// PROVIDER BOOKINGS
// Exclut les réservations que le prestataire a retirées de son historique.
// ======================
exports.getProviderBookings = async (req, res) => {
  try {
    const bookings = await Booking.find({
      providerId: req.user.id,
      providerHidden: { $ne: true },
    }).populate("familyId", PUBLIC_USER).populate("offerId", OFFER_PRICE_FIELDS);
    res.json(bookings.map((b) => maskBooking(b, "familyId")));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ======================
// MISSIONS TERMINÉES (prestataire)
// Pour affichage dans le profil enrichi
// ======================
exports.getCompletedMissions = async (req, res) => {
  try {
    const missions = await Booking.find({
      providerId: req.user.id,
      status: "completed",
    })
      .populate("familyId", "firstName lastName city")
      .sort({ updatedAt: -1 });

    res.json(missions.map((m) => maskBooking(m, "familyId")));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ======================
// PROVIDER ACTION (ACCEPT / REJECT)
// ======================
// Seul le prestataire de la réservation répond, et seulement à une demande en attente
// (avant : n'importe quel compte pouvait donner n'importe quel statut à n'importe quelle réservation).
exports.providerAction = async (req, res) => {
  try {
    const { status } = req.body || {};
    if (!["accepted", "rejected"].includes(status)) return res.status(400).json({ message: "Réponse invalide", errors: { status: "accepted ou rejected" } });
    const booking = await Booking.findById(req.params.id);
    if (!booking) return res.status(404).json({ message: "Réservation introuvable" });
    if (String(booking.providerId) !== String(req.user.id)) return res.status(403).json({ message: "Vous n'êtes pas autorisé à modifier cette réservation" });
    if (booking.status !== "pending") return res.status(409).json({ message: "Cette demande a déjà reçu une réponse." });
    // Nounou qui accepte une réservation : contacts de confiance exigés (refuser reste possible).
    if (status === "accepted" && !(await trust.requireComplete(req, res))) return undefined;
    booking.status = status;
    await booking.save();
    res.json(booking);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ======================
// START SERVICE
// Enregistre automatiquement la date de début de mission (une seule fois).
// ======================
exports.startService = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);
    if (!booking) {
      return res.status(404).json({ message: "Réservation introuvable" });
    }
    if (![String(booking.familyId), String(booking.providerId)].includes(String(req.user.id))) {
      return res.status(403).json({ message: "Vous n'êtes pas autorisé à modifier cette réservation" });
    }
    if (!["accepted", "scheduled", "active"].includes(booking.status)) {
      return res.status(409).json({ message: "Cette réservation ne peut pas commencer." });
    }

    booking.status = "active";
    if (!booking.startDate) {
      booking.startDate = new Date();
    }
    await booking.save();

    res.json(booking);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ======================
// COMPLETE SERVICE
// Enregistre automatiquement la date de fin de mission.
// ======================
exports.completeService = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);
    if (!booking) {
      return res.status(404).json({ message: "Réservation introuvable" });
    }
    if (![String(booking.familyId), String(booking.providerId)].includes(String(req.user.id))) {
      return res.status(403).json({ message: "Vous n'êtes pas autorisé à modifier cette réservation" });
    }
    if (!["accepted", "scheduled", "active", "completed"].includes(booking.status)) {
      return res.status(409).json({ message: "Cette réservation ne peut pas être terminée." });
    }

    const now = new Date();
    booking.status = "completed";
    booking.endDate = now;
    if (!booking.startDate) {
      booking.startDate = now;
    }
    await booking.save();

    res.json(booking);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ======================
// CANCEL BOOKING (rupture d'accord par la famille ou le prestataire)
// ======================
exports.cancelBooking = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);

    if (!booking) {
      return res.status(404).json({ message: "Réservation introuvable" });
    }

    const userId = String(req.user.id);
    const isFamily = String(booking.familyId) === userId;
    const isProvider = String(booking.providerId) === userId;

    if (!isFamily && !isProvider) {
      return res.status(403).json({
        message: "Vous n'êtes pas autorisé à modifier cette réservation",
      });
    }

    if (["completed", "cancelled", "rejected"].includes(booking.status)) {
      return res.status(400).json({
        message: `Impossible d'annuler une réservation déjà ${booking.status === "completed" ? "terminée" : "annulée"}`,
      });
    }

    booking.status = "cancelled";
    await booking.save();

    // Identifier l'autre partie à notifier
    const otherPartyId = isFamily ? booking.providerId : booking.familyId;
    const initiatorLabel = isFamily ? "la famille" : "le prestataire";

    await notifyUser(req, {
      userId: otherPartyId,
      title: "Réservation annulée",
      message: `${initiatorLabel.charAt(0).toUpperCase() + initiatorLabel.slice(1)} a mis fin à votre collaboration pour cette réservation.`,
      type: "booking_cancelled",
      bookingId: booking._id,
    });

    res.json({
      message: "Réservation annulée avec succès",
      booking,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ======================
// RETIRER DE L'HISTORIQUE (par profil, sans supprimer pour l'autre partie)
// Disponible uniquement pour les réservations terminées : completed,
// cancelled ou rejected (pas pour une mission encore active/en attente).
// ======================
exports.hideBooking = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);
    if (!booking) {
      return res.status(404).json({ message: "Réservation introuvable" });
    }

    const userId = String(req.user.id);
    const isFamily = String(booking.familyId) === userId;
    const isProvider = String(booking.providerId) === userId;

    if (!isFamily && !isProvider) {
      return res.status(403).json({
        message: "Vous n'êtes pas autorisé à modifier cette réservation",
      });
    }

    if (!["completed", "cancelled", "rejected"].includes(booking.status)) {
      return res.status(400).json({
        message: "Vous ne pouvez retirer de l'historique qu'une réservation terminée ou annulée",
      });
    }

    if (isFamily) booking.familyHidden = true;
    if (isProvider) booking.providerHidden = true;
    await booking.save();

    res.json({ message: "Réservation retirée de votre historique" });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ======================
// NOTER LA COLLABORATION (après une mission terminée)
// Chaque partie peut noter l'autre une seule fois par réservation.
// ======================
exports.submitReview = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);
    if (!booking) {
      return res.status(404).json({ message: "Réservation introuvable" });
    }

    if (booking.status !== "completed") {
      return res.status(400).json({
        message: "Vous ne pouvez noter qu'une collaboration terminée",
      });
    }

    const userId = String(req.user.id);
    const isFamily = String(booking.familyId) === userId;
    const isProvider = String(booking.providerId) === userId;

    if (!isFamily && !isProvider) {
      return res.status(403).json({
        message: "Vous n'êtes pas autorisé à noter cette collaboration",
      });
    }

    if ((isFamily && booking.familyReviewed) || (isProvider && booking.providerReviewed)) {
      return res.status(400).json({ message: "Vous avez déjà noté cette collaboration" });
    }

    // Note et commentaire : même règle que les avis publics (coordonnée refusée, tentative comptée).
    const contact = newContactReport();
    const input = reviews.readReview(req.body, contact);
    if (input.errors) {
      const moderation = await sanctions.moderate(req.user.id, contact, "review", input.errors);
      const message = input.errors.rating ? "La note doit être comprise entre 1 et 5" : Object.values(input.errors)[0];
      return res.status(400).json({ message, errors: input.errors, ...(moderation ? { moderation } : {}) });
    }
    const ratingNum = input.rating;
    const comment = input.comment;

    const toUserId = isFamily ? booking.providerId : booking.familyId;
    const fromRole = isFamily ? "family" : "provider";

    const review = await BookingReview.create({
      bookingId: booking._id,
      fromUserId: req.user.id,
      toUserId,
      fromRole,
      rating: ratingNum,
      comment: comment || "",
    });

    if (isFamily) booking.familyReviewed = true;
    if (isProvider) booking.providerReviewed = true;
    await booking.save();

    await notifyUser(req, {
      userId: toUserId,
      title: "Nouvelle note reçue ⭐",
      message: "Vous avez reçu une note pour une collaboration terminée.",
      type: "review_received",
      bookingId: booking._id,
    });

    res.status(201).json({ message: "Note envoyée, merci !", review, booking });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(400).json({ message: "Vous avez déjà noté cette collaboration" });
    }
    res.status(500).json({ message: error.message });
  }
};
