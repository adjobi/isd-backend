// Espace d'administration ISD : vérification des paiements et tarifs.
const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const auth = require("../middleware/authMiddleware");
const adminOnly = require("../middleware/admin");
const Invoice = require("../models/Invoice");
const Contract = require("../models/Contract");
const Offer = require("../models/Offer");
const User = require("../models/User");
const Setting = require("../models/Setting");
const AdminLog = require("../models/AdminLog");
const logFilter = require("../services/adminLogFilter");
const Report = require("../models/Report");
const MissionReview = require("../models/MissionReview");
const SupportRequest = require("../models/SupportRequest");
const IdentityCheck = require("../models/IdentityCheck");
const identityCrypto = require("../utils/identityCrypto");
const { DOC_TYPES, NAME_CHANGED_REASON } = require("../services/identity");
const Notification = require("../models/Notification");
const { TOPIC_LABELS, cleanText, contactInfo } = require("./supportRoutes");
const supportThread = require("../services/supportThread");
const { containsChatContact } = require("../validators/contact");

// Textes de l'équipe envoyés aux utilisateurs : aucune coordonnée, sauf celles d'ISD.
function hasForeignContact(text) {
  const isd = contactInfo();
  return containsChatContact(text, { allowPhones: [isd.whatsapp], allowEmails: [isd.email], allowIsdWhatsapp: true });
}
const CONTACT_REFUSED = "Texte refusé : il contient des coordonnées (téléphone, email, lien ou réseau social). Seules celles d'ISD sont permises.";
const { refreshProviderRating } = require("../services/reviews");
const { REASON_LABELS, stateOf } = require("../services/engagement");
const { calendarArchive } = require("../services/calendar/archive");
const chat = require("../services/chat");
const payment = require("../services/payment");
const { getPricing, validatePricing, launchActive } = require("../services/pricing");
const stats = require("../services/stats");
const sanctions = require("../services/sanctions");
const blocklist = require("../services/blocklist");
const trust = require("../services/trustContacts");
const TrustCheck = require("../models/TrustCheck");
const { pageOf, paged, cut, PAGE_SIZE } = require("../utils/paging");
const PHOTO_PAGE = 20; // photos en base64 : pages plus courtes

const STATUSES = ["submitted", "pending", "paid", "rejected", "waived", "unpaid"];
// « Impayées » : facture émise pas encore réglée, ou déclaration refusée à refaire.
const UNPAID = ["pending", "rejected"];
const statusFilter = (s) => (s === "unpaid" ? { status: { $in: UNPAID } } : { status: s });
// Une facture impayée depuis plus de LATE_DAYS jours est à relancer ; une relance au plus par REMIND_GAP_MS.
const LATE_DAYS = 3;
const REMIND_GAP_MS = 24 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;

router.use(auth, adminOnly);
const { requireRight } = adminOnly;
const { ROLE_LABELS, CAN } = require("../services/teamRoles");

// Rôle du membre connecté et droits qui en découlent (boutons affichés dans l'app).
router.get("/me", (req, res) => res.json({ role: req.adminRole, roleLabel: ROLE_LABELS[req.adminRole], can: CAN[req.adminRole] }));

// Paiements Mobile Money reçus : reçus ISD, registre, rapprochement (routes/adminPaymentRoutes.js).
router.use("/payments", require("./adminPaymentRoutes"));
// Recherche d'une personne et fiche complète (routes/adminUserRoutes.js).
router.use("/users", require("./adminUserRoutes"));
// Suivi des missions, lecture seule (routes/adminMissionRoutes.js).
const missions = require("./adminMissionRoutes");
router.use("/missions", missions);
// Offres et discussions en attente, relance par l'équipe (routes/adminOfferRoutes.js).
const offersFollowUp = require("./adminOfferRoutes");
router.use("/offers", offersFollowUp);
// Rappels des notes internes (routes/adminNoteRoutes.js).
router.use("/notes", require("./adminNoteRoutes"));
// Export comptable mensuel (routes/adminExportRoutes.js).
router.use("/exports", require("./adminExportRoutes"));
// Prestataires à accompagner (routes/adminProviderRoutes.js).
const providersFollowUp = require("./adminProviderRoutes");
router.use("/providers", providersFollowUp);
// Familles à accompagner (routes/adminFamilyRoutes.js).
const familiesFollowUp = require("./adminFamilyRoutes");
router.use("/families", familiesFollowUp);
// Suivi des garanties de remplacement (routes/adminGuaranteeRoutes.js).
const guaranteesFollowUp = require("./adminGuaranteeRoutes");
const deletionsFollowUp = require("./adminDeletionRoutes");
router.use("/guarantees", guaranteesFollowUp);
// Activité de l'équipe, Administrateur seulement (routes/adminTeamRoutes.js).
router.use("/team-activity", require("./adminTeamRoutes"));
// Vérifier un téléphone ou un email dans la liste d'interdiction (routes/adminBlocklistRoutes.js).
router.use("/blocklist", require("./adminBlocklistRoutes"));
// Suppressions de compte demandées par leurs titulaires (routes/adminDeletionRoutes.js).
router.use("/deletions", deletionsFollowUp);
// Discussion d'une mission en litige, lecture encadrée (routes/adminDisputeChatRoutes.js).
router.use("/dispute-chats", require("./adminDisputeChatRoutes"));
// Statuts de disponibilité à vérifier (routes/adminAvailabilityRoutes.js).
const availabilityFollowUp = require("./adminAvailabilityRoutes");
router.use("/availability", availabilityFollowUp);
const teamNotes = require("../services/teamNotes");

// ================================
// AUJOURD'HUI : tout ce qui attend une action de l'équipe, en un seul appel
// ================================
router.get("/today", async (req, res) => {
  try {
    const now = new Date();
    const lateBefore = new Date(now.getTime() - LATE_DAYS * DAY_MS);
    const { STATE_FILTERS } = require("./adminPaymentRoutes");
    const ReceivedPayment = require("../models/ReceivedPayment");
    const count = (Model, filter) => Model.countDocuments(filter);
    const [payments, unpaid, unpaidLate, support, identity, banPending, photos, reports, receivedLow, overpaid, mission, offers, remindersDue, providers, supportLate, families, guarantees, deletions, availability] = await Promise.all([
      count(Invoice, { status: "submitted" }),
      count(Invoice, { status: { $in: UNPAID } }),
      count(Invoice, { status: { $in: UNPAID }, createdAt: { $lt: lateBefore } }),
      count(SupportRequest, { status: "open" }),
      count(IdentityCheck, { status: "pending" }),
      count(User, SANCTION_FILTERS.ban_pending(now)),
      count(User, { photoStatus: "pending_review" }),
      count(Report, { status: "open" }),
      count(ReceivedPayment, STATE_FILTERS.low),
      count(ReceivedPayment, STATE_FILTERS.overpaid),
      missions.todayCounts(now),
      offersFollowUp.todayCounts(now),
      teamNotes.countDue(now),
      providersFollowUp.todayCounts(now),
      count(SupportRequest, supportThread.lateFilter(now)),
      familiesFollowUp.todayCounts(now),
      guaranteesFollowUp.todayCounts(now),
      deletionsFollowUp.todayCounts(),
      availabilityFollowUp.todayCounts(now),
    ]);
    return res.json({ payments, unpaid, unpaidLate, lateDays: LATE_DAYS, support, identity, banPending, photos, reports, receivedLow, overpaid, ...mission, ...offers, remindersDue, ...providers, supportLate, ...families, ...guarantees, ...deletions, ...availability });
  } catch (err) {
    return serverError(res, err);
  }
});

