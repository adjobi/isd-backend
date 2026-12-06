// Espace ISD : « Aujourd'hui » (tout ce qui attend l'équipe), factures impayées et relance.
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const Invoice = require("../models/Invoice");
const Offer = require("../models/Offer");
const User = require("../models/User");
const AdminLog = require("../models/AdminLog");
const Notification = require("../models/Notification");
const SupportRequest = require("../models/SupportRequest");
const IdentityCheck = require("../models/IdentityCheck");
const Report = require("../models/Report");
const ReceivedPayment = require("../models/ReceivedPayment");
const { ChatSession, ChatMessage } = require("../models/Chat");
const Contract = require("../models/Contract");
const SalaryPayment = require("../models/SalaryPayment");
const TeamNote = require("../models/TeamNote");
const { tokenFor, buildApp } = require("./helpers");

const app = buildApp();
const FAMILY_ID = "64b0000000000000000000a1";
const PROVIDER_ID = "64b0000000000000000000c1";
const ADMIN_ID = "64b0000000000000000000e1";
const OFFER_ID = "64b0000000000000000000b1";
const INVOICE_ID = "64b0000000000000000000f1";
const FAMILY = tokenFor(FAMILY_ID, "family");
const ADMIN = tokenFor(ADMIN_ID, "family");
const DAY = 86400000;

