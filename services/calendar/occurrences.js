// Occurrences calculées (jamais stockées à l'infini) sur une fenêtre demandée : créneaux du
// planning, exceptions, absences, pointages ; occurrences de tâches et leurs statuts. Fonctions pures.
const t = require("./time");

const idOf = (v) => (v ? String(v._id || v) : null);
const MISSED_AFTER_MIN = 15;

// Version confirmée du planning en vigueur à une date (la plus récente si plusieurs).
function versionFor(versions, date) {
  let v = null;
  for (const x of versions || []) {
    if (x.effectiveFrom > date) continue;
    if (!v || x.effectiveFrom > v.effectiveFrom || (x.effectiveFrom === v.effectiveFrom && new Date(x.confirmedAt) > new Date(v.confirmedAt))) v = x;
  }
  return v;
}

// Créneaux type d'une date : version confirmée, sinon la proposition en attente (« à confirmer »).
function baseSlots(cal, date) {
  const v = versionFor(cal?.versions, date);
  if (v) return { slots: v.slots || [], toConfirm: false };
  const p = cal?.pending;
  if (p && p.effectiveFrom <= date) return { slots: p.slots || [], toConfirm: true };
  return { slots: [], toConfirm: false };
}

// Absence qui vide une date : absence ou jour off déclarés, congé accepté.
function absenceOn(absences, date) {
  return (absences || []).find((a) => a.from <= date && a.to >= date
    && (((a.kind === "absence" || a.kind === "day_off") && a.status === "declared") || (a.kind === "leave" && a.status === "accepted")));
}
const ABSENCE_STATUS = { absence: "absent", day_off: "day_off", leave: "leave" };

function inBounds(date, start, { startDate, endedAt }) {
  if (startDate && date < startDate) return false;
  if (endedAt && t.instant(date, start) >= new Date(endedAt)) return false;
  return true;
}

function computeSlots({ cal, exceptions = [], absences = [], checkIns = [], from, to, now = new Date(), startDate = null, endedAt = null }) {
  const out = [];
  const make = (date, start, end, subjects, status, source, exceptionId = null) => ({
    key: `${date}T${start}`, date, start, end, subjects: subjects || [], status, source,
    exceptionId, absenceId: null, pendingExceptionId: null, checkIn: null, missed: false,
  });
  for (const date of t.eachDay(from, to)) {
    const base = baseSlots(cal, date);
    const wd = t.isoWeekday(date);
    for (const s of base.slots) {
      if (s.days.includes(wd)) out.push(make(date, s.start, s.end, s.subjects, base.toConfirm ? "to_confirm" : "planned", "plan"));
    }
  }
  const confirmed = exceptions.filter((e) => e.status === "confirmed");
  for (const e of confirmed) {
    if (e.kind === "extra" && e.date >= from && e.date <= to) out.push(make(e.date, e.start, e.end, [], "planned", "extra", idOf(e)));
    if (e.kind === "move" && e.toDate >= from && e.toDate <= to) out.push(make(e.toDate, e.toStart, e.toEnd, [], "planned", "moved", idOf(e)));
  }
  for (const occ of out) {
    const ex = confirmed.find((e) => (e.kind === "cancel" || e.kind === "move") && e.date === occ.date && e.start === occ.start && idOf(e) !== occ.exceptionId);
    if (ex) { occ.status = ex.kind === "cancel" ? "cancelled" : "moved"; occ.exceptionId = idOf(ex); }
    const pending = exceptions.find((e) => e.status === "proposed" && (e.kind === "move" || e.kind === "cancel") && e.date === occ.date && e.start === occ.start);
    if (pending) occ.pendingExceptionId = idOf(pending);
    if (occ.status === "planned" || occ.status === "to_confirm") {
      const a = absenceOn(absences, occ.date);
      if (a) { occ.status = ABSENCE_STATUS[a.kind]; occ.absenceId = idOf(a); }
    }
  }
  const byKey = new Map((checkIns || []).map((c) => [`${c.date}T${c.slotStart}`, c]));
  const result = [];
  for (const occ of out) {
    if (!inBounds(occ.date, occ.start, { startDate, endedAt })) continue;
    const c = byKey.get(occ.key);
    if (c) {
      occ.checkIn = {
        _id: idOf(c), arrivedAt: c.arrivedAt, leftAt: c.leftAt || null, corrected: (c.corrections || []).length > 0,
        original: { arrivedAt: c.serverArrivedAt || c.arrivedAt, leftAt: c.serverLeftAt || null },
      };
    }
    occ.missed = occ.status === "planned" && !c && now.getTime() > t.instant(occ.date, occ.start).getTime() + MISSED_AFTER_MIN * t.MIN_MS;
    result.push(occ);
  }
  return result.sort((a, b) => (a.date === b.date ? t.toMin(a.start) - t.toMin(b.start) : a.date < b.date ? -1 : 1));
}

