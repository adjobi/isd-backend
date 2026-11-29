// Planificateur interne du calendrier : verrou multi-instance, idempotence, rappels
// (matin, tâche, créneau non pointé, résumé, salaire), bilan scolaire, verrouillage, purge.
// Base en mémoire (test/support/memoryDb.js) : aucune connexion à MongoDB.
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { MemoryDb } = require("./support/memoryDb");
const scheduler = require("../services/calendar/scheduler");

const M = (n) => require(`../models/${n}`);
const MODELS = ["Contract", "Notification", "MissionCalendar", "PlanException", "MissionTask", "TaskOccurrence", "CheckIn", "DailyLog", "ChildSheet",
  "Absence", "SalaryPayment", "SchoolEntry", "SchoolReport", "CalendarPreference", "SchedulerLock", "ReminderLog"].map(M);
const [Contract, Notification, MissionCalendar, , MissionTask, , CheckIn, DailyLog, ChildSheet, , SalaryPayment, SchoolEntry, SchoolReport, CalendarPreference, SchedulerLock] = MODELS;

const FAMILY = "64b0000000000000000000a1";
const PROVIDER = "64b0000000000000000000c1";
const OFFER = "64b0000000000000000000b1";
const CONTRACT = "64b0000000000000000000f2";
const DAY = 86400000;

let db;
let emitted;
const io = { to: (room) => ({ emit: (event, data) => emitted.push({ room, event, data }) }) };
function setup({ contract = {}, serviceType = "nanny" } = {}) {
  db = new MemoryDb();
  for (const Model of MODELS) db.install(Model);
  emitted = [];
  db.seed(Contract, {
    _id: CONTRACT, offerId: OFFER, invoiceId: "64b0000000000000000000f1", family: FAMILY, provider: PROVIDER,
    terms: { family: { firstName: "Marie" }, provider: { firstName: "Awa" }, serviceType, agreedPrice: 60000, unit: "month", startDate: new Date("2026-11-02T00:00:00Z") },
    acceptedAt: { family: new Date("2026-11-01"), provider: new Date("2026-11-01") }, endedAt: null, ...contract,
  });
  db.seed(MissionCalendar, {
    contractId: CONTRACT, offerId: OFFER, family: FAMILY, provider: PROVIDER, pending: null,
    versions: [{ slots: [{ days: [1, 2, 3, 4, 5], start: "07:00", end: "17:00", subjects: [] }], effectiveFrom: "2026-11-02", proposedBy: "family", confirmedAt: new Date("2026-11-01") }],
  });
}
const setSalary = () => MissionCalendar.updateOne({ contractId: CONTRACT }, { $set: { salary: { frequency: "monthly", dayOfMonth: 2, weekday: null, setAt: new Date("2026-11-20") } } });
const run = (iso) => scheduler.tick(io, new Date(iso), { force: true });
const titles = (userId) => db.all(Notification).filter((n) => n.userId === userId).map((n) => n.title);

afterEach(() => mock.restoreAll());

