// Contacts de confiance des nounous : saisie, barrière « avant de postuler », visibilité selon l'état
// de la mission, cases « J'ai appelé », rappels du planificateur, « À faire », vue admin, purge.
// Base en mémoire (test/support/memoryDb.js) : aucune connexion à MongoDB.
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { buildApp } = require("./helpers");
const { MemoryDb } = require("./support/memoryDb");
const sanctions = require("../services/sanctions");
const trust = require("../services/trustContacts");
const scheduler = require("../services/calendar/scheduler");
const { writeLimiter } = require("../routes/trustContactRoutes");
const { limiters } = require("../routes/offerRoutes");

const M = (n) => require(`../models/${n}`);
const { ChatSession, ChatMessage } = require("../models/Chat");
const [Invoice, Contract, User, Notification, AdminLog, TrustCheck, Offer, MissionCalendar, PlanException, Absence, CheckIn, CalendarPreference,
  ReminderLog, SchedulerLock, MissionTask, TaskOccurrence, DailyLog, SalaryPayment, SchoolEntry, SchoolReport, ChildSheet, IdentityCheck, MissionReview] = [
  "Invoice", "Contract", "User", "Notification", "AdminLog", "TrustCheck", "Offer", "MissionCalendar", "PlanException", "Absence", "CheckIn", "CalendarPreference",
  "ReminderLog", "SchedulerLock", "MissionTask", "TaskOccurrence", "DailyLog", "SalaryPayment", "SchoolEntry", "SchoolReport", "ChildSheet", "IdentityCheck", "MissionReview",
].map(M);
const MODELS = [Invoice, Contract, User, Notification, AdminLog, TrustCheck, Offer, MissionCalendar, PlanException, Absence, CheckIn, CalendarPreference,
  ReminderLog, SchedulerLock, MissionTask, TaskOccurrence, DailyLog, SalaryPayment, SchoolEntry, SchoolReport, ChildSheet, IdentityCheck, MissionReview, ChatSession, ChatMessage];

const emitted = [];
const io = { to: (room) => ({ emit: (event, data) => emitted.push({ room, event, data }) }) };
const app = buildApp();
app.set("io", io);

const FAMILY = "64b0000000000000000000a1";
const NANNY = "64b0000000000000000000c1";
const TUTOR = "64b0000000000000000000c2";
const STRANGER = "64b0000000000000000000d1";
const ADMIN = "64b0000000000000000000e1";
const OFFER = "64b0000000000000000000b1";
const INVOICE = "64b0000000000000000000f1";
const CONTRACT = "64b0000000000000000000f2";
const C1 = "64b00000000000000000c0a1";
const C2 = "64b00000000000000000c0a2";
const DAY = 86400000;
const NOW = new Date("2026-12-02T10:00:00Z"); // mercredi, Abidjan = UTC
const ROLE = { [FAMILY]: "family", [NANNY]: "nanny", [TUTOR]: "tutor", [STRANGER]: "family", [ADMIN]: "family" };

const CONTACTS = [
  { _id: C1, firstName: "Aya", lastName: "Koné", phone: "+2250711111111", relation: "sibling", relationOther: null },
  { _id: C2, firstName: "Paul", lastName: "Traoré", phone: "+2250522222222", relation: "former_employer", relationOther: null },
];
const INPUT = [
  { firstName: "Aya", lastName: "Koné", phone: "07 11 11 11 11", relation: "sibling" },
  { firstName: "Paul", lastName: "Traoré", phone: "+225 05 22 22 22 22", relation: "former_employer" },
];

let db;
// state : unpaid | pending (payé, engagements non validés) | active | ended
function setup({ now = NOW, state = "active", contacts = CONTACTS, serviceType = "nanny", validatedAt = new Date("2026-12-01T09:00:00Z"), plan = false, startDate = new Date("2026-12-07T00:00:00Z") } = {}) {
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  db = new MemoryDb();
  for (const Model of MODELS) db.install(Model);
  writeLimiter.reset();
  limiters.applyLimiter.reset();
  emitted.length = 0;
  const provider = serviceType === "nanny" ? NANNY : TUTOR;
  db.seed(User, [
    { _id: FAMILY, role: "family", email: "marie@exemple.ci", password: "x", firstName: "Marie", lastName: "Yao", phone: "+2250700000001", city: "Abidjan" },
    {
      _id: NANNY, role: "nanny", serviceType: "nanny", email: "awa@exemple.ci", password: "x", firstName: "Awa", lastName: "Bamba", phone: "+2250700000002", city: "Abidjan",
      ...(contacts ? { trustContacts: contacts, trustContactsConsentAt: new Date("2026-11-20T00:00:00Z"), trustContactsUpdatedAt: new Date("2026-11-20T00:00:00Z") } : {}),
    },
    { _id: TUTOR, role: "tutor", serviceType: "tutor", email: "ali@exemple.ci", password: "x", firstName: "Ali", lastName: "Diallo", phone: "+2250700000005", city: "Abidjan" },
    { _id: STRANGER, role: "family", email: "x@exemple.ci", password: "x", firstName: "Zoé", lastName: "Bi", phone: "+2250700000003", city: "Abidjan" },
    { _id: ADMIN, role: "family", isAdmin: true, email: "admin@exemple.ci", password: "x", firstName: "Équipe", lastName: "ISD", phone: "+2250700000004", city: "Abidjan" },
  ]);
  db.seed(Offer, { _id: OFFER, family: FAMILY, serviceType, description: "Garde de Léa", price: 60000, city: "Abidjan", status: "closed", acceptedProvider: provider });
  db.seed(Invoice, {
    _id: INVOICE, offerId: OFFER, family: FAMILY, provider, status: state === "unpaid" ? "pending" : "paid", reference: "ISD-TRU1", amount: 12000,
    startDate, guaranteeUntil: new Date(now.getTime() + 20 * DAY),
  });
  if (state !== "unpaid") {
    db.seed(Contract, {
      _id: CONTRACT, offerId: OFFER, invoiceId: INVOICE, family: FAMILY, provider, createdAt: new Date("2026-11-30T00:00:00Z"),
      terms: { family: { firstName: "Marie", lastName: "Yao" }, provider: { firstName: "Awa", lastName: "Bamba", role: serviceType }, serviceType, description: "Garde de Léa", agreedPrice: 60000, unit: "month", startDate },
      acceptedAt: { family: new Date(validatedAt.getTime() - 3600000), provider: state === "pending" ? null : validatedAt },
      endedAt: state === "ended" ? new Date(now.getTime() - DAY) : null,
    });
  }
  if (plan) {
    db.seed(MissionCalendar, {
      contractId: CONTRACT, offerId: OFFER, family: FAMILY, provider, pending: null,
      versions: [{ slots: [{ days: [1, 2, 3, 4, 5], start: "07:00", end: "17:00", subjects: [] }], effectiveFrom: "2026-12-09", proposedBy: "family", confirmedAt: new Date("2026-12-01T00:00:00Z") }],
    });
  }
}
const tokenOf = (id) => jwt.sign({ id, role: ROLE[id] }, process.env.JWT_SECRET, { expiresIn: "1h" });
const as = (id, method, url, body, target = app) => {
  const r = request(target)[method](url).set("Authorization", `Bearer ${tokenOf(id)}`);
  return body ? r.send(body) : r;
};
const notesOf = (userId) => db.all(Notification).filter((n) => String(n.userId) === userId);
const trustUrl = `/api/payments/${OFFER}/trust-contacts`;
const check = (contactId, body, who = FAMILY) => as(who, "put", `${trustUrl}/${contactId}/check`, body);
const restrict = () => mock.method(sanctions, "getStatus", async () => ({ restrictedUntil: new Date(Date.now() + DAY), banPending: false }));

