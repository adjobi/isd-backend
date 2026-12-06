// Espace ISD : recherche d'une personne et fiche complète (compte, activité, suivi, journal).
// Monté sous /api/admin/users, derrière auth + adminOnly (routes/adminRoutes.js).
// Jamais renvoyés : mot de passe, secrets de double authentification, pièces d'identité, fiche
// enfant (chiffrée, réservée à la mission), contacts de confiance (lisibles dans le contrat,
// lecture journalisée), traces anti-fraude détaillées. Chaque ouverture de fiche est journalisée.
const express = require("express");
const offerModeration = require("../services/offerModeration");
const mongoose = require("mongoose");
const router = express.Router();
const User = require("../models/User");
const Offer = require("../models/Offer");
const Contract = require("../models/Contract");
const Invoice = require("../models/Invoice");
const Report = require("../models/Report");
const SupportRequest = require("../models/SupportRequest");
const MissionReview = require("../models/MissionReview");
const IdentityCheck = require("../models/IdentityCheck");
const AdminLog = require("../models/AdminLog");
const UserActivity = require("../models/UserActivity");
const TeamNote = require("../models/TeamNote");
const { requireRight } = require("../middleware/admin");
const { validateNote, noteItem } = require("../services/teamNotes");
const { lastDayOf } = require("../services/calendar/time");
const { REASON_LABELS, stateOf } = require("../services/engagement");
const { ROLE_LABELS, roleOf, can } = require("../services/teamRoles");

const SEARCH_MIN = 2;
const SEARCH_MAX = 60;
const SEARCH_LIMIT = 20;
const LIST_LIMIT = 50;
const NOTES_LIMIT = 30;

const LIST_FIELDS = "firstName lastName role email phone city commune isAdmin teamOnly createdAt bannedAt banPending restrictedUntil deletedAt";
const PROFILE_FIELDS = [
  "firstName lastName role email phone city commune createdAt isAdmin adminRole teamOnly twoFactorEnabled",
  "isVerified verifiedAt photo photoStatus availability rating reviewCount serviceType subjects pricingType pricingAmount bio skills isProfileCompleted",
  "fraudAttempts sanctionLevel restrictedUntil banPending bannedAt trustContacts deletion deletedAt",
].join(" ");

const serverError = (res, err) => {
  console.error("admin fiche", err);
  return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
};
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Recherche tolérante aux accents : « aicha » trouve « Aïcha », « gregoire » trouve « Grégoire ».
const ACCENTS = { a: "aàâäáã", e: "eéèêë", i: "iîïíì", o: "oôöóò", u: "uùûüú", c: "cç", n: "nñ", y: "yÿ" };
const accentRe = (word) => [...word.toLowerCase()].map((ch) => (ACCENTS[ch] ? `[${ACCENTS[ch]}]` : escapeRe(ch))).join("");
const name = (u) => (u ? `${u.firstName || ""} ${u.lastName || ""}`.trim() : "");
const providerRole = (role) => role === "nanny" || role === "tutor";

function listItem(u, now = new Date()) {
  return {
    _id: u._id, firstName: u.firstName || "", lastName: u.lastName || "", role: u.role, email: u.deletedAt ? "" : u.email || "", phone: u.deletedAt ? "" : u.phone || "",
    city: u.city || "", commune: u.commune || "", createdAt: u.createdAt || null, team: !!(u.isAdmin || u.teamOnly),
    sanction: u.bannedAt ? "banned" : u.banPending ? "ban_pending" : u.restrictedUntil && new Date(u.restrictedUntil) > now ? "restricted" : null,
  };
}

