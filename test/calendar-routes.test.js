// Calendrier de mission (« Ma semaine ») : routes /api/missions/:offerId/* et /api/calendar/*.
// Base en mémoire (test/support/memoryDb.js) : aucune connexion à MongoDB.
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const { buildApp } = require("./helpers");
const { MemoryDb } = require("./support/memoryDb");
const sanctions = require("../services/sanctions");
const { resetLimits } = require("../services/calendar/access");

const M = (n) => require(`../models/${n}`);
const [Invoice, Contract, User, Notification, AdminLog, MissionCalendar, PlanException, MissionTask, TaskOccurrence, CheckIn, DailyLog,
  ChildSheet, Absence, SalaryPayment, SchoolEntry, SchoolReport, PersonalEvent, CalendarPreference] = ["Invoice", "Contract", "User", "Notification",
  "AdminLog", "MissionCalendar", "PlanException", "MissionTask", "TaskOccurrence", "CheckIn", "DailyLog", "ChildSheet", "Absence", "SalaryPayment",
  "SchoolEntry", "SchoolReport", "PersonalEvent", "CalendarPreference"].map(M);
const ChildConsentLog = M("ChildConsentLog");
const MODELS = [Invoice, Contract, User, Notification, AdminLog, MissionCalendar, PlanException, MissionTask, TaskOccurrence, CheckIn, DailyLog,
  ChildSheet, Absence, SalaryPayment, SchoolEntry, SchoolReport, PersonalEvent, CalendarPreference, ChildConsentLog];

const emitted = [];
const io = { to: (room) => ({ emit: (event, data) => emitted.push({ room, event, data }) }) };
const app = buildApp();
app.set("io", io);

const FAMILY = "64b0000000000000000000a1";
const PROVIDER = "64b0000000000000000000c1";
const STRANGER = "64b0000000000000000000d1";
const ADMIN = "64b0000000000000000000e1";
const OFFER = "64b0000000000000000000b1";
const OFFER2 = "64b0000000000000000000b2";
const CONTRACT = "64b0000000000000000000f2";
const CONTRACT2 = "64b0000000000000000000f4";
const DAY = 86400000;
const NOW = new Date("2026-12-02T06:55:00Z"); // mercredi, Abidjan = UTC
const TODAY = "2026-12-02";
const ROLE = { [FAMILY]: "family", [PROVIDER]: "nanny", [STRANGER]: "family", [ADMIN]: "family" };

let db;
function setup({ now = NOW, contract = {}, invoice = {}, plan = true, serviceType = "nanny" } = {}) {
  mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  db = new MemoryDb();
  for (const Model of MODELS) db.install(Model);
  resetLimits();
  emitted.length = 0;
  db.seed(User, [
    { _id: FAMILY, role: "family", email: "marie@exemple.ci", password: "x", firstName: "Marie", lastName: "Yao", phone: "+2250700000001", city: "Abidjan" },
    { _id: PROVIDER, role: serviceType, serviceType, email: "awa@exemple.ci", password: "x", firstName: "Awa", lastName: "Koné", phone: "+2250700000002", city: "Abidjan" },
    { _id: STRANGER, role: "family", email: "x@exemple.ci", password: "x", firstName: "Zoé", lastName: "Bi", phone: "+2250700000003", city: "Abidjan" },
    { _id: ADMIN, role: "family", isAdmin: true, email: "admin@exemple.ci", password: "x", firstName: "Équipe", lastName: "ISD", phone: "+2250700000004", city: "Abidjan" },
  ]);
  db.seed(Invoice, { _id: "64b0000000000000000000f1", offerId: OFFER, family: FAMILY, provider: PROVIDER, status: "paid", reference: "ISD-CAL1", amount: 12000, startDate: new Date("2026-11-02T00:00:00Z"), guaranteeUntil: new Date(now.getTime() + 5 * DAY), ...invoice });
  db.seed(Contract, {
    _id: CONTRACT, offerId: OFFER, invoiceId: "64b0000000000000000000f1", family: FAMILY, provider: PROVIDER, createdAt: new Date("2026-11-01T00:00:00Z"),
    terms: {
      family: { firstName: "Marie", lastName: "Yao" }, provider: { firstName: "Awa", lastName: "Koné", role: serviceType }, serviceType,
      description: "Garde de Léa à Cocody", agreedPrice: 60000, unit: "month", startDate: new Date("2026-11-02T00:00:00Z"), subjects: serviceType === "tutor" ? ["Maths"] : [],
    },
    acceptedAt: { family: new Date("2026-11-01T00:00:00Z"), provider: new Date("2026-11-01T00:00:00Z") }, endedAt: null, ...contract,
  });
  if (plan) {
    db.seed(MissionCalendar, {
      contractId: CONTRACT, offerId: OFFER, family: FAMILY, provider: PROVIDER, pending: null,
      versions: [{ slots: [{ days: [1, 2, 3, 4, 5], start: "07:00", end: "17:00", subjects: [] }], effectiveFrom: "2026-11-02", proposedBy: "family", confirmedAt: new Date("2026-11-01T00:00:00Z") }],
    });
  }
}
const at = (iso) => mock.timers.setTime(new Date(iso).getTime());
const tokenOf = (id) => jwt.sign({ id, role: ROLE[id] }, process.env.JWT_SECRET, { expiresIn: "1h" });
const as = (id, method, url, body) => {
  const r = request(app)[method](url).set("Authorization", `Bearer ${tokenOf(id)}`);
  return body ? r.send(body) : r;
};
const titles2 = (userId) => db.all(Notification).filter((n) => n.userId === userId).map((n) => n.title);
const notes = (userId) => db.all(Notification).filter((n) => n.userId === userId);
const events = (name) => emitted.filter((e) => e.event === name);
const base = `/api/missions/${OFFER}`;

afterEach(() => { mock.restoreAll(); mock.timers.reset(); });

describe("Accès strict aux deux parties d'une mission active", () => {
  test("sans jeton 401, identifiant invalide 400, tiers 404", async () => {
    setup();
    assert.equal((await request(app).get(`${base}/calendar`)).status, 401);
    assert.equal((await as(FAMILY, "get", "/api/missions/abc/calendar")).status, 400);
    for (const url of ["calendar", "plan", "tasks", "child-sheet", "absences", "salary", "checkins", "logs", "totals"]) {
      const r = await as(STRANGER, "get", `${base}/${url}`);
      assert.equal(r.status, 404, url);
      assert.equal(r.body.message, "Mission introuvable");
    }
  });

  test("facture non réglée ou engagements non confirmés : 409 calendar_not_ready", async () => {
    setup({ invoice: { status: "pending" } });
    let r = await as(FAMILY, "get", `${base}/calendar`);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "calendar_not_ready");
    mock.restoreAll(); mock.timers.reset();
    setup({ contract: { acceptedAt: { family: new Date(), provider: null } } });
    r = await as(PROVIDER, "get", `${base}/plan`);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "calendar_not_ready");
  });

  test("mission terminée : tout est verrouillé (lecture et écriture), totaux neutres seulement", async () => {
    setup({ contract: { endedAt: new Date(NOW.getTime() - DAY), endReason: "notice" } });
    db.seed(CheckIn, [{ contractId: CONTRACT, offerId: OFFER, date: "2026-11-30", slotStart: "07:00", slotEnd: "17:00", arrivedAt: new Date("2026-11-30T07:00:00Z") }]);
    const routes = [["get", "calendar"], ["get", "plan"], ["get", "tasks"], ["get", "child-sheet"], ["get", "absences"], ["get", "salary"], ["get", "logs"], ["get", "checkins"],
      ["put", "plan"], ["post", "tasks"], ["post", "checkins"], ["put", "child-sheet"], ["post", "absences"], ["post", "salary/payments"], ["put", `logs/${TODAY}`]];
    for (const [method, url] of routes) {
      for (const who of [FAMILY, PROVIDER]) {
        const r = await as(who, method, `${base}/${url}`, method === "get" ? undefined : { action: "arrive" });
        assert.equal(r.status, 403, `${method} ${url}`);
        assert.deepEqual(r.body, { code: "mission_ended", message: "Mission terminée : le calendrier est archivé." });
      }
    }
    const r = await as(FAMILY, "get", `${base}/totals`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { state: "ended", locked: true, totals: { daysCheckedIn: 1, tasksDone: 0, sessions: 1 } });
    const glob = await as(FAMILY, "get", "/api/calendar");
    assert.deepEqual(glob.body.missions, [], "plus dans « Ma semaine »");
  });

  test("préavis en cours : tout fonctionne, rien après la date de fin", async () => {
    setup({ contract: { endedAt: new Date("2026-12-04T00:00:00Z"), endReason: "notice" } });
    const r = await as(FAMILY, "get", `${base}/calendar?from=2026-11-30&to=2026-12-06`);
    assert.equal(r.status, 200);
    assert.equal(r.body.mission.state, "ending");
    assert.deepEqual(r.body.occurrences.map((s) => s.date), ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03"]);
    const late = await as(FAMILY, "post", `${base}/tasks`, { title: "Bain", date: "2026-12-05", icon: "bath" });
    assert.equal(late.status, 409);
    assert.equal(late.body.message, "Cette date est après la fin de la mission.");
  });

  test("compte restreint : lectures permises, écritures refusées", async () => {
    setup();
    mock.method(sanctions, "getStatus", async () => ({ restrictedUntil: new Date(NOW.getTime() + DAY), banPending: false }));
    assert.equal((await as(FAMILY, "get", `${base}/calendar`)).status, 200);
    for (const [method, url] of [["put", `${base}/plan`], ["post", `${base}/tasks`], ["post", `${base}/checkins`], ["put", `${base}/child-sheet`], ["post", `${base}/absences`], ["post", "/api/calendar/events"]]) {
      const r = await as(PROVIDER, method, url, {});
      assert.equal(r.status, 403, url);
      assert.equal(r.body.code, "restricted");
    }
    assert.equal(db.all(MissionTask).length + db.all(PersonalEvent).length, 0);
  });

  test("limite de débit sur les écritures (429 + Retry-After)", async () => {
    setup();
    let last;
    for (let i = 0; i < 61; i += 1) last = await as(FAMILY, "post", `${base}/tasks`, { title: "" });
    assert.equal(last.status, 429);
    assert.equal(last.body.message, "Trop d'actions en peu de temps. Réessayez dans un instant.");
    assert.ok(last.headers["retry-after"]);
  });
});