// Tableau de bord : audience, inscriptions, rétention, mises en relation, paiements, qualité.
router.get("/stats", async (req, res) => {
  try {
    const period = Object.keys(stats.PERIODS).includes(req.query.period) ? req.query.period : "30d";
    return res.json(await stats.dashboard(period));
  } catch (err) {
    console.error("GET /admin/stats", err);
    return res.status(500).json({ message: "Statistiques indisponibles pour le moment. Réessayez." });
  }
});

router.param("reportId", (req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ message: "Identifiant invalide" });
  return next();
});

router.param("supportId", (req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ message: "Identifiant invalide" });
  return next();
});

router.param("reviewId", (req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ message: "Identifiant invalide" });
  return next();
});

router.param("checkId", (req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ message: "Identifiant invalide" });
  return next();
});

router.param("invoiceId", (req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ message: "Identifiant invalide" });
  return next();
});

const serverError = (res, err) => {
  console.error("admin", err);
  return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
};

// Journal d'audit : un échec d'écriture est signalé dans les logs sans annuler l'action.
const audit = async (req, action, details = {}, invoice = null) => {
  try {
    await AdminLog.create({ admin: req.user.id, action, invoice, details, ip: req.ip || "" });
  } catch (err) {
    console.error("journal admin", action, err.message);
  }
};

// Un administrateur ne valide jamais une facture qui le concerne.
const selfInvolved = (invoice, userId) => !!payment.invoiceRole(invoice, userId);

// ================================
// PAIEMENTS (par défaut : à vérifier)
// ================================
router.get("/payments", async (req, res) => {
  try {
    const status = STATUSES.includes(req.query.status) ? req.query.status : "submitted";
    // À vérifier et impayées : les plus anciennes d'abord (à traiter en premier).
    const sort = status === "submitted" ? { updatedAt: 1 } : status === "unpaid" ? { createdAt: 1 } : { updatedAt: -1 };
    const page = pageOf(req);
    const { items: invoices, hasMore } = cut(await paged(Invoice.find(statusFilter(status)).sort(sort), page).lean());
    const counts = Object.fromEntries(await Promise.all(["submitted", "pending", "unpaid"].map(async (s) => [s, await Invoice.countDocuments(statusFilter(s))])));
    const now = Date.now();
    const list = await Promise.all(invoices.map(async (inv) => {
      const [family, provider, offer] = await Promise.all([
        User.findById(inv.family).select("firstName lastName phone").lean(),
        User.findById(inv.provider).select("firstName lastName phone role").lean(),
        Offer.findById(inv.offerId).select("description serviceType city").lean(),
      ]);
      const gestureBy = inv.gesture?.by ? await User.findById(inv.gesture.by).select("firstName lastName").lean() : null;
      const reminders = { count: inv.reminders?.count || 0, lastAt: inv.reminders?.lastAt || null };
      return {
        ...inv, gesture: inv.gesture ? { ...inv.gesture, byName: gestureBy ? `${gestureBy.firstName || ""} ${gestureBy.lastName || ""}`.trim() : null } : null,
        canGesture: UNPAID.includes(inv.status) && inv.gateway?.status !== "PENDING" && !selfInvolved(inv, req.user.id),
        autoValidated: !!inv.autoValidated, overpaidBy: inv.overpaidBy || 0, family, provider, offer, selfInvolved: selfInvolved(inv, req.user.id),
        reminders, ageDays: Math.floor((now - new Date(inv.createdAt).getTime()) / DAY_MS),
        canRemind: UNPAID.includes(inv.status) && (!reminders.lastAt || now - new Date(reminders.lastAt).getTime() >= REMIND_GAP_MS),
      };
    }));
    return res.json({ status, counts, invoices: list, page, hasMore, pageSize: PAGE_SIZE });
  } catch (err) {
    return serverError(res, err);
  }
});

// Relance d'une facture impayée : notification à la famille et message ISD dans le chat de la
// mise en relation (avec « Voir la facture »). Une relance au plus toutes les 24 h.
router.post("/payments/:invoiceId/remind", requireRight("payments"), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.invoiceId)) return res.status(404).json({ message: "Facture introuvable" });
    const now = new Date();
    const invoice = await Invoice.findOneAndUpdate(
      {
        _id: req.params.invoiceId, status: { $in: UNPAID },
        $or: [{ "reminders.lastAt": null }, { "reminders.lastAt": { $exists: false } }, { "reminders.lastAt": { $lte: new Date(now.getTime() - REMIND_GAP_MS) } }],
      },
      { $set: { "reminders.lastAt": now, "reminders.lastBy": req.user.id }, $inc: { "reminders.count": 1 } },
      { new: true }
    );
    if (!invoice) {
      const existing = await Invoice.findById(req.params.invoiceId).select("status").lean();
      if (!existing) return res.status(404).json({ message: "Facture introuvable" });
      if (!UNPAID.includes(existing.status)) return res.status(409).json({ message: "Cette facture n'est plus en attente de paiement." });
      return res.status(429).json({ message: "Cette facture a déjà été relancée il y a moins de 24 h." });
    }
    const amount = payment.formatFCFA(invoice.amount);
    const refused = invoice.status === "rejected";
    const text = refused
      ? `🧾 Rappel de l'équipe ISD : votre déclaration de paiement pour la facture ${invoice.reference} (${amount}) n'a pas pu être validée. Vous pouvez la refaire depuis la facture ; dès le paiement confirmé, les coordonnées et le récapitulatif des engagements sont disponibles.`
      : `🧾 Rappel de l'équipe ISD : la facture ${invoice.reference} (${amount}) n'est pas encore réglée. Dès le paiement confirmé, les coordonnées et le récapitulatif des engagements sont disponibles pour les deux parties.`;
    let sessionId = null;
    try {
      const session = await payment.agreementSession(invoice);
      if (session) {
        sessionId = session._id;
        const msg = await chat.systemMessage(session, text, { type: "invoice", meta: { kind: "invoice_reminder", reference: invoice.reference } });
        chat.emitMessage(req.app.get("io"), msg, session);
      }
    } catch (err) {
      console.error("relance facture (chat)", err.message);
    }
    await chat.notify(invoice.family, "Facture ISD à régler",
      refused ? "Votre déclaration de paiement n'a pas pu être validée : vous pouvez la refaire depuis la facture." : "Votre facture ISD n'est pas encore réglée. Réglez-la pour obtenir les coordonnées.",
      invoice.offerId, sessionId);
    await audit(req, "payment_reminded", { reference: invoice.reference, count: invoice.reminders.count }, invoice._id);
    return res.json({ message: "Relance envoyée à la famille.", reminders: { count: invoice.reminders.count, lastAt: invoice.reminders.lastAt } });
  } catch (err) {
    return serverError(res, err);
  }
});

