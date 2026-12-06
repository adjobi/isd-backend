// Suppression de compte : demande (mot de passe, bloquants), annulation, anonymisation (ce qui est
// effacé, ce qui est conservé sans nom), compte banni, planificateur, compte désactivé, Espace ISD.
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const bcrypt = require("bcryptjs");
const mongoose = require("mongoose");
const User = require("../models/User");
const Offer = require("../models/Offer");
const Invoice = require("../models/Invoice");
const Contract = require("../models/Contract");
const SalaryPayment = require("../models/SalaryPayment");
const { ChatSession } = require("../models/Chat");
const Notification = require("../models/Notification");
const AdminLog = require("../models/AdminLog");
const Blocklist = require("../models/Blocklist");
const chat = require("../services/chat");
const sanctions = require("../services/sanctions");
const deletion = require("../services/accountDeletion");
const { tokenFor, buildApp } = require("./helpers");

const app = buildApp();
const FAMILY_ID = "64b0000000000000000000a1";
const NANNY_ID = "64b0000000000000000000c1";
const ADMIN_ID = "64b0000000000000000000e1";
const FINANCE_ID = "64b0000000000000000000e2";
const VIEWER_ID = "64b0000000000000000000e4";
const O1 = "64b0000000000000000000f1"; // offre avec facture
const O2 = "64b0000000000000000000f2"; // offre sans facture
const INV = "64b0000000000000000000b1";
const DAY = 86400000;
const PASSWORD = "Secret-1234";
const HASH = bcrypt.hashSync(PASSWORD, 4);
const ROLES = { [ADMIN_ID]: undefined, [FINANCE_ID]: "finance", [VIEWER_ID]: "viewer" };

