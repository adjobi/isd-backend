// Validation serveur de toutes les saisies du calendrier de mission. Fonctions pures :
// chacune renvoie { value } ou { errors: { champ: "message" } } (messages en français).
const t = require("./time");

const ICONS = [
  "meal", "bottle", "bath", "nap", "diaper", "park", "school_pickup", "homework", "tidy", "bedtime",
  "revision", "math", "french", "reading", "test_prep", "session_review", "task",
];
const TEMPLATES = {
  nanny: [
    { key: "repas", title: "Préparer le repas", icon: "meal" },
    { key: "biberon", title: "Donner le biberon", icon: "bottle" },
    { key: "bain", title: "Donner le bain", icon: "bath" },
    { key: "sieste", title: "Sieste", icon: "nap" },
    { key: "change", title: "Changer la couche", icon: "diaper" },
    { key: "parc", title: "Sortie au parc", icon: "park" },
    { key: "ecole", title: "Aller chercher à l'école", icon: "school_pickup" },
    { key: "devoirs", title: "Aider aux devoirs", icon: "homework" },
    { key: "chambre", title: "Ranger la chambre", icon: "tidy" },
    { key: "coucher", title: "Coucher l'enfant", icon: "bedtime" },
  ],
  tutor: [
    { key: "devoirs_jour", title: "Devoirs du jour", icon: "homework" },
    { key: "revision", title: "Révision", icon: "revision" },
    { key: "maths", title: "Exercices de maths", icon: "math" },
    { key: "francais", title: "Exercices de français", icon: "french" },
    { key: "lecture", title: "Lecture", icon: "reading" },
    { key: "controle", title: "Préparer le contrôle", icon: "test_prep" },
    { key: "bilan", title: "Bilan de la séance", icon: "session_review" },
  ],
};
const TEMPLATE_KEYS = [...TEMPLATES.nanny, ...TEMPLATES.tutor].map((x) => x.key);
const TASK_STATUSES = ["non_demarree", "en_cours", "terminee"];
const MEALS = ["bien", "un_peu", "pas_mange"];
const MOODS = ["joyeux", "calme", "fatigue", "grognon", "triste"];
const ACTIVITIES = ["jeux", "lecture", "dessin", "musique", "sortie", "parc", "devoirs", "sport", "repos", "cuisine"];
const HOMEWORK = ["oui", "non", "partiel"];
const DIFFICULTY = ["facile", "moyen", "difficile"];
const ABSENCE_REASONS = ["maladie", "urgence_familiale", "autre"];
const CATEGORIES = ["morning", "tasks", "checkin", "daily_log", "absences", "planning", "salary", "school", "child_sheet"];
const EVENT_KINDS = ["unavailable", "appointment", "other"];
const MAX_WINDOW_DAYS = 62;

const has = (o, k) => o && Object.prototype.hasOwnProperty.call(o, k);
// Texte saisi : caractères de contrôle retirés, espaces resserrés ; retours à la ligne gardés si multiline.
function clean(v, multiline = false) {
  if (typeof v !== "string") return "";
  // eslint-disable-next-line no-control-regex
  let s = v.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "");
  s = multiline ? s.replace(/[ \t\r]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n") : s.replace(/\s+/g, " ");
  return s.trim();
}
// Champ texte facultatif : null/absent → "", sinon chaîne ≤ max.
function optText(body, key, max, label, errors, multiline = true) {
  const v = body?.[key];
  if (v === undefined || v === null || v === "") return "";
  if (typeof v !== "string") { errors[key] = `${label} : texte invalide.`; return ""; }
  const s = clean(v, multiline);
  if (s.length > max) errors[key] = `${label} : ${max} caractères maximum.`;
  return s;
}
const toInt = (v) => (typeof v === "string" && v.trim() !== "" ? Number(v) : v);
const done = (value, errors) => (Object.keys(errors).length ? { errors } : { value });

// ---------- Période demandée ----------
function readWindow(query, today, { defaultFrom = today, defaultDays = 6 } = {}) {
  const from = query?.from === undefined ? defaultFrom : query.from;
  const to = query?.to === undefined ? t.addDays(from, defaultDays) : query.to;
  if (!t.isDate(from) || !t.isDate(to)) return { error: "Dates invalides (format AAAA-MM-JJ)." };
  if (to < from) return { error: "La date de fin doit être après la date de début." };
  if (t.daysBetween(from, to) > MAX_WINDOW_DAYS - 1) return { error: `Période trop longue (${MAX_WINDOW_DAYS} jours maximum).` };
  return { from, to };
}

