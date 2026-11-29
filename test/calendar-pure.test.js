// Calendrier de mission : fonctions pures (fuseau d'Abidjan, occurrences, salaire, validation,
// chiffrement de la fiche enfant, bilan scolaire, configuration).
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const t = require("../services/calendar/time");
const occ = require("../services/calendar/occurrences");
const salary = require("../services/calendar/salary");
const v = require("../services/calendar/validate");
const school = require("../services/calendar/school");
const schoolCalendar = require("../services/calendar/schoolCalendar");
const { encryptChild, decryptChild } = require("../utils/childCrypto");

describe("Fuseau Africa/Abidjan", () => {
  test("jour et heure locaux, instant d'un jour + heure", () => {
    assert.equal(t.TZ, "Africa/Abidjan");
    assert.deepEqual(t.local(new Date("2026-12-02T23:30:00Z")), { date: "2026-12-02", time: "23:30", minutes: 1410 });
    assert.equal(t.instant("2026-12-02", "07:15").toISOString(), "2026-12-02T07:15:00.000Z");
  });
  test("dates strictes, jours ISO, ajout de jours", () => {
    assert.equal(t.isDate("2026-02-30"), false);
    assert.equal(t.isDate("2028-02-29"), true);
    assert.equal(t.isDate("2026-1-05"), false);
    assert.equal(t.isTime("24:00"), false);
    assert.equal(t.isTime("07:05"), true);
    assert.equal(t.isoWeekday("2026-11-30"), 1); // lundi
    assert.equal(t.isoWeekday("2026-12-06"), 7); // dimanche
    assert.equal(t.addDays("2026-12-31", 1), "2027-01-01");
    assert.equal(t.daysBetween("2026-12-01", "2027-01-01"), 31);
    assert.equal(t.mondayOf("2026-12-03"), "2026-11-30");
  });
});

const cal = (versions = [], pending = null) => ({ versions, pending });
const WEEKDAYS = { days: [1, 2, 3, 4, 5], start: "07:00", end: "17:00", subjects: [] };

