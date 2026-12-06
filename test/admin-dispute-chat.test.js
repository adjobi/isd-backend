// Espace ISD : lecture encadrée de la discussion d'une mission en litige.
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const User = require("../models/User");
const Contract = require("../models/Contract");
const Report = require("../models/Report");
const SalaryPayment = require("../models/SalaryPayment");
const AdminLog = require("../models/AdminLog");
const Notification = require("../models/Notification");
const { ChatSession, ChatMessage } = require("../models/Chat");
const { encrypt } = require("../utils/crypto");
const { tokenFor, buildApp } = require("./helpers");

process.env.CHAT_ENCRYPTION_KEY = process.env.CHAT_ENCRYPTION_KEY || "a".repeat(64);
const app = buildApp();
const ADMIN_ID = "64b0000000000000000000e1";
const FINANCE_ID = "64b0000000000000000000e2";
const VIEWER_ID = "64b0000000000000000000e4";
const FAMILY_ID = "64b0000000000000000000a1";
const NANNY_ID = "64b0000000000000000000c1";
const CONTRACT_ID = "64b0000000000000000000d1";
const OFFER_ID = "64b0000000000000000000b1";
const ROLES = { [ADMIN_ID]: undefined, [FINANCE_ID]: "finance", [VIEWER_ID]: "viewer" };

