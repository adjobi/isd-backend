// Rappel du salaire : échéances et estimation indicative. ISD n'intervient pas dans ce paiement ;
// rien ici ne touche aux frais ni aux factures ISD (services/pricing.js). Fonctions pures.
const t = require("./time");

const ESTIMATE_LABEL = "Estimation, à vérifier ensemble";
const NOTICE = "ISD n'intervient pas dans ce paiement : ce suivi est un simple aide-mémoire entre vous.";

// Échéance par défaut : mensuelle, le jour du mois du début de mission (28 au plus).
function defaultSchedule(startDate) {
  const day = startDate ? Number(startDate.slice(8, 10)) : 1;
  return { frequency: "monthly", dayOfMonth: Math.min(28, Math.max(1, day)), weekday: null, isDefault: true };
}
const scheduleOf = (cal, startDate) => (cal?.salary?.frequency
  ? { frequency: cal.salary.frequency, dayOfMonth: cal.salary.dayOfMonth ?? null, weekday: cal.salary.weekday ?? null, isDefault: false }
  : defaultSchedule(startDate));

const monthlyDate = (y, m, dom) => `${y}-${String(m).padStart(2, "0")}-${String(Math.min(dom, t.lastDayOfMonth(y, m))).padStart(2, "0")}`;

// Échéances comprises dans [from, to] ; sessionDates : jours de séance (fréquence « par séance »).
function dueDatesBetween(schedule, from, to, sessionDates = []) {
  const out = [];
  if (schedule.frequency === "monthly") {
    let y = Number(from.slice(0, 4));
    let m = Number(from.slice(5, 7));
    for (let i = 0; i < 26; i += 1) {
      const d = monthlyDate(y, m, schedule.dayOfMonth);
      if (d > to) break;
      if (d >= from) out.push(d);
      m += 1; if (m > 12) { m = 1; y += 1; }
    }
  } else if (schedule.frequency === "weekly") {
    for (const d of t.eachDay(from, to)) if (t.isoWeekday(d) === schedule.weekday) out.push(d);
  } else {
    for (const d of [...new Set(sessionDates)].sort()) if (d >= from && d <= to) out.push(d);
  }
  return out;
}

// Période couverte par une échéance.
function periodOf(schedule, due) {
  if (schedule.frequency === "weekly") return { periodFrom: t.addDays(due, -7), periodTo: t.addDays(due, -1) };
  if (schedule.frequency === "session") return { periodFrom: due, periodTo: due };
  let y = Number(due.slice(0, 4));
  let m = Number(due.slice(5, 7)) - 1;
  if (m < 1) { m = 12; y -= 1; }
  return { periodFrom: monthlyDate(y, m, schedule.dayOfMonth), periodTo: t.addDays(due, -1) };
}

// Période d'une échéance bornée au début de la mission : le premier salaire ne commence pas avant.
// fullFrom = début naturel de la période (sert au prorata d'un premier mois partiel).
function periodFor(schedule, due, startDate = null) {
  const p = periodOf(schedule, due);
  const periodFrom = startDate && startDate > p.periodFrom ? startDate : p.periodFrom;
  return { periodFrom, periodTo: p.periodTo, fullFrom: p.periodFrom, partial: periodFrom !== p.periodFrom };
}

// Dernière échéance d'une mission terminée : le solde est dû le dernier jour travaillé (endDate,
// time.lastDayOf).
// isFinalDue : endDate est une échéance « de fin » (pas une échéance habituelle) ; fréquence
// « par séance » : chaque séance est déjà réglée, pas de solde.
const isFinalDue = (schedule, due, endDate) => !!endDate && due === endDate && schedule.frequency !== "session";

// Période couverte par une échéance, fin de mission comprise :
// - échéance habituelle : periodFor ;
// - solde de fin : depuis le début de la période en cours (ou le début de la mission) jusqu'au
//   dernier jour INCLUS ; fullFrom / fullTo = la période habituelle qui le contient (base du
//   prorata). Si la fin tombe un jour d'échéance habituelle, cette échéance couvre aussi ce jour.
function periodForDue(schedule, due, startDate = null, endDate = null) {
  if (!isFinalDue(schedule, due, endDate)) return periodFor(schedule, due, startDate);
  const regular = dueDatesBetween(schedule, due, due).length > 0;
  const nextRegular = dueDatesBetween(schedule, t.addDays(due, 1), t.addDays(due, 62))[0];
  const natural = regular ? periodOf(schedule, due) : periodOf(schedule, nextRegular);
  const periodFrom = startDate && startDate > natural.periodFrom ? startDate : natural.periodFrom;
  return { periodFrom, periodTo: due, fullFrom: natural.periodFrom, fullTo: natural.periodTo, partial: true, final: true };
}

