// Planificateur interne du calendrier de mission (fuseau Africa/Abidjan) : récapitulatif du matin,
// rappels de tâches, tâche en retard, créneau non pointé, résumé du jour à remplir, échéance du
// salaire (J-2 et J), bilan scolaire mensuel, purge des fiches enfant 30 jours après la fin,
// annonce du verrouillage quand un préavis arrive à son terme.
// - Idempotent : chaque rappel a une clé unique (ReminderLog) ; jamais deux fois le même.
// - Multi-instance : un verrou en base (SchedulerLock) ; une seule instance travaille à la fois.
// - Jamais pendant les tests (start ne fait rien si NODE_ENV=test) ; tick() s'appelle directement.
const os = require("os");
const crypto = require("crypto");
const mongoose = require("mongoose");
const Contract = require("../../models/Contract");
const SchedulerLock = require("../../models/SchedulerLock");
const ReminderLog = require("../../models/ReminderLog");
const ChildSheet = require("../../models/ChildSheet");
const DailyLog = require("../../models/DailyLog");
const CheckIn = require("../../models/CheckIn");
const SalaryPayment = require("../../models/SalaryPayment");
const SchoolEntry = require("../../models/SchoolEntry");
const SchoolReport = require("../../models/SchoolReport");
const MissionCalendar = require("../../models/MissionCalendar");
const { stateOf } = require("../engagement");
const { contextOf, nameOf } = require("./access");
const t = require("./time");
const occ = require("./occurrences");
const view = require("./view");
const salary = require("./salary");
const school = require("./school");
const { notify, prefsOf, inQuietHours } = require("./notify");

const OWNER = `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString("hex")}`;
const LOCK = "calendar";
const LOCK_TTL_MS = 55 * 1000;
const INTERVAL_MS = 60 * 1000;
const WINDOW_MS = 2 * 60 * 60 * 1000; // un rappel manqué de plus de 2 h n'est plus envoyé
const CHILD_RETENTION_DAYS = 30;
const MORNING_MIN = 6 * 60 + 30;
const SALARY_MIN = 8 * 60;
const REPORT_MIN = 8 * 60;
const REMINDER_OFFSET = { at: 0, 15: 15, 60: 60 };
const hm = (time) => time.replace(":", " h ");
const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;
const fcfa = (n) => `${Number(n).toLocaleString("fr-FR")} FCFA`;

async function acquire(now = new Date()) {
  try {
    const doc = await SchedulerLock.findOneAndUpdate(
      { _id: LOCK, $or: [{ until: { $lte: now } }, { owner: OWNER }] },
      { $set: { owner: OWNER, until: new Date(now.getTime() + LOCK_TTL_MS) } },
      { upsert: true, new: true },
    ).lean();
    return doc?.owner === OWNER;
  } catch (err) {
    if (err?.code === 11000) return false; // une autre instance détient le verrou
    throw err;
  }
}
const release = () => SchedulerLock.updateOne({ _id: LOCK, owner: OWNER }, { $set: { until: new Date(0) } }).catch(() => {});

// Marque une clé ; false si déjà envoyée (par cette instance ou une autre).
async function once(key) {
  try {
    await ReminderLog.create({ key });
    return true;
  } catch (err) {
    if (err?.code === 11000) return false;
    throw err;
  }
}

// Rappel planifié : pas pendant les heures calmes ni pour une catégorie coupée ; une seule fois.
async function remind(io, key, userId, payload, now, stats) {
  const prefs = await prefsOf(userId);
  if (prefs.muted.includes(payload.category)) return false;
  if (inQuietHours(prefs, t.local(now).minutes)) return false;
  if (!(await once(key))) return false;
  const sent = await notify(io, userId, { ...payload, now });
  if (sent) stats.sent += 1;
  return sent;
}
const inWindow = (now, at) => now >= at && now - at < WINDOW_MS;

// Alerte « en retard » : à l'échéance d'une tâche à heure fixe ; pour une tâche « dans la
// journée », 30 min après la fin du dernier créneau du jour, ou à 20:00 sans créneau.
const ALL_DAY_LATE = "20:00";
function lateAlertAt(o, slotsToday, today) {
  if (o.time) return new Date(o.dueAt);
  if (!slotsToday.length) return t.instant(today, ALL_DAY_LATE);
  const end = Math.max(...slotsToday.map((s) => t.toMin(s.end)));
  return new Date(t.instant(today, t.fromMin(end)).getTime() + 30 * t.MIN_MS);
}

