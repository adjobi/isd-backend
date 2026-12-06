// Espace ISD : geste commercial sur une facture (offrir la mise en relation, annuler la facture).
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const User = require("../models/User");
const Offer = require("../models/Offer");
const Invoice = require("../models/Invoice");
const Contract = require("../models/Contract");
const Setting = require("../models/Setting");
const AdminLog = require("../models/AdminLog");
const Notification = require("../models/Notification");
const { ChatSession, ChatMessage } = require("../models/Chat");
const { tokenFor, buildApp } = require("./helpers");

const app = buildApp();
const ADMIN_ID = "64b0000000000000000000e1";
const FINANCE_ID = "64b0000000000000000000e2";
const MODO_ID = "64b0000000000000000000e3";
const FAMILY_ID = "64b0000000000000000000a1";
const PROVIDER_ID = "64b0000000000000000000c1";
const OFFER_ID = "64b0000000000000000000b1";
const INVOICE_ID = "64b0000000000000000000f1";
const SESSION_ID = "64b00000000000000000c0c0";
const ROLES = { [ADMIN_ID]: undefined, [FINANCE_ID]: "finance", [MODO_ID]: "moderation" };
const TOKEN = { admin: tokenFor(ADMIN_ID, "family"), finance: tokenFor(FINANCE_ID, "family"), moderation: tokenFor(MODO_ID, "family"), family: tokenFor(FAMILY_ID, "family") };
const REASON = "Problème technique de paiement Wave";

