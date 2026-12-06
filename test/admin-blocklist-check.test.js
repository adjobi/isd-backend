// Espace ISD : vérifier un téléphone ou un email dans la liste d'interdiction
// (même empreinte qu'à l'inscription, valeur jamais renvoyée ni journalisée, limite, rôles).
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const User = require("../models/User");
const Blocklist = require("../models/Blocklist");
const AdminLog = require("../models/AdminLog");
const blocklist = require("../services/blocklist");
const { tokenFor, buildApp } = require("./helpers");

const app = buildApp();
const ADMIN_ID = "64b0000000000000000000e1";
const FINANCE_ID = "64b0000000000000000000e2";
const MODO_ID = "64b0000000000000000000e3";
const VIEWER_ID = "64b0000000000000000000e4";
const BANNED_ID = "64b0000000000000000000b1";
const ROLES = { [ADMIN_ID]: undefined, [FINANCE_ID]: "finance", [MODO_ID]: "moderation", [VIEWER_ID]: "viewer" };
const TOKEN = Object.fromEntries(Object.entries({ admin: ADMIN_ID, finance: FINANCE_ID, moderation: MODO_ID, viewer: VIEWER_ID }).map(([k, id]) => [k, tokenFor(id, "family")]));
const BANNED_AT = new Date("2026-11-20T10:00:00Z");

const q = (doc) => {
  const o = {};
  ["select", "sort", "skip", "limit", "populate"].forEach((m) => { o[m] = () => o; });
  o.lean = async () => doc;
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const team = () => mock.method(User, "findById", (id) => q(String(id) in ROLES ? { _id: id, isAdmin: true, adminRole: ROLES[String(id)] } : null));
const check = (body, who = "moderation") => request(app).post("/api/admin/blocklist/check").set("Authorization", `Bearer ${TOKEN[who]}`).send(body);

// Liste : numéro actuel du compte fermé + ancien email (historique).
const hashOf = (kind, v) => blocklist.entriesFor({ [kind]: v })[0].hash;
const listed = () => [
  { hash: hashOf("phone", "0701020304"), user: BANNED_ID, createdAt: BANNED_AT },
  { hash: hashOf("email", "ancien@gmail.com"), user: BANNED_ID, createdAt: BANNED_AT },
];
const setup = ({ recent = 0 } = {}) => {
  team();
  mock.method(Blocklist, "find", (f) => q(listed().filter((x) => f.hash.$in.includes(x.hash))));
  mock.method(User, "find", () => q([{ _id: BANNED_ID, firstName: "Koffi", lastName: "Banni", role: "nanny", phone: "+225 07 01 02 03 04", email: "nouveau@exemple.ci", bannedAt: BANNED_AT }]));
  mock.method(AdminLog, "countDocuments", async () => recent);
  return mock.method(AdminLog, "create", async (d) => d);
};

describe("Espace ISD : vérifier la liste d'interdiction", () => {
  afterEach(() => mock.restoreAll());

  test("autres écritures d'une même valeur : même résultat qu'à l'inscription ; actuel ou ancien ; rien en clair", async () => {
    const logs = setup();
    const res = await check({ phone: "+225 07-01-02-03-04", email: "An.Cien+pub@googlemail.com" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const [p, e] = res.body.results;
    assert.deepEqual([p.kind, p.blocked, p.current, e.kind, e.blocked, e.current], ["phone", true, true, "email", true, false]);
    assert.deepEqual(p.account, { _id: BANNED_ID, name: "Koffi Banni", role: "nanny", bannedAt: BANNED_AT.toISOString() });
    const body = JSON.stringify(res.body);
    for (const secret of ["0701020304", "07 01", "nouveau@", "ancien@", hashOf("phone", "0701020304")]) assert.ok(!body.includes(secret), secret);
    const log = logs.mock.calls[0].arguments[0];
    assert.equal(log.action, "blocklist_checked");
    assert.deepEqual(log.details, { kinds: ["phone", "email"], blocked: ["phone", "email"] });
    const logText = JSON.stringify(log);
    for (const secret of ["0701020304", "ancien@", hashOf("email", "ancien@gmail.com")]) assert.ok(!logText.includes(secret), secret);
    assert.equal(res.body.limit.left, 29);
  });

  test("valeur absente : pas dans la liste", async () => {
    setup();
    const res = await check({ email: "personne@exemple.ci" }, "admin");
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.results.map((r) => [r.kind, r.blocked, r.account]), [["email", false, undefined]]);
  });

  test("entrées invalides (400) et limite de 30 par heure (429), sans consulter la liste", async () => {
    setup();
    for (const body of [{}, { phone: "12" }, { email: "pas-un-email" }, { phone: 701020304 }, { email: "a".repeat(130) + "@x.ci" }]) {
      const r = await check(body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.ok(r.body.message);
    }
    mock.restoreAll();
    setup({ recent: 30 });
    const find = mock.method(Blocklist, "find", () => q([]));
    const r = await check({ phone: "0701020304" });
    assert.equal(r.status, 429);
    assert.equal(find.mock.callCount(), 0);
  });

  test("rôles : Administrateur et Modération seulement (403 pour Finances et Lecture seule)", async () => {
    setup();
    for (const who of ["finance", "viewer"]) {
      const r = await check({ phone: "0701020304" }, who);
      assert.equal(r.status, 403, who);
      assert.equal(r.body.code, "ROLE_FORBIDDEN");
    }
  });
});