describe("Planning récurrent et exceptions", () => {
  const SLOTS = [{ days: [1, 2, 3, 4, 5], start: "07:00", end: "17:00" }];
  test("la famille propose, le prestataire confirme ; « à confirmer » entre-temps", async () => {
    setup({ plan: false });
    const first = await as(PROVIDER, "put", `${base}/plan`, { slots: SLOTS, effectiveFrom: TODAY });
    assert.equal(first.status, 403);
    assert.equal(first.body.message, "La famille propose le premier planning.");
    const r = await as(FAMILY, "put", `${base}/plan`, { slots: SLOTS, effectiveFrom: TODAY });
    assert.equal(r.status, 200);
    assert.equal(r.body.plan.pending.by, "family");
    assert.equal(notes(PROVIDER)[0].title, "Planning à confirmer");
    assert.equal(notes(PROVIDER)[0].metadata.category, "planning");
    assert.deepEqual(events("calendar:update").map((e) => e.room).sort(), [`user:${FAMILY}`, `user:${PROVIDER}`]);
    let cal = await as(PROVIDER, "get", `${base}/calendar?from=${TODAY}&to=2026-12-04`);
    assert.deepEqual(cal.body.occurrences.map((s) => s.status), ["to_confirm", "to_confirm", "to_confirm"]);
    assert.equal((await as(FAMILY, "post", `${base}/plan/respond`, { accept: true })).status, 403, "l'auteur ne répond pas à sa proposition");
    assert.equal((await as(PROVIDER, "put", `${base}/plan`, { slots: SLOTS, effectiveFrom: TODAY })).status, 403, "premier planning : la famille");
    const ok = await as(PROVIDER, "post", `${base}/plan/respond`, { accept: true });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.plan.pending, null);
    assert.equal(ok.body.plan.current.effectiveFrom, TODAY);
    assert.equal(notes(FAMILY)[0].title, "Planning confirmé");
    cal = await as(FAMILY, "get", `${base}/calendar?from=${TODAY}&to=2026-12-04`);
    assert.deepEqual(cal.body.occurrences.map((s) => s.status), ["planned", "planned", "planned"]);
    assert.equal((await as(PROVIDER, "post", `${base}/plan/respond`, { accept: true })).status, 409);
  });

  test("le prestataire propose une modification ; refus ; retrait par l'auteur", async () => {
    setup();
    const r = await as(PROVIDER, "put", `${base}/plan`, { slots: [{ days: [1, 2], start: "08:00", end: "16:00" }], effectiveFrom: "2026-12-07" });
    assert.equal(r.status, 200);
    const no = await as(FAMILY, "post", `${base}/plan/respond`, { accept: false });
    assert.equal(no.body.plan.pending, null);
    assert.equal(notes(PROVIDER).at(-1).title, "Planning refusé");
    await as(PROVIDER, "put", `${base}/plan`, { slots: [{ days: [1], start: "08:00", end: "16:00" }], effectiveFrom: "2026-12-07" });
    assert.equal((await as(FAMILY, "delete", `${base}/plan/pending`)).status, 403);
    assert.equal((await as(PROVIDER, "delete", `${base}/plan/pending`)).body.plan.pending, null);
  });

  test("contre-proposition bloquée tant que l'autre partie n'a pas répondu", async () => {
    setup();
    await as(FAMILY, "put", `${base}/plan`, { slots: SLOTS, effectiveFrom: "2026-12-07" });
    const r = await as(PROVIDER, "put", `${base}/plan`, { slots: SLOTS, effectiveFrom: "2026-12-08" });
    assert.equal(r.status, 409);
    assert.equal(r.body.message, "Répondez d'abord à la proposition de l'autre partie.");
  });

  test("validation du planning (messages en français)", async () => {
    setup();
    const r = await as(FAMILY, "put", `${base}/plan`, { slots: [{ days: [1], start: "08:00", end: "12:00" }, { days: [1], start: "11:00", end: "13:00" }] });
    assert.equal(r.status, 400);
    assert.equal(r.body.message, "Deux créneaux se chevauchent le même jour.");
    assert.equal((await as(FAMILY, "put", `${base}/plan`, { slots: SLOTS, effectiveFrom: "2026-12-01" })).body.errors.effectiveFrom, "Date d'effet : aujourd'hui ou plus tard (90 jours maximum).");
  });

  test("annulation immédiate, déplacement et ajout à confirmer", async () => {
    setup();
    const none = await as(FAMILY, "post", `${base}/exceptions`, { kind: "cancel", date: "2026-12-05", start: "07:00" });
    assert.equal(none.body.message, "Aucun créneau prévu à cette date et cette heure.", "samedi");
    const c = await as(FAMILY, "post", `${base}/exceptions`, { kind: "cancel", date: "2026-12-03", start: "07:00" });
    assert.equal(c.status, 201);
    assert.equal(c.body.exception.status, "confirmed");
    assert.equal(notes(PROVIDER).at(-1).title, "Créneau annulé");
    const m = await as(PROVIDER, "post", `${base}/exceptions`, { kind: "move", date: "2026-12-04", start: "07:00", toDate: "2026-12-05", toStart: "08:00", toEnd: "12:00" });
    assert.equal(m.status, 201);
    assert.equal(m.body.exception.status, "proposed");
    assert.equal(notes(FAMILY).at(-1).title, "Modification de créneau à confirmer");
    assert.equal((await as(FAMILY, "post", `${base}/exceptions`, { kind: "cancel", date: "2026-12-04", start: "07:00" })).body.message, "Une modification de ce créneau est déjà en cours.");
    assert.equal((await as(PROVIDER, "post", `${base}/exceptions/${m.body.exception._id}/respond`, { accept: true })).status, 403);
    assert.equal((await as(FAMILY, "post", `${base}/exceptions/${m.body.exception._id}/respond`, { accept: true })).body.exception.status, "confirmed");
    const overlap = await as(FAMILY, "post", `${base}/exceptions`, { kind: "extra", date: "2026-12-05", start: "11:00", end: "13:00" });
    assert.equal(overlap.body.message, "Ce créneau chevauche un autre créneau.");
    const x = await as(FAMILY, "post", `${base}/exceptions`, { kind: "extra", date: "2026-12-06", start: "09:00", end: "11:00" });
    await as(PROVIDER, "post", `${base}/exceptions/${x.body.exception._id}/respond`, { accept: false });
    const cal = await as(FAMILY, "get", `${base}/calendar?from=2026-12-03&to=2026-12-06`);
    const by = Object.fromEntries(cal.body.occurrences.map((s) => [s.key, s]));
    assert.equal(by["2026-12-03T07:00"].status, "cancelled");
    assert.equal(by["2026-12-04T07:00"].status, "moved");
    assert.equal(by["2026-12-05T08:00"].source, "moved");
    assert.equal(by["2026-12-06T09:00"], undefined);
    const w = await as(FAMILY, "delete", `${base}/exceptions/${c.body.exception._id}`);
    assert.equal(w.body.exception.status, "withdrawn");
  });
});