afterEach(() => { mock.restoreAll(); mock.timers.reset(); });

// ---------------------------------------------------------------------------
describe("Saisie par la nounou (GET / PUT /api/trust-contacts/me)", () => {
  test("GET : nounou sans contacts → required, incomplet, liste des liens en français", async () => {
    setup({ contacts: null });
    const r = await as(NANNY, "get", "/api/trust-contacts/me");
    assert.equal(r.status, 200);
    assert.equal(r.body.required, true);
    assert.equal(r.body.complete, false);
    assert.deepEqual(r.body.contacts, []);
    assert.equal(r.body.consentAt, null);
    assert.deepEqual(r.body.relations.map((x) => x.value), ["parent", "sibling", "spouse", "uncle_aunt", "cousin", "grandparent", "former_employer", "other"]);
    assert.equal(r.body.relations.find((x) => x.value === "sibling").label, "Frère / sœur");
  });

  test("GET : répétiteur et famille ne sont pas concernés", async () => {
    setup();
    for (const who of [TUTOR, FAMILY]) {
      const r = await as(who, "get", "/api/trust-contacts/me");
      assert.deepEqual(r.body, { required: false });
    }
  });

  test("PUT : enregistre deux contacts, numéros normalisés (+225), consentement daté", async () => {
    setup({ contacts: null });
    const r = await as(NANNY, "put", "/api/trust-contacts/me", { contacts: INPUT, consent: true });
    assert.equal(r.status, 200);
    assert.equal(r.body.complete, true);
    assert.equal(r.body.contacts.length, 2);
    assert.equal(r.body.contacts[0].phone, "+2250711111111");
    assert.equal(r.body.contacts[1].phone, "+2250522222222");
    assert.equal(r.body.contacts[0].relationLabel, "Frère / sœur");
    assert.ok(r.body.consentAt);
    const saved = db.all(User).find((u) => u._id === NANNY);
    assert.equal(saved.trustContacts.length, 2);
    assert.ok(saved.trustContactsUpdatedAt);
    const me = await as(NANNY, "get", "/api/trust-contacts/me");
    assert.equal(me.body.complete, true);
    assert.equal(me.body.contacts[1].lastName, "Traoré");
  });

  test("PUT : validation champ par champ (clés « contacts.i.champ »)", async () => {
    setup({ contacts: null });
    const cases = [
      [{ contacts: INPUT }, "consent"],
      [{ contacts: INPUT, consent: "true" }, "consent"],
      [{ contacts: [INPUT[0]], consent: true }, "contacts"],
      [{ contacts: [...INPUT, INPUT[0]], consent: true }, "contacts"],
      [{ contacts: [{ ...INPUT[0], phone: "12345" }, INPUT[1]], consent: true }, "contacts.0.phone"],
      [{ contacts: [{ ...INPUT[0], phone: "" }, INPUT[1]], consent: true }, "contacts.0.phone"],
      [{ contacts: [INPUT[0], { ...INPUT[1], phone: "0711111111" }], consent: true }, "contacts.1.phone"],
      [{ contacts: [{ ...INPUT[0], phone: "07 00 00 00 02" }, INPUT[1]], consent: true }, "contacts.0.phone"], // son propre numéro
      [{ contacts: [{ ...INPUT[0], firstName: "aya@gmail.com" }, INPUT[1]], consent: true }, "contacts.0.firstName"],
      [{ contacts: [{ ...INPUT[0], lastName: "Facebook" }, INPUT[1]], consent: true }, "contacts.0.lastName"],
      [{ contacts: [{ ...INPUT[0], lastName: "K".repeat(41) }, INPUT[1]], consent: true }, "contacts.0.lastName"],
      [{ contacts: [{ ...INPUT[0], firstName: "" }, INPUT[1]], consent: true }, "contacts.0.firstName"],
      [{ contacts: [INPUT[0], { ...INPUT[1], relation: "ami" }], consent: true }, "contacts.1.relation"],
      [{ contacts: [INPUT[0], { ...INPUT[1], relation: "other" }], consent: true }, "contacts.1.relationOther"],
      [{ contacts: [INPUT[0], { ...INPUT[1], relation: "other", relationOther: "voir www.exemple.com" }], consent: true }, "contacts.1.relationOther"],
      [{ contacts: [INPUT[0], { ...INPUT[1], relation: "other", relationOther: "x".repeat(41) }], consent: true }, "contacts.1.relationOther"],
      [{ contacts: [INPUT[0], "texte"], consent: true }, "contacts.1"],
    ];
    for (const [body, key] of cases) {
      writeLimiter.reset();
      const r = await as(NANNY, "put", "/api/trust-contacts/me", body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.ok(r.body.errors[key], `${key} attendu pour ${JSON.stringify(body)} : ${JSON.stringify(r.body.errors)}`);
      assert.ok(r.body.message);
    }
    assert.equal(db.all(User).find((u) => u._id === NANNY).trustContacts, undefined, "rien d'enregistré");
    assert.equal(db.all(User).find((u) => u._id === NANNY).fraudAttempts, 0, "jamais de tentative comptée");
  });

  test("PUT : « Autre » avec un lien précisé est accepté et sert de libellé", async () => {
    setup({ contacts: null });
    const r = await as(NANNY, "put", "/api/trust-contacts/me", { contacts: [INPUT[0], { ...INPUT[1], relation: "other", relationOther: "Voisine" }], consent: true });
    assert.equal(r.status, 200);
    assert.equal(r.body.contacts[1].relationOther, "Voisine");
    assert.equal(r.body.contacts[1].relationLabel, "Voisine");
  });

  test("PUT : répétiteur et famille refusés ; compte restreint → 403 restricted", async () => {
    setup({ contacts: null });
    for (const who of [TUTOR, FAMILY]) {
      const r = await as(who, "put", "/api/trust-contacts/me", { contacts: INPUT, consent: true });
      assert.equal(r.status, 403);
    }
    restrict();
    const r = await as(NANNY, "put", "/api/trust-contacts/me", { contacts: INPUT, consent: true });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, "restricted");
  });

  test("GET /api/auth/me : trustContactsComplete (nounou), jamais les contacts eux-mêmes", async () => {
    setup();
    const r = await as(NANNY, "get", "/api/auth/me");
    assert.equal(r.status, 200);
    assert.equal(r.body.user.trustContactsComplete, true);
    const raw = JSON.stringify(r.body);
    assert.ok(!raw.includes("trustContacts\""), "pas de liste de contacts");
    for (const secret of ["0711111111", "0522222222", "Traoré"]) assert.ok(!raw.includes(secret), secret);
    setup({ contacts: null });
    assert.equal((await as(NANNY, "get", "/api/auth/me")).body.user.trustContactsComplete, false);
    assert.equal((await as(FAMILY, "get", "/api/auth/me")).body.user.trustContactsComplete, undefined);
    assert.equal((await as(TUTOR, "get", "/api/auth/me")).body.user.trustContactsComplete, undefined);
  });

  test("schéma : jamais sélectionnés par défaut (profil public, recherche, offres, populate)", () => {
    assert.equal(User.schema.path("trustContacts").options.select, false);
    const { PUBLIC_PROVIDER_FIELDS } = require("../controllers/nannyController");
    for (const sel of ["-password", PUBLIC_PROVIDER_FIELDS, "firstName lastName phone email city commune role", undefined]) {
      const q = new mongoose.Query({ _id: NANNY }, {}, User, User.collection); // vraie requête (aucun accès à la base)
      if (sel) q.select(sel);
      q._applyPaths();
      const f = q._fields || {};
      assert.ok(f.trustContacts === 0 || (f.trustContacts === undefined && Object.values(f).some((v) => v === 1)), `trustContacts exclu pour ${sel}`);
      assert.notEqual(f.trustContacts, 1);
    }
  });
});

