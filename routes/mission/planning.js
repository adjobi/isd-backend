// Calendrier d'une mission : vue d'une période, planning récurrent, exceptions ponctuelles.
const express = require("express");
const auth = require("../../middleware/authMiddleware");
const restricted = require("../../middleware/restriction");
const MissionCalendar = require("../../models/MissionCalendar");
const PlanException = require("../../models/PlanException");
const a = require("../../services/calendar/access");
const v = require("../../services/calendar/validate");
const t = require("../../services/calendar/time");
const occ = require("../../services/calendar/occurrences");
const view = require("../../services/calendar/view");
const ser = require("../../services/calendar/serialize");
const school = require("../../services/calendar/schoolCalendar");
const { notify, emitUpdate } = require("../../services/calendar/notify");

const router = a.params(express.Router());
const io = (req) => req.app.get("io");
const label = (date, start) => `${t.formatDay(date)} à ${start.replace(":", " h ")}`;

// ---------- Vue d'une période ----------
router.get("/:offerId/calendar", auth, a.limits.read, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    const w = v.readWindow(req.query, ctx.today);
    if (w.error) return res.status(400).json({ message: w.error });
    const data = await view.loadWindow(ctx, w.from, w.to);
    const colorIndex = await a.colorOf(req.user.id, ctx.contractId);
    return res.json({
      mission: a.missionInfo(ctx, colorIndex), from: w.from, to: w.to,
      plan: ser.plan(data.calendar, ctx.today),
      occurrences: data.slots, tasks: data.taskOccs,
      absences: data.absences.map(ser.absence), exceptions: data.exceptions.map(ser.exception),
      salaryDue: data.salaryDue,
      school: ctx.serviceType === "tutor" ? school.eventsBetween(w.from, w.to) : [],
    });
  } catch (err) {
    return a.serverError(res, err, "vue");
  }
});

// ---------- Planning récurrent ----------
router.get("/:offerId/plan", auth, a.limits.read, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    return res.json({ plan: ser.plan(await view.calendarOf(ctx), ctx.today) });
  } catch (err) {
    return a.serverError(res, err, "planning");
  }
});

const ANSWER_FIRST = "Répondez d'abord à la proposition de l'autre partie.";
router.put("/:offerId/plan", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    const r = v.readPlan(req.body, ctx.today, { allowSubjects: ctx.serviceType === "tutor" });
    if (r.errors) return a.bad(res, r.errors);
    if (a.afterEnd(ctx, r.value.effectiveFrom)) return res.status(409).json({ message: a.AFTER_END });
    const cal = await view.ensureCalendar(ctx);
    if (!(cal.versions || []).length && ctx.role !== "family") return a.forbid(res, "La famille propose le premier planning.");
    if (cal.pending && cal.pending.by !== ctx.role) return res.status(409).json({ message: ANSWER_FIRST });
    const updated = await MissionCalendar.findOneAndUpdate(
      { _id: cal._id, $or: [{ pending: null }, { "pending.by": ctx.role }] },
      { $set: { pending: { ...r.value, by: ctx.role, at: new Date() } } },
      { new: true },
    ).lean();
    if (!updated) return res.status(409).json({ message: ANSWER_FIRST });
    await notify(io(req), ctx.otherId, {
      title: "Planning à confirmer", category: "planning", offerId: ctx.offerId,
      message: `${a.nameOf(ctx)} propose un planning à partir du ${t.formatDay(r.value.effectiveFrom)}. Confirmez-le dans « Ma semaine ».`,
    });
    emitUpdate(io(req), ctx, "plan");
    return res.json({ plan: ser.plan(updated, ctx.today) });
  } catch (err) {
    return a.serverError(res, err, "planning");
  }
});

router.post("/:offerId/plan/respond", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const accept = req.body?.accept;
    if (typeof accept !== "boolean") return res.status(400).json({ message: "Réponse invalide" });
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    const cal = await view.calendarOf(ctx);
    const p = cal?.pending;
    if (!p) return res.status(409).json({ message: "Aucune proposition en attente." });
    if (p.by === ctx.role) return a.forbid(res, "C'est à l'autre partie de répondre à votre proposition.");
    const filter = { _id: cal._id, "pending.at": p.at, "pending.by": p.by };
    const update = accept
      ? {
        $set: { pending: null },
        $push: { versions: { slots: p.slots, effectiveFrom: p.effectiveFrom < ctx.today ? ctx.today : p.effectiveFrom, proposedBy: p.by, confirmedAt: new Date() } },
      }
      : { $set: { pending: null } };
    const updated = await MissionCalendar.findOneAndUpdate(filter, update, { new: true }).lean();
    if (!updated) return res.status(409).json({ message: "L'autre partie vient de modifier sa proposition. Rechargez et réessayez." });
    await notify(io(req), ctx.otherId, accept
      ? { title: "Planning confirmé", category: "planning", offerId: ctx.offerId, message: `${a.nameOf(ctx)} a confirmé le planning. Il apparaît dans « Ma semaine ».` }
      : { title: "Planning refusé", category: "planning", offerId: ctx.offerId, message: `${a.nameOf(ctx)} n'a pas retenu le planning proposé. Échangez pour en convenir.` });
    emitUpdate(io(req), ctx, "plan");
    return res.json({ plan: ser.plan(updated, ctx.today) });
  } catch (err) {
    return a.serverError(res, err, "planning");
  }
});