// ---------- Planning ----------
function readSlots(raw, { allowSubjects = false } = {}) {
  const errors = {};
  if (!Array.isArray(raw) || raw.length === 0) return { errors: { slots: "Ajoutez au moins un créneau." } };
  if (raw.length > 14) return { errors: { slots: "14 créneaux maximum." } };
  const slots = [];
  for (const s of raw) {
    if (!s || typeof s !== "object") { errors.slots = "Créneau invalide."; break; }
    const days = Array.isArray(s.days) ? [...new Set(s.days.map(toInt))] : [];
    if (!days.length || days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) { errors.slots = "Choisissez au moins un jour."; break; }
    if (!t.isTime(s.start) || !t.isTime(s.end)) { errors.slots = "Heure invalide (format HH:MM)."; break; }
    if (t.toMin(s.end) <= t.toMin(s.start)) { errors.slots = "L'heure de fin doit être après l'heure de début."; break; }
    if (t.toMin(s.end) - t.toMin(s.start) < 15) { errors.slots = "Un créneau dure au moins 15 minutes."; break; }
    let subjects = [];
    if (allowSubjects && Array.isArray(s.subjects)) {
      subjects = [...new Set(s.subjects.map((x) => clean(x)).filter(Boolean))];
      if (subjects.length > 10 || subjects.some((x) => x.length > 40)) { errors.slots = "Matières : 10 au maximum, 40 caractères chacune."; break; }
    }
    slots.push({ days: days.sort(), start: s.start, end: s.end, subjects });
  }
  if (!errors.slots) {
    for (let d = 1; d <= 7 && !errors.slots; d += 1) {
      const day = slots.filter((s) => s.days.includes(d)).sort((a, b) => t.toMin(a.start) - t.toMin(b.start));
      for (let i = 1; i < day.length; i += 1) {
        if (t.toMin(day[i].start) < t.toMin(day[i - 1].end)) { errors.slots = "Deux créneaux se chevauchent le même jour."; break; }
      }
    }
  }
  return done(slots, errors);
}

function readFutureDate(v, today, field, { maxDays = 366, label = "Date" } = {}) {
  if (!t.isDate(v)) return { errors: { [field]: `${label} invalide.` } };
  if (v < today) return { errors: { [field]: "Date passée : choisissez aujourd'hui ou plus tard." } };
  if (t.daysBetween(today, v) > maxDays) return { errors: { [field]: `${label} : ${maxDays} jours maximum.` } };
  return { value: v };
}

function readPlan(body, today, { allowSubjects }) {
  const s = readSlots(body?.slots, { allowSubjects });
  if (s.errors) return s;
  const eff = body?.effectiveFrom === undefined ? today : body.effectiveFrom;
  if (!t.isDate(eff) || eff < today || t.daysBetween(today, eff) > 90) {
    return { errors: { effectiveFrom: "Date d'effet : aujourd'hui ou plus tard (90 jours maximum)." } };
  }
  return { value: { slots: s.value, effectiveFrom: eff } };
}

// ---------- Exceptions ----------
function readException(body, today) {
  const kind = body?.kind;
  if (!["cancel", "move", "extra"].includes(kind)) return { errors: { kind: "Type de modification invalide." } };
  const d = readFutureDate(body.date, today, "date", { maxDays: 120 });
  if (d.errors) return d;
  if (!t.isTime(body.start)) return { errors: { start: "Heure invalide (format HH:MM)." } };
  const value = { kind, date: d.value, start: body.start, end: null, toDate: null, toStart: null, toEnd: null };
  const range = (s, e, field) => {
    if (!t.isTime(s) || !t.isTime(e)) return { [field]: "Heure invalide (format HH:MM)." };
    if (t.toMin(e) - t.toMin(s) < 15) return { [field]: t.toMin(e) <= t.toMin(s) ? "L'heure de fin doit être après l'heure de début." : "Un créneau dure au moins 15 minutes." };
    return null;
  };
  if (kind === "extra") {
    const e = range(body.start, body.end, "end");
    if (e) return { errors: e };
    value.end = body.end;
  }
  if (kind === "move") {
    const to = readFutureDate(body.toDate, today, "toDate", { maxDays: 120 });
    if (to.errors) return to;
    const e = range(body.toStart, body.toEnd, "toEnd");
    if (e) return { errors: e };
    Object.assign(value, { toDate: to.value, toStart: body.toStart, toEnd: body.toEnd });
  }
  return { value };
}