describe("Occurrences des créneaux", () => {
  test("planning confirmé : jours ouvrés seulement ; proposition seule : « à confirmer »", () => {
    const confirmed = occ.computeSlots({ cal: cal([{ slots: [WEEKDAYS], effectiveFrom: "2026-11-30", proposedBy: "family", confirmedAt: new Date() }]), from: "2026-11-30", to: "2026-12-06", now: new Date("2026-11-29T00:00:00Z") });
    assert.deepEqual(confirmed.map((s) => s.date), ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]);
    assert.ok(confirmed.every((s) => s.status === "planned" && s.source === "plan"));
    const pending = occ.computeSlots({ cal: cal([], { slots: [WEEKDAYS], effectiveFrom: "2026-12-02", by: "family", at: new Date() }), from: "2026-11-30", to: "2026-12-06" });
    assert.deepEqual(pending.map((s) => [s.date, s.status]), [["2026-12-02", "to_confirm"], ["2026-12-03", "to_confirm"], ["2026-12-04", "to_confirm"]]);
  });

  test("versions successives : chaque date suit la version en vigueur", () => {
    const c = cal([
      { slots: [WEEKDAYS], effectiveFrom: "2026-11-01", proposedBy: "family", confirmedAt: new Date("2026-10-30") },
      { slots: [{ days: [2, 4], start: "17:00", end: "19:00", subjects: ["Maths"] }], effectiveFrom: "2026-12-03", proposedBy: "provider", confirmedAt: new Date("2026-12-01") },
    ]);
    const s = occ.computeSlots({ cal: c, from: "2026-12-01", to: "2026-12-04" });
    assert.deepEqual(s.map((x) => `${x.date} ${x.start}`), ["2026-12-01 07:00", "2026-12-02 07:00", "2026-12-03 17:00"]);
  });

  test("exceptions, absences, pointages, fin de mission et début", () => {
    const c = cal([{ slots: [WEEKDAYS], effectiveFrom: "2026-11-01", proposedBy: "family", confirmedAt: new Date() }]);
    const exceptions = [
      { _id: "e1", kind: "cancel", date: "2026-11-30", start: "07:00", status: "confirmed" },
      { _id: "e2", kind: "move", date: "2026-12-01", start: "07:00", toDate: "2026-12-05", toStart: "09:00", toEnd: "12:00", status: "confirmed" },
      { _id: "e3", kind: "extra", date: "2026-12-06", start: "10:00", end: "12:00", status: "proposed" },
      { _id: "e4", kind: "extra", date: "2026-12-06", start: "14:00", end: "16:00", status: "confirmed" },
      { _id: "e5", kind: "move", date: "2026-12-02", start: "07:00", toDate: "2026-12-06", toStart: "08:00", toEnd: "09:00", status: "proposed" },
    ];
    const absences = [{ _id: "a1", kind: "absence", status: "declared", from: "2026-12-03", to: "2026-12-03" }, { _id: "a2", kind: "leave", status: "proposed", from: "2026-12-04", to: "2026-12-04" }];
    const checkIns = [{ _id: "c1", date: "2026-12-02", slotStart: "07:00", arrivedAt: new Date("2026-12-02T07:01:00Z"), corrections: [] }];
    const s = occ.computeSlots({ cal: c, exceptions, absences, checkIns, from: "2026-11-30", to: "2026-12-06", now: new Date("2026-12-04T08:00:00Z"), startDate: "2026-11-01" });
    const by = Object.fromEntries(s.map((x) => [x.key, x]));
    assert.equal(by["2026-11-30T07:00"].status, "cancelled");
    assert.equal(by["2026-12-01T07:00"].status, "moved");
    assert.equal(by["2026-12-05T09:00"].source, "moved");
    assert.equal(by["2026-12-06T14:00"].source, "extra");
    assert.equal(by["2026-12-06T10:00"], undefined, "extra proposé : pas encore un créneau");
    assert.equal(by["2026-12-02T07:00"].pendingExceptionId, "e5");
    assert.equal(by["2026-12-02T07:00"].checkIn._id, "c1");
    assert.equal(by["2026-12-03T07:00"].status, "absent");
    assert.equal(by["2026-12-04T07:00"].status, "planned", "congé non accepté : rien ne change");
    assert.equal(by["2026-12-04T07:00"].missed, true, "début + 15 min sans pointage");
    const ending = occ.computeSlots({ cal: c, from: "2026-11-30", to: "2026-12-06", endedAt: new Date("2026-12-02T00:00:00Z") });
    assert.deepEqual(ending.map((x) => x.date), ["2026-11-30", "2026-12-01"], "aucune occurrence après la fin");
    const late = occ.computeSlots({ cal: c, from: "2026-11-30", to: "2026-12-06", startDate: "2026-12-03" });
    assert.deepEqual(late.map((x) => x.date), ["2026-12-03", "2026-12-04"]);
    assert.equal(occ.overlaps(s, "2026-12-05", "10:00", "11:00"), true);
    assert.equal(occ.overlaps(s, "2026-12-05", "12:00", "13:00"), false);
  });
});

