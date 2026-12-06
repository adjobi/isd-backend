// Espace ISD : lire la discussion d'une mission EN LITIGE (signalement de mission ouvert, ou salaire
// contesté non réglé). Monté sous /api/admin/dispute-chats, derrière auth + adminOnly.
// Garde-fous :
//   - Administrateur et Modération seulement ; jamais sans litige ouvert (403) ;
//   - motif obligatoire, accès inscrit au journal (chat_viewed), valable ACCESS_MINUTES pour ce membre ;
//   - les deux parties sont informées (une fois par litige) ;
//   - questions privées à l'assistante (@ISD) et avertissements personnels jamais montrés ;
//   - messages bloqués (coordonnées) masqués ; leur texte d'origine n'est déchiffré qu'à la demande,
//     action journalisée à part (chat_blocked_revealed).
const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const Contract = require("../models/Contract");
const Report = require("../models/Report");
const AdminLog = require("../models/AdminLog");
const Notification = require("../models/Notification");
const { ChatSession, ChatMessage } = require("../models/Chat");
const { requireRight } = require("../middleware/admin");
const { decrypt } = require("../utils/crypto");
const { openDisputes, partiesOf } = require("./adminMissionRoutes");
const assistant = require("../services/assistant");

const ACCESS_MINUTES = 30;
const MAX_MESSAGES = 500;
const DETAIL_MAX = 300;
const REASONS = { report: "Signalement à traiter", salary: "Salaire contesté", other: "Autre motif" };
const ASSISTANT_KINDS = Object.values(assistant.KIND);
const BLOCKED_LABEL = "Message bloqué : il contenait des coordonnées.";

const serverError = (res, err) => {
  console.error("admin dispute chat", err);
  return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
};
const audit = (req, action, details) => AdminLog.create({ admin: req.user.id, action, ip: req.ip || "", details });

// Litige ouvert sur la mission : signalement de mission non traité, sinon salaire contesté non réglé.
async function disputeOf(contract, now = new Date()) {
  const report = await Report.findOne({ kind: "mission", contractId: contract._id, status: "open" }).select("_id reason createdAt").lean();
  if (report) return { kind: "report", id: String(report._id), since: report.createdAt };
  const salary = (await openDisputes(now)).find((p) => String(p.contractId) === String(contract._id));
  if (salary) return { kind: "salary", id: String(salary._id), since: salary.disputedAt };
  return null;
}

async function loadContract(req, res) {
  const { contractId } = req.params;
  if (!mongoose.isValidObjectId(contractId)) { res.status(404).json({ message: "Mission introuvable" }); return null; }
  const contract = await Contract.findById(contractId).select("offerId family provider").lean();
  if (!contract) { res.status(404).json({ message: "Mission introuvable" }); return null; }
  return contract;
}

const NO_DISPUTE = { code: "no_dispute", message: "Aucun litige en cours sur cette mission : sa discussion reste privée." };