router.post("/payments/:invoiceId/confirm", requireRight("payments"), async (req, res) => {
  try {
    const invoice = await Invoice.findById(req.params.invoiceId);
    if (!invoice) return res.status(404).json({ message: "Facture introuvable" });
    if (selfInvolved(invoice, req.user.id)) return res.status(403).json({ message: "Vous ne pouvez pas valider une facture qui vous concerne." });
    if (invoice.status !== "submitted") return res.status(409).json({ message: "Cette facture n'est pas en attente de vérification." });
    // Bascule atomique (jamais en même temps qu'une validation automatique ou un refus) ; l'entrée
    // du registre de même identifiant est rattachée si elle est libre, sinon avertissement.
    const r = await require("../services/paymentMatch").confirmManual(invoice._id, { by: req.user.id, io: req.app.get("io") });
    if (!r.ok) return res.status(409).json({ message: "La facture vient d'être traitée ou modifiée. Rechargez." });
    await audit(req, "payment_confirmed", {
      reference: invoice.reference, amount: invoice.amount,
      receivedPaymentId: r.receivedPaymentId ? String(r.receivedPaymentId) : null, warnings: r.warnings.map((w) => w.code),
    }, invoice._id);
    return res.json({ message: "Paiement confirmé", status: "paid", warnings: r.warnings });
  } catch (err) {
    if (err?.name === "VersionError") return res.status(409).json({ message: "La facture vient d'être modifiée. Rechargez." });
    return serverError(res, err);
  }
});

router.post("/payments/:invoiceId/reject", requireRight("payments"), async (req, res) => {
  try {
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (reason.length < 5 || reason.length > 200) return res.status(400).json({ message: "Indiquez le motif (5 à 200 caractères)", errors: { reason: "5 à 200 caractères" } });
    if (hasForeignContact(reason)) return res.status(400).json({ message: CONTACT_REFUSED, errors: { reason: "Retirez les coordonnées" } });
    const invoice = await Invoice.findById(req.params.invoiceId);
    if (!invoice) return res.status(404).json({ message: "Facture introuvable" });
    if (selfInvolved(invoice, req.user.id)) return res.status(403).json({ message: "Vous ne pouvez pas traiter une facture qui vous concerne." });
    if (invoice.status !== "submitted") return res.status(409).json({ message: "Cette facture n'est pas en attente de vérification." });
    // Déjà rapprochée d'un paiement reçu (validation automatique en cours) : on ne refuse plus.
    if (invoice.receivedPaymentId) return res.status(409).json({ message: "Ce paiement correspond à un paiement reçu par ISD : validez-le." });
    // Refus atomique : seulement si la facture est toujours en vérification et non rapprochée.
    const rejected = await Invoice.findOneAndUpdate(
      { _id: invoice._id, status: "submitted", receivedPaymentId: null },
      { $set: { status: "rejected", rejectReason: reason, verifiedBy: req.user.id, verifiedAt: new Date() } },
      { new: true },
    ).lean();
    if (!rejected) return res.status(409).json({ message: "La facture vient d'être traitée ou modifiée. Rechargez." });
    await audit(req, "payment_rejected", { reference: invoice.reference, reason }, invoice._id);
    await chat.notify(invoice.family, "Paiement non confirmé", `Motif : ${reason}. Vérifiez votre transaction et déclarez-la à nouveau.`, invoice.offerId);
    return res.json({ message: "Déclaration refusée", status: "rejected" });
  } catch (err) {
    if (err?.name === "VersionError") return res.status(409).json({ message: "La facture vient d'être modifiée. Rechargez." });
    return serverError(res, err);
  }
});

// ================================
// GESTE COMMERCIAL : offrir la mise en relation ou annuler une facture encore à payer
// ================================
// Motif réservé à l'équipe (journal, facture) : jamais envoyé aux utilisateurs.
const GESTURE_MIN = 10;
const GESTURE_MAX = 300;
function readGesture(req, res) {
  const reason = typeof req.body?.reason === "string" ? req.body.reason.replace(/\s+/g, " ").trim() : "";
  if (reason.length < GESTURE_MIN || reason.length > GESTURE_MAX) {
    const message = `Indiquez le motif (${GESTURE_MIN} à ${GESTURE_MAX} caractères).`;
    res.status(400).json({ message, errors: { reason: message } });
    return null;
  }
  return reason;
}
// Facture qui peut recevoir un geste : à payer ou déclaration refusée, sans paiement en ligne en cours.
async function gestureTarget(req, res) {
  if (!mongoose.isValidObjectId(req.params.invoiceId)) { res.status(404).json({ message: "Facture introuvable" }); return null; }
  const invoice = await Invoice.findById(req.params.invoiceId);
  if (!invoice) { res.status(404).json({ message: "Facture introuvable" }); return null; }
  if (selfInvolved(invoice, req.user.id)) { res.status(403).json({ message: "Vous ne pouvez pas traiter une facture qui vous concerne." }); return null; }
  if (invoice.status === "submitted") { res.status(409).json({ message: "Un paiement a été déclaré : confirmez-le ou refusez-le d'abord." }); return null; }
  if (!UNPAID.includes(invoice.status)) { res.status(409).json({ message: "Cette facture n'est plus à payer." }); return null; }
  if (invoice.gateway?.status === "PENDING") { res.status(409).json({ message: "Un paiement en ligne est en cours sur cette facture. Réessayez plus tard." }); return null; }
  return invoice;
}
const gestureGate = (invoice) => ({ _id: invoice._id, status: { $in: UNPAID }, "gateway.status": { $ne: "PENDING" } });

router.post("/payments/:invoiceId/offer", requireRight("payments"), async (req, res) => {
  try {
    const reason = readGesture(req, res);
    if (!reason) return undefined;
    const invoice = await gestureTarget(req, res);
    if (!invoice) return undefined;
    const now = new Date();
    const gesture = { kind: "offered", reason, by: req.user.id, at: now, originalAmount: invoice.amount };
    // Bascule atomique : une déclaration ou un paiement simultané l'emporte.
    const gate = await Invoice.findOneAndUpdate(gestureGate(invoice), {
      $set: { status: "paid", method: "waived", amount: 0, paidAt: now, verifiedBy: req.user.id, verifiedAt: now, rejectReason: null, gesture },
    }, { new: true }).lean();
    if (!gate) return res.status(409).json({ message: "La facture vient d'être traitée ou modifiée. Rechargez." });
    invoice.amount = 0;
    invoice.gesture = gesture;
    await payment.markPaid(invoice, { method: "waived", by: req.user.id, io: req.app.get("io"), offered: true });
    await audit(req, "invoice_offered", { reference: invoice.reference, amount: gesture.originalAmount, reason }, invoice._id);
    return res.json({ message: "Mise en relation offerte : les coordonnées sont disponibles.", status: "paid" });
  } catch (err) {
    if (err?.name === "VersionError") return res.status(409).json({ message: "La facture vient d'être modifiée. Rechargez." });
    return serverError(res, err);
  }
});

