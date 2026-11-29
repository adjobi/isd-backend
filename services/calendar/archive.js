// Archives du calendrier d'une mission pour l'équipe ISD (vue contrat admin journalisée).
// La fiche enfant (données de santé de mineurs) n'y figure JAMAIS : ce module ne charge pas ChildSheet ;
// des résumés du jour, seul le nombre est donné.
const mongoose = require("mongoose");
const MissionCalendar = require("../../models/MissionCalendar");
const MissionTask = require("../../models/MissionTask");
const TaskOccurrence = require("../../models/TaskOccurrence");
const CheckIn = require("../../models/CheckIn");
const DailyLog = require("../../models/DailyLog");
const Absence = require("../../models/Absence");
const SalaryPayment = require("../../models/SalaryPayment");
const SchoolEntry = require("../../models/SchoolEntry");
const SchoolReport = require("../../models/SchoolReport");
const PlanException = require("../../models/PlanException");
const ser = require("./serialize");
const t = require("./time");

const LIMIT = 200;

async function calendarArchive(contract) {
  if (!contract?._id || mongoose.connection.readyState !== 1) return null;
  try {
    const contractId = contract._id;
    const [cal, exceptions, tasks, statuses, checkIns, logs, absences, payments, entries, reports] = await Promise.all([
      MissionCalendar.findOne({ contractId }).lean(),
      PlanException.find({ contractId }).sort({ date: -1 }).limit(LIMIT).lean(),
      MissionTask.find({ contractId }).sort({ createdAt: -1 }).limit(LIMIT).lean(),
      TaskOccurrence.find({ contractId }).sort({ date: -1 }).limit(LIMIT).lean(),
      CheckIn.find({ contractId }).sort({ date: -1 }).limit(LIMIT).lean(),
      DailyLog.countDocuments({ contractId }),
      Absence.find({ contractId }).sort({ from: -1 }).limit(LIMIT).lean(),
      SalaryPayment.find({ contractId }).sort({ dueDate: -1 }).limit(LIMIT).lean(),
      SchoolEntry.find({ contractId }).sort({ date: -1 }).limit(LIMIT).lean(),
      SchoolReport.find({ contractId }).sort({ month: -1 }).limit(24).lean(),
    ]);
    const ctx = { contract };
    return {
      plan: ser.plan(cal, t.today()), exceptions: exceptions.map(ser.exception),
      tasks: tasks.map(ser.task), taskStatuses: statuses.map(ser.occurrenceStatus),
      checkIns: checkIns.map(ser.checkIn),
      // Résumés du jour (données sur des mineurs) : uniquement leur nombre, jamais le contenu.
      logs: { count: logs }, absences: absences.map(ser.absence),
      salary: cal?.salary || null, salaryPayments: payments.map((p) => ser.payment(p, ctx)),
      school: { subjects: cal?.subjects || [], entries: entries.map(ser.schoolEntry), reports: reports.map(ser.schoolReport) },
    };
  } catch (err) {
    console.error("archives calendrier :", err?.name || "erreur");
    return null;
  }
}

module.exports = { calendarArchive };