// ================================
// OUVRIR L'ACCÈS (motif obligatoire)
// ================================
router.post("/:contractId/access", requireRight("moderation"), async (req, res) => {
  try {
    const reason = req.body?.reason;
    const detail = typeof req.body?.detail === "string" ? req.body.detail.trim() : "";
    if (typeof reason !== "string" || !REASONS[reason]) return res.status(400).json({ message: "Choisissez un motif.", errors: { reason: "Choisissez un motif." } });
    if (reason === "other" && detail.length < 10) return res.status(400).json({ message: "Précisez le motif (10 caractères au moins).", errors: { detail: "10 caractères au moins" } });
    if (detail.length > DETAIL_MAX) return res.status(400).json({ message: `Motif trop long (${DETAIL_MAX} caractères au plus).`, errors: { detail: "Trop long" } });
    const contract = await loadContract(req, res);
    if (!contract) return undefined;
    const now = new Date();
    const dispute = await disputeOf(contract, now);
    if (!dispute) return res.status(403).json(NO_DISPUTE);

    // Première lecture de ce litige (par quiconque) : les deux parties sont informées.
    const alreadyRead = await AdminLog.exists({ action: "chat_viewed", "details.disputeId": dispute.id });
    await audit(req, "chat_viewed", {
      contractId: String(contract._id), offerId: String(contract.offerId), userId: String(contract.family), providerId: String(contract.provider),
      disputeKind: dispute.kind, disputeId: dispute.id, reason, detail,
    });
    if (!alreadyRead) {
      const why = dispute.kind === "report" ? "du signalement en cours" : "du salaire contesté";
      await Promise.all([contract.family, contract.provider].map((userId) => Notification.create({
        userId, type: "system_alert", title: "L'équipe ISD a consulté votre discussion",
        message: `Dans le cadre ${why}, un membre de l'équipe ISD a lu votre discussion pour comprendre la situation. Cette consultation est enregistrée.`,
        metadata: { kind: "chat_reviewed", offerId: String(contract.offerId) },
      }).catch((err) => console.error("notification consultation", err.message))));
    }
    return res.json({ message: "Accès ouvert : il est inscrit au journal.", expiresAt: new Date(now.getTime() + ACCESS_MINUTES * 60000), partiesNotified: !alreadyRead });
  } catch (err) {
    return serverError(res, err);
  }
});

// ================================
// LIRE (après l'accès ; ?reveal=1 : texte d'origine des messages bloqués)
// ================================
router.get("/:contractId", requireRight("moderation"), async (req, res) => {
  try {
    const contract = await loadContract(req, res);
    if (!contract) return undefined;
    const now = new Date();
    const dispute = await disputeOf(contract, now);
    if (!dispute) return res.status(403).json(NO_DISPUTE);
    const access = await AdminLog.findOne({
      admin: req.user.id, action: "chat_viewed", "details.contractId": String(contract._id),
      createdAt: { $gte: new Date(now.getTime() - ACCESS_MINUTES * 60000) },
    }).sort({ createdAt: -1 }).select("createdAt").lean();
    if (!access) return res.status(403).json({ code: "access_required", message: "Indiquez d'abord le motif de votre lecture." });

    const reveal = req.query.reveal === "1";
    if (reveal) await audit(req, "chat_blocked_revealed", { contractId: String(contract._id), offerId: String(contract.offerId), userId: String(contract.family), providerId: String(contract.provider), disputeId: dispute.id });

    const session = await ChatSession.findOne({ offerId: contract.offerId, providerId: contract.provider }).select("_id status createdAt").lean();
    let messages = [];
    let truncated = false;
    if (session) {
      const query = ChatMessage.find({ sessionId: session._id, "meta.kind": { $nin: ASSISTANT_KINDS }, $or: [{ visibleTo: null }, { type: "blocked" }] })
        .sort({ createdAt: -1 }).limit(MAX_MESSAGES + 1);
      if (reveal) query.select("+originalEncrypted");
      const raw = await query.lean();
      truncated = raw.length > MAX_MESSAGES;
      messages = raw.slice(0, MAX_MESSAGES).reverse().map((m) => {
        const hidden = m.type === "blocked" || m.meta?.kind === "numbers_masked";
        let original = null;
        if (reveal && hidden && m.originalEncrypted) {
          try { original = decrypt(m.originalEncrypted); } catch { original = null; }
        }
        return {
          _id: m._id, senderRole: m.senderRole, type: m.type, createdAt: m.createdAt,
          message: m.type === "blocked" ? BLOCKED_LABEL : m.message || "",
          blocked: hidden, original,
        };
      });
    }
    const party = await partiesOf([contract]);
    return res.json({
      dispute, family: party(contract.family), provider: party(contract.provider),
      session: session ? { status: session.status, createdAt: session.createdAt } : null,
      messages, truncated, revealed: reveal, accessExpiresAt: new Date(new Date(access.createdAt).getTime() + ACCESS_MINUTES * 60000),
    });
  } catch (err) {
    return serverError(res, err);
  }
});

module.exports = router;
module.exports.disputeOf = disputeOf;
module.exports.ACCESS_MINUTES = ACCESS_MINUTES;