// ---------------------------------------------------------------------------
describe("Barrière « avant de postuler » (403 trust_contacts_required)", () => {
  const appliedOffer = (extra = {}) => ({
    _id: OFFER, family: FAMILY, serviceType: "nanny", status: "open", price: 50000, targetProvider: null, applications: [],
    saves: 0, async save() { this.saves += 1; }, ...extra,
  });
  const nannyApp = (stage) => ({
    provider: NANNY, status: "pending", stage, sessionId: "s1", missionAgreed: { family: stage === "salary" ? new Date() : null, provider: stage === "salary" ? new Date() : null },
    proposedPrice: stage === "salary" ? 50000 : null, lastOfferBy: stage === "salary" ? "family" : null, history: stage === "salary" ? [{ by: "family", amount: 50000, unit: "month" }] : [], message: "",
  });

  test("candidature : nounou sans contacts bloquée, avec contacts acceptée ; répétiteur non concerné", async () => {
    setup({ contacts: null });
    const blocked = await as(NANNY, "post", `/api/offers/${OFFER}/apply`, {});
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.code, "trust_contacts_required");
    assert.equal(blocked.body.message, trust.REQUIRED.message);

    setup();
    const offer = appliedOffer();
    mock.method(Offer, "findById", async () => offer);
    const ok = await as(NANNY, "post", `/api/offers/${OFFER}/apply`, {});
    assert.equal(ok.status, 201);
    assert.equal(offer.applications.length, 1);

    setup({ contacts: null });
    const tutorOffer = appliedOffer({ serviceType: "tutor" });
    mock.method(Offer, "findById", async () => tutorOffer);
    const tutor = await as(TUTOR, "post", `/api/offers/${OFFER}/apply`, {});
    assert.equal(tutor.status, 201, "répétiteur jamais concerné");
  });

  test("offre retirée puis remise en ligne : nouvelle candidature possible ; un retrait volontaire reste définitif", async () => {
    setup({ contacts: null });
    const old = { provider: TUTOR, status: "rejected", stage: "rejected", closedReason: "offer_removed", message: "" };
    const offer = appliedOffer({ serviceType: "tutor", applications: [old] });
    mock.method(Offer, "findById", async () => offer);
    const again = await as(TUTOR, "post", `/api/offers/${OFFER}/apply`, { message: "Toujours disponible le soir." });
    assert.equal(again.status, 201, JSON.stringify(again.body));
    assert.deepEqual(offer.applications.map((a) => [a.status, a.stage]), [["pending", "applied"]]);

    setup({ contacts: null });
    const gone = appliedOffer({ serviceType: "tutor", applications: [{ provider: TUTOR, status: "withdrawn", stage: "withdrawn", closedReason: "withdrawn" }] });
    mock.method(Offer, "findById", async () => gone);
    const refused = await as(TUTOR, "post", `/api/offers/${OFFER}/apply`, {});
    assert.equal(refused.status, 400);
    assert.equal(gone.applications.length, 1);
  });

  test("accord sur la mission, salaire, acceptation : bloqués pour la nounou ; retirer son accord reste possible", async () => {
    setup({ contacts: null });
    mock.method(ChatSession, "findOne", async () => null);
    const discussion = appliedOffer({ applications: [nannyApp("discussion")] });
    mock.method(Offer, "findById", async () => discussion);
    const agree = await as(NANNY, "post", `/api/offers/${OFFER}/applications/${NANNY}/mission-agreement`, { agree: true });
    assert.equal(agree.body.code, "trust_contacts_required");
    const withdraw = await as(NANNY, "post", `/api/offers/${OFFER}/applications/${NANNY}/mission-agreement`, { agree: false });
    assert.equal(withdraw.status, 200, "retrait sans contacts : permis");
    assert.equal(discussion.saves, 0, "aucune écriture sur l'offre bloquée");

    mock.restoreAll();
    setup({ contacts: null });
    const salary = appliedOffer({ applications: [nannyApp("salary")] });
    mock.method(Offer, "findById", async () => salary);
    for (const url of [`/api/offers/${OFFER}/applications/${NANNY}/counter`, `/api/offers/${OFFER}/applications/${NANNY}/accept`, `/api/offers/${OFFER}/accept-proposal`]) {
      const r = await as(NANNY, "post", url, { amount: 55000 });
      assert.equal(r.status, 403, url);
      assert.equal(r.body.code, "trust_contacts_required", url);
    }
    assert.equal(salary.saves, 0);
    assert.equal(salary.status, "open");
  });
});