describe("Tâches", () => {
  const TASK = { title: "Donner le bain", details: "Eau tiède", date: TODAY, time: "18:00", durationMin: 30, repeat: { kind: "none" }, priority: "important", icon: "bath", reminder: "15", templateKey: "bain" };
  test("la famille crée ; le prestataire est notifié ; seul le prestataire change le statut", async () => {
    setup();
    assert.equal((await as(PROVIDER, "post", `${base}/tasks`, TASK)).status, 403);
    const r = await as(FAMILY, "post", `${base}/tasks`, TASK);
    assert.equal(r.status, 201);
    const id = r.body.task._id;
    assert.deepEqual(r.body.task.history.map((h) => [h.by, h.action]), [["family", "created"]]);
    assert.equal(notes(PROVIDER)[0].title, "Nouvelle tâche");
    assert.equal(notes(PROVIDER)[0].message, "La famille Yao a ajouté une tâche pour mercredi 2 décembre.", "neutre : jamais le titre");
    assert.equal((await as(FAMILY, "put", `${base}/tasks/${id}/occurrences/${TODAY}`, { status: "terminee" })).status, 403);
    let s = await as(PROVIDER, "put", `${base}/tasks/${id}/occurrences/${TODAY}`, { status: "en_cours" });
    assert.equal(s.status, 200);
    assert.equal(s.body.occurrence.status, "en_cours");
    s = await as(PROVIDER, "put", `${base}/tasks/${id}/occurrences/${TODAY}`, { status: "terminee", note: "Tout s'est bien passé" });
    assert.equal(s.body.occurrence.note, "Tout s'est bien passé");
    assert.equal(notes(FAMILY).at(-1).title, "Tâche terminée");
    s = await as(PROVIDER, "put", `${base}/tasks/${id}/occurrences/${TODAY}`, { status: "en_cours" });
    assert.deepEqual(s.body.occurrence.history.map((h) => h.status), ["en_cours", "terminee", "en_cours"], "retour arrière tracé");
    const detail = await as(FAMILY, "get", `${base}/tasks/${id}`);
    assert.equal(detail.body.occurrences[0].history.length, 3, "historique visible côté famille");
    assert.equal((await as(PROVIDER, "put", `${base}/tasks/${id}/occurrences/2026-12-03`, { status: "en_cours" })).body.message, "Vous ne pouvez pas mettre à jour une tâche à venir.");
    assert.equal((await as(PROVIDER, "put", `${base}/tasks/${id}/occurrences/2026-12-01`, { status: "en_cours" })).body.message, "Pas d'occurrence de cette tâche à cette date.");
    assert.equal((await as(PROVIDER, "put", `${base}/tasks/${id}/occurrences/${TODAY}`, { status: "fini" })).body.errors.status, "Statut invalide.");
  });

  test("validation, en retard, répétition « jours de travail », modification et suppression", async () => {
    setup();
    const bad = await as(FAMILY, "post", `${base}/tasks`, { ...TASK, title: "x".repeat(81), icon: "fusée" });
    assert.equal(bad.status, 400);
    assert.deepEqual(Object.keys(bad.body.errors).sort(), ["icon", "title"]);
    const daily = await as(FAMILY, "post", `${base}/tasks`, { title: "Repas", date: TODAY, time: "07:30", repeat: { kind: "workdays" }, icon: "meal" });
    at("2026-12-02T09:00:00Z");
    const cal = await as(PROVIDER, "get", `${base}/calendar?from=${TODAY}&to=2026-12-07`);
    const repas = cal.body.tasks.filter((o) => o.taskId === daily.body.task._id);
    assert.deepEqual(repas.map((o) => o.date), ["2026-12-02", "2026-12-03", "2026-12-04", "2026-12-07"], "pas le week-end");
    assert.equal(repas[0].late, true);
    assert.equal(repas[1].late, false);
    const p = await as(FAMILY, "patch", `${base}/tasks/${daily.body.task._id}`, { time: "08:00" });
    assert.equal(p.body.task.time, "08:00");
    assert.deepEqual(p.body.task.history.at(-1).fields, ["time"]);
    assert.equal(notes(PROVIDER).at(-1).title, "Tâche modifiée");
    const d = await as(FAMILY, "delete", `${base}/tasks/${daily.body.task._id}`);
    assert.equal(d.body.task.stoppedFrom, TODAY);
    assert.equal(notes(PROVIDER).at(-1).title, "Tâche supprimée");
    const list = await as(PROVIDER, "get", `${base}/tasks`);
    assert.equal(list.body.tasks.length, 0);
    const old = await MissionTask.create({ contractId: CONTRACT, offerId: OFFER, title: "Ancienne", date: "2026-11-30", icon: "task" });
    assert.equal((await as(FAMILY, "patch", `${base}/tasks/${old._id}`, { title: "Nouveau" })).body.message, "Cette tâche est passée : elle ne peut plus être modifiée.");
    assert.equal((await as(FAMILY, "delete", `${base}/tasks/${old._id}`)).status, 409);
    assert.equal((await as(FAMILY, "get", `${base}/tasks/64b0000000000000000000aa`)).status, 404);
  });

  test("modèles en un geste", async () => {
    setup();
    const r = await as(PROVIDER, "get", "/api/calendar/task-templates");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.nanny.map((x) => x.key), ["repas", "biberon", "bain", "sieste", "change", "parc", "ecole", "devoirs", "chambre", "coucher"]);
    assert.deepEqual(r.body.tutor.map((x) => x.key), ["devoirs_jour", "revision", "maths", "francais", "lecture", "controle", "bilan"]);
    assert.ok(r.body.icons.includes("task"));
  });
});

describe("Pointage sans GPS", () => {
  test("arrivée puis départ, une fois par créneau, famille notifiée ; horodatage serveur", async () => {
    setup();
    assert.equal((await as(FAMILY, "post", `${base}/checkins`, { action: "arrive" })).status, 403);
    const a = await as(PROVIDER, "post", `${base}/checkins`, { action: "arrive", arrivedAt: "2020-01-01T00:00:00Z", lat: 5.3 });
    assert.equal(a.status, 201);
    assert.equal(a.body.checkIn.arrivedAt, NOW.toISOString());
    assert.equal(a.body.checkIn.slotStart, "07:00");
    assert.ok(!("lat" in db.all(CheckIn)[0]), "aucune géolocalisation");
    assert.equal(notes(FAMILY)[0].title, "Arrivée pointée");
    assert.equal(notes(FAMILY)[0].message, "Awa a pointé son arrivée à 06 h 55.");
    assert.equal((await as(PROVIDER, "post", `${base}/checkins`, { action: "arrive" })).body.message, "Arrivée déjà pointée pour ce créneau.");
    at("2026-12-02T17:05:00Z");
    const l = await as(PROVIDER, "post", `${base}/checkins`, { action: "leave" });
    assert.equal(l.status, 200);
    assert.equal(l.body.checkIn.leftAt, "2026-12-02T17:05:00.000Z");
    assert.equal(notes(FAMILY).at(-1).title, "Départ pointé");
    assert.equal((await as(PROVIDER, "post", `${base}/checkins`, { action: "leave" })).body.message, "Départ déjà pointé pour ce créneau.");
    const c = await as(PROVIDER, "patch", `${base}/checkins/${l.body.checkIn._id}`, { leftAt: "17:00", reason: "Oup" });
    assert.equal(c.status, 400);
    const ok = await as(PROVIDER, "patch", `${base}/checkins/${l.body.checkIn._id}`, { leftAt: "17:00", reason: "Parti à l'heure, pointé en retard" });
    assert.equal(ok.body.checkIn.leftAt, "2026-12-02T17:00:00.000Z");
    assert.deepEqual(ok.body.checkIn.original, { arrivedAt: NOW.toISOString(), leftAt: "2026-12-02T17:05:00.000Z" }, "heures serveur d'origine visibles");
    assert.equal(ok.body.checkIn.corrected, true);
    assert.equal(ok.body.checkIn.correctionsLeft, 2);
    assert.equal(ok.body.checkIn.corrections[0].reason, "Parti à l'heure, pointé en retard");
    assert.equal(notes(FAMILY).at(-1).title, "Pointage corrigé");
    assert.equal(notes(FAMILY).at(-1).message, "Awa a corrigé son pointage du mercredi 2 décembre.", "neutre : jamais le motif");
    const far = await as(PROVIDER, "patch", `${base}/checkins/${l.body.checkIn._id}`, { arrivedAt: "03:00", reason: "Arrivée bien plus tôt" });
    assert.equal(far.body.message, "Correction limitée à 3 h autour de l'heure pointée.");
    assert.equal((await as(PROVIDER, "patch", `${base}/checkins/${l.body.checkIn._id}`, { leftAt: "20:30", reason: "Bien plus tard" })).body.message, "Correction limitée à 3 h autour de l'heure pointée.");
    const cal = await as(FAMILY, "get", `${base}/calendar?from=${TODAY}&to=${TODAY}`);
    assert.equal(cal.body.occurrences[0].checkIn.original.leftAt, "2026-12-02T17:05:00.000Z");
    assert.equal(cal.body.occurrences[0].checkIn.leftAt, "2026-12-02T17:00:00.000Z");
    const list = await as(FAMILY, "get", `${base}/checkins`);
    assert.deepEqual(list.body.totals, { days: 1, minutes: 605 });
    await as(PROVIDER, "patch", `${base}/checkins/${l.body.checkIn._id}`, { arrivedAt: "07:00", reason: "Arrivée exacte" });
    const third = await as(PROVIDER, "patch", `${base}/checkins/${l.body.checkIn._id}`, { leftAt: "17:02", reason: "Départ exact" });
    assert.equal(third.body.checkIn.correctionsLeft, 0);
    const fourth = await as(PROVIDER, "patch", `${base}/checkins/${l.body.checkIn._id}`, { leftAt: "17:01", reason: "Encore une fois" });
    assert.equal(fourth.status, 409);
    assert.deepEqual(fourth.body, { code: "corrections_limit", message: "3 corrections maximum pour ce pointage." });
    const [stored] = db.all(CheckIn);
    assert.equal(stored.corrections.length, 3, "aucune correction effacée");
    assert.deepEqual([stored.serverArrivedAt.toISOString(), stored.serverLeftAt.toISOString()], [NOW.toISOString(), "2026-12-02T17:05:00.000Z"], "heures serveur jamais modifiées");
  });

  test("trop tôt, pas de créneau, absence déclarée, départ sans arrivée", async () => {
    setup({ now: new Date("2026-12-02T04:30:00Z") });
    assert.equal((await as(PROVIDER, "post", `${base}/checkins`, { action: "arrive" })).body.message, "Trop tôt : vous pourrez pointer 2 h avant le début du créneau.");
    assert.equal((await as(PROVIDER, "post", `${base}/checkins`, { action: "leave" })).body.message, "Pointez d'abord votre arrivée.");
    at("2026-12-05T08:00:00Z"); // samedi
    const none = await as(PROVIDER, "post", `${base}/checkins`, { action: "arrive" });
    assert.deepEqual([none.status, none.body.message], [400, "Aucun créneau prévu aujourd'hui."]);
    db.seed(Absence, { contractId: CONTRACT, offerId: OFFER, kind: "absence", by: "provider", from: "2026-12-07", to: "2026-12-07", reason: "maladie", status: "declared" });
    at("2026-12-07T07:00:00Z");
    assert.equal((await as(PROVIDER, "post", `${base}/checkins`, { action: "arrive" })).body.message, "Vous avez déclaré une absence ce jour-là.");
  });
});