const q = (doc) => {
  const o = { select: () => o, sort: () => o, skip: () => o, limit: () => o, populate: () => o, lean: async () => doc };
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const as = (method, url, token, body) => {
  const r = request(app)[method](url).set("Authorization", `Bearer ${token}`);
  return body ? r.send(body) : r;
};
const users = () => mock.method(User, "findById", (id) => q({ _id: id, isAdmin: String(id) === ADMIN_ID, firstName: "Prénom", lastName: "Nom", phone: "0701020304", role: "nanny" }));
const invoice = (extra = {}) => ({
  _id: INVOICE_ID, offerId: OFFER_ID, family: FAMILY_ID, provider: PROVIDER_ID, reference: "ISD-ABC234", amount: 5000,
  status: "pending", createdAt: new Date(Date.now() - 5 * DAY), reminders: { count: 0, lastAt: null }, ...extra,
});

describe("Espace ISD : aujourd'hui et factures impayées", () => {
  afterEach(() => mock.restoreAll());

  test("réservé à l'équipe (403)", async () => {
    users();
    assert.equal((await as("get", "/api/admin/today", FAMILY)).status, 403);
    assert.equal((await as("post", `/api/admin/payments/${INVOICE_ID}/remind`, FAMILY)).status, 403);
  });

  test("« Aujourd'hui » : un compteur par file d'attente, impayées en retard à part", async () => {
    users();
    const inv = mock.method(Invoice, "countDocuments", async (f) => (f.status === "submitted" ? 2 : f.createdAt ? 1 : 3));
    mock.method(SupportRequest, "countDocuments", async (f) => (f.$or ? 16 : 4));
    mock.method(IdentityCheck, "countDocuments", async () => 5);
    mock.method(User, "countDocuments", async (f) => (f.$and ? (f.$and[0].role === "family" ? 17 : 15) : f.lastActiveAt ? 19 : f.availabilityUpdatedAt ? 20 : f["deletion.requestedAt"] ? 18 : f.banPending ? 6 : 7));
    mock.method(Contract, "distinct", async () => []);
    mock.method(IdentityCheck, "distinct", async () => []);
    mock.method(AdminLog, "distinct", async () => []);
    mock.method(Report, "countDocuments", async () => 8);
    mock.method(ReceivedPayment, "countDocuments", async (f) => (f.overpaidBy ? 9 : 10));
    mock.method(Contract, "countDocuments", async () => 11);
    mock.method(Offer, "countDocuments", async () => 12);
    mock.method(Offer, "aggregate", async () => []);
    mock.method(Offer, "distinct", async () => []);
    mock.method(Invoice, "find", () => q([]));
    // Remplacements ouverts : sans candidature depuis 3 jours (compté), avec une candidature (non compté).
    mock.method(Offer, "find", () => q([{ applications: [], createdAt: new Date(Date.now() - 3 * DAY) }, { applications: [{}], createdAt: new Date(Date.now() - 3 * DAY) }]));
    mock.method(ChatSession, "countDocuments", async () => 13);
    mock.method(TeamNote, "countDocuments", async () => 14);
    mock.method(SalaryPayment, "find", (f) => q(f.status === "disputed" ? [{ contractId: "c1", dueDate: "2026-12-05", status: "disputed" }] : []));
    const res = await as("get", "/api/admin/today", ADMIN);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body, { payments: 2, unpaid: 3, unpaidLate: 1, lateDays: 3, support: 4, identity: 5, banPending: 6, photos: 7, reports: 8, receivedLow: 10, overpaid: 9, salaryDisputes: 1, missionsPending: 11, pendingDays: 7, offersUnanswered: 12, offersStalled: 13, remindersDue: 14, providersToHelp: 15, supportLate: 16, familiesToHelp: 17, guaranteesToFollow: 1, deletionsToFollow: 18, availabilityToCheck: 39 });
    const late = inv.mock.calls.find((c) => c.arguments[0].createdAt).arguments[0];
    assert.deepEqual(late.status, { $in: ["pending", "rejected"] });
    assert.ok(Date.now() - late.createdAt.$lt.getTime() >= 3 * DAY - 1000);
  });

  test("liste « impayées » : émises et refusées, les plus anciennes d'abord, avec ancienneté et relance possible", async () => {
    users();
    mock.method(Offer, "findById", () => q({ description: "Garde", serviceType: "nanny", city: "Abidjan" }));
    let filter; let sort;
    mock.method(Invoice, "find", (f) => { filter = f; const o = q([invoice(), invoice({ _id: "64b0000000000000000000f2", status: "rejected", reminders: { count: 1, lastAt: new Date() } })]); o.sort = (s) => { sort = s; return o; }; return o; });
    mock.method(Invoice, "countDocuments", async () => 2);
    const res = await as("get", "/api/admin/payments?status=unpaid", ADMIN);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(filter, { status: { $in: ["pending", "rejected"] } });
    assert.deepEqual(sort, { createdAt: 1 });
    assert.equal(res.body.counts.unpaid, 2);
    assert.equal(res.body.invoices[0].ageDays, 5);
    assert.equal(res.body.invoices[0].canRemind, true);
    assert.equal(res.body.invoices[1].canRemind, false, "relancée il y a moins de 24 h");
  });

  test("relance : famille prévenue (sans montant), message ISD dans le chat, journal ; pas deux fois en 24 h", async () => {
    users();
    const logs = mock.method(AdminLog, "create", async (d) => d);
    const notifs = mock.method(Notification, "create", async (d) => d);
    mock.method(ChatSession, "findOne", async () => ({ _id: "64b00000000000000000c0c0", offerId: OFFER_ID, familyId: FAMILY_ID, providerId: PROVIDER_ID, status: "agreement_reached", async save() {} }));
    const msgs = mock.method(ChatMessage, "create", async (d) => ({ _id: "m1", ...d }));
    const gate = mock.method(Invoice, "findOneAndUpdate", async () => invoice({ reminders: { count: 1, lastAt: new Date() } }));
    const res = await as("post", `/api/admin/payments/${INVOICE_ID}/remind`, ADMIN);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const [filter, update] = gate.mock.calls[0].arguments;
    assert.deepEqual(filter.status, { $in: ["pending", "rejected"] });
    assert.ok(filter.$or.some((c) => c["reminders.lastAt"]?.$lte), "au plus une relance toutes les 24 h");
    assert.deepEqual(update.$inc, { "reminders.count": 1 });
    assert.equal(notifs.mock.callCount(), 1);
    const n = notifs.mock.calls[0].arguments[0];
    assert.equal(String(n.userId), FAMILY_ID);
    assert.doesNotMatch(n.message, /FCFA|\d{3}/, "pas de montant sur l'écran verrouillé");
    assert.equal(n.metadata.sessionId, "64b00000000000000000c0c0", "ouvre le chat (bouton « Voir la facture »)");
    const m = msgs.mock.calls[0].arguments[0];
    assert.equal(m.type, "invoice");
    assert.match(m.message, /ISD-ABC234/);
    assert.equal(logs.mock.calls[0].arguments[0].action, "payment_reminded");

    // Déjà relancée : 429 ; facture réglée entre-temps : 409 ; inconnue : 404.
    mock.restoreAll();
    users();
    mock.method(Invoice, "findOneAndUpdate", async () => null);
    let status = "pending";
    mock.method(Invoice, "findById", () => q(status ? { status } : null));
    assert.equal((await as("post", `/api/admin/payments/${INVOICE_ID}/remind`, ADMIN)).status, 429);
    status = "paid";
    assert.equal((await as("post", `/api/admin/payments/${INVOICE_ID}/remind`, ADMIN)).status, 409);
    status = null;
    assert.equal((await as("post", `/api/admin/payments/${INVOICE_ID}/remind`, ADMIN)).status, 404);
  });
});
