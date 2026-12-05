process.env.CHAT_ENCRYPTION_KEY = "a".repeat(64);
const { test, describe, afterEach, beforeEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const Offer = require("../models/Offer");
const Invoice = require("../models/Invoice");
const Contract = require("../models/Contract");
const Notification = require("../models/Notification");
const SchedulerLock = require("../models/SchedulerLock");
const ReminderLog = require("../models/ReminderLog");
const Setting = require("../models/Setting");
const { ChatSession, ChatMessage } = require("../models/Chat");
const assistant = require("../services/assistant");
const scheduler = require("../services/assistantScheduler");
const payment = require("../services/payment");
const AssistantQuota = require("../models/AssistantQuota");
const { tokenFor, buildApp } = require("./helpers");

const app = buildApp();
const FAMILY_ID = "64b0000000000000000000a1";
const PROVIDER_ID = "64b0000000000000000000c1";
const OFFER_ID = "64b0000000000000000000b1";
const SESSION_ID = "64b0000000000000000000e1";
const FAMILY = tokenFor(FAMILY_ID, "family");
const HOUR = 3600 * 1000;

const q = (doc) => {
  const o = { select: () => o, sort: () => o, skip: () => o, limit: () => o, lean: async () => doc };
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const fakeSession = (extra = {}) => ({
  _id: SESSION_ID, offerId: OFFER_ID, familyId: FAMILY_ID, providerId: PROVIDER_ID, status: "active",
  warnings: { family: 0, provider: 0 }, warningCount: 0, lastReadAt: {}, startDate: null,
  startDateProposal: { date: null, by: null, at: null, messageId: null }, contactReminded: { family: false, provider: false },
  createdAt: new Date(), saves: 0, async save() { this.saves += 1; }, ...extra,
});
const offerDoc = (appExtra = {}, extra = {}) => ({
  _id: OFFER_ID, serviceType: "nanny", duration: "long", agreedPrice: 80000, agreedUnit: "month",
  description: "Garde de Koffi, 3 ans, à Cocody", city: "Abidjan",
  applications: [{ provider: PROVIDER_ID, status: "pending", stage: "discussion", missionAgreed: {}, history: [], ...appExtra }],
  ...extra,
});
// Client Claude factice : enregistre les requêtes, renvoie `reply`.
const fakeClient = (reply = "Votre prochaine étape : proposez une date de début.", extra = {}) => {
  const calls = [];
  return {
    calls,
    beta: { messages: { create: async (params) => {
      calls.push(params);
      if (reply instanceof Error) throw reply;
      return { stop_reason: "end_turn", content: [{ type: "text", text: reply }], ...extra };
    } } },
  };
};
// Compteurs AssistantQuota en mémoire (même sémantique que $inc + upsert).
const quotaStore = () => {
  const store = new Map();
  mock.method(AssistantQuota, "findOneAndUpdate", (filter, update) => {
    const cur = store.get(filter.key) || { key: filter.key, count: 0, ...update.$setOnInsert };
    cur.count += update.$inc.count;
    store.set(filter.key, cur);
    return q({ ...cur });
  });
  return store;
};
// Mocks des modèles lus par l'assistante ; messages créés enregistrés.
const setupData = ({ offer = offerDoc(), invoice = null, contract = null, past = [] } = {}) => {
  const quotas = quotaStore();
  mock.method(Offer, "findById", () => q(offer));
  mock.method(Invoice, "findOne", () => q(invoice));
  mock.method(Contract, "findOne", () => q(contract));
  mock.method(ChatMessage, "find", () => q(past));
  mock.method(payment, "missionLocked", async () => false);
  const created = [];
  mock.method(ChatMessage, "create", async (d) => { const m = { _id: `m${created.length}`, createdAt: new Date(), ...d }; created.push(m); return m; });
  return { created, quotas };
};

afterEach(() => {
  mock.restoreAll();
  assistant.setClient(null);
  assistant.resetQuota();
});

// ================================
// MENTION
// ================================
describe("Assistante ISD : mention", () => {
  test("@ISD et @assistante reconnus, pas une adresse ni un mot collé", () => {
    for (const t of ["@ISD comment payer ?", "Bonjour @isd", "@ assistante une question", "ok, @ISD ?"]) assert.equal(assistant.isMention(t), true, t);
    for (const t of ["bonjour", "ISD c'est quoi", "@ISDX", "jean@isd.ci", "@isd.ci", "@isd_ci"]) assert.equal(assistant.isMention(t), false, t);
    assert.equal(assistant.stripMention("@ISD comment payer ?"), "comment payer ?");
  });
  test("mention reconnue après normalisation (pleine chasse, caractère invisible)", () => {
    for (const t of ["＠ISD bonjour", "@IS\u200bD bonjour"]) {
      assert.equal(assistant.isMention(t), true, t);
      assert.equal(assistant.stripMention(t), "bonjour");
    }
    assert.equal(assistant.screenText("@ISD écris sur @koffi_225").includes("@koffi_225"), true);
  });
});

// ================================
// SITUATION (fonction pure)
// ================================
describe("Assistante ISD : situation", () => {
  const t0 = new Date("2026-11-20T10:00:00Z");
  test("accord sur la mission : la partie qui n'a pas confirmé doit agir", () => {
    const s = assistant.situation({ session: { status: "discussion" }, app: { stage: "discussion", missionAgreed: { family: t0 } } });
    assert.equal(s.step, "mission_confirm");
    assert.equal(s.actor, "provider");
    assert.match(assistant.nextStep(s, "provider"), /Je suis d'accord sur la mission/);
    assert.match(assistant.nextStep(s, "family"), /l'autre partie doit confirmer/);
  });
  test("salaire : au tour de l'autre partie, nouvelle attente à chaque proposition", () => {
    const app1 = { stage: "salary", missionAgreed: { family: t0, provider: t0 }, history: [{ by: "family", amount: 60000, unit: "month", at: t0 }] };
    const s1 = assistant.situation({ session: { status: "discussion" }, app: app1 });
    assert.equal(s1.step, "salary_reply");
    assert.equal(s1.actor, "provider");
    const app2 = { ...app1, history: [...app1.history, { by: "provider", amount: 70000, unit: "month", at: t0 }] };
    const s2 = assistant.situation({ session: { status: "discussion" }, app: app2 });
    assert.equal(s2.actor, "family");
    assert.notEqual(s1.stamp, s2.stamp);
  });
  test("date, facture, engagements, fin de mission", () => {
    assert.equal(assistant.situation({ session: { status: "active" } }).step, "start_date_propose");
    const prop = assistant.situation({ session: { status: "active", startDateProposal: { date: t0, by: "family", at: t0 } } });
    assert.deepEqual([prop.step, prop.actor], ["start_date_reply", "provider"]);
    const base = { status: "agreement_reached", startDate: t0 };
    assert.deepEqual(Object.values(assistant.situation({ session: base, invoice: { status: "pending", createdAt: t0 } })).slice(0, 2), ["invoice_pay", "family"]);
    assert.equal(assistant.situation({ session: base, invoice: { status: "submitted" } }).actor, null);
    const paid = { ...base, status: "paid", isPaid: true };
    const eng = assistant.situation({ session: paid, contract: { acceptedAt: { family: t0, provider: null } } });
    assert.deepEqual([eng.step, eng.actor], ["engagements", "provider"]);
    const end = assistant.situation({ session: paid, contract: { acceptedAt: { family: t0, provider: t0 }, termination: { status: "proposed", by: "provider", requestedAt: t0 } } });
    assert.deepEqual([end.step, end.actor], ["end_response", "family"]);
    assert.equal(assistant.situation({ session: { status: "closed" } }).step, "closed");
  });
});

// ================================
// CONTEXTE : aucune donnée personnelle
// ================================
describe("Assistante ISD : contexte envoyé à Claude", () => {
  test("ni nom, ni description, ni ville ; montant de la facture pour la famille seulement", () => {
    const snap = {
      session: { ...fakeSession({ status: "agreement_reached", startDate: new Date("2026-12-10T00:00:00Z") }) },
      offer: offerDoc({ stage: "accepted", status: "accepted" }, { acceptedProvider: PROVIDER_ID }),
      app: offerDoc().applications[0],
      invoice: { status: "pending", amount: 8000, breakdown: { discountLabel: "Offre de lancement -50 %" } },
    };
    const fam = JSON.stringify(assistant.contextFor(snap, "family").ctx);
    const pro = JSON.stringify(assistant.contextFor(snap, "provider").ctx);
    for (const s of [fam, pro]) {
      assert.doesNotMatch(s, /Koffi|Cocody|Abidjan|64b0/);
      assert.match(s, /80\s000 FCFA/); // salaire convenu, connu des deux
    }
    assert.match(fam, /8\s000 FCFA/);
    assert.doesNotMatch(pro, /8\s000 FCFA/);
  });
  test("salaire convenu absent après la fin de la mission ou pour un autre prestataire", () => {
    const base = { session: fakeSession({ status: "paid", isPaid: true, startDate: new Date() }), app: offerDoc().applications[0] };
    const locked = assistant.contextFor({ ...base, offer: offerDoc({}, { acceptedProvider: PROVIDER_ID }), locked: true }, "family").ctx;
    const otherOne = assistant.contextFor({ ...base, offer: offerDoc({}, { acceptedProvider: "64b0000000000000000000c9" }) }, "family").ctx;
    assert.equal(locked.salaire_convenu, undefined);
    assert.equal(otherOne.salaire_convenu, undefined);
  });
});

// ================================
// RÉPONSE À UNE QUESTION
// ================================
describe("Assistante ISD : réponse", () => {
  test("réponse de Claude publiée pour l'auteur seul, consignes et situation envoyées", async () => {
    const { created } = setupData();
    const client = fakeClient();
    assistant.setClient(client);
    const msg = await assistant.respond(null, fakeSession(), "family", FAMILY_ID, "@ISD on fait quoi maintenant ?");
    assert.equal(msg.message, "Votre prochaine étape : proposez une date de début.");
    assert.equal(msg.visibleTo, "family");
    assert.equal(msg.senderRole, "system");
    assert.equal(msg.meta.kind, "assistant");
    assert.equal(created.length, 1);
    const req = client.calls[0];
    assert.equal(req.model, "claude-opus-5-5");
    assert.equal(req.fallbacks, "default");
    assert.match(req.system[0].text, /Assistante ISD/);
    const last = req.messages[req.messages.length - 1].content;
    assert.match(last, /<question>\non fait quoi maintenant \?\n<\/question>/);
    assert.match(last, /date de début à proposer/);
  });

  test("suite de conversation : questions et réponses précédentes reprises", async () => {
    setupData({ past: [
      { message: "Bien sûr, je vous explique.", meta: { kind: "assistant" } },
      { message: "@ISD comment payer ?", meta: { kind: "assistant_question" } },
    ] });
    const client = fakeClient();
    assistant.setClient(client);
    await assistant.respond(null, fakeSession(), "family", FAMILY_ID, "@ISD et après ?");
    const roles = client.calls[0].messages.map((m) => m.role);
    assert.deepEqual(roles, ["user", "assistant", "user"]);
    assert.equal(client.calls[0].messages[0].content, "comment payer ?");
  });

  test("réponse contenant des coordonnées : remplacée par la réponse de secours", async () => {
    setupData();
    assistant.setClient(fakeClient("Appelez ISD au 07 07 07 07 07."));
    const msg = await assistant.respond(null, fakeSession(), "family", FAMILY_ID, "@ISD numéro ?");
    assert.doesNotMatch(msg.message, /07 07/);
    assert.match(msg.message, /date de début/);
    assert.equal(msg.meta.fallback, true);
  });

  test("refus, erreur de l'API ou clé absente : réponse de secours, jamais d'erreur", async () => {
    setupData();
    const refusal = fakeClient("x", { stop_reason: "refusal" });
    assistant.setClient(refusal);
    assert.equal((await assistant.respond(null, fakeSession(), "family", FAMILY_ID, "@ISD ?")).meta.fallback, true);
    mock.method(console, "error", () => {});
    assistant.setClient(fakeClient(new Error("panne")));
    assert.equal((await assistant.respond(null, fakeSession(), "family", FAMILY_ID, "@ISD ?")).meta.fallback, true);
    assistant.setClient(null);
    const key = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      const msg = await assistant.respond(null, fakeSession(), "provider", PROVIDER_ID, "@ISD ?");
      assert.equal(msg.meta.fallback, true);
      assert.match(msg.message, /date de début/);
    } finally {
      if (key !== undefined) process.env.ANTHROPIC_API_KEY = key;
    }
  });

  test("question contenant des coordonnées : jamais envoyée à l'IA", async () => {
    setupData();
    const client = fakeClient();
    assistant.setClient(client);
    await assistant.respond(null, fakeSession({ isPaid: true, status: "paid", startDate: new Date() }), "family", FAMILY_ID, "@ISD voici mon numéro 07 08 09 10 11");
    assert.equal(client.calls.length, 0);
  });

  test("plafond d'appels simultanés atteint : réponse de secours sans appel", async () => {
    setupData();
    const client = fakeClient();
    assistant.setClient(client);
    for (let i = 0; i < assistant.MAX_CONCURRENT; i += 1) assert.equal(await assistant.takeBudget(), true);
    const msg = await assistant.respond(null, fakeSession(), "family", FAMILY_ID, "@ISD ?");
    assert.equal(client.calls.length, 0);
    assert.equal(msg.meta.fallback, true);
  });

  test("quota en base : compteur par utilisateur et par heure, avec expiration", async () => {
    const { quotas } = setupData();
    const now = new Date("2026-12-01T10:30:00Z");
    assert.equal(await assistant.takeQuota(FAMILY_ID, now), "ok");
    const doc = quotas.get(`user:${FAMILY_ID}:2026-12-01T10`);
    assert.equal(doc.count, 1);
    assert.equal(doc.expiresAt.toISOString(), "2026-12-01T12:00:00.000Z");
    for (let i = 1; i < assistant.QUESTIONS_PER_HOUR; i += 1) assert.equal(await assistant.takeQuota(FAMILY_ID, now), "ok");
    assert.equal(await assistant.takeQuota(FAMILY_ID, now), "over");
    // Heure suivante : nouveau compteur ; autre utilisateur : compteur à part.
    assert.equal(await assistant.takeQuota(FAMILY_ID, new Date("2026-12-01T11:00:00Z")), "ok");
    assert.equal(await assistant.takeQuota(PROVIDER_ID, now), "ok");
  });

  test("plafond quotidien global en base : au-delà, réponse de secours sans appel", async () => {
    const { quotas } = setupData();
    const client = fakeClient();
    assistant.setClient(client);
    const today = new Date().toISOString().slice(0, 10);
    quotas.set(`global:${today}`, { key: `global:${today}`, count: 1000, expiresAt: new Date() });
    const msg = await assistant.respond(null, fakeSession(), "family", FAMILY_ID, "@ISD ?");
    assert.equal(client.calls.length, 0);
    assert.equal(msg.meta.fallback, true);
    // Les créneaux d'appel simultané ont été rendus.
    quotas.delete(`global:${today}`);
    for (let i = 0; i < assistant.MAX_CONCURRENT; i += 1) assert.equal(await assistant.takeBudget(), true);
  });

  test("appel accepté : compteur global du jour incrémenté en base", async () => {
    const { quotas } = setupData();
    assistant.setClient(fakeClient());
    await assistant.respond(null, fakeSession(), "family", FAMILY_ID, "@ISD ?");
    const today = new Date().toISOString().slice(0, 10);
    assert.equal(quotas.get(`global:${today}`).count, 1);
  });

  test("base indisponible pour le quota : réponse de secours, aucun appel, jamais d'erreur", async () => {
    setupData();
    mock.method(console, "error", () => {});
    mock.method(AssistantQuota, "findOneAndUpdate", () => { throw new Error("base indisponible"); });
    const client = fakeClient();
    assistant.setClient(client);
    const msg = await assistant.respond(null, fakeSession(), "family", FAMILY_ID, "@ISD ?");
    assert.equal(client.calls.length, 0);
    assert.equal(msg.meta.fallback, true);
    assert.equal(msg.meta.quota, undefined);
  });

  test("quota : 10 questions par heure, puis message d'attente sans appel à l'IA", async () => {
    setupData();
    const client = fakeClient();
    assistant.setClient(client);
    for (let i = 0; i < assistant.QUESTIONS_PER_HOUR; i += 1) await assistant.respond(null, fakeSession(), "family", FAMILY_ID, "@ISD ?");
    const msg = await assistant.respond(null, fakeSession(), "family", FAMILY_ID, "@ISD encore ?");
    assert.equal(client.calls.length, assistant.QUESTIONS_PER_HOUR);
    assert.equal(msg.meta.quota, true);
  });
});

// ================================
// ROUTE DU CHAT : « @ISD … »
// ================================
describe("POST /api/chat/sessions/:sessionId/messages avec @ISD", () => {
  test("question privée, pas de notification à l'autre partie, assistante appelée", async () => {
    const session = fakeSession();
    mock.method(ChatSession, "findById", async () => session);
    const created = [];
    mock.method(ChatMessage, "create", async (d) => { const m = { _id: `m${created.length}`, createdAt: new Date(), ...d }; created.push(m); return m; });
    const notifs = mock.method(Notification, "create", async () => ({}));
    mock.method(Notification, "findOne", async () => null);
    const respond = mock.method(assistant, "respond", async () => null);
    const res = await request(app).post(`/api/chat/sessions/${SESSION_ID}/messages`)
      .set("Authorization", `Bearer ${FAMILY}`).send({ text: "@ISD comment se passe le paiement ?" });
    assert.equal(res.status, 201);
    assert.equal(res.body.assistant, true);
    assert.equal(created[0].visibleTo, "family");
    assert.equal(created[0].meta.kind, "assistant_question");
    assert.equal(notifs.mock.callCount(), 0);
    assert.equal(respond.mock.callCount(), 1);
    assert.deepEqual(respond.mock.calls[0].arguments.slice(2, 5), ["family", FAMILY_ID, "@ISD comment se passe le paiement ?"]);
  });

  test("question pendant une chaîne de chiffres ouverte : reste privée, non masquée, non notifiée", async () => {
    const session = fakeSession({ contactMemory: { family: [], provider: [], chains: { family: { at: new Date(), n: 0, digits: "07", struck: false } } } });
    const before = session.lastMessageAt;
    mock.method(ChatSession, "findById", async () => session);
    const created = [];
    mock.method(ChatMessage, "create", async (d) => { const m = { _id: `m${created.length}`, createdAt: new Date(), ...d }; created.push(m); return m; });
    const notifs = mock.method(Notification, "create", async () => ({}));
    mock.method(Notification, "findOne", async () => null);
    const respond = mock.method(assistant, "respond", async () => null);
    const res = await request(app).post(`/api/chat/sessions/${SESSION_ID}/messages`)
      .set("Authorization", `Bearer ${FAMILY}`).send({ text: "@ISD je paie 2 enfants 150000, est-ce normal ?" });
    assert.equal(res.status, 201);
    assert.equal(created.length, 1);
    assert.equal(created[0].visibleTo, "family");
    assert.equal(created[0].message, "@ISD je paie 2 enfants 150000, est-ce normal ?");
    assert.equal(notifs.mock.callCount(), 0);
    assert.equal(respond.mock.callCount(), 1);
    assert.equal(session.lastMessageAt, before); // la discussion ne remonte pas chez l'autre partie
  });

  test("message ordinaire : inchangé (visible des deux, notifié), pas d'assistante", async () => {
    const session = fakeSession();
    mock.method(ChatSession, "findById", async () => session);
    const created = [];
    mock.method(ChatMessage, "create", async (d) => { const m = { _id: `m${created.length}`, createdAt: new Date(), ...d }; created.push(m); return m; });
    const notifs = mock.method(Notification, "create", async () => ({}));
    mock.method(Notification, "findOne", async () => null);
    const respond = mock.method(assistant, "respond", async () => null);
    const res = await request(app).post(`/api/chat/sessions/${SESSION_ID}/messages`)
      .set("Authorization", `Bearer ${FAMILY}`).send({ text: "Bonjour, à quelle heure ?" });
    assert.equal(res.status, 201);
    assert.equal(res.body.assistant, false);
    assert.equal(created[0].visibleTo, undefined);
    assert.equal(notifs.mock.callCount(), 1);
    assert.equal(respond.mock.callCount(), 0);
  });

  for (const text of ["@ISD mon numéro est 07 08 09 10 11", "@ISD écris-moi sur @koffi_225", "@isd.ci"]) test(`question avec des coordonnées bloquée (« ${text} »), pas d'assistante`, async () => {
    const session = fakeSession();
    mock.method(ChatSession, "findById", async () => session);
    mock.method(ChatMessage, "create", async (d) => ({ _id: "m", createdAt: new Date(), ...d }));
    mock.method(Notification, "create", async () => ({}));
    mock.method(Notification, "findOne", async () => null);
    const sanctions = require("../services/sanctions");
    mock.method(sanctions, "recordAttempt", async () => null);
    const respond = mock.method(assistant, "respond", async () => null);
    const res = await request(app).post(`/api/chat/sessions/${SESSION_ID}/messages`)
      .set("Authorization", `Bearer ${FAMILY}`).send({ text });
    assert.equal(res.status, 200);
    assert.equal(res.body.blocked, true);
    assert.equal(respond.mock.callCount(), 0);
  });
});

// ================================
// RELANCES
// ================================
describe("Relances de l'assistante", () => {
  const now = new Date("2026-12-01T10:00:00Z");
  let logs;
  let setting;
  beforeEach(() => {
    logs = new Set();
    // Relances mises en service bien avant `now`, sauf test contraire.
    setting = { key: "assistantReminders", value: { since: new Date("2026-01-01T00:00:00Z") } };
    mock.method(Setting, "findOneAndUpdate", (filter, update) => {
      if (!setting) setting = { key: filter.key, ...update.$setOnInsert };
      return q(setting);
    });
    mock.method(SchedulerLock, "findOneAndUpdate", () => q({ owner: require("../services/assistantScheduler").OWNER }));
    mock.method(SchedulerLock, "updateOne", async () => ({}));
    mock.method(ReminderLog, "create", async ({ key }) => {
      if (logs.has(key)) { const e = new Error("dup"); e.code = 11000; throw e; }
      logs.add(key);
    });
  });
  const setupTick = (sessions, offers, boost = []) => {
    mock.method(ChatSession, "find", () => q(sessions));
    mock.method(ChatSession, "updateOne", async () => ({}));
    // Deux requêtes : offres des discussions (par _id) et offres sans candidature (par statut).
    mock.method(Offer, "find", (filter) => q(filter.status ? boost : offers));
    mock.method(Invoice, "find", () => q([]));
    mock.method(Contract, "find", () => q([]));
    const created = [];
    mock.method(ChatMessage, "create", async (d) => { const m = { _id: `m${created.length}`, createdAt: now, ...d }; created.push(m); return m; });
    const notifs = mock.method(Notification, "create", async () => ({}));
    return { created, notifs };
  };

  test("dueIndex : 24 h puis 72 h, rien avant ni après 7 jours, rien sans personne qui doit agir", () => {
    const sit = (h) => ({ step: "salary_reply", actor: "family", since: new Date(now.getTime() - h * HOUR) });
    assert.equal(scheduler.dueIndex(sit(10), now), -1);
    assert.equal(scheduler.dueIndex(sit(25), now), 0);
    assert.equal(scheduler.dueIndex(sit(80), now), 1);
    assert.equal(scheduler.dueIndex(sit(24 * 8), now), -1);
    assert.equal(scheduler.dueIndex({ step: "invoice_check", actor: null, since: sit(30).since }, now), -1);
  });

  test("étape en attente depuis 25 h : une relance à la partie concernée, jamais deux fois", async () => {
    const agreed = new Date(now.getTime() - 25 * HOUR);
    const session = fakeSession({ status: "discussion" });
    const offer = offerDoc({ missionAgreed: { family: agreed, provider: null } });
    const { created, notifs } = setupTick([session], [offer]);
    const r1 = await scheduler.tick(null, now, { force: true });
    assert.equal(r1.sent, 1);
    assert.equal(created[0].visibleTo, "provider");
    assert.equal(created[0].meta.kind, "assistant_reminder");
    assert.match(created[0].message, /Je suis d'accord sur la mission/);
    assert.match(created[0].message, /@ISD/);
    assert.equal(notifs.mock.callCount(), 1);
    assert.equal(notifs.mock.calls[0].arguments[0].userId, PROVIDER_ID);
    const r2 = await scheduler.tick(null, now, { force: true });
    assert.equal(r2.sent, 0);
    assert.equal(created.length, 1);
  });

  test("dueIndex : attente commencée avant la mise en service, jamais relancée", () => {
    const started = new Date(now.getTime() - 48 * HOUR);
    const sit = (h) => ({ step: "salary_reply", actor: "family", since: new Date(now.getTime() - h * HOUR) });
    assert.equal(scheduler.dueIndex(sit(50), now, started), -1);
    assert.equal(scheduler.dueIndex(sit(30), now, started), 0);
  });

  test("premier passage : mise en service enregistrée, anciennes attentes ignorées, nouvelles relancées ensuite", async () => {
    setting = null; // jamais lancé
    const old = new Date(now.getTime() - 30 * HOUR);
    const { created } = setupTick([fakeSession({ status: "discussion" })], [offerDoc({ missionAgreed: { family: old } })]);
    const r1 = await scheduler.tick(null, now, { force: true });
    assert.equal(r1.sent, 0);
    assert.equal(new Date(setting.value.since).getTime(), now.getTime());
    // Deux jours plus tard : l'ancienne attente reste ignorée (date de mise en service conservée).
    const later = new Date(now.getTime() + 48 * HOUR);
    const r2 = await scheduler.tick(null, later, { force: true });
    assert.equal(r2.sent, 0);
    assert.equal(new Date(setting.value.since).getTime(), now.getTime());
    assert.equal(created.length, 0);
  });

  test("nouvelle attente après la mise en service : relancée", async () => {
    setting = { key: "assistantReminders", value: { since: new Date(now.getTime() - 48 * HOUR) } };
    const agreed = new Date(now.getTime() - 25 * HOUR);
    const { created } = setupTick([fakeSession({ status: "discussion" })], [offerDoc({ missionAgreed: { family: agreed } })]);
    const r = await scheduler.tick(null, now, { force: true });
    assert.equal(r.sent, 1);
    assert.equal(created[0].visibleTo, "provider");
  });

  test("offre sans candidature depuis 48 h : la famille est relancée une seule fois", async () => {
    const offer = { _id: OFFER_ID, family: FAMILY_ID };
    const { notifs } = setupTick([], [], [offer]);
    const r1 = await scheduler.tick(null, now, { force: true });
    assert.equal(r1.boosted, 1);
    assert.equal(notifs.mock.callCount(), 1);
    const n = notifs.mock.calls[0].arguments[0];
    assert.equal(n.userId, FAMILY_ID);
    assert.equal(n.metadata.offerId, OFFER_ID);
    const r2 = await scheduler.tick(null, now, { force: true });
    assert.equal(r2.boosted, undefined);
    assert.equal(notifs.mock.callCount(), 1);
  });

  test("offres sans candidature : seulement celles publiées après la mise en service", async () => {
    const started = new Date(now.getTime() - 24 * HOUR);
    setting = { key: "assistantReminders", value: { since: started } };
    let filter = null;
    setupTick([], [], []);
    mock.method(Offer, "find", (f) => { if (f.status) filter = f; return q([]); });
    await scheduler.tick(null, now, { force: true });
    assert.equal(filter.createdAt.$gte.getTime(), started.getTime());
    assert.equal(filter.createdAt.$lte.getTime(), now.getTime() - 48 * HOUR);
    assert.equal(filter.targetProvider, null);
  });

  test("la nuit : aucune relance", async () => {
    const { created } = setupTick([fakeSession({ status: "discussion" })], [offerDoc({ missionAgreed: { family: new Date(now.getTime() - 30 * HOUR) } })]);
    const r = await scheduler.tick(null, new Date("2026-12-01T22:00:00Z"), { force: true });
    assert.equal(r.ran, false);
    assert.equal(created.length, 0);
  });
});