router.post("/payments/:invoiceId/cancel", requireRight("payments"), async (req, res) => {
  try {
    const reason = readGesture(req, res);
    if (!reason) return undefined;
    const invoice = await gestureTarget(req, res);
    if (!invoice) return undefined;
    const now = new Date();
    const gesture = { kind: "cancelled", reason, by: req.user.id, at: now, originalAmount: invoice.amount };
    const gate = await Invoice.findOneAndUpdate(gestureGate(invoice), { $set: { status: "cancelled", gesture } }, { new: true }).lean();
    if (!gate) return res.status(409).json({ message: "La facture vient d'être traitée ou modifiée. Rechargez." });
    const io = req.app.get("io");
    let sessionId = null;
    try {
      const session = await payment.agreementSession(invoice);
      if (session) {
        sessionId = session._id;
        await chat.closeSession(io, session, {
          reason: "invoice_cancelled", by: "system",
          text: "L'équipe ISD a annulé cette mise en relation. Pour toute question, écrivez-nous depuis la rubrique Aide.",
        });
      }
    } catch (err) {
      console.error("annulation facture (chat)", err.message);
    }
    for (const userId of [invoice.family, invoice.provider]) {
      await chat.notify(userId, "Mise en relation annulée", "L'équipe ISD a annulé cette mise en relation et sa facture. Pour toute question, écrivez-nous depuis la rubrique Aide.", invoice.offerId, sessionId, "booking_cancelled");
    }
    await audit(req, "invoice_cancelled", { reference: invoice.reference, amount: invoice.amount, reason }, invoice._id);
    return res.json({ message: "Facture annulée et discussion fermée.", status: "cancelled" });
  } catch (err) {
    return serverError(res, err);
  }
});

// ================================
// TARIFS (forfait en FCFA, réduction exprimée en %)
// ================================
const pricingView = (p) => ({
  flatFee: p.flatFee,
  launchDiscountPercent: Math.round(p.launchDiscount * 10000) / 100,
  launchUntil: p.launchUntil,
  guaranteeDays: p.guaranteeDays,
  launchActive: launchActive(p),
});

router.get("/settings/pricing", async (req, res) => {
  try {
    return res.json(pricingView(await getPricing()));
  } catch (err) {
    return serverError(res, err);
  }
});

router.put("/settings/pricing", requireRight("pricing"), async (req, res) => {
  try {
    const { value, errors } = validatePricing(req.body);
    if (errors) return res.status(400).json({ message: "Vérifiez les valeurs saisies", errors });
    const before = await getPricing();
    await Setting.findOneAndUpdate({ key: "pricing" }, { $set: { value, updatedBy: req.user.id } }, { upsert: true, new: true });
    await audit(req, "pricing_updated", { before: pricingView(before), after: value });
    return res.json(pricingView(await getPricing()));
  } catch (err) {
    return serverError(res, err);
  }
});

// ================================
// SIGNALEMENTS (fins de mission pour faute grave)
// ================================
const SYSTEM_REPORT_LABELS = {
  contact_strikes: "Tentatives répétées de partage de coordonnées",
  ban_review: "Bannissement à confirmer : tentatives répétées de partage de coordonnées",
  photo_review: "Photo de profil à vérifier (lecture automatique impossible)",
};

router.get("/reports", async (req, res) => {
  try {
    const status = req.query.status === "handled" ? "handled" : "open";
    const page = pageOf(req);
    const { items: reports, hasMore } = cut(await paged(Report.find({ status }).sort({ createdAt: status === "open" ? 1 : -1 }), page)
      .populate("by", "firstName lastName phone role").populate("against", "firstName lastName phone role")
      .populate("offerId", "description city serviceType").populate("handledBy", "firstName lastName").lean());
    const open = await Report.countDocuments({ status: "open" });
    return res.json({ status, open, page, hasMore, reports: reports.map((r) => ({ ...r, kind: r.kind || "mission", reasonLabel: REASON_LABELS[r.reason] || SYSTEM_REPORT_LABELS[r.reason] || r.reason })) });
  } catch (err) {
    return serverError(res, err);
  }
});

router.post("/reports/:reportId/handle", requireRight("moderation"), async (req, res) => {
  try {
    const note = typeof req.body?.note === "string" ? req.body.note.trim().replace(/\s+/g, " ") : "";
    if (note.length < 10 || note.length > 500) return res.status(400).json({ message: "Résumez la suite donnée en 10 à 500 caractères", errors: { note: "10 à 500 caractères" } });
    if (hasForeignContact(note)) return res.status(400).json({ message: CONTACT_REFUSED, errors: { note: "Retirez les coordonnées" } });
    const report = await Report.findById(req.params.reportId);
    if (!report) return res.status(404).json({ message: "Signalement introuvable" });
    if (report.status === "handled") return res.status(409).json({ message: "Ce signalement est déjà traité." });
    if ([String(report.by), String(report.against)].includes(String(req.user.id))) {
      return res.status(403).json({ message: "Vous êtes concerné par ce signalement : un autre membre de l'équipe doit le traiter." });
    }
    report.status = "handled";
    report.handledBy = req.user.id;
    report.handledAt = new Date();
    report.note = note;
    await report.save();
    await audit(req, "report_handled", { reportId: String(report._id), note });
    return res.json({ report });
  } catch (err) {
    return serverError(res, err);
  }
});

// ================================
// MESSAGES DES UTILISATEURS (« Aide et contact »)
// ================================
const SUPPORT_USER = ["user", "firstName lastName phone email role city commune"];
const SUPPORT_REPLIER = ["reply.by", "firstName lastName"];
const SUPPORT_THREAD = ["thread.by", "firstName lastName"];
const SUPPORT_CLOSER = ["closedBy", "firstName lastName"];
const SUPPORT_STATUSES = ["open", "answered", "closed"];
// Fil complet (avec le membre de l'équipe qui a écrit), attente calculée par le serveur.
const serializeSupport = (r, now = new Date()) => {
  const hours = r.status === "open" ? supportThread.waitingHours(r, now) : null;
  return {
    ...r, topicLabel: TOPIC_LABELS[r.topic], messages: supportThread.messagesOf(r),
    waitingHours: hours, late: hours != null && hours >= supportThread.LATE_HOURS,
  };
};
const populateSupport = (query) => query.populate(...SUPPORT_USER).populate(...SUPPORT_REPLIER).populate(...SUPPORT_THREAD).populate(...SUPPORT_CLOSER);

router.get("/support", async (req, res) => {
  try {
    const status = SUPPORT_STATUSES.includes(req.query.status) ? req.query.status : "open";
    const page = pageOf(req);
    // En attente : la plus ancienne attente d'abord.
    const sort = status === "open" ? { waitingSince: 1, createdAt: 1 } : { updatedAt: -1 };
    const { items: list, hasMore } = cut(await populateSupport(paged(SupportRequest.find({ status }).sort(sort), page)).lean());
    // Compteurs des demandes en attente, quel que soit l'onglet affiché.
    const now = new Date();
    const [open, late] = await Promise.all([
      SupportRequest.countDocuments({ status: "open" }),
      SupportRequest.countDocuments(supportThread.lateFilter(now)),
    ]);
    return res.json({ status, open, late, page, hasMore, requests: list.map((r) => serializeSupport(r, now)) });
  } catch (err) {
    return serverError(res, err);
  }
});