describe("Occurrences des tâches", () => {
  const works = new Set(["2026-11-30", "2026-12-01", "2026-12-02"]);
  const base = { _id: "t1", title: "Bain", date: "2026-11-30", time: "18:00", durationMin: 30, icon: "bath", priority: "normal", reminder: "15" };
  test("répétitions : aucune, jours de travail, jours choisis, chaque semaine ; fin et arrêt", () => {
    assert.deepEqual(occ.taskDates({ ...base, repeat: { kind: "none" } }, "2026-11-30", "2026-12-13", works), ["2026-11-30"]);
    assert.deepEqual(occ.taskDates({ ...base, repeat: { kind: "workdays" } }, "2026-11-30", "2026-12-13", works), [...works]);
    assert.deepEqual(occ.taskDates({ ...base, repeat: { kind: "days", days: [3, 6] } }, "2026-11-30", "2026-12-06", works), ["2026-12-02", "2026-12-05"]);
    assert.deepEqual(occ.taskDates({ ...base, repeat: { kind: "weekly" } }, "2026-11-30", "2026-12-14", works), ["2026-11-30", "2026-12-07", "2026-12-14"]);
    assert.deepEqual(occ.taskDates({ ...base, repeat: { kind: "weekly", until: "2026-12-10" } }, "2026-11-30", "2026-12-31", works), ["2026-11-30", "2026-12-07"]);
    assert.deepEqual(occ.taskDates({ ...base, stoppedFrom: "2026-12-07", repeat: { kind: "weekly" } }, "2026-11-30", "2026-12-31", works), ["2026-11-30"]);
  });
  test("statuts par occurrence, échéance et retard", () => {
    const tasks = [{ ...base, repeat: { kind: "days", days: [1, 2] } }, { ...base, _id: "t2", time: null, durationMin: null, repeat: { kind: "none" } }];
    const statuses = [{ taskId: "t1", date: "2026-11-30", status: "terminee", note: "Tout va bien" }];
    const list = occ.computeTaskOccurrences({ tasks, statuses, from: "2026-11-30", to: "2026-12-01", now: new Date("2026-12-01T19:00:00Z") });
    const done = list.find((o) => o.taskId === "t1" && o.date === "2026-11-30");
    assert.equal(done.status, "terminee");
    assert.equal(done.late, false);
    const tue = list.find((o) => o.taskId === "t1" && o.date === "2026-12-01");
    assert.equal(tue.dueAt.toISOString(), "2026-12-01T18:30:00.000Z");
    assert.equal(tue.late, true);
    const allDay = list.find((o) => o.taskId === "t2");
    assert.equal(allDay.dueAt.toISOString(), "2026-11-30T23:59:00.000Z");
    assert.equal(allDay.late, true);
    assert.equal(occ.taskHasFuture({ ...base, repeat: { kind: "none" } }, "2026-12-01"), false);
    assert.equal(occ.taskHasFuture({ ...base, repeat: { kind: "weekly" } }, "2026-12-01"), true);
  });
});

describe("Rappel du salaire (aide-mémoire, sans lien avec les frais ISD)", () => {
  test("échéance par défaut : mensuelle, jour du début (28 au plus)", () => {
    assert.deepEqual(salary.defaultSchedule("2026-11-02"), { frequency: "monthly", dayOfMonth: 2, weekday: null, isDefault: true });
    assert.equal(salary.defaultSchedule("2026-10-31").dayOfMonth, 28);
  });
  test("échéances, période, prochaine échéance", () => {
    const m = { frequency: "monthly", dayOfMonth: 28 };
    assert.deepEqual(salary.dueDatesBetween(m, "2027-01-01", "2027-03-31"), ["2027-01-28", "2027-02-28", "2027-03-28"]);
    assert.deepEqual(salary.periodOf(m, "2027-01-28"), { periodFrom: "2026-12-28", periodTo: "2027-01-27" });
    const w = { frequency: "weekly", weekday: 5 };
    assert.deepEqual(salary.dueDatesBetween(w, "2026-11-30", "2026-12-13"), ["2026-12-04", "2026-12-11"]);
    assert.deepEqual(salary.periodOf(w, "2026-12-04"), { periodFrom: "2026-11-27", periodTo: "2026-12-03" });
    assert.equal(salary.nextDue(m, "2026-12-29"), "2027-01-28");
    assert.equal(salary.nextDue({ frequency: "session" }, "2026-12-01", ["2026-12-03", "2026-12-01"]), "2026-12-01");
  });
  test("estimation selon l'unité convenue", () => {
    const ci = (date, from, to) => ({ date, arrivedAt: new Date(`${date}T${from}:00Z`), leftAt: to ? new Date(`${date}T${to}:00Z`) : null });
    const checkIns = [ci("2026-12-01", "07:00", "17:30"), ci("2026-12-02", "07:00", "17:00"), ci("2026-12-02", "18:00", null)];
    assert.deepEqual(salary.estimate({ unit: "month", agreedPrice: 60000, frequency: "monthly" }), { amount: 60000, basis: "month", quantity: 1, label: "Estimation, à vérifier ensemble" });
    assert.equal(salary.estimate({ unit: "month", agreedPrice: 52000, frequency: "weekly" }).amount, 12000);
    assert.deepEqual(salary.estimate({ unit: "hour", agreedPrice: 1000, frequency: "monthly", checkIns }).quantity, 20.5);
    assert.equal(salary.estimate({ unit: "hour", agreedPrice: 1000, frequency: "monthly", checkIns }).amount, 20500);
    assert.equal(salary.estimate({ unit: "day", agreedPrice: 5000, frequency: "monthly", checkIns }).amount, 10000);
    assert.equal(salary.estimate({ unit: "session", agreedPrice: 3000, frequency: "monthly", checkIns }).amount, 9000);
  });
});

