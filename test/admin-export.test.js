// Espace ISD : export comptable mensuel (mois, CSV, aucune coordonnée, rôles, journal).
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const User = require("../models/User");
const Offer = require("../models/Offer");
const Invoice = require("../models/Invoice");
const ReceivedPayment = require("../models/ReceivedPayment");
const AdminLog = require("../models/AdminLog");
const { tokenFor, buildApp } = require("./helpers");
const exp = require("../services/accountingExport");

const app = buildApp();
const ADMIN_ID = "64b0000000000000000000e1";
const FINANCE_ID = "64b0000000000000000000e2";
const VIEWER_ID = "64b0000000000000000000e4";
const MODO_ID = "64b0000000000000000000e3";
const FAMILY_ID = "64b0000000000000000000a1";
const ROLES = { [ADMIN_ID]: undefined, [FINANCE_ID]: "finance", [VIEWER_ID]: "viewer", [MODO_ID]: "moderation" };
const TOKEN = { admin: tokenFor(ADMIN_ID, "family"), finance: tokenFor(FINANCE_ID, "family"), viewer: tokenFor(VIEWER_ID, "family"), moderation: tokenFor(MODO_ID, "family") };

const q = (doc, calls = {}) => {
  const o = {};
  ["select", "sort", "skip", "limit", "populate"].forEach((m) => { o[m] = (arg) => { calls[m] = arg; return o; }; });
  o.lean = async () => doc;
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const team = () => mock.method(User, "findById", (id) => q(String(id) in ROLES ? { _id: id, isAdmin: true, adminRole: ROLES[String(id)] } : null));
const get = (url, who = "finance") => request(app).get(url).set("Authorization", `Bearer ${TOKEN[who]}`);
const INVOICES = [
  { _id: "64b0000000000000000000f1", offerId: "64b0000000000000000000b1", family: FAMILY_ID, reference: "ISD-AAA111", amount: 10000, status: "paid", method: "manual",
    paidAt: new Date("2026-11-03T09:00:00Z"), autoValidated: true, receivedPaymentId: "64b0000000000000000000d1", declaration: { operator: "wave", transactionRef: "=HYPERLINK(\"x\")" }, overpaidBy: 500 },
  { _id: "64b0000000000000000000f2", offerId: "64b0000000000000000000b2", family: FAMILY_ID, reference: "ISD-BBB222", amount: 0, status: "paid", method: "waived",
    paidAt: new Date("2026-11-20T09:00:00Z"), gesture: { kind: "offered", originalAmount: 10000, reason: "Famille partenaire" },
    declaration: { operator: "orange", transactionRef: "REFUSEE-123" } },
];
const RECEIVED = [
  { _id: "64b0000000000000000000d1", operator: "wave", transactionRef: "T663059ABCD", amount: 10500, receivedAt: new Date("2026-11-03T08:00:00Z"), invoiceId: "64b0000000000000000000f1",
    overpaidBy: 500, source: "statement", senderMasked: "07 ** ** 25 14", senderName: "KOFFI AICHA", verifiedOnIsdAccount: { at: new Date() } },
  { _id: "64b0000000000000000000d2", operator: "orange", transactionRef: "MP2611.0002", amount: 3000, receivedAt: null, createdAt: new Date("2026-11-15T08:00:00Z"), invoiceId: null, source: "ocr" },
];
const data = () => {
  const calls = {};
  mock.method(Invoice, "find", (f) => { if (f.status === "paid") { calls.invoiceFilter = f; return q(INVOICES); } return q([{ _id: "64b0000000000000000000f1", reference: "ISD-AAA111" }]); });
  mock.method(Invoice, "countDocuments", async (f) => { calls.cancelFilter = f; return 1; });
  mock.method(ReceivedPayment, "find", (f) => { if (f.$or) { calls.receivedFilter = f; return q(RECEIVED); } return q([{ _id: "64b0000000000000000000d1", transactionRef: "T663059ABCD" }]); });
  mock.method(User, "find", () => q([{ _id: FAMILY_ID, firstName: "Aïcha", lastName: "Koffi", phone: "+2250701222514", email: "aicha@exemple.ci" }]));
  mock.method(Offer, "find", () => q([{ _id: "64b0000000000000000000b1", serviceType: "nanny" }, { _id: "64b0000000000000000000b2", serviceType: "tutor" }]));
  return calls;
};
const lines = (text) => text.replace(/^﻿/, "").trimEnd().split("\r\n");

describe("Espace ISD : export comptable", () => {
  afterEach(() => mock.restoreAll());

  test("mois : janvier 2025 au mois en cours, bornes UTC ; cellules protégées", () => {
    const now = new Date("2026-12-06T10:00:00Z");
    assert.deepEqual(exp.readMonth("2026-11", now), { month: "2026-11", start: new Date("2026-11-01T00:00:00Z"), end: new Date("2026-12-01T00:00:00Z") });
    assert.equal(exp.readMonth("2026-12", now).end.toISOString(), "2027-01-01T00:00:00.000Z");
    for (const bad of ["2027-01", "2024-12", "2026-13", "2026-1", "", null, { $gt: "" }]) assert.equal(exp.readMonth(bad, now), null, String(bad));
    assert.equal(exp.cell("=1+1"), "'=1+1");
    assert.equal(exp.cell("-5"), "'-5");
    assert.equal(exp.cell("@SUM"), "'@SUM");
    assert.equal(exp.cell("a;b"), "\"a;b\"");
    assert.equal(exp.cell("dit \"oui\""), "\"dit \"\"oui\"\"\"", "guillemets doublés (RFC 4180)");
    assert.equal(exp.cell(12000), "12000");
  });

  test("factures : réglées du mois, colonnes, offerte à 0 avec forfait d'origine, total ; aucune coordonnée ; journal", async () => {
    team(); const calls = data();
    const logs = mock.method(AdminLog, "create", async (d) => d);
    const res = await get("/api/admin/exports/invoices.csv?month=2026-11");
    assert.equal(res.status, 200, res.text);
    assert.match(res.headers["content-type"], /text\/csv; charset=utf-8/);
    assert.match(res.headers["content-disposition"], /filename="factures-2026-11\.csv"/);
    assert.ok(res.text.startsWith("﻿"), "BOM pour Excel");
    assert.deepEqual(calls.invoiceFilter, { status: "paid", paidAt: { $gte: new Date("2026-11-01T00:00:00Z"), $lt: new Date("2026-12-01T00:00:00Z") } });
    const l = lines(res.text);
    assert.equal(l.length, 4, "en-tête, 2 factures, total");
    assert.match(l[0], /^Date de paiement;Référence facture;Service;Famille;Montant encaissé \(FCFA\)/);
    assert.equal(l[1], "03/11/2026;ISD-AAA111;Nounou;Aïcha Koffi;10000;10000;Mobile Money vérifié;Wave;\"'=HYPERLINK(\"\"x\"\")\";Automatique;T663059ABCD;500");
    assert.equal(l[2], "20/11/2026;ISD-BBB222;Répétiteur;Aïcha Koffi;0;10000;Offerte par l'équipe;;;;;0");
    assert.equal(l[3], "Total;2 factures;;;10000");
    for (const secret of ["0701222514", "@exemple.ci", "Famille partenaire", "REFUSEE-123"]) assert.ok(!res.text.includes(secret), secret);
    const log = logs.mock.calls[0].arguments[0];
    assert.deepEqual({ action: log.action, details: log.details }, { action: "export_downloaded", details: { file: "factures", month: "2026-11", rows: 2 } });
  });

  test("encaissements : reçus du mois (date de saisie à défaut), facture rapprochée, sans expéditeur", async () => {
    team(); const calls = data();
    mock.method(AdminLog, "create", async (d) => d);
    const res = await get("/api/admin/exports/received.csv?month=2026-11", "admin");
    assert.equal(res.status, 200, res.text);
    assert.equal(calls.receivedFilter.$or[1].receivedAt, null);
    const l = lines(res.text);
    assert.equal(l[1], "03/11/2026;Wave;T663059ABCD;10500;ISD-AAA111;500;Relevé de l'opérateur;Oui");
    assert.equal(l[2], "15/11/2026;Orange Money;MP2611.0002;3000;Non rapprochée;0;Reçu du téléphone ISD;Non");
    assert.equal(l[3], "Total;2 paiements;;13500");
    for (const secret of ["KOFFI AICHA", "25 14"]) assert.ok(!res.text.includes(secret), secret);
  });

  test("résumé du mois : factures, offertes, annulées, encaissements, non rapprochés, trop-perçus", async () => {
    team(); const calls = data();
    const res = await get("/api/admin/exports/summary?month=2026-11");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body, {
      month: "2026-11",
      invoices: { count: 2, total: 10000, offered: 1, cancelled: 1 },
      received: { count: 2, total: 13500, unmatched: 1, overpaid: 500 },
    });
    assert.equal(calls.cancelFilter.status, "cancelled");
  });

  test("refus : mois invalide (400), fichier inconnu (404), Lecture seule et Modération (403)", async () => {
    team();
    const bad = await get("/api/admin/exports/invoices.csv?month=2026-13");
    assert.equal(bad.status, 400);
    assert.match(bad.body.message, /Mois invalide/);
    assert.equal((await get("/api/admin/exports/invoices.csv")).status, 400);
    assert.equal((await get("/api/admin/exports/clients.csv?month=2026-11")).status, 404);
    for (const who of ["viewer", "moderation"]) {
      const r = await get("/api/admin/exports/summary?month=2026-11", who);
      assert.equal(r.status, 403, who);
      assert.equal(r.body.code, "ROLE_FORBIDDEN");
    }
  });
});