// ---------- Tâches ----------
function readTask(body, today, { partial = false, current = null } = {}) {
  const errors = {};
  const out = {};
  const b = body || {};
  if (!partial || has(b, "title")) {
    const title = clean(b.title);
    if (!title || title.length > 80) errors.title = "Titre : 1 à 80 caractères.";
    out.title = title;
  }
  if (!partial || has(b, "details")) out.details = optText(b, "details", 500, "Précisions", errors);
  if (!partial || has(b, "date")) {
    if (!t.isDate(b.date)) errors.date = "Date invalide.";
    else if (b.date < today) errors.date = "Date passée : choisissez aujourd'hui ou plus tard.";
    else if (t.daysBetween(today, b.date) > 366) errors.date = "Date : 366 jours maximum.";
    out.date = b.date;
  }
  if (!partial || has(b, "time")) {
    if (b.time === undefined || b.time === null || b.time === "") out.time = null;
    else if (!t.isTime(b.time)) errors.time = "Heure invalide (format HH:MM).";
    else out.time = b.time;
  }
  if (!partial || has(b, "durationMin")) {
    const n = toInt(b.durationMin);
    if (n === undefined || n === null || n === "") out.durationMin = null;
    else if (!Number.isInteger(n) || n < 5 || n > 720) errors.durationMin = "Durée : entre 5 et 720 minutes.";
    else out.durationMin = n;
  }
  if (!partial || has(b, "repeat")) {
    const r = b.repeat === undefined || b.repeat === null ? { kind: "none" } : b.repeat;
    if (typeof r !== "object" || !["none", "workdays", "days", "weekly"].includes(r.kind)) errors.repeat = "Répétition invalide.";
    else {
      let days = [];
      if (r.kind === "days") {
        days = Array.isArray(r.days) ? [...new Set(r.days.map(toInt))] : [];
        if (!days.length || days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) errors.repeat = "Choisissez au moins un jour.";
      }
      let until = null;
      if (r.kind !== "none" && r.until !== undefined && r.until !== null && r.until !== "") {
        const start = out.date || current?.date || today;
        if (!t.isDate(r.until) || r.until < start || t.daysBetween(start, r.until) > 366) errors.repeat = "Fin de la répétition invalide (366 jours maximum).";
        else until = r.until;
      }
      out.repeat = { kind: r.kind, days: days.sort(), until };
    }
  }
  if (!partial || has(b, "priority")) {
    const p = b.priority === undefined ? "normal" : b.priority;
    if (!["normal", "important"].includes(p)) errors.priority = "Priorité invalide.";
    out.priority = p;
  }
  if (!partial || has(b, "icon")) {
    const i = b.icon === undefined ? "task" : b.icon;
    if (!ICONS.includes(i)) errors.icon = "Pictogramme inconnu.";
    out.icon = i;
  }
  if (!partial || has(b, "reminder")) {
    const r = b.reminder === undefined ? "none" : String(b.reminder);
    if (!["none", "at", "15", "60"].includes(r)) errors.reminder = "Rappel invalide.";
    out.reminder = r;
  }
  if (!partial || has(b, "templateKey")) {
    const k = b.templateKey === undefined || b.templateKey === null || b.templateKey === "" ? null : b.templateKey;
    if (k !== null && !TEMPLATE_KEYS.includes(k)) errors.templateKey = "Modèle inconnu.";
    out.templateKey = k;
  }
  if (partial && !Object.keys(out).length && !Object.keys(errors).length) errors.task = "Rien à modifier.";
  return done(out, errors);
}

function readTaskStatus(body) {
  const errors = {};
  if (!TASK_STATUSES.includes(body?.status)) errors.status = "Statut invalide.";
  const note = optText(body, "note", 300, "Note", errors);
  return done({ status: body?.status, note }, errors);
}

// ---------- Pointage ----------
function readCorrection(body) {
  const errors = {};
  const reason = clean(body?.reason);
  if (reason.length < 5 || reason.length > 200) errors.reason = "Indiquez le motif de la correction (5 à 200 caractères).";
  const out = { reason };
  for (const f of ["arrivedAt", "leftAt"]) {
    if (body?.[f] === undefined || body[f] === null) continue;
    if (!t.isTime(body[f])) errors[f] = "Heure invalide (format HH:MM).";
    else out[f] = body[f];
  }
  if (!out.arrivedAt && !out.leftAt && !errors.arrivedAt && !errors.leftAt) errors.arrivedAt = "Indiquez l'heure à corriger.";
  return done(out, errors);
}

