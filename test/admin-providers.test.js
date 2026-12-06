// Espace ISD : prestataires à accompagner (filtre, manques, aucune coordonnée, relance, rôles).
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const mongoose = require("mongoose");
const User = require("../models/User");
const IdentityCheck = require("../models/IdentityCheck");
const UserActivity = require("../models/UserActivity");
const AdminLog = require("../models/AdminLog");
const Notification = require("../models/Notification");
const { tokenFor, buildApp } = require("./helpers");
const { gapsOf, nudgeText, gapFilter } = require("../routes/adminProviderRoutes");

const app = buildApp();
const ADMIN_ID = "64b0000000000000000000e1";
const FINANCE_ID = "64b0000000000000000000e2";
const VIEWER_ID = "64b0000000000000000000e4";
const NANNY_ID = "64b0000000000000000000c1";
const TUTOR_ID = "64b0000000000000000000c2";
const ROLES = { [ADMIN_ID]: undefined, [FINANCE_ID]: "finance", [VIEWER_ID]: "viewer" };
const TOKEN = { admin: tokenFor(ADMIN_ID, "family"), finance: tokenFor(FINANCE_ID, "family"), viewer: tokenFor(VIEWER_ID, "family"), nanny: tokenFor(NANNY_ID, "nanny") };
const DAY = 86400000;