async function missionJobs(io, ctx, now, stats, morning) {
  const L = t.local(now);
  const today = L.date;
  const data = await view.loadWindow(ctx, today, t.addDays(today, 2));
  // Aucune alerte surprise : les rappels liés aux créneaux n'existent qu'une fois le planning
  // confirmé par les deux parties ; ceux du salaire qu'une fois l'échéance fixée par la famille.
  const planConfirmed = (data.calendar?.versions || []).length > 0;
  const slotsToday = planConfirmed ? data.slots.filter((s) => s.date === today && s.status === "planned") : [];
  const tasksToday = data.taskOccs.filter((o) => o.date === today);
  const who = nameOf(ctx, "provider");

  // Récapitulatif du matin (regroupé par utilisateur, envoyé après la boucle).
  for (const [userId] of [[ctx.familyId], [ctx.providerId]]) {
    const m = morning.get(userId) || { slots: [], tasks: 0 };
    m.slots.push(...slotsToday.map((s) => `${hm(s.start)}–${hm(s.end)}`));
    m.tasks += tasksToday.length;
    morning.set(userId, m);
  }

  // Tâches : rappel à l'heure / 15 min / 1 h avant, puis « en retard » (prestataire).
  for (const o of tasksToday) {
    if (o.status === "terminee") continue;
    if (o.time && o.reminder !== "none") {
      const at = new Date(t.instant(today, o.time).getTime() - REMINDER_OFFSET[o.reminder] * t.MIN_MS);
      if (inWindow(now, at)) {
        await remind(io, `task:${o.taskId}:${today}:remind`, ctx.providerId, {
          title: `Rappel : ${o.title}`, category: "tasks", offerId: ctx.offerId, ref: o.taskId,
          message: o.reminder === "at" ? `C'est l'heure : ${o.title}.` : `À ${hm(o.time)} : ${o.title}.`,
        }, now, stats);
      }
    }
    if (inWindow(now, lateAlertAt(o, slotsToday, today))) {
      await remind(io, `task:${o.taskId}:${today}:late`, ctx.providerId, {
        title: "Tâche en retard", category: "tasks", offerId: ctx.offerId, ref: o.taskId,
        message: `« ${o.title} » n'est pas encore terminée. Mettez à jour son statut quand c'est fait.`,
      }, now, stats);
    }
  }

  // Début de créneau non pointé (+15 min) : simple information à la famille.
  for (const s of slotsToday) {
    if (s.status !== "planned" || s.checkIn) continue;
    const at = new Date(t.instant(today, s.start).getTime() + occ.MISSED_AFTER_MIN * t.MIN_MS);
    if (inWindow(now, at)) {
      await remind(io, `noshow:${ctx.contractId}:${today}:${s.start}`, ctx.familyId, {
        title: "Créneau non pointé", category: "checkin", offerId: ctx.offerId, ref: today,
        message: `${who} n'a pas encore pointé son arrivée pour le créneau de ${hm(s.start)}. C'est peut-être un simple oubli.`,
      }, now, stats);
    }
  }

  // Résumé du jour non rempli : 30 min après la fin du dernier créneau pointé, une fois.
  const worked = slotsToday.filter((s) => s.checkIn);
  if (worked.length) {
    const last = worked.reduce((x, y) => (t.toMin(y.end) > t.toMin(x.end) ? y : x));
    const at = new Date(t.instant(today, last.end).getTime() + 30 * t.MIN_MS);
    if (inWindow(now, at) && !(await DailyLog.findOne({ contractId: ctx.contractId, date: today }).select("_id").lean())) {
      await remind(io, `log:${ctx.contractId}:${today}`, ctx.providerId, {
        title: "Résumé du jour à remplir", category: "daily_log", offerId: ctx.offerId, ref: today,
        message: "Prenez 30 secondes pour raconter la journée à la famille.",
      }, now, stats);
    }
  }

  // Échéance du salaire : J-2 et J, à partir de 8:00 (famille).
  if (L.minutes >= SALARY_MIN && data.calendar?.salary?.setAt) {
    for (const due of data.salaryDue.map((d) => d.date)) {
      const j = due === today ? "j" : due === t.addDays(today, 2) && data.schedule.frequency !== "session" ? "j2" : null;
      if (!j) continue;
      const paid = await SalaryPayment.findOne({ contractId: ctx.contractId, dueDate: due, status: { $in: ["declared", "received"] } }).select("_id").lean();
      if (paid) continue;
      const period = salary.periodOf(data.schedule, due);
      const checkIns = await CheckIn.find({ contractId: ctx.contractId, date: { $gte: period.periodFrom, $lte: period.periodTo } }).lean();
      const terms = ctx.contract.terms || {};
      const est = salary.estimate({ unit: terms.unit || "month", agreedPrice: terms.agreedPrice, frequency: data.schedule.frequency, checkIns });
      const amount = est.amount ? ` Estimation : ${fcfa(est.amount)}, à vérifier ensemble.` : "";
      await remind(io, `salary:${ctx.contractId}:${due}:${j}`, ctx.familyId, {
        title: j === "j" ? "Salaire à verser aujourd'hui" : "Salaire à verser dans 2 jours", category: "salary", offerId: ctx.offerId, ref: due,
        message: `Échéance du salaire de ${who} le ${t.formatDay(due)}.${amount} ISD n'intervient pas dans ce paiement.`,
      }, now, stats);
    }
  }

  // Bilan scolaire mensuel : le 1er du mois à partir de 8:00, pour le mois précédent.
  if (ctx.serviceType === "tutor" && today.endsWith("-01") && L.minutes >= REPORT_MIN) {
    const month = t.monthOf(t.addDays(today, -1));
    const [entries, cal] = await Promise.all([
      SchoolEntry.find({ contractId: ctx.contractId, date: { $gte: `${month}-01`, $lte: `${month}-31` } }).lean(),
      MissionCalendar.findOne({ contractId: ctx.contractId }).select("subjects").lean(),
    ]);
    if (entries.length) {
      const report = school.buildReport({ month, entries, subjects: cal?.subjects || [] });
      let created = false;
      try {
        await SchoolReport.create({ ...report, contractId: ctx.contractId, offerId: ctx.offerId });
        created = true;
      } catch (err) {
        if (err?.code !== 11000) throw err;
      }
      if (created) {
        const msg = `${plural(report.sessions, "séance", "séances")} en ${new Date(`${month}-15T12:00:00Z`).toLocaleDateString("fr-FR", { month: "long", timeZone: "UTC" })}. ${report.priorities[0]}`;
        for (const userId of [ctx.familyId, ctx.providerId]) {
          if (await notify(io, userId, { title: "Bilan du mois", category: "school", offerId: ctx.offerId, ref: month, message: msg, now })) stats.sent += 1;
        }
      }
    }
  }
}