const q = (doc) => {
  const o = { select: () => o, sort: () => o, skip: () => o, limit: () => o, populate: () => o, lean: async () => doc };
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const team = () => mock.method(User, "findById", (id) => q(
  String(id) in ROLES ? { _id: id, isAdmin: true, adminRole: ROLES[String(id)] } : { _id: id, firstName: "Prénom", lastName: "Nom", role: "nanny" },
));
const doc = (extra = {}) => new Invoice({
  _id: INVOICE_ID, offerId: OFFER_ID, family: FAMILY_ID, provider: PROVIDER_ID, reference: "ISD-ABC234", amount: 10000,
  status: "pending", startDate: new Date(Date.now() + 3 * 86400000), ...extra,
});
const session = () => ({ _id: SESSION_ID, offerId: OFFER_ID, familyId: FAMILY_ID, providerId: PROVIDER_ID, status: "agreement_reached", isPaid: false, async save() { return this; } });
const post = (action, who, body = { reason: REASON }) => request(app).post(`/api/admin/payments/${INVOICE_ID}/${action}`).set("Authorization", `Bearer ${TOKEN[who]}`).send(body);

describe("Espace ISD : geste commercial sur une facture", () => {
  afterEach(() => mock.restoreAll());

  test("offrir : facture réglée à 0 (montant d'origine gardé), coordonnées débloquées, message adapté, journal", async () => {
    team();
    const inv = doc();
    mock.method(Invoice, "findById", async () => inv);
    const gate = mock.method(Invoice, "findOneAndUpdate", () => q({ _id: INVOICE_ID }));
    mock.method(Invoice.prototype, "save", async function save() { return this; });
    mock.method(Setting, "findOne", () => q(null));
    mock.method(Offer, "findById", async () => ({ _id: OFFER_ID, async save() {} }));
    mock.method(Contract, "findOne", async () => ({ _id: "c1" }));
    const s = session();
    mock.method(ChatSession, "findOne", async () => s);
    const msgs = mock.method(ChatMessage, "create", async (d) => ({ _id: "m1", ...d }));
    const notifs = mock.method(Notification, "create", async (d) => d);
    const logs = mock.method(AdminLog, "create", async (d) => d);

    const res = await post("offer", "finance");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const [filter, update] = gate.mock.calls[0].arguments;
    assert.deepEqual(filter.status, { $in: ["pending", "rejected"] });
    assert.deepEqual(filter["gateway.status"], { $ne: "PENDING" });
    assert.equal(update.$set.status, "paid");
    assert.equal(update.$set.method, "waived");
    assert.equal(update.$set.amount, 0, "jamais compté comme encaissé");
    assert.deepEqual({ kind: update.$set.gesture.kind, reason: update.$set.gesture.reason, originalAmount: update.$set.gesture.originalAmount, by: update.$set.gesture.by },
      { kind: "offered", reason: REASON, originalAmount: 10000, by: FINANCE_ID });
    assert.equal(inv.status, "paid");
    assert.ok(inv.guaranteeUntil, "garantie démarrée");
    assert.equal(s.isPaid, true);
    assert.equal(s.infoRevealed, true);
    assert.match(msgs.mock.calls[0].arguments[0].message, /offerte par l'équipe ISD/);
    assert.ok(!msgs.mock.calls.some((c) => c.arguments[0].message.includes(REASON)), "le motif reste interne");
    assert.ok(!notifs.mock.calls.some((c) => c.arguments[0].message.includes(REASON)));
    assert.equal(notifs.mock.callCount(), 2, "famille et prestataire prévenus");
    const log = logs.mock.calls[0].arguments[0];
    assert.equal(log.action, "invoice_offered");
    assert.equal(log.details.amount, 10000);
    assert.equal(String(log.invoice), INVOICE_ID);
  });

  test("annuler : facture annulée, discussion fermée (message neutre), deux notifications, journal", async () => {
    team();
    mock.method(Invoice, "findById", async () => doc({ status: "rejected" }));
    const gate = mock.method(Invoice, "findOneAndUpdate", () => q({ _id: INVOICE_ID }));
    const s = session();
    mock.method(ChatSession, "findOne", async () => s);
    const msgs = mock.method(ChatMessage, "create", async (d) => ({ _id: "m1", ...d }));
    const notifs = mock.method(Notification, "create", async (d) => d);
    const logs = mock.method(AdminLog, "create", async (d) => d);

    const res = await post("cancel", "admin");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const update = gate.mock.calls[0].arguments[1];
    assert.equal(update.$set.status, "cancelled");
    assert.equal(update.$set.gesture.kind, "cancelled");
    assert.equal(s.status, "closed");
    assert.equal(s.closedReason, "invoice_cancelled");
    assert.match(msgs.mock.calls[0].arguments[0].message, /annulé cette mise en relation/);
    assert.ok(!msgs.mock.calls[0].arguments[0].message.includes(REASON), "le motif reste interne");
    assert.deepEqual(notifs.mock.calls.map((c) => String(c.arguments[0].userId)).sort(), [FAMILY_ID, PROVIDER_ID].sort());
    assert.equal(logs.mock.calls[0].arguments[0].action, "invoice_cancelled");
  });

  test("refus : motif trop court (400), facture réglée ou déclarée (409), paiement en ligne en cours (409), course perdue (409)", async () => {
    team();
    assert.equal((await post("offer", "admin", { reason: "court" })).status, 400);
    const fm = mock.method(Invoice, "findById", async () => doc({ status: "paid" }));
    assert.equal((await post("offer", "admin")).status, 409);
    fm.mock.mockImplementation(async () => doc({ status: "submitted" }));
    const declared = await post("cancel", "admin");
    assert.equal(declared.status, 409);
    assert.match(declared.body.message, /confirmez-le ou refusez-le/);
    fm.mock.mockImplementation(async () => doc({ gateway: { transactionId: "T1", status: "PENDING" } }));
    assert.equal((await post("cancel", "admin")).status, 409);
    fm.mock.mockImplementation(async () => doc());
    mock.method(Invoice, "findOneAndUpdate", () => q(null));
    assert.equal((await post("offer", "admin")).status, 409, "déclaration simultanée : elle l'emporte");
  });

  test("refus : facture qui concerne l'administrateur (403), rôle Modération (403), hors équipe (403)", async () => {
    team();
    mock.method(Invoice, "findById", async () => doc({ family: ADMIN_ID }));
    assert.equal((await post("offer", "admin")).status, 403);
    const modo = await post("cancel", "moderation");
    assert.equal(modo.status, 403);
    assert.equal(modo.body.code, "ROLE_FORBIDDEN");
    assert.equal((await post("cancel", "family")).status, 403);
  });
});
