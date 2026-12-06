// Espace ISD : familles à accompagner (situations, aucune coordonnée, relance, rôles).
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const mongoose = require("mongoose");
const User = require("../models/User");
const Offer = require("../models/Offer");
const UserActivity = require("../models/UserActivity");
const AdminLog = require("../models/AdminLog");
const Notification = require("../models/Notification");
const { tokenFor, buildApp } = require("./helpers");
const { situationFilter, TEXTS } = require("../routes/adminFamilyRoutes");

const app = buildApp();
const ADMIN_ID = "64b0000000000000000000e1";
const FINANCE_ID = "64b0000000000000000000e2";
const VIEWER_ID = "64b0000000000000000000e4";
const FAM1 = "64b0000000000000000000a1";
const FAM2 = "64b0000000000000000000a2";
const ROLES = { [ADMIN_ID]: undefined, [FINANCE_ID]: "finance", [VIEWER_ID]: "viewer" };
const TOKEN = { admin: tokenFor(ADMIN_ID, "family"), finance: tokenFor(FINANCE_ID, "family"), viewer: tokenFor(VIEWER_ID, "family"), family: tokenFor(FAM1, "family") };
const DAY = 86400000;
const ago = (d) => new Date(Date.now() - d * DAY);

const q = (doc, calls = {}) => {
  const o = {};
  ["select", "sort", "skip", "limit", "populate"].forEach((m) => { o[m] = (arg) => { calls[m] = arg; return o; }; });
  o.lean = async () => doc;
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const team = (account = null) => mock.method(User, "findById", (id) => q(String(id) in ROLES ? { _id: id, isAdmin: true, adminRole: ROLES[String(id)] } : account));
const family = (extra = {}) => ({ _id: FAM1, role: "family", bannedAt: null, banPending: false, createdAt: ago(10), ...extra });
const nudge = (who = "admin", id = FAM1) => request(app).post(`/api/admin/families/${id}/nudge`).set("Authorization", `Bearer ${TOKEN[who]}`).send({});

describe("Espace ISD : familles à accompagner", () => {
  afterEach(() => mock.restoreAll());

  test("filtres : familles en règle hors équipe ; sans offre (3 à 90 jours) ; offre fermée (familles retenues)", () => {
    const now = new Date("2026-12-06T00:00:00Z");
    const closedIds = [new mongoose.Types.ObjectId(FAM2)];
    const f = situationFilter("all", now, closedIds, [FAM1]);
    const [base, s] = f.$and;
    assert.deepEqual(base, { role: "family", bannedAt: null, banPending: { $ne: true }, deletion: null, deletedAt: null, isAdmin: { $ne: true }, teamOnly: { $ne: true } });
    const [nooffer, closed] = s.$or;
    assert.equal(nooffer.createdAt.$lt.toISOString(), "2026-12-03T00:00:00.000Z");
    assert.equal(nooffer.createdAt.$gte.toISOString(), "2026-09-07T00:00:00.000Z");
    assert.deepEqual(nooffer._id, { $nin: [FAM1] }, "a déjà publié : exclue de « sans offre »");
    assert.deepEqual(closed, { _id: { $in: closedIds } });
    assert.deepEqual(situationFilter("closed", now, closedIds, []).$and[1], closed);
  });

  test("liste : offre fermée (fenêtre 2 à 60 jours, aucune offre ouverte, sans prestataire choisi), sans offre ; aucune coordonnée", async () => {
    team();
    let pipeline;
    const closedAt = new Date(Date.now() - 5 * DAY - 60000);
    mock.method(Offer, "aggregate", async (p) => { pipeline = p; return [{ _id: new mongoose.Types.ObjectId(FAM2), last: { serviceType: "tutor", closedAt, applications: 2, invitations: 1 } }]; });
    mock.method(Offer, "distinct", async () => [new mongoose.Types.ObjectId(FAM2)]);
    mock.method(User, "countDocuments", async (f) => (f.$and[1].$or ? 2 : 1));
    let findFilter;
    const calls = {};
    // Dates construites avant la requête (le « maintenant » du serveur vient après).
    const rows = [
      { _id: new mongoose.Types.ObjectId(FAM1), firstName: "Awa", lastName: "Koné", commune: "Cocody", city: "Abidjan", createdAt: new Date(Date.now() - 4 * DAY - 60000) },
      { _id: new mongoose.Types.ObjectId(FAM2), firstName: "Mariam", lastName: "Traoré", commune: "", city: "Abidjan", createdAt: ago(40) },
    ];
    mock.method(User, "find", (f) => { findFilter = f; return q(rows, calls); });
    mock.method(UserActivity, "aggregate", async () => []);
    mock.method(AdminLog, "find", () => q([{ details: { userId: FAM2 }, createdAt: ago(1) }]));
    const res = await request(app).get("/api/admin/families/onboarding").set("Authorization", `Bearer ${TOKEN.viewer}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const m = pipeline.find((s) => s.$match).$match;
    assert.equal(m.open, 0);
    assert.equal(m["last.status"], "closed");
    assert.equal(m["last.acceptedProvider"], null);
    assert.ok(Date.now() - m["last.closedAt"].$lt.getTime() >= 2 * DAY - 1000);
    assert.ok(Date.now() - m["last.closedAt"].$gte.getTime() <= 60 * DAY + 1000);
    assert.equal(calls.select, "firstName lastName city commune createdAt", "ni téléphone ni email");
    assert.deepEqual(calls.sort, { createdAt: -1 });
    assert.deepEqual(res.body.counts, { all: 2, nooffer: 1, closed: 1 });
    const [a, b] = res.body.items;
    assert.deepEqual([a.situation, a.lastOffer, a.canNudge, a.ageDays], ["nooffer", null, true, 4]);
    assert.deepEqual([b.situation, b.lastOffer, b.canNudge], ["closed", { serviceType: "tutor", closedDays: 5, applications: 2, invitations: 1 }, false]);
    assert.ok(findFilter.$and[1].$or, "Tous : les deux situations");
  });

  test("relance : texte selon la situation (sans offre / offre fermée), journal ; pas deux fois en 7 jours", async () => {
    team(family());
    let offers = [];
    mock.method(Offer, "find", () => q(offers));
    const recent = mock.method(AdminLog, "findOne", () => q(null));
    const logs = mock.method(AdminLog, "create", async (d) => d);
    const notifs = mock.method(Notification, "create", async (d) => d);
    const r1 = await nudge();
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    let n = notifs.mock.calls[0].arguments[0];
    assert.equal(String(n.userId), FAM1);
    assert.deepEqual([n.type, n.message, n.metadata], ["system_alert", TEXTS.nooffer, { kind: "family_nudge", situation: "nooffer" }]);
    assert.deepEqual(logs.mock.calls[0].arguments[0].details, { userId: FAM1, situation: "nooffer" });

    offers = [{ status: "closed", acceptedProvider: null, updatedAt: ago(10) }, { status: "closed", acceptedProvider: "p1", updatedAt: ago(100) }];
    assert.equal((await nudge()).status, 200);
    n = notifs.mock.calls[1].arguments[0];
    assert.deepEqual([n.message, n.metadata.situation], [TEXTS.closed, "closed"]);
    assert.ok(!/Awa|Koné/.test(TEXTS.closed + TEXTS.nooffer));

    recent.mock.mockImplementation(() => q({ createdAt: new Date() }));
    assert.equal((await nudge()).status, 429);
    assert.equal(notifs.mock.callCount(), 2);
  });

  test("relance refusée (409) : offre ouverte, accord conclu, fermée trop récente ou trop ancienne, sans offre hors 3 à 90 jours, compte banni ou prestataire", async () => {
    const cases = [
      [family(), [{ status: "open" }, { status: "closed", acceptedProvider: null, updatedAt: ago(10) }]],
      [family(), [{ status: "closed", acceptedProvider: "p1", updatedAt: ago(10) }]],
      [family(), [{ status: "closed", acceptedProvider: null, updatedAt: ago(1) }]],
      [family(), [{ status: "closed", acceptedProvider: null, updatedAt: ago(61) }]],
      [family({ createdAt: ago(1) }), []],
      [family({ createdAt: ago(91) }), []],
      [family({ bannedAt: new Date() }), []],
      [family({ role: "nanny" }), []],
    ];
    for (const [account, offers] of cases) {
      mock.restoreAll();
      mock.method(AdminLog, "findOne", () => q(null));
      const notifs = mock.method(Notification, "create", async (d) => d);
      team(account);
      mock.method(Offer, "find", () => q(offers));
      const r = await nudge();
      assert.equal(r.status, 409, JSON.stringify({ account, offers }));
      assert.equal(notifs.mock.callCount(), 0);
    }
  });

  test("rôles : Finances et Lecture seule 403, hors équipe 403 ; compte inconnu 404", async () => {
    team(null);
    for (const who of ["finance", "viewer"]) {
      const r = await nudge(who);
      assert.equal(r.status, 403, who);
      assert.equal(r.body.code, "ROLE_FORBIDDEN");
    }
    assert.equal((await nudge("family")).status, 403);
    assert.equal((await nudge()).status, 404);
    assert.equal((await nudge("admin", "abc")).status, 404);
  });
});
