// Statuts de disponibilité périmés : détection, suggestions, relance automatique et par l'équipe.
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const User = require("../models/User");
const Contract = require("../models/Contract");
const Notification = require("../models/Notification");
const AdminLog = require("../models/AdminLog");
const check = require("../services/availabilityCheck");
const matching = require("../services/matching");
const { tokenFor, buildApp } = require("./helpers");

const app = buildApp();
const DAY = 86400000;
const NOW = new Date("2026-12-06T10:00:00Z");
const ADMIN_ID = "64b0000000000000000000e1";
const VIEWER_ID = "64b0000000000000000000e4";
const NANNY_ID = "64b0000000000000000000c1";
const TUTOR_ID = "64b0000000000000000000c2";
const ROLES = { [ADMIN_ID]: undefined, [VIEWER_ID]: "viewer" };

const q = (doc) => {
  const o = {};
  ["select", "sort", "skip", "limit", "populate"].forEach((m) => { o[m] = () => o; });
  o.lean = async () => doc;
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};

describe("Statuts de disponibilité : détection", () => {
  afterEach(() => mock.restoreAll());

  test("trois cas : inactif « Disponible », « Disponible » en mission, statut ancien sans mission", () => {
    const inactive = check.filterOf("inactive", NOW, []);
    assert.equal(inactive.availability, "available");
    assert.deepEqual(inactive.lastActiveAt, { $ne: null, $lt: new Date(NOW - 21 * DAY) }, "activité inconnue : jamais signalé");
    assert.deepEqual(check.filterOf("in_mission", NOW, [NANNY_ID])._id, { $in: [NANNY_ID] });
    const long = check.filterOf("long_status", NOW, [NANNY_ID]);
    assert.deepEqual(long.availability, { $in: ["busy", "away", "holiday"] });
    assert.deepEqual(long.availabilityUpdatedAt, { $ne: null, $lt: new Date(NOW - 45 * DAY) });
    assert.deepEqual(long._id, { $nin: [NANNY_ID] }, "en mission : statut « Occupé » normal");
    for (const k of check.KINDS) assert.equal(check.filterOf(k, NOW, []).deletedAt, null, "comptes supprimés exclus");
  });

  test("suggestions aux familles : prestataire inactif depuis 21 jours exclu, activité inconnue gardée", () => {
    const f = matching.matchFilter({ serviceType: "nanny", city: "Abidjan", family: "f1", applications: [] }, [], NOW);
    assert.deepEqual(f.$or, [{ lastActiveAt: null }, { lastActiveAt: { $gte: new Date(NOW - 21 * DAY) } }]);
    assert.equal(f.availability, "available");
  });

  test("relance automatique : inactifs et statuts anciens, au plus tous les 14 jours ; jamais « en mission »", async () => {
    mock.method(Contract, "distinct", async () => [TUTOR_ID]);
    const finds = [];
    mock.method(User, "find", (f) => { finds.push(f); return q(f.$and[0].availability === "available" ? [{ _id: NANNY_ID }] : [{ _id: TUTOR_ID }]); });
    const notes = mock.method(Notification, "create", async (d) => d);
    const updates = mock.method(User, "updateOne", async () => ({}));
    const r = await check.runDue(NOW);
    assert.deepEqual(r, { reminded: 2 });
    assert.equal(finds.length, 2, "in_mission jamais relancé automatiquement");
    assert.deepEqual(finds[0].$and[1].$or[1], { availabilityRemindedAt: { $lte: new Date(NOW - 14 * DAY) } });
    assert.deepEqual(notes.mock.calls.map((c) => c.arguments[0].metadata.case), ["inactive", "long_status"]);
    assert.ok(!notes.mock.calls.some((c) => /\d{4,}|FCFA/.test(c.arguments[0].message)), "aucun montant ni numéro");
    assert.deepEqual(updates.mock.calls[0].arguments[1], { $set: { availabilityRemindedAt: NOW } });
  });
});

