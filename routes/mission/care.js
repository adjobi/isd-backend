// Fiche enfant (chiffrée, jamais vue par l'équipe ISD) et absences / congés.
const crypto = require("crypto");
const express = require("express");
const auth = require("../../middleware/authMiddleware");
const restricted = require("../../middleware/restriction");
const ChildSheet = require("../../models/ChildSheet");
const ChildConsentLog = require("../../models/ChildConsentLog");
const Absence = require("../../models/Absence");
const engagement = require("../../services/engagement");
const { encryptChild, decryptChild } = require("../../utils/childCrypto");
const a = require("../../services/calendar/access");
const v = require("../../services/calendar/validate");
const t = require("../../services/calendar/time");
const ser = require("../../services/calendar/serialize");
const { notify, emitUpdate } = require("../../services/calendar/notify");

const router = a.params(express.Router());
const io = (req) => req.app.get("io");
const EMERGENCY = [{ label: "SAMU", number: "185" }, { label: "Sapeurs-pompiers", number: "180" }];
// Consentement : texte affiché tel quel par l'app ; son empreinte et sa version sont enregistrées.
// Changer le texte = nouvelle version = la famille doit consentir à nouveau.
const CONSENT_VERSION = "2026-11";
const CONSENT_TEXT = "J'accepte qu'ISD conserve ces informations chiffrées, visibles uniquement par moi et le prestataire pendant la mission, et supprimées 30 jours après sa fin.";
const CONSENT_HASH = crypto.createHash("sha256").update(CONSENT_TEXT, "utf8").digest("hex");
const CONSENT_MESSAGE = "Merci de confirmer votre accord pour enregistrer ces informations.";
const RETENTION_MS = 30 * t.DAY_MS;

// ---------- Fiche enfant ----------
// Erreurs journalisées sans aucun contenu (type et code seulement).
const childError = (res, err) => a.serverError(res, err, "fiche enfant");
const consentCurrent = (doc) => !!doc && doc.consentVersion === CONSENT_VERSION && doc.consentTextHash === CONSENT_HASH;
const logConsent = (ctx, userId, action, version = CONSENT_VERSION, textHash = CONSENT_HASH) => ChildConsentLog.create({
  contractId: ctx.contractId, offerId: ctx.offerId, userId, action, version, textHash, at: new Date(),
});

function sheetOut(doc, contractId) {
  if (!doc) return { sheet: null, unreadable: false };
  const children = decryptChild(doc.data, contractId);
  if (!children) return { sheet: null, unreadable: true };
  return { sheet: { children, consentAt: doc.consentAt, consentVersion: doc.consentVersion, updatedAt: doc.updatedAt }, unreadable: false };
}

router.get("/:offerId/child-sheet", auth, a.limits.child, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    const doc = await ChildSheet.findOne({ contractId: ctx.contractId }).select("+data").lean();
    const out = sheetOut(doc, ctx.contractId);
    res.set("Cache-Control", "no-store");
    return res.json({
      ...out, emergency: EMERGENCY,
      consentRequired: ctx.role === "family" && !consentCurrent(doc),
      consent: { version: CONSENT_VERSION, text: CONSENT_TEXT },
    });
  } catch (err) {
    return childError(res, err);
  }
});