describe("Résumé du jour", () => {
  test("nounou : création (famille notifiée), modification, validation, délais", async () => {
    setup({ now: new Date("2026-12-02T17:30:00Z") });
    const body = { meals: "bien", napMinutes: 90, mood: "joyeux", activities: ["jeux", "parc"], incidents: "", note: "Très bonne journée" };
    assert.equal((await as(FAMILY, "put", `${base}/logs/${TODAY}`, body)).status, 403);
    const r = await as(PROVIDER, "put", `${base}/logs/${TODAY}`, body);
    assert.equal(r.status, 201);
    assert.deepEqual(r.body.log.activities, ["jeux", "parc"]);
    assert.equal(notes(FAMILY)[0].title, "Résumé de la journée");
    const again = await as(PROVIDER, "put", `${base}/logs/${TODAY}`, { ...body, mood: "fatigue" });
    assert.equal(again.status, 200);
    assert.equal(again.body.log.mood, "fatigue");
    assert.equal(notes(FAMILY).length, 1, "une seule notification");
    assert.equal((await as(PROVIDER, "put", `${base}/logs/2026-11-29`, body)).body.message, "Résumé possible pour aujourd'hui ou hier.");
    assert.equal((await as(PROVIDER, "put", `${base}/logs/${TODAY}`, { mood: "colère" })).body.errors.mood, "Humeur : choix invalide.");
    const list = await as(FAMILY, "get", `${base}/logs`);
    assert.equal(list.body.logs[0].note, "Très bonne journée");
    assert.ok(!("notions" in list.body.logs[0]));
  });
  test("répétiteur : notions, devoirs, difficulté", async () => {
    setup({ serviceType: "tutor" });
    const r = await as(PROVIDER, "put", `${base}/logs/${TODAY}`, { notions: "Fractions", homework: "partiel", difficulty: "moyen" });
    assert.equal(r.status, 201);
    assert.equal(r.body.log.kind, "tutor");
    assert.equal(r.body.log.homework, "partiel");
  });
});

describe("Fiche enfant : chiffrée, consentement, jamais à l'admin, jamais journalisée", () => {
  const CHILD = { firstName: "Léa", age: 4, allergies: "Arachide (choc anaphylactique)", medications: "Ventoline 2 bouffées", pickupPeople: [{ firstName: "Adjoua", relation: "Tante" }] };
  test("consentement exigé la première fois ; stockage chiffré ; lecture par les deux parties", async () => {
    setup();
    const g = await as(FAMILY, "get", `${base}/child-sheet`);
    assert.deepEqual(g.body, {
      sheet: null, unreadable: false, emergency: [{ label: "SAMU", number: "185" }, { label: "Sapeurs-pompiers", number: "180" }], consentRequired: true,
      consent: { version: "2026-11", text: "J'accepte qu'ISD conserve ces informations chiffrées, visibles uniquement par moi et le prestataire pendant la mission, et supprimées 30 jours après sa fin." },
    });
    assert.equal((await as(FAMILY, "put", `${base}/child-sheet`, { children: [CHILD] })).body.errors.consent, "Merci de confirmer votre accord pour enregistrer ces informations.");
    assert.equal((await as(PROVIDER, "put", `${base}/child-sheet`, { consent: true, children: [CHILD] })).status, 403);
    const r = await as(FAMILY, "put", `${base}/child-sheet`, { consent: true, children: [CHILD] });
    assert.equal(r.status, 200);
    assert.equal(r.body.sheet.children[0].allergies, "Arachide (choc anaphylactique)");
    const [stored] = db.all(ChildSheet);
    assert.ok(stored.consentAt && stored.consentVersion === "2026-11");
    assert.equal(stored.consentBy, FAMILY);
    assert.equal(stored.consentTextHash, require("crypto").createHash("sha256").update(g.body.consent.text, "utf8").digest("hex"));
    assert.ok(stored.data.startsWith("v2.") && !stored.data.includes("Arachide"), "chiffré au repos");
    assert.ok(!JSON.stringify(db.all(Notification)).includes("Arachide"), "jamais dans une notification");
    assert.equal(notes(PROVIDER)[0].title, "Fiche enfant mise à jour");
    const p = await as(PROVIDER, "get", `${base}/child-sheet`);
    assert.equal(p.body.sheet.children[0].medications, "Ventoline 2 bouffées");
    assert.equal(p.body.consentRequired, false);
    assert.equal(p.headers["cache-control"], "no-store");
    const second = await as(FAMILY, "put", `${base}/child-sheet`, { children: [{ ...CHILD, age: 5 }] });
    assert.equal(second.status, 200, "consentement déjà donné");
    const num = await as(FAMILY, "put", `${base}/child-sheet`, { children: [{ ...CHILD, pickupPeople: [{ firstName: "Adjoua", relation: "07 01 02 03 04" }] }] });
    assert.equal(num.status, 200, "numéro accepté pendant la mission");
    assert.equal((await as(FAMILY, "delete", `${base}/child-sheet`)).body.deleted, true);
    assert.equal(db.all(ChildSheet).length, 0);
    const log = db.all(ChildConsentLog);
    assert.deepEqual(log.map((x) => x.action), ["given", "withdrawn"]);
    const allowed = new Set(["__v", "_id", "action", "at", "contractId", "offerId", "textHash", "userId", "version"]);
    for (const x of log) assert.deepEqual(Object.keys(x).filter((k) => !allowed.has(k)), [], "aucun champ de contenu");
    assert.ok(!JSON.stringify(log).includes("Arachide"), "journal sans contenu");
  });

  test("consentement redemandé si la version du texte change ; personnes autorisées avec numéro acceptées ; expireAt en préavis", async () => {
    setup({ contract: { endedAt: new Date("2026-12-10T00:00:00Z"), endReason: "notice" } });
    db.seed(ChildSheet, { contractId: CONTRACT, offerId: OFFER, data: "v2.x.y.z.w", consentAt: new Date("2026-10-01"), consentVersion: "2026-01", consentBy: FAMILY, consentTextHash: "ancien" });
    assert.equal((await as(FAMILY, "get", `${base}/child-sheet`)).body.consentRequired, true);
    const kid = { firstName: "Léa", age: 4, pickupPeople: [{ firstName: "Adjoua", relation: "Tante, 07 01 02 03 04" }] };
    assert.equal((await as(FAMILY, "put", `${base}/child-sheet`, { children: [kid] })).body.errors.consent, "Merci de confirmer votre accord pour enregistrer ces informations.");
    const r = await as(FAMILY, "put", `${base}/child-sheet`, { consent: true, children: [kid] });
    assert.equal(r.status, 200);
    assert.equal(r.body.sheet.children[0].pickupPeople[0].relation, "Tante, 07 01 02 03 04");
    assert.equal(r.body.sheet.consentVersion, "2026-11");
    assert.deepEqual(db.all(ChildConsentLog).map((x) => x.action), ["renewed"]);
    assert.equal(db.all(ChildSheet)[0].expireAt.toISOString(), "2027-01-09T00:00:00.000Z", "fin + 30 jours");
    assert.equal((await as(FAMILY, "get", `${base}/child-sheet`)).body.consentRequired, false);
  });

  test("erreur serveur : rien du contenu dans les journaux", async () => {
    setup();
    const logged = [];
    mock.method(console, "error", (...args) => logged.push(args.map(String).join(" ")));
    mock.method(ChildSheet, "findOneAndUpdate", () => { throw new Error("Cast failed for value \"Arachide\""); });
    const r = await as(FAMILY, "put", `${base}/child-sheet`, { consent: true, children: [CHILD] });
    assert.equal(r.status, 500);
    assert.ok(logged.length > 0);
    assert.ok(!logged.join("\n").includes("Arachide"));
  });

  test("vue contrat admin : archives du calendrier, jamais la fiche enfant", async () => {
    setup();
    await as(FAMILY, "put", `${base}/child-sheet`, { consent: true, children: [CHILD] });
    await as(FAMILY, "post", `${base}/tasks`, { title: "Sieste", date: TODAY, icon: "nap" });
    db.seed(DailyLog, { contractId: CONTRACT, offerId: OFFER, date: TODAY, kind: "nanny", mood: "triste", incidents: "Chute dans l'escalier", note: "Pleurs" });
    const desc = Object.getOwnPropertyDescriptor(mongoose.connection, "readyState");
    Object.defineProperty(mongoose.connection, "readyState", { get: () => 1, configurable: true });
    try {
      const r = await as(ADMIN, "get", `/api/admin/contracts/${OFFER}`);
      assert.equal(r.status, 200);
      assert.equal(r.body.calendar.tasks[0].title, "Sieste");
      assert.equal(r.body.calendar.plan.current.slots.length, 1);
      assert.deepEqual(r.body.calendar.logs, { count: 1 }, "résumés du jour : nombre seulement");
      const raw = JSON.stringify(r.body);
      for (const secret of ["Arachide", "Ventoline", "Adjoua", "childSheet", "child", "Chute", "Pleurs", "triste"]) assert.ok(!raw.includes(secret), secret);
    } finally {
      if (desc) Object.defineProperty(mongoose.connection, "readyState", desc); else delete mongoose.connection.readyState;
    }
  });
});

