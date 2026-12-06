// Espace ISD : suivi des garanties de remplacement (vues, aucune coordonnée ni montant, relance, rôles).
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const User = require("../models/User");
const Invoice = require("../models/Invoice");
const Contract = require("../models/Contract");
const Offer = require("../models/Offer");
const AdminLog = require("../models/AdminLog");
const Notification = require("../models/Notification");
const { tokenFor, buildApp } = require("./helpers");
const { NOTICE } = require("../routes/adminGuaranteeRoutes");

const app = buildApp();
const ADMIN_ID = "64b0000000000000000000e1";
const FINANCE_ID = "64b0000000000000000000e2";
const VIEWER_ID = "64b0000000000000000000e4";
const FAMILY_ID = "64b0000000000000000000a1";
const NANNY_ID = "64b0000000000000000000c1";
const ROLES = { [ADMIN_ID]: undefined, [FINANCE_ID]: "finance", [VIEWER_ID]: "viewer" };
const TOKEN = { admin: tokenFor(ADMIN_ID, "family"), finance: tokenFor(FINANCE_ID, "family"), viewer: tokenFor(VIEWER_ID, "family"), family: tokenFor(FAMILY_ID, "family") };
const DAY = 86400000;
const at = (d) => new Date(Date.now() + d * DAY);
const hex = (n) => `64b0000000000000000002${String(n).padStart(2, "0")}`;

