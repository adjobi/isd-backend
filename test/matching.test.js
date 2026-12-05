const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const Offer = require("../models/Offer");
const User = require("../models/User");
const Notification = require("../models/Notification");
const { ChatSession } = require("../models/Chat");
const Invoice = require("../models/Invoice");
const Contract = require("../models/Contract");
const matching = require("../services/matching");
const sanctions = require("../services/sanctions");
const { tokenFor, buildApp } = require("./helpers");

const app = buildApp();
const FAMILY_ID = "64b0000000000000000000a1";
const OTHER_FAMILY_ID = "64b0000000000000000000a2";
const OFFER_ID = "64b0000000000000000000b1";
const P = (n) => `64b00000000000000000${String(n).padStart(4, "0")}`;
const FAMILY = tokenFor(FAMILY_ID, "family");
const OTHER_FAMILY = tokenFor(OTHER_FAMILY_ID, "family");
const NANNY = tokenFor(P(1), "nanny");
const HOUR = 3600 * 1000;

const q = (doc) => {
  const o = { select: () => o, sort: () => o, skip: () => o, limit: () => o, populate: () => o, lean: async () => doc };
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const as = (method, url, token, body) => {
  const r = request(app)[method](url).set("Authorization", `Bearer ${token}`);
  return body ? r.send(body) : r;
};
const offerDoc = (extra = {}) => ({
  _id: OFFER_ID, family: FAMILY_ID, serviceType: "nanny", duration: "long", city: "Abidjan", status: "open",
  description: "Garde de Koffi, 3 ans, rue des Jardins", targetProvider: null, applications: [], invitations: [], createdAt: new Date(),
  saves: 0, async save() { this.saves += 1; }, ...extra,
});
const provider = (n, extra = {}) => ({
  _id: P(n), firstName: `Prénom${n}`, lastName: "Kouassi", role: "nanny", city: "Abidjan", commune: "Yopougon",
  rating: 0, isVerified: false, availability: "available", createdAt: new Date(2026, 0, n), ...extra,
});

afterEach(() => mock.restoreAll());

// ================================
// CORRESPONDANCE ET CLASSEMENT
// ================================
describe("Correspondance offre / prestataires", () => {
  test("filtre : métier, ville exacte (échappée), disponibles, comptes en règle, sans famille ni candidats", () => {
    const f = matching.matchFilter(offerDoc({ city: "Grand-Bassam (Mondoukou)", applications: [{ provider: P(7) }] }));
    assert.equal(f.role, "nanny");
    assert.equal(f.availability, "available");
    assert.equal(f.bannedAt, null);
    assert.deepEqual(f.banPending, { $ne: true });
    assert.ok(new RegExp(f.city.$regex, "i").test(" grand-bassam (mondoukou) "));
    assert.ok(!new RegExp(f.city.$regex, "i").test("Grand-Bassam"));
    assert.deepEqual(f._id.$nin, [FAMILY_ID, P(7)]);
    assert.equal(f.subjects, undefined);
    const t = matching.matchFilter(offerDoc({ serviceType: "tutor", subjects: ["Maths", "Anglais"] }));
    assert.deepEqual(t.subjects, { $in: ["Maths", "Anglais"] });
  });

  test("classement : même commune, puis identité vérifiée, puis note", () => {
    const offer = offerDoc();
    const list = [provider(1, { rating: 5 }), provider(2, { isVerified: true }), provider(3, { commune: "Cocody" })];
    assert.deepEqual(matching.rank(list, offer, "Cocody").map((p) => p._id), [P(3), P(1), P(2)]);
    assert.deepEqual(matching.rank(list, offer, "Marcory").map((p) => p._id), [P(1), P(2), P(3)]);
  });
});

// ================================
// ANNONCE À LA PUBLICATION
// ================================
describe("Annonce d'une offre publique", () => {
  test("20 prestataires au plus, 5 annonces par jour et par prestataire, sans nom ni description", async () => {
    const list = Array.from({ length: 30 }, (_, i) => provider(i + 1));
    mock.method(User, "find", () => q(list));
    mock.method(User, "findById", () => q({ commune: "Cocody" }));
    // P(1) a déjà reçu 5 annonces aujourd'hui.
    mock.method(Notification, "find", () => q(Array.from({ length: 5 }, () => ({ userId: P(1) }))));
    const inserted = mock.method(Notification, "insertMany", async (docs) => docs);
    const n = await matching.announce(offerDoc());
    assert.equal(n, 20);
    const docs = inserted.mock.calls[0].arguments[0];
    assert.equal(docs.length, 20);
    assert.ok(!docs.some((d) => d.userId === P(1)));
    for (const d of docs) {
      assert.equal(d.metadata.kind, "offer_match");
      assert.equal(d.metadata.offerId, OFFER_ID);
      assert.doesNotMatch(d.message, /Koffi|Jardins/);
      assert.match(d.message, /Abidjan/);
    }
  });

  test("offre directe ou fermée : aucune annonce", async () => {
    const find = mock.method(User, "find", () => q([provider(1)]));
    assert.equal(await matching.announce(offerDoc({ targetProvider: P(1) })), 0);
    assert.equal(await matching.announce(offerDoc({ status: "closed" })), 0);
    assert.equal(find.mock.callCount(), 0);
  });

  test("POST /api/offers publique : annonce lancée ; proposition directe : non", async () => {
    mock.method(sanctions, "moderate", async () => null);
    mock.method(Offer, "create", async (d) => offerDoc(d));
    const announce = mock.method(matching, "announce", async () => 3);
    const res = await as("post", "/api/offers", FAMILY, { serviceType: "nanny", description: "Garde de deux enfants le soir en semaine", duration: "long", city: "Abidjan" });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(announce.mock.callCount(), 1);
  });
});

// ================================
// SUGGESTIONS ET INVITATIONS
// ================================
describe("GET /api/offers/:id/suggestions", () => {
  test("famille propriétaire : 5 profils, nom à l'initiale, champs publics seulement, invités signalés", async () => {
    mock.method(Offer, "findById", async () => offerDoc({ invitations: [{ provider: P(2), at: new Date() }] }));
    let selected = "";
    mock.method(User, "find", () => { const o = q(Array.from({ length: 8 }, (_, i) => provider(i + 1, i === 1 ? { isVerified: true } : {}))); o.select = (s) => { selected = s; return o; }; return o; });
    mock.method(User, "findById", () => q({ commune: "Yopougon" }));
    const res = await as("get", `/api/offers/${OFFER_ID}/suggestions`, FAMILY);
    assert.equal(res.status, 200);
    assert.equal(res.body.providers.length, 5);
    assert.equal(res.body.invitesLeft, matching.INVITES_MAX - 1);
    assert.equal(res.body.providers[0].lastName, "K.");
    assert.equal(res.body.providers.find((p) => p._id === P(2))?.invited, true);
    assert.doesNotMatch(selected, /phone|email|password/);
  });

  test("autre famille : 404 ; prestataire : 403", async () => {
    mock.method(Offer, "findById", async () => offerDoc());
    assert.equal((await as("get", `/api/offers/${OFFER_ID}/suggestions`, OTHER_FAMILY)).status, 404);
    assert.equal((await as("get", `/api/offers/${OFFER_ID}/suggestions`, NANNY)).status, 403);
  });

  test("offre directe : aucune suggestion", async () => {
    const find = mock.method(User, "find", () => q([]));
    mock.method(Offer, "findById", async () => offerDoc({ targetProvider: P(1) }));
    const res = await as("get", `/api/offers/${OFFER_ID}/suggestions`, FAMILY);
    assert.deepEqual(res.body, { providers: [], invitesLeft: 0 });
    assert.equal(find.mock.callCount(), 0);
  });
});

describe("POST /api/offers/:id/invitations/:providerId", () => {
  const url = (n) => `/api/offers/${OFFER_ID}/invitations/${P(n)}`;
  const base = () => {
    mock.method(sanctions, "getStatus", async () => null);
    return mock.method(Notification, "create", async (d) => d);
  };

  test("invitation : enregistrée, notification sans nom de la famille", async () => {
    const notif = base();
    const offer = offerDoc();
    mock.method(Offer, "findById", async () => offer);
    mock.method(User, "findOne", () => q({ _id: P(3) }));
    const res = await as("post", url(3), FAMILY);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(offer.saves, 1);
    assert.equal(offer.invitations[0].provider, P(3));
    const n = notif.mock.calls[0].arguments[0];
    assert.equal(n.userId, P(3));
    assert.equal(n.metadata.kind, "offer_invite");
    assert.doesNotMatch(n.message, /Koffi|Jardins/);
  });

  test("refus : déjà invité, plafond atteint, déjà candidat, profil qui ne correspond pas", async () => {
    base();
    mock.method(User, "findOne", () => q(null));
    const cases = [
      [offerDoc({ invitations: [{ provider: P(3) }] }), 409],
      [offerDoc({ invitations: Array.from({ length: matching.INVITES_MAX }, (_, i) => ({ provider: P(100 + i) })) }), 409],
      [offerDoc({ applications: [{ provider: P(3) }] }), 409],
      [offerDoc(), 404],
      [offerDoc({ status: "closed" }), 409],
    ];
    for (const [offer, status] of cases) {
      mock.method(Offer, "findById", async () => offer);
      const res = await as("post", url(3), FAMILY);
      assert.equal(res.status, status, res.body.message);
      assert.equal(offer.saves, 0);
    }
  });

  test("autre famille : 404, rien n'est envoyé", async () => {
    const notif = base();
    mock.method(Offer, "findById", async () => offerDoc());
    assert.equal((await as("post", url(3), OTHER_FAMILY)).status, 404);
    assert.equal(notif.mock.callCount(), 0);
  });
});

// ================================
// RELANCE : ACTION « À FAIRE »
// ================================
describe("Action « offre sans candidature »", () => {
  const actions = async (offer) => {
    mock.method(Offer, "find", (filter) => q(filter._id ? [] : [offer]));
    mock.method(ChatSession, "find", () => q([]));
    mock.method(Invoice, "find", () => q([]));
    mock.method(Contract, "find", () => q([]));
    mock.method(User, "find", () => q([]));
    const res = await as("get", "/api/actions", FAMILY);
    assert.equal(res.status, 200);
    return res.body.actions.filter((a) => a.kind === "offer_boost");
  };

  test("offre publique sans candidature depuis 48 h : action proposée vers le détail de l'offre", async () => {
    const [a] = await actions(offerDoc({ createdAt: new Date(Date.now() - 50 * HOUR) }));
    assert.equal(a.route, "OfferDetail");
    assert.equal(a.params.offerId, OFFER_ID);
  });

  test("trop récente, avec candidature, proposition directe ou trop ancienne : pas d'action", async () => {
    assert.equal((await actions(offerDoc({ createdAt: new Date(Date.now() - 10 * HOUR) }))).length, 0);
    mock.restoreAll();
    assert.equal((await actions(offerDoc({ createdAt: new Date(Date.now() - 50 * HOUR), applications: [{ provider: P(1), stage: "applied", status: "pending" }] }))).length, 0);
    mock.restoreAll();
    assert.equal((await actions(offerDoc({ createdAt: new Date(Date.now() - 50 * HOUR), targetProvider: P(1) }))).length, 0);
    mock.restoreAll();
    assert.equal((await actions(offerDoc({ createdAt: new Date(Date.now() - 31 * 24 * HOUR) }))).length, 0);
  });
});