const q = (doc) => {
  const o = { select: () => o, sort: () => o, skip: () => o, limit: () => o, populate: () => o, lean: async () => doc };
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const team = (provider = null) => mock.method(User, "findById", (id) => q(
  String(id) in ROLES ? { _id: id, isAdmin: true, adminRole: ROLES[String(id)] } : provider,
));
const get = (url, who = "admin") => request(app).get(url).set("Authorization", `Bearer ${TOKEN[who]}`);
const nudge = (who = "admin", id = NANNY_ID) => request(app).post(`/api/admin/providers/${id}/nudge`).set("Authorization", `Bearer ${TOKEN[who]}`).send({});
const nanny = (extra = {}) => ({ _id: NANNY_ID, role: "nanny", bannedAt: null, banPending: false, isVerified: false, pricingAmount: 60000, commune: "Cocody", bio: "Nounou depuis huit ans, j'aime les enfants.", subjects: [], photo: "", ...extra });

describe("Espace ISD : prestataires à accompagner", () => {
  afterEach(() => mock.restoreAll());

  test("manques : photo, identité (sauf pièce en attente), profil (tarif, commune, présentation, matières) ; texte de relance", () => {
    const g = gapsOf({ _id: TUTOR_ID, role: "tutor", hasPhoto: false, isVerified: false, pricingAmount: null, commune: "", bioLen: 12, subjectsCount: 0 }, new Set());
    assert.deepEqual(g, { photo: true, identity: true, profile: ["tarif", "commune", "présentation", "matières"] });
    assert.equal(gapsOf({ _id: NANNY_ID, role: "nanny", hasPhoto: true, isVerified: false, pricingAmount: 1, commune: "x", bioLen: 40 }, new Set([NANNY_ID])).identity, false, "pièce en attente : à l'équipe d'agir");
    const text = nudgeText({ photo: true, identity: true, profile: ["tarif"] });
    assert.match(text, /^Message de l'équipe ISD : pour être proposé·e en priorité aux familles, ajoutez une photo de profil, envoyez votre pièce d'identité, indiquez votre tarif\./);
    const f = gapFilter("all", new Date("2026-12-06T00:00:00Z"), []);
    const b = f.$and[0];
    assert.deepEqual(b.role, { $in: ["nanny", "tutor"] });
    assert.equal(b.bannedAt, null);
    assert.deepEqual(b.isAdmin, { $ne: true });
    assert.equal(b.createdAt.$lt.toISOString(), "2026-11-29T00:00:00.000Z", "inscrits depuis plus de 7 jours");
    assert.equal(b.createdAt.$gte.toISOString(), "2026-06-09T00:00:00.000Z", "moins de 180 jours");
  });

  test("liste : récents d'abord, manques, dernière activité, relance ; aucune coordonnée ni photo", async () => {
    team();
    mock.method(IdentityCheck, "distinct", async () => [new mongoose.Types.ObjectId(TUTOR_ID)]);
    mock.method(User, "countDocuments", async () => 2);
    let pipeline;
    mock.method(User, "aggregate", async (p) => { pipeline = p; return [
      { _id: new mongoose.Types.ObjectId(NANNY_ID), firstName: "Grâce", lastName: "N'Guessan", role: "nanny", city: "Abidjan", commune: "Cocody", createdAt: new Date(Date.now() - 10 * DAY - 60000), isVerified: false, pricingAmount: 60000, hasPhoto: false, bioLen: 50, subjectsCount: 0 },
      { _id: new mongoose.Types.ObjectId(TUTOR_ID), firstName: "Koffi", lastName: "Brou", role: "tutor", city: "Abidjan", commune: "", createdAt: new Date(Date.now() - 20 * DAY), isVerified: false, pricingAmount: 5000, hasPhoto: true, bioLen: 10, subjectsCount: 2 },
    ]; });
    mock.method(UserActivity, "aggregate", async () => [{ _id: NANNY_ID, day: "2026-12-01" }]);
    const at = new Date(Date.now() - 2 * DAY);
    mock.method(AdminLog, "find", () => q([{ details: { userId: TUTOR_ID }, createdAt: at }]));
    const res = await get("/api/admin/providers/onboarding");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.counts, { all: 2, photo: 2, identity: 2, profile: 2 });
    assert.deepEqual(pipeline[1], { $sort: { createdAt: -1 } });
    const proj = pipeline.find((s) => s.$project).$project;
    assert.equal(proj.photo, undefined, "la photo (base64) n'est jamais chargée");
    assert.equal(proj.phone, undefined);
    const [a, b] = res.body.items;
    assert.equal(a.name, "Grâce N'Guessan");
    assert.deepEqual(a.gaps, { photo: true, identity: true, profile: [] });
    assert.equal(a.ageDays, 10);
    assert.equal(a.lastActiveDay, "2026-12-01");
    assert.equal(a.canNudge, true);
    assert.deepEqual(b.gaps, { photo: false, identity: false, profile: ["commune", "présentation"] }, "pièce en attente : pas un manque");
    assert.equal(b.canNudge, false, "relancé il y a 2 jours");
  });

  test("relance : notification au texte fixe vers le bon écran, journal ; pas deux fois en 7 jours", async () => {
    team(nanny());
    mock.method(IdentityCheck, "exists", async () => null);
    const recent = mock.method(AdminLog, "findOne", () => q(null));
    const logs = mock.method(AdminLog, "create", async (d) => d);
    const notifs = mock.method(Notification, "create", async (d) => d);
    const res = await nudge();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const n = notifs.mock.calls[0].arguments[0];
    assert.equal(String(n.userId), NANNY_ID);
    assert.equal(n.type, "system_alert");
    assert.deepEqual(n.metadata, { kind: "profile_nudge", identityOnly: false });
    assert.match(n.message, /ajoutez une photo de profil, envoyez votre pièce d'identité\./);
    assert.deepEqual(logs.mock.calls[0].arguments[0].details, { userId: NANNY_ID, photo: true, identity: true, profile: [] });
    assert.ok(Date.now() - recent.mock.calls[0].arguments[0].createdAt.$gt.getTime() >= 7 * DAY - 1000);

    recent.mock.mockImplementation(() => q({ createdAt: new Date() }));
    assert.equal((await nudge()).status, 429);
    assert.equal(notifs.mock.callCount(), 1);
  });

  test("relance : seule la pièce manque → écran d'identité ; pièce en attente et profil complet → 409", async () => {
    team(nanny({ photo: "data:image/jpeg;base64,xx" }));
    mock.method(AdminLog, "findOne", () => q(null));
    mock.method(AdminLog, "create", async (d) => d);
    const notifs = mock.method(Notification, "create", async (d) => d);
    const ex = mock.method(IdentityCheck, "exists", async () => null);
    assert.equal((await nudge()).status, 200);
    assert.equal(notifs.mock.calls[0].arguments[0].metadata.identityOnly, true);
    ex.mock.mockImplementation(async () => ({ _id: "x" }));
    const done = await nudge();
    assert.equal(done.status, 409);
    assert.match(done.body.message, /complet/);
  });

  test("relance refusée : compte banni ou famille (409), inconnu (404), Finances et Lecture seule (403), hors équipe (403)", async () => {
    team(nanny({ bannedAt: new Date() }));
    assert.equal((await nudge()).status, 409);
    mock.restoreAll();
    team({ _id: NANNY_ID, role: "family" });
    assert.equal((await nudge()).status, 409);
    mock.restoreAll();
    team(null);
    assert.equal((await nudge()).status, 404);
    for (const who of ["finance", "viewer"]) {
      const r = await nudge(who);
      assert.equal(r.status, 403, who);
      assert.equal(r.body.code, "ROLE_FORBIDDEN");
    }
    assert.equal((await nudge("nanny")).status, 403);
  });
});
