// Espace ISD : retirer une offre (modération) et la remettre en ligne ; ce que voit la famille.
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const User = require("../models/User");
const Offer = require("../models/Offer");
const Invoice = require("../models/Invoice");
const AdminLog = require("../models/AdminLog");
const Notification = require("../models/Notification");
const chat = require("../services/chat");
const { ChatSession, ChatMessage } = require("../models/Chat");
const { tokenFor, buildApp } = require("./helpers");

const app = buildApp();
const ADMIN_ID = "64b0000000000000000000e1";
const FINANCE_ID = "64b0000000000000000000e2";
const VIEWER_ID = "64b0000000000000000000e4";
const FAMILY_ID = "64b0000000000000000000a1";
const NANNY_ID = "64b0000000000000000000c1";
const TUTOR_ID = "64b0000000000000000000c2";
const OFFER_ID = "64b0000000000000000000b1";
const ROLES = { [ADMIN_ID]: undefined, [FINANCE_ID]: "finance", [VIEWER_ID]: "viewer" };
const NOTE = "Numéro WhatsApp caché dans la description, 3e signalement.";

const q = (doc) => {
  const o = {};
  ["select", "sort", "skip", "limit", "populate"].forEach((m) => { o[m] = () => o; });
  o.lean = async () => doc;
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const team = () => mock.method(User, "findById", (id) => q(String(id) in ROLES ? { _id: id, isAdmin: true, adminRole: ROLES[String(id)] } : null));
const post = (path, body, who = ADMIN_ID) => request(app).post(`/api/admin/offers/${OFFER_ID}/${path}`).set("Authorization", `Bearer ${tokenFor(who, "family")}`).send(body);
const offerDoc = (extra = {}) => {
  const doc = {
    _id: OFFER_ID, family: FAMILY_ID, status: "open", acceptedProvider: null, saves: 0,
    applications: [
      { provider: NANNY_ID, status: "pending", stage: "discussion" },
      { provider: TUTOR_ID, status: "pending", stage: "applied" },
    ],
    ...extra,
  };
  doc.save = async () => { doc.saves += 1; return doc; };
  return doc;
};

describe("Espace ISD : retirer une offre", () => {
  afterEach(() => mock.restoreAll());

  test("retrait : offre fermée, candidatures refusées, discussion fermée, famille prévenue du motif (jamais de la note), journal", async () => {
    team();
    const doc = offerDoc();
    mock.method(Offer, "findById", () => doc);
    mock.method(Invoice, "exists", async () => null);
    mock.method(chat, "findSession", async (offerId, provider) => (String(provider) === NANNY_ID ? { _id: "s1", status: "discussion" } : null));
    const closes = mock.method(chat, "closeSession", async () => null);
    const notes = mock.method(Notification, "create", async (d) => d);
    const logs = mock.method(AdminLog, "create", async (d) => d);
    const res = await post("remove", { reason: "contact", note: NOTE });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(doc.status, "closed");
    assert.deepEqual([doc.moderation.reason, doc.moderation.note, String(doc.moderation.removedBy)], ["contact", NOTE, ADMIN_ID]);
    assert.deepEqual(doc.applications.map((a) => [a.status, a.closedReason]), [["rejected", "offer_removed"], ["rejected", "offer_removed"]]);
    assert.equal(closes.mock.callCount(), 1, "seule la candidature en discussion a une discussion");
    const closeOpts = closes.mock.calls[0].arguments[2];
    assert.deepEqual([closeOpts.reason, closeOpts.by], ["offer_removed", "system"]);
    const sent = notes.mock.calls.map((c) => c.arguments[0]);
    const toFamily = sent.find((n) => String(n.userId) === FAMILY_ID);
    assert.match(toFamily.message, /Coordonnées ou tentative de contourner ISD/);
    assert.equal(toFamily.metadata.kind, "offer_removed");
    assert.deepEqual(sent.filter((n) => String(n.userId) !== FAMILY_ID).map((n) => n.message), ["L'équipe ISD a retiré cette offre.", "L'équipe ISD a retiré cette offre."]);
    assert.ok(!JSON.stringify(sent).includes("WhatsApp"), "la note interne n'est jamais envoyée");
    assert.deepEqual(logs.mock.calls[0].arguments[0].details, { offerId: OFFER_ID, userId: FAMILY_ID, reason: "contact", note: NOTE });
  });

  test("refus : motif manquant ou inconnu, note trop longue (400) ; accord, facture, déjà fermée ou retirée (409) ; rien n'est changé", async () => {
    team();
    for (const body of [{}, { reason: "nope" }, { reason: "fraud", note: "x".repeat(301) }]) assert.equal((await post("remove", body)).status, 400, JSON.stringify(body));
    for (const [extra, invoice] of [
      [{ acceptedProvider: NANNY_ID }, null],
      [{ applications: [{ provider: NANNY_ID, status: "accepted", stage: "accepted" }] }, null],
      [{}, { _id: "i1" }],
      [{ status: "closed" }, null],
      [{ moderation: { removedAt: new Date(), reason: "fraud" } }, null],
    ]) {
      mock.restoreAll(); team();
      const doc = offerDoc(extra);
      mock.method(Offer, "findById", () => doc);
      mock.method(Invoice, "exists", async () => invoice);
      const notes = mock.method(Notification, "create", async (d) => d);
      const r = await post("remove", { reason: "fraud" });
      assert.equal(r.status, 409, JSON.stringify(extra));
      assert.equal(doc.saves, 0);
      assert.equal(notes.mock.callCount(), 0);
    }
  });

  test("remise en ligne : offre rouverte, famille prévenue, journal ; pas retirée (409)", async () => {
    team();
    let update;
    const upd = mock.method(Offer, "findOneAndUpdate", (f, u) => { update = { f, u }; return q({ family: FAMILY_ID }); });
    const notes = mock.method(Notification, "create", async (d) => d);
    const logs = mock.method(AdminLog, "create", async (d) => d);
    const r = await post("restore", {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(update.f["moderation.removedAt"], { $ne: null });
    assert.equal(update.u.$set.status, "open");
    assert.equal(notes.mock.calls[0].arguments[0].metadata.kind, "offer_restored");
    assert.equal(logs.mock.calls[0].arguments[0].action, "offer_restored");
    upd.mock.mockImplementation(() => q(null));
    assert.equal((await post("restore", {})).status, 409);
  });

  test("rôles : Administrateur et Modération seulement (403 pour Finances et Lecture seule)", async () => {
    team();
    for (const who of [FINANCE_ID, VIEWER_ID]) {
      for (const path of ["remove", "restore"]) {
        const r = await post(path, { reason: "fraud" }, who);
        assert.deepEqual([r.status, r.body.code], [403, "ROLE_FORBIDDEN"], `${who} ${path}`);
      }
    }
  });

  test("vue « retirées » : motif, auteur, note interne ; sans le texte de l'offre", async () => {
    team();
    mock.method(Offer, "countDocuments", async () => 1);
    const { ChatSession } = require("../models/Chat");
    mock.method(ChatSession, "countDocuments", async () => 0);
    mock.method(Offer, "find", () => q([{ _id: OFFER_ID, family: FAMILY_ID, serviceType: "nanny", city: "Abidjan", createdAt: new Date(), description: "Garde de deux enfants",
      moderation: { removedAt: new Date(), removedBy: ADMIN_ID, reason: "fraud", note: NOTE } }]));
    mock.method(User, "find", (f) => q(f._id?.$in?.map(String).includes(ADMIN_ID) && !f._id.$in.map(String).includes(FAMILY_ID)
      ? [{ _id: ADMIN_ID, firstName: "Équipe", lastName: "ISD" }] : [{ _id: FAMILY_ID, firstName: "Awa", lastName: "Koné", role: "family" }]));
    const r = await request(app).get("/api/admin/offers?view=removed").set("Authorization", `Bearer ${tokenFor(VIEWER_ID, "family")}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const [it] = r.body.items;
    assert.deepEqual([it.removal.reasonLabel, it.removal.note, it.removal.by], ["Offre frauduleuse ou trompeuse", NOTE, "Équipe ISD"]);
    assert.ok(!JSON.stringify(r.body).includes("Garde de deux enfants"));
    assert.equal(r.body.counts.removed, 1);
  });
});

describe("Famille : offre retirée par l'équipe", () => {
  afterEach(() => mock.restoreAll());
  const FAMILY = () => request(app).get("/api/offers/my").set("Authorization", `Bearer ${tokenFor(FAMILY_ID, "family")}`);

  test("motif visible, jamais la note ni l'auteur ; suppression refusée (409) ; modification refusée", async () => {
    const removed = { _id: OFFER_ID, family: FAMILY_ID, status: "closed", applications: [], moderation: { removedAt: new Date(), removedBy: ADMIN_ID, reason: "duplicate", note: NOTE } };
    mock.method(Offer, "find", () => ({ populate: () => ({ sort: async () => [removed] }) }));
    const r = await FAMILY();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(Object.keys(r.body[0].moderation).sort(), ["reason", "reasonLabel", "removedAt"]);
    assert.equal(r.body[0].moderation.reasonLabel, "Doublon d'une autre offre");
    assert.ok(!JSON.stringify(r.body).includes(ADMIN_ID));
    mock.method(Offer, "findById", async () => removed);
    const del = await request(app).delete(`/api/offers/${OFFER_ID}`).set("Authorization", `Bearer ${tokenFor(FAMILY_ID, "family")}`);
    assert.deepEqual([del.status, del.body.code], [409, "offer_removed"]);
    const put = await request(app).put(`/api/offers/${OFFER_ID}`).set("Authorization", `Bearer ${tokenFor(FAMILY_ID, "family")}`).send({ description: "Nouvelle description de l'offre" });
    assert.equal(put.status, 400);
  });
});

describe("Discussion d'une offre retirée puis remise en ligne", () => {
  afterEach(() => mock.restoreAll());

  test("la discussion fermée par le retrait reprend (message du système) ; une discussion fermée pour une autre raison reste fermée", async () => {
    const session = { _id: "s1", offerId: OFFER_ID, familyId: FAMILY_ID, providerId: TUTOR_ID, status: "closed", closedReason: "offer_removed", closedBy: "system", saves: 0 };
    session.save = async () => { session.saves += 1; };
    mock.method(ChatSession, "findOne", async () => session);
    const msgs = mock.method(ChatMessage, "create", async (d) => d);
    const s = await chat.openSession({ _id: OFFER_ID, family: FAMILY_ID }, TUTOR_ID, { sessionId: "s2" });
    assert.equal(s, session);
    assert.deepEqual([session.status, session.closedReason, session.closedBy, session.saves], ["discussion", null, null, 1]);
    assert.match(msgs.mock.calls[0].arguments[0].message, /de nouveau en ligne/);

    const other = { ...session, status: "closed", closedReason: "contact_sharing", saves: 0 };
    mock.method(ChatSession, "findOne", async () => other);
    const kept = await chat.openSession({ _id: OFFER_ID, family: FAMILY_ID }, TUTOR_ID);
    assert.equal(kept.status, "closed");
    assert.equal(msgs.mock.callCount(), 1);
  });
});