// ---------------------------------------------------------------------------
describe("Visibilité côté mission (GET /api/payments/:offerId/trust-contacts)", () => {
  test("facture non payée → 403 trust_contacts_not_ready", async () => {
    setup({ state: "unpaid" });
    for (const who of [FAMILY, NANNY]) {
      const r = await as(who, "get", trustUrl);
      assert.equal(r.status, 403);
      assert.equal(r.body.code, "trust_contacts_not_ready");
      assert.equal(r.body.message, trust.NOT_READY.message);
    }
  });

  test("payée mais engagements pas validés par les deux → 403 trust_contacts_not_ready", async () => {
    setup({ state: "pending" });
    const r = await as(FAMILY, "get", trustUrl);
    assert.equal(r.status, 403);
    assert.equal(r.body.code, "trust_contacts_not_ready");
  });

  test("engagements validés : la famille voit noms, téléphones, liens, cases et note", async () => {
    setup();
    const r = await as(FAMILY, "get", trustUrl);
    assert.equal(r.status, 200);
    assert.equal(r.body.allCalled, false);
    assert.equal(r.body.missing, false);
    assert.deepEqual(r.body.contacts.map((c) => [c.firstName, c.lastName, c.phone, c.relation, c.relationLabel, c.called, c.calledAt, c.note]), [
      ["Aya", "Koné", "+2250711111111", "sibling", "Frère / sœur", false, null, null],
      ["Paul", "Traoré", "+2250522222222", "former_employer", "Ancien employeur", false, null, null],
    ]);
  });

  test("la nounou voit l'état des appels, sans téléphone, nom de famille ni note", async () => {
    setup();
    await check(C1, { called: true, note: "Sa sœur la recommande vivement" });
    const r = await as(NANNY, "get", trustUrl);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.contacts.map((c) => Object.keys(c).sort()), [["_id", "called", "calledAt", "firstName", "relationLabel"], ["_id", "called", "calledAt", "firstName", "relationLabel"]]);
    assert.equal(r.body.contacts[0].called, true);
    assert.equal(r.body.allCalled, false);
    const raw = JSON.stringify(r.body);
    for (const secret of ["0711111111", "0522222222", "Koné", "Traoré", "recommande"]) assert.ok(!raw.includes(secret), secret);
  });

  test("mission terminée → 403 mission_ended (famille et nounou)", async () => {
    setup({ state: "ended" });
    for (const who of [FAMILY, NANNY]) {
      const r = await as(who, "get", trustUrl);
      assert.equal(r.status, 403);
      assert.equal(r.body.code, "mission_ended");
    }
    assert.equal((await check(C1, { called: true })).body.code, "mission_ended");
  });

  test("mission de répétiteur → 404 not_applicable ; autre compte → 404", async () => {
    setup({ serviceType: "tutor" });
    const r = await as(FAMILY, "get", trustUrl);
    assert.equal(r.status, 404);
    assert.equal(r.body.code, "not_applicable");
    setup();
    assert.equal((await as(STRANGER, "get", trustUrl)).status, 404);
    assert.equal((await as(STRANGER, "get", trustUrl)).body.code, undefined);
  });

  test("ancienne candidature (nounou sans contacts) : missing + invitation à les demander dans le chat", async () => {
    setup({ contacts: null });
    const r = await as(FAMILY, "get", trustUrl);
    assert.equal(r.status, 200);
    assert.equal(r.body.missing, true);
    assert.deepEqual(r.body.contacts, []);
    assert.equal(r.body.allCalled, false);
    assert.match(r.body.message, /chat/);
    assert.equal((await check(C1, { called: true })).status, 409);
  });
});

