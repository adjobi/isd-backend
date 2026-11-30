// Tâches données par la famille ; statuts tenus par le prestataire ; historique visible des deux côtés.
const express = require("express");
const auth = require("../../middleware/authMiddleware");
const restricted = require("../../middleware/restriction");
const MissionTask = require("../../models/MissionTask");
const TaskOccurrence = require("../../models/TaskOccurrence");
const a = require("../../services/calendar/access");
const v = require("../../services/calendar/validate");
const t = require("../../services/calendar/time");
const occ = require("../../services/calendar/occurrences");
const view = require("../../services/calendar/view");
const ser = require("../../services/calendar/serialize");
const { notify, emitUpdate } = require("../../services/calendar/notify");

const router = a.params(express.Router());
const io = (req) => req.app.get("io");
const STATUS_DAYS_BACK = 7;
// Alertes neutres : jamais le titre, les précisions ni la note d'une tâche (le contenu reste dans le calendrier).
const when = (task) => t.formatDay(task.date);

async function loadTask(ctx, req, res) {
  const task = await MissionTask.findOne({ _id: req.params.taskId, contractId: ctx.contractId }).lean();
  if (!task) res.status(404).json({ message: "Tâche introuvable" });
  return task;
}

router.get("/:offerId/tasks", auth, a.limits.read, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    // ?includeStopped=1 : y compris les tâches supprimées (arrêtées), pour l'historique.
    const filter = { contractId: ctx.contractId };
    if (!["1", "true"].includes(String(req.query.includeStopped || ""))) filter.stoppedFrom = null;
    const tasks = await MissionTask.find(filter).sort({ createdAt: -1 }).limit(200).lean();
    return res.json({ tasks: tasks.map(ser.task) });
  } catch (err) {
    return a.serverError(res, err, "tâches");
  }
});

router.get("/:offerId/tasks/:taskId", auth, a.limits.read, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    const task = await loadTask(ctx, req, res);
    if (!task) return undefined;
    const statuses = await TaskOccurrence.find({ taskId: task._id }).sort({ date: -1 }).limit(60).lean();
    return res.json({ task: ser.task(task), occurrences: statuses.map(ser.occurrenceStatus) });
  } catch (err) {
    return a.serverError(res, err, "tâche");
  }
});

router.post("/:offerId/tasks", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    if (ctx.role !== "family") return a.forbid(res, a.FAMILY_ONLY);
    const r = v.readTask(req.body, ctx.today);
    if (r.errors) return a.bad(res, r.errors);
    if (a.afterEnd(ctx, r.value.date, r.value.time || "00:00")) return res.status(409).json({ message: a.AFTER_END });
    const task = await MissionTask.create({
      ...r.value, contractId: ctx.contractId, offerId: ctx.offerId, history: [{ by: "family", action: "created", at: new Date() }],
    });
    const plain = task.toObject ? task.toObject() : task;
    await notify(io(req), ctx.providerId, {
      title: "Nouvelle tâche", category: "tasks", offerId: ctx.offerId, ref: plain._id,
      message: `${a.nameOf(ctx)} a ajouté une tâche pour ${when(plain)}.`,
    });
    emitUpdate(io(req), ctx, "task", { id: String(plain._id), date: plain.date });
    return res.status(201).json({ task: ser.task(plain) });
  } catch (err) {
    return a.serverError(res, err, "tâche");
  }
});

router.patch("/:offerId/tasks/:taskId", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    if (ctx.role !== "family") return a.forbid(res, a.FAMILY_ONLY);
    const task = await loadTask(ctx, req, res);
    if (!task) return undefined;
    if (!occ.taskHasFuture(task, ctx.today)) return res.status(409).json({ message: "Cette tâche est passée : elle ne peut plus être modifiée." });
    const r = v.readTask(req.body, ctx.today, { partial: true, current: task });
    if (r.errors) return a.bad(res, r.errors);
    const next = { ...task, ...r.value };
    if ((next.repeat?.kind || "none") === "none" && next.date < ctx.today) return a.bad(res, { date: "Date passée : choisissez aujourd'hui ou plus tard." });
    if (next.repeat?.until && next.repeat.until < next.date) return a.bad(res, { repeat: "Fin de la répétition invalide (366 jours maximum)." });
    if (a.afterEnd(ctx, next.date, next.time || "00:00")) return res.status(409).json({ message: a.AFTER_END });
    const fields = Object.keys(r.value);
    const updated = await MissionTask.findOneAndUpdate(
      { _id: task._id, contractId: ctx.contractId, stoppedFrom: task.stoppedFrom ?? null },
      { $set: r.value, $push: { history: { $each: [{ by: "family", action: "updated", at: new Date(), fields }], $slice: -50 } } },
      { new: true },
    ).lean();
    if (!updated) return res.status(409).json({ message: "Cette tâche vient d'être modifiée. Rechargez et réessayez." });
    await notify(io(req), ctx.providerId, {
      title: "Tâche modifiée", category: "tasks", offerId: ctx.offerId, ref: task._id,
      message: `${a.nameOf(ctx)} a modifié une tâche (${when(updated)}).`,
    });
    emitUpdate(io(req), ctx, "task", { id: String(task._id) });
    return res.json({ task: ser.task(updated) });
  } catch (err) {
    return a.serverError(res, err, "tâche");
  }
});