describe("Validation des saisies", () => {
  const today = "2026-12-02";
  test("planning", () => {
    assert.equal(v.readPlan({ slots: [] }, today, {}).errors.slots, "Ajoutez au moins un créneau.");
    assert.equal(v.readPlan({ slots: [{ days: [], start: "07:00", end: "08:00" }] }, today, {}).errors.slots, "Choisissez au moins un jour.");
    assert.equal(v.readPlan({ slots: [{ days: [1], start: "7h", end: "08:00" }] }, today, {}).errors.slots, "Heure invalide (format HH:MM).");
    assert.equal(v.readPlan({ slots: [{ days: [1], start: "09:00", end: "08:00" }] }, today, {}).errors.slots, "L'heure de fin doit être après l'heure de début.");
    assert.equal(v.readPlan({ slots: [{ days: [1], start: "08:00", end: "08:10" }] }, today, {}).errors.slots, "Un créneau dure au moins 15 minutes.");
    assert.equal(v.readPlan({ slots: [{ days: [1, 2], start: "08:00", end: "12:00" }, { days: [2], start: "11:00", end: "13:00" }] }, today, {}).errors.slots, "Deux créneaux se chevauchent le même jour.");
    assert.equal(v.readPlan({ slots: [WEEKDAYS], effectiveFrom: "2026-12-01" }, today, {}).errors.effectiveFrom, "Date d'effet : aujourd'hui ou plus tard (90 jours maximum).");
    assert.equal(v.readPlan({ slots: Array(15).fill(WEEKDAYS) }, today, {}).errors.slots, "14 créneaux maximum.");
    const ok = v.readPlan({ slots: [{ days: ["3", 1, 1], start: "17:00", end: "19:00", subjects: [" Maths ", "Maths"] }] }, today, { allowSubjects: true });
    assert.deepEqual(ok.value, { slots: [{ days: [1, 3], start: "17:00", end: "19:00", subjects: ["Maths"] }], effectiveFrom: today });
    assert.deepEqual(v.readPlan({ slots: [{ days: [1], start: "17:00", end: "19:00", subjects: ["Maths"] }] }, today, {}).value.slots[0].subjects, []);
  });
  test("tâche", () => {
    const e = v.readTask({ title: "", date: "2026-12-01", time: "25:00", durationMin: 2, repeat: { kind: "days", days: [] }, icon: "rocket", reminder: "30", priority: "urgent", details: "x".repeat(501) }, today).errors;
    assert.deepEqual(e, {
      title: "Titre : 1 à 80 caractères.", details: "Précisions : 500 caractères maximum.", date: "Date passée : choisissez aujourd'hui ou plus tard.",
      time: "Heure invalide (format HH:MM).", durationMin: "Durée : entre 5 et 720 minutes.", repeat: "Choisissez au moins un jour.",
      priority: "Priorité invalide.", icon: "Pictogramme inconnu.", reminder: "Rappel invalide.",
    });
    const ok = v.readTask({ title: "  Donner   le bain ", date: today, time: null, repeat: { kind: "weekly", until: "2027-01-31" }, icon: "bath", reminder: "15", templateKey: "bain" }, today).value;
    assert.equal(ok.title, "Donner le bain");
    assert.equal(ok.time, null);
    assert.deepEqual(ok.repeat, { kind: "weekly", days: [], until: "2027-01-31" });
    assert.deepEqual(v.readTask({}, today, { partial: true }).errors, { task: "Rien à modifier." });
  });
  test("résumé du jour, fiche enfant, absence, salaire, suivi scolaire, préférences", () => {
    assert.equal(v.readLog({ meals: "trop" }, "nanny").errors.meals, "Repas : choix invalide.");
    assert.equal(v.readLog({}, "nanny").errors.log, "Remplissez au moins une rubrique.");
    assert.equal(v.readLog({ activities: ["jeux", "tv"] }, "nanny").errors.activities, "Activité inconnue.");
    assert.equal(v.readLog({ napMinutes: 700 }, "nanny").errors.napMinutes, "Sieste : entre 0 et 600 minutes.");
    assert.deepEqual(v.readLog({ homework: "partiel", notions: "Fractions" }, "tutor").value, { note: "", notions: "Fractions", homework: "partiel", difficulty: null });
    assert.equal(v.readChildren({ children: [] }).errors.children, "Ajoutez au moins un enfant.");
    const kids = v.readChildren({ children: [{ firstName: "Léa", age: 18, pickupPeople: [{ firstName: "Tata", relation: "tante 0701020304" }] }] }).errors;
    assert.equal(kids["children.0.age"], "Âge : entre 0 et 17 ans.");
    assert.match(kids["children.0.pickupPeople"], /sans numéro/);
    assert.equal(v.readAbsence({ kind: "absence", from: today, reason: "maladie" }, "family", today).forbidden, "Seul le prestataire déclare une absence.");
    assert.equal(v.readAbsence({ kind: "day_off", from: today }, "provider", today).forbidden, "Seule la famille déclare un jour off.");
    assert.equal(v.readAbsence({ kind: "absence", from: "2026-11-29", reason: "maladie" }, "provider", today).errors.from, "Absence : aujourd'hui, hier ou plus tard.");
    assert.equal(v.readAbsence({ kind: "leave", from: today, to: "2027-03-01" }, "provider", today).errors.to, "60 jours maximum.");
    assert.equal(v.readAbsence({ kind: "absence", from: today, reason: "flemme" }, "provider", today).errors.reason, "Motif invalide.");
    assert.equal(v.readSalarySchedule({ frequency: "monthly", dayOfMonth: 31 }).errors.dayOfMonth, "Jour du mois : entre 1 et 28.");
    assert.equal(v.readSalaryPayment({ dueDate: today, amount: 1.5, method: "cheque" }, today).errors.method, "Moyen de paiement invalide.");
    assert.equal(v.readSchoolEntry({ kind: "session", date: today, subject: "Maths", rating: 3 }, "family", today).forbidden, "Cette action est réservée au prestataire.");
    assert.equal(v.readSchoolEntry({ kind: "grade", date: today, subject: "Maths", score: 21, outOf: 20 }, "family", today).errors.score, "Note : entre 0 et 20.");
    assert.equal(v.readSchoolEntry({ kind: "grade", date: today, subject: "Maths", score: "12,5" }, "family", today).value.score, 12.5);
    assert.equal(v.readPreferences({ muted: ["tasks", "spam"] }).errors.muted, "Catégorie inconnue.");
    assert.equal(v.readWindow({ from: "2026-12-01", to: "2027-03-01" }, today).error, "Période trop longue (62 jours maximum).");
  });
  test("modèles de tâches : clés et pictogrammes connus", () => {
    assert.equal(v.TEMPLATES.nanny.length, 10);
    assert.equal(v.TEMPLATES.tutor.length, 7);
    for (const x of [...v.TEMPLATES.nanny, ...v.TEMPLATES.tutor]) assert.ok(v.ICONS.includes(x.icon), x.key);
  });
});

