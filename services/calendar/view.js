// Lecture d'une fenêtre du calendrier d'une mission : charge les données utiles et calcule
// les occurrences (créneaux, tâches), les absences, les échéances de salaire.
const MissionCalendar = require("../../models/MissionCalendar");
const PlanException = require("../../models/PlanException");
const Absence = require("../../models/Absence");
const CheckIn = require("../../models/CheckIn");
const MissionTask = require("../../models/MissionTask");
const TaskOccurrence = require("../../models/TaskOccurrence");
const SalaryPayment = require("../../models/SalaryPayment");
const occ = require("./occurrences");
const salary = require("./salary");

const calendarOf = (ctx) => MissionCalendar.findOne({ contractId: ctx.contractId }).lean();

async function ensureCalendar(ctx) {
  return MissionCalendar.findOneAndUpdate(
    { contractId: ctx.contractId },
    { $setOnInsert: { contractId: ctx.contractId, offerId: ctx.offerId, family: ctx.familyId, provider: ctx.providerId } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean();
}

async function loadSlots(ctx, from, to, { cal } = {}) {
  const [calendar, exceptions, absences, checkIns] = await Promise.all([
    cal !== undefined ? cal : calendarOf(ctx),
    PlanException.find({ contractId: ctx.contractId, $or: [{ date: { $gte: from, $lte: to } }, { toDate: { $gte: from, $lte: to } }] }).lean(),
    Absence.find({ contractId: ctx.contractId, from: { $lte: to }, to: { $gte: from } }).lean(),
    CheckIn.find({ contractId: ctx.contractId, date: { $gte: from, $lte: to } }).lean(),
  ]);
  const slots = occ.computeSlots({
    cal: calendar, exceptions, absences, checkIns, from, to, now: ctx.now, startDate: ctx.startDate, endedAt: ctx.endedAt,
  });
  return { calendar, exceptions, absences, checkIns, slots };
}

async function loadWindow(ctx, from, to) {
  const base = await loadSlots(ctx, from, to);
  const [tasks, statuses] = await Promise.all([
    MissionTask.find({ contractId: ctx.contractId }).lean(),
    TaskOccurrence.find({ contractId: ctx.contractId, date: { $gte: from, $lte: to } }).lean(),
  ]);
  const taskOccs = occ.computeTaskOccurrences({ tasks, statuses, from, to, works: occ.workDates(base.slots), now: ctx.now, endedAt: ctx.endedAt });
  const schedule = salary.scheduleOf(base.calendar, ctx.startDate);
  const sessionDates = base.slots.filter(occ.isWorking).map((s) => s.date);
  const endDate = require("./time").lastDayOf(ctx.endedAt); // dernier jour travaillé
  const dates = salary.dueDatesBetween(schedule, from, to, sessionDates)
    .filter((d) => (!ctx.startDate || d > ctx.startDate) && !(endDate && d > endDate));
  // Solde de fin de mission : dû le dernier jour (même rappel que les autres échéances).
  if (endDate && schedule.frequency !== "session" && endDate >= from && endDate <= to
    && (!ctx.startDate || endDate >= ctx.startDate) && !dates.includes(endDate)) dates.push(endDate);
  const payments = dates.length ? await SalaryPayment.find({ contractId: ctx.contractId, dueDate: { $in: dates } }).select("dueDate status").lean() : [];
  // Statut de chaque échéance : due (à verser), declared, received (réglée : plus « à verser »), disputed.
  const salaryDue = dates.map((date) => {
    const st = salary.dueStatus(payments, date);
    return { date, frequency: schedule.frequency, status: st.status, paymentId: st.paymentId, due: st.status !== "received" };
  });
  return { ...base, tasks, statuses, taskOccs, salaryDue, schedule };
}

module.exports = { calendarOf, ensureCalendar, loadSlots, loadWindow };