router.put("/:offerId/child-sheet", auth, restricted, a.limits.child, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    if (ctx.role !== "family") return a.forbid(res, a.FAMILY_ONLY);
    const existing = await ChildSheet.findOne({ contractId: ctx.contractId }).select("_id consentVersion consentTextHash").lean();
    const needsConsent = !consentCurrent(existing);
    if (needsConsent && req.body?.consent !== true) return a.bad(res, { consent: CONSENT_MESSAGE });
    const r = v.readChildren(req.body);
    if (r.errors) return a.bad(res, r.errors);
    const set = { data: encryptChild(r.value, ctx.contractId), offerId: ctx.offerId };
    if (needsConsent) Object.assign(set, { consentAt: new Date(), consentVersion: CONSENT_VERSION, consentBy: req.user.id, consentTextHash: CONSENT_HASH });
    // Préavis en cours : suppression automatique déjà programmée (index TTL), en plus du planificateur.
    if (ctx.endedAt) set.expireAt = new Date(new Date(ctx.endedAt).getTime() + RETENTION_MS);
    const saved = await ChildSheet.findOneAndUpdate(
      { contractId: ctx.contractId },
      { $set: set, $setOnInsert: { contractId: ctx.contractId } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    ).select("+data").lean();
    if (needsConsent) await logConsent(ctx, req.user.id, existing ? "renewed" : "given");
    await notify(io(req), ctx.providerId, {
      title: "Fiche enfant mise à jour", category: "child_sheet", offerId: ctx.offerId,
      message: `${a.nameOf(ctx)} a mis à jour la fiche enfant. Prenez-en connaissance avant votre prochain créneau.`,
    });
    emitUpdate(io(req), ctx, "child_sheet");
    res.set("Cache-Control", "no-store");
    return res.json({ sheet: sheetOut(saved, ctx.contractId).sheet });
  } catch (err) {
    return childError(res, err);
  }
});

// Suppression par la famille = retrait du consentement (journalisé, sans aucun contenu).
router.delete("/:offerId/child-sheet", auth, restricted, a.limits.child, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    if (ctx.role !== "family") return a.forbid(res, a.FAMILY_ONLY);
    const existing = await ChildSheet.findOne({ contractId: ctx.contractId }).select("_id consentVersion consentTextHash").lean();
    await ChildSheet.deleteOne({ contractId: ctx.contractId });
    if (existing) await logConsent(ctx, req.user.id, "withdrawn", existing.consentVersion, existing.consentTextHash);
    emitUpdate(io(req), ctx, "child_sheet");
    return res.json({ deleted: true });
  } catch (err) {
    return childError(res, err);
  }
});

// ---------- Absences et congés ----------
const span = (x) => (x.from === x.to ? `le ${t.formatDay(x.from)}` : `du ${t.formatDay(x.from)} au ${t.formatDay(x.to)}`);
const ACTIVE = ["declared", "proposed", "accepted"];

router.get("/:offerId/absences", auth, a.limits.read, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    const list = await Absence.find({ contractId: ctx.contractId }).sort({ from: -1 }).limit(100).lean();
    const out = { absences: list.map(ser.absence) };
    if (ctx.role === "family") out.replacement = { allowed: engagement.replacementAllowed(ctx.invoice, ctx.contract, ctx.now) };
    return res.json(out);
  } catch (err) {
    return a.serverError(res, err, "absences");
  }
});

router.post("/:offerId/absences", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    const r = v.readAbsence(req.body, ctx.role, ctx.today);
    if (r.forbidden) return a.forbid(res, r.forbidden);
    if (r.errors) return a.bad(res, r.errors);
    const x = r.value;
    if (a.afterEnd(ctx, x.from)) return res.status(409).json({ message: a.AFTER_END });
    const clash = await Absence.findOne({ contractId: ctx.contractId, by: ctx.role, status: { $in: ACTIVE }, from: { $lte: x.to }, to: { $gte: x.from } }).lean();
    if (clash) return res.status(409).json({ message: "Une absence est déjà enregistrée sur ces dates." });
    const doc = await Absence.create({ ...x, contractId: ctx.contractId, offerId: ctx.offerId, by: ctx.role, status: x.kind === "leave" ? "proposed" : "declared" });
    const plain = doc.toObject ? doc.toObject() : doc;
    const who = a.nameOf(ctx);
    if (x.kind === "absence") {
      const replacement = engagement.replacementAllowed(ctx.invoice, ctx.contract, ctx.now);
      await notify(io(req), ctx.familyId, {
        title: "Absence signalée", category: "absences", offerId: ctx.offerId, ref: plain._id, priority: "high",
        message: `${who} a signalé une absence ${span(x)}.${replacement ? " Si besoin, la garantie ISD permet de demander un remplacement." : ""}`,
      });
    } else if (x.kind === "day_off") {
      await notify(io(req), ctx.providerId, {
        title: "Jour off", category: "absences", offerId: ctx.offerId, ref: plain._id,
        message: `${who} a indiqué un jour off ${span(x)} : pas de créneau.`,
      });
    } else {
      await notify(io(req), ctx.otherId, {
        title: "Demande de congé", category: "absences", offerId: ctx.offerId, ref: plain._id,
        message: `${who} demande un congé ${span(x)}. Répondez dans « Ma semaine ».`,
      });
    }
    emitUpdate(io(req), ctx, "absence", { id: String(plain._id), date: x.from });
    const out = { absence: ser.absence(plain) };
    if (ctx.role === "family") out.replacement = { allowed: engagement.replacementAllowed(ctx.invoice, ctx.contract, ctx.now) };
    return res.status(201).json(out);
  } catch (err) {
    if (err?.code === 11000) return res.status(409).json({ message: "Une absence est déjà enregistrée sur ces dates." });
    return a.serverError(res, err, "absence");
  }
});

