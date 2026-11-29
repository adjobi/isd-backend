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
function estimate({ unit, agreedPrice, frequency, checkIns = [] }) {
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

module.exports = { CORRECTION_BOUND_MS, effectiveTimes, ESTIMATE_LABEL, NOTICE, defaultSchedule, scheduleOf, dueDatesBetween, periodOf, nextDue, estimate };