describe("Absences et congés", () => {
  test("absence du prestataire : alerte immédiate, créneau « absent », lien vers le remplacement", async () => {
    setup();
    assert.equal((await as(FAMILY, "post", `${base}/absences`, { kind: "absence", from: TODAY, reason: "maladie" })).body.message, "Seul le prestataire déclare une absence.");
    const r = await as(PROVIDER, "post", `${base}/absences`, { kind: "absence", from: "2026-12-03", to: "2026-12-04", reason: "maladie", message: "Fièvre" });
    assert.equal(r.status, 201);
    assert.equal(r.body.absence.status, "declared");
    assert.equal(r.body.replacement, undefined, "réservé à la famille");
    const n = notes(FAMILY)[0];
    assert.equal(n.title, "Absence signalée");
    assert.equal(n.priority, "high");
    assert.equal(n.message, "Awa a signalé une absence du jeudi 3 décembre au vendredi 4 décembre. Si besoin, la garantie ISD permet de demander un remplacement.");
    assert.ok(!/maladie|Fièvre/.test(JSON.stringify(db.all(Notification))), "ni motif médical ni message");
    const g = await as(FAMILY, "get", `${base}/absences`);
    assert.deepEqual(g.body.replacement, { allowed: true });
    const cal = await as(FAMILY, "get", `${base}/calendar?from=2026-12-03&to=2026-12-04`);
    assert.deepEqual(cal.body.occurrences.map((s) => s.status), ["absent", "absent"]);
    assert.equal((await as(PROVIDER, "post", `${base}/absences`, { kind: "absence", from: "2026-12-04", reason: "autre" })).body.message, "Une absence est déjà enregistrée sur ces dates.");
    const cancel = await as(PROVIDER, "delete", `${base}/absences/${r.body.absence._id}`);
    assert.equal(cancel.body.absence.status, "cancelled");
    assert.equal(notes(FAMILY).at(-1).title, "Absence annulée");
  });

  test("garantie expirée : pas de lien de remplacement", async () => {
    setup({ invoice: { guaranteeUntil: new Date(NOW.getTime() - DAY) } });
    await as(PROVIDER, "post", `${base}/absences`, { kind: "absence", from: TODAY, reason: "urgence_familiale" });
    assert.doesNotMatch(notes(FAMILY)[0].message, /remplacement/);
    assert.deepEqual((await as(FAMILY, "get", `${base}/absences`)).body.replacement, { allowed: false });
  });

  test("jour off de la famille ; congé demandé puis accepté", async () => {
    setup();
    assert.equal((await as(PROVIDER, "post", `${base}/absences`, { kind: "day_off", from: TODAY })).status, 403);
    const off = await as(FAMILY, "post", `${base}/absences`, { kind: "day_off", from: "2026-12-03", message: "Nous partons au village" });
    assert.equal(off.status, 201);
    assert.equal(notes(PROVIDER)[0].title, "Jour off");
    const leave = await as(PROVIDER, "post", `${base}/absences`, { kind: "leave", from: "2026-12-07", to: "2026-12-08" });
    assert.equal(leave.body.absence.status, "proposed");
    assert.equal(notes(FAMILY).at(-1).title, "Demande de congé");
    assert.equal((await as(PROVIDER, "post", `${base}/absences/${leave.body.absence._id}/respond`, { accept: true })).status, 403);
    const ok = await as(FAMILY, "post", `${base}/absences/${leave.body.absence._id}/respond`, { accept: true });
    assert.equal(ok.body.absence.status, "accepted");
    assert.equal(notes(PROVIDER).at(-1).title, "Congé accepté");
    const cal = await as(PROVIDER, "get", `${base}/calendar?from=2026-12-03&to=2026-12-08`);
    assert.deepEqual(cal.body.occurrences.map((s) => [s.date, s.status]), [["2026-12-03", "day_off"], ["2026-12-04", "planned"], ["2026-12-07", "leave"], ["2026-12-08", "leave"]]);
  });
});