// ================================
// RECHERCHE : nom, prénom, email, téléphone (tout format) ou référence de facture
// ================================
router.get("/search", async (req, res) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q.trim().replace(/\s+/g, " ") : "";
    if (q.length < SEARCH_MIN || q.length > SEARCH_MAX) {
      return res.status(400).json({ message: `Saisissez entre ${SEARCH_MIN} et ${SEARCH_MAX} caractères.`, errors: { q: "Recherche trop courte ou trop longue" } });
    }
    const or = [];
    const ids = [];
    // Référence de facture : les deux parties.
    if (/^isd-?[a-z0-9]{2,}$/i.test(q)) {
      const ref = q.toUpperCase().replace(/^ISD-?/, "ISD-");
      const invoices = await Invoice.find({ reference: { $regex: `^${escapeRe(ref)}` } }).select("family provider").limit(5).lean();
      for (const inv of invoices) ids.push(inv.family, inv.provider);
    }
    const digits = q.replace(/\D/g, "");
    // Téléphone : stocké « +225XXXXXXXXXX » ; « 07 01 66 », « 0701… » ou « +225 07… » le trouvent.
    if (digits.length >= 4 && digits.length >= q.replace(/[\s+().-]/g, "").length - 1) {
      or.push({ phone: { $regex: escapeRe(digits.startsWith("225") && digits.length > 10 ? digits.slice(3) : digits) } });
    }
    // Email : adresse complète ou morceau sans espace (« koffi@ », « recette.isd »).
    if (!q.includes(" ")) or.push({ email: { $regex: escapeRe(q.toLowerCase()), $options: "i" } });
    // Nom : chaque mot doit figurer dans le prénom ou le nom.
    const words = q.split(" ").filter((w) => w.length >= 2 && /\p{L}/u.test(w)).slice(0, 4);
    if (words.length && !q.includes("@")) {
      or.push({ $and: words.map((w) => ({ $or: [{ firstName: { $regex: accentRe(w), $options: "i" } }, { lastName: { $regex: accentRe(w), $options: "i" } }] })) });
    }
    if (ids.length) or.push({ _id: { $in: ids } });
    if (!or.length) return res.json({ q, users: [] });
    const users = await User.find({ $or: or }).select(LIST_FIELDS).sort({ createdAt: -1 }).limit(SEARCH_LIMIT).lean();
    const now = new Date();
    return res.json({ q, users: users.map((u) => listItem(u, now)) });
  } catch (err) {
    return serverError(res, err);
  }
});

