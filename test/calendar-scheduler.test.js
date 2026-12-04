// Planificateur interne du calendrier : verrou multi-instance, idempotence, rappels
// (matin, tâche, créneau non pointé, résumé, salaire), bilan scolaire, verrouillage, purge.
// Base en mémoire (test/support/memoryDb.js) : aucune connexion à MongoDB.
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { MemoryDb } = require("./support/memoryDb");
const scheduler = require("../services/calendar/scheduler");

const M = (n) => require(`../models/${n}`);
const MODELS = ["Contract", "Invoice", "Notification", "MissionCalendar", "PlanException", "MissionTask", "TaskOccurrence", "CheckIn", "DailyLog", "ChildSheet",
  "Absence", "SalaryPayment", "SchoolEntry", "SchoolReport", "CalendarPreference", "SchedulerLock", "ReminderLog",
  // Contacts de confiance (rappels et purge du même planificateur) : aussi en mémoire.
  "User", "TrustCheck"].map(M);
const [Contract, Invoice, Notification, MissionCalendar, , MissionTask, , CheckIn, DailyLog, ChildSheet, , SalaryPayment, SchoolEntry, SchoolReport, CalendarPreference, SchedulerLock, ReminderLog] = MODELS;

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
  db.seed(Invoice, { _id: "64b0000000000000000000f1", offerId: OFFER, family: FAMILY, provider: PROVIDER, status: "paid", reference: "ISD-SCH1", amount: 12000 });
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
    const forProvider = morning.find((n) => String(n.userId) === String(PROVIDER));
    assert.equal(forProvider.message, "Aujourd'hui : 1 créneau (Famille Marie 07 h 00–17 h 00), 1 tâche.", "le prestataire sait pour quelle famille");
  });

  test("rappel de tâche 15 min avant puis « en retard » ; heures calmes et catégorie coupée respectées", async () => {
    setup();
    db.seed(MissionTask, [
      { contractId: CONTRACT, offerId: OFFER, title: "Goûter", date: "2026-12-02", time: "16:00", durationMin: 15, icon: "meal", reminder: "15", repeat: { kind: "none" } },
      { contractId: CONTRACT, offerId: OFFER, title: "Coucher", date: "2026-12-02", time: "21:30", icon: "bedtime", reminder: "at", repeat: { kind: "none" } },
    ]);
    await run("2026-12-02T15:44:00Z");
    assert.ok(!titles(PROVIDER).includes("Rappel de tâche"));
    await run("2026-12-02T15:45:00Z");
    await run("2026-12-02T15:46:00Z");
    const reminders = db.all(Notification).filter((n) => n.title === "Rappel de tâche");
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].message, "Famille Marie : une tâche est prévue à 16 h 00.", "neutre : jamais le titre");
    await run("2026-12-02T16:16:00Z");
    assert.ok(titles(PROVIDER).includes("Tâche en retard"));
    await run("2026-12-02T21:30:00Z");
    assert.equal(titles(PROVIDER).filter((x) => x === "Rappel de tâche").length, 1, "heures calmes 21:00–6:00");
    setup();
    db.seed(CalendarPreference, { userId: PROVIDER, muted: ["tasks"] });
    db.seed(MissionTask, { contractId: CONTRACT, offerId: OFFER, title: "Goûter", date: "2026-12-02", time: "16:00", icon: "meal", reminder: "at", repeat: { kind: "none" } });
    await run("2026-12-02T16:00:00Z");
    assert.ok(!titles(PROVIDER).includes("Rappel de tâche"), "catégorie coupée");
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
    assert.equal(j2.message, "Le salaire de Awa est attendu le mercredi 2 décembre. Une fois payé, appuyez sur « J'ai versé le salaire » dans l'écran Salaire. ISD n'intervient pas dans ce paiement.");
    assert.doesNotMatch(j2.message, /\d{2}\s?000|FCFA/, "jamais de montant");
    await run("2026-12-02T08:00:00Z");
    assert.ok(titles(FAMILY).includes("Salaire à verser aujourd'hui"));
    assert.ok(!titles(PROVIDER).includes("Salaire à verser aujourd'hui"), "le rappel « à verser » ne va qu'à la famille");
    setup();
    setSalary();
    db.seed(SalaryPayment, { contractId: CONTRACT, offerId: OFFER, dueDate: "2026-12-02", amount: 60000, method: "cash", paidOn: "2026-11-30", declaredAt: new Date(), status: "declared" });
    await run("2026-12-02T08:00:00Z");
    assert.ok(!titles(FAMILY).includes("Salaire à verser aujourd'hui"));
    assert.ok(!titles(PROVIDER).includes("Votre salaire est attendu aujourd'hui"), "déjà déclaré : rien à attendre");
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
    assert.equal(n[0].message, "Le bilan de novembre est disponible dans « Ma semaine ».");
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

  test("pas d'échéance fixée par la famille : rappels sur l'échéance par défaut (jour du mois du début)", async () => {
    setup(); // début le 2 novembre → échéance par défaut le 2 de chaque mois
    await run("2026-11-30T08:00:00Z");
    assert.ok(titles(FAMILY).includes("Salaire à verser dans 2 jours"));
    await run("2026-12-02T08:00:00Z");
    assert.ok(titles(FAMILY).includes("Salaire à verser aujourd'hui"));
    assert.ok(titles(PROVIDER).includes("Votre salaire est attendu aujourd'hui"));
  });

  test("solde de fin de mission : rappels à J-2 et le dernier jour travaillé, même hors échéance habituelle", async () => {
    // Échéance le 2 ; fin convenue : dernier jour le 17 décembre (fin à minuit le 18).
    setup({ contract: { endedAt: new Date("2026-12-18T00:00:00Z"), endReason: "mutual" } });
    setSalary();
    await run("2026-12-15T08:00:00Z");
    assert.ok(titles(FAMILY).includes("Salaire à verser dans 2 jours"));
    await run("2026-12-17T08:00:00Z");
    assert.ok(titles(FAMILY).includes("Salaire à verser aujourd'hui"));
    assert.ok(titles(PROVIDER).includes("Votre salaire est attendu aujourd'hui"));
    const n = db.all(Notification).find((x) => x.title === "Salaire à verser aujourd'hui");
    assert.match(n.message, /jeudi 17 décembre/);
    assert.doesNotMatch(n.message, /\d{2}[\s\u00a0\u202f.]?\d{3}/, "jamais de montant");
  });

  test("le jour J, le prestataire sait que son salaire est attendu et ce qui va suivre", async () => {
    setup();
    setSalary();
    await run("2026-12-02T07:59:00Z");
    assert.ok(!titles(PROVIDER).includes("Votre salaire est attendu aujourd'hui"), "pas avant 8:00");
    await run("2026-12-02T08:00:00Z");
    await run("2026-12-02T08:01:00Z");
    const n = db.all(Notification).filter((x) => x.title === "Votre salaire est attendu aujourd'hui");
    assert.equal(n.length, 1, "une seule fois");
    assert.equal(n[0].userId, PROVIDER);
    assert.equal(n[0].message, "Famille Marie doit vous verser votre salaire aujourd'hui. Dès qu'elle l'indique, une alerte vous demandera de confirmer la réception.");
    assert.equal(n[0].metadata.category, "salary");
  });

  test("J+2 sans déclaration : « Salaire en retard » (famille) et relance du prestataire, une seule fois", async () => {
    setup();
    setSalary();
    await run("2026-12-04T07:59:00Z");
    assert.ok(!titles(FAMILY).includes("Salaire en retard"), "pas avant 8:00");
    await run("2026-12-04T08:00:00Z");
    await run("2026-12-04T09:00:00Z");
    const late = db.all(Notification).filter((x) => x.title === "Salaire en retard");
    assert.equal(late.length, 1);
    assert.equal(late[0].userId, FAMILY);
    assert.equal(late[0].priority, "high");
    assert.equal(late[0].message, "Le salaire de Awa était attendu le mercredi 2 décembre. Si vous l'avez déjà payé, appuyez sur « J'ai versé le salaire » dans l'écran Salaire ; sinon, prévenez Awa dans le chat.");
    const p = db.all(Notification).filter((x) => x.title === "Salaire pas encore indiqué comme versé");
    assert.equal(p.length, 1);
    assert.equal(p[0].userId, PROVIDER);
    assert.equal(p[0].message, "Votre salaire était attendu le mercredi 2 décembre. Parlez-en avec Famille Marie dans le chat ; en cas de souci, contactez l'aide ISD.");
    // Versement déclaré (même en retard) : plus de relance.
    setup();
    setSalary();
    db.seed(SalaryPayment, { contractId: CONTRACT, offerId: OFFER, dueDate: "2026-12-02", amount: 60000, method: "cash", paidOn: "2026-12-03", declaredAt: new Date("2026-12-03T10:00:00Z"), status: "declared" });
    await run("2026-12-04T08:00:00Z");
    assert.ok(!titles(FAMILY).includes("Salaire en retard"));
    assert.ok(!titles(PROVIDER).includes("Salaire pas encore indiqué comme versé"));
  });

  test("pas de relance « en retard » pour une échéance avant le début de la mission", async () => {
    setup({ contract: { terms: { family: { firstName: "Marie" }, provider: { firstName: "Awa" }, serviceType: "nanny", agreedPrice: 60000, unit: "month", startDate: new Date("2026-12-03T00:00:00Z") } } });
    setSalary(); // échéance le 2 : avant le début (3 décembre)
    await run("2026-12-04T08:00:00Z");
    assert.ok(!db.all(Notification).some((n) => n.metadata.category === "salary"));
  });

  test("versement déclaré sans réponse depuis 2 jours : le prestataire est invité à confirmer, une seule fois", async () => {
    setup();
    setSalary();
    db.seed(SalaryPayment, { _id: "64b0000000000000000000e9", contractId: CONTRACT, offerId: OFFER, dueDate: "2026-12-02", amount: 60000, method: "cash", paidOn: "2026-12-02", declaredAt: new Date("2026-12-02T09:00:00Z"), status: "declared" });
    await run("2026-12-04T08:30:00Z");
    assert.ok(!titles(PROVIDER).includes("Confirmez la réception de votre salaire"), "moins de 2 jours");
    await run("2026-12-04T09:00:00Z");
    await run("2026-12-04T10:00:00Z");
    const n = db.all(Notification).filter((x) => x.title === "Confirmez la réception de votre salaire");
    assert.equal(n.length, 1);
    assert.equal(n[0].userId, PROVIDER);
    assert.equal(n[0].message, "Famille Marie indique avoir versé votre salaire (échéance du mercredi 2 décembre). Ouvrez l'écran Salaire et appuyez sur « Oui, je l'ai reçu » ou sur « Je n'ai pas reçu ».");
    // Déjà confirmé : rien.
    setup();
    setSalary();
    db.seed(SalaryPayment, { contractId: CONTRACT, offerId: OFFER, dueDate: "2026-12-02", amount: 60000, method: "cash", paidOn: "2026-12-02", declaredAt: new Date("2026-12-02T09:00:00Z"), status: "received" });
    await run("2026-12-04T09:00:00Z");
    assert.ok(!titles(PROVIDER).includes("Confirmez la réception de votre salaire"));
  });

  test("rappels de salaire : jamais de montant, et catégorie coupée respectée", async () => {
    setup();
    setSalary();
    db.seed(SalaryPayment, { contractId: CONTRACT, offerId: OFFER, dueDate: "2026-11-02", amount: 61234, method: "cash", paidOn: "2026-11-02", declaredAt: new Date("2026-11-02T09:00:00Z"), status: "declared" });
    for (const iso of ["2026-11-30T08:00:00Z", "2026-12-02T08:00:00Z", "2026-12-04T08:00:00Z"]) await run(iso);
    const salaryNotes = db.all(Notification).filter((n) => n.metadata.category === "salary");
    assert.ok(salaryNotes.length >= 5);
    assert.doesNotMatch(JSON.stringify([salaryNotes, emitted]), /FCFA|60\s?000|61[\s\u00a0\u202f.,]?234/);
    setup();
    setSalary();
    db.seed(CalendarPreference, { userId: PROVIDER, muted: ["salary"] });
    await run("2026-12-02T08:00:00Z");
    await run("2026-12-04T08:00:00Z");
    assert.ok(!titles(PROVIDER).some((x) => /salaire/i.test(x)), "catégorie coupée par le prestataire");
    assert.ok(titles(FAMILY).includes("Salaire en retard"), "la famille garde ses rappels");
  });

  test("planning non confirmé (proposition seule) : ni récapitulatif de créneaux, ni créneau non pointé, ni résumé à remplir", async () => {
    setup();
    await MissionCalendar.updateOne({ contractId: CONTRACT }, { $set: { versions: [], pending: { slots: [{ days: [1, 2, 3, 4, 5], start: "07:00", end: "17:00", subjects: [] }], effectiveFrom: "2026-11-30", by: "family", at: new Date() } } });
    db.seed(CheckIn, { contractId: CONTRACT, offerId: OFFER, date: "2026-12-02", slotStart: "07:00", slotEnd: "17:00", arrivedAt: new Date("2026-12-02T07:00:00Z") });
    for (const iso of ["2026-12-02T06:30:00Z", "2026-12-02T07:15:00Z", "2026-12-02T17:30:00Z"]) await run(iso);
    // Le salaire ne dépend pas du planning : ses rappels suivent l'échéance (fixée ou par défaut).
    assert.deepEqual(db.all(Notification).filter((n) => n.metadata.category !== "salary"), []);
  });

  test("aucun calendrier pour la mission : seuls les rappels de salaire (échéance par défaut) sont envoyés", async () => {
    setup();
    await MissionCalendar.deleteMany({});
    for (const iso of ["2026-11-30T08:00:00Z", "2026-12-02T06:30:00Z", "2026-12-02T07:15:00Z", "2026-12-02T08:00:00Z", "2026-12-02T17:30:00Z"]) await run(iso);
    assert.deepEqual(db.all(Notification).filter((n) => n.metadata.category !== "salary"), []);
    assert.deepEqual(titles(FAMILY).sort(), ["Salaire à verser aujourd'hui", "Salaire à verser dans 2 jours"]);
    assert.deepEqual(titles(PROVIDER), ["Votre salaire est attendu aujourd'hui"]);
  });

  test("planning non confirmé mais tâche créée : la tâche est rappelée (et seule au récapitulatif)", async () => {
    setup();
    await MissionCalendar.updateOne({ contractId: CONTRACT }, { $set: { versions: [] } });
    db.seed(MissionTask, { contractId: CONTRACT, offerId: OFFER, title: "Goûter", date: "2026-12-02", time: "16:00", icon: "meal", reminder: "at", repeat: { kind: "none" } });
    await run("2026-12-02T06:30:00Z");
    await run("2026-12-02T16:00:00Z");
    const msgs = db.all(Notification).map((n) => [n.title, n.message]);
    assert.ok(msgs.some(([title, m]) => title === "Aujourd'hui" && m === "Aujourd'hui : 1 tâche."));
    assert.ok(msgs.some(([title]) => title === "Rappel de tâche"));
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

  test("bilan scolaire : heures calmes respectées, envoyé plus tard dans la journée (clé par destinataire)", async () => {
    setup({ serviceType: "tutor" });
    db.seed(CalendarPreference, { userId: FAMILY, quietHours: { start: "07:00", end: "09:00" } });
    db.seed(SchoolEntry, { contractId: CONTRACT, offerId: OFFER, kind: "session", date: "2026-11-10", subject: "Maths", rating: 3, by: "provider" });
    await run("2026-12-01T08:00:00Z");
    const bilan = (id) => titles(id).filter((x) => x === "Bilan du mois").length;
    assert.equal(bilan(FAMILY), 0, "heures calmes de la famille");
    assert.equal(bilan(PROVIDER), 1);
    await run("2026-12-01T09:05:00Z");
    await run("2026-12-01T09:06:00Z");
    assert.equal(bilan(FAMILY), 1);
    assert.equal(bilan(PROVIDER), 1);
    assert.equal(db.all(SchoolReport).length, 1);
  });

  test("envoi échoué : la clé est rendue, le rappel repart au passage suivant", async () => {
    setup();
    db.seed(MissionTask, { contractId: CONTRACT, offerId: OFFER, title: "Goûter", date: "2026-12-02", time: "16:00", icon: "meal", reminder: "at", repeat: { kind: "none" } });
    const create = Notification.create;
    let fail = true;
    mock.method(Notification, "create", async (doc) => { if (fail) { const e = new Error("panne"); e.name = "MongoNetworkError"; throw e; } return create(doc); });
    mock.method(console, "error", () => {});
    await run("2026-12-02T16:00:00Z");
    assert.equal(db.all(ReminderLog).filter((r) => r.key.startsWith("task:")).length, 0);
    fail = false;
    await run("2026-12-02T16:01:00Z");
    assert.equal(titles(PROVIDER).filter((x) => x === "Rappel de tâche").length, 1);
  });

  test("verrou : durée plus longue qu'un passage, renouvelé ; passage interrompu si une autre instance l'a repris", async () => {
    assert.ok(scheduler.LOCK_TTL_MS >= 10 * 60 * 1000);
    setup();
    assert.equal(await scheduler.acquire(new Date("2026-12-02T10:00:00Z")), true);
    assert.equal(await scheduler.renew(new Date("2026-12-02T10:05:00Z")), true);
    assert.equal(db.all(SchedulerLock)[0].until.toISOString(), "2026-12-02T10:15:00.000Z");
    await SchedulerLock.updateOne({ _id: "calendar" }, { $set: { owner: "autre-instance" } });
    assert.equal(await scheduler.renew(new Date("2026-12-02T10:06:00Z")), false);
  });

  test("facture non réglée ou parties différentes : la mission est ignorée (même contrôle que les routes)", async () => {
    setup();
    db.seed(MissionTask, { contractId: CONTRACT, offerId: OFFER, title: "Goûter", date: "2026-12-02", time: "16:00", icon: "meal", reminder: "at", repeat: { kind: "none" } });
    await Invoice.updateOne({ offerId: OFFER }, { $set: { provider: "64b0000000000000000000c9" } });
    await run("2026-12-02T16:00:00Z");
    assert.deepEqual(db.all(Notification), []);
  });

  test("résumés du jour : contenu effacé 30 jours après la fin, nombre conservé ; fiche enfant : expireAt posé", async () => {
    setup({ contract: { endedAt: new Date("2026-11-01T00:00:00Z") } });
    db.seed(DailyLog, [
      { contractId: CONTRACT, offerId: OFFER, date: "2026-10-30", kind: "nanny", meals: "bien", mood: "joyeux", incidents: "Petite chute", note: "Bonne journée", activities: ["jeux"] },
      { contractId: CONTRACT, offerId: OFFER, date: "2026-10-31", kind: "nanny", note: "Calme" },
    ]);
    assert.equal(await scheduler.purgeDailyLogs(new Date("2026-11-30T00:00:00Z")), 0, "pas avant 30 jours");
    assert.equal(await scheduler.purgeDailyLogs(new Date("2026-12-01T00:00:00Z")), 2);
    const logs = db.all(DailyLog);
    assert.equal(logs.length, 2, "le nombre reste");
    for (const l of logs) {
      assert.ok(l.contentPurgedAt);
      assert.deepEqual([l.meals, l.mood, l.incidents, l.note, l.activities.length], [null, null, "", "", 0]);
    }
    assert.equal(await scheduler.purgeDailyLogs(new Date("2026-12-02T00:00:00Z")), 0, "idempotent");
    setup({ contract: { endedAt: new Date("2026-12-04T00:00:00Z") } });
    db.seed(ChildSheet, { contractId: CONTRACT, offerId: OFFER, data: "v2.x", consentAt: new Date(), consentVersion: "2026-11", consentBy: FAMILY, consentTextHash: "h" });
    await scheduler.purgeChildSheets(new Date("2026-12-02T00:00:00Z"));
    assert.equal(db.all(ChildSheet)[0].expireAt.toISOString(), "2027-01-03T00:00:00.000Z");
    assert.deepEqual(ChildSheet.schema.indexes().find(([k]) => k.expireAt), [{ expireAt: 1 }, { expireAfterSeconds: 0, background: true }]);
  });

  test("mission:locked : clé partagée avec la fin immédiate, ancienne clé respectée", async () => {
    setup({ contract: { endedAt: new Date("2026-12-02T00:00:00Z") } });
    db.seed(ReminderLog, { key: `locked:${CONTRACT}` });
    await run("2026-12-02T07:00:00Z");
    assert.equal(emitted.filter((e) => e.event === "mission:locked").length, 0, "ancienne clé");
    setup({ contract: { endedAt: new Date("2026-12-02T00:00:00Z") } });
    await run("2026-12-02T07:00:00Z");
    assert.ok(db.all(ReminderLog).some((r) => r.key === `locked:offer:${OFFER}`));
  });
});

describe("Libellé de la famille côté prestataire", () => {
  const { familyLabel, nameOf } = require("../services/calendar/access");
  test("« Famille Kouassi » d'après le nom de famille, sinon le prénom", () => {
    assert.equal(familyLabel({ firstName: "Émile", lastName: "KOUASSI" }), "Famille Kouassi");
    assert.equal(familyLabel({ firstName: "Awa", lastName: "n'guessan-abo" }), "Famille N'Guessan-Abo");
    assert.equal(familyLabel({ firstName: "Marie", lastName: "" }), "Famille Marie");
    assert.equal(familyLabel({}), "La famille");
    assert.equal(nameOf({ role: "family", contract: { terms: { family: { firstName: "Émile", lastName: "KOUASSI" } } } }), "La famille Kouassi");
    assert.equal(nameOf({ role: "provider", contract: { terms: { provider: { firstName: "Awa" } } } }), "Awa");
  });
});
