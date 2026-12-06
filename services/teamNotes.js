// Notes internes de l'équipe ISD : validation, rappels dus, mise en forme pour l'Espace ISD.
const TeamNote = require("../models/TeamNote");

const TEXT_MAX = 1000;
const REMIND_MAX_DAYS = 90;
const DAY_MS = 24 * 3600 * 1000;
// Jour « AAAA-MM-JJ » à Abidjan (UTC).
const dayOf = (d = new Date()) => new Date(d).toISOString().slice(0, 10);
const addDays = (day, n) => dayOf(new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS));
const isDay = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && dayOf(Date.parse(`${s}T00:00:00Z`) || 0) === s;

const cleanNote = (v) => (typeof v === "string"
  ? v.replace(/\r\n?/g, "\n").trim().replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n")
  : "");

// { text, remindOn } valides, ou { errors }.
function validateNote(body, now = new Date()) {
  const errors = {};
  const text = cleanNote(body?.text);
  if (!text) errors.text = "Écrivez la note.";
  else if (text.length > TEXT_MAX) errors.text = `${TEXT_MAX} caractères au plus.`;
  let remindOn = null;
  const r = body?.remindOn;
  if (r != null && r !== "") {
    const today = dayOf(now);
    if (!isDay(r)) errors.remindOn = "Date de rappel invalide.";
    else if (r <= today) errors.remindOn = "Le rappel doit être à partir de demain.";
    else if (r > addDays(today, REMIND_MAX_DAYS)) errors.remindOn = `Le rappel doit être dans les ${REMIND_MAX_DAYS} jours.`;
    else remindOn = r;
  }
  return Object.keys(errors).length ? { errors } : { text, remindOn };
}

const dueFilter = (now = new Date()) => ({ doneAt: null, remindOn: { $type: "string", $lte: dayOf(now) } });
const countDue = (now = new Date()) => TeamNote.countDocuments(dueFilter(now));

const personName = (u) => (u ? `${u.firstName || ""} ${u.lastName || ""}`.trim() || "Sans nom" : null);
function noteItem(n) {
  return {
    _id: n._id, text: n.text, createdAt: n.createdAt, remindOn: n.remindOn || null,
    author: n.author?._id ? { _id: n.author._id, name: personName(n.author) } : null,
    doneAt: n.doneAt || null, doneBy: n.doneBy?._id ? { _id: n.doneBy._id, name: personName(n.doneBy) } : null,
  };
}

module.exports = { TEXT_MAX, REMIND_MAX_DAYS, dayOf, addDays, validateNote, dueFilter, countDue, noteItem };