const q = (doc, calls = {}) => {
  const o = {};
  ["select", "sort", "skip", "limit", "populate"].forEach((m) => { o[m] = (arg) => { calls[m] = arg; return o; }; });
  o.lean = async () => doc;
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const as = (who, method, url) => request(app)[method](url).set("Authorization", `Bearer ${tokenFor(who, "family")}`);
const noBlockers = () => {
  mock.method(Contract, "find", () => q([]));
  mock.method(SalaryPayment, "find", () => q([]));
};

describe("Suppression de compte : demande et annulation", () => {
  afterEach(() => { mock.restoreAll(); sanctions.clearCache(); });

  const account = (extra = {}) => ({ _id: FAMILY_ID, role: "family", password: HASH, isAdmin: false, deletedAt: null, ...extra });

  test("mot de passe requis et vérifié ; compte de l'équipe refusé ; motif trop long", async () => {
    mock.method(User, "findById", () => q(account()));
    const none = await as(FAMILY_ID, "post", "/api/account/deletion").send({});
    assert.equal(none.status, 400);
    assert.ok(none.body.errors.password);
    const wrong = await as(FAMILY_ID, "post", "/api/account/deletion").send({ password: "mauvais" });
    assert.deepEqual([wrong.status, wrong.body.message], [400, "Mot de passe incorrect."]);
    const long = await as(FAMILY_ID, "post", "/api/account/deletion").send({ password: PASSWORD, reason: "x".repeat(301) });
    assert.equal(long.status, 400);
    mock.restoreAll();
    mock.method(User, "findById", () => q(account({ isAdmin: true })));
    assert.equal((await as(FAMILY_ID, "post", "/api/account/deletion").send({ password: PASSWORD })).status, 403);
  });

  test("bloquants : mission non terminée, salaire contesté, paiement en vérification (409, rien n'est changé)", async () => {
    mock.method(User, "findById", () => q(account()));
    const save = mock.method(User, "findOneAndUpdate", () => q(null));
    mock.method(Contract, "find", () => q([{ _id: "c1", acceptedAt: { family: new Date(), provider: new Date() }, endedAt: null }, { _id: "c2", endedAt: new Date(Date.now() - DAY) }]));
    mock.method(SalaryPayment, "find", (f) => q(f.status === "disputed" ? [{ contractId: "c2", dueDate: "2026-11-30" }] : []));
    mock.method(Invoice, "find", () => q([{ _id: INV }]));
    const res = await as(FAMILY_ID, "post", "/api/account/deletion").send({ password: PASSWORD });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, "deletion_blocked");
    assert.deepEqual(res.body.blockers.map((b) => b.key), ["mission", "salary", "payment"]);
    assert.equal(save.mock.callCount(), 0);
  });

  test("demande : délai de 14 jours, offres ouvertes fermées, notification ; puis annulation qui les rouvre", async () => {
    mock.method(User, "findById", () => q(account()));
    noBlockers();
    mock.method(Invoice, "find", () => q([]));
    mock.method(Offer, "find", () => q([{ _id: O2 }]));
    let saved;
    mock.method(User, "findOneAndUpdate", (f, u) => { saved = { f, u }; return q({ deletion: u.$set.deletion }); });
    const closed = mock.method(Offer, "updateMany", async () => ({}));
    const notes = mock.method(Notification, "create", async (d) => d);
    const res = await as(FAMILY_ID, "post", "/api/account/deletion").send({ password: PASSWORD, reason: "Je n'en ai plus besoin" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const d = saved.u.$set.deletion;
    assert.equal(Math.round((d.effectiveAt - d.requestedAt) / DAY), 14);
    assert.deepEqual([d.reason, d.pausedOffers.map(String)], ["Je n'en ai plus besoin", [O2]]);
    assert.deepEqual(saved.f["deletion.requestedAt"], { $exists: false }, "atomique : une seule demande");
    assert.deepEqual(closed.mock.calls[0].arguments[1], { $set: { status: "closed" } });
    assert.equal(notes.mock.calls[0].arguments[0].metadata.kind, "account_deletion_requested");
    assert.equal(res.body.deletion.suspended, false);

    mock.restoreAll();
    mock.method(User, "findOneAndUpdate", (f, u) => { saved = { f, u }; return q({ deletion: { pausedOffers: [O2] } }); });
    const reopen = mock.method(Offer, "updateMany", async () => ({}));
    mock.method(Notification, "create", async (d) => d);
    const c = await as(FAMILY_ID, "delete", "/api/account/deletion");
    assert.equal(c.status, 200);
    assert.deepEqual(saved.u, { $unset: { deletion: 1 } });
    const [filter, update] = reopen.mock.calls[0].arguments;
    assert.deepEqual([filter.status, filter.acceptedProvider, update], ["closed", null, { $set: { status: "open" } }], "seulement les offres encore sans accord");
  });

  test("GET : demande en cours ou bloquants ; annulation sans demande (404)", async () => {
    mock.method(User, "findById", () => q({ _id: FAMILY_ID, deletion: { requestedAt: new Date(), effectiveAt: new Date(Date.now() + 14 * DAY), suspendedAt: null } }));
    const r = await as(FAMILY_ID, "get", "/api/account/deletion");
    assert.equal(r.status, 200);
    assert.equal(r.body.delayDays, 14);
    assert.ok(r.body.deletion.effectiveAt);
    mock.method(User, "findOneAndUpdate", () => q(null));
    assert.equal((await as(FAMILY_ID, "delete", "/api/account/deletion")).status, 404);
  });

  test("profil : dates de la demande seulement (ni offres mises en pause, ni motif de l'équipe)", async () => {
    mock.method(User, "findById", () => q({ _id: FAMILY_ID, role: "family", firstName: "Awa", deletion: { requestedAt: new Date(), effectiveAt: new Date(), reason: "x", pausedOffers: [O2], suspendedAt: new Date(), suspendReason: "Litige" } }));
    const r = await as(FAMILY_ID, "get", "/api/auth/me");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(Object.keys(r.body.user.deletion).sort(), ["effectiveAt", "requestedAt", "suspended"]);
    assert.equal(r.body.user.deletion.suspended, true);
  });

  test("compte désactivé : écritures refusées (403 deletion_pending) ; anonymisé : jeton refusé (401)", async () => {
    mock.method(sanctions, "loadStatus", async () => ({ deletionPending: true }));
    const r = await as(FAMILY_ID, "post", "/api/offers").send({});
    assert.deepEqual([r.status, r.body.code], [403, "deletion_pending"]);
    sanctions.clearCache(); mock.restoreAll();
    mock.method(sanctions, "loadStatus", async () => ({ deleted: true }));
    assert.equal((await as(FAMILY_ID, "get", "/api/notifications")).status, 401);
  });
});

describe("Suppression de compte : anonymisation", () => {
  afterEach(() => mock.restoreAll());

  const past = () => ({ requestedAt: new Date(Date.now() - 15 * DAY), effectiveAt: new Date(Date.now() - 1000), suspendedAt: null });
  function fixtures(user) {
    mock.method(User, "findById", () => q(user));
    noBlockers();
    mock.method(Invoice, "find", (f) => q(f["gateway.status"] ? [{ _id: INV, family: FAMILY_ID, provider: NANNY_ID, offerId: O1, amount: 10000 }]
      : f.$or ? [] : (assert.deepEqual(f.status, { $in: ["paid", "waived"] }), [{ offerId: O1 }])));
    mock.method(Offer, "find", () => q([{ _id: O1 }, { _id: O2 }]));
    const offers = mock.method(Offer, "updateMany", async () => ({}));
    mock.method(ChatSession, "find", async () => [{ _id: "s1", status: "discussion" }]);
    const closes = mock.method(chat, "closeSession", async () => null);
    const notes = mock.method(chat, "notify", async () => null);
    const cancelled = mock.method(Invoice, "findOneAndUpdate", (f, u) => q({ _id: INV, ...u.$set }));
    const contracts = mock.method(Contract, "updateMany", async () => ({}));
    const erased = deletion.ERASED.map(([name]) => mock.method(mongoose.model(name), "deleteMany", async () => ({})));
    const users = mock.method(User, "updateOne", async () => ({ modifiedCount: 1 }));
    const logs = mock.method(AdminLog, "create", async (d) => d);
    const blocklist = mock.method(Blocklist, "deleteMany", async () => ({}));
    return { offers, closes, notes, cancelled, contracts, erased, users, logs, blocklist };
  }

  test("famille : coordonnées et profil effacés, offres sans facture vidées, factures non réglées annulées, engagements sans nom", async () => {
    const f = fixtures({ _id: FAMILY_ID, role: "family", bannedAt: null, deletedAt: null, deletion: past() });
    assert.equal(await deletion.anonymize(FAMILY_ID), "done");
    const [open, text] = f.offers.mock.calls.map((c) => c.arguments);
    assert.deepEqual([open[0].status, open[1]], ["open", { $set: { status: "closed" } }]);
    assert.deepEqual(text[0]._id.$in.map(String), [O2], "l'offre facturée garde son texte");
    assert.equal(f.closes.mock.callCount(), 1);
    assert.equal(f.cancelled.mock.calls[0].arguments[1].$set.status, "cancelled");
    assert.equal(String(f.notes.mock.calls[0].arguments[0]), NANNY_ID, "l'autre partie est prévenue");
    assert.deepEqual(f.contracts.mock.calls[0].arguments[1].$set, { "terms.family.firstName": "Compte supprimé", "terms.family.lastName": "" });
    deletion.ERASED.forEach(([, field], i) => assert.deepEqual(Object.keys(f.erased[i].mock.calls[0].arguments[0]), [field]));
    const { $set, $unset } = f.users.mock.calls.at(-1).arguments[1];
    assert.equal($set.firstName, "Compte supprimé");
    assert.match($set.email, /^supprime-.+@supprime\.isd$/);
    assert.notEqual($set.password, HASH);
    assert.deepEqual([$set.photo, $set.bio, $set.trustContacts, $set.pushToken, $set.identityHashes], ["", "", [], null, []]);
    assert.ok($set.deletedAt instanceof Date);
    assert.equal($unset.twoFactor, 1);
    const log = f.logs.mock.calls[0].arguments[0];
    assert.deepEqual([log.admin, log.action, log.details.role], [null, "account_anonymized", "family"]);
    assert.ok(!JSON.stringify(log).includes("@"), "aucune coordonnée au journal");
  });

  test("prestataire banni : candidatures retirées ; empreintes et liste d'interdiction conservées", async () => {
    const f = fixtures({ _id: NANNY_ID, role: "nanny", bannedAt: new Date(), deletedAt: null, deletion: past() });
    assert.equal(await deletion.anonymize(NANNY_ID), "done");
    const [, update, opts] = f.offers.mock.calls[0].arguments;
    assert.equal(update.$set["applications.$[a].status"], "withdrawn");
    assert.equal(opts.arrayFilters[0]["a.status"], "pending");
    assert.deepEqual(Object.keys(f.contracts.mock.calls[0].arguments[1].$set), ["terms.provider.firstName", "terms.provider.lastName"]);
    const { $set } = f.users.mock.calls.at(-1).arguments[1];
    assert.equal("identityHashes" in $set, false);
    assert.equal(f.blocklist.mock.callCount(), 0);
  });

  test("échéance non atteinte, suspendue ou bloquée : rien n'est effacé", async () => {
    for (const d of [{ ...past(), effectiveAt: new Date(Date.now() + DAY) }, { ...past(), suspendedAt: new Date() }]) {
      mock.restoreAll();
      const f = fixtures({ _id: FAMILY_ID, role: "family", deletedAt: null, deletion: d });
      assert.equal(await deletion.anonymize(FAMILY_ID), "skipped");
      assert.equal(f.users.mock.callCount(), 0);
    }
    mock.restoreAll();
    const f = fixtures({ _id: FAMILY_ID, role: "family", deletedAt: null, deletion: past() });
    Contract.find.mock.mockImplementation(() => q([{ _id: "c1", acceptedAt: { family: new Date(), provider: new Date() }, endedAt: null }]));
    assert.equal(await deletion.anonymize(FAMILY_ID), "blocked");
    assert.deepEqual(f.users.mock.calls[0].arguments[1].$set["deletion.blockers"], ["mission"]);
    assert.equal(f.erased[0].mock.callCount(), 0);
  });

  test("planificateur : un rappel 2 jours avant, puis anonymisation des demandes échues", async () => {
    let call = 0;
    mock.method(User, "find", () => q(call++ === 0 ? [{ _id: FAMILY_ID, deletion: { effectiveAt: new Date(Date.now() + DAY) } }] : [{ _id: NANNY_ID }]));
    mock.method(User, "updateOne", async () => ({ modifiedCount: 1 }));
    const notes = mock.method(Notification, "create", async (d) => d);
    const anon = mock.method(deletion, "anonymize", async () => "done");
    const stats = await deletion.runDue(new Date());
    assert.equal(notes.mock.calls[0].arguments[0].metadata.kind, "account_deletion_reminder");
    assert.equal(stats.reminded, 1);
    assert.deepEqual(anon.mock.calls.map((c) => String(c.arguments[0])), [NANNY_ID]);
    assert.equal(stats.anonymized, 1);
  });
});

test("avis d'un compte supprimé : signés « Famille ISD »", () => {
  const { shortName } = require("../services/reviews");
  assert.equal(shortName({ firstName: deletion.DELETED_NAME, lastName: "" }), "Famille ISD");
  assert.equal(shortName({ firstName: "Awa", lastName: "Koné" }), "Awa K.");
});

describe("Espace ISD : suppressions", () => {
  afterEach(() => mock.restoreAll());
  const team = () => mock.method(User, "findById", (id) => q(String(id) in ROLES ? { _id: id, isAdmin: true, adminRole: ROLES[String(id)] } : null));

  test("demandes en cours : nom, échéance, motif, bloquants ; ni email ni téléphone ; anonymisés : rôle et date", async () => {
    team();
    mock.method(User, "countDocuments", async (f) => (f.deletedAt?.$ne === null ? 4 : 1));
    mock.method(User, "find", (f) => q(f.deletedAt === null
      ? [{ _id: FAMILY_ID, firstName: "Awa", lastName: "Koné", role: "family", email: "awa@exemple.ci", phone: "+2250701", deletion: { requestedAt: new Date(), effectiveAt: new Date(Date.now() + 3 * DAY), reason: "Déménagement" } }]
      : [{ _id: NANNY_ID, role: "nanny", deletedAt: new Date() }]));
    mock.method(Contract, "find", () => q([{ _id: "c1", acceptedAt: { family: new Date(), provider: new Date() }, endedAt: null }]));
    mock.method(SalaryPayment, "find", () => q([]));
    mock.method(Invoice, "find", () => q([]));
    const res = await as(VIEWER_ID, "get", "/api/admin/deletions");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.counts, { pending: 1, done: 4 });
    const [it] = res.body.items;
    assert.deepEqual([it.name, it.reason, it.due, it.blockers.map((b) => b.key)], ["Awa Koné", "Déménagement", false, ["mission"]]);
    for (const secret of ["exemple.ci", "0701"]) assert.ok(!JSON.stringify(res.body).includes(secret), secret);
    const done = await as(VIEWER_ID, "get", "/api/admin/deletions?view=done");
    assert.deepEqual(Object.keys(done.body.items[0]).sort(), ["_id", "banned", "deletedAt", "requestedAt", "role"]);
  });

  test("suspendre (motif requis) puis reprendre ; journal ; rôles", async () => {
    team();
    const upd = mock.method(User, "findOneAndUpdate", () => q({ deletion: {} }));
    const logs = mock.method(AdminLog, "create", async (d) => d);
    const post = (who, path, body = {}) => as(who, "post", `/api/admin/deletions/${FAMILY_ID}/${path}`).send(body);
    assert.equal((await post(ADMIN_ID, "suspend")).status, 400);
    const s = await post(ADMIN_ID, "suspend", { reason: "Signalement en cours d'examen" });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.equal(upd.mock.calls[0].arguments[1].$set["deletion.suspendReason"], "Signalement en cours d'examen");
    assert.equal(logs.mock.calls[0].arguments[0].action, "deletion_suspended");
    assert.equal((await post(ADMIN_ID, "resume")).status, 200);
    assert.equal(logs.mock.calls[1].arguments[0].action, "deletion_resumed");
    upd.mock.mockImplementation(() => q(null));
    assert.equal((await post(ADMIN_ID, "resume")).status, 409);
    for (const who of [FINANCE_ID, VIEWER_ID]) {
      const r = await post(who, "suspend", { reason: "x" });
      assert.deepEqual([r.status, r.body.code], [403, "ROLE_FORBIDDEN"]);
    }
  });
});