// ---------------------------------------------------------------------------
describe("« J'ai appelé » (PUT …/trust-contacts/:contactId/check)", () => {
  test("coche + note : réponse famille, notification neutre à la nounou une seule fois par contact", async () => {
    setup();
    const r = await check(C1, { called: true, note: "Rassurant" });
    assert.equal(r.status, 200);
    assert.equal(r.body.contacts[0].called, true);
    assert.ok(r.body.contacts[0].calledAt);
    assert.equal(r.body.contacts[0].note, "Rassurant");
    assert.equal(r.body.contacts[1].called, false);
    let notes = notesOf(NANNY);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].message, "La famille a appelé un de vos contacts de confiance.");
    assert.ok(!JSON.stringify(notes).includes("Rassurant") && !JSON.stringify(notes).includes("Aya"), "ni nom ni note");

    await check(C1, { called: false });
    const again = await check(C1, { called: true });
    assert.equal(again.body.contacts[0].note, "Rassurant", "note gardée si non envoyée");
    notes = notesOf(NANNY);
    assert.equal(notes.length, 1, "pas de seconde notification pour le même contact");
    const doc = db.all(TrustCheck).find((k) => k.contactId === C1);
    assert.deepEqual(doc.history.map((h) => h.called), [true, false, true], "historique conservé");

    const both = await check(C2, { called: true });
    assert.equal(both.body.allCalled, true);
    assert.equal(notesOf(NANNY).length, 2);
  });

  test("validation : called booléen, note ≤ 300 ; contact inconnu → 404", async () => {
    setup();
    assert.equal((await check(C1, { called: "oui" })).status, 400);
    const long = await check(C1, { called: true, note: "x".repeat(301) });
    assert.equal(long.status, 400);
    assert.ok(long.body.errors.note);
    assert.equal((await check(C1, { called: true, note: 12 })).status, 400);
    await check(C1, { called: true, note: "Note" });
    const cleared = await check(C1, { called: true, note: "" });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.contacts[0].note, null, "note vide → effacée");
    assert.equal((await check("64b00000000000000000c0ff", { called: true })).status, 404);
    assert.equal((await check("pas-un-id", { called: true })).status, 400);
    assert.equal(db.all(TrustCheck).length, 1);
  });

  test("famille seulement ; compte restreint → 403 restricted ; avant validation → not_ready", async () => {
    setup();
    assert.equal((await check(C1, { called: true }, NANNY)).status, 403);
    assert.equal((await check(C1, { called: true }, STRANGER)).status, 404);
    restrict();
    const r = await check(C1, { called: true });
    assert.equal(r.body.code, "restricted");
    mock.restoreAll();
    setup({ state: "pending" });
    assert.equal((await check(C1, { called: true })).body.code, "trust_contacts_not_ready");
  });

  test("contact modifié (nom, numéro ou lien) : case remise à zéro, famille prévenue (1 avis / 24 h), trust:updated à chaque fois", async () => {
    setup();
    await check(C1, { called: true });
    await check(C2, { called: true });
    // Mêmes contacts renvoyés à l'identique : rien n'est remis à zéro, aucun avis (mais l'événement part).
    let r = await as(NANNY, "put", "/api/trust-contacts/me", { contacts: INPUT, consent: true });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.contacts.map((c) => c._id), [C1, C2]);
    assert.equal(notesOf(FAMILY).length, 0);
    assert.equal((await as(FAMILY, "get", trustUrl)).body.allCalled, true);

    // Prénom corrigé : c'est un changement (F4).
    r = await as(NANNY, "put", "/api/trust-contacts/me", { contacts: [{ ...INPUT[0], firstName: "Ayana" }, INPUT[1]], consent: true });
    assert.notEqual(r.body.contacts[0]._id, C1);
    assert.equal(r.body.contacts[1]._id, C2);
    let view = await as(FAMILY, "get", trustUrl);
    assert.equal(view.body.contacts[0].firstName, "Ayana", "la famille voit la version à jour");
    assert.equal(view.body.contacts[0].called, false);
    assert.equal(view.body.contacts[1].called, true);
    assert.equal(notesOf(FAMILY).length, 1);
    assert.equal(notesOf(FAMILY)[0].message, "Les contacts de confiance de votre nounou ont changé.");

    // Nouveau numéro, puis nouveau lien, dans les 24 h : cases remises à zéro, pas de second avis.
    writeLimiter.reset();
    r = await as(NANNY, "put", "/api/trust-contacts/me", { contacts: [{ ...INPUT[0], firstName: "Ayana" }, { ...INPUT[1], phone: "0533333333" }], consent: true });
    assert.notEqual(r.body.contacts[1]._id, C2);
    view = await as(FAMILY, "get", trustUrl);
    assert.equal(view.body.contacts[1].called, false);
    assert.equal(view.body.contacts[1].phone, "+2250533333333");
    assert.equal(view.body.allCalled, false);
    const before = r.body.contacts[1]._id;
    r = await as(NANNY, "put", "/api/trust-contacts/me", { contacts: [{ ...INPUT[0], firstName: "Ayana" }, { ...INPUT[1], phone: "0533333333", relation: "parent" }], consent: true });
    assert.notEqual(r.body.contacts[1]._id, before, "lien modifié = changement");
    assert.equal(notesOf(FAMILY).length, 1, "dédoublonné : un avis par mission et par 24 h");
    assert.ok(!JSON.stringify(notesOf(FAMILY)).includes("0533333333"));
    // 25 h plus tard : nouvel avis possible.
    mock.timers.setTime(NOW.getTime() + 25 * 3600000);
    writeLimiter.reset();
    await as(NANNY, "put", "/api/trust-contacts/me", { contacts: [{ ...INPUT[0], firstName: "Aya" }, { ...INPUT[1], phone: "0533333333", relation: "parent" }], consent: true });
    assert.equal(notesOf(FAMILY).length, 2);

    assert.ok(db.all(TrustCheck).some((k) => k.contactId === C2), "ancien suivi conservé (historique)");
    const ev = emitted.filter((e) => e.event === "trust:updated");
    assert.equal(ev.length, 5, "un événement par enregistrement");
    assert.deepEqual(ev[0], { room: `user:${FAMILY}`, event: "trust:updated", data: { offerId: OFFER } });
  });

  test("réajout après retrait : la famille est prévenue que les contacts sont disponibles ; saisie refusée non comptée", async () => {
    setup();
    writeLimiter.reset();
    assert.equal((await as(NANNY, "delete", "/api/trust-contacts/me")).status, 200);
    const afterDelete = notesOf(FAMILY).length;
    mock.timers.setTime(NOW.getTime() + 25 * 3600000);
    // 6 saisies refusées (400) ne consomment pas la limite de 5 enregistrements par heure.
    for (let i = 0; i < 6; i += 1) {
      assert.equal((await as(NANNY, "put", "/api/trust-contacts/me", { contacts: [INPUT[0], { ...INPUT[1], phone: "123" }], consent: true })).status, 400);
    }
    const r = await as(NANNY, "put", "/api/trust-contacts/me", { contacts: INPUT, consent: true });
    assert.equal(r.status, 200);
    const notes = notesOf(FAMILY);
    assert.equal(notes.length, afterDelete + 1);
    assert.equal(notes[notes.length - 1].message, trust.AVAILABLE.message);
    assert.ok(!JSON.stringify(notes).includes(INPUT[0].phone));
  });

  test("instantané figé à la première coche (numéro masqué) ; admin : suivi orphelin « contact remplacé depuis »", async () => {
    setup();
    await check(C1, { called: true, note: "ok" });
    const snap = db.all(TrustCheck).find((k) => k.contactId === C1).snapshot;
    assert.deepEqual(snap, { firstName: "Aya", lastName: "Koné", relationLabel: "Frère / sœur", phoneMasked: "07 •• •• •• 11" });
    await check(C1, { called: false });
    await check(C1, { called: true });
    assert.deepEqual(db.all(TrustCheck).find((k) => k.contactId === C1).snapshot, snap, "figé");
    await as(NANNY, "put", "/api/trust-contacts/me", { contacts: [{ ...INPUT[0], phone: "0544444444" }, INPUT[1]], consent: true });
    const r = await as(ADMIN, "get", `/api/admin/contracts/${OFFER}`);
    const k = r.body.trustContacts.checks.find((x) => x.contactId === C1);
    assert.equal(k.replaced, true);
    assert.equal(k.status, "Contact remplacé depuis");
    assert.equal(k.snapshot.phoneMasked, "07 •• •• •• 11");
    assert.equal(r.body.trustContacts.consentVersion, trust.CONSENT_VERSION);
    assert.equal(trust.maskPhone("+2250522222222"), "05 •• •• •• 22");
  });

  test("limite : 60 mises à jour par heure et par compte", async () => {
    setup();
    require("../routes/paymentRoutes").trustCheckLimiter.reset();
    for (let i = 0; i < 60; i += 1) assert.equal((await check(C1, { called: i % 2 === 0 })).status, 200);
    assert.equal((await check(C1, { called: true })).status, 429);
    require("../routes/paymentRoutes").trustCheckLimiter.reset();
  });
});