// ---------- Résumé du jour ----------
function readLog(body, kind) {
  const errors = {};
  const b = body || {};
  const out = { note: optText(b, "note", 500, "Mot pour les parents", errors) };
  const pick = (key, list, label) => {
    if (b[key] === undefined || b[key] === null || b[key] === "") return null;
    if (!list.includes(b[key])) { errors[key] = `${label} : choix invalide.`; return null; }
    return b[key];
  };
  if (kind === "nanny") {
    out.meals = pick("meals", MEALS, "Repas");
    out.mood = pick("mood", MOODS, "Humeur");
    const nap = toInt(b.napMinutes);
    if (nap === undefined || nap === null || nap === "") out.napMinutes = null;
    else if (!Number.isInteger(nap) || nap < 0 || nap > 600) errors.napMinutes = "Sieste : entre 0 et 600 minutes.";
    else out.napMinutes = nap;
    if (b.activities === undefined || b.activities === null) out.activities = [];
    else if (!Array.isArray(b.activities) || b.activities.some((a) => !ACTIVITIES.includes(a))) errors.activities = "Activité inconnue.";
    else out.activities = [...new Set(b.activities)];
    out.incidents = optText(b, "incidents", 300, "Incidents", errors);
    if (!Object.keys(errors).length && !out.meals && !out.mood && out.napMinutes === null && !out.activities.length && !out.incidents && !out.note) {
      errors.log = "Remplissez au moins une rubrique.";
    }
  } else {
    out.notions = optText(b, "notions", 300, "Notions", errors);
    out.homework = pick("homework", HOMEWORK, "Devoirs");
    out.difficulty = pick("difficulty", DIFFICULTY, "Difficulté");
    if (!Object.keys(errors).length && !out.notions && !out.homework && !out.difficulty && !out.note) errors.log = "Remplissez au moins une rubrique.";
  }
  return done(out, errors);
}

// ---------- Fiche enfant ----------
const CHILD_TEXTS = [
  ["allergies", 300, "Allergies"], ["medications", 300, "Médicaments"], ["meals", 300, "Repas"],
  ["sleep", 300, "Sommeil"], ["screens", 300, "Écrans"], ["instructions", 500, "Consignes"],
];
function readChildren(body) {
  const raw = body?.children;
  if (!Array.isArray(raw) || !raw.length) return { errors: { children: "Ajoutez au moins un enfant." } };
  if (raw.length > 6) return { errors: { children: "6 enfants maximum." } };
  const errors = {};
  const children = raw.map((c, i) => {
    const e = {};
    const src = c && typeof c === "object" ? c : {};
    const firstName = clean(src.firstName);
    if (!firstName || firstName.length > 40) e.firstName = "Prénom : 1 à 40 caractères.";
    const age = toInt(src.age);
    if (!Number.isInteger(age) || age < 0 || age > 17) e.age = "Âge : entre 0 et 17 ans.";
    const child = { firstName, age };
    for (const [k, max, label] of CHILD_TEXTS) child[k] = optText(src, k, max, label, e);
    const people = src.pickupPeople === undefined || src.pickupPeople === null ? [] : src.pickupPeople;
    if (!Array.isArray(people)) e.pickupPeople = "Personnes autorisées invalides.";
    else if (people.length > 6) e.pickupPeople = "6 personnes autorisées maximum.";
    else {
      child.pickupPeople = people.map((p) => ({ firstName: clean(p?.firstName), relation: clean(p?.relation) }));
      for (const p of child.pickupPeople) {
        if (/\d/.test(p.firstName + p.relation) || /@/.test(p.firstName + p.relation)) {
          e.pickupPeople = "Personnes autorisées : prénom et lien seulement, sans numéro (les coordonnées sont dans « Contacts »).";
        } else if (!p.firstName || p.firstName.length > 40 || p.relation.length > 40) {
          e.pickupPeople = "Personne autorisée : prénom (1 à 40 caractères) et lien (40 maximum).";
        }
      }
    }
    for (const [k, msg] of Object.entries(e)) errors[`children.${i}.${k}`] = msg;
    return child;
  });
  return done(children, errors);
}