// ================================
// FICHE
// ================================
router.get("/:userId", async (req, res) => {
  try {
    const id = req.params.userId;
    if (!mongoose.isValidObjectId(id)) return res.status(404).json({ message: "Compte introuvable" });
    const u = await User.findById(id).select(PROFILE_FIELDS).lean();
    if (!u) return res.status(404).json({ message: "Compte introuvable" });
    const now = new Date();
    const isProvider = providerRole(u.role);
    const mine = { $or: [{ family: u._id }, { provider: u._id }] };

    const [lastActivity, identity, contracts, invoices, reportsAgainst, reportsBy, support, reviews, offers, notes] = await Promise.all([
      // Dernier jour d'utilisation de l'app (suivi d'activité des statistiques : un jour, rien d'autre).
      UserActivity.findOne({ user: u._id }).sort({ day: -1 }).select("day").lean(),
      IdentityCheck.findOne({ user: u._id }).sort({ submittedAt: -1 }).select("status docType submittedAt decidedAt rejectReason").lean(),
      Contract.find(mine).sort({ createdAt: -1 }).limit(LIST_LIMIT).lean(),
      Invoice.find(mine).sort({ createdAt: -1 }).limit(LIST_LIMIT).select("reference amount status createdAt paidAt offerId family provider reminders rejectReason").lean(),
      Report.find({ against: u._id }).sort({ createdAt: -1 }).limit(LIST_LIMIT).select("kind reason comment status createdAt byRole by").lean(),
      Report.find({ by: u._id }).sort({ createdAt: -1 }).limit(LIST_LIMIT).select("kind reason comment status createdAt against").lean(),
      SupportRequest.find({ user: u._id }).sort({ createdAt: -1 }).limit(LIST_LIMIT).select("topic message status createdAt").lean(),
      MissionReview.find(isProvider ? { provider: u._id } : { family: u._id }).sort({ createdAt: -1 }).limit(LIST_LIMIT).select("rating comment status createdAt family provider").lean(),
      isProvider
        ? Offer.find({ "applications.provider": u._id }).sort({ createdAt: -1 }).limit(LIST_LIMIT).select("family description serviceType status createdAt applications").lean()
        : Offer.find({ family: u._id }).sort({ createdAt: -1 }).limit(LIST_LIMIT).select("description serviceType duration status createdAt applications acceptedProvider agreedPrice agreedUnit moderation").lean(),
      // Notes internes de l'équipe (jamais montrées à la personne).
      TeamNote.find({ user: u._id }).sort({ createdAt: -1 }).limit(NOTES_LIMIT).populate("author", "firstName lastName").populate("doneBy", "firstName lastName").lean(),
    ]);

    // Noms des autres parties (une seule requête).
    const otherIds = new Set();
    const other = (doc) => (String(doc.family) === String(u._id) ? doc.provider : doc.family);
    for (const d of [...contracts, ...invoices, ...reviews]) if (other(d)) otherIds.add(String(other(d)));
    for (const r of reportsAgainst) if (r.by) otherIds.add(String(r.by));
    for (const r of reportsBy) if (r.against) otherIds.add(String(r.against));
    if (isProvider) for (const o of offers) otherIds.add(String(o.family));
    const others = otherIds.size ? await User.find({ _id: { $in: [...otherIds] } }).select("firstName lastName role").lean() : [];
    const byId = new Map(others.map((o) => [String(o._id), { _id: o._id, name: name(o), role: o.role }]));
    const party = (oid) => (oid ? byId.get(String(oid)) || { _id: oid, name: "Compte supprimé", role: null } : null);

    // Journal : actions de l'équipe sur ce compte ou sur ses factures (consultations de fiche exclues).
    const logs = await AdminLog.find({
      action: { $ne: "user_viewed" },
      $or: [{ "details.userId": String(u._id) }, { invoice: { $in: invoices.map((i) => i._id) } }],
    }).sort({ createdAt: -1 }).limit(30).populate("admin", "firstName lastName").lean();

    const sanction = u.bannedAt ? "banned" : u.banPending ? "ban_pending" : u.restrictedUntil && new Date(u.restrictedUntil) > now ? "restricted" : null;
    const body = {
      user: {
        _id: u._id, firstName: u.firstName || "", lastName: u.lastName || "", role: u.role, email: u.deletedAt ? "" : u.email || "", phone: u.deletedAt ? "" : u.phone || "",
        city: u.city || "", commune: u.commune || "", createdAt: u.createdAt || null, lastActiveDay: lastActivity?.day || null,
        team: !!(u.isAdmin || u.teamOnly), twoFactorEnabled: !!u.twoFactorEnabled,
        teamRole: u.isAdmin ? ROLE_LABELS[roleOf(u)] : null,
        hasPhoto: !!u.photo, photoStatus: u.photoStatus || "ok", isVerified: !!u.isVerified, verifiedAt: u.verifiedAt || null,
        ...(isProvider ? {
          availability: u.availability || null, rating: u.rating || 0, reviewCount: u.reviewCount || 0, subjects: u.subjects || [],
          pricingType: u.pricingType || null, pricingAmount: u.pricingAmount || null, bio: u.bio || "", skills: u.skills || [],
          isProfileCompleted: !!u.isProfileCompleted, trustContactsCount: (u.trustContacts || []).length,
        } : {}),
      },
      sanctions: {
        state: sanction, fraudAttempts: u.fraudAttempts || 0, sanctionLevel: u.sanctionLevel || 0,
        restrictedUntil: u.restrictedUntil || null, banPending: !!u.banPending, bannedAt: u.bannedAt || null,
      },
      // Suppression demandée par le titulaire (rubrique Modération › Suppressions).
      deletion: u.deletedAt ? { deletedAt: u.deletedAt } : u.deletion?.requestedAt
        ? { requestedAt: u.deletion.requestedAt, effectiveAt: u.deletion.effectiveAt, suspended: !!u.deletion.suspendedAt } : null,
      identity: identity ? { status: identity.status, docType: identity.docType, submittedAt: identity.submittedAt, decidedAt: identity.decidedAt || null, rejectReason: identity.rejectReason || null } : null,
      missions: contracts.map((c) => ({
        offerId: c.offerId, other: party(other(c)), state: stateOf(c, now), serviceType: c.terms?.serviceType || null,
        agreedPrice: c.terms?.agreedPrice || null, unit: c.terms?.unit || null, startDate: c.terms?.startDate || null,
        endedAt: c.endedAt || null, lastDay: lastDayOf(c.endedAt), endReason: c.endReason || null,
      })),
      invoices: invoices.map((i) => ({
        _id: i._id, reference: i.reference, amount: i.amount, status: i.status, createdAt: i.createdAt, paidAt: i.paidAt || null,
        offerId: i.offerId, other: party(other(i)), reminders: i.reminders?.count || 0, rejectReason: i.rejectReason || null,
      })),
      offers: isProvider
        ? offers.map((o) => {
          const a = (o.applications || []).find((x) => String(x.provider) === String(u._id)) || {};
          return { _id: o._id, description: o.description, serviceType: o.serviceType, offerStatus: o.status, createdAt: a.appliedAt || o.createdAt, stage: a.stage || null, status: a.status || null, family: party(o.family) };
        })
        : offers.map((o) => ({
          _id: o._id, description: o.description, serviceType: o.serviceType, duration: o.duration || null, offerStatus: o.status, createdAt: o.createdAt,
          applications: (o.applications || []).length, hasAgreement: !!o.acceptedProvider, agreedPrice: o.agreedPrice || null, unit: o.agreedUnit || null,
          // Retrait par l'équipe (Modération) : possible sur une offre ouverte sans accord.
          removal: o.moderation?.removedAt ? { at: o.moderation.removedAt, reasonLabel: offerModeration.REASONS[o.moderation.reason] || offerModeration.REASONS.other, note: o.moderation.note || "" } : null,
          canRemove: o.status === "open" && !o.acceptedProvider && !(o.applications || []).some((a) => a.status === "accepted"),
        })),
      reports: [
        ...reportsAgainst.map((r) => ({ _id: r._id, direction: "against", kind: r.kind, reason: r.reason, reasonLabel: REASON_LABELS[r.reason] || null, status: r.status, createdAt: r.createdAt, other: r.byRole === "system" ? null : party(r.by) })),
        ...reportsBy.map((r) => ({ _id: r._id, direction: "by", kind: r.kind, reason: r.reason, reasonLabel: REASON_LABELS[r.reason] || null, status: r.status, createdAt: r.createdAt, other: party(r.against) })),
      ].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)),
      support: support.map((s) => ({ _id: s._id, topic: s.topic, status: s.status, createdAt: s.createdAt, excerpt: String(s.message || "").slice(0, 160) })),
      reviews: reviews.map((r) => ({ _id: r._id, rating: r.rating, comment: r.comment || "", status: r.status, createdAt: r.createdAt, other: party(isProvider ? r.family : r.provider) })),
      notes: (notes || []).map(noteItem),
      // Droits du membre connecté sur cette fiche (boutons affichés).
      me: { canNote: can(req.adminRole, "notes"), canModerate: can(req.adminRole, "moderation") },
      logs: logs.map((l) => ({ _id: l._id, action: l.action, createdAt: l.createdAt, admin: l.admin ? { firstName: l.admin.firstName, lastName: l.admin.lastName } : null, details: l.details || {} })),
    };

    try {
      await AdminLog.create({ admin: req.user.id, action: "user_viewed", details: { userId: String(u._id) }, ip: req.ip || "" });
    } catch (err) {
      console.error("journal admin", "user_viewed", err.message);
    }
    return res.json(body);
  } catch (err) {
    return serverError(res, err);
  }
});