const q = (doc, calls = {}) => {
  const o = {};
  ["sort", "limit", "skip", "populate"].forEach((m) => { o[m] = () => o; });
  o.select = (s) => { calls.select = s; return o; };
  o.lean = async () => doc;
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const as = (method, path, body, who = ADMIN_ID) => request(app)[method](`/api/admin/dispute-chats/${CONTRACT_ID}${path}`).set("Authorization", `Bearer ${tokenFor(who, "family")}`).send(body);

function setup({ report = { _id: "r1", createdAt: new Date() }, salary = [], readBefore = false, access = true, messages = [] } = {}) {
  mock.method(User, "findById", (id) => q(String(id) in ROLES ? { _id: id, isAdmin: true, adminRole: ROLES[String(id)] } : null));
  mock.method(User, "find", () => q([{ _id: FAMILY_ID, firstName: "Awa", lastName: "Koné", role: "family" }, { _id: NANNY_ID, firstName: "Aya", lastName: "Kouassi", role: "nanny" }]));
  mock.method(Contract, "findById", () => q({ _id: CONTRACT_ID, offerId: OFFER_ID, family: FAMILY_ID, provider: NANNY_ID }));
  mock.method(Report, "findOne", () => q(report));
  mock.method(SalaryPayment, "find", (f) => q(f.status === "disputed" ? salary : []));
  mock.method(AdminLog, "exists", async () => (readBefore ? { _id: "x" } : null));
  mock.method(AdminLog, "findOne", () => q(access ? { createdAt: new Date() } : null));
  const logs = mock.method(AdminLog, "create", async (d) => d);
  const notes = mock.method(Notification, "create", async (d) => d);
  mock.method(ChatSession, "findOne", () => q({ _id: "s1", status: "active", createdAt: new Date() }));
  const msgCalls = {};
  let msgFilter;
  mock.method(ChatMessage, "find", (f) => { msgFilter = f; return q([...messages].reverse(), msgCalls); });
  return { logs, notes, msgCalls, filter: () => msgFilter };
}

describe("Espace ISD : discussion d'une mission en litige", () => {
  afterEach(() => mock.restoreAll());

  test("accès : motif obligatoire ; journal ; les deux parties informées une seule fois par litige", async () => {
    const { logs, notes } = setup();
    for (const body of [{}, { reason: "nope" }, { reason: "other", detail: "court" }, { reason: "report", detail: "x".repeat(301) }]) {
      assert.equal((await as("post", "/access", body)).status, 400, JSON.stringify(body));
    }
    const r = await as("post", "/access", { reason: "report", detail: "Vérifier les propos rapportés" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.partiesNotified, true);
    const log = logs.mock.calls[0].arguments[0];
    assert.equal(log.action, "chat_viewed");
    assert.deepEqual([log.details.contractId, log.details.disputeKind, log.details.disputeId, log.details.reason], [CONTRACT_ID, "report", "r1", "report"]);
    assert.deepEqual(notes.mock.calls.map((c) => String(c.arguments[0].userId)).sort(), [FAMILY_ID, NANNY_ID].sort());
    assert.match(notes.mock.calls[0].arguments[0].message, /signalement en cours/);

    mock.restoreAll();
    const again = setup({ readBefore: true });
    assert.equal((await as("post", "/access", { reason: "report" })).body.partiesNotified, false);
    assert.equal(again.notes.mock.callCount(), 0);
  });

  test("sans litige ouvert : 403, rien n'est journalisé ni envoyé ; salaire contesté non réglé : accès possible", async () => {
    const none = setup({ report: null });
    const r = await as("post", "/access", { reason: "report" });
    assert.deepEqual([r.status, r.body.code], [403, "no_dispute"]);
    assert.equal((await as("get", "")).status, 403);
    assert.equal(none.logs.mock.callCount(), 0);
    assert.equal(none.notes.mock.callCount(), 0);

    mock.restoreAll();
    const sal = setup({ report: null, salary: [{ _id: "p1", contractId: CONTRACT_ID, dueDate: "2026-12-01", disputedAt: new Date() }] });
    const ok = await as("post", "/access", { reason: "salary" });
    assert.equal(ok.status, 200);
    assert.equal(sal.logs.mock.calls[0].arguments[0].details.disputeKind, "salary");
    assert.match(sal.notes.mock.calls[0].arguments[0].message, /salaire contesté/);
  });

  test("lecture : accès récent requis ; ni assistante ni avertissements personnels ; messages bloqués masqués", async () => {
    const at = (m) => new Date(Date.UTC(2026, 11, 1, 10, m));
    const messages = [
      { _id: "m1", senderRole: "family", type: "text", message: "Bonjour, comment s'est passée la journée ?", createdAt: at(1) },
      { _id: "m2", senderRole: "provider", type: "blocked", message: "", isBlocked: true, visibleTo: "provider", originalEncrypted: encrypt("appelle-moi au 0701020304"), createdAt: at(2) },
    ];
    const s = setup({ messages });
    const r = await as("get", "");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const f = s.filter();
    assert.ok(f["meta.kind"].$nin.includes("assistant_question") && f["meta.kind"].$nin.includes("assistant"), "assistante exclue");
    assert.deepEqual(f.$or, [{ visibleTo: null }, { type: "blocked" }], "avertissements personnels exclus");
    assert.deepEqual(r.body.messages.map((m) => m._id), ["m1", "m2"], "ordre chronologique");
    assert.equal(r.body.messages[1].blocked, true);
    assert.equal(r.body.messages[1].original, null);
    assert.ok(!JSON.stringify(r.body).includes("0701020304"), "jamais le texte d'origine sans demande");
    assert.equal(s.msgCalls.select, undefined, "texte chiffré non chargé");
    assert.equal(s.logs.mock.callCount(), 0);

    mock.restoreAll();
    setup({ access: false });
    const denied = await as("get", "");
    assert.deepEqual([denied.status, denied.body.code], [403, "access_required"]);
  });

  test("messages bloqués affichés à la demande : déchiffrés et journalisés à part", async () => {
    const s = setup({ messages: [{ _id: "m2", senderRole: "provider", type: "blocked", message: "", visibleTo: "provider", originalEncrypted: encrypt("appelle-moi au 0701020304"), createdAt: new Date() }] });
    const r = await as("get", "?reveal=1");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.messages[0].original, "appelle-moi au 0701020304");
    assert.equal(s.msgCalls.select, "+originalEncrypted");
    assert.equal(s.logs.mock.calls[0].arguments[0].action, "chat_blocked_revealed");
  });

  test("rôles : Administrateur et Modération seulement (403 pour Finances et Lecture seule)", async () => {
    setup();
    for (const who of [FINANCE_ID, VIEWER_ID]) {
      assert.equal((await as("post", "/access", { reason: "report" }, who)).body.code, "ROLE_FORBIDDEN");
      assert.equal((await as("get", "", null, who)).body.code, "ROLE_FORBIDDEN");
    }
  });
});