// Fiches enfant : supprimées 30 jours après la fin effective (ou si la mission a disparu).
async function purgeChildSheets(now = new Date()) {
  const sheets = await ChildSheet.find({}).select("_id contractId").lean();
  let purged = 0;
  for (const s of sheets) {
    const c = await Contract.findById(s.contractId).select("endedAt").lean();
    const expired = !c || (c.endedAt && new Date(c.endedAt).getTime() + CHILD_RETENTION_DAYS * t.DAY_MS <= now.getTime());
    if (expired) {
      const r = await ChildSheet.deleteOne({ _id: s._id });
      purged += r?.deletedCount || 0;
    }
  }
  return purged;
}

let lastPurge = 0;
async function tick(io, now = new Date(), { force = false } = {}) {
  const stats = { ran: false, sent: 0, locked: 0, purged: 0 };
  if (!force && mongoose.connection.readyState !== 1) return stats;
  if (!(await acquire(now))) return stats;
  stats.ran = true;
  try {
    const since = new Date(now.getTime() - 2 * t.DAY_MS);
    const contracts = await Contract.find({
      "acceptedAt.family": { $ne: null }, "acceptedAt.provider": { $ne: null },
      $or: [{ endedAt: null }, { endedAt: { $gt: since } }],
    }).lean();
    const morning = new Map();
    for (const contract of contracts) {
      const state = stateOf(contract, now);
      if (state === "ended") {
        // Fin de préavis atteinte sans action : les parties quittent le calendrier en temps réel.
        if (await once(`locked:${contract._id}`)) {
          for (const id of [contract.family, contract.provider]) io?.to(`user:${String(id)}`).emit("mission:locked", { offerId: String(contract.offerId) });
          stats.locked += 1;
        }
        continue;
      }
      if (state !== "active" && state !== "ending") continue;
      try {
        await missionJobs(io, contextOf({ invoice: null, contract, role: "family", state, now }), now, stats, morning);
      } catch (err) {
        console.error("planificateur calendrier (mission) :", err?.name || "erreur", err?.message || "");
      }
    }
    const L = t.local(now);
    if (L.minutes >= MORNING_MIN && L.minutes < 10 * 60) {
      for (const [userId, m] of morning) {
        if (!m.slots.length && !m.tasks) continue;
        const parts = [];
        if (m.slots.length) parts.push(`${plural(m.slots.length, "créneau", "créneaux")} (${m.slots.join(", ")})`);
        if (m.tasks) parts.push(plural(m.tasks, "tâche", "tâches"));
        await remind(io, `morning:${userId}:${L.date}`, userId, { title: "Aujourd'hui", category: "morning", offerId: null, message: `Aujourd'hui : ${parts.join(", ")}.` }, now, stats);
      }
    }
    if (force || now.getTime() - lastPurge > 60 * 60 * 1000) {
      stats.purged = await purgeChildSheets(now);
      lastPurge = now.getTime();
    }
  } finally {
    await release();
  }
  return stats;
}

let timer = null;
function start(io, { intervalMs = INTERVAL_MS } = {}) {
  // Jamais en test (NODE_ENV=test ou lanceur node --test), ni si coupé sur cette instance.
  if (process.env.NODE_ENV === "test" || process.env.NODE_TEST_CONTEXT || process.env.CALENDAR_SCHEDULER === "0" || timer) return null;
  const run = () => tick(io).catch((err) => console.error("planificateur calendrier :", err?.name || "erreur", err?.message || ""));
  setTimeout(run, 10 * 1000).unref();
  timer = setInterval(run, intervalMs);
  timer.unref();
  return timer;
}
function stop() { if (timer) clearInterval(timer); timer = null; }

module.exports = { start, stop, tick, lateAlertAt, acquire, release, once, purgeChildSheets, OWNER, CHILD_RETENTION_DAYS };
