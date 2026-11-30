// Jeton d'un compte supprimé : refusé (401 account_deleted), même cache de 30 s que le contrôle
// de bannissement, aucune activité comptée ; temps réel refusé aussi. Aucune base : modèles simulés.
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const mongoose = require("mongoose");
const { tokenFor, buildApp } = require("./helpers");
const User = require("../models/User");
const UserActivity = require("../models/UserActivity");
const sanctions = require("../services/sanctions");

const app = buildApp();
const GONE = "64b0000000000000000000d9";
const ALIVE = "64b0000000000000000000d8";

function connected() {
  const desc = Object.getOwnPropertyDescriptor(mongoose.connection, "readyState");
  Object.defineProperty(mongoose.connection, "readyState", { get: () => 1, configurable: true });
  return () => { if (desc) Object.defineProperty(mongoose.connection, "readyState", desc); else delete mongoose.connection.readyState; };
}
const q = (doc) => ({ select: () => ({ lean: async () => doc }) });

describe("Compte supprimé : son jeton ne vaut plus rien", () => {
  afterEach(() => { mock.restoreAll(); sanctions.clearCache(); });

  test("loadStatus : { deleted: true } si le compte n'existe plus (base connectée) ; null sans base", async () => {
    assert.equal(await sanctions.loadStatus(GONE), null, "sans base : rien de connu");
    const restore = connected();
    try {
      mock.method(User, "findById", (id) => q(id === GONE ? null : { _id: id, bannedAt: null }));
      assert.deepEqual(await sanctions.loadStatus(GONE), { deleted: true });
      assert.equal((await sanctions.loadStatus(ALIVE)).bannedAt, null);
    } finally { restore(); }
  });

  test("401 account_deleted, sans compter d'activité ; mis en cache 30 s", async () => {
    const find = mock.method(User, "findById", () => q(null));
    const touch = mock.method(UserActivity, "updateOne", () => Promise.resolve({}));
    const restore = connected();
    try {
      for (let i = 0; i < 3; i += 1) {
        const r = await request(app).get("/api/calendar/preferences").set("Authorization", `Bearer ${tokenFor(GONE, "family")}`);
        assert.equal(r.status, 401);
        assert.deepEqual(r.body, { code: "account_deleted", message: "Ce compte n'existe plus : reconnectez-vous." });
      }
      assert.equal(find.mock.callCount(), 1, "une seule lecture grâce au cache");
      assert.equal(touch.mock.callCount(), 0, "touchUser non appelé");
    } finally { restore(); }
  });

  test("compte existant : la requête passe", async () => {
    mock.method(User, "findById", () => q({ _id: ALIVE, bannedAt: null }));
    mock.method(UserActivity, "updateOne", () => Promise.resolve({}));
    const restore = connected();
    try {
      const r = await request(app).get("/api/calendar/task-templates").set("Authorization", `Bearer ${tokenFor(ALIVE, "nanny")}`);
      assert.equal(r.status, 200);
    } finally { restore(); }
  });

  test("Socket.io : connexion refusée pour un compte supprimé", async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || "secret-de-test";
    mock.method(sanctions, "getStatus", async () => ({ deleted: true }));
    const initSocket = require("../socket/socketManager");
    let middleware;
    initSocket({ use: (fn) => { middleware = fn; }, on: () => {} });
    const err = await new Promise((resolve) => middleware({ handshake: { auth: { token: tokenFor(GONE, "family") } }, data: {} }, resolve));
    assert.ok(err instanceof Error);
    assert.equal(err.message, "Ce compte n'existe plus : reconnectez-vous.");
  });
});
