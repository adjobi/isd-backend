// Espace ISD : notes internes sur une fiche et rappels (création, validation, rôles, échéances).
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const User = require("../models/User");
const TeamNote = require("../models/TeamNote");
const AdminLog = require("../models/AdminLog");
const { tokenFor, buildApp } = require("./helpers");
const { validateNote, dayOf, addDays, dueFilter } = require("../services/teamNotes");

const app = buildApp();
const ADMIN_ID = "64b0000000000000000000e1";
const FINANCE_ID = "64b0000000000000000000e2";
const VIEWER_ID = "64b0000000000000000000e4";
const FAMILY_ID = "64b0000000000000000000a1";
const NOTE_ID = "64b00000000000000000ee01";
const ROLES = { [ADMIN_ID]: undefined, [FINANCE_ID]: "finance", [VIEWER_ID]: "viewer" };
const TOKEN = { admin: tokenFor(ADMIN_ID, "family"), finance: tokenFor(FINANCE_ID, "family"), viewer: tokenFor(VIEWER_ID, "family"), family: tokenFor(FAMILY_ID, "family") };

const q = (doc, calls = {}) => {
  const o = {};
  ["select", "sort", "skip", "limit"].forEach((m) => { o[m] = (arg) => { calls[m] = arg; return o; }; });
  o.populate = (path) => { (calls.populate ||= []).push(path); return o; };
  o.lean = async () => doc;
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const team = () => mock.method(User, "findById", (id) => q(
  String(id) in ROLES ? { _id: id, isAdmin: true, adminRole: ROLES[String(id)], firstName: "Awa", lastName: "Équipe" } : { _id: id, isAdmin: false },
));
const post = (url, who, body) => request(app).post(url).set("Authorization", `Bearer ${TOKEN[who]}`).send(body);
const get = (url, who) => request(app).get(url).set("Authorization", `Bearer ${TOKEN[who]}`);
const tomorrow = () => addDays(dayOf(), 1);

describe("Espace ISD : notes internes et rappels", () => {
  afterEach(() => mock.restoreAll());

  test("validation : texte requis et limité, rappel de demain à 90 jours", () => {
    const now = new Date("2026-12-06T10:00:00Z");
    assert.deepEqual(validateNote({ text: "  Appelée,   paiera vendredi.  " }, now), { text: "Appelée, paiera vendredi.", remindOn: null });
    assert.ok(validateNote({ text: "   " }, now).errors.text);
    assert.ok(validateNote({ text: "x".repeat(1001) }, now).errors.text);
    assert.equal(validateNote({ text: "ok", remindOn: "2026-12-07" }, now).remindOn, "2026-12-07");
    assert.ok(validateNote({ text: "ok", remindOn: "2026-12-06" }, now).errors.remindOn, "pas aujourd'hui");
    assert.ok(validateNote({ text: "ok", remindOn: "2027-03-07" }, now).errors.remindOn, "pas au-delà de 90 jours");
    assert.ok(validateNote({ text: "ok", remindOn: "2026-02-30" }, now).errors.remindOn, "date impossible");
    assert.ok(validateNote({ text: "ok", remindOn: { $gt: "" } }, now).errors.remindOn, "pas d'objet");
    assert.deepEqual(dueFilter(now), { doneAt: null, remindOn: { $type: "string", $lte: "2026-12-06" } });
  });

  test("ajout d'une note : enregistrée avec l'auteur, journal sans le texte", async () => {
    team();
    mock.method(User, "exists", async () => ({ _id: FAMILY_ID }));
    const created = mock.method(TeamNote, "create", async (d) => ({ _id: NOTE_ID, createdAt: new Date(), doneAt: null, ...d }));
    const logs = mock.method(AdminLog, "create", async (d) => d);
    const day = tomorrow();
    const res = await post(`/api/admin/users/${FAMILY_ID}/notes`, "finance", { text: "Appelée : paiera vendredi.", remindOn: day });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const d = created.mock.calls[0].arguments[0];
    assert.deepEqual({ user: d.user, author: d.author, text: d.text, remindOn: d.remindOn }, { user: FAMILY_ID, author: FINANCE_ID, text: "Appelée : paiera vendredi.", remindOn: day });
    assert.equal(res.body.note.author.name, "Awa Équipe");
    const log = logs.mock.calls[0].arguments[0];
    assert.equal(log.action, "note_added");
    assert.equal(log.details.userId, FAMILY_ID);
    assert.ok(!JSON.stringify(log).includes("paiera"), "le texte n'est pas copié dans le journal");
  });

  test("ajout refusé : texte vide (400), compte inconnu (404), lecture seule (403), hors équipe (403)", async () => {
    team();
    const created = mock.method(TeamNote, "create", async (d) => d);
    assert.equal((await post(`/api/admin/users/${FAMILY_ID}/notes`, "admin", { text: "" })).status, 400);
    mock.method(User, "exists", async () => null);
    assert.equal((await post(`/api/admin/users/${FAMILY_ID}/notes`, "admin", { text: "Note" })).status, 404);
    const viewer = await post(`/api/admin/users/${FAMILY_ID}/notes`, "viewer", { text: "Note" });
    assert.equal(viewer.status, 403);
    assert.equal(viewer.body.code, "ROLE_FORBIDDEN");
    assert.equal((await post(`/api/admin/users/${FAMILY_ID}/notes`, "family", { text: "Note" })).status, 403);
    assert.equal(created.mock.callCount(), 0);
  });

  test("rappels dus : jour atteint et pas faits, anciens d'abord, avec la personne et l'auteur ; lisibles en lecture seule", async () => {
    team();
    let filter; const calls = {};
    mock.method(TeamNote, "find", (f) => { filter = f; return q([{
      _id: NOTE_ID, text: "Rappeler pour la facture.", remindOn: dayOf(), createdAt: new Date(), doneAt: null,
      user: { _id: FAMILY_ID, firstName: "Mariam", lastName: "Traoré", role: "family" }, author: { _id: ADMIN_ID, firstName: "Awa", lastName: "Équipe" },
    }], calls); });
    const res = await get("/api/admin/notes/reminders", "viewer");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(filter, dueFilter());
    assert.deepEqual(calls.sort, { remindOn: 1, createdAt: 1 });
    assert.equal(calls.skip, 0);
    const r = res.body.reminders[0];
    assert.equal(r.user.name, "Mariam Traoré");
    assert.equal(r.author.name, "Awa Équipe");
    assert.equal(res.body.hasMore, false);
  });

  test("rappel fait : une seule fois (409 ensuite), journal ; note sans rappel (409) ; lecture seule (403)", async () => {
    team();
    const logs = mock.method(AdminLog, "create", async (d) => d);
    const upd = mock.method(TeamNote, "findOneAndUpdate", () => q({ _id: NOTE_ID, user: FAMILY_ID, remindOn: dayOf() }));
    const ok = await post(`/api/admin/notes/${NOTE_ID}/done`, "admin", {});
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const [filter, update] = upd.mock.calls[0].arguments;
    assert.equal(filter.doneAt, null);
    assert.equal(update.$set.doneBy, ADMIN_ID);
    assert.equal(logs.mock.calls[0].arguments[0].action, "note_reminder_done");

    upd.mock.mockImplementation(() => q(null));
    mock.method(TeamNote, "findById", () => q({ remindOn: dayOf(), doneAt: new Date() }));
    assert.equal((await post(`/api/admin/notes/${NOTE_ID}/done`, "admin", {})).status, 409);
    mock.restoreAll(); team();
    mock.method(TeamNote, "findOneAndUpdate", () => q(null));
    mock.method(TeamNote, "findById", () => q({ remindOn: null, doneAt: null }));
    assert.equal((await post(`/api/admin/notes/${NOTE_ID}/done`, "admin", {})).status, 409);
    assert.equal((await post(`/api/admin/notes/${NOTE_ID}/done`, "viewer", {})).status, 403);
  });
});