router.delete("/:offerId/plan/pending", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    const cal = await view.calendarOf(ctx);
    if (!cal?.pending) return res.status(409).json({ message: "Aucune proposition en attente." });
    if (cal.pending.by !== ctx.role) return a.forbid(res, "Seul l'auteur de la proposition peut la retirer.");
    const updated = await MissionCalendar.findOneAndUpdate({ _id: cal._id, "pending.by": ctx.role }, { $set: { pending: null } }, { new: true }).lean();
    emitUpdate(io(req), ctx, "plan");
    return res.json({ plan: ser.plan(updated || { ...cal, pending: null }, ctx.today) });
  } catch (err) {
    return a.serverError(res, err, "planning");
  }
});

// ---------- Exceptions ponctuelles ----------
router.post("/:offerId/exceptions", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    const r = v.readException(req.body, ctx.today);
    if (r.errors) return a.bad(res, r.errors);
    const e = r.value;
    if (a.afterEnd(ctx, e.date, e.start) || (e.toDate && a.afterEnd(ctx, e.toDate, e.toStart))) return res.status(409).json({ message: a.AFTER_END });
    const { slots, exceptions } = await view.loadSlots(ctx, e.date, e.date);
    if (e.kind !== "extra") {
      const slot = occ.findSlot(slots, e.date, e.start);
      if (!slot || !occ.isWorking(slot)) return res.status(409).json({ message: "Aucun créneau prévu à cette date et cette heure." });
      if (exceptions.some((x) => x.status === "proposed" && x.date === e.date && x.start === e.start)) {
        return res.status(409).json({ message: "Une modification de ce créneau est déjà en cours." });
      }
      e.end = slot.end;
    }
    if (e.kind !== "cancel") {
      const date = e.kind === "move" ? e.toDate : e.date;
      const start = e.kind === "move" ? e.toStart : e.start;
      const end = e.kind === "move" ? e.toEnd : e.end;
      const target = date === e.date ? slots : (await view.loadSlots(ctx, date, date)).slots;
      if (occ.overlaps(target, date, start, end, e.kind === "move" ? `${e.date}T${e.start}` : null)) {
        return res.status(409).json({ message: "Ce créneau chevauche un autre créneau." });
      }
    }
    const status = e.kind === "cancel" ? "confirmed" : "proposed";
    const doc = await PlanException.create({ ...e, contractId: ctx.contractId, offerId: ctx.offerId, by: ctx.role, status, respondedAt: null });
    const who = a.nameOf(ctx);
    await notify(io(req), ctx.otherId, e.kind === "cancel"
      ? { title: "Créneau annulé", category: "planning", offerId: ctx.offerId, ref: doc._id, message: `${who} a annulé le créneau du ${label(e.date, e.start)}.` }
      : {
        title: "Modification de créneau à confirmer", category: "planning", offerId: ctx.offerId, ref: doc._id,
        message: e.kind === "move"
          ? `${who} propose de déplacer le créneau du ${label(e.date, e.start)} au ${label(e.toDate, e.toStart)}.`
          : `${who} propose un créneau supplémentaire le ${label(e.date, e.start)}.`,
      });
    emitUpdate(io(req), ctx, "exception", { id: String(doc._id), date: e.date });
    return res.status(201).json({ exception: ser.exception(doc.toObject ? doc.toObject() : doc) });
  } catch (err) {
    return a.serverError(res, err, "exception");
  }
});

router.post("/:offerId/exceptions/:id/respond", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const accept = req.body?.accept;
    if (typeof accept !== "boolean") return res.status(400).json({ message: "Réponse invalide" });
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    const ex = await PlanException.findOne({ _id: req.params.id, contractId: ctx.contractId }).lean();
    if (!ex) return res.status(404).json({ message: "Modification introuvable" });
    if (ex.status !== "proposed") return res.status(409).json({ message: "Aucune proposition en attente." });
    if (ex.by === ctx.role) return a.forbid(res, "C'est à l'autre partie de répondre à votre proposition.");
    if (accept && (ex.toDate || ex.date) < ctx.today) return res.status(409).json({ message: "Cette proposition est passée." });
    const updated = await PlanException.findOneAndUpdate(
      { _id: ex._id, status: "proposed" },
      { $set: { status: accept ? "confirmed" : "declined", respondedAt: new Date() } },
      { new: true },
    ).lean();
    if (!updated) return res.status(409).json({ message: "Aucune proposition en attente." });
    await notify(io(req), ctx.otherId, {
      title: accept ? "Modification de créneau acceptée" : "Modification de créneau refusée", category: "planning", offerId: ctx.offerId, ref: ex._id,
      message: `${a.nameOf(ctx)} a ${accept ? "accepté" : "refusé"} la modification du créneau du ${label(ex.date, ex.start)}.`,
    });
    emitUpdate(io(req), ctx, "exception", { id: String(ex._id), date: ex.date });
    return res.json({ exception: ser.exception(updated) });
  } catch (err) {
    return a.serverError(res, err, "exception");
  }
});

router.delete("/:offerId/exceptions/:id", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    const ex = await PlanException.findOne({ _id: req.params.id, contractId: ctx.contractId }).lean();
    if (!ex) return res.status(404).json({ message: "Modification introuvable" });
    if (ex.by !== ctx.role) return a.forbid(res, "Seul l'auteur de la modification peut la retirer.");
    if (!["proposed", "confirmed"].includes(ex.status) || ex.date < ctx.today) return res.status(409).json({ message: "Cette modification ne peut plus être retirée." });
    const updated = await PlanException.findOneAndUpdate({ _id: ex._id, status: ex.status }, { $set: { status: "withdrawn", respondedAt: new Date() } }, { new: true }).lean();
    if (!updated) return res.status(409).json({ message: "Cette modification vient de changer. Rechargez et réessayez." });
    emitUpdate(io(req), ctx, "exception", { id: String(ex._id), date: ex.date });
    return res.json({ exception: ser.exception(updated) });
  } catch (err) {
    return a.serverError(res, err, "exception");
  }
});

module.exports = router;