describe("Espace ISD : statuts à vérifier", () => {
  afterEach(() => mock.restoreAll());
  const team = () => mock.method(User, "findById", (id) => q(String(id) in ROLES ? { _id: id, isAdmin: true, adminRole: ROLES[String(id)] } : null));
  const as = (method, url, body, who = ADMIN_ID) => request(app)[method](url).set("Authorization", `Bearer ${tokenFor(who, "family")}`).send(body);

  test("liste : cas, durées, mission en cours, relance possible ; aucune coordonnée", async () => {
    team();
    mock.method(Contract, "distinct", async () => [NANNY_ID]);
    mock.method(User, "countDocuments", async () => 3);
    // Dates fixées avant la requête (avec une marge) : le serveur prend « maintenant » juste après.
    const MARGIN = 60000;
    const [statusAt, activeAt, remindedAt] = [60, 30, 3].map((d) => new Date(Date.now() - d * DAY - MARGIN));
    mock.method(User, "find", () => q([{ _id: NANNY_ID, firstName: "Aya", lastName: "Kouassi", role: "nanny", availability: "available", email: "aya@exemple.ci", phone: "0701020304",
      availabilityUpdatedAt: statusAt, lastActiveAt: activeAt, availabilityRemindedAt: remindedAt, commune: "Cocody" }]));
    const r = await as("get", "/api/admin/availability?view=inactive", null, VIEWER_ID);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const [it] = r.body.items;
    assert.deepEqual([it.name, it.statusDays, it.inactiveDays, it.onMission, it.canRemind, it.place], ["Aya Kouassi", 60, 30, true, false, "Cocody"]);
    assert.deepEqual(r.body.counts, { inactive: 3, in_mission: 3, long_status: 3 });
    assert.ok(!JSON.stringify(r.body).includes("0701020304") && !JSON.stringify(r.body).includes("aya@exemple.ci"));
  });

  test("relance par l'équipe : journal ; cas inconnu (400), statut déjà à jour (409), trop tôt (429), lecture seule (403)", async () => {
    team();
    mock.method(Contract, "distinct", async () => []);
    const found = mock.method(User, "findOne", () => q({ _id: NANNY_ID, availabilityRemindedAt: null }));
    const notes = mock.method(Notification, "create", async (d) => d);
    mock.method(User, "updateOne", async () => ({}));
    const logs = mock.method(AdminLog, "create", async (d) => d);
    const url = `/api/admin/availability/${NANNY_ID}/remind`;
    const ok = await as("post", url, { kind: "long_status" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(notes.mock.calls[0].arguments[0].metadata.case, "long_status");
    assert.deepEqual(logs.mock.calls[0].arguments[0].details, { userId: NANNY_ID, kind: "long_status" });
    assert.equal((await as("post", url, { kind: "nope" })).status, 400);
    found.mock.mockImplementation(() => q(null));
    assert.equal((await as("post", url, { kind: "inactive" })).status, 409);
    found.mock.mockImplementation(() => q({ _id: NANNY_ID, availabilityRemindedAt: new Date() }));
    assert.equal((await as("post", url, { kind: "inactive" })).status, 429);
    assert.equal((await as("post", url, { kind: "inactive" }, VIEWER_ID)).status, 403);
  });
});

describe("Prestataire : choisir ou confirmer son statut", () => {
  afterEach(() => mock.restoreAll());

  test("statut « En vacances » accepté ; date du statut à jour, relance remise à zéro", async () => {
    mock.method(User, "findById", (id) => q({ _id: id, role: "nanny" }));
    const upd = mock.method(User, "findByIdAndUpdate", async () => ({}));
    const r = await request(app).put("/api/auth/availability").set("Authorization", `Bearer ${tokenFor(NANNY_ID, "nanny")}`).send({ availability: "holiday" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const set = upd.mock.calls[0].arguments[1];
    assert.equal(set.availability, "holiday");
    assert.ok(set.availabilityUpdatedAt instanceof Date);
    assert.equal(set.availabilityRemindedAt, null);
  });
});