// ---------- Absences ----------
function readAbsence(body, role, today) {
  const kind = body?.kind;
  if (!["absence", "day_off", "leave"].includes(kind)) return { errors: { kind: "Type invalide." } };
  if (kind === "absence" && role !== "provider") return { forbidden: "Seul le prestataire déclare une absence." };
  if (kind === "day_off" && role !== "family") return { forbidden: "Seule la famille déclare un jour off." };
  const errors = {};
  const from = body.from;
  if (!t.isDate(from)) return { errors: { from: "Date de début invalide." } };
  const earliest = kind === "absence" ? t.addDays(today, -1) : today;
  if (from < earliest) return { errors: { from: kind === "absence" ? "Absence : aujourd'hui, hier ou plus tard." : "Date passée : choisissez aujourd'hui ou plus tard." } };
  if (t.daysBetween(today, from) > 366) return { errors: { from: "Date : 366 jours maximum." } };
  const to = body.to === undefined || body.to === null || body.to === "" ? (kind === "leave" ? null : from) : body.to;
  if (!t.isDate(to)) return { errors: { to: "Date de fin invalide." } };
  if (to < from) return { errors: { to: "La date de fin doit être après la date de début." } };
  if (t.daysBetween(from, to) > 59) return { errors: { to: "60 jours maximum." } };
  let reason = null;
  if (kind === "absence") {
    if (!ABSENCE_REASONS.includes(body.reason)) errors.reason = "Motif invalide.";
    reason = body.reason;
  }
  const message = optText(body, "message", 200, "Message", errors, false);
  return done({ kind, from, to, reason, message }, errors);
}

// ---------- Salaire ----------
function readSalarySchedule(body) {
  const f = body?.frequency;
  if (!["monthly", "weekly", "session"].includes(f)) return { errors: { frequency: "Fréquence invalide." } };
  const out = { frequency: f, dayOfMonth: null, weekday: null };
  if (f === "monthly") {
    const d = toInt(body.dayOfMonth);
    if (!Number.isInteger(d) || d < 1 || d > 28) return { errors: { dayOfMonth: "Jour du mois : entre 1 et 28." } };
    out.dayOfMonth = d;
  }
  if (f === "weekly") {
    const w = toInt(body.weekday);
    if (!Number.isInteger(w) || w < 1 || w > 7) return { errors: { weekday: "Jour de la semaine invalide." } };
    out.weekday = w;
  }
  return { value: out };
}

function readSalaryPayment(body, today) {
  const errors = {};
  if (!t.isDate(body?.dueDate)) errors.dueDate = "Échéance invalide.";
  const amount = toInt(body?.amount);
  if (!Number.isInteger(amount) || amount < 1 || amount > 10000000) errors.amount = "Montant : un nombre entier de FCFA (10 000 000 maximum).";
  if (!["cash", "mobile_money"].includes(body?.method)) errors.method = "Moyen de paiement invalide.";
  const paidOn = body?.paidOn === undefined || body?.paidOn === null ? today : body.paidOn;
  if (!t.isDate(paidOn) || paidOn > today || t.daysBetween(paidOn, today) > 60) errors.paidOn = "Date du versement : aujourd'hui ou dans les 60 derniers jours.";
  return done({ dueDate: body?.dueDate, amount, method: body?.method, paidOn }, errors);
}

// ---------- Suivi scolaire ----------
function readSubjects(body) {
  const raw = body?.subjects;
  if (!Array.isArray(raw)) return { errors: { subjects: "Matières invalides." } };
  if (raw.length > 10) return { errors: { subjects: "10 matières maximum." } };
  const errors = {};
  const seen = new Set();
  const subjects = raw.map((s, i) => {
    const name = clean(s?.name);
    const e = {};
    if (!name || name.length > 40) e.name = "Matière : 1 à 40 caractères.";
    else if (seen.has(name.toLowerCase())) e.name = "Cette matière est déjà dans la liste.";
    seen.add(name.toLowerCase());
    const objectives = optText(s, "objectives", 500, "Objectifs", e);
    for (const [k, m] of Object.entries(e)) errors[`subjects.${i}.${k}`] = m;
    return { name, objectives };
  });
  return done(subjects, errors);
}