const q = (doc, calls = {}) => {
  const o = {};
  ["select", "sort", "skip", "limit", "populate"].forEach((m) => { o[m] = (arg) => { calls[m] = arg; return o; }; });
  o.lean = async () => doc;
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const team = () => mock.method(User, "findById", (id) => q(String(id) in ROLES ? { _id: id, isAdmin: true, adminRole: ROLES[String(id)] } : null));
const parties = () => mock.method(User, "find", () => q([
  { _id: FAMILY_ID, firstName: "Awa", lastName: "Koné", role: "family", phone: "+2250701222500", email: "awa@exemple.ci" },
  { _id: NANNY_ID, firstName: "Aya", lastName: "Kouassi", role: "nanny", phone: "+2250502663059", email: "aya@exemple.ci" },
]));
const inv = (n, extra = {}) => ({ _id: hex(n), status: "paid", guaranteeUntil: at(10), guaranteeUsedAt: null, amount: 10000, ...extra });
const contract = (n, extra = {}) => ({ _id: hex(50 + n), invoiceId: hex(n), offerId: hex(80 + n), family: FAMILY_ID, provider: NANNY_ID,
  terms: { reference: `ISD-${n}`, serviceType: "nanny", agreedPrice: 70000 }, endedAt: null, endReason: null, termination: null, ...extra });
const get = (view, who = "viewer") => request(app).get(`/api/admin/guarantees?view=${view}`).set("Authorization", `Bearer ${TOKEN[who]}`);

// 1 : arrêtée par la famille, garantie encore valable → non utilisée
// 2 : arrêtée par le prestataire avant la fin de garantie, garantie expirée depuis → encore utilisable
// 3 : arrêtée par la famille, garantie expirée → plus utilisable
// 4 : arrêtée pour remplacement → exclue
// 5 : en cours, garantie dans 3 jours → expire bientôt
// 6 : en cours, garantie dans 20 jours → ni l'un ni l'autre
// 7 : en préavis (fin notifiée), garantie valable → non utilisée
const fixtures = () => {
  const invoices = [inv(1), inv(2, { guaranteeUntil: at(-5) }), inv(3, { guaranteeUntil: at(-5) }), inv(4), inv(5, { guaranteeUntil: at(3) }), inv(6, { guaranteeUntil: at(20) }), inv(7)];
  const contracts = [
    contract(1, { endedAt: at(-2), endedBy: "family", termination: { mode: "serious", by: "family", reason: "absences", status: "immediate", requestedAt: at(-2) } }),
    contract(2, { endedAt: at(-1), endedBy: "provider", termination: { mode: "notice", by: "provider", reason: "moving", status: "notified", requestedAt: at(-8) } }),
    contract(3, { endedAt: at(-2), endedBy: "family", termination: { mode: "mutual", by: "family", reason: "other", status: "accepted", requestedAt: at(-3) } }),
    contract(4, { endedAt: at(-2), endReason: "replacement", endedBy: "family" }),
    contract(5), contract(6),
    contract(7, { endedAt: at(10), termination: { mode: "notice", by: "family", reason: "other", status: "notified", requestedAt: at(-1) } }),
  ];
  let invFilter;
  mock.method(Invoice, "find", (f) => { invFilter = f; return q(invoices); });
  mock.method(Contract, "find", (f) => q(f.offerId ? [contract(9, { offerId: hex(99) })] : contracts));
  // Dates construites avant la requête (le « maintenant » du serveur vient après).
  const replacing = [{ _id: hex(70), replacementOf: hex(99), serviceType: "nanny", city: "Abidjan", createdAt: at(-4), applications: [], invitations: [{}, {}] }];
  mock.method(Offer, "find", () => q(replacing));
  return () => invFilter;
};

describe("Espace ISD : suivi des garanties", () => {
  afterEach(() => mock.restoreAll());

  test("non utilisées : missions arrêtées pendant la garantie (fin du prestataire avant l'échéance comprise) ; ni coordonnée ni montant", async () => {
    team(); parties(); const filter = fixtures();
    mock.method(AdminLog, "find", () => q([{ details: { contractId: hex(57) }, createdAt: at(-1) }]));
    const res = await get("unused");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(filter().status, "paid");
    assert.equal(filter().guaranteeUsedAt, null);
    assert.deepEqual(res.body.counts, { unused: 3, replacing: 1, expiring: 1 });
    assert.deepEqual(res.body.items.map((i) => i.reference), ["ISD-1", "ISD-2", "ISD-7"]);
    const [a, b, c] = res.body.items;
    assert.equal(a.family.name, "Awa Koné");
    assert.deepEqual([a.end.by, a.end.mode, a.end.status], ["family", "serious", "immediate"]);
    assert.equal(b.end.by, "provider");
    assert.deepEqual([a.canNotify, c.canNotify], [true, false], "prévenue hier");
    for (const secret of ["0701222500", "@exemple.ci", "70000", "10000"]) assert.ok(!JSON.stringify(res.body).includes(secret), secret);
  });

  test("expirent bientôt (7 jours, mission en cours) et remplacements en cours (offre ouverte, candidatures, invitations)", async () => {
    team(); parties(); fixtures();
    const exp = await get("expiring");
    assert.equal(exp.status, 200, JSON.stringify(exp.body));
    assert.deepEqual(exp.body.items.map((i) => [i.reference, i.daysLeft]), [["ISD-5", 3]]);
    const rep = await get("replacing");
    assert.equal(rep.status, 200, JSON.stringify(rep.body));
    const [r] = rep.body.items;
    assert.equal(r.reference, "ISD-9");
    assert.deepEqual({ ...r.replacement, createdAt: undefined }, { offerId: hex(70), serviceType: "nanny", city: "Abidjan", createdAt: undefined, ageDays: 4, applications: 0, invitations: 2 });
    assert.equal(r.family.name, "Awa Koné");
  });

  test("prévenir la famille : texte fixe, ouvre la mission, journal ; pas deux fois en 7 jours", async () => {
    team();
    mock.method(Contract, "findById", () => q(contract(1, { endedAt: at(-2), endedBy: "family", termination: { mode: "serious", by: "family", status: "immediate", requestedAt: at(-2) } })));
    mock.method(Invoice, "findById", () => q(inv(1)));
    const recent = mock.method(AdminLog, "findOne", () => q(null));
    const logs = mock.method(AdminLog, "create", async (d) => d);
    const notes = mock.method(Notification, "create", async (d) => d);
    const res = await request(app).post(`/api/admin/guarantees/${hex(51)}/notify`).set("Authorization", `Bearer ${TOKEN.admin}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const n = notes.mock.calls[0].arguments[0];
    assert.equal(String(n.userId), FAMILY_ID);
    assert.deepEqual([n.title, n.message, n.metadata], [NOTICE.title, NOTICE.message, { kind: "guarantee_notice", offerId: hex(81) }]);
    assert.doesNotMatch(n.message, /\d{4}/, "aucun montant");
    assert.deepEqual(logs.mock.calls[0].arguments[0].details, { contractId: hex(51), offerId: hex(81), userId: FAMILY_ID });
    recent.mock.mockImplementation(() => q({ createdAt: new Date() }));
    assert.equal((await request(app).post(`/api/admin/guarantees/${hex(51)}/notify`).set("Authorization", `Bearer ${TOKEN.admin}`)).status, 429);
    assert.equal(notes.mock.callCount(), 1);
  });

  test("prévenir refusé : garantie utilisée, expirée ou facture non réglée, mission en cours (409) ; inconnue (404) ; rôles (403)", async () => {
    const post = (who = "admin", id = hex(51)) => request(app).post(`/api/admin/guarantees/${id}/notify`).set("Authorization", `Bearer ${TOKEN[who]}`);
    const ended = { endedAt: at(-2), endedBy: "family", termination: { mode: "mutual", by: "family", status: "accepted", requestedAt: at(-3) } };
    const cases = [
      [contract(1, ended), inv(1, { guaranteeUsedAt: at(-1) })],
      [contract(1, ended), inv(1, { guaranteeUntil: at(-1) })],
      [contract(1, ended), inv(1, { status: "pending" })],
      [contract(1), inv(1)],
      [contract(1, { ...ended, endReason: "replacement" }), inv(1)],
    ];
    for (const [c, i] of cases) {
      mock.restoreAll(); team();
      mock.method(Contract, "findById", () => q(c));
      mock.method(Invoice, "findById", () => q(i));
      const notes = mock.method(Notification, "create", async (d) => d);
      assert.equal((await post()).status, 409, JSON.stringify({ c, i }));
      assert.equal(notes.mock.callCount(), 0);
    }
    mock.restoreAll(); team();
    mock.method(Contract, "findById", () => q(null));
    assert.equal((await post()).status, 404);
    assert.equal((await post("admin", "abc")).status, 404);
    for (const who of ["finance", "viewer"]) {
      const r = await post(who);
      assert.equal(r.status, 403, who);
      assert.equal(r.body.code, "ROLE_FORBIDDEN");
    }
    assert.equal((await post("family")).status, 403);
  });
});