describe("Fiche enfant : chiffrement AES-256-GCM avec clé dédiée", () => {
  const saved = { ...process.env };
  const restore = () => { for (const k of ["CHILD_DATA_KEY", "NODE_ENV"]) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } };
  test("aller-retour, liaison à la mission, falsification détectée", () => {
    process.env.CHILD_DATA_KEY = "a".repeat(64);
    try {
      const data = [{ firstName: "Léa", allergies: "Arachide" }];
      const c = encryptChild(data, "64b0000000000000000000f2");
      assert.ok(c.startsWith("v1.") && !c.includes("Arachide"));
      assert.deepEqual(decryptChild(c, "64b0000000000000000000f2"), data);
      assert.equal(decryptChild(c, "64b0000000000000000000f3"), null, "copié dans une autre mission");
      const parts = c.split(".");
      parts[3] = Buffer.from("trafiqué").toString("base64");
      assert.equal(decryptChild(parts.join("."), "64b0000000000000000000f2"), null);
      process.env.CHILD_DATA_KEY = "b".repeat(64);
      assert.equal(decryptChild(c, "64b0000000000000000000f2"), null, "autre clé");
    } finally { restore(); }
  });
  test("clé absente : dérivée en développement, refusée en production", () => {
    delete process.env.CHILD_DATA_KEY;
    try {
      const c = encryptChild({ a: 1 }, "x");
      assert.deepEqual(decryptChild(c, "x"), { a: 1 });
      process.env.NODE_ENV = "production";
      assert.throws(() => encryptChild({ a: 1 }, "x"), /CHILD_DATA_KEY/);
    } finally { restore(); }
  });
  test("config/env.js : CHILD_DATA_KEY obligatoire (≥ 32 octets, distincte) en production", () => {
    const { checkEnv } = require("../config/env");
    const keys = ["NODE_ENV", "CHILD_DATA_KEY", "JWT_SECRET", "CHAT_ENCRYPTION_KEY"];
    const before = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      process.env.NODE_ENV = "production";
      process.env.CHAT_ENCRYPTION_KEY = "c".repeat(64);
      delete process.env.CHILD_DATA_KEY;
      assert.ok(checkEnv().some((p) => p.startsWith("CHILD_DATA_KEY doit faire au moins 32 octets")));
      process.env.CHILD_DATA_KEY = "c".repeat(64);
      assert.ok(checkEnv().some((p) => p === "CHILD_DATA_KEY doit être différente des autres clés"));
      process.env.CHILD_DATA_KEY = "d".repeat(64);
      assert.ok(!checkEnv().some((p) => p.startsWith("CHILD_DATA_KEY")));
      process.env.NODE_ENV = "development";
      delete process.env.CHILD_DATA_KEY;
      assert.ok(!checkEnv().some((p) => p.startsWith("CHILD_DATA_KEY")));
    } finally {
      for (const [k, val] of Object.entries(before)) { if (val === undefined) delete process.env[k]; else process.env[k] = val; }
    }
  });
});

