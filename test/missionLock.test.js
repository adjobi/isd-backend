// Fin de mission : coordonnées et engagements verrouillés pour les parties une fois la mission
// terminée (quel que soit le mode) ; rien ne change pendant le préavis ; l'équipe ISD garde tout.
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const Invoice = require("../models/Invoice");
const Contract = require("../models/Contract");
const Offer = require("../models/Offer");
const User = require("../models/User");
const Report = require("../models/Report");
const AdminLog = require("../models/AdminLog");
const Notification = require("../models/Notification");
const MissionReview = require("../models/MissionReview");
const { ChatSession, ChatMessage } = require("../models/Chat");
const payment = require("../services/payment");
const { tokenFor, buildApp } = require("./helpers");

const emitted = [];
const io = { to: (room) => ({ emit: (event, data) => emitted.push({ room, event, data }) }) };
const app = buildApp();
app.set("io", io);

const FAMILY_ID = "64b0000000000000000000a9";
const PROVIDER_ID = "64b0000000000000000000c9";
const ADMIN_ID = "64b0000000000000000000e9";
const OFFER_ID = "64b0000000000000000000b9";
const FAMILY = tokenFor(FAMILY_ID, "family");
const NANNY = tokenFor(PROVIDER_ID, "nanny");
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
const invoiceDoc = (extra = {}) => ({
  _id: "64b0000000000000000000f1", offerId: OFFER_ID, family: FAMILY_ID, provider: PROVIDER_ID, status: "paid", reference: "ISD-FIN1",
  amount: 12000, breakdown: { kind: "percent" }, startDate: new Date(Date.now() - 40 * DAY), paidAt: new Date(Date.now() - 41 * DAY),
  guaranteeUntil: new Date(Date.now() + 5 * DAY), async save() {}, ...extra,
});
const COMMENT = "Absences répétées sans prévenir depuis deux semaines, appelez-moi au 07 01 02 03 04";
const contractDoc = (extra = {}) => ({
  _id: "64b0000000000000000000f2", offerId: OFFER_ID, family: FAMILY_ID, provider: PROVIDER_ID,
  terms: {
    family: { firstName: "Marie", lastName: "Yao", city: "Abidjan", commune: "Cocody" }, provider: { firstName: "Awa", lastName: "Koné", role: "nanny" },
    serviceType: "nanny", description: "Garde à Cocody, Riviera 3", agreedPrice: 60000, unit: "month", startDate: new Date(Date.now() - 40 * DAY), noticeDays: 15,
  },
  acceptedAt: { family: new Date(Date.now() - 39 * DAY), provider: new Date(Date.now() - 39 * DAY) },
  termination: null, endedAt: null, async save() {}, markModified() {}, ...extra,
});
const ended = (mode, extra = {}) => contractDoc({
  endedAt: new Date(Date.now() - DAY), endReason: mode, endedBy: "family",
  termination: { mode, by: "family", reason: mode === "serious" ? "behaviour" : "other", comment: COMMENT, status: mode === "mutual" ? "accepted" : mode === "serious" ? "immediate" : "notified", requestedAt: new Date(Date.now() - 20 * DAY), effectiveAt: new Date(Date.now() - DAY) },
  ...extra,
});
const mission = (contract, invoice = invoiceDoc()) => {
  mock.method(Invoice, "findOne", async () => invoice);
  mock.method(Contract, "findOne", async () => contract);
  mock.method(payment, "loadContractEnd", async () => contract);
  mock.method(MissionReview, "findOne", () => q(null));
  mock.method(User, "findById", () => q({ _id: PROVIDER_ID, firstName: "Awa", lastName: "Koné", phone: "+2250701020304", email: "awa@exemple.ci", role: "nanny" }));
  return { contract, invoice };
};
const TERMS_KEYS = ["terms", "acceptedAt", "noticeDays", "family", "provider"];

