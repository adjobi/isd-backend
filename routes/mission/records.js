// Rappel du salaire (ISD n'intervient pas dans ce paiement), suivi scolaire, totaux de fin de mission.
const crypto = require("crypto");
const express = require("express");
const auth = require("../../middleware/authMiddleware");
const restricted = require("../../middleware/restriction");
const MissionCalendar = require("../../models/MissionCalendar");
const SalaryPayment = require("../../models/SalaryPayment");
const CheckIn = require("../../models/CheckIn");
const TaskOccurrence = require("../../models/TaskOccurrence");
const SchoolEntry = require("../../models/SchoolEntry");
const SchoolReport = require("../../models/SchoolReport");
const a = require("../../services/calendar/access");
const v = require("../../services/calendar/validate");
const t = require("../../services/calendar/time");
const occ = require("../../services/calendar/occurrences");
const view = require("../../services/calendar/view");
const ser = require("../../services/calendar/serialize");
const salary = require("../../services/calendar/salary");
const schoolCalendar = require("../../services/calendar/schoolCalendar");
const { notify, emitUpdate } = require("../../services/calendar/notify");

const router = a.params(express.Router());
const io = (req) => req.app.get("io");
const WEEKDAYS = ["", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"];
const scheduleLabel = (s) => (s.frequency === "monthly" ? `le ${s.dayOfMonth} de chaque mois` : s.frequency === "weekly" ? `chaque ${WEEKDAYS[s.weekday]}` : "après chaque séance");

// ---------- Salaire ----------
async function salaryState(ctx) {
  const cal = await view.calendarOf(ctx);
  const schedule = salary.scheduleOf(cal, ctx.startDate);
  let sessionDates = [];
  if (schedule.frequency === "session") {
    const { slots } = await view.loadSlots(ctx, ctx.today, t.addDays(ctx.today, 61), { cal });
    sessionDates = slots.filter(occ.isWorking).map((s) => s.date);
  }
  // Première échéance après le début de la mission (jamais le jour même ni avant).
  const from = ctx.startDate && ctx.startDate >= ctx.today ? t.addDays(ctx.startDate, 1) : ctx.today;
  let due = salary.nextDue(schedule, from, sessionDates);
  const endDate = t.lastDayOf(ctx.endedAt); // dernier jour travaillé : jour du solde
  if (endDate && (!due || due > endDate)) due = endDate < ctx.today ? null : endDate; // solde à la fin de la mission
  let next = null;
  if (due) {
    const period = salary.periodForDue(schedule, due, ctx.startDate, endDate);
    const checkIns = await CheckIn.find({ contractId: ctx.contractId, date: { $gte: period.periodFrom, $lte: period.periodTo } }).lean();
    const terms = ctx.contract.terms || {};
    next = {
      dueDate: due, periodFrom: period.periodFrom, periodTo: period.periodTo, partial: period.partial, final: !!period.final,
      estimate: salary.estimate({ unit: terms.unit || "month", agreedPrice: terms.agreedPrice, frequency: schedule.frequency, checkIns, period }),
    };
  }
  return { schedule, next };
}

router.get("/:offerId/salary", auth, a.limits.read, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    const [{ schedule, next }, payments] = await Promise.all([
      salaryState(ctx),
      SalaryPayment.find({ contractId: ctx.contractId }).sort({ dueDate: -1, createdAt: -1 }).limit(36).lean(),
    ]);
    const terms = ctx.contract.terms || {};
    return res.json({
      notice: salary.NOTICE, agreedPrice: terms.agreedPrice || 0, unit: terms.unit || "month",
      schedule, next, payments: payments.map((p) => ser.payment(p, ctx)),
    });
  } catch (err) {
    return a.serverError(res, err, "salaire");
  }
});

router.put("/:offerId/salary/schedule", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    if (ctx.role !== "family") return a.forbid(res, a.FAMILY_ONLY);
    const r = v.readSalarySchedule(req.body);
    if (r.errors) return a.bad(res, r.errors);
    await view.ensureCalendar(ctx);
    await MissionCalendar.updateOne({ contractId: ctx.contractId }, { $set: { salary: { ...r.value, setAt: new Date() } } });
    await notify(io(req), ctx.providerId, {
      title: "Échéance du salaire", category: "salary", offerId: ctx.offerId,
      message: `${a.nameOf(ctx)} a noté l'échéance du salaire : ${scheduleLabel(r.value)}.`,
    });
    emitUpdate(io(req), ctx, "salary");
    return res.json({ schedule: { ...r.value, isDefault: false } });
  } catch (err) {
    return a.serverError(res, err, "salaire");
  }
});

