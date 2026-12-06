// Aide et contact : échange suivi, clôture, attente, réponses types.
const { test, describe, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const SupportRequest = require("../models/SupportRequest");
const SupportTemplate = require("../models/SupportTemplate");
const User = require("../models/User");
const Notification = require("../models/Notification");
const AdminLog = require("../models/AdminLog");
const { buildApp, tokenFor, chain } = require("./helpers");
const { supportLimiter } = require("../routes/supportRoutes");
const thread = require("../services/supportThread");

const app = buildApp();
const FAMILY = "64b0000000000000000000f1";
const OTHER = "64b0000000000000000000f2";
const ADMIN = "64b0000000000000000000a1";
const VIEWER = "64b0000000000000000000a4";
const REQ = "64b0000000000000000000c1";
const TPL = "64b0000000000000000000d1";
const HOUR = 3600000;
const DAY = 24 * HOUR;
const auth = (id, role = "family") => `Bearer ${tokenFor(id, role)}`;
const lean = (v) => ({ select: () => ({ lean: async () => v }), lean: async () => v });
const team = () => mock.method(User, "findById", (id) => lean(String(id) === VIEWER ? { isAdmin: true, adminRole: "viewer" } : String(id) === ADMIN ? { isAdmin: true } : { isAdmin: false }));
const answered = (extra = {}) => ({
  _id: REQ, user: FAMILY, topic: "payment", message: "Mon paiement n'apparaît pas", status: "answered", createdAt: new Date(Date.now() - 3 * DAY),
  reply: { text: "Pouvez-vous préciser l'opérateur ?", by: ADMIN, at: new Date(Date.now() - 2 * DAY) }, thread: [], ...extra,
});

describe("Aide et contact : échange suivi et réponses types", () => {
  beforeEach(() => supportLimiter.reset());
  afterEach(() => mock.restoreAll());

  test("fil : demande, ancienne réponse unique, puis messages ; droit de répondre (30 jours, 20 messages, statut)", () => {
    const now = new Date();
    const r = answered({ thread: [{ from: "user", text: "Wave", at: new Date() }, { from: "team", text: "Merci, c'est validé", by: ADMIN, at: new Date() }] });
    assert.deepEqual(thread.messagesOf(r).map((m) => m.from), ["user", "team", "user", "team"]);
    assert.equal(thread.userReplyBlock(answered(), now), null);
    assert.match(thread.userReplyBlock(answered({ status: "open" }), now), /pas encore répondu/);
    assert.match(thread.userReplyBlock(answered({ status: "closed" }), now), /terminé/);
    assert.match(thread.userReplyBlock(answered({ reply: { text: "x", at: new Date(Date.now() - 31 * DAY) } }), now), /30 jours/);
    const full = Array.from({ length: 18 }, () => ({ from: "user", text: "x", at: new Date() }));
    assert.match(thread.userReplyBlock(answered({ thread: full }), now), /complet/);
    assert.equal(thread.waitingHours({ waitingSince: new Date(Date.now() - 26 * HOUR) }), 26);
    assert.equal(thread.waitingHours({ waitingSince: null, createdAt: new Date(Date.now() - 2 * HOUR) }), 2, "ancienne demande : date d'envoi");
  });

  test("GET /api/support : fil signé « Équipe ISD » (jamais le membre), droit de répondre", async () => {
    mock.method(SupportRequest, "find", () => chain([answered()], {}));
    const res = await request(app).get("/api/support").set("Authorization", auth(FAMILY));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const [r] = res.body.requests;
    assert.deepEqual(r.messages.map((m) => Object.keys(m).sort()), [["at", "from", "text"], ["at", "from", "text"]]);
    assert.equal(r.messages[1].from, "team");
    assert.equal(r.canReply, true);
    assert.ok(!JSON.stringify(res.body).includes(ADMIN));
  });

  test("répondre à l'équipe : atomique, la demande repasse en attente, équipe prévenue sans le contenu", async () => {
    mock.method(SupportRequest, "findOne", () => chain(answered(), {}));
    let call;
    mock.method(SupportRequest, "findOneAndUpdate", (f, u, o) => { call = { f, u, o }; return chain({ ...answered(), status: "open", thread: [u.$push.thread] }, {}); });
    mock.method(User, "find", () => lean([{ _id: ADMIN }]));
    const notes = mock.method(Notification, "insertMany", async (n) => n);
    const res = await request(app).post(`/api/support/${REQ}/reply`).set("Authorization", auth(FAMILY)).send({ message: "  C'était Wave,\r\nréf. T123  " });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(call.f, { _id: REQ, user: FAMILY, status: "answered", "thread.0": { $exists: false } });
    assert.equal(call.u.$set.status, "open");
    assert.ok(call.u.$set.waitingSince instanceof Date);
    assert.deepEqual({ from: call.u.$push.thread.from, text: call.u.$push.thread.text }, { from: "user", text: "C'était Wave,\nréf. T123" });
    assert.equal(res.body.request.canReply, false);
    await new Promise((r) => setImmediate(r));
    const n = notes.mock.calls[0].arguments[0][0];
    assert.equal(n.title, "Nouvelle réponse à une demande d'aide");
    assert.ok(!JSON.stringify(n).includes("Wave"));
  });

  test("répondre à l'équipe : refus (autre compte 404, en attente / close / ancienne 409, double envoi 409, texte 400)", async () => {
    const url = `/api/support/${REQ}/reply`;
    const send = (message = "Une précision") => request(app).post(url).set("Authorization", auth(FAMILY)).send({ message });
    let doc = null;
    let findFilter;
    mock.method(SupportRequest, "findOne", (f) => { findFilter = f; return chain(doc, {}); });
    const update = mock.method(SupportRequest, "findOneAndUpdate", () => chain(null, {}));
    assert.equal((await send()).status, 404);
    assert.equal(findFilter.user, FAMILY, "seulement ses propres demandes");
    assert.equal((await request(app).post("/api/support/abc/reply").set("Authorization", auth(FAMILY)).send({ message: "Une précision" })).status, 404);
    assert.equal((await send("x")).status, 400);
    for (const extra of [{ status: "open" }, { status: "closed" }, { reply: { text: "x", at: new Date(Date.now() - 40 * DAY) } }]) {
      doc = answered(extra);
      assert.equal((await send()).status, 409, JSON.stringify(extra));
    }
    assert.equal(update.mock.callCount(), 0);
    doc = answered();
    const twice = await send();
    assert.equal(twice.status, 409, "message déjà ajouté entre-temps");
    assert.equal((await request(app).post(url).send({ message: "Une précision" })).status, 401);
  });

  test("équipe : liste avec attente calculée (orange après 24 h) ; clore l'échange (journal) ; Lecture seule 403", async () => {
    team();
    const old = { ...answered({ status: "open", waitingSince: new Date(Date.now() - 30 * HOUR) }), user: { _id: FAMILY, firstName: "Awa" } };
    const fresh = { ...answered({ _id: "64b0000000000000000000c2", status: "open", waitingSince: new Date(Date.now() - 2 * HOUR) }), user: { _id: OTHER } };
    mock.method(SupportRequest, "find", () => chain([old, fresh], {}));
    mock.method(SupportRequest, "countDocuments", async (f) => (f.$or ? 1 : 2));
    const list = await request(app).get("/api/admin/support").set("Authorization", auth(ADMIN));
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.late, 1);
    assert.deepEqual(list.body.requests.map((r) => [r.waitingHours, r.late]), [[30, true], [2, false]]);
    assert.equal(list.body.requests[0].messages.length, 2);

    let call;
    mock.method(SupportRequest, "findOneAndUpdate", (f, u) => { call = { f, u }; return chain({ ...old, ...u.$set }, {}); });
    const logs = mock.method(AdminLog, "create", async (l) => l);
    const closed = await request(app).post(`/api/admin/support/${REQ}/close`).set("Authorization", auth(ADMIN));
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    assert.deepEqual(call.f.status, { $ne: "closed" });
    assert.equal(call.u.$set.status, "closed");
    assert.equal(String(call.u.$set.closedBy), ADMIN);
    assert.equal(logs.mock.calls[0].arguments[0].action, "support_closed");
    assert.equal(closed.body.request.waitingHours, null);

    mock.restoreAll(); team();
    mock.method(SupportRequest, "findOneAndUpdate", () => chain(null, {}));
    mock.method(SupportRequest, "exists", async () => ({ _id: REQ }));
    assert.equal((await request(app).post(`/api/admin/support/${REQ}/close`).set("Authorization", auth(ADMIN))).status, 409);
    const ro = await request(app).post(`/api/admin/support/${REQ}/close`).set("Authorization", auth(VIEWER));
    assert.equal(ro.status, 403);
    assert.equal(ro.body.code, "ROLE_FORBIDDEN");
  });

  test("réponses types : lecture par toute l'équipe, création et modification validées (coordonnées refusées), suppression, journal", async () => {
    team();
    mock.method(SupportTemplate, "find", () => chain([{ _id: TPL, title: "Paiement validé", text: "Bonjour {prénom}, c'est validé.", createdBy: ADMIN }], {}));
    const list = await request(app).get("/api/admin/support-templates").set("Authorization", auth(VIEWER));
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual(Object.keys(list.body.templates[0]).sort(), ["_id", "text", "title"], "ni auteur ni coordonnées");

    const post = (body, who = ADMIN) => request(app).post("/api/admin/support-templates").set("Authorization", auth(who)).send(body);
    const count = mock.method(SupportTemplate, "countDocuments", async () => 3);
    const created = mock.method(SupportTemplate, "create", async (d) => ({ _id: TPL, ...d }));
    const logs = mock.method(AdminLog, "create", async (l) => l);
    assert.equal((await post({ title: "x", text: "Bonjour" })).status, 400);
    const contact = await post({ title: "Contact", text: "Appelez-la au 07 01 02 03 04" });
    assert.equal(contact.status, 400);
    assert.match(contact.body.message, /coordonnées/);
    const ok = await post({ title: "  Paiement\nvalidé ", text: "Bonjour {prénom},\r\nc'est validé." });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.deepEqual({ title: created.mock.calls[0].arguments[0].title, text: created.mock.calls[0].arguments[0].text }, { title: "Paiement validé", text: "Bonjour {prénom},\nc'est validé." });
    assert.deepEqual(logs.mock.calls[0].arguments[0].details, { templateId: TPL, title: "Paiement validé", created: true });
    count.mock.mockImplementation(async () => 30);
    assert.equal((await post({ title: "Encore", text: "Une de plus" })).status, 409);
    const ro = await post({ title: "Lecture", text: "Pas permis" }, VIEWER);
    assert.equal(ro.status, 403);

    let upd;
    mock.method(SupportTemplate, "findByIdAndUpdate", (id, u) => { upd = u; return chain({ _id: id, ...u.$set }, {}); });
    const put = await request(app).put(`/api/admin/support-templates/${TPL}`).set("Authorization", auth(ADMIN)).send({ title: "Paiement reçu", text: "C'est reçu, merci." });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(String(upd.$set.updatedBy), ADMIN);
    mock.method(SupportTemplate, "findByIdAndDelete", () => chain({ _id: TPL, title: "Paiement reçu" }, {}));
    assert.equal((await request(app).delete(`/api/admin/support-templates/${TPL}`).set("Authorization", auth(ADMIN))).status, 200);
    assert.equal(logs.mock.calls.at(-1).arguments[0].action, "support_template_deleted");
    assert.equal((await request(app).delete(`/api/admin/support-templates/${TPL}`).set("Authorization", auth(VIEWER))).status, 403);
    assert.equal((await request(app).delete("/api/admin/support-templates/abc").set("Authorization", auth(ADMIN))).status, 404);
  });
});