function readSchoolEntry(body, role, today) {
  const kind = body?.kind;
  if (!["session", "grade"].includes(kind)) return { errors: { kind: "Type invalide." } };
  if (kind === "session" && role !== "provider") return { forbidden: "Cette action est réservée au prestataire." };
  const errors = {};
  if (!t.isDate(body.date) || body.date > today || t.daysBetween(body.date, today) > 60) errors.date = "Date : aujourd'hui ou dans les 60 derniers jours.";
  const subject = clean(body.subject);
  if (!subject || subject.length > 40) errors.subject = "Matière : 1 à 40 caractères.";
  const out = { kind, date: body.date, subject, rating: null, comment: "", score: null, outOf: null, label: "" };
  if (kind === "session") {
    const r = toInt(body.rating);
    if (!Number.isInteger(r) || r < 1 || r > 4) errors.rating = "Appréciation : de 1 à 4.";
    out.rating = r;
    out.comment = optText(body, "comment", 300, "Commentaire", errors);
  } else {
    const outOf = body.outOf === undefined || body.outOf === null ? 20 : toInt(body.outOf);
    const score = typeof body.score === "string" ? Number(body.score.replace(",", ".")) : body.score;
    if (!Number.isInteger(outOf) || outOf < 1 || outOf > 100) errors.outOf = "Note sur : entre 1 et 100.";
    else if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > outOf) errors.score = `Note : entre 0 et ${outOf}.`;
    out.outOf = outOf;
    out.score = Math.round(score * 100) / 100;
    out.label = optText(body, "label", 60, "Intitulé", errors, false);
  }
  return done(out, errors);
}

// ---------- Événements personnels ----------
function readEvent(body, today, { partial = false } = {}) {
  const errors = {};
  const out = {};
  const b = body || {};
  if (!partial || has(b, "title")) {
    const title = clean(b.title);
    if (!title || title.length > 80) errors.title = "Titre : 1 à 80 caractères.";
    out.title = title;
  }
  if (!partial || has(b, "date")) {
    if (!t.isDate(b.date) || t.daysBetween(today, b.date) > 366 || t.daysBetween(b.date, today) > 31) errors.date = "Date invalide.";
    out.date = b.date;
  }
  for (const k of ["start", "end"]) {
    if (!partial || has(b, k)) {
      if (b[k] === undefined || b[k] === null || b[k] === "") out[k] = null;
      else if (!t.isTime(b[k])) errors[k] = "Heure invalide (format HH:MM).";
      else out[k] = b[k];
    }
  }
  if (out.start && out.end && t.toMin(out.end) <= t.toMin(out.start)) errors.end = "L'heure de fin doit être après l'heure de début.";
  if (out.end && !out.start && !partial) errors.start = "Indiquez l'heure de début.";
  if (!partial || has(b, "kind")) {
    const k = b.kind === undefined ? "other" : b.kind;
    if (!EVENT_KINDS.includes(k)) errors.kind = "Type invalide.";
    out.kind = k;
  }
  if (!partial || has(b, "note")) out.note = optText(b, "note", 300, "Note", errors);
  if (partial && !Object.keys(out).length && !Object.keys(errors).length) errors.event = "Rien à modifier.";
  return done(out, errors);
}

// ---------- Préférences ----------
function readPreferences(body) {
  const errors = {};
  const out = {};
  if (has(body, "muted")) {
    if (!Array.isArray(body.muted) || body.muted.some((c) => !CATEGORIES.includes(c))) errors.muted = "Catégorie inconnue.";
    else out.muted = [...new Set(body.muted)];
  }
  if (has(body, "quietHours")) {
    const q = body.quietHours;
    if (!q || !t.isTime(q.start) || !t.isTime(q.end) || q.start === q.end) errors.quietHours = "Heures calmes invalides (format HH:MM).";
    else out.quietHours = { start: q.start, end: q.end };
  }
  if (has(body, "localReminders")) {
    if (typeof body.localReminders !== "boolean") errors.localReminders = "Valeur invalide.";
    else out.localReminders = body.localReminders;
  }
  if (!Object.keys(out).length && !Object.keys(errors).length) errors.preferences = "Rien à modifier.";
  return done(out, errors);
}

module.exports = {
  ICONS, TEMPLATES, TEMPLATE_KEYS, TASK_STATUSES, MEALS, MOODS, ACTIVITIES, HOMEWORK, DIFFICULTY, ABSENCE_REASONS, CATEGORIES,
  MAX_WINDOW_DAYS, clean, readWindow, readSlots, readPlan, readException, readTask, readTaskStatus, readCorrection, readLog,
  readChildren, readAbsence, readSalarySchedule, readSalaryPayment, readSubjects, readSchoolEntry, readEvent, readPreferences,
  readFutureDate,
};
