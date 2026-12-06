// Espace ISD : suivi des missions (accès équipe, vues, aucune coordonnée, salaires contestés).
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const User = require("../models/User");
const Contract = require("../models/Contract");
const Invoice = require("../models/Invoice");
const SalaryPayment = require("../models/SalaryPayment");
const { tokenFor, buildApp } = require("./helpers");

const app = buildApp();
const ADMIN_ID = "64b0000000000000000000e1";
const FAMILY_ID = "64b0000000000000000000a1";
const NANNY_ID = "64b0000000000000000000c1";
const C1 = "64b0000000000000000000d1";
const C2 = "64b0000000000000000000d2";
const ADMIN = tokenFor(ADMIN_ID, "family");
const FAMILY = tokenFor(FAMILY_ID, "family");
const DAY = 86400000;

const q = (doc) => {
  const o = { select: () => o, sort: () => o, skip: () => o, limit: () => o, populate: () => o, lean: async () => doc };
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const as = (url, token) => request(app).get(url).set("Authorization", `Bearer ${token}`);
const admins = () => mock.method(User, "findById", (id) => q({ _id: id, isAdmin: String(id) === ADMIN_ID }));
// Comptes complets : la liste ne doit renvoyer que le nom et le rôle.
const parties = () => mock.method(User, "find", () => q([
  { _id: FAMILY_ID, firstName: "Mariam", lastName: "Traoré", role: "family", phone: "+2250701222500", email: "mariam@exemple.ci" },
  { _id: NANNY_ID, firstName: "Grâce", lastName: "N'Guessan", role: "nanny", phone: "+2250502663059", email: "grace@exemple.ci" },
]));
const contract = (extra = {}) => ({
  _id: C1, offerId: "64b0000000000000000000b1", invoiceId: "64b0000000000000000000f1", family: FAMILY_ID, provider: NANNY_ID,
  terms: { serviceType: "nanny", agreedPrice: 68000, unit: "month", startDate: "2026-11-09", reference: "ISD-TRU28J" },
  acceptedAt: { family: new Date(), provider: new Date() }, endedAt: null, termination: null, createdAt: new Date(Date.now() - 10 * DAY - 60000), ...extra,
});
const counts = () => mock.method(Contract, "countDocuments", async () => 1);

describe("Espace ISD : missions", () => {
  afterEach(() => mock.restoreAll());

  test("réservé à l'équipe (403)", async () => {
    admins();
    assert.equal((await as("/api/admin/missions", FAMILY)).status, 403);
  });

  test("en cours (par défaut) : filtre exclusif, compteurs, aucune coordonnée", async () => {
    admins(); parties(); counts();
    mock.method(SalaryPayment, "find", () => q([]));
    let filter;
    mock.method(Contract, "find", (f) => { filter = f; return q([contract()]); });
    const res = await as("/api/admin/missions", ADMIN);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.view, "active");
    assert.deepEqual(res.body.counts, { active: 1, ending: 1, pending: 1, ended: 1, disputes: 0 });
    assert.equal(filter.endedAt, null);
    assert.deepEqual(filter["termination.status"], { $ne: "proposed" });
    const m = res.body.items[0];
    assert.equal(m.state, "active");
    assert.equal(m.family.name, "Mariam Traoré");
    assert.equal(m.reference, "ISD-TRU28J");
    const text = JSON.stringify(res.body);
    assert.ok(!text.includes("0701222500") && !text.includes("@exemple.ci"), "aucune coordonnée");
  });

  test("fins en cours : dernier jour travaillé, motif, garantie de remplacement", async () => {
    admins(); parties(); counts();
    mock.method(SalaryPayment, "find", () => q([]));
    const effective = new Date("2026-12-25T00:00:00Z");
    mock.method(Contract, "find", () => q([contract({ termination: { mode: "notice", by: "provider", reason: "moving", status: "notified", requestedAt: new Date(), effectiveAt: effective, noticeDays: 14 }, endedAt: effective })]));
    mock.method(Invoice, "find", () => q([{ _id: "64b0000000000000000000f1", status: "paid", guaranteeUntil: new Date(Date.now() + 5 * DAY), guaranteeUsedAt: null }]));
    const res = await as("/api/admin/missions?view=ending", ADMIN);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const m = res.body.items[0];
    assert.equal(m.end.lastDay, "2026-12-24");
    assert.equal(m.end.reasonLabel, "Déménagement");
    assert.equal(m.end.by, "provider");
    assert.equal(m.guarantee.possible, true);
  });

  test("salaires contestés : seule la dernière contestation ouverte d'une échéance, réglées exclues", async () => {
    admins(); parties(); counts();
    const old = new Date(Date.now() - 3 * DAY);
    mock.method(SalaryPayment, "find", (f) => (f.status === "disputed"
      ? q([
        { _id: "p3", contractId: C1, dueDate: "2026-12-05", amount: 68000, method: "cash", paidOn: "2026-12-05", disputedAt: new Date(), disputeMessage: "Rien reçu" },
        { _id: "p2", contractId: C1, dueDate: "2026-12-05", amount: 68000, method: "cash", paidOn: "2026-12-05", disputedAt: old },
        { _id: "p1", contractId: C2, dueDate: "2026-11-05", amount: 50000, method: "cash", paidOn: "2026-11-05", disputedAt: old },
      ])
      : q([{ contractId: C2, dueDate: "2026-11-05" }])));
    mock.method(Contract, "find", () => q([contract(), contract({ _id: C2 })]));
    const res = await as("/api/admin/missions?view=disputes", ADMIN);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.counts.disputes, 1);
    assert.equal(res.body.items.length, 1);
    assert.equal(res.body.items[0].dispute._id, "p3");
    assert.equal(res.body.items[0].dispute.message, "Rien reçu");
    assert.equal(res.body.items[0].dispute.amount, 68000);
  });

  test("vue inconnue : en cours ; à confirmer : les plus anciennes d'abord", async () => {
    admins(); parties(); counts();
    mock.method(SalaryPayment, "find", () => q([]));
    const filters = [];
    mock.method(Contract, "find", (f) => { filters.push(f); return q([contract({ acceptedAt: { family: new Date(), provider: null } })]); });
    assert.equal((await as("/api/admin/missions?view=xyz", ADMIN)).body.view, "active");
    const res = await as("/api/admin/missions?view=pending", ADMIN);
    assert.equal(res.body.items[0].state, "pending");
    assert.deepEqual(res.body.items[0].confirmed, { family: true, provider: false });
    assert.equal(res.body.items[0].pendingDays, 10);
    assert.ok(filters[1].$or);
  });
});