router.post("/:offerId/salary/payments", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    if (ctx.role !== "family") return a.forbid(res, a.FAMILY_ONLY);
    const r = v.readSalaryPayment(req.body, ctx.today);
    if (r.errors) return a.bad(res, r.errors);
    const p = r.value;
    if ((ctx.startDate && p.dueDate < ctx.startDate) || t.daysBetween(ctx.today, p.dueDate) > 31) return a.bad(res, { dueDate: "Échéance invalide." });
    const dup = await SalaryPayment.findOne({ contractId: ctx.contractId, dueDate: p.dueDate, status: { $in: ["declared", "received"] } }).lean();
    if (dup) return res.status(409).json({ message: "Ce versement est déjà enregistré." });
    const { schedule } = await salaryState(ctx);
    const doc = await SalaryPayment.create({
      ...p, ...(({ periodFrom, periodTo }) => ({ periodFrom, periodTo }))(salary.periodForDue(schedule, p.dueDate, ctx.startDate, t.lastDayOf(ctx.endedAt))), contractId: ctx.contractId, offerId: ctx.offerId, declaredAt: new Date(), status: "declared",
    });
    const plain = doc.toObject ? doc.toObject() : doc;
    await notify(io(req), ctx.providerId, {
      title: "Salaire versé", category: "salary", offerId: ctx.offerId, ref: plain._id,
      message: `${a.nameOf(ctx)} indique avoir versé le salaire (échéance du ${t.formatDay(p.dueDate)}). Confirmez la réception dans « Ma semaine ».`,
    });
    emitUpdate(io(req), ctx, "salary", { id: String(plain._id) });
    return res.status(201).json({ payment: ser.payment(plain, ctx) });
  } catch (err) {
    if (err?.code === 11000) return res.status(409).json({ message: "Ce versement est déjà enregistré." });
    return a.serverError(res, err, "versement");
  }
});

async function providerAnswer(req, res, kind) {
  const ctx = await a.loadMission(req, res);
  if (!ctx) return undefined;
  if (ctx.role !== "provider") return a.forbid(res, a.PROVIDER_ONLY);
  let message = "";
  if (kind === "dispute") {
    const errors = {};
    message = v.clean(typeof req.body?.message === "string" ? req.body.message : "");
    if (message.length > 300) errors.message = "Message : 300 caractères maximum.";
    if (Object.keys(errors).length) return a.bad(res, errors);
  }
  const p = await SalaryPayment.findOne({ _id: req.params.id, contractId: ctx.contractId }).lean();
  if (!p) return res.status(404).json({ message: "Versement introuvable" });
  if (p.status !== "declared") return res.status(409).json({ message: "Ce versement a déjà reçu une réponse." });
  const now = new Date();
  const set = kind === "confirm"
    ? { status: "received", receivedAt: now, receiptNumber: `REC-${p.dueDate.slice(0, 7)}-${crypto.randomBytes(3).toString("hex").toUpperCase()}` }
    : { status: "disputed", disputedAt: now, disputeMessage: message, active: false };
  const saved = await SalaryPayment.findOneAndUpdate({ _id: p._id, status: "declared" }, { $set: set }, { new: true }).lean();
  if (!saved) return res.status(409).json({ message: "Ce versement a déjà reçu une réponse." });
  await notify(io(req), ctx.familyId, kind === "confirm"
    ? { title: "Salaire reçu", category: "salary", offerId: ctx.offerId, ref: p._id, message: `${a.nameOf(ctx)} confirme avoir reçu le salaire (échéance du ${t.formatDay(p.dueDate)}). Le reçu est dans « Ma semaine ».` }
    : {
      title: "Salaire non reçu", category: "salary", offerId: ctx.offerId, ref: p._id, priority: "high",
      message: `${a.nameOf(ctx)} indique ne pas avoir reçu le salaire (échéance du ${t.formatDay(p.dueDate)}). Échangez ensemble ; si besoin, contactez le support ISD depuis « Aide ».`,
    });
  emitUpdate(io(req), ctx, "salary", { id: String(p._id) });
  const out = { payment: ser.payment(saved, ctx) };
  if (kind === "dispute") out.support = { route: "/api/support" };
  return res.json(out);
}
router.post("/:offerId/salary/payments/:id/confirm", auth, restricted, a.limits.write, (req, res) => providerAnswer(req, res, "confirm").catch((err) => a.serverError(res, err, "versement")));
router.post("/:offerId/salary/payments/:id/dispute", auth, restricted, a.limits.write, (req, res) => providerAnswer(req, res, "dispute").catch((err) => a.serverError(res, err, "versement")));