// ---------------------------------------------------------------------------
describe("Rappels du planificateur (catégorie « trust »)", () => {
  const run = (iso) => scheduler.tick(io, new Date(iso), { force: true });
  const reminders = () => notesOf(FAMILY).filter((n) => n.title === "Contacts de confiance");

  test("jour de la validation : un rappel neutre à la famille, une seule fois (idempotent)", async () => {
    setup({ validatedAt: new Date("2026-12-02T09:00:00Z") });
    await run("2026-12-02T10:00:00Z");
    await run("2026-12-02T10:01:00Z");
    const r = reminders();
    assert.equal(r.length, 1);
    assert.equal(r[0].message, trust.REMINDER.message);
    assert.equal(r[0].metadata.category, "trust");
    assert.equal(notesOf(NANNY).filter((n) => n.title === "Contacts de confiance").length, 0, "jamais à la nounou");
  });

  test("heures calmes (21–6) : reporté au premier passage hors heures calmes", async () => {
    setup({ validatedAt: new Date("2026-12-01T22:00:00Z"), now: new Date("2026-12-01T22:30:00Z") });
    await run("2026-12-01T22:30:00Z");
    await run("2026-12-02T05:59:00Z");
    assert.equal(reminders().length, 0);
    await run("2026-12-02T06:00:00Z");
    assert.equal(reminders().length, 1);
  });

  test("pas de rattrapage : rappel « validation » ignoré après 7 jours ; la veille reste envoyée", async () => {
    setup({ validatedAt: new Date("2026-11-24T09:00:00Z"), startDate: new Date("2026-12-03T00:00:00Z") });
    await run("2026-12-02T10:00:00Z");
    assert.equal(reminders().length, 0, "validée il y a plus de 7 jours");
    await run("2026-12-02T18:00:00Z");
    assert.equal(reminders().length, 1, "veille de la date de début");
    assert.ok(db.all(ReminderLog).some((l) => l.key === `trust:eve:${CONTRACT}`));
  });

  test("jamais de rappel « veille » antérieur à la mise en ligne (TRUST_LAUNCH_AT)", async () => {
    setup({ now: new Date("2026-11-29T18:00:00Z"), validatedAt: new Date("2026-11-28T09:00:00Z"), startDate: new Date("2026-11-30T00:00:00Z") });
    await run("2026-11-29T18:00:00Z");
    assert.equal(reminders().length, 1, "seulement le rappel de validation");
    assert.ok(!db.all(ReminderLog).some((l) => l.key === `trust:eve:${CONTRACT}`));
  });

  test("veille du premier créneau confirmé à 18:00 (sinon veille de la date de début)", async () => {
    setup({ plan: true, validatedAt: new Date("2026-12-02T09:00:00Z") });
    await run("2026-12-02T10:00:00Z"); // rappel du jour de validation
    await run("2026-12-07T18:00:00Z"); // veille de la date de début : le planning commence le 9
    assert.equal(reminders().length, 1);
    await run("2026-12-08T18:05:00Z");
    await run("2026-12-08T18:30:00Z");
    assert.equal(reminders().length, 2, "veille du premier créneau, une fois");

    setup({ validatedAt: new Date("2026-12-02T09:00:00Z") }); // sans planning : startDate le 7
    await ReminderLog.create({ key: `trust:validated:${CONTRACT}` });
    await run("2026-12-06T17:59:00Z");
    assert.equal(reminders().length, 0);
    await run("2026-12-06T18:00:00Z");
    assert.equal(reminders().length, 1);
  });

  test("aucun rappel si tout est coché, catégorie coupée, répétiteur ou nounou sans contacts", async () => {
    setup({ validatedAt: new Date("2026-12-02T09:00:00Z") });
    db.seed(TrustCheck, [C1, C2].map((contactId) => ({ contractId: CONTRACT, offerId: OFFER, family: FAMILY, provider: NANNY, contactId, calledAt: new Date() })));
    await run("2026-12-02T10:00:00Z");
    assert.equal(reminders().length, 0);

    setup({ validatedAt: new Date("2026-12-02T09:00:00Z") });
    db.seed(CalendarPreference, { userId: FAMILY, muted: ["trust"] });
    await run("2026-12-02T10:00:00Z");
    assert.equal(reminders().length, 0);

    setup({ serviceType: "tutor", validatedAt: new Date("2026-12-02T09:00:00Z") });
    await run("2026-12-02T10:00:00Z");
    assert.equal(reminders().length, 0);

    setup({ contacts: null, validatedAt: new Date("2026-12-02T09:00:00Z") });
    await run("2026-12-02T10:00:00Z");
    assert.equal(reminders().length, 0);
  });

  test("préférences : la catégorie « trust » peut être coupée", async () => {
    setup();
    const r = await as(FAMILY, "put", "/api/calendar/preferences", { muted: ["trust"] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.preferences.muted, ["trust"]);
  });

  test("purge : suivi supprimé 30 jours après la fin, date d'expiration posée avant", async () => {
    setup({ state: "ended" });
    db.seed(TrustCheck, { contractId: CONTRACT, offerId: OFFER, family: FAMILY, provider: NANNY, contactId: C1, calledAt: new Date(), note: "ok" });
    assert.equal(await scheduler.purgeTrustChecks(new Date(NOW.getTime() + 10 * DAY)), 0);
    assert.ok(db.all(TrustCheck)[0].expireAt);
    assert.equal(await scheduler.purgeTrustChecks(new Date(NOW.getTime() + 30 * DAY)), 1);
    assert.equal(db.all(TrustCheck).length, 0);
  });
});

// ---------------------------------------------------------------------------
describe("« À faire » et vue admin", () => {
  test("nounou : carte « Ajoutez vos deux contacts de confiance » tant que incomplet", async () => {
    setup({ contacts: null, state: "unpaid" });
    let r = await as(NANNY, "get", "/api/actions");
    assert.equal(r.status, 200);
    assert.ok(r.body.actions.some((a) => a.kind === "trust_contacts" && a.route === "TrustContacts"));
    setup({ state: "unpaid" });
    r = await as(NANNY, "get", "/api/actions");
    assert.ok(!r.body.actions.some((a) => a.kind === "trust_contacts"));
    setup({ contacts: null, state: "unpaid" });
    r = await as(TUTOR, "get", "/api/actions");
    assert.ok(!r.body.actions.some((a) => a.kind === "trust_contacts"), "répétiteur non concerné");
  });

  test("famille : « Appelez les contacts de confiance de … » tant que tout n'est pas coché, sans numéro", async () => {
    setup();
    let r = await as(FAMILY, "get", "/api/actions");
    const a = r.body.actions.find((x) => x.kind === "trust_calls");
    assert.ok(a);
    assert.match(a.title, /Awa B\./);
    assert.equal(a.params.offerId, OFFER);
    assert.ok(!JSON.stringify(r.body).includes("0711111111"));
    await check(C1, { called: true });
    await check(C2, { called: true });
    r = await as(FAMILY, "get", "/api/actions");
    assert.ok(!r.body.actions.some((x) => x.kind === "trust_calls"));
    setup({ state: "pending" });
    r = await as(FAMILY, "get", "/api/actions");
    assert.ok(!r.body.actions.some((x) => x.kind === "trust_calls"), "pas avant la validation");
  });

  test("admin : contacts avec téléphones, état des appels avec notes, lecture journalisée", async () => {
    setup({ state: "ended" }); // même après la fin
    db.seed(TrustCheck, { contractId: CONTRACT, offerId: OFFER, family: FAMILY, provider: NANNY, contactId: C1, calledAt: new Date(), firstCalledAt: new Date(), note: "Très rassurant" });
    const r = await as(ADMIN, "get", `/api/admin/contracts/${OFFER}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.trustContacts.complete, true);
    assert.equal(r.body.trustContacts.contacts[0].phone, "+2250711111111");
    assert.equal(r.body.trustContacts.checks[0].note, "Très rassurant");
    assert.equal(r.body.trustContacts.allCalled, false);
    assert.equal(r.body.provider.trustContactsComplete, true);
    assert.ok(db.all(AdminLog).some((l) => l.action === "contract_viewed"));
    assert.equal((await as(FAMILY, "get", `/api/admin/contracts/${OFFER}`)).status, 403);

    setup({ serviceType: "tutor" });
    const tutor = await as(ADMIN, "get", `/api/admin/contracts/${OFFER}`);
    assert.equal(tutor.body.trustContacts, null);
  });
});

// ---------------------------------------------------------------------------
describe("Revue sécurité : engagements, retrait, profil, connexion, limites", () => {
  test("M1 : fin mutuelle programmée sans double confirmation → 403 not_ready, pas d'action « À faire »", async () => {
    setup({ state: "pending" });
    await Contract.updateOne({ _id: CONTRACT }, { $set: { endedAt: new Date(NOW.getTime() + 5 * DAY) } }); // état « ending »
    for (const who of [FAMILY, NANNY]) {
      const r = await as(who, "get", trustUrl);
      assert.equal(r.status, 403);
      assert.equal(r.body.code, "trust_contacts_not_ready");
    }
    assert.equal((await check(C1, { called: true })).body.code, "trust_contacts_not_ready");
    const a = await as(FAMILY, "get", "/api/actions");
    assert.ok(!a.body.actions.some((x) => x.kind === "trust_calls"));
  });

  test("M2 : DELETE /me retire les contacts, barrière réactivée, familles prévenues ; version du consentement stockée", async () => {
    setup({ contacts: null });
    await as(NANNY, "put", "/api/trust-contacts/me", { contacts: INPUT, consent: true });
    assert.equal(db.all(User).find((u) => u._id === NANNY).trustContactsConsentVersion, trust.CONSENT_VERSION);
    emitted.length = 0;
    const r = await as(NANNY, "delete", "/api/trust-contacts/me");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { complete: false, contacts: [], consentAt: null });
    const u = db.all(User).find((x) => x._id === NANNY);
    assert.equal(u.trustContacts, undefined);
    assert.equal(u.trustContactsConsentAt, null);
    assert.equal(u.trustContactsConsentVersion, null);
    assert.equal((await as(NANNY, "get", "/api/trust-contacts/me")).body.complete, false);
    assert.equal((await as(NANNY, "post", `/api/offers/${OFFER}/apply`, {})).body.code, "trust_contacts_required");
    assert.equal(notesOf(FAMILY).filter((n) => n.message === trust.CHANGED.message).length, 1);
    assert.deepEqual(emitted.filter((e) => e.event === "trust:updated").map((e) => e.room), [`user:${FAMILY}`]);
    const view = await as(FAMILY, "get", trustUrl);
    assert.equal(view.body.missing, true);
    // Famille et répétiteur : refusé ; compte restreint : retrait de ses propres données permis.
    assert.equal((await as(FAMILY, "delete", "/api/trust-contacts/me")).status, 403);
    assert.equal((await as(TUTOR, "delete", "/api/trust-contacts/me")).status, 403);
    restrict();
    assert.equal((await as(NANNY, "delete", "/api/trust-contacts/me")).status, 200);
  });

  test("F1 : confirmer les engagements exige les contacts pour une nounou (pas pour la famille)", async () => {
    setup({ state: "pending", contacts: null });
    const r = await as(NANNY, "post", `/api/payments/${OFFER}/contract/accept`, { noticeDays: 7 });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, "trust_contacts_required");
    const f = await as(FAMILY, "post", `/api/payments/${OFFER}/contract/accept`, { noticeDays: 7 });
    assert.notEqual(f.body.code, "trust_contacts_required");
  });

  test("F2 : le téléphone du compte ne peut pas être celui d'un contact de confiance", async () => {
    setup();
    require("../routes/authRoutes").profileLimiter.reset();
    const r = await as(NANNY, "put", "/api/auth/profile", { phone: "07 11 11 11 11" });
    assert.equal(r.status, 400);
    assert.ok(r.body.errors.phone);
    assert.equal(db.all(User).find((u) => u._id === NANNY).phone, "+2250700000002");
    const ok = await as(NANNY, "put", "/api/auth/profile", { phone: "07 99 99 99 99" });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.user.trustContactsComplete, true);
    assert.ok(!JSON.stringify(ok.body).includes("0711111111"));
  });

  test("F3 : PUT /me limité à 5 enregistrements par heure", async () => {
    setup({ contacts: null });
    for (let i = 0; i < 5; i += 1) assert.equal((await as(NANNY, "put", "/api/trust-contacts/me", { contacts: INPUT, consent: true })).status, 200);
    assert.equal((await as(NANNY, "put", "/api/trust-contacts/me", { contacts: INPUT, consent: true })).status, 429);
  });

  test("F7 : dates de consentement et de mise à jour jamais sélectionnées par défaut", () => {
    for (const p of ["trustContactsConsentAt", "trustContactsConsentVersion", "trustContactsUpdatedAt"]) assert.equal(User.schema.path(p).options.select, false, p);
  });

  test("F8 : la réponse de connexion indique trustContactsComplete (nounou seulement)", async () => {
    setup();
    const hash = require("bcryptjs").hashSync("motdepasse1", 4);
    await User.updateOne({ _id: NANNY }, { $set: { password: hash } });
    await User.updateOne({ _id: FAMILY }, { $set: { password: hash } });
    require("../services/loginThrottle").reset();
    const r = await request(app).post("/api/auth/login").send({ email: "awa@exemple.ci", password: "motdepasse1", role: "nanny" });
    assert.equal(r.status, 200);
    assert.equal(r.body.user.trustContactsComplete, true);
    assert.ok(!JSON.stringify(r.body).includes("0711111111"));
    const f = await request(app).post("/api/auth/login").send({ email: "marie@exemple.ci", password: "motdepasse1", role: "family" });
    assert.equal(f.status, 200);
    assert.equal(f.body.user.trustContactsComplete, undefined);
  });
});