router.post("/:offerId/absences/:id/respond", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const accept = req.body?.accept;
    if (typeof accept !== "boolean") return res.status(400).json({ message: "Réponse invalide" });
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    const x = await Absence.findOne({ _id: req.params.id, contractId: ctx.contractId }).lean();
    if (!x) return res.status(404).json({ message: "Absence introuvable" });
    if (x.kind !== "leave" || x.status !== "proposed") return res.status(409).json({ message: "Aucune demande de congé en attente." });
    if (x.by === ctx.role) return a.forbid(res, "C'est à l'autre partie de répondre à votre demande.");
    const saved = await Absence.findOneAndUpdate({ _id: x._id, status: "proposed" }, { $set: { status: accept ? "accepted" : "declined", respondedAt: new Date(), active: accept } }, { new: true }).lean();
    if (!saved) return res.status(409).json({ message: "Aucune demande de congé en attente." });
    await notify(io(req), ctx.otherId, {
      title: accept ? "Congé accepté" : "Congé refusé", category: "absences", offerId: ctx.offerId, ref: x._id,
      message: `${a.nameOf(ctx)} a ${accept ? "accepté" : "refusé"} le congé ${span(x)}.`,
    });
    emitUpdate(io(req), ctx, "absence", { id: String(x._id), date: x.from });
    return res.json({ absence: ser.absence(saved) });
  } catch (err) {
    return a.serverError(res, err, "congé");
  }
});

router.delete("/:offerId/absences/:id", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    const x = await Absence.findOne({ _id: req.params.id, contractId: ctx.contractId }).lean();
    if (!x) return res.status(404).json({ message: "Absence introuvable" });
    if (x.by !== ctx.role) return a.forbid(res, "Seul l'auteur peut l'annuler.");
    if (!ACTIVE.includes(x.status) || x.from < ctx.today) return res.status(409).json({ message: "Cette absence ne peut plus être annulée." });
    const saved = await Absence.findOneAndUpdate({ _id: x._id, status: x.status }, { $set: { status: "cancelled", respondedAt: new Date(), active: false } }, { new: true }).lean();
    if (!saved) return res.status(409).json({ message: "Cette absence vient de changer. Rechargez et réessayez." });
    await notify(io(req), ctx.otherId, { title: "Absence annulée", category: "absences", offerId: ctx.offerId, ref: x._id, message: `${a.nameOf(ctx)} a annulé ${x.kind === "leave" ? "le congé" : x.kind === "day_off" ? "le jour off" : "l'absence"} ${span(x)}.` });
    emitUpdate(io(req), ctx, "absence", { id: String(x._id), date: x.from });
    return res.json({ absence: ser.absence(saved) });
  } catch (err) {
    return a.serverError(res, err, "absence");
  }
});

module.exports = router;
