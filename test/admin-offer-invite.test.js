// Espace ISD : proposer des prestataires pour une offre (profils classés, invitation par l'équipe).
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const User = require("../models/User");
const Offer = require("../models/Offer");
const AdminLog = require("../models/AdminLog");
const Notification = require("../models/Notification");
const UserActivity = require("../models/UserActivity");
const matching = require("../services/matching");
const { tokenFor, buildApp } = require("./helpers");

const app = buildApp();
const ADMIN_ID = "64b0000000000000000000e1";
const VIEWER_ID = "64b0000000000000000000e4";
const FAMILY_ID = "64b0000000000000000000a1";
const OFFER_ID = "64b0000000000000000000b1";
const P = (n) => `64b0000000000000000001${String(n).padStart(2, "0")}`;
const TOKEN = { admin: tokenFor(ADMIN_ID, "family"), viewer: tokenFor(VIEWER_ID, "family"), family: tokenFor(FAMILY_ID, "family") };
const DAY = 86400000;

const q = (doc, calls = {}) => {
  const o = {};
  ["select", "sort", "skip", "limit", "populate"].forEach((m) => { o[m] = (arg) => { calls[m] = arg; return o; }; });
  o.lean = async () => doc;
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const team = () => mock.method(User, "findById", (id) => q(
  String(id) === ADMIN_ID ? { _id: id, isAdmin: true } : String(id) === VIEWER_ID ? { _id: id, isAdmin: true, adminRole: "viewer" }
    : String(id) === FAMILY_ID ? { _id: id, commune: "Cocody" } : null,
));
const offerDoc = (extra = {}) => ({
  _id: OFFER_ID, family: FAMILY_ID, serviceType: "nanny", duration: "long", city: "Abidjan", status: "open", targetProvider: null,
  applications: [], invitations: [], createdAt: new Date(Date.now() - 5 * DAY), saves: 0, async save() { this.saves += 1; }, ...extra,
});
const provider = (n, extra = {}) => ({ _id: P(n), firstName: "Prénom" + n, lastName: "Nom", role: "nanny", commune: "Yopougon", city: "Abidjan",
  isVerified: false, rating: 0, photo: "", photoStatus: "ok", phone: "+22507000000" + n, email: `p${n}@exemple.ci`, createdAt: new Date(), ...extra });
const get = (who = "admin") => request(app).get(`/api/admin/offers/${OFFER_ID}/suggestions`).set("Authorization", `Bearer ${TOKEN[who]}`);
const invite = (n, who = "admin") => request(app).post(`/api/admin/offers/${OFFER_ID}/invite/${P(n)}`).set("Authorization", `Bearer ${TOKEN[who]}`);

describe("Espace ISD : proposer des prestataires pour une offre", () => {
  afterEach(() => mock.restoreAll());

  test("profils : classés (commune de la famille, vérifiés, photo), déjà invités, plafond du jour ; ni coordonnées ni photo", async () => {
    team();
    mock.method(Offer, "findById", () => q(offerDoc({ invitations: [{ provider: P(2) }, { provider: P(3), by: "team" }] })));
    let filter;
    mock.method(User, "find", (f) => { filter = f; return q([
      provider(1),
      provider(2, { commune: "Cocody" }),
      provider(3, { isVerified: true, photo: "data:image/jpeg;base64,xx" }),
      provider(4, { commune: "Cocody", isVerified: true }),
    ]); });
    mock.method(UserActivity, "aggregate", async () => [{ _id: P(4), day: "2026-12-05" }]);
    mock.method(AdminLog, "find", () => q([1, 2, 3].map(() => ({ details: { providerId: P(1) } }))));
    const res = await get();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(filter.role, "nanny");
    assert.equal(filter.availability, "available");
    assert.deepEqual(res.body.providers.map((p) => p._id), [P(4), P(2), P(3), P(1)]);
    const [p4, p2, p3, p1] = res.body.providers;
    assert.equal(p4.name, "Prénom4 Nom");
    assert.equal(p4.lastActiveDay, "2026-12-05");
    assert.equal(p4.canInvite, true);
    assert.equal(p2.invitedBy, "family", "ancienne invitation sans « by » : la famille");
    assert.equal(p3.invitedBy, "team");
    assert.equal(p3.hasPhoto, true);
    assert.equal(p2.canInvite, false);
    assert.deepEqual([p1.dailyCapReached, p1.canInvite], [true, false]);
    assert.equal(res.body.invitesLeft, 8);
    for (const secret of ["+2250700", "@exemple.ci", "base64"]) assert.ok(!JSON.stringify(res.body).includes(secret), secret);
    assert.equal((await get("viewer")).status, 200, "Lecture seule : consultation permise");
  });

  test("inviter : invitation « équipe », notification neutre au prestataire, famille prévenue une fois par 24 h, journal", async () => {
    team();
    const doc = offerDoc();
    mock.method(Offer, "findById", () => q(doc));
    mock.method(User, "findOne", () => q({ _id: P(5) }));
    mock.method(AdminLog, "find", () => q([]));
    const logs = mock.method(AdminLog, "create", async (d) => d);
    const sent = mock.method(Notification, "exists", async () => null);
    const notes = mock.method(Notification, "create", async (d) => d);
    const res = await invite(5);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.invitesLeft, 9);
    assert.equal(doc.saves, 1);
    assert.deepEqual({ ...doc.invitations[0], at: undefined }, { provider: P(5), at: undefined, by: "team", byUser: ADMIN_ID });
    const [toProvider, toFamily] = notes.mock.calls.map((c) => c.arguments[0]);
    assert.equal(toProvider.userId, P(5));
    assert.equal(toProvider.title, "L'équipe ISD vous propose une offre");
    assert.deepEqual(toProvider.metadata, { offerId: OFFER_ID, kind: "offer_invite", by: "team" });
    assert.match(toProvider.message, /nounou à Abidjan/);
    assert.equal(toFamily.userId, FAMILY_ID);
    assert.equal(toFamily.metadata.kind, "offer_team_invites");
    assert.ok(!/Prénom|Nom/.test(toFamily.message), "aucun nom de prestataire");
    assert.deepEqual(logs.mock.calls[0].arguments[0].details, { offerId: OFFER_ID, providerId: P(5) });

    sent.mock.mockImplementation(async () => ({ _id: "n1" }));
    doc.invitations = [];
    assert.equal((await invite(6)).status, 201);
    assert.equal(notes.mock.callCount(), 3, "famille déjà prévenue dans les 24 h : seul le prestataire");
  });

  test("refus : 3 invitations de l'équipe en 24 h (429), 10 par offre partagées avec la famille, déjà candidat, profil non correspondant, offre fermée ou directe", async () => {
    team();
    const notes = mock.method(Notification, "create", async (d) => d);
    mock.method(Notification, "exists", async () => null);
    mock.method(AdminLog, "create", async (d) => d);
    const logs = mock.method(AdminLog, "find", () => q([1, 2, 3].map(() => ({ details: { providerId: P(7) } }))));
    let doc = offerDoc();
    mock.method(Offer, "findById", () => q(doc));
    const match = mock.method(User, "findOne", () => q({ _id: P(7) }));
    assert.equal((await invite(7)).status, 429);
    logs.mock.mockImplementation(() => q([]));
    doc = offerDoc({ invitations: Array.from({ length: matching.INVITES_MAX }, (_, i) => ({ provider: P(20 + i), by: i % 2 ? "team" : undefined })) });
    const full = await invite(7);
    assert.equal(full.status, 409);
    assert.match(full.body.message, /10 prestataires ont déjà été invités/);
    doc = offerDoc({ applications: [{ provider: P(7) }] });
    assert.equal((await invite(7)).status, 409);
    doc = offerDoc();
    match.mock.mockImplementation(() => q(null));
    assert.equal((await invite(7)).status, 404);
    for (const extra of [{ status: "closed" }, { targetProvider: P(9) }]) {
      doc = offerDoc(extra);
      assert.equal((await invite(7)).status, 409, JSON.stringify(extra));
      assert.equal((await get()).status, 409);
    }
    assert.equal(notes.mock.callCount(), 0);
  });

  test("rôles : Lecture seule 403 pour inviter, famille hors équipe 403 ; identifiants invalides 404", async () => {
    team();
    const r = await invite(5, "viewer");
    assert.equal(r.status, 403);
    assert.equal(r.body.code, "ROLE_FORBIDDEN");
    assert.equal((await invite(5, "family")).status, 403);
    assert.equal((await request(app).post(`/api/admin/offers/${OFFER_ID}/invite/abc`).set("Authorization", `Bearer ${TOKEN.admin}`)).status, 404);
    assert.equal((await request(app).get("/api/admin/offers/abc/suggestions").set("Authorization", `Bearer ${TOKEN.admin}`)).status, 404);
  });

  test("côté famille : les suggestions indiquent « invité par l'équipe ISD » (noms réduits à l'initiale)", async () => {
    team();
    mock.method(Offer, "findById", async () => offerDoc({ invitations: [{ provider: P(3), by: "team" }, { provider: P(2) }] }));
    mock.method(User, "find", () => q([provider(2), provider(3)]));
    const res = await request(app).get(`/api/offers/${OFFER_ID}/suggestions`).set("Authorization", `Bearer ${TOKEN.family}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const by = Object.fromEntries(res.body.providers.map((p) => [p._id, [p.invited, p.invitedBy]]));
    assert.deepEqual(by, { [P(2)]: [true, "family"], [P(3)]: [true, "team"] });
    assert.ok(!JSON.stringify(res.body).includes("Prénom3 Nom"), "nom complet jamais montré à la famille");
  });

  test("côté prestataire : « invitedMeBy » dit qui l'a invité, jamais la liste des autres invités", async () => {
    const offers = [
      offerDoc({ _id: "64b0000000000000000000b2", invitations: [{ provider: P(3), by: "team" }, { provider: P(4) }] }),
      offerDoc({ _id: "64b0000000000000000000b3", invitations: [{ provider: P(4) }] }),
      offerDoc({ _id: "64b0000000000000000000b4", invitations: [{ provider: P(3) }] }),
    ];
    mock.method(Offer, "find", () => ({ populate: () => ({ sort: async () => offers }) }));
    const res = await request(app).get("/api/offers/available").set("Authorization", `Bearer ${tokenFor(P(3), "nanny")}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.map((o) => [o.invitedMe, o.invitedMeBy]), [[true, "team"], [false, null], [true, "family"]]);
    assert.ok(!JSON.stringify(res.body).includes(P(4)), "les autres invités restent cachés");
  });

  test("offre de remplacement : le prestataire remplacé n'est jamais reproposé ni invitable", async () => {
    team();
    const FORMER = P(8);
    const doc = offerDoc({ replacementOf: "64b0000000000000000000b9" });
    mock.method(Offer, "findById", (id) => q(String(id) === OFFER_ID ? doc : { _id: id, acceptedProvider: FORMER }));
    let filter;
    mock.method(User, "find", (f) => { filter = f; return q([provider(1)]); });
    mock.method(UserActivity, "aggregate", async () => []);
    mock.method(AdminLog, "find", () => q([]));
    const res = await get();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(filter._id.$nin.includes(FORMER), "exclu du classement");
    const notes = mock.method(Notification, "create", async (d) => d);
    const match = mock.method(User, "findOne", () => q({ _id: FORMER }));
    const r = await invite(8);
    assert.equal(r.status, 404);
    assert.equal(match.mock.callCount(), 0);
    assert.equal(notes.mock.callCount(), 0);
    assert.equal(doc.saves, 0);
  });
});