describe("Suivi scolaire", () => {
  test("bilan mensuel : séances, moyenne, tendance, notes, priorités", () => {
    const e = (date, subject, rating) => ({ kind: "session", date, subject, rating });
    const r = school.buildReport({
      month: "2026-11",
      subjects: [{ name: "Maths", objectives: "Maîtriser les fractions" }, { name: "Français", objectives: "" }],
      entries: [e("2026-11-03", "Maths", 1), e("2026-11-10", "Maths", 2), e("2026-11-17", "Maths", 3), e("2026-11-24", "Maths", 4),
        e("2026-11-05", "Français", 2), e("2026-11-12", "Français", 2), e("2026-10-30", "Maths", 4),
        { kind: "grade", date: "2026-11-20", subject: "Maths", score: 14, outOf: 20, label: "Contrôle" }],
    });
    assert.equal(r.sessions, 6);
    const maths = r.bySubject.find((s) => s.subject === "Maths");
    assert.deepEqual([maths.sessions, maths.avgRating, maths.trend, maths.grades.length], [4, 2.5, "up", 1]);
    const fr = r.bySubject.find((s) => s.subject === "Français");
    assert.deepEqual([fr.avgRating, fr.trend], [2, "stable"]);
    assert.deepEqual(r.priorities, ["Renforcer Français : séances difficiles ce mois-ci.", "Objectif en Maths : Maîtriser les fractions"]);
  });
  test("calendrier scolaire ivoirien 2026-2027 : versionné et indicatif", () => {
    const c = schoolCalendar.current();
    assert.equal(c.schoolYear, "2026-2027");
    assert.equal(c.indicative, true);
    assert.match(c.notice, /indicatives/);
    for (const k of ["rentree", "noel", "paques", "cepe", "bepc", "bac", "fin_annee"]) assert.ok(c.events.some((e) => e.key === k), k);
    for (const e of c.events) assert.ok(t.isDate(e.from) && t.isDate(e.to) && e.from <= e.to, e.key);
    assert.deepEqual(schoolCalendar.eventsBetween("2026-12-20", "2026-12-21").map((e) => e.key), ["noel"]);
  });
});