describe("Rappel du salaire (ISD n'intervient pas)", () => {
  test("échéance par défaut, estimation, versement déclaré puis reçu (reçu simple)", async () => {
    setup();
    const g = await as(PROVIDER, "get", `${base}/salary`);
    assert.equal(g.status, 200);
    assert.match(g.body.notice, /ISD n'intervient pas/);
    assert.deepEqual(g.body.schedule, { frequency: "monthly", dayOfMonth: 2, weekday: null, isDefault: true });
    assert.equal(g.body.next.dueDate, TODAY);
    assert.deepEqual(g.body.next.estimate, { amount: 60000, basis: "month", quantity: 1, label: "Estimation, à vérifier ensemble", partial: false });
    assert.equal(g.body.next.partial, false);
    assert.equal((await as(PROVIDER, "put", `${base}/salary/schedule`, { frequency: "monthly", dayOfMonth: 5 })).status, 403);
    const s = await as(FAMILY, "put", `${base}/salary/schedule`, { frequency: "monthly", dayOfMonth: 5 });
    assert.deepEqual(s.body.schedule, { frequency: "monthly", dayOfMonth: 5, weekday: null, isDefault: false });
    assert.equal(notes(PROVIDER).at(-1).title, "Échéance du salaire");
    assert.equal((await as(FAMILY, "get", `${base}/salary`)).body.next.dueDate, "2026-12-05");
    const p = await as(FAMILY, "post", `${base}/salary/payments`, { dueDate: "2026-12-05", amount: 60000, method: "mobile_money" });
    assert.equal(p.status, 201);
    assert.equal(p.body.payment.status, "declared");
    assert.deepEqual([p.body.payment.periodFrom, p.body.payment.periodTo], ["2026-11-05", "2026-12-04"]);
    assert.equal(notes(PROVIDER).at(-1).title, "Salaire versé");
    assert.equal((await as(FAMILY, "post", `${base}/salary/payments`, { dueDate: "2026-12-05", amount: 60000, method: "cash" })).body.message, "Ce versement est déjà enregistré.");
    assert.equal((await as(FAMILY, "post", `${base}/salary/payments/${p.body.payment._id}/confirm`)).status, 403);
    const c = await as(PROVIDER, "post", `${base}/salary/payments/${p.body.payment._id}/confirm`);
    assert.equal(c.body.payment.status, "received");
    assert.match(c.body.payment.receipt.number, /^REC-2026-12-[0-9A-F]{6}$/);
    assert.equal(c.body.payment.receipt.mention, "Reçu entre les parties, ce n'est pas une facture ISD.");
    assert.deepEqual(c.body.payment.receipt.lines.slice(0, 2), ["Salaire de 60\u202f000 FCFA versé le 2 décembre 2026 (Mobile Money).", "Période : du 5 novembre 2026 au 4 décembre 2026."]);
    assert.match(c.body.payment.receipt.lines[2], /confirmé le 2 décembre 2026\.$/);
    assert.ok(!/\d{4}-\d{2}-\d{2}/.test(c.body.payment.receipt.lines.join(" ")), "aucune date ISO");
    const week = await as(FAMILY, "get", "/api/calendar?from=2026-12-01&to=2026-12-07");
    assert.deepEqual(week.body.missions[0].salaryDue, [{ date: "2026-12-05", frequency: "monthly", status: "received", paymentId: p.body.payment._id, due: false }]);
    const today = await as(FAMILY, "get", "/api/calendar/today");
    assert.deepEqual(today.body.salaryDue.map((d) => [d.date, d.status, d.due, d.offerId]), [["2026-12-05", "received", false, OFFER]]);
    assert.equal(notes(FAMILY).at(-1).title, "Salaire reçu");
    assert.equal((await as(PROVIDER, "post", `${base}/salary/payments/${p.body.payment._id}/dispute`)).status, 409);
    assert.equal(db.all(Invoice)[0].amount, 12000, "facture ISD intacte");
  });

  test("« Je n'ai pas reçu » : la famille est prévenue, lien vers le support", async () => {
    setup();
    const p = await as(FAMILY, "post", `${base}/salary/payments`, { dueDate: TODAY, amount: 60000, method: "cash" });
    const d = await as(PROVIDER, "post", `${base}/salary/payments/${p.body.payment._id}/dispute`, { message: "Rien reçu pour l'instant" });
    assert.equal(d.body.payment.status, "disputed");
    assert.deepEqual(d.body.support, { route: "/api/support" });
    assert.equal(notes(FAMILY).at(-1).title, "Salaire non reçu");
    assert.match(notes(FAMILY).at(-1).message, /support ISD/);
    assert.equal((await as(FAMILY, "post", `${base}/salary/payments`, { dueDate: TODAY, amount: 60000, method: "cash" })).status, 201, "nouvelle déclaration possible après un litige");
  });
});

describe("Suivi scolaire (répétiteur)", () => {
  test("mission nounou : 409", async () => {
    setup();
    const r = await as(FAMILY, "get", `${base}/school`);
    assert.equal(r.status, 409);
    assert.equal(r.body.message, "Le suivi scolaire concerne les missions de répétiteur.");
  });
  test("matières, appréciations de séance (répétiteur), notes (les deux), calendrier indicatif", async () => {
    setup({ serviceType: "tutor" });
    const s = await as(FAMILY, "put", `${base}/school/subjects`, { subjects: [{ name: "Maths", objectives: "Fractions" }] });
    assert.deepEqual(s.body.subjects, [{ name: "Maths", objectives: "Fractions" }]);
    assert.equal((await as(FAMILY, "post", `${base}/school/entries`, { kind: "session", date: TODAY, subject: "Maths", rating: 3 })).status, 403);
    const e = await as(PROVIDER, "post", `${base}/school/entries`, { kind: "session", date: TODAY, subject: "Maths", rating: 3, comment: "Bons progrès" });
    assert.equal(e.status, 201);
    const g = await as(FAMILY, "post", `${base}/school/entries`, { kind: "grade", date: TODAY, subject: "Maths", score: 14, outOf: 20, label: "Contrôle" });
    assert.equal(g.body.entry.by, "family");
    assert.equal((await as(PROVIDER, "delete", `${base}/school/entries/${g.body.entry._id}`)).status, 403);
    const r = await as(PROVIDER, "get", `${base}/school`);
    assert.equal(r.body.entries.length, 2);
    assert.equal(r.body.calendar.indicative, true);
    const cal = await as(FAMILY, "get", `${base}/calendar?from=2026-12-18&to=2026-12-25`);
    assert.deepEqual(cal.body.school.map((x) => x.key), ["noel"]);
    assert.equal((await as(FAMILY, "delete", `${base}/school/entries/${g.body.entry._id}`)).body.deleted, true);
  });
});

describe("« Ma semaine » : toutes les missions, Aujourd'hui, événements privés, préférences", () => {
  function secondMission() {
    db.seed(Invoice, { _id: "64b0000000000000000000f3", offerId: OFFER2, family: FAMILY, provider: STRANGER, status: "paid", reference: "ISD-CAL2", amount: 5000 });
    db.seed(Contract, {
      _id: CONTRACT2, offerId: OFFER2, invoiceId: "64b0000000000000000000f3", family: FAMILY, provider: STRANGER, createdAt: new Date("2026-11-20T00:00:00Z"),
      terms: { family: { firstName: "Marie" }, provider: { firstName: "Zoé" }, serviceType: "tutor", description: "Soutien en maths", agreedPrice: 3000, unit: "session", startDate: new Date("2026-11-20T00:00:00Z") },
      acceptedAt: { family: new Date(), provider: new Date() },
    });
    db.seed(MissionCalendar, { contractId: CONTRACT2, offerId: OFFER2, family: FAMILY, provider: STRANGER, versions: [{ slots: [{ days: [2, 4], start: "17:00", end: "19:00", subjects: ["Maths"] }], effectiveFrom: "2026-11-20", proposedBy: "family", confirmedAt: new Date() }] });
  }
  test("vue de la semaine : une couleur par mission, créneaux, tâches, échéances, calendrier scolaire", async () => {
    setup();
    secondMission();
    await as(FAMILY, "post", `${base}/tasks`, { title: "Bain", date: TODAY, time: "16:00", icon: "bath" });
    const r = await as(FAMILY, "get", "/api/calendar");
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.from, r.body.to], ["2026-11-30", "2026-12-06"]);
    assert.deepEqual(r.body.missions.map((m) => [m.mission.offerId, m.mission.colorIndex, m.occurrences.length]), [[OFFER, 0, 5], [OFFER2, 1, 2]]);
    assert.equal(r.body.missions[0].tasks.length, 1);
    assert.deepEqual(r.body.missions[0].salaryDue, [{ date: TODAY, frequency: "monthly", status: "due", paymentId: null, due: true }]);
    assert.ok(Array.isArray(r.body.school));
    const p = await as(PROVIDER, "get", "/api/calendar");
    assert.deepEqual(p.body.missions.map((m) => m.mission.offerId), [OFFER], "le prestataire ne voit que ses missions");
    assert.equal(p.body.missions[0].mission.role, "provider");
    assert.equal(p.body.missions[0].mission.other.firstName, "Marie");
  });

  test("Aujourd'hui : prochain créneau, tâches du jour, retards", async () => {
    setup({ now: new Date("2026-12-02T10:00:00Z") });
    await MissionTask.create({ contractId: CONTRACT, offerId: OFFER, title: "Repas", date: "2026-12-01", time: "12:00", icon: "meal" });
    await MissionTask.create({ contractId: CONTRACT, offerId: OFFER, title: "Sieste", date: TODAY, time: "14:00", icon: "nap" });
    const r = await as(PROVIDER, "get", "/api/calendar/today");
    assert.equal(r.body.date, TODAY);
    assert.deepEqual(r.body.nextSlot, { offerId: OFFER, date: TODAY, start: "07:00", end: "17:00", colorIndex: 0 });
    assert.deepEqual(r.body.tasks.map((x) => x.title), ["Sieste"]);
    assert.deepEqual(r.body.late.map((x) => x.title), ["Repas"]);
  });

  test("événements personnels : visibles du seul auteur", async () => {
    setup();
    const bad = await as(PROVIDER, "post", "/api/calendar/events", { title: "", date: TODAY, start: "10:00", end: "09:00" });
    assert.deepEqual(Object.keys(bad.body.errors).sort(), ["end", "title"]);
    const e = await as(PROVIDER, "post", "/api/calendar/events", { title: "Rendez-vous médical", date: TODAY, start: "18:00", end: "19:00", kind: "appointment" });
    assert.equal(e.status, 201);
    const id = e.body.event._id;
    assert.equal((await as(PROVIDER, "get", "/api/calendar")).body.personal[0].title, "Rendez-vous médical");
    assert.deepEqual((await as(FAMILY, "get", "/api/calendar")).body.personal, []);
    assert.deepEqual((await as(FAMILY, "get", "/api/calendar/events")).body.events, []);
    assert.equal((await as(FAMILY, "patch", `/api/calendar/events/${id}`, { title: "Piraté" })).status, 404);
    assert.equal((await as(FAMILY, "delete", `/api/calendar/events/${id}`)).status, 404);
    assert.equal((await as(PROVIDER, "patch", `/api/calendar/events/${id}`, { end: "17:00" })).body.message, "L'heure de fin doit être après l'heure de début.");
    assert.equal((await as(PROVIDER, "patch", `/api/calendar/events/${id}`, { title: "Pharmacie" })).body.event.title, "Pharmacie");
    assert.equal((await as(PROVIDER, "delete", `/api/calendar/events/${id}`)).body.deleted, true);
    assert.equal((await as(PROVIDER, "get", "/api/calendar/events?from=2026-12-01&to=2026-12-31")).body.events.length, 0);
  });

  test("préférences : catégorie coupée = pas de notification, mises à jour temps réel maintenues", async () => {
    setup();
    const d = await as(PROVIDER, "get", "/api/calendar/preferences");
    assert.deepEqual(d.body.preferences, { muted: [], quietHours: { start: "21:00", end: "06:00" }, localReminders: true });
    assert.equal((await as(PROVIDER, "put", "/api/calendar/preferences", { muted: ["inconnue"] })).status, 400);
    const p = await as(PROVIDER, "put", "/api/calendar/preferences", { muted: ["tasks"], quietHours: { start: "22:00", end: "05:30" } });
    assert.deepEqual(p.body.preferences.muted, ["tasks"]);
    await as(FAMILY, "post", `${base}/tasks`, { title: "Bain", date: TODAY, icon: "bath" });
    assert.equal(notes(PROVIDER).length, 0);
    assert.equal(events("calendar:notification").length, 0);
    assert.ok(events("calendar:update").some((e) => e.room === `user:${PROVIDER}`));
  });

  test("jeton push enregistré, jamais renvoyé", async () => {
    setup();
    assert.equal((await as(PROVIDER, "put", "/api/calendar/push-token", { token: "a b" })).status, 400);
    assert.deepEqual((await as(PROVIDER, "put", "/api/calendar/push-token", { token: "ExponentPushToken[abc]" })).body, { ok: true });
    assert.equal(db.all(User).find((u) => u._id === PROVIDER).pushToken, "ExponentPushToken[abc]");
    assert.equal(User.schema.path("pushToken").options.select, false);
  });

  test("calendrier scolaire : dates indicatives", async () => {
    setup();
    const r = await as(FAMILY, "get", "/api/calendar/school-calendar");
    assert.equal(r.body.indicative, true);
    assert.equal(r.body.schoolYear, "2026-2027");
  });

  test("socket : calendar:notification accompagne la notification in-app", async () => {
    setup();
    await as(FAMILY, "post", `${base}/tasks`, { title: "Bain", date: TODAY, icon: "bath" });
    const [n] = events("calendar:notification");
    assert.equal(n.room, `user:${PROVIDER}`);
    assert.deepEqual(n.data, { title: "Nouvelle tâche", message: notes(PROVIDER)[0].message, category: "tasks", offerId: OFFER, kind: "calendar" });
    assert.deepEqual(events("calendar:update")[0].data, { offerId: OFFER, kind: "task", id: db.all(MissionTask)[0]._id, date: TODAY });
  });

  test("activeMissions : facture non réglée ou parties différentes = mission absente de « Ma semaine »", async () => {
    setup();
    secondMission();
    await Invoice.updateOne({ offerId: OFFER2 }, { $set: { status: "pending" } });
    assert.deepEqual((await as(FAMILY, "get", "/api/calendar")).body.missions.map((m) => m.mission.offerId), [OFFER]);
    await Invoice.updateOne({ offerId: OFFER2 }, { $set: { status: "paid", provider: PROVIDER } });
    assert.deepEqual((await as(FAMILY, "get", "/api/calendar")).body.missions.map((m) => m.mission.offerId), [OFFER], "parties différentes");
    assert.deepEqual((await as(FAMILY, "get", "/api/calendar/today")).body.missions.map((m) => m.offerId), [OFFER]);
  });
});