router.post("/support/:supportId/reply", requireRight("moderation"), async (req, res) => {
  try {
    const text = cleanText(req.body?.text);
    if (text.length < 2 || text.length > 1000) return res.status(400).json({ message: "Réponse de 2 à 1000 caractères", errors: { text: "2 à 1000 caractères" } });
    // Aucune coordonnée (téléphone, email, lien, réseau social) dans une réponse de l'équipe,
    // sauf celles d'ISD : une famille ne doit jamais obtenir ainsi le contact d'un prestataire.
    if (hasForeignContact(text)) {
      return res.status(400).json({
        message: "Réponse refusée : elle contient des coordonnées (téléphone, email, lien ou réseau social). Seules celles d'ISD sont permises.",
        errors: { text: "Retirez les coordonnées" },
      });
    }
    // Mise à jour atomique : on répond à une demande en attente, jamais à la sienne
    // (deux membres de l'équipe qui répondent en même temps : le second reçoit 409).
    const now = new Date();
    const request = await populateSupport(SupportRequest.findOneAndUpdate(
      { _id: req.params.supportId, status: "open", user: { $ne: req.user.id } },
      { $set: { status: "answered", lastTeamAt: now, waitingSince: null }, $push: { thread: { from: "team", text, by: req.user.id, at: now } } },
      { new: true }
    )).lean();
    if (!request) {
      const existing = await SupportRequest.findById(req.params.supportId).select("user status").lean();
      if (!existing) return res.status(404).json({ message: "Demande introuvable" });
      if (String(existing.user) === String(req.user.id)) {
        return res.status(403).json({ message: "C'est votre propre demande : un autre membre de l'équipe doit y répondre." });
      }
      if (existing.status === "closed") return res.status(409).json({ message: "Cet échange est terminé." });
      return res.status(409).json({ message: "Un membre de l'équipe vient de répondre : la personne n'a pas encore répondu à son tour." });
    }
    const userId = request.user?._id || request.user;
    await Notification.create({
      userId, type: "system_alert", title: "Réponse de l'équipe ISD",
      message: text.length > 140 ? `${text.slice(0, 139)}…` : text, metadata: { support: String(request._id) },
    }).catch((e) => console.error("notification support", e.message));
    await audit(req, "support_replied", { supportId: String(request._id), userId: String(userId), topic: request.topic, textLength: text.length });
    return res.json({ request: serializeSupport(request, now) });
  } catch (err) {
    return serverError(res, err);
  }
});

// Clore l'échange : la personne ne peut plus y répondre (elle peut envoyer une nouvelle demande).
router.post("/support/:supportId/close", requireRight("moderation"), async (req, res) => {
  try {
    const now = new Date();
    const request = await populateSupport(SupportRequest.findOneAndUpdate(
      { _id: req.params.supportId, status: { $ne: "closed" } },
      { $set: { status: "closed", closedAt: now, closedBy: req.user.id, waitingSince: null } },
      { new: true }
    )).lean();
    if (!request) {
      const exists = await SupportRequest.exists({ _id: req.params.supportId });
      return exists ? res.status(409).json({ message: "Cet échange est déjà terminé." }) : res.status(404).json({ message: "Demande introuvable" });
    }
    await audit(req, "support_closed", { supportId: String(request._id), userId: String(request.user?._id || request.user), topic: request.topic });
    return res.json({ request: serializeSupport(request, now) });
  } catch (err) {
    return serverError(res, err);
  }
});

// Réponses types (routes/adminSupportTemplateRoutes.js).
router.use("/support-templates", require("./adminSupportTemplateRoutes")({ hasForeignContact, cleanText, audit }));

// ================================
// AVIS DES FAMILLES (modération : publiés d'office, masquables avec motif)
// ================================
router.get("/reviews", async (req, res) => {
  try {
    const status = req.query.status === "hidden" ? "hidden" : "published";
    const page = pageOf(req);
    const { items: list, hasMore } = cut(await paged(MissionReview.find({ status }).sort({ createdAt: -1 }), page)
      .populate("family", "firstName lastName").populate("provider", "firstName lastName role")
      .populate("moderation.by", "firstName lastName").lean());
    const hidden = await MissionReview.countDocuments({ status: "hidden" });
    return res.json({ status, hidden, page, hasMore, reviews: list });
  } catch (err) {
    return serverError(res, err);
  }
});

async function moderateReview(req, res, toStatus) {
  const note = typeof req.body?.note === "string" ? req.body.note.trim().replace(/\s+/g, " ") : "";
  if (note.length < 5 || note.length > 300) return res.status(400).json({ message: "Indiquez le motif en 5 à 300 caractères", errors: { note: "5 à 300 caractères" } });
  if (hasForeignContact(note)) return res.status(400).json({ message: CONTACT_REFUSED, errors: { note: "Retirez les coordonnées" } });
  const review = await MissionReview.findById(req.params.reviewId);
  if (!review) return res.status(404).json({ message: "Avis introuvable" });
  if (review.status === toStatus) return res.status(409).json({ message: toStatus === "hidden" ? "Cet avis est déjà masqué." : "Cet avis est déjà publié." });
  if ([String(review.family), String(review.provider)].includes(String(req.user.id))) {
    return res.status(403).json({ message: "Vous êtes concerné par cet avis : un autre membre de l'équipe doit s'en occuper." });
  }
  review.status = toStatus;
  review.moderation = { by: req.user.id, at: new Date(), note };
  await review.save();
  await refreshProviderRating(review.provider);
  await audit(req, toStatus === "hidden" ? "review_hidden" : "review_shown", { reviewId: String(review._id), rating: review.rating, note });
  return res.json({ review });
}
router.post("/reviews/:reviewId/hide", requireRight("moderation"), (req, res) => moderateReview(req, res, "hidden").catch((err) => serverError(res, err)));
router.post("/reviews/:reviewId/show", requireRight("moderation"), (req, res) => moderateReview(req, res, "published").catch((err) => serverError(res, err)));

// ================================
// VÉRIFICATION D'IDENTITÉ DES PRESTATAIRES
// ================================
// Les images (chiffrées) ne sortent que par GET /identity/:checkId/images, jamais dans la liste,
// et sont supprimées dès la décision.
const ID_STATUSES = ["pending", "approved", "rejected"];
const OWN_CHECK = "C'est votre propre demande : un autre membre de l'équipe doit la traiter.";

router.get("/identity", async (req, res) => {
  try {
    const status = ID_STATUSES.includes(req.query.status) ? req.query.status : "pending";
    const page = pageOf(req);
    const { items: list, hasMore } = cut(await paged(IdentityCheck.find({ status }).sort({ submittedAt: status === "pending" ? 1 : -1 }), page)
      .select("user docType status submittedAt decidedAt decidedBy rejectReason hasImages")
      .populate("user", "firstName lastName role commune city").populate("decidedBy", "firstName lastName").lean());
    // Présence d'une photo de profil, sans charger les photos elles-mêmes.
    const userIds = list.map((c) => c.user?._id).filter(Boolean);
    const withPhoto = userIds.length
      ? new Set((await User.find({ _id: { $in: userIds }, photo: { $nin: ["", null] } }).select("_id").lean()).map((u) => String(u._id)))
      : new Set();
    const pending = await IdentityCheck.countDocuments({ status: "pending" });
    // Nounous : contacts de confiance renseignés ? (indicateur seulement, jamais les contacts)
    const nannyIds = list.filter((c) => c.user?.role === "nanny").map((c) => c.user._id);
    // Projection côté base (nombre de contacts + consentement) : aucun téléphone n'est chargé.
    let trustDone = new Set();
    if (nannyIds.length) {
      try {
        const rows = await User.aggregate([
          { $match: { _id: { $in: nannyIds.map((id) => new mongoose.Types.ObjectId(String(id))) } } },
          { $project: { n: { $size: { $ifNull: ["$trustContacts", []] } }, consent: { $ne: [{ $ifNull: ["$trustContactsConsentAt", null] }, null] } } },
        ]);
        trustDone = new Set(rows.filter((r) => r.n === 2 && r.consent).map((r) => String(r._id)));
      } catch (err) {
        console.error("admin identité (contacts de confiance) :", err?.name || "erreur");
      }
    }
    const checks = list.map((c) => ({
      _id: c._id,
      user: c.user ? {
        _id: c.user._id, firstName: c.user.firstName, lastName: c.user.lastName, role: c.user.role,
        commune: c.user.commune || "", city: c.user.city || "", hasPhoto: withPhoto.has(String(c.user._id)),
        ...(c.user.role === "nanny" ? { trustContactsComplete: trustDone.has(String(c.user._id)) } : {}),
      } : null,
      docType: c.docType,
      docTypeLabel: DOC_TYPES[c.docType] || c.docType,
      status: c.status,
      submittedAt: c.submittedAt,
      decidedAt: c.decidedAt || null,
      decidedBy: c.decidedBy ? { firstName: c.decidedBy.firstName, lastName: c.decidedBy.lastName } : null,
      rejectReason: c.rejectReason || "",
      hasImages: !!c.hasImages,
    }));
    return res.json({ status, checks, pending, page, hasMore });
  } catch (err) {
    return serverError(res, err);
  }
});

