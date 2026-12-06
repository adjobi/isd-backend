// Espace ISD : rôles de l'équipe (droits par action) et pagination des listes.
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const User = require("../models/User");
const Invoice = require("../models/Invoice");
const Report = require("../models/Report");
const { tokenFor, buildApp } = require("./helpers");
const { readRole, roleOf } = require("../services/teamRoles");

const app = buildApp();
const ID = { admin: "64b0000000000000000000e1", finance: "64b0000000000000000000e2", moderation: "64b0000000000000000000e3", viewer: "64b0000000000000000000e4", legacy: "64b0000000000000000000e5" };
const ROLE_BY_ID = { [ID.admin]: "admin", [ID.finance]: "finance", [ID.moderation]: "moderation", [ID.viewer]: "viewer", [ID.legacy]: undefined };
const TOKEN = Object.fromEntries(Object.entries(ID).map(([k, id]) => [k, tokenFor(id, "family")]));
const X = "64b0000000000000000000f1";

const q = (doc, calls = {}) => {
  const o = {};
  ["select", "sort", "skip", "limit", "populate"].forEach((m) => { o[m] = (arg) => { calls[m] = arg; return o; }; });
  o.lean = async () => doc;
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const team = () => mock.method(User, "findById", (id) => q(String(id) in ROLE_BY_ID ? { _id: id, isAdmin: true, adminRole: ROLE_BY_ID[String(id)] } : null));
const call = (method, url, who, body) => {
  const r = request(app)[method](url).set("Authorization", `Bearer ${TOKEN[who]}`);
  return body ? r.send(body) : r;
};
// Une action par droit : [méthode, url, corps, droit requis].
const ACTIONS = [
  ["post", `/api/admin/payments/${X}/confirm`, {}, "payments"],
  ["post", `/api/admin/payments/${X}/remind`, {}, "payments"],
  ["post", "/api/admin/payments/received", { amount: 5000 }, "payments"],
  ["post", `/api/admin/reports/${X}/handle`, { note: "Appel aux deux parties" }, "moderation"],
  ["post", `/api/admin/support/${X}/reply`, { message: "Bonjour" }, "moderation"],
  ["post", `/api/admin/sanctions/${X}/ban`, { note: "Décision" }, "moderation"],
  ["post", `/api/admin/identity/${X}/approve`, {}, "moderation"],
  ["get", `/api/admin/identity/${X}/images`, null, "identityImages"],
  ["put", "/api/admin/settings/pricing", { baseFee: 10000 }, "pricing"],
  ["post", `/api/admin/offers/${X}/remind`, { to: "family" }, "followUp"],
];
const ALLOWED = {
  admin: ["payments", "moderation", "identityImages", "pricing", "followUp"], legacy: ["payments", "moderation", "identityImages", "pricing", "followUp"],
  finance: ["payments"], moderation: ["moderation", "identityImages", "followUp"], viewer: [],
};

describe("Espace ISD : rôles de l'équipe", () => {
  afterEach(() => mock.restoreAll());

  test("noms acceptés par le script ; compte sans rôle = administrateur", () => {
    assert.equal(readRole("finances"), "finance");
    assert.equal(readRole("Lecture"), "viewer");
    assert.equal(readRole("modération"), "moderation");
    assert.equal(readRole("chef"), null);
    assert.equal(roleOf({ isAdmin: true }), "admin");
  });

  test("/admin/me : rôle et droits du membre connecté", async () => {
    team();
    const legacy = await call("get", "/api/admin/me", "legacy");
    assert.equal(legacy.status, 200);
    assert.deepEqual(legacy.body, { role: "admin", roleLabel: "Administrateur", can: { payments: true, moderation: true, identityImages: true, pricing: true, followUp: true, notes: true, teamActivity: true } });
    const viewer = await call("get", "/api/admin/me", "viewer");
    assert.equal(viewer.body.roleLabel, "Lecture seule");
    assert.ok(Object.values(viewer.body.can).every((v) => v === false));
  });

  test("chaque action vérifie le droit du rôle (403 ROLE_FORBIDDEN sinon)", async () => {
    team();
    for (const who of Object.keys(ALLOWED)) {
      for (const [m, url, body, right] of ACTIONS) {
        const res = await call(m, url, who, body);
        if (ALLOWED[who].includes(right)) assert.notEqual(res.status, 403, `${who} ${m} ${url} : ${JSON.stringify(res.body)}`);
        else {
          assert.equal(res.status, 403, `${who} ${m} ${url}`);
          assert.equal(res.body.code, "ROLE_FORBIDDEN");
          assert.match(res.body.message, /rôle/);
        }
      }
    }
  });

  test("lecture seule : les listes restent consultables", async () => {
    team();
    mock.method(Invoice, "find", () => q([]));
    mock.method(Invoice, "countDocuments", async () => 0);
    assert.equal((await call("get", "/api/admin/payments", "viewer")).status, 200);
  });
});

describe("Espace ISD : pagination", () => {
  afterEach(() => mock.restoreAll());

  test("page 2 : saute 50 éléments, une ligne de plus pour savoir s'il en reste", async () => {
    team();
    const calls = {};
    const rows = Array.from({ length: 51 }, (_, i) => ({ _id: `r${i}`, reason: "other", status: "open" }));
    mock.method(Report, "find", () => q(rows, calls));
    mock.method(Report, "countDocuments", async () => 120);
    const res = await call("get", "/api/admin/reports?page=2", "viewer");
    assert.equal(res.status, 200);
    assert.equal(calls.skip, 50);
    assert.equal(calls.limit, 51);
    assert.equal(res.body.reports.length, 50);
    assert.equal(res.body.hasMore, true);
    assert.equal(res.body.page, 2);
  });

  test("page invalide : première page ; dernière page : hasMore faux", async () => {
    team();
    const calls = {};
    mock.method(Report, "find", () => q([{ _id: "r1", status: "open" }], calls));
    mock.method(Report, "countDocuments", async () => 1);
    const res = await call("get", "/api/admin/reports?page=-3", "viewer");
    assert.equal(calls.skip, 0);
    assert.equal(res.body.page, 1);
    assert.equal(res.body.hasMore, false);
  });
});