// Créneau prévu d'une date à une heure donnée (planning ou exception), ou null.
const findSlot = (slots, date, start) => slots.find((s) => s.date === date && s.start === start) || null;
const isWorking = (s) => s.status === "planned" || s.status === "to_confirm";
const workDates = (slots) => new Set(slots.filter(isWorking).map((s) => s.date));
const overlaps = (slots, date, start, end, ignoreKey = null) => slots.some((s) => s.date === date && s.key !== ignoreKey
  && s.status !== "cancelled" && s.status !== "moved" && t.toMin(start) < t.toMin(s.end) && t.toMin(s.start) < t.toMin(end));

// ---------- Tâches ----------
function taskDates(task, from, to, works) {
  const r = task.repeat || { kind: "none" };
  const stop = task.stoppedFrom ? t.addDays(task.stoppedFrom, -1) : null;
  if (r.kind === "none") {
    const ok = task.date >= from && task.date <= to && (!stop || task.date <= stop);
    return ok ? [task.date] : [];
  }
  let start = from > task.date ? from : task.date;
  let end = to;
  if (r.until && r.until < end) end = r.until;
  if (stop && stop < end) end = stop;
  const out = [];
  if (start > end) return out;
  const wd0 = t.isoWeekday(task.date);
  for (const d of t.eachDay(start, end)) {
    const wd = t.isoWeekday(d);
    if ((r.kind === "days" && r.days.includes(wd)) || (r.kind === "weekly" && wd === wd0) || (r.kind === "workdays" && works.has(d))) out.push(d);
  }
  return out;
}

function dueAt(task, date) {
  if (!task.time) return t.instant(date, "23:59");
  return new Date(t.instant(date, task.time).getTime() + (task.durationMin || 0) * t.MIN_MS);
}

function computeTaskOccurrences({ tasks = [], statuses = [], from, to, works = new Set(), now = new Date(), endedAt = null }) {
  const byKey = new Map(statuses.map((s) => [`${idOf(s.taskId)}:${s.date}`, s]));
  const out = [];
  for (const task of tasks) {
    for (const date of taskDates(task, from, to, works)) {
      if (endedAt && t.instant(date, task.time || "00:00") >= new Date(endedAt)) continue;
      const s = byKey.get(`${idOf(task._id)}:${date}`);
      const due = dueAt(task, date);
      const status = s?.status || "non_demarree";
      out.push({
        taskId: idOf(task._id), date, time: task.time || null, durationMin: task.durationMin || null, title: task.title, details: task.details || "",
        icon: task.icon, priority: task.priority, reminder: task.reminder, status, note: s?.note || "",
        late: status !== "terminee" && now > due, dueAt: due, updatedAt: s?.updatedAt || null, history: s?.history || [],
      });
    }
  }
  return out.sort((a, b) => (a.date === b.date ? (a.time || "99").localeCompare(b.time || "99") : a.date < b.date ? -1 : 1));
}

// La tâche a-t-elle une occurrence à cette date ?
const taskOccursOn = (task, date, works) => taskDates(task, date, date, works).length === 1;
// Tâche encore modifiable : au moins une occurrence possible aujourd'hui ou plus tard.
function taskHasFuture(task, today) {
  if (task.stoppedFrom && task.stoppedFrom <= today) return false;
  if ((task.repeat?.kind || "none") === "none") return task.date >= today;
  return !task.repeat.until || task.repeat.until >= today;
}

module.exports = {
  versionFor, baseSlots, absenceOn, computeSlots, findSlot, isWorking, workDates, overlaps,
  taskDates, dueAt, computeTaskOccurrences, taskOccursOn, taskHasFuture, MISSED_AFTER_MIN,
};