describe("Planificateur du calendrier", () => {
  test("jamais lancé automatiquement pendant les tests", () => {
    assert.equal(scheduler.start(io), null);
  });

  test("verrou en base : une autre instance qui le détient bloque ; libéré après le passage", async () => {
    setup();
    db.seed(SchedulerLock, { _id: "calendar", owner: "autre-instance", until: new Date("2026-12-02T06:31:00Z") });
    const blocked = await run("2026-12-02T06:30:00Z");
    assert.equal(blocked.ran, false);
    assert.deepEqual(titles(FAMILY), []);
    const after = await run("2026-12-02T06:32:00Z"); // verrou expiré
    assert.equal(after.ran, true);
    assert.equal(db.all(SchedulerLock)[0].until.getTime(), 0, "verrou libéré");
  });

  test("récapitulatif du matin à 6:30, une seule fois (idempotent, même après redémarrage)", async () => {
    setup();
    db.seed(MissionTask, { contractId: CONTRACT, offerId: OFFER, title: "Bain", date: "2026-12-02", time: "18:00", icon: "bath", repeat: { kind: "none" } });
    await run("2026-12-02T06:20:00Z");
    assert.deepEqual(titles(FAMILY), [], "pas avant 6:30");
    await run("2026-12-02T06:30:00Z");
    await run("2026-12-02T06:31:00Z");
    const morning = db.all(Notification).filter((n) => n.title === "Aujourd'hui");
    assert.equal(morning.length, 2, "un par partie");
    assert.equal(morning[0].message, "Aujourd'hui : 1 créneau (07 h 00–17 h 00), 1 tâche.");
    assert.equal(morning[0].metadata.category, "morning");
  });

  test("rappel de tâche 15 min avant puis « en retard » ; heures calmes et catégorie coupée respectées", async () => {
    setup();
    db.seed(MissionTask, [
      { contractId: CONTRACT, offerId: OFFER, title: "Goûter", date: "2026-12-02", time: "16:00", durationMin: 15, icon: "meal", reminder: "15", repeat: { kind: "none" } },
      { contractId: CONTRACT, offerId: OFFER, title: "Coucher", date: "2026-12-02", time: "21:30", icon: "bedtime", reminder: "at", repeat: { kind: "none" } },
    ]);
    await run("2026-12-02T15:44:00Z");
    assert.ok(!titles(PROVIDER).includes("Rappel : Goûter"));
    await run("2026-12-02T15:45:00Z");
    await run("2026-12-02T15:46:00Z");
    assert.equal(titles(PROVIDER).filter((x) => x === "Rappel : Goûter").length, 1);
    await run("2026-12-02T16:16:00Z");
    assert.ok(titles(PROVIDER).includes("Tâche en retard"));
    await run("2026-12-02T21:30:00Z");
    assert.ok(!titles(PROVIDER).includes("Rappel : Coucher"), "heures calmes 21:00–6:00");
    setup();
    db.seed(CalendarPreference, { userId: PROVIDER, muted: ["tasks"] });
    db.seed(MissionTask, { contractId: CONTRACT, offerId: OFFER, title: "Goûter", date: "2026-12-02", time: "16:00", icon: "meal", reminder: "at", repeat: { kind: "none" } });
    await run("2026-12-02T16:00:00Z");
    assert.ok(!titles(PROVIDER).includes("Rappel : Goûter"), "catégorie coupée");
  });

  test("créneau non pointé à +15 min (famille), puis résumé du jour à remplir (prestataire)", async () => {
    setup();
    await run("2026-12-02T07:10:00Z");
    assert.ok(!titles(FAMILY).includes("Créneau non pointé"));
    await run("2026-12-02T07:15:00Z");
    await run("2026-12-02T07:20:00Z");
    assert.equal(titles(FAMILY).filter((x) => x === "Créneau non pointé").length, 1);
    db.seed(CheckIn, { contractId: CONTRACT, offerId: OFFER, date: "2026-12-03", slotStart: "07:00", slotEnd: "17:00", arrivedAt: new Date("2026-12-03T07:00:00Z") });
    await run("2026-12-03T07:20:00Z");
    assert.equal(titles(FAMILY).filter((x) => x === "Créneau non pointé").length, 1, "pointé : rien");
    await run("2026-12-03T17:30:00Z");
    await run("2026-12-03T17:40:00Z");
    assert.equal(titles(PROVIDER).filter((x) => x === "Résumé du jour à remplir").length, 1);
    db.seed(DailyLog, { contractId: CONTRACT, offerId: OFFER, date: "2026-12-04", kind: "nanny", note: "ok" });
    db.seed(CheckIn, { contractId: CONTRACT, offerId: OFFER, date: "2026-12-04", slotStart: "07:00", slotEnd: "17:00", arrivedAt: new Date("2026-12-04T07:00:00Z") });
    await run("2026-12-04T17:30:00Z");
    assert.equal(titles(PROVIDER).filter((x) => x === "Résumé du jour à remplir").length, 1, "déjà rempli");
  });

  test("échéance du salaire : J-2 et J à 8:00 ; rien si le versement est déclaré", async () => {
    setup();
    setSalary();
    await run("2026-11-30T07:59:00Z");
    assert.ok(!titles(FAMILY).includes("Salaire à verser dans 2 jours"));
    await run("2026-11-30T08:00:00Z");
    const j2 = db.all(Notification).find((n) => n.title === "Salaire à verser dans 2 jours");
    assert.equal(j2.userId, FAMILY);
    assert.match(j2.message, /Estimation : 60\s000 FCFA, à vérifier ensemble\. ISD n'intervient pas dans ce paiement\./);
    await run("2026-12-02T08:00:00Z");
    assert.ok(titles(FAMILY).includes("Salaire à verser aujourd'hui"));
    assert.ok(!titles(PROVIDER).some((x) => x.startsWith("Salaire")));
    setup();
    setSalary();
    db.seed(SalaryPayment, { contractId: CONTRACT, offerId: OFFER, dueDate: "2026-12-02", amount: 60000, method: "cash", paidOn: "2026-11-30", declaredAt: new Date(), status: "declared" });
    await run("2026-12-02T08:00:00Z");
    assert.ok(!titles(FAMILY).includes("Salaire à verser aujourd'hui"));
  });

  test("bilan scolaire mensuel le 1er à 8:00, une seule fois", async () => {
    setup({ serviceType: "tutor" });
    db.seed(SchoolEntry, [
      { contractId: CONTRACT, offerId: OFFER, kind: "session", date: "2026-11-10", subject: "Maths", rating: 2, by: "provider" },
      { contractId: CONTRACT, offerId: OFFER, kind: "session", date: "2026-11-24", subject: "Maths", rating: 4, by: "provider" },
    ]);
    await run("2026-12-01T08:00:00Z");
    await run("2026-12-01T08:01:00Z");
    const reports = db.all(SchoolReport);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].month, "2026-11");
    assert.equal(reports[0].sessions, 2);
    const n = db.all(Notification).filter((x) => x.title === "Bilan du mois");
    assert.equal(n.length, 2);
    assert.match(n[0].message, /^2 séances en novembre\./);
  });

  test("préavis arrivé à terme : mission:locked émis une fois aux deux parties ; plus de rappels", async () => {
    setup({ contract: { endedAt: new Date("2026-12-02T00:00:00Z"), endReason: "notice" } });
    await run("2026-12-02T07:20:00Z");
    await run("2026-12-02T07:21:00Z");
    const locked = emitted.filter((e) => e.event === "mission:locked");
    assert.deepEqual(locked.map((e) => e.room).sort(), [`user:${FAMILY}`, `user:${PROVIDER}`]);
    assert.deepEqual(locked[0].data, { offerId: OFFER });
    assert.deepEqual(db.all(Notification), []);
  });

  test("fiche enfant supprimée 30 jours après la fin effective, pas avant", async () => {
    setup({ contract: { endedAt: new Date("2026-11-01T00:00:00Z") } });
    db.seed(ChildSheet, { contractId: CONTRACT, offerId: OFFER, data: "v1.x.y.z", consentAt: new Date(), consentVersion: "2026-11" });
    assert.equal(await scheduler.purgeChildSheets(new Date("2026-11-30T23:59:00Z")), 0);
    assert.equal(db.all(ChildSheet).length, 1);
    assert.equal(await scheduler.purgeChildSheets(new Date("2026-12-01T00:00:00Z")), 1);
    assert.equal(db.all(ChildSheet).length, 0);
    db.seed(ChildSheet, { contractId: "64b0000000000000000000ff", offerId: OFFER, data: "v1.x.y.z", consentAt: new Date(), consentVersion: "2026-11" });
    const stats = await run("2026-12-02T12:00:00Z");
    assert.equal(stats.purged, 1, "mission disparue : supprimée");
  });

  test("pas d'échéance fixée par la famille : aucun rappel de salaire", async () => {
    setup();
    await run("2026-11-30T08:00:00Z");
    await run("2026-12-02T08:00:00Z");
    assert.ok(!db.all(Notification).some((n) => n.metadata.category === "salary"));
  });

  test("planning non confirmé (proposition seule) : ni récapitulatif de créneaux, ni créneau non pointé, ni résumé à remplir", async () => {
    setup();
    await MissionCalendar.updateOne({ contractId: CONTRACT }, { $set: { versions: [], pending: { slots: [{ days: [1, 2, 3, 4, 5], start: "07:00", end: "17:00", subjects: [] }], effectiveFrom: "2026-11-30", by: "family", at: new Date() } } });
    db.seed(CheckIn, { contractId: CONTRACT, offerId: OFFER, date: "2026-12-02", slotStart: "07:00", slotEnd: "17:00", arrivedAt: new Date("2026-12-02T07:00:00Z") });
    for (const iso of ["2026-12-02T06:30:00Z", "2026-12-02T07:15:00Z", "2026-12-02T17:30:00Z"]) await run(iso);
    assert.deepEqual(db.all(Notification), []);
  });

  test("aucun calendrier pour la mission : rien n'est envoyé", async () => {
    setup();
    await MissionCalendar.deleteMany({});
    for (const iso of ["2026-11-30T08:00:00Z", "2026-12-02T06:30:00Z", "2026-12-02T07:15:00Z", "2026-12-02T08:00:00Z", "2026-12-02T17:30:00Z"]) await run(iso);
    assert.deepEqual(db.all(Notification), []);
  });

  test("planning non confirmé mais tâche créée : la tâche est rappelée (et seule au récapitulatif)", async () => {
    setup();
    await MissionCalendar.updateOne({ contractId: CONTRACT }, { $set: { versions: [] } });
    db.seed(MissionTask, { contractId: CONTRACT, offerId: OFFER, title: "Goûter", date: "2026-12-02", time: "16:00", icon: "meal", reminder: "at", repeat: { kind: "none" } });
    await run("2026-12-02T06:30:00Z");
    await run("2026-12-02T16:00:00Z");
    const msgs = db.all(Notification).map((n) => [n.title, n.message]);
    assert.ok(msgs.some(([title, m]) => title === "Aujourd'hui" && m === "Aujourd'hui : 1 tâche."));
    assert.ok(msgs.some(([title]) => title === "Rappel : Goûter"));
    assert.ok(!msgs.some(([title]) => title === "Créneau non pointé"));
  });

  test("tâche « dans la journée » : en retard 30 min après le dernier créneau, ou à 20:00 sans créneau", async () => {
    setup();
    db.seed(MissionTask, [
      { contractId: CONTRACT, offerId: OFFER, title: "Ranger la chambre", date: "2026-12-02", time: null, icon: "tidy", repeat: { kind: "none" } },
      { contractId: CONTRACT, offerId: OFFER, title: "Lessive", date: "2026-12-05", time: null, icon: "task", repeat: { kind: "none" } }, // samedi
    ]);
    await run("2026-12-02T17:29:00Z");
    assert.ok(!titles(PROVIDER).includes("Tâche en retard"));
    await run("2026-12-02T17:30:00Z");
    await run("2026-12-02T17:31:00Z");
    assert.equal(titles(PROVIDER).filter((x) => x === "Tâche en retard").length, 1);
    await run("2026-12-05T19:59:00Z");
    assert.equal(titles(PROVIDER).filter((x) => x === "Tâche en retard").length, 1);
    await run("2026-12-05T20:00:00Z");
    assert.equal(titles(PROVIDER).filter((x) => x === "Tâche en retard").length, 2);
    const task = { time: null, dueAt: new Date("2026-12-02T23:59:00Z") };
    assert.equal(scheduler.lateAlertAt(task, [{ start: "08:00", end: "12:00" }, { start: "14:00", end: "18:15" }], "2026-12-02").toISOString(), "2026-12-02T18:45:00.000Z");
    assert.equal(scheduler.lateAlertAt({ time: "10:00", dueAt: new Date("2026-12-02T10:30:00Z") }, [], "2026-12-02").toISOString(), "2026-12-02T10:30:00.000Z");
  });

  test("tâche « dans la journée » : pas d'alerte pendant les heures calmes de l'utilisateur", async () => {
    setup();
    db.seed(CalendarPreference, { userId: PROVIDER, muted: [], quietHours: { start: "19:00", end: "06:00" } });
    db.seed(MissionTask, { contractId: CONTRACT, offerId: OFFER, title: "Lessive", date: "2026-12-05", time: null, icon: "task", repeat: { kind: "none" } });
    await run("2026-12-05T20:00:00Z");
    assert.ok(!titles(PROVIDER).includes("Tâche en retard"));
  });
});
