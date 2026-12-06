// Aide et contact :
//   GET  /api/public/contact    → moyens de contacter ISD (WhatsApp, email) : monté dans publicRoutes
//   POST /api/support           { topic, message } → demande à l'équipe ISD (5 par heure au plus)
//   GET  /api/support           → mes demandes et l'échange avec l'équipe
//   POST /api/support/:id/reply { message } → répondre à l'équipe (échange suivi)
const express = require("express");
const router = express.Router();
const auth = require("../middleware/authMiddleware");
const SupportRequest = require("../models/SupportRequest");
const User = require("../models/User");
const Notification = require("../models/Notification");
const mongoose = require("mongoose");
const thread = require("../services/supportThread");

const TOPICS = ["payment", "mission", "account", "other"];
const TOPIC_LABELS = { payment: "Paiement", mission: "Mission", account: "Mon compte", other: "Autre question" };
const MAX_PER_HOUR = 5;
const TOO_MANY = "Vous avez déjà envoyé plusieurs demandes. L'équipe vous répond au plus vite ; pour une urgence, écrivez-nous sur WhatsApp.";

// Garde-fou par adresse IP contre les comptes multiples. Beaucoup d'abonnés mobiles partagent
// la même IP (NAT des opérateurs) : seuil large, et seuls comptent les envois valides de comptes
// connectés encore sous leur limite (un anonyme ne peut pas bloquer l'aide pour les autres).
const supportLimiter = require("../middleware/rateLimit")({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: "Trop de demandes envoyées depuis cette connexion. Réessayez dans un quart d'heure ou écrivez-nous sur WhatsApp.",
});

// Texte saisi : fins de ligne Windows/anciens Mac → \n, espaces multiples réduits, 2 lignes vides au plus.
const cleanText = (v) => (typeof v === "string"
  ? v.replace(/\r\n?/g, "\n").trim().replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n")
  : "");

// Coordonnées publiques d'ISD (réglées sur le serveur : WHATSAPP_ISD, CONTACT_EMAIL).
function contactInfo() {
  const wa = String(process.env.WHATSAPP_ISD || "").replace(/\D/g, "");
  const whatsapp = /^225\d{10}$/.test(wa) ? wa : null;
  const mail = String(process.env.CONTACT_EMAIL || "").trim();
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail) ? mail : null;
  return {
    whatsapp,
    whatsappDisplay: whatsapp ? `+225 ${whatsapp.slice(3).replace(/(\d{2})(?=\d)/g, "$1 ")}` : null,
    email,
  };
}

function readRequest(body) {
  const errors = {};
  const topic = TOPICS.includes(body?.topic) ? body.topic : null;
  if (!topic) errors.topic = "Choisissez le sujet de votre demande";
  const message = cleanText(body?.message);
  if (message.length < 10) errors.message = "Décrivez votre demande (10 caractères minimum)";
  else if (message.length > 1000) errors.message = "1000 caractères maximum";
  return Object.keys(errors).length ? { errors } : { topic, message };
}

// Côté utilisateur : l'équipe signe « Équipe ISD », jamais le nom du membre.
const serialize = (r, now = new Date()) => {
  const messages = thread.messagesOf(r).map((m) => ({ from: m.from, text: m.text, at: m.at }));
  const lastTeam = [...messages].reverse().find((m) => m.from === "team");
  return {
    id: String(r._id), topic: r.topic, topicLabel: TOPIC_LABELS[r.topic], message: r.message, status: r.status,
    reply: lastTeam ? { text: lastTeam.text, at: lastTeam.at } : null, messages,
    canReply: !thread.userReplyBlock(r, now), createdAt: r.createdAt,
  };
};