router.delete("/:offerId/tasks/:taskId", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    if (ctx.role !== "family") return a.forbid(res, a.FAMILY_ONLY);
    const task = await loadTask(ctx, req, res);
    if (!task) return undefined;
    if (!occ.taskHasFuture(task, ctx.today)) return res.status(409).json({ message: "Cette tâche est passée : elle ne peut plus être supprimée." });
    // Un statut déjà donné aujourd'hui reste visible : la tâche s'arrête alors à partir de demain.
    const startedToday = await TaskOccurrence.findOne({ taskId: task._id, date: ctx.today }).lean();
    const stoppedFrom = startedToday ? t.addDays(ctx.today, 1) : ctx.today;
    const updated = await MissionTask.findOneAndUpdate(
      { _id: task._id, stoppedFrom: task.stoppedFrom ?? null },
      { $set: { stoppedFrom }, $push: { history: { $each: [{ by: "family", action: "stopped", at: new Date(), fields: [] }], $slice: -50 } } },
      { new: true },
    ).lean();
    if (!updated) return res.status(409).json({ message: "Cette tâche vient d'être modifiée. Rechargez et réessayez." });
    await notify(io(req), ctx.providerId, {
      title: "Tâche supprimée", category: "tasks", offerId: ctx.offerId, ref: task._id,
      message: `${a.nameOf(ctx)} a retiré une tâche.`,
    });
    emitUpdate(io(req), ctx, "task", { id: String(task._id) });
    return res.json({ task: ser.task(updated) });
  } catch (err) {
    return a.serverError(res, err, "tâche");
  }
});

router.put("/:offerId/tasks/:taskId/occurrences/:date", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const { date } = req.params;
    if (!t.isDate(date)) return res.status(400).json({ message: "Date invalide." });
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    if (ctx.role !== "provider") return a.forbid(res, a.PROVIDER_ONLY);
    const r = v.readTaskStatus(req.body);
    if (r.errors) return a.bad(res, r.errors);
    const task = await loadTask(ctx, req, res);
    if (!task) return undefined;
    if (date > ctx.today) return res.status(409).json({ message: "Vous ne pouvez pas mettre à jour une tâche à venir." });
    if (t.daysBetween(date, ctx.today) > STATUS_DAYS_BACK) return res.status(409).json({ message: `Statut modifiable pendant ${STATUS_DAYS_BACK} jours.` });
    const { slots } = await view.loadSlots(ctx, date, date);
    if (!occ.taskOccursOn(task, date, occ.workDates(slots)) || a.afterEnd(ctx, date, task.time || "00:00")) {
      return res.status(409).json({ message: "Pas d'occurrence de cette tâche à cette date." });
    }
    const before = await TaskOccurrence.findOne({ taskId: task._id, date }).lean();
    const noteGiven = req.body && Object.prototype.hasOwnProperty.call(req.body, "note");
    const set = { status: r.value.status, contractId: ctx.contractId };
    if (noteGiven) set.note = r.value.note;
    const changed = (before?.status || "non_demarree") !== r.value.status;
    const update = { $set: set };
    if (changed) update.$push = { history: { $each: [{ status: r.value.status, by: "provider", at: new Date() }], $slice: -50 } };
    const saved = await TaskOccurrence.findOneAndUpdate({ taskId: task._id, date }, update, { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
    // Une seule alerte par occurrence : terminée → en cours → terminée ne prévient pas deux fois.
    const firstDone = changed && r.value.status === "terminee"
      && !!(await TaskOccurrence.findOneAndUpdate({ _id: saved._id, doneNotifiedAt: null }, { $set: { doneNotifiedAt: new Date() } }, { new: true }).lean());
    if (firstDone) {
      await notify(io(req), ctx.familyId, {
        title: "Tâche terminée", category: "tasks", offerId: ctx.offerId, ref: task._id,
        message: `${a.nameOf(ctx)} a terminé une tâche (${t.formatDay(date)}).`,
      });
    }
    emitUpdate(io(req), ctx, "task_status", { id: String(task._id), date });
    const [o] = occ.computeTaskOccurrences({ tasks: [task], statuses: [saved], from: date, to: date, works: occ.workDates(slots), now: ctx.now });
    return res.json({ occurrence: o });
  } catch (err) {
    if (err?.code === 11000) return res.status(409).json({ message: "Statut déjà mis à jour. Rechargez et réessayez." });
    return a.serverError(res, err, "statut de tâche");
  }
});

module.exports = router;
