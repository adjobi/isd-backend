// Espace ISD : journal des actions de l'équipe, avec filtres (membre, catégorie, période, personne, facture).
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const User = require("../models/User");
const Invoice = require("../models/Invoice");
const AdminLog = require("../models/AdminLog");
const { CATEGORIES } = require("../routes/adminTeamRoutes");
const { tokenFor, buildApp } = require("./helpers");

const app = buildApp();
const ADMIN_ID = "64b0000000000000000000e1";
const VIEWER_ID = "64b0000000000000000000e4";
const FAMILY_ID = "64b0000000000000000000a1";
const NANNY_ID = "64b0000000000000000000c1";
const INVOICE_ID = "64b0000000000000000000f1";
const ROLES = { [ADMIN_ID]: undefined, [VIEWER_ID]: "viewer" };

const q = (doc) => {
  const o = {};
  ["select", "sort", "skip", "limit", "populate"].forEach((m) => { o[m] = () => o; });
  o.lean = async () => doc;
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const get = (qs = "", who = ADMIN_ID, role = "family") => request(app).get(`/api/admin/logs${qs}`).set("Authorization", `Bearer ${tokenFor(who, role)}`);

// Renvoie les filtres reçus par AdminLog.find.
function setup({ logs = [] } = {}) {
  mock.method(User, "findById", (id) => q(String(id) in ROLES ? { _id: id, isAdmin: true, adminRole: ROLES[String(id)] } : { _id: id, role: "family" }));
  const userFind = mock.method(User, "find", (f) => q(f.$or
    ? [{ _id: ADMIN_ID, firstName: "Mariam", lastName: "Koné", email: "mariam@isd.ci" }]
    : [{ _id: FAMILY_ID, firstName: "Awa", lastName: "Koné", role: "family", email: "awa@exemple.ci", phone: "0700000001" }]));
  mock.method(Invoice, "find", () => q([{ _id: INVOICE_ID }]));
  mock.method(Invoice, "findOne", () => q({ _id: INVOICE_ID }));
  const filters = [];
  mock.method(AdminLog, "find", (f) => { filters.push(f); return q(logs); });
  return { filters, userFind };
}

describe("Espace ISD : journal des actions (filtres)", () => {
  afterEach(() => mock.restoreAll());

  test("sans filtre : tout le journal ; membres (sans email) et personnes citées (sans coordonnées)", async () => {
    const { filters } = setup({ logs: [{ _id: "l1", action: "offer_removed", admin: { firstName: "Mariam" }, details: { userId: FAMILY_ID, offerId: "o1" }, createdAt: new Date() }] });
    const r = await get();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(filters[0], {});
    assert.deepEqual(r.body.members, [{ _id: ADMIN_ID, name: "Mariam Koné" }]);
    assert.deepEqual(r.body.people[FAMILY_ID], { name: "Awa Koné", role: "family" });
    const raw = JSON.stringify(r.body);
    for (const secret of ["mariam@isd.ci", "awa@exemple.ci", "0700000001"]) assert.ok(!raw.includes(secret), secret);
  });

  test("membre, système, catégorie, action précise, autres actions", async () => {
    const { filters } = setup();
    await get(`?admin=${ADMIN_ID}`);
    assert.equal(String(filters[0].$and[0].admin), ADMIN_ID);
    await get("?admin=system");
    assert.deepEqual(filters[1].$and[0], { admin: null });
    await get("?category=moderation");
    assert.deepEqual(filters[2].$and[0], { action: { $in: CATEGORIES.moderation } });
    await get("?category=offer_removed");
    assert.deepEqual(filters[3].$and[0], { action: "offer_removed" });
    await get("?category=other");
    assert.ok(filters[4].$and[0].action.$nin.includes("payment_confirmed"));
  });

  test("période : du début du premier jour à la fin du dernier (inclus)", async () => {
    const { filters } = setup();
    const r = await get("?from=2026-12-01&to=2026-12-06");
    assert.equal(r.status, 200);
    assert.deepEqual(filters[0].$and[0].createdAt, { $gte: new Date("2026-12-01T00:00:00Z"), $lt: new Date("2026-12-07T00:00:00Z") });
    assert.deepEqual(r.body.filters, { from: "2026-12-01", to: "2026-12-06" });
  });

  test("personne (compte, prestataire cité, ses factures) et facture (référence ou identifiant), combinés", async () => {
    const { filters } = setup();
    const r = await get(`?userId=${FAMILY_ID}&reference=isd-abc234&category=payments`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const [cat, person, ref] = filters[0].$and;
    assert.deepEqual(cat, { action: { $in: CATEGORIES.payments } });
    assert.deepEqual(person.$or.slice(0, 2), [{ "details.userId": FAMILY_ID }, { "details.providerId": FAMILY_ID }]);
    assert.deepEqual(person.$or[2].invoice.$in.map(String), [INVOICE_ID]);
    assert.deepEqual(ref.$or[0], { "details.reference": "ISD-ABC234" });
    assert.equal(String(ref.$or[1].invoice), INVOICE_ID);
    assert.equal(r.body.filters.reference, "ISD-ABC234");
    for (const typed of ["isd%20abc234", "ISDABC234"]) {
      const again = await get(`?reference=${typed}`);
      assert.equal(again.body.filters.reference, "ISD-ABC234", typed);
    }
  });

  test("valeurs invalides : 400 avec un message en français, journal non lu", async () => {
    const { filters } = setup();
    for (const qs of ["?admin=nope", "?category=n'importe", "?from=2026-13-01", "?from=2026-02-30", "?to=hier",
      "?from=2026-12-06&to=2026-12-01", "?from=2025-01-01&to=2026-12-01", "?userId=abc", "?reference=ABC%7B%24ne%7D", "?reference=ISD-"]) {
      const r = await get(qs);
      assert.equal(r.status, 400, qs);
      assert.ok(r.body.message, qs);
    }
    assert.equal(filters.length, 0);
  });

  test("lecture seule : consultation permise ; hors équipe : 403", async () => {
    setup();
    assert.equal((await get("", VIEWER_ID)).status, 200);
    assert.equal((await get("", NANNY_ID, "nanny")).status, 403);
  });
});