router.get("/identity/:checkId/images", requireRight("identityImages"), async (req, res) => {
  try {
    res.set({ "Cache-Control": "no-store", Pragma: "no-cache" });
    const check = await IdentityCheck.findById(req.params.checkId).select("+document +selfie user status docType").lean();
    if (!check) return res.status(404).json({ message: "Demande introuvable" });
    if (String(check.user) === String(req.user.id)) return res.status(403).json({ message: OWN_CHECK });
    if (!check.document || !check.selfie) return res.status(410).json({ message: "Images supprimées après décision." });
    // Journal obligatoire : écrit (et attendu) AVANT tout déchiffrement. S'il échoue, rien n'est montré.
    // (Pas de audit() ici : il avale les erreurs.)
    try {
      await AdminLog.create({
        admin: req.user.id, action: "identity_viewed", invoice: null, ip: req.ip || "",
        details: { checkId: String(check._id), userId: String(check.user), docType: check.docType },
      });
    } catch (err) {
      console.error("journal admin identity_viewed", err.message);
      return res.status(503).json({ message: "Journal indisponible : images non affichées. Réessayez dans un instant." });
    }
    const document = identityCrypto.decryptIdentity(check.document, check._id, "document");
    const selfie = identityCrypto.decryptIdentity(check.selfie, check._id, "selfie");
    if (!document || !selfie) return res.status(503).json({ message: "Images illisibles : clé de chiffrement absente ou modifiée." });
    const owner = await User.findById(check.user).select("photo").lean();
    const profilePhoto = /^data:image\/(jpeg|png|webp);base64,/.test(owner?.photo || "") ? owner.photo : null;
    return res.json({ document, selfie, profilePhoto });
  } catch (err) {
    return serverError(res, err);
  }
});

// Décision atomique : une seule par demande, jamais sur sa propre demande ; images supprimées.
async function decideIdentity(req, res, status, reason = "") {
  const now = new Date();
  const check = await IdentityCheck.findOneAndUpdate(
    { _id: req.params.checkId, status: "pending", user: { $ne: req.user.id } },
    {
      $set: { status, decidedBy: req.user.id, decidedAt: now, rejectReason: reason, hasImages: false },
      $unset: { document: 1, selfie: 1 },
    },
    { new: true }
  ).lean();
  if (!check) {
    const existing = await IdentityCheck.findById(req.params.checkId).select("user status").lean();
    if (!existing) return res.status(404).json({ message: "Demande introuvable" });
    if (String(existing.user) === String(req.user.id)) return res.status(403).json({ message: OWN_CHECK });
    return res.status(409).json({ message: "Cette demande a déjà été traitée." });
  }
  const approved = status === "approved";
  if (approved) {
    // Badge appliqué seulement si le nom du profil est encore celui de l'envoi (filtre atomique).
    const r = await User.updateOne(
      { _id: check.user, firstName: check.firstName, lastName: check.lastName },
      { $set: { isVerified: true, verifiedAt: now } }
    );
    if (!r.matchedCount) {
      await IdentityCheck.updateOne({ _id: check._id }, { $set: { status: "rejected", rejectReason: NAME_CHANGED_REASON, hasImages: false }, $unset: { document: 1, selfie: 1 } });
      await Notification.create({
        userId: check.user, type: "system_alert", title: "Vérification d'identité refusée",
        message: `${NAME_CHANGED_REASON}. Vos photos ont été supprimées ; vous pouvez envoyer une nouvelle demande.`,
        metadata: { identity: "rejected", checkId: String(check._id) },
      }).catch((e) => console.error("notification identité", e.message));
      await audit(req, "identity_rejected", { checkId: String(check._id), userId: String(check.user), docType: check.docType, reason: NAME_CHANGED_REASON });
      return res.status(409).json({ message: "Le nom du profil a changé depuis l'envoi : demande annulée." });
    }
  }
  await Notification.create({
    userId: check.user, type: "system_alert",
    title: approved ? "Identité vérifiée" : "Vérification d'identité refusée",
    message: approved
      ? "L'équipe ISD a vérifié votre identité : votre profil affiche désormais le badge « Vérifié ». Vos photos ont été supprimées."
      : `Motif : ${reason}. Vos photos ont été supprimées ; vous pouvez envoyer une nouvelle demande.`,
    metadata: { identity: status, checkId: String(check._id) },
  }).catch((e) => console.error("notification identité", e.message));
  await audit(req, approved ? "identity_approved" : "identity_rejected", {
    checkId: String(check._id), userId: String(check.user), docType: check.docType, ...(approved ? {} : { reason }),
  });
  return res.json({
    message: approved ? "Identité vérifiée" : "Demande refusée",
    check: { _id: check._id, status: check.status, docType: check.docType, docTypeLabel: DOC_TYPES[check.docType] || check.docType, decidedAt: check.decidedAt, rejectReason: check.rejectReason || "" },
  });
}

router.post("/identity/:checkId/approve", requireRight("moderation"), (req, res) => decideIdentity(req, res, "approved").catch((err) => serverError(res, err)));

router.post("/identity/:checkId/reject", requireRight("moderation"), (req, res) => {
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().replace(/\s+/g, " ") : "";
  if (reason.length < 5 || reason.length > 200) return res.status(400).json({ message: "Indiquez le motif (5 à 200 caractères)", errors: { reason: "5 à 200 caractères" } });
  if (hasForeignContact(reason)) return res.status(400).json({ message: CONTACT_REFUSED, errors: { reason: "Retirez les coordonnées" } });
  return decideIdentity(req, res, "rejected", reason).catch((err) => serverError(res, err));
});

// ================================
// SANCTIONS ANTI-FRAUDE (tentatives de partage de coordonnées, services/sanctions.js)
// ================================
router.param("userId", (req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ message: "Identifiant invalide" });
  return next();
});

const SANCTION_FIELDS = "firstName lastName role phone email isAdmin fraudAttempts sanctionLevel restrictedUntil banPending bannedAt +fraudLog +identityHashes";
const SANCTION_FILTERS = {
  ban_pending: () => ({ banPending: true, bannedAt: null }),
  restricted: (now) => ({ restrictedUntil: { $gt: now }, banPending: { $ne: true }, bannedAt: null }),
  banned: () => ({ bannedAt: { $ne: null } }),
  active: (now) => ({ $or: [{ banPending: true }, { restrictedUntil: { $gt: now } }, { bannedAt: { $ne: null } }] }),
  all: () => ({ fraudAttempts: { $gt: 0 } }),
};

