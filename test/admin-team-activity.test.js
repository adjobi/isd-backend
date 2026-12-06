// Espace ISD : activité de l'équipe (actions par membre, délais de réponse, rôles, aucune coordonnée).
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const User = require("../models/User");
const AdminLog = require("../models/AdminLog");
const SupportRequest = require("../models/SupportRequest");
const { tokenFor, buildApp } = require("./helpers");
const { firstReply, median } = require("../routes/adminTeamRoutes");

const app = buildApp();
const ADMIN_ID = "64b0000000000000000000e1";
const FINANCE_ID = "64b0000000000000000000e2";
const MODO_ID = "64b0000000000000000000e3";
const VIEWER_ID = "64b0000000000000000000e4";
const ROLES = { [ADMIN_ID]: undefined, [FINANCE_ID]: "finance", [MODO_ID]: "moderation", [VIEWER_ID]: "viewer" };
const TOKEN = Object.fromEntries(Object.entries({ admin: ADMIN_ID, finance: FINANCE_ID, moderation: MODO_ID, viewer: VIEWER_ID }).map(([k, id]) => [k, tokenFor(id, "family")]));
const HOUR = 3600000;
const ago = (h) => new Date(Date.now() - h * HOUR);

const q = (doc, calls = {}) => {
  const o = {};
  ["select", "sort", "skip", "limit", "populate"].forEach((m) => { o[m] = (arg) => { calls[m] = arg; return o; }; });
  o.lean = async () => doc;
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const team = () => mock.method(User, "findById", (id) => q(String(id) in ROLES ? { _id: id, isAdmin: true, adminRole: ROLES[String(id)] } : null));
const get = (who = "admin", period = "30d") => request(app).get(`/api/admin/team-activity?period=${period}`).set("Authorization", `Bearer ${TOKEN[who]}`);

describe("Espace ISD : activité de l'équipe", () => {
  afterEach(() => mock.restoreAll());

  test("actions par membre et par famille, automatiques à part, délais de réponse ; ni email ni téléphone", async () => {
    team();
    let memberFilter;
    mock.method(User, "find", (f) => { memberFilter = f; return q([
      { _id: ADMIN_ID, firstName: "Jean", lastName: "Admin", email: "jean@isd.ci", phone: "+2250700000001" },
      { _id: FINANCE_ID, firstName: "Fatou", lastName: "Compta", adminRole: "finance", email: "fatou@isd.ci" },
      { _id: VIEWER_ID, firstName: "Paul", lastName: "Lecteur", adminRole: "viewer" },
    ]); });
    const matches = [];
    let call = 0;
    mock.method(AdminLog, "aggregate", async (p) => {
      matches.push(p[0].$match);
      if (call++ === 0) return [
        { _id: { admin: ADMIN_ID, action: "support_replied" }, n: 3 },
        { _id: { admin: ADMIN_ID, action: "identity_viewed" }, n: 2 },
        { _id: { admin: ADMIN_ID, action: "guarantee_notified" }, n: 1 },
        { _id: { admin: ADMIN_ID, action: "2fa_enabled" }, n: 1 },
        { _id: { admin: FINANCE_ID, action: "payment_confirmed" }, n: 4 },
        { _id: { admin: null, action: "payment_auto_validated" }, n: 5 },
      ];
      return [{ _id: ADMIN_ID, last: ago(1) }, { _id: FINANCE_ID, last: ago(30) }];
    });
    mock.method(SupportRequest, "find", () => q([
      { createdAt: ago(50), reply: { at: ago(48), by: ADMIN_ID } }, // 2 h (ancienne réponse unique)
      { createdAt: ago(40), thread: [{ from: "user", at: ago(39) }, { from: "team", at: ago(10), by: ADMIN_ID }] }, // 30 h
      { createdAt: ago(20), thread: [{ from: "team", at: ago(16), by: FINANCE_ID }] }, // 4 h
      { createdAt: ago(5), thread: [] }, // sans réponse
    ]));
    mock.method(SupportRequest, "countDocuments", async () => 1);
    const res = await get();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(memberFilter, { isAdmin: true });
    assert.ok(matches[0].createdAt.$gte instanceof Date);
    const [jean, fatou, paul] = res.body.members;
    assert.deepEqual([jean.name, jean.roleLabel, jean.total], ["Jean Admin", "Administrateur", 7]);
    assert.deepEqual([jean.byCategory.support, jean.byCategory.sensitive, jean.byCategory.followUp], [3, 2, 1]);
    assert.deepEqual(jean.support, { firstReplies: 2, medianHours: 16 });
    assert.deepEqual([fatou.roleLabel, fatou.total, fatou.byCategory.payments, fatou.support.firstReplies], ["Finances", 4, 4, 1]);
    assert.deepEqual([paul.total, paul.lastActionAt], [0, null]);
    assert.equal(res.body.automatic, 5);
    assert.deepEqual(res.body.support, { received: 4, answered: 3, medianHours: 4, fastShare: 67, pending: 1, fastHours: 24 });
    for (const secret of ["isd.ci", "0700000001"]) assert.ok(!JSON.stringify(res.body).includes(secret), secret);
  });

  test("période inconnue : 30 jours ; 7 jours borne le journal", async () => {
    team();
    mock.method(User, "find", () => q([]));
    const matches = [];
    mock.method(AdminLog, "aggregate", async (p) => { matches.push(p[0].$match); return []; });
    mock.method(SupportRequest, "find", () => q([]));
    mock.method(SupportRequest, "countDocuments", async () => 0);
    const r = await get("admin", "abc");
    assert.equal(r.body.period, "30d");
    assert.deepEqual(r.body.support, { received: 0, answered: 0, medianHours: null, fastShare: null, pending: 0, fastHours: 24 });
    await get("admin", "7d");
    const span = (matches[2].createdAt.$lt - matches[2].createdAt.$gte) / (24 * HOUR);
    assert.ok(span > 6 && span <= 7.01, String(span));
  });

  test("première réponse et médiane", () => {
    assert.equal(firstReply({ thread: [{ from: "user" }] }), null);
    assert.deepEqual(firstReply({ reply: { at: 1, by: "a" }, thread: [{ from: "team", at: 2, by: "b" }] }), { at: 1, by: "a" });
    assert.equal(median([]), null);
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([1, 2, 3, 10]), 2.5);
  });

  test("réservé à l'Administrateur (403 pour Finances, Modération, Lecture seule)", async () => {
    team();
    for (const who of ["finance", "moderation", "viewer"]) {
      const r = await get(who);
      assert.equal(r.status, 403, who);
      assert.equal(r.body.code, "ROLE_FORBIDDEN");
    }
  });
});