// Exempté de la modération des coordonnées (décision ISD) : la demande n'est lue que par l'équipe ISD.
router.post("/", auth, async (req, res) => {
  try {
    const input = readRequest(req.body);
    if (input.errors) return res.status(400).json({ message: "Merci de corriger les champs en surbrillance", errors: input.errors });
    const lastHour = () => ({ user: req.user.id, createdAt: { $gte: new Date(Date.now() - 3600 * 1000) } });
    if (await SupportRequest.countDocuments(lastHour()) >= MAX_PER_HOUR) return res.status(429).json({ message: TOO_MANY });
    const wait = supportLimiter.hit(req);
    if (wait) {
      res.set("Retry-After", String(wait));
      return res.status(429).json({ message: supportLimiter.message });
    }
    const user = await User.findById(req.user.id).select("role firstName").lean();
    if (!user) return res.status(401).json({ message: "Session expirée : reconnectez-vous." });
    const doc = await SupportRequest.create({ user: req.user.id, role: user.role, ...input, waitingSince: new Date() });

    // Requêtes simultanées : chacune recompte APRÈS son enregistrement et s'annule si la limite est dépassée.
    // La dernière enregistrée voit toutes les autres : jamais plus de MAX_PER_HOUR demandes conservées.
    if (await SupportRequest.countDocuments(lastHour()) > MAX_PER_HOUR) {
      await SupportRequest.deleteOne({ _id: doc._id });
      return res.status(429).json({ message: TOO_MANY });
    }

    res.status(201).json({ message: "Demande envoyée. L'équipe ISD vous répond ici et dans vos notifications.", request: serialize(doc) });

    // Prévenir l'équipe ISD après la réponse : texte générique, jamais le contenu du message.
    notifyAdmins(doc, req.user.id).catch((e) => console.error("notification demande d'aide", e.message));
    return undefined;
  } catch (err) {
    console.error("POST /support", err);
    if (res.headersSent) return undefined;
    return res.status(500).json({ message: "Envoi impossible pour le moment. Réessayez ou écrivez-nous sur WhatsApp." });
  }
});

async function notifyAdmins(doc, authorId, followUp = false) {
  const admins = await User.find({ isAdmin: true }).select("_id").lean();
  const title = followUp ? "Nouvelle réponse à une demande d'aide" : "Nouvelle demande d'aide";
  const notes = admins.filter((a) => String(a._id) !== String(authorId)).map((a) => ({
    userId: a._id, type: "system_alert", title,
    message: `${title} : ${TOPIC_LABELS[doc.topic]}`, metadata: { support: String(doc._id), admin: true },
  }));
  if (notes.length) await Notification.insertMany(notes, { ordered: false });
}

router.get("/", auth, async (req, res) => {
  try {
    const list = await SupportRequest.find({ user: req.user.id }).sort({ createdAt: -1 }).limit(20).lean();
    return res.json({ requests: list.map((r) => serialize(r)) });
  } catch (err) {
    console.error("GET /support", err);
    return res.status(500).json({ message: "Impossible de charger vos demandes. Réessayez." });
  }
});

// Réponse de la personne à l'équipe : la demande repasse « En attente ».
// Exemptée de la modération des coordonnées, comme la demande : seule l'équipe ISD la lit.
router.post("/:id/reply", auth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Demande introuvable" });
    const text = cleanText(req.body?.message);
    if (text.length < 2 || text.length > 1000) return res.status(400).json({ message: "Message de 2 à 1000 caractères", errors: { message: "2 à 1000 caractères" } });
    const r = await SupportRequest.findOne({ _id: req.params.id, user: req.user.id }).lean();
    if (!r) return res.status(404).json({ message: "Demande introuvable" });
    const now = new Date();
    const block = thread.userReplyBlock(r, now);
    if (block) return res.status(409).json({ message: block });
    const wait = supportLimiter.hit(req);
    if (wait) {
      res.set("Retry-After", String(wait));
      return res.status(429).json({ message: supportLimiter.message });
    }
    // Atomique : toujours « answered » et aucun message ajouté entre-temps (double envoi → 409).
    const n = (r.thread || []).length;
    const updated = await SupportRequest.findOneAndUpdate(
      { _id: r._id, user: req.user.id, status: "answered", [`thread.${n}`]: { $exists: false } },
      { $set: { status: "open", waitingSince: now }, $push: { thread: { from: "user", text, at: now } } },
      { new: true }
    ).lean();
    if (!updated) return res.status(409).json({ message: "Votre message a déjà été envoyé." });
    res.json({ message: "Message envoyé. L'équipe ISD vous répond ici et dans vos notifications.", request: serialize(updated, now) });
    notifyAdmins(updated, req.user.id, true).catch((e) => console.error("notification réponse d'aide", e.message));
    return undefined;
  } catch (err) {
    console.error("POST /support/:id/reply", err);
    if (res.headersSent) return undefined;
    return res.status(500).json({ message: "Envoi impossible pour le moment. Réessayez." });
  }
});

module.exports = router;
module.exports.contactInfo = contactInfo;
module.exports.TOPIC_LABELS = TOPIC_LABELS;
module.exports.cleanText = cleanText;
module.exports.supportLimiter = supportLimiter;