// Statut d'une échéance selon les versements enregistrés : due, declared, received, disputed.
function dueStatus(payments, dueDate) {
  const list = payments.filter((p) => p.dueDate === dueDate);
  const active = list.find((p) => p.status === "received") || list.find((p) => p.status === "declared");
  const p = active || list.find((p) => p.status === "disputed") || null;
  return { status: p ? p.status : "due", paymentId: p ? String(p._id) : null };
}

// Prochaine échéance à partir d'aujourd'hui (ou null).
function nextDue(schedule, today, sessionDates = []) {
  const list = dueDatesBetween(schedule, today, t.addDays(today, 62), sessionDates);
  return list[0] || null;
}

// Heures retenues d'un pointage : la correction compte seulement si elle reste à ± 3 h de l'heure
// serveur (départ jamais pointé : ± 3 h de la fin du créneau), sinon l'heure serveur.
const CORRECTION_BOUND_MS = 3 * 60 * 60 * 1000;
function effectiveTimes(c) {
  const server = c.serverArrivedAt ? new Date(c.serverArrivedAt) : new Date(c.arrivedAt);
  const a = new Date(c.arrivedAt);
  const arrivedAt = Math.abs(a - server) <= CORRECTION_BOUND_MS ? a : server;
  let leftAt = null;
  if (c.leftAt) {
    const l = new Date(c.leftAt);
    const ref = c.serverLeftAt ? new Date(c.serverLeftAt) : t.instant(c.date, c.slotEnd || "23:59");
    if (Math.abs(l - ref) <= CORRECTION_BOUND_MS) leftAt = l;
    else leftAt = c.serverLeftAt ? new Date(c.serverLeftAt) : null;
  }
  if (leftAt && leftAt <= arrivedAt) leftAt = c.serverLeftAt && new Date(c.serverLeftAt) > arrivedAt ? new Date(c.serverLeftAt) : null;
  return { arrivedAt, leftAt };
}

// Estimation indicative à partir du salaire convenu et des pointages de la période.
// period (periodFor) : premier mois / première semaine partiels → salaire au prorata des jours.
const PARTIAL_LABEL = "Estimation au prorata (première période partielle), à vérifier ensemble";
const FINAL_LABEL = "Solde de fin de mission, au prorata des jours, à vérifier ensemble";
function estimate({ unit, agreedPrice, frequency, checkIns = [], period = null }) {
  const base = baseEstimate({ unit, agreedPrice, frequency, checkIns });
  if (!period?.partial) return { ...base, partial: false };
  const out = { ...base, partial: true, label: period.final ? FINAL_LABEL : PARTIAL_LABEL };
  if (unit === "month" && base.amount !== null) {
    const days = t.daysBetween(period.periodFrom, period.periodTo) + 1;
    const full = t.daysBetween(period.fullFrom, period.fullTo || period.periodTo) + 1;
    out.amount = Math.round((base.amount * days) / full);
    out.quantity = Math.round((days / full) * 100) / 100;
  }
  return out;
}
function baseEstimate({ unit, agreedPrice, frequency, checkIns = [] }) {
  const price = Number(agreedPrice) || 0;
  const done = checkIns.filter((c) => c.arrivedAt).map((c) => ({ ...c, ...effectiveTimes(c) }));
  let amount = null;
  let basis = unit;
  let quantity = null;
  if (unit === "month") {
    basis = "month";
    if (frequency === "monthly") { amount = price; quantity = 1; }
    else if (frequency === "weekly") { amount = Math.round((price * 12) / 52); quantity = 1; }
  } else if (unit === "hour") {
    basis = "hours";
    const minutes = done.reduce((n, c) => n + (c.leftAt ? Math.max(0, (new Date(c.leftAt) - new Date(c.arrivedAt)) / t.MIN_MS) : 0), 0);
    quantity = Math.round((minutes / 60) * 100) / 100;
    amount = Math.round(quantity * price);
  } else if (unit === "day") {
    basis = "days";
    quantity = new Set(done.map((c) => c.date)).size;
    amount = quantity * price;
  } else if (unit === "session") {
    basis = "sessions";
    quantity = done.length;
    amount = quantity * price;
  }
  return { amount, basis, quantity, label: ESTIMATE_LABEL };
}

module.exports = { CORRECTION_BOUND_MS, effectiveTimes, periodFor, periodForDue, isFinalDue, dueStatus, PARTIAL_LABEL, FINAL_LABEL, ESTIMATE_LABEL, NOTICE, defaultSchedule, scheduleOf, dueDatesBetween, periodOf, nextDue, estimate };
