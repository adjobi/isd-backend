// Espace ISD : offres et discussions en attente (vues, aucune coordonnée, relance par l'équipe).
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const User = require("../models/User");
const Offer = require("../models/Offer");
const AdminLog = require("../models/AdminLog");
const Notification = require("../models/Notification");
const { ChatSession, ChatMessage } = require("../models/Chat");
const { tokenFor, buildApp } = require("./helpers");

const app = buildApp();
const ADMIN_ID = "64b0000000000000000000e1";
const VIEWER_ID = "64b0000000000000000000e4";
const FAMILY_ID = "64b0000000000000000000a1";
const NANNY_ID = "64b0000000000000000000c1";
const OFFER_ID = "64b0000000000000000000b1";
const SESSION_ID = "64b00000000000000000c0c0";
const ADMIN = tokenFor(ADMIN_ID, "family");
const VIEWER = tokenFor(VIEWER_ID, "family");
const FAMILY = tokenFor(FAMILY_ID, "family");
const DAY = 86400000;
const ago = (d) => new Date(Date.now() - d * DAY);

const q = (doc, calls = {}) => {
  const o = {};
  ["select", "sort", "skip", "limit", "populate"].forEach((m) => { o[m] = (arg) => { calls[m] = arg; return o; }; });
  o.lean = async () => doc;
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const team = () => mock.method(User, "findById", (id) => q(
  String(id) === ADMIN_ID ? { _id: id, isAdmin: true } : String(id) === VIEWER_ID ? { _id: id, isAdmin: true, adminRole: "viewer" } : { _id: id, isAdmin: false },
));
// Comptes complets : la liste ne doit renvoyer que le nom et le rôle.
const parties = () => mock.method(User, "find", () => q([
  { _id: FAMILY_ID, firstName: "Mariam", lastName: "Traoré", role: "family", phone: "+2250701222500", email: "mariam@exemple.ci" },
  { _id: NANNY_ID, firstName: "Grâce", lastName: "N'Guessan", role: "nanny", phone: "+2250502663059", email: "grace@exemple.ci" },
]));
const counts = () => {
  mock.method(Offer, "countDocuments", async (f) => (f.applications ? 2 : 1));
  mock.method(ChatSession, "countDocuments", async () => 3);
};
const noLogs = () => mock.method(AdminLog, "find", () => q([]));
const offer = (extra = {}) => ({
  _id: OFFER_ID, family: FAMILY_ID, serviceType: "nanny", duration: "long", city: "Cocody", status: "open", targetProvider: null,
  description: "Garde de deux enfants", price: 70000, createdAt: ago(6), applications: [], invitations: [], ...extra,
});
const applied = (days, extra = {}) => ({ provider: NANNY_ID, status: "pending", stage: "applied", appliedAt: ago(days), ...extra });
const get = (url, token = ADMIN) => request(app).get(url).set("Authorization", `Bearer ${token}`);
const remind = (body, token = ADMIN) => request(app).post(`/api/admin/offers/${OFFER_ID}/remind`).set("Authorization", `Bearer ${token}`).send(body);
const noContact = (body) => {
  const text = JSON.stringify(body);
  assert.ok(!text.includes("0701222500") && !text.includes("@exemple.ci") && !text.includes("0502663059"), "aucune coordonnée");
  assert.ok(!text.includes("Garde de deux enfants"), "pas la description de l'offre");
};

describe("Espace ISD : offres en attente", () => {
  afterEach(() => mock.restoreAll());

  test("réservé à l'équipe (403)", async () => {
    team();
    assert.equal((await get("/api/admin/offers", FAMILY)).status, 403);
  });

  test("sans réponse (par défaut) : candidatures reçues depuis plus de 3 jours, anciennes d'abord, sans coordonnée", async () => {
    team(); parties(); counts(); noLogs();
    let filter; const calls = {};
    const doc = offer({ applications: [applied(5), applied(1, { provider: "64b0000000000000000000c2" }), applied(8, { stage: "discussion" })] });
    mock.method(Offer, "find", (f) => { filter = f; return q([doc], calls); });
    const res = await get("/api/admin/offers");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.view, "unanswered");
    assert.deepEqual(res.body.counts, { nocandidate: 1, unanswered: 2, stalled: 3, removed: 1 });
    assert.equal(filter.status, "open");
    assert.equal(filter.applications.$elemMatch.stage, "applied");
    assert.ok(Date.now() - filter.applications.$elemMatch.appliedAt.$lt.getTime() >= 3 * DAY - 1000);
    assert.deepEqual(calls.sort, { createdAt: 1 });
    const it = res.body.items[0];
    assert.equal(it.waiting.count, 1, "seule la candidature de plus de 3 jours compte");
    assert.equal(it.canRemind.family, true);
    assert.equal(it.waiting.oldestDays, 5);
    assert.equal(it.family.name, "Mariam Traoré");
    assert.equal(it.city, "Cocody");
    assert.equal(res.body.hasMore, false);
    noContact(res.body);
  });

  test("sans candidat : offres publiques ouvertes, sans candidature, de plus de 3 jours ; dernière relance de l'équipe", async () => {
    team(); parties(); counts();
    const at = ago(1);
    mock.method(AdminLog, "find", () => q([{ details: { offerId: OFFER_ID, userId: FAMILY_ID }, createdAt: at }]));
    let filter;
    mock.method(Offer, "find", (f) => { filter = f; return q([offer({ invitations: [{ provider: NANNY_ID }] })]); });
    const res = await get("/api/admin/offers?view=nocandidate");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(filter.targetProvider, null);
    assert.deepEqual(filter["applications.0"], { $exists: false });
    assert.equal(res.body.items[0].invited, 1);
    assert.equal(res.body.items[0].waiting, null);
    assert.equal(new Date(res.body.items[0].reminded.family).getTime(), at.getTime());
    assert.equal(res.body.items[0].canRemind.family, false, "relancée il y a moins de 72 h");
    noContact(res.body);
  });

  test("discussions arrêtées : avant la date de début, sans message depuis 5 à 60 jours ; étape et qui doit agir", async () => {
    team(); parties(); counts(); noLogs();
    let filter;
    const since = ago(9);
    mock.method(ChatSession, "find", (f) => { filter = f; return q([{ _id: SESSION_ID, offerId: OFFER_ID, familyId: FAMILY_ID, providerId: NANNY_ID, status: "discussion", startDate: null, isPaid: false, lastMessageAt: since, createdAt: ago(12) }]); });
    mock.method(Offer, "find", () => q([offer({ applications: [applied(12, { stage: "salary", proposedPrice: 65000, lastOfferBy: "family", history: [{ by: "family", amount: 65000, at: ago(9) }], missionAgreed: { family: ago(10), provider: ago(10) } })] })]));
    const res = await get("/api/admin/offers?view=stalled");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(filter.status, { $in: ["discussion", "active"] });
    assert.equal(filter.startDate, null);
    assert.equal(filter.isPaid, false);
    const it = res.body.items[0];
    assert.equal(it.step, "salary_reply");
    assert.equal(it.actor, "provider");
    assert.equal(it.inactiveDays, 9);
    assert.equal(it.provider.name, "Grâce N'Guessan");
    assert.ok(!JSON.stringify(res.body).includes("65000"), "pas de montant");
    noContact(res.body);
  });

  test("relance de la famille (sans candidature) : notification au texte fixe, journal ; pas deux fois en 72 h", async () => {
    team();
    mock.method(Offer, "findById", () => q(offer()));
    const recent = mock.method(AdminLog, "findOne", () => q(null));
    const logs = mock.method(AdminLog, "create", async (d) => d);
    const notifs = mock.method(Notification, "create", async (d) => d);
    const res = await remind({ to: "family" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(notifs.mock.callCount(), 1);
    const n = notifs.mock.calls[0].arguments[0];
    assert.equal(String(n.userId), FAMILY_ID);
    assert.match(n.message, /pas encore reçu de candidature/);
    assert.ok(!/FCFA|\d{4}/.test(n.message), "aucun montant");
    const log = logs.mock.calls[0].arguments[0];
    assert.equal(log.action, "offer_reminded");
    assert.deepEqual({ offerId: log.details.offerId, userId: log.details.userId, kind: log.details.kind }, { offerId: OFFER_ID, userId: FAMILY_ID, kind: "nocandidate" });
    const gap = recent.mock.calls[0].arguments[0];
    assert.ok(Date.now() - gap.createdAt.$gt.getTime() >= 72 * 3600 * 1000 - 1000);

    recent.mock.mockImplementation(() => q({ createdAt: new Date() }));
    const again = await remind({ to: "family" });
    assert.equal(again.status, 429);
    assert.equal(notifs.mock.callCount(), 1);
  });

  test("relance d'une discussion arrêtée : message ISD visible de la seule personne relancée, et notification", async () => {
    team();
    mock.method(Offer, "findById", () => q(offer({ applications: [applied(12, { stage: "discussion", missionAgreed: { family: ago(8), provider: null } })] })));
    mock.method(ChatSession, "findOne", async () => ({ _id: SESSION_ID, offerId: OFFER_ID, familyId: FAMILY_ID, providerId: NANNY_ID, status: "discussion", startDate: null, isPaid: false }));
    mock.method(AdminLog, "findOne", () => q(null));
    mock.method(AdminLog, "create", async (d) => d);
    const msgs = mock.method(ChatMessage, "create", async (d) => ({ _id: "m1", ...d }));
    const notifs = mock.method(Notification, "create", async (d) => d);
    const res = await remind({ to: "provider", providerId: NANNY_ID });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const m = msgs.mock.calls[0].arguments[0];
    assert.equal(m.visibleTo, "provider");
    assert.equal(m.meta.kind, "team_reminder");
    assert.match(m.message, /^Message de l'équipe ISD : /);
    assert.match(m.message, /Je suis d'accord sur la mission/);
    assert.equal(String(notifs.mock.calls[0].arguments[0].userId), NANNY_ID);
  });

  test("relance refusée : offre fermée (409), discussion payée (409), destinataire invalide (400), lecture seule (403)", async () => {
    team();
    mock.method(Offer, "findById", () => q(offer({ status: "closed" })));
    assert.equal((await remind({ to: "family" })).status, 409);
    mock.method(ChatSession, "findOne", async () => ({ _id: SESSION_ID, status: "paid", startDate: new Date(), isPaid: true }));
    assert.equal((await remind({ to: "family", providerId: NANNY_ID })).status, 409);
    assert.equal((await remind({ to: "voisin" })).status, 400);
    assert.equal((await remind({ to: "provider" })).status, 400);
    const viewer = await remind({ to: "family" }, VIEWER);
    assert.equal(viewer.status, 403);
    assert.equal(viewer.body.code, "ROLE_FORBIDDEN");
  });

  test("offre ouverte sans candidature en attente de la famille : rien à relancer (409)", async () => {
    team();
    mock.method(Offer, "findById", () => q(offer({ applications: [applied(4, { stage: "discussion" })] })));
    assert.equal((await remind({ to: "family" })).status, 409);
  });
});