// ---------- Suivi scolaire (répétiteur) ----------
const NOT_TUTOR = "Le suivi scolaire concerne les missions de répétiteur.";
async function tutorMission(req, res) {
  const ctx = await a.loadMission(req, res);
  if (!ctx) return null;
  if (ctx.serviceType !== "tutor") { res.status(409).json({ message: NOT_TUTOR }); return null; }
  return ctx;
}

router.get("/:offerId/school", auth, a.limits.read, async (req, res) => {
  try {
    const ctx = await tutorMission(req, res);
    if (!ctx) return undefined;
    const [cal, entries, reports] = await Promise.all([
      view.calendarOf(ctx),
      SchoolEntry.find({ contractId: ctx.contractId }).sort({ date: -1, createdAt: -1 }).limit(100).lean(),
      SchoolReport.find({ contractId: ctx.contractId }).sort({ month: -1 }).limit(12).lean(),
    ]);
    return res.json({
      subjects: (cal?.subjects || []).map((s) => ({ name: s.name, objectives: s.objectives || "" })),
      subjectsUpdatedBy: cal?.subjectsUpdatedBy || null, subjectsUpdatedAt: cal?.subjectsUpdatedAt || null,
      entries: entries.map(ser.schoolEntry), reports: reports.map(ser.schoolReport), calendar: schoolCalendar.current(),
    });
  } catch (err) {
    return a.serverError(res, err, "suivi scolaire");
  }
});

router.put("/:offerId/school/subjects", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const ctx = await tutorMission(req, res);
    if (!ctx) return undefined;
    const r = v.readSubjects(req.body);
    if (r.errors) return a.bad(res, r.errors);
    await view.ensureCalendar(ctx);
    const updatedAt = new Date();
    await MissionCalendar.updateOne({ contractId: ctx.contractId }, { $set: { subjects: r.value, subjectsUpdatedBy: ctx.role, subjectsUpdatedAt: updatedAt } });
    await notify(io(req), ctx.otherId, {
      title: "Matières mises à jour", category: "school", offerId: ctx.offerId,
      message: `${a.nameOf(ctx)} a mis à jour les matières suivies.`,
    });
    emitUpdate(io(req), ctx, "school");
    return res.json({ subjects: r.value, updatedBy: ctx.role, updatedAt });
  } catch (err) {
    return a.serverError(res, err, "suivi scolaire");
  }
});

router.post("/:offerId/school/entries", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const ctx = await tutorMission(req, res);
    if (!ctx) return undefined;
    const r = v.readSchoolEntry(req.body, ctx.role, ctx.today);
    if (r.forbidden) return a.forbid(res, r.forbidden);
    if (r.errors) return a.bad(res, r.errors);
    if (ctx.startDate && r.value.date < ctx.startDate) return a.bad(res, { date: "Date avant le début de la mission." });
    const doc = await SchoolEntry.create({ ...r.value, contractId: ctx.contractId, offerId: ctx.offerId, by: ctx.role });
    const plain = doc.toObject ? doc.toObject() : doc;
    emitUpdate(io(req), ctx, "school", { id: String(plain._id) });
    return res.status(201).json({ entry: ser.schoolEntry(plain) });
  } catch (err) {
    return a.serverError(res, err, "suivi scolaire");
  }
});

router.delete("/:offerId/school/entries/:id", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const ctx = await tutorMission(req, res);
    if (!ctx) return undefined;
    const e = await SchoolEntry.findOne({ _id: req.params.id, contractId: ctx.contractId }).lean();
    if (!e) return res.status(404).json({ message: "Saisie introuvable" });
    if (e.by !== ctx.role) return a.forbid(res, "Seul l'auteur peut supprimer cette saisie.");
    if (ctx.now - new Date(e.createdAt) > 7 * t.DAY_MS) return res.status(409).json({ message: "Suppression possible pendant 7 jours." });
    await SchoolEntry.deleteOne({ _id: e._id });
    emitUpdate(io(req), ctx, "school", { id: String(e._id) });
    return res.json({ deleted: true });
  } catch (err) {
    return a.serverError(res, err, "suivi scolaire");
  }
});

// ---------- Totaux neutres (seule lecture ouverte après la fin) ----------
router.get("/:offerId/totals", auth, a.limits.read, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res, { allowEnded: true });
    if (!ctx) return undefined;
    const [days, tasksDone, sessions] = await Promise.all([
      CheckIn.distinct("date", { contractId: ctx.contractId }),
      TaskOccurrence.countDocuments({ contractId: ctx.contractId, status: "terminee" }),
      CheckIn.countDocuments({ contractId: ctx.contractId }),
    ]);
    return res.json({ state: ctx.state, locked: ctx.state === "ended", totals: { daysCheckedIn: days.length, tasksDone, sessions } });
  } catch (err) {
    return a.serverError(res, err, "totaux");
  }
});

module.exports = router;
