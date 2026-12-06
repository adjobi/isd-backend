// Espace ISD : recherche d'une personne et fiche (accès équipe, critères, données jamais renvoyées, journal).
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const User = require("../models/User");
const Offer = require("../models/Offer");
const Contract = require("../models/Contract");
const Invoice = require("../models/Invoice");
const Report = require("../models/Report");
const SupportRequest = require("../models/SupportRequest");
const MissionReview = require("../models/MissionReview");
const IdentityCheck = require("../models/IdentityCheck");
const AdminLog = require("../models/AdminLog");
const UserActivity = require("../models/UserActivity");
const TeamNote = require("../models/TeamNote");
const { tokenFor, buildApp } = require("./helpers");

const app = buildApp();
const ADMIN_ID = "64b0000000000000000000e1";
const FAMILY_ID = "64b0000000000000000000a1";
const NANNY_ID = "64b0000000000000000000c1";
const ADMIN = tokenFor(ADMIN_ID, "family");
const FAMILY = tokenFor(FAMILY_ID, "family");

const q = (doc) => {
  const o = { select: () => o, sort: () => o, skip: () => o, limit: () => o, populate: () => o, lean: async () => doc };
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const as = (method, url, token) => request(app)[method](url).set("Authorization", `Bearer ${token}`);
// Compte complet, secrets compris : la fiche ne doit jamais les renvoyer.
const NANNY = {
  _id: NANNY_ID, role: "nanny", firstName: "Grâce", lastName: "N'Guessan", email: "grace@exemple.ci", phone: "+2250502663059",
  password: "$2b$10$hash", twoFactor: { secret: "chiffré", recoveryCodes: ["a"] }, fraudLog: [{ excerpt: "07 08" }], identityHashes: ["h"],
  trustContacts: [{ firstName: "Paul", phone: "+2250708000000" }, { firstName: "Rose", phone: "+2250709000000" }],
  photo: "data:image/png;base64,AAAA", pushToken: "ExponentPushToken[x]", rating: 4.5, reviewCount: 2, createdAt: new Date("2026-11-01"),
};
const users = (profile = NANNY) => mock.method(User, "findById", (id) => q(String(id) === ADMIN_ID ? { _id: id, isAdmin: true } : String(id) === String(profile?._id) ? profile : String(id) === FAMILY_ID ? { _id: id, isAdmin: false } : null));

describe("Espace ISD : recherche et fiche", () => {
  afterEach(() => mock.restoreAll());

  test("réservé à l'équipe (403)", async () => {
    users();
    assert.equal((await as("get", "/api/admin/users/search?q=grace", FAMILY)).status, 403);
    assert.equal((await as("get", `/api/admin/users/${NANNY_ID}`, FAMILY)).status, 403);
  });

  test("recherche : au moins 2 caractères", async () => {
    users();
    const r = await as("get", "/api/admin/users/search?q=a", ADMIN);
    assert.equal(r.status, 400);
    assert.ok(r.body.errors.q);
  });

  test("recherche par nom sans accents, téléphone en tout format, email, référence de facture", async () => {
    users();
    let filter;
    mock.method(User, "find", (f) => { filter = f; return q([{ ...NANNY, banPending: true }]); });
    mock.method(Invoice, "find", () => q([{ family: FAMILY_ID, provider: NANNY_ID }]));

    let r = await as("get", `/api/admin/users/search?q=${encodeURIComponent("grace n'guessan")}`, ADMIN);
    assert.equal(r.status, 200);
    const names = filter.$or.find((c) => c.$and).$and;
    assert.equal(names.length, 2);
    assert.ok(new RegExp(names[0].$or[0].firstName.$regex, "i").test("Grâce"), "« grace » trouve « Grâce »");
    assert.ok(new RegExp(names[1].$or[1].lastName.$regex, "i").test("N'Guessan"));
    assert.deepEqual(Object.keys(r.body.users[0]).sort(), ["_id", "city", "commune", "createdAt", "email", "firstName", "lastName", "phone", "role", "sanction", "team"]);
    assert.equal(r.body.users[0].sanction, "ban_pending");

    r = await as("get", `/api/admin/users/search?q=${encodeURIComponent("05 02 66")}`, ADMIN);
    assert.ok(new RegExp(filter.$or.find((c) => c.phone).phone.$regex).test(NANNY.phone));
    r = await as("get", `/api/admin/users/search?q=${encodeURIComponent("+225 05 02 66 30 59")}`, ADMIN);
    assert.equal(filter.$or.find((c) => c.phone).phone.$regex, "0502663059", "indicatif +225 retiré");

    r = await as("get", "/api/admin/users/search?q=grace@exemple", ADMIN);
    assert.ok(new RegExp(filter.$or.find((c) => c.email).email.$regex, "i").test(NANNY.email));
    assert.ok(!filter.$or.some((c) => c.$and), "pas de recherche par nom sur un email");

    r = await as("get", "/api/admin/users/search?q=isd-abc234", ADMIN);
    assert.deepEqual(filter.$or.find((c) => c._id)._id.$in.map(String), [FAMILY_ID, NANNY_ID]);
    // Caractères spéciaux : échappés (aucune expression régulière injectée).
    r = await as("get", `/api/admin/users/search?q=${encodeURIComponent("a.*(b")}`, ADMIN);
    assert.equal(r.status, 200);
    assert.equal(filter.$or.find((c) => c.email).email.$regex, "a\\.\\*\\(b");
  });

  test("fiche : compte, activité, suivi ; jamais de secret ; ouverture journalisée", async () => {
    users();
    mock.method(UserActivity, "findOne", () => q({ day: "2026-12-03" }));
    mock.method(IdentityCheck, "findOne", () => q({ status: "approved", docType: "cni", submittedAt: new Date(), decidedAt: new Date() }));
    mock.method(Contract, "find", () => q([{ offerId: "64b0000000000000000000b1", family: FAMILY_ID, provider: NANNY_ID, terms: { serviceType: "nanny", agreedPrice: 60000, unit: "month" }, acceptedAt: { family: new Date(), provider: new Date() }, endedAt: null }]));
    mock.method(Invoice, "find", () => q([{ _id: "64b0000000000000000000f1", reference: "ISD-ABC234", amount: 5000, status: "pending", family: FAMILY_ID, provider: NANNY_ID, reminders: { count: 2 } }]));
    mock.method(Report, "find", (f) => q(f.against ? [{ _id: "r1", kind: "mission", reason: "behaviour", status: "open", byRole: "family", by: FAMILY_ID, createdAt: new Date() }] : []));
    mock.method(SupportRequest, "find", () => q([{ topic: "payment", status: "open", message: "x".repeat(300), createdAt: new Date() }]));
    mock.method(MissionReview, "find", () => q([]));
    mock.method(Offer, "find", () => q([{ _id: "64b0000000000000000000b1", family: FAMILY_ID, description: "Garde", applications: [{ provider: NANNY_ID, stage: "accepted", status: "accepted" }] }]));
    mock.method(User, "find", () => q([{ _id: FAMILY_ID, firstName: "Mariam", lastName: "Traoré", role: "family" }]));
    let logFilter;
    mock.method(TeamNote, "find", () => q([{ _id: "64b0000000000000000000n1", text: "Appelée : paiera vendredi.", remindOn: "2026-12-12", createdAt: new Date(), author: { _id: "64b0000000000000000000e1", firstName: "Équipe", lastName: "ISD" }, doneAt: null, doneBy: null }]));
    mock.method(AdminLog, "find", (f) => { logFilter = f; return q([{ action: "payment_reminded", details: { reference: "ISD-ABC234" }, admin: { firstName: "Équipe", lastName: "ISD" }, createdAt: new Date() }]); });
    const created = mock.method(AdminLog, "create", async (d) => d);

    const r = await as("get", `/api/admin/users/${NANNY_ID}`, ADMIN);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const raw = JSON.stringify(r.body);
    for (const secret of ["$2b$10$hash", "chiffré", "recoveryCodes", "fraudLog", "07 08", "identityHashes", "+2250708000000", "Paul", "base64", "ExponentPushToken"]) {
      assert.ok(!raw.includes(secret), `ne doit pas contenir : ${secret}`);
    }
    assert.equal(r.body.user.trustContactsCount, 2);
    assert.equal(r.body.user.hasPhoto, true);
    assert.equal(r.body.identity.status, "approved");
    assert.equal(r.body.missions[0].state, "active");
    assert.equal(r.body.user.lastActiveDay, "2026-12-03");
    assert.equal(r.body.missions[0].other.name, "Mariam Traoré");
    assert.equal(r.body.invoices[0].reminders, 2);
    assert.equal(r.body.offers[0].stage, "accepted");
    assert.equal(r.body.reports[0].direction, "against");
    assert.equal(r.body.support[0].excerpt.length, 160);
    assert.equal(r.body.logs[0].action, "payment_reminded");
    assert.deepEqual(logFilter.action, { $ne: "user_viewed" }, "consultations exclues du journal de la fiche");
    assert.equal(r.body.notes[0].text, "Appelée : paiera vendredi.");
    assert.equal(r.body.notes[0].author.name, "Équipe ISD");
    assert.equal(r.body.me.canNote, true);
    assert.equal(created.mock.callCount(), 1);
    assert.equal(created.mock.calls[0].arguments[0].action, "user_viewed");
    assert.equal(created.mock.calls[0].arguments[0].details.userId, NANNY_ID);
    assert.equal(r.body.deletion, null);
  });

  test("fiche famille : offre retirée (motif, note) ; retrait possible seulement sur une offre ouverte sans accord ; droit de modération", async () => {
    const FAM = { _id: FAMILY_ID, role: "family", firstName: "Mariam", lastName: "Traoré", email: "m@exemple.ci", phone: "+2250701000000", createdAt: new Date() };
    users(FAM);
    for (const [model, fn] of [[UserActivity, "findOne"], [IdentityCheck, "findOne"]]) mock.method(model, fn, () => q(null));
    for (const model of [Contract, Invoice, Report, SupportRequest, MissionReview, TeamNote, AdminLog]) mock.method(model, "find", () => q([]));
    mock.method(User, "find", () => q([]));
    mock.method(AdminLog, "create", async (d) => d);
    const at = new Date("2026-12-05T09:00:00Z");
    mock.method(Offer, "find", () => q([
      { _id: "64b0000000000000000000b1", family: FAMILY_ID, status: "open", applications: [] },
      { _id: "64b0000000000000000000b2", family: FAMILY_ID, status: "closed", applications: [], moderation: { removedAt: at, reason: "duplicate", note: "Même offre que la veille" } },
      { _id: "64b0000000000000000000b3", family: FAMILY_ID, status: "open", applications: [{ provider: NANNY_ID, status: "accepted", stage: "accepted" }] },
    ]));
    const r = await as("get", `/api/admin/users/${FAMILY_ID}`, ADMIN);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.offers.map((o) => o.canRemove), [true, false, false]);
    assert.deepEqual(r.body.offers[1].removal, { at: at.toISOString(), reasonLabel: "Doublon d'une autre offre", note: "Même offre que la veille" });
    assert.equal(r.body.me.canModerate, true);
  });

  test("fiche : suppression demandée (dates, suspension ; ni motif de l'équipe ni offres en pause) ; compte anonymisé", async () => {
    const at = new Date("2026-12-01T10:00:00Z");
    for (const [extra, expected] of [
      [{ deletion: { requestedAt: at, effectiveAt: at, suspendedAt: at, suspendReason: "Litige", pausedOffers: ["x"] } }, { requestedAt: at.toISOString(), effectiveAt: at.toISOString(), suspended: true }],
      [{ deletedAt: at, deletion: { requestedAt: at }, email: "supprime-x@supprime.isd", phone: "supprimé" }, { deletedAt: at.toISOString() }],
    ]) {
      mock.restoreAll();
      users({ _id: FAMILY_ID, role: "family", firstName: "Awa", ...extra });
      for (const M of [UserActivity, IdentityCheck]) mock.method(M, "findOne", () => q(null));
      for (const M of [Contract, Invoice, Report, SupportRequest, MissionReview, Offer, User, TeamNote, AdminLog]) mock.method(M, "find", () => q([]));
      mock.method(AdminLog, "create", async (d) => d);
      const r = await as("get", `/api/admin/users/${FAMILY_ID}`, ADMIN);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(r.body.deletion, expected);
      if (expected.deletedAt) assert.deepEqual([r.body.user.email, r.body.user.phone], ["", ""], "anonymisé : ni adresse technique ni téléphone");
    }
  });

  test("fiche : identifiant invalide ou compte inconnu (404), sans journal", async () => {
    users(null);
    const created = mock.method(AdminLog, "create", async (d) => d);
    assert.equal((await as("get", "/api/admin/users/pas-un-id", ADMIN)).status, 404);
    assert.equal((await as("get", "/api/admin/users/64b0000000000000000000ff", ADMIN)).status, 404);
    assert.equal(created.mock.callCount(), 0);
  });
});