describe("Notifications du calendrier : neutres, et réduites à une ligne une fois la mission terminée", () => {
  test("aucun texte saisi, motif ni montant dans les notifications", async () => {
    setup({ serviceType: "tutor" });
    const t1 = await as(FAMILY, "post", `${base}/tasks`, { title: "Réviser les tables de 7", details: "Secret de famille", date: TODAY, icon: "math" });
    await as(PROVIDER, "put", `${base}/tasks/${t1.body.task._id}/occurrences/${TODAY}`, { status: "terminee", note: "Note très personnelle" });
    await as(PROVIDER, "post", `${base}/absences`, { kind: "absence", from: "2026-12-03", reason: "maladie", message: "Paludisme" });
    await as(FAMILY, "post", `${base}/absences`, { kind: "day_off", from: "2026-12-07", message: "Enterrement au village" });
    await as(FAMILY, "put", `${base}/salary/schedule`, { frequency: "monthly", dayOfMonth: 5 });
    const p = await as(FAMILY, "post", `${base}/salary/payments`, { dueDate: "2026-12-05", amount: 61234, method: "mobile_money" });
    await as(PROVIDER, "post", `${base}/salary/payments/${p.body.payment._id}/dispute`, { message: "Rien vu" });
    await as(PROVIDER, "put", `${base}/school/subjects`, { subjects: [{ name: "Maths", objectives: "Objectif confidentiel" }] });
    const all = JSON.stringify([db.all(Notification), events("calendar:notification")]);
    for (const secret of ["Réviser", "Secret", "personnelle", "maladie", "Paludisme", "Enterrement", "FCFA", "Mobile Money", "Rien vu", "confidentiel"]) {
      assert.ok(!all.includes(secret), secret);
    }
    // Montant (61 234) sous toutes ses écritures. Pas « 61 » seul : les identifiants générés au
    // hasard (_id, ref) le contiennent parfois, ce qui faisait échouer le test sans fuite réelle.
    assert.doesNotMatch(all, /61[\s\u00a0\u202f.,]?234/, "montant du salaire");
    assert.ok(titles2(FAMILY).includes("Matières mises à jour"), "l'autre partie est prévenue");
    const cal = db.all(MissionCalendar)[0];
    assert.equal(cal.subjectsUpdatedBy, "provider");
    assert.ok(cal.subjectsUpdatedAt);
    const school = await as(FAMILY, "get", `${base}/school`);
    assert.equal(school.body.subjectsUpdatedBy, "provider");
  });

  test("GET /api/notifications : mission terminée → titre et message neutres", async () => {
    setup();
    db.seed(Notification, [
      { userId: FAMILY, title: "Rappel : Donner le Doliprane", message: "Ancien texte avec un détail", type: "system_alert", metadata: { offerId: OFFER, kind: "calendar", category: "tasks", ref: "x" } },
      { userId: FAMILY, title: "Facture ISD disponible", message: "Montant : 12 000 FCFA", type: "chat_message", metadata: { offerId: OFFER } },
    ]);
    let r = await as(FAMILY, "get", "/api/notifications");
    assert.ok(r.body.data.some((n) => n.title === "Rappel : Donner le Doliprane"), "mission en cours : inchangée");
    await Contract.updateOne({ _id: CONTRACT }, { $set: { endedAt: new Date(NOW.getTime() - DAY) } });
    r = await as(FAMILY, "get", "/api/notifications");
    const cal = r.body.data.find((n) => n.metadata.kind === "calendar");
    assert.deepEqual([cal.title, cal.message], ["Calendrier de mission", "Mission terminée : le calendrier est archivé."]);
    assert.deepEqual(cal.metadata, { kind: "calendar", offerId: OFFER, category: "tasks", locked: true });
    assert.ok(!JSON.stringify(r.body).includes("Doliprane"));
    assert.ok(r.body.data.some((n) => n.title === "Facture ISD disponible"), "les autres notifications ne changent pas");
  });

  test("texte push neutre prêt pour la build de production", () => {
    const { PUSH_TEXT } = require("../services/calendar/notify");
    assert.deepEqual(PUSH_TEXT, { title: "ISD", body: "Du nouveau dans « Ma semaine »." });
    assert.ok(Object.isFrozen(PUSH_TEXT));
  });
});

