// Garde-fou du salaire : fourchette réaliste selon l'unité (validators/salary.js), appliquée aux
// propositions de salaire du chat, au tarif du profil et au tarif donné à l'inscription.
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const Offer = require("../models/Offer");
const User = require("../models/User");
const Notification = require("../models/Notification");
const IdentityCheck = require("../models/IdentityCheck");
const { ChatSession, ChatMessage } = require("../models/Chat");
const trust = require("../services/trustContacts");
const photoScan = require("../services/photoScan");
const { RANGES, readSalary } = require("../validators/salary");
const { registerLimiter, profileLimiter } = require("../routes/authRoutes");
const { tokenFor, buildApp } = require("./helpers");

const app = buildApp();
const FAMILY_ID = "64b0000000000000000000a1";
const OFFER_ID = "64b0000000000000000000b1";
const P1 = "64b0000000000000000000c1";
const FAMILY = tokenFor(FAMILY_ID, "family");
const TUTOR = tokenFor(P1, "tutor");
const NANNY = tokenFor(P1, "nanny");
const q = (doc) => { const r = { select: () => r, lean: async () => doc }; return r; };

afterEach(() => { mock.restoreAll(); registerLimiter.reset(); profileLimiter.reset(); });

describe("Fourchettes de salaire (validators/salary.js)", () => {
  test("limites incluses, hors limites refusées, pour chaque unité", () => {
    assert.deepEqual(RANGES, {
      hour: { min: 500, max: 25000 }, session: { min: 500, max: 50000 }, day: { min: 1000, max: 50000 }, month: { min: 10000, max: 1000000 },
    });
    for (const [unit, { min, max }] of Object.entries(RANGES)) {
      assert.deepEqual(readSalary(min, unit), { value: min }, `${unit} min`);
      assert.deepEqual(readSalary(max, unit), { value: max }, `${unit} max`);
      assert.ok(readSalary(min - 1, unit).error, `${unit} sous le min`);
      assert.ok(readSalary(max + 1, unit).error, `${unit} au-dessus du max`);
    }
    assert.ok(readSalary("35000", "hour").error, "texte refusé");
    assert.ok(readSalary(35000.5, "month").error, "décimal refusé");
  });

  test("message clair, avec suggestion « par mois » pour une erreur d'unité", () => {
    assert.equal(readSalary(35000, "hour").error, "Pour un salaire par heure, indiquez un montant entre 500 et 25 000 FCFA. Vouliez-vous dire par mois ?");
    assert.equal(readSalary(5000, "month", "tarif").error, "Pour un tarif par mois, indiquez un montant entre 10 000 et 1 000 000 FCFA.");
    assert.doesNotMatch(readSalary(3000000, "day").error, /par mois \?/, "pas de suggestion si le montant est irréaliste même par mois");
    assert.doesNotMatch(readSalary(200, "hour").error, /par mois \?/, "pas de suggestion pour un montant trop bas");
  });
});

describe("Propositions de salaire dans le chat", () => {
  const inSalary = () => ({
    provider: P1, status: "pending", stage: "salary", sessionId: `s-${P1}`, missionAgreed: { family: new Date(), provider: new Date() },
    proposedPrice: null, lastOfferBy: null, history: [], message: "",
  });
  const setup = (pricingType) => {
    const offer = { _id: OFFER_ID, family: FAMILY_ID, serviceType: "tutor", status: "open", price: 50000, targetProvider: null, applications: [inSalary()], saves: 0, async save() { this.saves += 1; } };
    mock.method(trust, "loadNanny", async () => ({ role: "tutor" }));
    mock.method(Offer, "findById", async () => offer);
    mock.method(Offer, "find", () => q([]));
    const session = { _id: `s-${P1}`, offerId: OFFER_ID, familyId: FAMILY_ID, providerId: P1, status: "discussion", async save() {} };
    mock.method(ChatSession, "findOne", async () => session);
    const messages = [];
    mock.method(ChatMessage, "create", async (d) => { const m = { _id: d._id || `m${messages.length}`, ...d }; messages.push(m); return m; });
    mock.method(ChatMessage, "findByIdAndUpdate", async () => null);
    mock.method(User, "findById", () => q({ pricingType }));
    mock.method(Notification, "create", async () => ({}));
    return { offer, messages };
  };
  const counter = (token, amount) => request(app).post(`/api/offers/${OFFER_ID}/applications/${P1}/counter`).set("Authorization", `Bearer ${token}`).send({ amount });

  test("35 000 FCFA « par heure » : refusé (400) avec suggestion, rien enregistré ni envoyé", async () => {
    const { offer, messages } = setup("hour");
    const res = await counter(FAMILY, 35000);
    assert.equal(res.status, 400);
    assert.equal(res.body.errors.amount, "Pour un salaire par heure, indiquez un montant entre 500 et 25 000 FCFA. Vouliez-vous dire par mois ?");
    assert.equal(offer.saves, 0);
    assert.deepEqual(offer.applications[0].history, []);
    assert.equal(messages.length, 0, "aucune carte dans le chat");
  });

  test("montant réaliste pour l'unité : accepté (famille comme prestataire)", async () => {
    let { offer } = setup("hour");
    const ok = await counter(FAMILY, 5000);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(offer.applications[0].history[0].unit, "hour");
    mock.restoreAll();
    ({ offer } = setup("month"));
    const r = await counter(TUTOR, 35000);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(offer.applications[0].proposedPrice, 35000);
  });

  test("salaire mensuel trop bas : refusé", async () => {
    setup("month");
    const res = await counter(TUTOR, 5000);
    assert.equal(res.status, 400);
    assert.match(res.body.message, /par mois, indiquez un montant entre 10 000 et 1 000 000 FCFA/);
  });
});