function sanctionState(u, now = new Date()) {
  if (u.bannedAt) return "banned";
  if (u.banPending) return "ban_pending";
  if (u.restrictedUntil && new Date(u.restrictedUntil) > now) return "restricted";
  return "none";
}

function serializeSanctioned(u, now = new Date()) {
  const { fraudLog, isAdmin, identityHashes, ...rest } = u;
  return {
    ...rest,
    fraudAttempts: u.fraudAttempts || 0,
    sanctionLevel: u.sanctionLevel || 0,
    restrictedUntil: u.restrictedUntil || null,
    banPending: !!u.banPending,
    bannedAt: u.bannedAt || null,
    state: sanctionState(u, now),
    // Extraits déjà masqués à l'enregistrement ; masqués à nouveau par sécurité.
    attempts: (fraudLog || []).slice().reverse().map((a) => ({
      source: a.source, sourceLabel: sanctions.SOURCE_LABELS[a.source] || a.source, at: a.at, fields: a.fields || [],
      excerpt: sanctions.safeExcerpt(a.excerpt),
    })),
  };
}

router.get("/sanctions", async (req, res) => {
  try {
    const status = Object.keys(SANCTION_FILTERS).includes(req.query.status) ? req.query.status : "active";
    const now = new Date();
    const page = pageOf(req);
    const { items: users, hasMore } = cut(await paged(User.find(SANCTION_FILTERS[status](now)).select(SANCTION_FIELDS).sort({ updatedAt: -1 }), page).lean());
    const counts = Object.fromEntries(await Promise.all(["ban_pending", "restricted", "banned"].map(async (k) => [k, await User.countDocuments(SANCTION_FILTERS[k](now))])));
    return res.json({ status, counts, page, hasMore, users: users.map((u) => serializeSanctioned(u, now)) });
  } catch (err) {
    return serverError(res, err);
  }
});

function readNote(body) {
  const note = typeof body?.note === "string" ? body.note.trim().replace(/\s+/g, " ") : "";
  if (note.length > 500) return { error: "500 caractères maximum" };
  if (note && hasForeignContact(note)) return { error: CONTACT_REFUSED };
  return { note };
}

// Signalement « bannissement à confirmer » encore ouvert : traité par la décision.
async function closeBanReview(req, userId, note) {
  try {
    await Report.updateMany(
      { kind: "ban_review", against: userId, status: "open" },
      { $set: { status: "handled", handledBy: req.user.id, handledAt: new Date(), note } },
    );
  } catch (err) {
    console.error("signalement ban_review", err.message);
  }
}

async function sanctionAction(req, res, action) {
  const n = readNote(req.body);
  if (n.error) return res.status(400).json({ message: n.error, errors: { note: n.error } });
  if (String(req.params.userId) === String(req.user.id)) return res.status(403).json({ message: "Vous ne pouvez pas décider pour votre propre compte." });
  const user = await User.findById(req.params.userId).select(SANCTION_FIELDS);
  if (!user) return res.status(404).json({ message: "Compte introuvable" });
  const now = new Date();
  const state = sanctionState(user, now);
  if (action === "ban") {
    if (user.isAdmin) return res.status(403).json({ message: "Un compte de l'équipe ISD ne peut pas être fermé ici." });
    if (state === "banned") return res.status(409).json({ message: "Ce compte est déjà fermé." });
    user.bannedAt = now;
    user.banPending = false;
    await user.save();
    await blocklist.add(user, req.user.id);
    await closeBanReview(req, user._id, n.note || "Bannissement confirmé");
    // Connexions temps réel ouvertes : coupées tout de suite.
    try { req.app.get("io")?.in(`user:${user._id}`).disconnectSockets(true); } catch (err) { console.error("déconnexion socket", err.message); }
    await audit(req, "user_banned", { userId: String(user._id), fraudAttempts: user.fraudAttempts, note: n.note });
  } else if (action === "lift") {
    if (state === "banned") return res.status(409).json({ message: "Ce compte est fermé : utilisez « Débannir »." });
    if (state === "none") return res.status(409).json({ message: "Ce compte n'est pas restreint." });
    user.banPending = false;
    user.restrictedUntil = null;
    await user.save();
    await closeBanReview(req, user._id, n.note || "Restriction levée");
    await audit(req, "restriction_lifted", { userId: String(user._id), fraudAttempts: user.fraudAttempts, note: n.note });
  } else {
    if (state !== "banned") return res.status(409).json({ message: "Ce compte n'est pas fermé." });
    user.bannedAt = null;
    user.banPending = false;
    user.restrictedUntil = null;
    await user.save();
    await blocklist.remove(user);
    await audit(req, "user_unbanned", { userId: String(user._id), note: n.note });
  }
  sanctions.invalidate(user._id);
  // Restriction levée ou compte rétabli : l'utilisateur est prévenu en temps réel et par notification.
  if (action !== "ban") {
    const io = req.app.get("io");
    if (io) io.to(`user:${user._id}`).emit("user:safety", { restrictedUntil: null, banPending: false, bannedAt: null });
    await Notification.create({
      userId: user._id, type: "system_alert",
      title: action === "lift" ? "Restriction levée" : "Compte rétabli",
      message: action === "lift"
        ? "L'équipe ISD a levé la restriction de votre compte. Rappel : les coordonnées s'échangent uniquement après le paiement de la facture ISD."
        : "L'équipe ISD a rétabli votre compte. Rappel : les coordonnées s'échangent uniquement après le paiement de la facture ISD.",
      metadata: { kind: "safety" },
    }).catch((err) => console.error("notification sanction", err.message));
  }
  const MESSAGES = { ban: "Compte fermé", lift: "Restriction levée", unban: "Compte rétabli" };
  return res.json({ message: MESSAGES[action], user: serializeSanctioned(user.toObject(), now) });
}

router.post("/sanctions/:userId/ban", requireRight("moderation"), (req, res) => sanctionAction(req, res, "ban").catch((err) => serverError(res, err)));
router.post("/sanctions/:userId/lift", requireRight("moderation"), (req, res) => sanctionAction(req, res, "lift").catch((err) => serverError(res, err)));
router.post("/sanctions/:userId/unban", requireRight("moderation"), (req, res) => sanctionAction(req, res, "unban").catch((err) => serverError(res, err)));

// ================================
// PHOTOS DE PROFIL À VÉRIFIER (lecture automatique impossible) : cachées aux autres en attendant
// ================================
router.get("/photos", async (req, res) => {
  try {
    const page = pageOf(req);
    const { items: users, hasMore } = cut(await paged(User.find({ photoStatus: "pending_review" }).select("firstName lastName role photo photoUpdatedAt").sort({ photoUpdatedAt: 1 }), page, PHOTO_PAGE).lean(), PHOTO_PAGE);
    return res.json({ users, page, hasMore });
  } catch (err) {
    return serverError(res, err);
  }
});