describe("Garde-fous en base et journaux", () => {
  test("index uniques partiels : un seul versement en vigueur par échéance, pas deux fois la même absence", async () => {
    const sp = SalaryPayment.schema.indexes().find(([k]) => k.contractId && k.dueDate);
    assert.deepEqual(sp[1].partialFilterExpression, { active: true });
    assert.equal(sp[1].unique, true);
    const ab = Absence.schema.indexes().find(([k, o]) => o.unique);
    assert.deepEqual(Object.keys(ab[0]), ["contractId", "by", "kind", "from"]);
    setup();
    await SalaryPayment.create({ contractId: CONTRACT, offerId: OFFER, dueDate: TODAY, amount: 1, method: "cash", paidOn: TODAY, declaredAt: new Date() });
    mock.method(SalaryPayment, "findOne", () => ({ lean: async () => null })); // course : la vérification préalable ne voit rien
    const r = await as(FAMILY, "post", `${base}/salary/payments`, { dueDate: TODAY, amount: 60000, method: "cash" });
    assert.equal(r.status, 409);
    assert.equal(r.body.message, "Ce versement est déjà enregistré.");
    mock.restoreAll();
    mock.timers.reset();
    setup();
    await Absence.create({ contractId: CONTRACT, offerId: OFFER, kind: "absence", by: "provider", from: "2026-12-03", to: "2026-12-03", reason: "autre", status: "declared" });
    mock.method(Absence, "findOne", () => ({ lean: async () => null }));
    const a = await as(PROVIDER, "post", `${base}/absences`, { kind: "absence", from: "2026-12-03", reason: "maladie" });
    assert.equal(a.status, 409);
    assert.equal(a.body.message, "Une absence est déjà enregistrée sur ces dates.");
  });

  test("pointage impossible sur un planning seulement proposé", async () => {
    setup({ plan: false });
    await as(FAMILY, "put", `${base}/plan`, { slots: [{ days: [1, 2, 3, 4, 5], start: "07:00", end: "17:00" }], effectiveFrom: TODAY });
    const r = await as(PROVIDER, "post", `${base}/checkins`, { action: "arrive" });
    assert.equal(r.status, 409);
    assert.equal(r.body.message, "Le planning n'est pas encore confirmé : pointage impossible.");
  });

  test("erreurs : nom et code seulement, jamais err.message", async () => {
    setup();
    const logged = [];
    mock.method(console, "error", (...args) => logged.push(args.map(String).join(" ")));
    mock.method(MissionTask, "create", async () => { const e = new Error("Validation failed: title « Donner le Doliprane »"); e.name = "ValidationError"; throw e; });
    const r = await as(FAMILY, "post", `${base}/tasks`, { title: "Donner le Doliprane", date: TODAY, icon: "task" });
    assert.equal(r.status, 500);
    assert.ok(logged.some((l) => l.includes("ValidationError")));
    assert.ok(!logged.join("\n").includes("Doliprane"));
  });

});

describe("Points de l'essai de bout en bout", () => {
  test("salaire : première période depuis le début de la mission, estimation au prorata, statut des échéances", async () => {
    setup();
    await Contract.updateOne({ _id: CONTRACT }, { $set: { "terms.startDate": new Date("2026-11-17T00:00:00Z") } });
    await MissionCalendar.updateOne({ contractId: CONTRACT }, { $set: { salary: { frequency: "monthly", dayOfMonth: 2, setAt: new Date() } } });
    const g = await as(FAMILY, "get", `${base}/salary`);
    assert.deepEqual([g.body.next.dueDate, g.body.next.periodFrom, g.body.next.periodTo, g.body.next.partial], [TODAY, "2026-11-17", "2026-12-01", true]);
    assert.equal(g.body.next.estimate.amount, 30000);
    assert.match(g.body.next.estimate.label, /prorata/);
    const p = await as(FAMILY, "post", `${base}/salary/payments`, { dueDate: TODAY, amount: 30000, method: "cash" });
    assert.equal(p.body.payment.periodFrom, "2026-11-17");
    let w = await as(PROVIDER, "get", `${base}/calendar?from=${TODAY}&to=${TODAY}`);
    assert.deepEqual(w.body.salaryDue.map((d) => [d.status, d.due]), [["declared", true]]);
    await as(PROVIDER, "post", `${base}/salary/payments/${p.body.payment._id}/dispute`);
    w = await as(PROVIDER, "get", `${base}/calendar?from=${TODAY}&to=${TODAY}`);
    assert.deepEqual(w.body.salaryDue.map((d) => [d.status, d.due]), [["disputed", true]]);
  });

  test("« Tâche terminée » une seule fois par occurrence", async () => {
    setup();
    const tk = await as(FAMILY, "post", `${base}/tasks`, { title: "Bain", date: TODAY, icon: "bath" });
    const url = `${base}/tasks/${tk.body.task._id}/occurrences/${TODAY}`;
    for (const status of ["terminee", "en_cours", "terminee", "en_cours", "terminee"]) await as(PROVIDER, "put", url, { status });
    assert.equal(notes(FAMILY).filter((n) => n.title === "Tâche terminée").length, 1);
    assert.equal(db.all(TaskOccurrence)[0].history.length, 5, "historique complet");
  });

  test("GET /tasks?includeStopped=1 : tâches supprimées comprises", async () => {
    setup();
    const tk = await as(FAMILY, "post", `${base}/tasks`, { title: "Bain", date: "2026-12-03", icon: "bath" });
    await as(FAMILY, "delete", `${base}/tasks/${tk.body.task._id}`);
    assert.equal((await as(FAMILY, "get", `${base}/tasks`)).body.tasks.length, 0);
    const all = await as(FAMILY, "get", `${base}/tasks?includeStopped=1`);
    assert.equal(all.body.tasks.length, 1);
    assert.equal(all.body.tasks[0].stoppedFrom, TODAY);
  });

  test("PUT /logs/:date fusionne : les rubriques absentes gardent leur valeur", async () => {
    setup({ now: new Date("2026-12-02T17:30:00Z") });
    await as(PROVIDER, "put", `${base}/logs/${TODAY}`, { meals: "bien", mood: "joyeux", note: "Belle journée" });
    const r = await as(PROVIDER, "put", `${base}/logs/${TODAY}`, { napMinutes: 60 });
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.log.meals, r.body.log.mood, r.body.log.note, r.body.log.napMinutes], ["bien", "joyeux", "Belle journée", 60]);
    const cleared = await as(PROVIDER, "put", `${base}/logs/${TODAY}`, { note: "" });
    assert.equal(cleared.body.log.note, "", "une rubrique envoyée vide est effacée");
    assert.equal(cleared.body.log.meals, "bien");
  });

  test("400 pour « Aucun créneau prévu à cette date… » et « Résumé possible pour aujourd'hui ou hier »", async () => {
    setup();
    const e = await as(FAMILY, "post", `${base}/exceptions`, { kind: "cancel", date: "2026-12-05", start: "07:00" });
    assert.deepEqual([e.status, e.body.errors.start], [400, "Aucun créneau prévu à cette date et cette heure."]);
    const c = await as(PROVIDER, "post", `${base}/checkins`, { action: "arrive", slot: "09:00" });
    assert.deepEqual([c.status, c.body.errors.slot], [400, "Aucun créneau prévu à cette date et cette heure."]);
    const l = await as(PROVIDER, "put", `${base}/logs/2026-11-20`, { note: "x" });
    assert.deepEqual([l.status, l.body.errors.date], [400, "Résumé possible pour aujourd'hui ou hier."]);
  });

  test("fin immédiate : mission:locked marqué, le planificateur ne le renvoie pas", async () => {
    setup();
    const ReminderLog = M("ReminderLog");
    db.install(ReminderLog);
    const payment = require("../services/payment");
    const desc = Object.getOwnPropertyDescriptor(mongoose.connection, "readyState");
    Object.defineProperty(mongoose.connection, "readyState", { get: () => 1, configurable: true });
    try {
      payment.emitLocked(io, { offerId: OFFER, family: FAMILY, provider: PROVIDER });
      await new Promise((r) => setImmediate(r));
    } finally {
      if (desc) Object.defineProperty(mongoose.connection, "readyState", desc); else delete mongoose.connection.readyState;
    }
    assert.deepEqual(db.all(ReminderLog).map((x) => x.key), [`locked:offer:${OFFER}`]);
    assert.equal(events("mission:locked").length, 2);
    await Contract.updateOne({ _id: CONTRACT }, { $set: { endedAt: new Date(NOW.getTime() - 60000) } });
    db.install(M("SchedulerLock"));
    await require("../services/calendar/scheduler").tick(io, NOW, { force: true });
    assert.equal(events("mission:locked").length, 2, "pas de second envoi");
  });
});