describe("Tarif du profil prestataire", () => {
  const setup = (stored) => {
    mock.method(photoScan, "scan", async () => ({ result: "clean" }));
    mock.method(User, "updateOne", async () => ({ modifiedCount: 0 }));
    mock.method(User, "findById", () => q({ _id: P1, firstName: "Jean", lastName: "Y", isVerified: false, photo: "", ...stored }));
    mock.method(IdentityCheck, "updateMany", async () => ({ modifiedCount: 0 }));
    return mock.method(User, "findByIdAndUpdate", (id, update) => q({ _id: id, role: "tutor", ...update.$set }));
  };
  const put = (token, body) => request(app).put("/api/auth/profile").set("Authorization", `Bearer ${token}`).send(body);

  test("montant et unité envoyés ensemble : contrôlés ensemble", async () => {
    const save = setup({ pricingType: "month", pricingAmount: 60000 });
    const bad = await put(TUTOR, { pricingType: "hour", pricingAmount: 35000 });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.errors.pricingAmount, "Pour un tarif par heure, indiquez un montant entre 500 et 25 000 FCFA. Vouliez-vous dire par mois ?");
    assert.equal(save.mock.callCount(), 0);
    const ok = await put(TUTOR, { pricingType: "hour", pricingAmount: 5000 });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });

  test("seule l'unité change : contrôlée avec le montant enregistré (60 000 → « par heure » refusé)", async () => {
    setup({ pricingType: "month", pricingAmount: 60000 });
    const res = await put(TUTOR, { pricingType: "hour" });
    assert.equal(res.status, 400);
    assert.match(res.body.errors.pricingAmount, /par heure/);
  });

  test("seul le montant change : contrôlé avec l'unité enregistrée", async () => {
    setup({ pricingType: "month", pricingAmount: 60000 });
    const res = await put(NANNY, { pricingAmount: 5000 });
    assert.equal(res.status, 400);
    assert.match(res.body.errors.pricingAmount, /par mois/);
  });

  test("tarif ancien hors fourchette non modifié : les autres changements passent", async () => {
    setup({ pricingType: "hour", pricingAmount: 35000 });
    const res = await put(TUTOR, { bio: "Professeur de mathématiques depuis dix ans." });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    // L'application renvoie tout le formulaire, tarif inchangé compris : accepté aussi.
    const all = await put(TUTOR, { bio: "Professeur de mathématiques depuis dix ans.", pricingType: "hour", pricingAmount: 35000 });
    assert.equal(all.status, 200, JSON.stringify(all.body));
  });
});

describe("Tarif donné à l'inscription", () => {
  const register = (extra) => request(app).post("/api/auth/register").send({
    firstName: "Jean", lastName: "Yao", city: "Abidjan", email: "jean.yao@exemple.ci", password: "motdepasse1", role: "tutor", phone: "0701020304", ...extra,
  });

  test("tarif hors fourchette ou unité invalide : refus 400 sur le champ", async () => {
    mock.method(User, "findOne", async () => null);
    const res = await register({ pricingType: "hour", pricingAmount: 35000 });
    assert.equal(res.status, 400);
    assert.match(res.body.errors.pricingAmount, /^Pour un tarif par heure/);
    const unit = await register({ pricingType: "week", pricingAmount: 5000 });
    assert.equal(unit.status, 400);
    assert.equal(unit.body.errors.pricingType, "Unité de tarif invalide");
    const nannyUnit = await register({ role: "nanny", pricingType: "session", pricingAmount: 5000 });
    assert.equal(nannyUnit.body.errors.pricingType, "Unité de tarif invalide", "pas de séance pour une nounou");
  });

  test("tarif réaliste : aucune erreur sur le tarif", async () => {
    mock.method(User, "findOne", async () => null);
    const res = await register({ pricingType: "hour", pricingAmount: 5000, email: "pas-un-email" });
    assert.equal(res.status, 400, "refusé pour l'email seulement");
    assert.ok(res.body.errors.email);
    assert.equal(res.body.errors.pricingAmount, undefined);
    assert.equal(res.body.errors.pricingType, undefined);
  });
});