// ================================
// NOTE INTERNE (avec rappel optionnel) : { text, remindOn? "AAAA-MM-JJ" }
// ================================
router.post("/:userId/notes", requireRight("notes"), async (req, res) => {
  try {
    const id = req.params.userId;
    if (!mongoose.isValidObjectId(id)) return res.status(404).json({ message: "Compte introuvable" });
    const v = validateNote(req.body);
    if (v.errors) return res.status(400).json({ message: Object.values(v.errors)[0], errors: v.errors });
    const exists = await User.exists({ _id: id });
    if (!exists) return res.status(404).json({ message: "Compte introuvable" });
    const note = await TeamNote.create({ user: id, author: req.user.id, text: v.text, remindOn: v.remindOn });
    try {
      // Le texte de la note ne va pas dans le journal.
      await AdminLog.create({ admin: req.user.id, action: "note_added", details: { userId: String(id), noteId: String(note._id), remindOn: v.remindOn }, ip: req.ip || "" });
    } catch (err) {
      console.error("journal admin note_added", err.message);
    }
    const author = await User.findById(req.user.id).select("firstName lastName").lean();
    return res.status(201).json({ message: "Note enregistrée.", note: noteItem({ ...(note.toObject ? note.toObject() : note), author: author ? { _id: req.user.id, ...author } : null }) });
  } catch (err) {
    return serverError(res, err);
  }
});

module.exports = router;
