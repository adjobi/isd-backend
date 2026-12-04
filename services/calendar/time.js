// Dates et heures du calendrier de mission, toujours dans le fuseau d'Abidjan (Africa/Abidjan :
// UTC+0, sans heure d'été), quel que soit le fuseau du serveur. Jours : "YYYY-MM-DD" ; heures :
// "HH:MM" ; jours de la semaine ISO (1 = lundi … 7 = dimanche). Fonctions pures.
const TZ = "Africa/Abidjan";
const DAY_MS = 86400000;
const MIN_MS = 60000;

const fmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

// Jour, heure et minutes depuis minuit à Abidjan pour un instant donné.
function local(at = new Date()) {
  const p = {};
  for (const { type, value } of fmt.formatToParts(new Date(at))) p[type] = value;
  const date = `${p.year}-${p.month}-${p.day}`;
  const time = `${p.hour}:${p.minute}`;
  return { date, time, minutes: Number(p.hour) * 60 + Number(p.minute) };
}
const today = (now = new Date()) => local(now).date;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
function isDate(s) {
  if (typeof s !== "string") return false;
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}
const isTime = (s) => typeof s === "string" && TIME_RE.test(s);
const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const fromMin = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

const utcOf = (date) => { const [y, mo, d] = date.split("-").map(Number); return Date.UTC(y, mo - 1, d); };
const dateOfUtc = (ms) => new Date(ms).toISOString().slice(0, 10);
const addDays = (date, n) => dateOfUtc(utcOf(date) + n * DAY_MS);
const daysBetween = (a, b) => Math.round((utcOf(b) - utcOf(a)) / DAY_MS);
const isoWeekday = (date) => { const w = new Date(utcOf(date)).getUTCDay(); return w === 0 ? 7 : w; };

// Décalage du fuseau (minutes) à un instant : 0 pour Abidjan, calculé pour rester juste partout.
function offsetMin(atMs) {
  const p = {};
  for (const { type, value } of fmt.formatToParts(new Date(atMs))) p[type] = value;
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(atMs / 1000) * 1000) / MIN_MS);
}
// Instant correspondant à un jour et une heure à Abidjan.
function instant(date, time = "00:00") {
  const guess = utcOf(date) + toMin(time) * MIN_MS;
  return new Date(guess - offsetMin(guess) * MIN_MS);
}
const dateOf = (d) => (d ? local(d).date : null);
// Dernier jour travaillé d'une mission qui prend fin à l'instant « at » : la veille si la fin tombe
// à minuit (fin de préavis, fin convenue), le jour même sinon (fin immédiate en cours de journée).
const lastDayOf = (at) => {
  if (!at) return null;
  const d = dateOf(at);
  return instant(d).getTime() === new Date(at).getTime() ? addDays(d, -1) : d;
};

function* eachDay(from, to) {
  for (let d = from; d <= to; d = addDays(d, 1)) yield d;
}
// Lundi de la semaine d'un jour.
const mondayOf = (date) => addDays(date, 1 - isoWeekday(date));
const monthOf = (date) => date.slice(0, 7);
const lastDayOfMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m : 1–12

const formatDay = (date) => new Date(utcOf(date)).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
const formatTime = (at) => local(at).time;
// « 30 novembre 2026 » (reçus, récapitulatifs).
const formatLong = (date) => new Date(utcOf(date)).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

module.exports = {
  TZ, DAY_MS, MIN_MS, local, today, isDate, isTime, toMin, fromMin, addDays, daysBetween, isoWeekday, instant, dateOf, lastDayOf,
  eachDay, mondayOf, monthOf, lastDayOfMonth, utcOf, formatDay, formatTime, formatLong,
};