describe("Mission terminée : coordonnées et engagements verrouillés", () => {
  afterEach(() => { mock.restoreAll(); emitted.length = 0; });

  for (const [label, make] of [["commun accord", () => ended("mutual")], ["faute grave", () => ended("serious")], ["préavis écoulé", () => ended("notice")], ["remplacement", () => ended("replacement")]]) {
    test(`${label} : coordonnées 403, récapitulatif réduit à la carte de fin`, async () => {
      mission(make());
      for (const token of [FAMILY, NANNY]) {
        const c = await as("get", `/api/payments/${OFFER_ID}/contacts`, token);
        assert.equal(c.status, 403);
        assert.deepEqual(c.body, { code: "mission_ended", message: "Mission terminée : les coordonnées ne sont plus accessibles." });
        const r = await as("get", `/api/payments/${OFFER_ID}/contract`, token);
        assert.equal(r.status, 200);
        const k = r.body.contract;
        assert.equal(k.state, "ended");
        assert.equal(k.locked, true);
        for (const key of TERMS_KEYS) assert.equal(k[key], undefined, key);
        assert.ok(k.endedAt && k.endReason);
        if (k.termination) assert.deepEqual(Object.keys(k.termination).sort(), ["by", "effectiveAt", "lastDay", "mode", "reasonLabel"]);
        const raw = JSON.stringify(r.body);
        for (const secret of ["Riviera", "60000", "Koné", "Yao", "Absences", "07 01 02", "awa@exemple.ci"]) assert.ok(!raw.includes(secret), secret);
        assert.ok("canReview" in r.body && "role" in r.body);
      }
    });
  }

  test("préavis en cours (fin dans le futur) : tout reste visible", async () => {
    mission(contractDoc({ endedAt: new Date(Date.now() + 5 * DAY), endReason: "notice", termination: { mode: "notice", by: "provider", reason: "personal", status: "notified", effectiveAt: new Date(Date.now() + 5 * DAY), requestedAt: new Date() } }));
    const c = await as("get", `/api/payments/${OFFER_ID}/contacts`, FAMILY);
    assert.equal(c.status, 200);
    assert.equal(c.body.contact.phone, "+2250701020304");
    const r = await as("get", `/api/payments/${OFFER_ID}/contract`, FAMILY);
    assert.equal(r.body.contract.state, "ending");
    assert.equal(r.body.contract.locked, false);
    assert.equal(r.body.contract.terms.agreedPrice, 60000);
  });

  test("actions sur les engagements après la fin : 409", async () => {
    mission(ended("mutual"));
    assert.equal((await as("post", `/api/payments/${OFFER_ID}/contract/accept`, FAMILY, { noticeDays: 15 })).status, 409);
    assert.equal((await as("post", `/api/payments/${OFFER_ID}/contract/end`, FAMILY, { mode: "notice", reason: "personal" })).status, 409);
    assert.equal((await as("post", `/api/payments/${OFFER_ID}/contract/end/respond`, NANNY, { accept: true })).status, 409);
    assert.equal((await as("post", `/api/payments/${OFFER_ID}/contract/end/cancel`, FAMILY)).status, 409);
  });

  test("avis et remplacement : toujours possibles après la fin", async () => {
    mission(ended("notice"));
    mock.method(MissionReview.prototype, "save", async function () { return this; });
    mock.method(MissionReview, "aggregate", async () => [{ avg: 4, n: 1 }]);
    mock.method(User, "updateOne", async () => ({}));
    mock.method(Notification, "create", async () => ({}));
    const rv = await as("put", `/api/payments/${OFFER_ID}/review`, FAMILY, { rating: 4, comment: "Très ponctuelle" });
    assert.equal(rv.status, 201, JSON.stringify(rv.body));
    mock.method(Offer, "findById", async () => ({ _id: OFFER_ID, family: FAMILY_ID, serviceType: "nanny", description: "Garde", duration: "long", agreedPrice: 60000, city: "Abidjan", subjects: [] }));
    mock.method(Offer, "create", async (d) => ({ _id: "nouvelle", ...d }));
    mock.method(ChatSession, "findOne", async () => null);
    const rp = await as("post", `/api/payments/${OFFER_ID}/replacement`, FAMILY, { reason: "Horaires devenus incompatibles avec l'école" });
    assert.equal(rp.status, 201, JSON.stringify(rp.body));
  });

  test("faute grave : fin immédiate → événement mission:locked aux deux parties ; l'autre partie ne voit jamais la précision", async () => {
    const c = contractDoc();
    mission(c);
    mock.method(Report, "create", async (d) => d);
    mock.method(ChatMessage, "create", async (d) => d);
    mock.method(Notification, "create", async () => ({}));
    const session = { offerId: OFFER_ID, familyId: FAMILY_ID, providerId: PROVIDER_ID, status: "paid", async save() {} };
    mock.method(ChatSession, "findOne", async () => session);
    const res = await as("post", `/api/payments/${OFFER_ID}/contract/end`, FAMILY, { mode: "serious", reason: "behaviour", comment: "Absences répétées sans prévenir depuis deux semaines" });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.contract.locked, true);
    assert.deepEqual(emitted.filter((e) => e.event === "mission:locked").map((e) => e.room).sort(), [`user:${FAMILY_ID}`, `user:${PROVIDER_ID}`]);
    const seen = await as("get", `/api/payments/${OFFER_ID}/contract`, NANNY);
    assert.ok(!JSON.stringify(seen.body).includes("Absences"));
  });

  test("Mes missions : nom réduit à l'initiale et salaire retiré après la fin ; frais visibles", async () => {
    mock.method(Invoice, "find", () => q([invoiceDoc()]));
    mock.method(Offer, "findById", () => q({ description: "Garde", serviceType: "nanny", city: "Abidjan", agreedPrice: 60000 }));
    mock.method(User, "findById", () => q({ firstName: "Awa", lastName: "Koné", role: "nanny" }));
    mock.method(Contract, "findOne", () => q({ acceptedAt: {}, endedAt: new Date(Date.now() - DAY) }));
    const res = await as("get", "/api/payments/mine", FAMILY);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const [m] = res.body;
    assert.equal(m.mission.locked, true);
    assert.equal(m.other.lastName, "K.");
    assert.equal(m.offer.agreedPrice, undefined);
    assert.equal(m.amount, 12000);
  });

  test("chat de la mission terminée : nom réduit, salaire retiré, coordonnées des anciens messages retirées, filtre rétabli", async () => {
    const session = { _id: "s1", offerId: OFFER_ID, familyId: FAMILY_ID, providerId: PROVIDER_ID, status: "closed", isPaid: true, lastReadAt: {}, warnings: { family: 0, provider: 0 }, async save() {} };
    mock.method(ChatSession, "findOne", async () => session);
    mock.method(ChatSession, "findById", async () => session);
    mock.method(payment, "loadContractEnd", async () => ({ endedAt: new Date(Date.now() - DAY) }));
    mock.method(ChatMessage, "find", () => q([
      { type: "text", senderRole: "provider", message: "Mon numéro : 07 01 02 03 04" },
      { type: "text", senderRole: "family", message: "Écrivez-moi : marie@exemple.ci" },
      { type: "text", senderRole: "family", message: "Merci pour tout" },
    ]));
    mock.method(User, "findById", () => q({ firstName: "Awa", lastName: "Koné", role: "nanny" }));
    mock.method(Offer, "findById", () => q({ _id: OFFER_ID, description: "Garde", acceptedProvider: PROVIDER_ID, agreedPrice: 60000, agreedUnit: "month", applications: [] }));
    const res = await as("get", `/api/chat/${OFFER_ID}`, FAMILY);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.session.locked, true);
    assert.equal(res.body.other.lastName, "K.");
    assert.equal(res.body.offer.agreedPrice, null);
    const texts = res.body.messages.map((m) => m.message);
    assert.equal(texts[0], "Mon numéro : •••");
    assert.match(texts[1], /Message retiré/);
    assert.equal(texts[2], "Merci pour tout");
    assert.ok(!JSON.stringify(res.body).includes("marie@exemple.ci"));
  });

  test("Espace ISD : récapitulatif complet et coordonnées des deux parties, lecture journalisée", async () => {
    const c = ended("serious");
    mock.method(Invoice, "findOne", () => q(invoiceDoc()));
    mock.method(Contract, "findOne", () => q(c));
    mock.method(User, "findById", (id) => (String(id) === ADMIN_ID
      ? q({ _id: ADMIN_ID, isAdmin: true, twoFactorEnabled: false })
      : q({ _id: id, firstName: String(id) === FAMILY_ID ? "Marie" : "Awa", phone: String(id) === FAMILY_ID ? "+2250505050505" : "+2250701020304", email: "x@exemple.ci" })));
    const log = mock.method(AdminLog, "create", async (d) => d);
    const res = await as("get", `/api/admin/contracts/${OFFER_ID}`, ADMIN);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.contract.state, "ended");
    assert.equal(res.body.contract.terms.agreedPrice, 60000);
    assert.equal(res.body.contract.termination.comment, COMMENT);
    assert.equal(res.body.family.phone, "+2250505050505");
    assert.equal(res.body.provider.phone, "+2250701020304");
    assert.equal(log.mock.calls[0].arguments[0].action, "contract_viewed");
    assert.equal((await as("get", `/api/admin/contracts/${OFFER_ID}`, FAMILY)).status, 403);
  });
});