async function decidePhoto(req, res, approve) {
  const n = readNote(req.body);
  if (n.error) return res.status(400).json({ message: n.error, errors: { note: n.error } });
  const fraud = req.body?.fraud === true;
  if (String(req.params.userId) === String(req.user.id)) return res.status(403).json({ message: "Vous ne pouvez pas décider pour votre propre compte." });
  const user = await User.findById(req.params.userId).select("photo photoStatus +photoPrevious");
  if (!user) return res.status(404).json({ message: "Compte introuvable" });
  if (user.photoStatus !== "pending_review") return res.status(409).json({ message: "Cette photo n'est pas en attente de vérification." });
  if (!approve) user.photo = user.photoPrevious || ""; // l'ancienne photo (contrôlée) est rétablie
  user.photoStatus = "ok";
  user.photoPrevious = "";
  await user.save();
  try {
    await Report.updateMany({ kind: "photo_review", against: user._id, status: "open" },
      { $set: { status: "handled", handledBy: req.user.id, handledAt: new Date(), note: n.note || (approve ? "Photo validée" : "Photo refusée") } });
  } catch (err) {
    console.error("signalement photo_review", err.message);
  }
  // Photo refusée pour coordonnées : tentative comptée (échelle de sanctions habituelle).
  if (!approve && fraud) await sanctions.recordAttempt(user._id, { source: "photo", fields: ["photo"], excerpt: "[photo refusée par l'équipe ISD]", refused: true });
  await audit(req, approve ? "photo_approved" : "photo_rejected", { userId: String(user._id), fraud, note: n.note });
  await Notification.create({
    userId: user._id, type: "system_alert",
    title: approve ? "Photo validée" : "Photo refusée",
    message: approve ? "Votre nouvelle photo de profil est validée : elle est maintenant visible." : "Votre nouvelle photo de profil n'a pas été acceptée par l'équipe ISD : votre photo précédente est conservée.",
    metadata: { kind: "photo_review" },
  }).catch((err) => console.error("notification photo", err.message));
  return res.json({ message: approve ? "Photo validée" : "Photo refusée", user: { _id: user._id, photoStatus: user.photoStatus } });
}

router.post("/photos/:userId/approve", requireRight("moderation"), (req, res) => decidePhoto(req, res, true).catch((err) => serverError(res, err)));
router.post("/photos/:userId/reject", requireRight("moderation"), (req, res) => decidePhoto(req, res, false).catch((err) => serverError(res, err)));

// ================================
// JOURNAL DES ACTIONS (les plus récentes d'abord, par pages)
// ================================
// Filtres facultatifs (services/adminLogFilter.js) : admin (id ou « system »), category (catégorie ou
// action), from / to (AAAA-MM-JJ), userId (personne concernée), reference (facture ISD-…).
// Réponse : membres de l'équipe (pour le filtre) et noms des personnes citées, sans coordonnées.
router.get("/logs", async (req, res) => {
  try {
    const { filter, applied, error } = await logFilter.buildFilter(req.query);
    if (error) return res.status(400).json({ message: error });
    const page = pageOf(req);
    const { items: logs, hasMore } = cut(await paged(AdminLog.find(filter).sort({ createdAt: -1 }), page).populate("admin", "firstName lastName").lean());
    const personName = (u) => `${u.firstName || ""} ${u.lastName || ""}`.trim() || "Équipe ISD";
    const ids = [...new Set(logs.flatMap((l) => [l.details?.userId, l.details?.providerId]).filter((v) => v && mongoose.isValidObjectId(v)).map(String))];
    const [members, people] = await Promise.all([
      page === 1 ? User.find({ $or: [{ isAdmin: true }, { teamOnly: true }] }).select("firstName lastName").sort({ firstName: 1 }).lean() : null,
      ids.length ? User.find({ _id: { $in: ids } }).select("firstName lastName role deletedAt").lean() : [],
    ]);
    return res.json({
      logs, page, hasMore, filters: applied,
      ...(members ? { members: members.map((u) => ({ _id: u._id, name: personName(u) })) } : {}),
      people: Object.fromEntries((people || []).map((u) => [String(u._id), { name: u.deletedAt ? "Compte supprimé" : personName(u), role: u.role }])),
    });
  } catch (err) {
    return serverError(res, err);
  }
});

// ================================
// RÉCAPITULATIF COMPLET D'UNE MISSION (litige) : engagements, fin, coordonnées des deux parties.
// Accès de l'équipe ISD, même après la fin (verrouillée pour les parties). Chaque lecture est journalisée.
// ================================
const PARTY_FIELDS = "firstName lastName phone email city commune role";
router.get("/contracts/:offerId", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.offerId)) return res.status(404).json({ message: "Mission introuvable" });
    const invoice = await Invoice.findOne({ offerId: req.params.offerId }).lean();
    if (!invoice) return res.status(404).json({ message: "Mission introuvable" });
    const [contract, family, provider] = await Promise.all([
      Contract.findOne({ offerId: req.params.offerId }).lean(),
      User.findById(invoice.family).select(PARTY_FIELDS).lean(),
      User.findById(invoice.provider).select(PARTY_FIELDS).lean(),
    ]);
    await audit(req, "contract_viewed", { offerId: String(req.params.offerId) }, invoice._id);
    const t = contract?.termination;
    // Contacts de confiance de la nounou (téléphones compris) et suivi des appels de la famille,
    // notes comprises : trace ISD, lecture journalisée ci-dessus (contract_viewed).
    let trustContacts = null;
    const isNannyMission = (contract?.terms?.serviceType || provider?.role) === "nanny";
    if (isNannyMission) {
      // Lecture impossible : la vue du contrat reste disponible, la section est signalée indisponible.
      const [nanny, checks] = await Promise.all([
        trust.loadNanny(invoice.provider),
        contract ? TrustCheck.find({ contractId: contract._id }).lean() : [],
      ]).catch((err) => { console.error("admin contacts de confiance :", err?.name || "erreur"); return [undefined, undefined]; });
      trustContacts = nanny === undefined ? { unavailable: true } : {
        complete: trust.isComplete(nanny),
        consentAt: nanny?.trustContactsConsentAt || null,
        consentVersion: nanny?.trustContactsConsentVersion || null,
        contacts: trust.ownView(nanny?.trustContacts),
        allCalled: trust.allCalled(nanny, checks),
        // Suivi d'un contact remplacé depuis (nom, numéro ou lien modifié, ou retiré) : conservé et
        // marqué ; l'instantané figé à la première coche dit de qui il s'agissait (numéro masqué).
        checks: checks.map((k) => {
          const replaced = !(nanny?.trustContacts || []).some((c) => String(c._id) === String(k.contactId));
          return {
            contactId: k.contactId, calledAt: k.calledAt || null, firstCalledAt: k.firstCalledAt || null,
            note: k.note || null, history: k.history || [], updatedAt: k.updatedAt,
            snapshot: k.snapshot || null, replaced, ...(replaced ? { status: "Contact remplacé depuis" } : {}),
          };
        }),
      };
    }
    return res.json({
      invoice: { _id: invoice._id, reference: invoice.reference, amount: invoice.amount, status: invoice.status, paidAt: invoice.paidAt, guaranteeUntil: invoice.guaranteeUntil, guaranteeUsedAt: invoice.guaranteeUsedAt },
      contract: contract ? { ...contract, state: stateOf(contract), termination: t ? { ...t, reasonLabel: REASON_LABELS[t.reason] || "" } : null } : null,
      family,
      provider: provider && isNannyMission ? { ...provider, trustContactsComplete: !!trustContacts?.complete } : provider,
      trustContacts,
      // Archives du calendrier de mission (jamais la fiche enfant).
      calendar: contract ? await calendarArchive(contract) : null,
    });
  } catch (err) {
    return serverError(res, err);
  }
});

module.exports = router;
