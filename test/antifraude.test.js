// Anti-fraude coordonnées : masquage, compteur unifié, échelle de sanctions, comptes restreints
// et bannis, liste d'interdiction, Espace ISD, photo de profil (lecture locale), facture recalculée.
// Aucune base : modèles simulés (comme les autres tests).
const { test, describe, afterEach, after, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const bcrypt = require("bcryptjs");
const User = require("../models/User");
const Report = require("../models/Report");
const Notification = require("../models/Notification");
const Blocklist = require("../models/Blocklist");
const AdminLog = require("../models/AdminLog");
const Offer = require("../models/Offer");
const Invoice = require("../models/Invoice");
const IdentityCheck = require("../models/IdentityCheck");
const { ChatSession, ChatMessage } = require("../models/Chat");
const { maskContacts, screenContact } = require("../validators/contact");
const sanctions = require("../services/sanctions");
const blocklist = require("../services/blocklist");
const photoScan = require("../services/photoScan");
const payment = require("../services/payment");
const { computeFee, DEFAULT_PRICING } = require("../services/pricing");
const throttle = require("../services/loginThrottle");
const { tokenFor, buildApp } = require("./helpers");
const img = require("./support/textImage");

const app = buildApp();
const USER_ID = "64b0000000000000000000a7";
const ADMIN_ID = "64b0000000000000000000e7";
const OFFER_ID = "64b0000000000000000000b7";
const NANNY = tokenFor(USER_ID, "nanny");
const FAMILY = tokenFor(USER_ID, "family");
const ADMIN = tokenFor(ADMIN_ID, "family");
const HOUR = 3600 * 1000;

const q = (doc) => {
  const o = { select: () => o, sort: () => o, skip: () => o, limit: () => o, populate: () => o, lean: async () => doc };
  o.then = (res, rej) => Promise.resolve(doc).then(res, rej);
  return o;
};
const as = (method, url, token, body) => {
  const r = request(app)[method](url).set("Authorization", `Bearer ${token}`);
  return body ? r.send(body) : r;
};
// Compteur simulé : findByIdAndUpdate renvoie l'état après incrément.
const counter = (state) => mock.method(User, "findByIdAndUpdate", (id, update) => q({
  _id: id, fraudAttempts: (state.fraudAttempts || 0) + (update?.$inc?.fraudAttempts || 0),
  contactStrikes: (state.contactStrikes || 0) + (update?.$inc?.contactStrikes || 0), sanctionLevel: state.sanctionLevel || 0,
}));
const quiet = () => {
  const reports = mock.method(Report, "create", async (d) => d);
  reports.notifs = mock.method(Notification, "create", async () => ({}));
  return reports;
};

const { registerLimiter, profileLimiter } = require("../routes/authRoutes");
const { limiters: offerLimiters } = require("../routes/offerRoutes");
const reset = () => {
  mock.restoreAll(); sanctions.clearCache(); throttle.reset(); registerLimiter.reset(); profileLimiter.reset();
  Object.values(offerLimiters).forEach((l) => l.reset());
};
after(() => photoScan.shutdown());

describe("Masquage des coordonnées", () => {
  afterEach(reset);
  test("seuls les numéros sont masqués par « ••• », le reste est gardé", () => {
    assert.equal(maskContacts("Appelez-moi au 07 09 10 25 24 merci"), "Appelez-moi au ••• merci");
    assert.equal(maskContacts("Ｏ７ ０９ １０ ２５ ２４ fin"), "••• fin");
    assert.equal(maskContacts("zéro sept zéro neuf dix vingt-cinq vingt-quatre"), "•••");
    // Email, lien, réseau : pas masqués (le champ est refusé, voir ci-dessous)
    assert.equal(maskContacts("Mon email : aya.k@gmail.com"), "Mon email : aya.k@gmail.com");
    assert.equal(screenContact("Appelez le 0709102524.").value, "Appelez le •••.");
    assert.equal(maskContacts("Nounou depuis 8 ans, 60 000 FCFA par mois, née le 12/05/1995"), "Nounou depuis 8 ans, 60 000 FCFA par mois, née le 12/05/1995");
  });

  test("déguisement non localisable : refus", () => {
    assert.deepEqual(screenContact("Écris au 07a09b10c25d24"), { value: undefined, masked: false, refused: true });
    assert.equal(screenContact("w h a t s a p p moi").refused, true);
    assert.equal(screenContact("Bonjour, je garde des enfants").masked, false);
  });

  test("une seule tentative par requête, même avec plusieurs champs masqués", async () => {
    const fn = mock.method(User, "findByIdAndUpdate", (id, update) => {
      if (update.$inc) return q({ _id: id, fraudAttempts: 1, contactStrikes: 1 });
      return q({ _id: id, role: "nanny", ...update.$set });
    });
    mock.method(User, "findById", () => q({ _id: USER_ID, firstName: "A", lastName: "B", photo: "" }));
    mock.method(IdentityCheck, "updateMany", async () => ({ modifiedCount: 0 }));
    quiet();
    const res = await as("put", "/api/auth/profile", NANNY, { bio: "Appelez le 0709102524", skills: ["Cuisine", "05 01 02 03 04"], commune: "Cocody" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.user.bio, "Appelez le •••");
    assert.deepEqual(res.body.user.skills, ["Cuisine"]); // élément réduit à « ••• » : retiré
    const strikes = fn.mock.calls.filter((c) => c.arguments[1].$inc);
    assert.equal(strikes.length, 1);
    const entry = strikes[0].arguments[1].$push.fraudLog.$each[0];
    assert.equal(entry.source, "profile");
    assert.deepEqual(entry.fields, ["bio", "skills"]);
    assert.doesNotMatch(entry.excerpt, /0709102524|05 01 02/); // extrait masqué
    assert.deepEqual(res.body.moderation, {
      masked: true, refused: false, fields: ["bio", "skills"], attempts: 1, sanction: null,
      warning: `${sanctions.ALERT} Avertissement 1/3`,
    });
  });

  test("inscription : ville, commune et matières masquées, nom avec coordonnées refusé", async () => {
    mock.method(Blocklist, "exists", async () => null);
    mock.method(User, "findOne", async () => null);
    const create = mock.method(User, "create", async (d) => ({ _id: USER_ID, ...d }));
    counter({});
    quiet();
    const base = { lastName: "Kouassi", email: "aya@exemple.ci", password: "motdepasse1", role: "tutor", phone: "+2250712345678", city: "Abidjan" };
    const res = await request(app).post("/api/auth/register").send({ ...base, firstName: "Aya", commune: "Cocody, tél 0709102524", subjects: ["Maths", "0501020304"], serviceType: "nanny" });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const saved = create.mock.calls[0].arguments[0];
    assert.equal(saved.commune, "Cocody, tél •••");
    assert.deepEqual(saved.subjects, ["Maths"]);
    assert.equal(saved.phone, "+2250712345678"); // lu par readPhone
    assert.equal(saved.serviceType, "tutor"); // toujours celui du profil
    assert.equal(res.body.moderation.attempts, 1);
    assert.equal(res.body.user.fraudAttempts, 1);
    for (const [body, field] of [[{ ...base, firstName: "Aya whatsapp" }, "firstName"], [{ ...base, firstName: "Aya2" }, "firstName"],
      [{ ...base, firstName: "Aya", phone: "12345" }, "phone"], [{ ...base, firstName: "Aya", role: "admin" }, "role"],
      [{ ...base, firstName: "Aya", subjects: ["insta : aya.k"] }, "subjects"], [{ ...base, firstName: "Aya", city: "Abidjan 07 07 07", commune: "07 07" }, "city"]]) {
      const bad = await request(app).post("/api/auth/register").send(body);
      assert.equal(bad.status, 400, JSON.stringify(body));
      assert.ok(bad.body.errors[field], field);
    }
  });
});

describe("Échelle de sanctions", () => {
  afterEach(reset);
  test("tentatives 1 et 2 : avertissements, aucune sanction", async () => {
    counter({ fraudAttempts: 1 });
    const upd = mock.method(User, "updateOne", async () => ({ modifiedCount: 1 }));
    quiet();
    const r = await sanctions.recordAttempt(USER_ID, { source: "chat", excerpt: "x" });
    assert.equal(r.attempts, 2);
    assert.equal(r.sanction, null);
    assert.equal(r.warning, `${sanctions.ALERT} Avertissement 2/3`);
    assert.equal(upd.mock.callCount(), 0);
  });

  test("3e tentative : restreint 72 h ; 6e : restreint 72 h ; 9e : bannissement à confirmer", async () => {
    const now = new Date("2026-12-01T10:00:00Z");
    for (const [before, level] of [[2, 1], [5, 2], [8, 3]]) {
      mock.restoreAll();
      counter({ fraudAttempts: before, sanctionLevel: level - 1 });
      const upd = mock.method(User, "updateOne", async () => ({ modifiedCount: 1 }));
      const reports = quiet();
      const { notifs } = reports;
      const r = await sanctions.recordAttempt(USER_ID, { source: "offer", excerpt: "x" }, now);
      assert.equal(r.attempts, before + 1);
      assert.equal(r.sanction.level, level);
      const [filter, update] = upd.mock.calls[0].arguments;
      assert.deepEqual(filter, { _id: USER_ID, sanctionLevel: { $lt: level } });
      if (level < 3) {
        assert.equal(r.sanction.type, "restricted");
        assert.equal(update.$set.restrictedUntil.getTime(), now.getTime() + 72 * HOUR);
        assert.equal(r.sanction.until.getTime(), now.getTime() + 72 * HOUR);
        assert.equal(reports.mock.calls.filter((c) => c.arguments[0].kind === "ban_review").length, 0);
      } else {
        assert.equal(r.sanction.type, "ban_pending");
        assert.equal(update.$set.banPending, true);
        assert.equal(r.sanction.until, null);
        const review = reports.mock.calls.find((c) => c.arguments[0].kind === "ban_review");
        assert.ok(review, "signalement ban_review");
        assert.equal(review.arguments[0].against, USER_ID);
      }
      assert.ok(r.warning.startsWith(sanctions.ALERT));
      assert.equal(notifs.mock.calls[0].arguments[0].title, "Compte restreint");
    }
  });

  test("sanction déjà appliquée (requête simultanée) : pas de doublon", async () => {
    counter({ fraudAttempts: 2, sanctionLevel: 0 });
    mock.method(User, "updateOne", async () => ({ modifiedCount: 0 }));
    quiet();
    const r = await sanctions.recordAttempt(USER_ID, { source: "chat" });
    assert.equal(r.sanction, null);
  });
});

describe("Compte restreint", () => {
  afterEach(reset);
  const restrictedFor = (status) => mock.method(sanctions, "loadStatus", async () => status);

  test("403 « restricted » sur les routes d'écriture", async () => {
    const until = new Date(Date.now() + 10 * HOUR);
    restrictedFor({ restrictedUntil: until });
    const offerUrl = `/api/offers/${OFFER_ID}`;
    const calls = [
      ["put", "/api/auth/profile", NANNY, { bio: "Bonjour" }],
      ["post", "/api/offers", FAMILY, { serviceType: "nanny" }],
      ["put", offerUrl, FAMILY, { description: "x" }],
      ["post", `${offerUrl}/apply`, NANNY, {}],
      ["post", `${offerUrl}/applications/${USER_ID}/discuss`, FAMILY, {}],
      ["post", `${offerUrl}/applications/${USER_ID}/mission-agreement`, NANNY, { agree: true }],
      ["post", `${offerUrl}/applications/${USER_ID}/counter`, NANNY, { amount: 50000 }],
      ["post", `${offerUrl}/applications/${USER_ID}/accept`, NANNY, {}],
      ["post", `/api/chat/sessions/${OFFER_ID}/messages`, NANNY, { text: "Bonjour" }],
      ["post", `/api/chat/sessions/${OFFER_ID}/start-date`, NANNY, { date: "2027-01-10" }],
      ["put", `/api/payments/${OFFER_ID}/review`, FAMILY, { rating: 5 }],
    ];
    for (const [method, url, token, body] of calls) {
      const res = await as(method, url, token, body);
      assert.equal(res.status, 403, `${method} ${url}`);
      assert.equal(res.body.code, "restricted");
      assert.equal(res.body.until, until.toISOString());
      assert.match(res.body.message, /^Votre compte est restreint jusqu'au .+ suite à des tentatives de partage de coordonnées\.$/);
    }
  });

  test("paiement et consultation restent permis", async () => {
    restrictedFor({ banPending: true });
    mock.method(Invoice, "findOne", async () => null);
    mock.method(Offer, "findById", () => q(null));
    for (const [method, url, body] of [["get", `/api/payments/${OFFER_ID}`], ["post", `/api/payments/${OFFER_ID}/declare`, { operator: "wave", transactionRef: "ABC12345", proofId: "64b0000000000000000000a9" }]]) {
      const res = await as(method, url, FAMILY, body);
      assert.notEqual(res.body.code, "restricted", url);
      assert.equal(res.status, 404, url); // facture introuvable : la route a bien été atteinte
    }
    mock.method(User, "findById", () => q({ _id: USER_ID, role: "family", firstName: "A", fraudAttempts: 9, sanctionLevel: 3, banPending: true, restrictedUntil: null, bannedAt: null, contactStrikes: 9 }));
    const me = await as("get", "/api/auth/me", FAMILY);
    assert.equal(me.status, 200);
    assert.equal(me.body.user.fraudAttempts, 9);
    assert.equal(me.body.user.sanctionLevel, 3);
    assert.equal(me.body.user.banPending, true);
    assert.equal(me.body.user.restrictedUntil, null);
    assert.equal(me.body.user.restriction.banPending, true);
    assert.equal(me.body.user.bannedAt, undefined);
    assert.equal(me.body.user.contactStrikes, undefined);
  });

  test("restriction expirée : écriture de nouveau permise", async () => {
    restrictedFor({ restrictedUntil: new Date(Date.now() - HOUR) });
    const res = await as("post", "/api/offers", NANNY, {});
    assert.equal(res.status, 403);
    assert.equal(res.body.message, "Réservé aux familles"); // contrôle suivant : la restriction ne bloque plus
  });
});

describe("Liste d'interdiction", () => {
  afterEach(reset);
  test("normalisation du téléphone et de l'email", () => {
    for (const p of ["+225 07 12 34 56 78", "002250712345678", "2250712345678", "07.12.34.56.78"]) assert.equal(blocklist.normalizePhone(p), "0712345678");
    assert.equal(blocklist.normalizeEmail(" A.Ya+pro@GMAIL.com "), "aya@gmail.com");
    assert.equal(blocklist.normalizeEmail("a.ya@googlemail.com"), "aya@gmail.com");
    assert.equal(blocklist.normalizeEmail("a.ya+x@exemple.ci"), "a.ya@exemple.ci");
    const [phone, email] = blocklist.entriesFor({ phone: "+2250712345678", email: "aya@gmail.com" });
    assert.match(phone.hash, /^[0-9a-f]{64}$/);
    assert.ok(!phone.hash.includes("0712345678") && !email.hash.includes("aya"));
  });
});

describe("Espace ISD : sanctions", () => {
  afterEach(reset);
  const target = (extra = {}) => ({
    _id: USER_ID, firstName: "Aya", lastName: "Kouassi", role: "nanny", phone: "+2250712345678", email: "aya@gmail.com",
    isAdmin: false, fraudAttempts: 9, sanctionLevel: 3, restrictedUntil: null, banPending: true, bannedAt: null,
    fraudLog: [{ source: "chat", at: new Date(), fields: ["text"], excerpt: "Appelle le 07a09b10c25d24" }],
    saves: 0, async save() { this.saves += 1; },
    toObject() { const { save, toObject, saves, ...rest } = this; return rest; },
    ...extra,
  });
  const setup = (doc) => {
    mock.method(User, "findById", (id) => (String(id) === ADMIN_ID ? q({ _id: ADMIN_ID, isAdmin: true, twoFactorEnabled: false }) : { select: async () => doc }));
    const logs = mock.method(AdminLog, "create", async (d) => d);
    const handled = mock.method(Report, "updateMany", async () => ({}));
    return { logs, handled };
  };

  test("liste des comptes sanctionnés avec l'historique des tentatives masqué", async () => {
    mock.method(User, "findById", () => q({ _id: ADMIN_ID, isAdmin: true }));
    let filter;
    mock.method(User, "find", (f) => { filter = f; return q([target()]); });
    mock.method(User, "countDocuments", async () => 1);
    const res = await as("get", "/api/admin/sanctions?status=ban_pending", ADMIN);
    assert.equal(res.status, 200);
    assert.deepEqual(filter, { banPending: true, bannedAt: null });
    const u = res.body.users[0];
    assert.equal(u.state, "ban_pending");
    assert.equal(u.attempts[0].sourceLabel, "message dans une discussion");
    assert.doesNotMatch(u.attempts[0].excerpt, /\d/);
    assert.equal(u.fraudLog, undefined);
    assert.deepEqual(res.body.counts, { ban_pending: 1, restricted: 1, banned: 1 });
  });

  test("confirmer le bannissement → connexion refusée, jetons refusés, inscription refusée (variantes)", async () => {
    const doc = target();
    const { logs, handled } = setup(doc);
    const stored = new Set();
    mock.method(Blocklist, "updateOne", async (f) => { stored.add(f.hash); return {}; });
    const res = await as("post", `/api/admin/sanctions/${USER_ID}/ban`, ADMIN, { note: "Fraude répétée" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.user.state, "banned");
    assert.ok(doc.bannedAt instanceof Date);
    assert.equal(doc.banPending, false);
    assert.equal(stored.size, 2); // téléphone + email, en HMAC
    assert.equal(logs.mock.calls[0].arguments[0].action, "user_banned");
    assert.equal(handled.mock.calls[0].arguments[0].kind, "ban_review");

    // Connexion refusée
    mock.restoreAll();
    const password = await bcrypt.hash("motdepasse1", 4);
    const findOne = mock.method(User, "findOne", async () => ({ _id: USER_ID, email: "aya@gmail.com", password, role: "nanny", bannedAt: doc.bannedAt }));
    const login = await request(app).post("/api/auth/login").send({ email: "aya@gmail.com", password: "motdepasse1" });
    assert.equal(login.status, 403);
    assert.deepEqual(login.body, { code: "banned", message: "Ce compte a été fermé pour non-respect des règles d'ISD." });

    // Jeton existant refusé
    const banned = mock.method(sanctions, "loadStatus", async () => ({ bannedAt: doc.bannedAt }));
    const me = await as("get", "/api/auth/me", NANNY);
    assert.equal(me.status, 401);
    assert.equal(me.body.code, "banned");

    // Inscription avec le même téléphone ou le même email (variantes normalisées)
    mock.method(Blocklist, "exists", async (f) => (f.hash.$in.some((h) => stored.has(h)) ? { _id: "x" } : null));
    findOne.mock.mockImplementation(async () => null);
    const create = mock.method(User, "create", async (d) => ({ _id: "64b0000000000000000000f9", ...d }));
    const base = { firstName: "Awa", lastName: "Koné", password: "motdepasse1", role: "family", city: "Abidjan" };
    for (const body of [
      { ...base, email: "nouvelle@exemple.ci", phone: "07 12 34 56 78" },
      { ...base, email: "nouvelle@exemple.ci", phone: "00225 0712345678" },
      { ...base, email: "A.Y.A+nouveau@GMAIL.com", phone: "0501020304" },
      { ...base, email: "aya@googlemail.com", phone: "0501020304" },
    ]) {
      const r = await request(app).post("/api/auth/register").send(body);
      assert.equal(r.status, 403, JSON.stringify(body));
      assert.deepEqual(r.body, { code: "blocked_identity", message: "Inscription impossible avec ces informations. Contactez le support si besoin." });
    }
    assert.equal(create.mock.callCount(), 0);
    // Changement de téléphone vers un numéro interdit
    sanctions.clearCache();
    banned.mock.mockImplementation(async () => null);
    mock.method(User, "findById", () => q({ _id: "64b0000000000000000000f9", phone: "+2250101010101", photo: "" }));
    const p = await as("put", "/api/auth/profile", FAMILY, { phone: "07 12 34 56 78" });
    assert.equal(p.status, 400);
    assert.equal(p.body.code, "blocked_identity");
  });

  test("débannir : retiré de la liste d'interdiction, journalisé", async () => {
    const doc = target({ bannedAt: new Date(), banPending: false });
    const { logs } = setup(doc);
    const del = mock.method(Blocklist, "deleteMany", async () => ({ deletedCount: 2 }));
    const res = await as("post", `/api/admin/sanctions/${USER_ID}/unban`, ADMIN, {});
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.message, "Compte rétabli");
    assert.equal(doc.bannedAt, null);
    // Uniquement les entrées de CE compte
    assert.deepEqual(del.mock.calls[0].arguments[0], { user: USER_ID });
    assert.equal(logs.mock.calls[0].arguments[0].action, "user_unbanned");
    assert.equal((await as("post", `/api/admin/sanctions/${USER_ID}/unban`, ADMIN, {})).status, 409);
  });

  test("lever la restriction ; refus pour soi-même ou un administrateur", async () => {
    const doc = target();
    const { logs } = setup(doc);
    const emitted = [];
    app.set("io", { to: (room) => ({ emit: (event, payload) => emitted.push({ room, event, payload }) }) });
    const notifs = mock.method(Notification, "create", async (d) => d);
    const res = await as("post", `/api/admin/sanctions/${USER_ID}/lift`, ADMIN, { note: "Malentendu" });
    app.set("io", undefined);
    assert.equal(res.status, 200);
    assert.equal(doc.banPending, false);
    assert.equal(logs.mock.calls[0].arguments[0].action, "restriction_lifted");
    // Prévenu en temps réel et par notification
    assert.deepEqual(emitted, [{ room: `user:${USER_ID}`, event: "user:safety", payload: { restrictedUntil: null, banPending: false, bannedAt: null } }]);
    assert.equal(notifs.mock.calls[0].arguments[0].title, "Restriction levée");
    assert.equal((await as("post", `/api/admin/sanctions/${USER_ID}/lift`, ADMIN, {})).status, 409);
    mock.restoreAll();
    setup(target({ isAdmin: true }));
    assert.equal((await as("post", `/api/admin/sanctions/${USER_ID}/ban`, ADMIN, {})).status, 403);
    assert.equal((await as("post", `/api/admin/sanctions/${ADMIN_ID}/ban`, ADMIN, {})).status, 403);
  });
});

describe("Facture : filet de sécurité « prix convenu »", () => {
  afterEach(reset);
  const P = { ...DEFAULT_PRICING };
  const invoice = (extra = {}) => ({
    _id: "64b0000000000000000000f7", offerId: OFFER_ID, family: USER_ID, provider: "64b0000000000000000000c7", reference: "ISD-J9ZAQL",
    status: "pending", amount: 6000, breakdown: { agreedPrice: 60000, unit: "month" }, declaration: {}, declarationCount: 0, gateway: {},
    saves: 0, async save() { this.saves += 1; }, ...extra,
  });
  const setup = () => {
    mock.method(Offer, "findById", () => q({ _id: OFFER_ID, agreedPrice: 55000, agreedUnit: "month", duration: "long" }));
    const session = { _id: "64b0000000000000000000d7", offerId: OFFER_ID, familyId: USER_ID, providerId: "64b0000000000000000000c7" };
    mock.method(ChatSession, "findOne", async () => session);
    return mock.method(ChatMessage, "create", async (d) => d);
  };

  test("facture à payer, prix différent : recalculée (barème inchangé) + message système", async () => {
    const msgs = setup();
    const inv = await payment.refreshInvoice(invoice());
    const expected = computeFee({ agreedPrice: 55000, unit: "month", duration: "long", waived: false }, P);
    assert.equal(inv.amount, expected.amount);
    assert.equal(inv.breakdown.agreedPrice, 55000);
    assert.equal(inv.saves, 1);
    assert.match(msgs.mock.calls[0].arguments[0].message, /^🧾 Facture ISD mise à jour : .+ \(salaire convenu : 55\s000\sFCFA par mois, référence ISD-J9ZAQL\)\.$/);
    // Déjà à jour : rien à faire
    const again = await payment.refreshInvoice(inv);
    assert.equal(again.saves, 1);
  });

  test("jamais pour une facture déclarée, payée, offerte, refusée ou en paiement en ligne", async () => {
    setup();
    for (const extra of [{ status: "submitted" }, { status: "paid" }, { status: "waived" }, { status: "rejected" },
      { declaration: { transactionRef: "ABC123" } }, { gateway: { transactionId: "ISD-1" } }]) {
      const inv = await payment.refreshInvoice(invoice(extra));
      assert.equal(inv.saves, 0, JSON.stringify(extra));
      assert.equal(inv.amount, 6000);
    }
  });

  test("GET /api/payments/:offerId renvoie la facture recalculée", async () => {
    setup();
    const inv = invoice();
    mock.method(Invoice, "findOne", async () => inv);
    const res = await as("get", `/api/payments/${OFFER_ID}`, FAMILY);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.invoice.breakdown.agreedPrice, 55000);
    assert.equal(res.body.invoice.amount, computeFee({ agreedPrice: 55000, unit: "month", duration: "long" }, P).amount);
  });
});

describe("Photo de profil : lecture locale du texte et des QR", () => {
  afterEach(reset);
  const mockProfile = () => {
    const fn = mock.method(User, "findByIdAndUpdate", (id, update) => q(update.$inc ? { _id: id, fraudAttempts: 1, contactStrikes: 1 } : { _id: id, role: "nanny", ...update.$set }));
    mock.method(User, "findById", () => q({ _id: USER_ID, firstName: "A", lastName: "B", photo: "", isVerified: false }));
    mock.method(User, "updateOne", async () => ({ modifiedCount: 1 }));
    mock.method(IdentityCheck, "updateMany", async () => ({ modifiedCount: 0 }));
    return { fn, reports: quiet() };
  };
  const saved = (fn) => fn.mock.calls.filter((c) => c.arguments[1].$set?.photo !== undefined);

  test("photo avec un numéro écrit : refusée, tentative comptée, ancienne photo gardée", async () => {
    const { fn } = mockProfile();
    const photo = img.dataUri(img.toPng(img.textBitmap("07 09 10 25 24")), "png");
    const res = await as("put", "/api/auth/profile", NANNY, { photo });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.code, "photo_contact");
    assert.equal(res.body.errors.photo, "Photo refusée : elle contient un numéro, un email, un réseau social ou un code QR.");
    assert.equal(res.body.moderation.refused, true);
    assert.deepEqual(res.body.moderation.fields, ["photo"]);
    assert.equal(saved(fn).length, 0);
    const strike = fn.mock.calls.find((c) => c.arguments[1].$inc);
    assert.equal(strike.arguments[1].$push.fraudLog.$each[0].source, "photo");
  });

  test("photo avec un code QR : refusée", async () => {
    mockProfile();
    const qr = await require("qrcode").toBuffer("https://wa.me/2250709102524");
    const res = await as("put", "/api/auth/profile", NANNY, { photo: img.dataUri(qr, "png") });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "photo_contact");
  });

  test("photo propre : acceptée, aucune tentative", async () => {
    const { fn, reports } = mockProfile();
    const photo = img.dataUri(img.toJpeg(img.plainBitmap()), "jpeg");
    const res = await as("put", "/api/auth/profile", NANNY, { photo });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.moderation, undefined);
    assert.equal(saved(fn).length, 1);
    assert.equal(fn.mock.calls.filter((c) => c.arguments[1].$inc).length, 0);
    assert.equal(reports.mock.callCount(), 0);
  });

  test("panne de la lecture automatique : photo acceptée, signalement photo_review", async () => {
    const { fn, reports } = mockProfile();
    mock.method(photoScan, "scan", async () => ({ result: "ocr_failed", error: "délai dépassé" }));
    const photo = img.dataUri(img.toJpeg(img.plainBitmap()), "jpeg");
    const res = await as("put", "/api/auth/profile", NANNY, { photo });
    assert.equal(res.status, 200);
    const [write] = saved(fn);
    assert.equal(write.arguments[1].$set.photoStatus, "pending_review"); // cachée aux autres
    assert.equal(write.arguments[1].$set.photoPrevious, ""); // ancienne photo gardée pour un refus
    assert.equal(res.body.user.photoStatus, "pending_review");
    assert.match(res.body.notice, /en vérification/);
    assert.equal(reports.mock.calls[0].arguments[0].kind, "photo_review");
    assert.equal(fn.mock.calls.filter((c) => c.arguments[1].$inc).length, 0);
  });

  test("détection du texte lu : formes nettes seulement (pas de faux positifs sur le bruit)", () => {
    assert.deepEqual(photoScan.detectText("Appelez 07 O9 1O 25 24"), ["phone"]);
    assert.ok(photoScan.detectText("aya.k@gmail.com").includes("email"));
    assert.deepEqual(photoScan.detectText("facebook"), ["social"]);
    assert.deepEqual(photoScan.detectText("@aya_nounou"), ["handle"]);
    assert.deepEqual(photoScan.detectText("— _\na\nwa ig\n12 05"), []);
  });
});

describe("Réservations liées à une offre conclue : salaire de l'accord", () => {
  afterEach(reset);
  const bookingApp = () => {
    const express = require("express");
    const a = express();
    a.use(express.json());
    a.set("onlineUsers", new Map());
    a.use("/api/bookings", require("../routes/bookingRoutes"));
    return a;
  };
  const Booking = require("../models/Booking");

  test("création : prix et unité pris de l'offre, jamais du client", async () => {
    require("../routes/bookingRoutes").bookingLimiter.reset();
    mock.method(User, "findById", () => q({ _id: "64b0000000000000000000c7", role: "nanny" }));
    mock.method(Offer, "findById", () => q({ _id: OFFER_ID, family: USER_ID, agreedPrice: 55000, agreedUnit: "day" }));
    const create = mock.method(Booking, "create", async (d) => ({ _id: "b1", ...d }));
    const res = await request(bookingApp()).post("/api/bookings").set("Authorization", `Bearer ${FAMILY}`)
      .send({ providerId: "64b0000000000000000000c7", type: "nanny", city: "Abidjan", price: 60000, pricingType: "month", offerId: OFFER_ID });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(create.mock.calls[0].arguments[0].price, 55000);
    assert.equal(create.mock.calls[0].arguments[0].pricingType, "day");
    assert.equal(new Booking({ familyId: USER_ID, providerId: USER_ID, serviceType: "nanny", city: "A", price: 1, pricingType: "day" }).validateSync()?.errors?.pricingType, undefined);
    // Offre d'une autre famille : refus
    mock.restoreAll();
    mock.method(User, "findById", () => q({ _id: "64b0000000000000000000c7", role: "nanny" }));
    mock.method(Offer, "findById", () => q({ _id: OFFER_ID, family: ADMIN_ID, agreedPrice: 55000 }));
    const other = await request(bookingApp()).post("/api/bookings").set("Authorization", `Bearer ${FAMILY}`).send({ providerId: "64b0000000000000000000c7", city: "Abidjan", offerId: OFFER_ID, price: 1 });
    assert.equal(other.status, 404);
  });

  test("liste : salaire de l'accord affiché à la place du prix enregistré", async () => {
    const rows = [{ _id: "b1", price: 60000, pricingType: "month", offerId: { _id: OFFER_ID, agreedPrice: 55000, agreedUnit: "month", family: USER_ID }, providerId: { firstName: "Aya", lastName: "Kouassi" } }];
    const chainQ = { populate: () => chainQ, then: (r, j) => Promise.resolve(rows).then(r, j) };
    mock.method(Booking, "find", () => chainQ);
    const res = await request(bookingApp()).get("/api/bookings/family").set("Authorization", `Bearer ${FAMILY}`);
    assert.equal(res.status, 200);
    assert.equal(res.body[0].price, 55000);
    assert.equal(res.body[0].offerId, OFFER_ID);
    assert.equal(res.body[0].providerId.lastName, "K.");
  });
});

describe("Connexion : mauvais profil", () => {
  afterEach(reset);
  test("403 avec code « wrong_role »", async () => {
    const password = await bcrypt.hash("motdepasse1", 4);
    mock.method(User, "findOne", async () => ({ _id: USER_ID, email: "aya@exemple.ci", password, role: "nanny" }));
    const res = await request(app).post("/api/auth/login").send({ email: "aya@exemple.ci", password: "motdepasse1", role: "family" });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, "wrong_role");
  });
});

describe("Revue de sécurité : emails, liens et réseaux refusés (pas masqués)", () => {
  afterEach(reset);
  const EXAMPLES = [
    "aya.kouassi at gmail dot com", "Mon insta c'est aya_k", "ayak@yahoo", "tiktok aya", "ayakouassi sur ig",
    "ma page fb: Aya Kouassi", "kouassi.aya(chez)gmail", "aya.kouassi.ci",
    // un masque collé à un identifiant (« _ », « . », chiffres)
    "aya_k 0709102524", "0709102524.aya",
    // nouveaux mots-clés et fautes de frappe
    "linktr.ee/aya", "sur Threads : aya", "faceboook aya", "whatsaap : aya_k",
  ];

  test("chaque exemple : refus du champ, rien de laissé en clair", () => {
    for (const text of EXAMPLES) assert.deepEqual(screenContact(text), { value: undefined, masked: false, refused: true }, text);
  });

  test("profil : refus 400, tentative comptée, objet moderation avec l'alerte", async () => {
    for (const bio of EXAMPLES) {
      reset();
      const fn = counter({});
      mock.method(User, "findById", () => q({ _id: USER_ID, photo: "" }));
      quiet();
      const res = await as("put", "/api/auth/profile", NANNY, { bio });
      assert.equal(res.status, 400, bio);
      assert.match(res.body.errors.bio, /coordonnées/);
      assert.equal(res.body.moderation.refused, true);
      assert.equal(res.body.moderation.masked, false);
      assert.ok(res.body.moderation.warning.startsWith(sanctions.ALERT_REFUSED));
      assert.equal(fn.mock.callCount(), 1, "une seule écriture : le compteur");
      assert.doesNotMatch(fn.mock.calls[0].arguments[1].$push.fraudLog.$each[0].excerpt, /gmail|yahoo|aya_k|\d{4}/);
    }
  });

  test("affichage public : texte retiré s'il contient autre chose qu'un numéro", () => {
    const { maskForDisplay } = require("../validators/contact");
    assert.equal(maskForDisplay("Écrivez à aya.k@gmail.com"), "");
    assert.equal(maskForDisplay("Appelez le 0709102524 svp"), "Appelez le ••• svp");
  });
});

describe("Revue de sécurité : numéro réparti entre plusieurs champs", () => {
  afterEach(reset);
  test("profil : « 07 07 07 » + « 07 07 » (éléments, champs, ou avec le texte enregistré) → refus", async () => {
    for (const [body, stored] of [
      [{ skills: ["07 07 07", "07 07"] }, {}],
      [{ bio: "Disponible 07 07 07", commune: "07 07" }, {}],
      [{ commune: "07 07" }, { bio: "Disponible 07 07 07" }],
    ]) {
      reset();
      const fn = counter({});
      mock.method(User, "findById", () => q({ _id: USER_ID, photo: "", ...stored }));
      quiet();
      const res = await as("put", "/api/auth/profile", NANNY, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.moderation.refused, true);
      assert.equal(fn.mock.callCount(), 1);
    }
  });

  test("offre modifiée : description enregistrée + nouvelle ville → refus", async () => {
    const offer = { _id: OFFER_ID, family: USER_ID, status: "open", serviceType: "tutor", description: "Cours de maths, appelez 05 05 05", city: "Abidjan", subjects: [], async save() { throw new Error("ne doit pas être enregistrée"); } };
    mock.method(Offer, "findById", async () => offer);
    counter({});
    quiet();
    const res = await as("put", `/api/offers/${OFFER_ID}`, FAMILY, { city: "Cocody 05 05" });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.ok(res.body.errors.city);
  });

  test("texte normal avec des âges et des montants : accepté", async () => {
    counter({});
    mock.method(User, "findById", () => q({ _id: USER_ID, photo: "", bio: "Enfants de 2 à 10 ans" }));
    mock.method(User, "findByIdAndUpdate", (id, u) => q({ _id: id, ...u.$set }));
    const res = await as("put", "/api/auth/profile", NANNY, { skills: ["Cuisine"], commune: "Cocody", bio: "60 000 FCFA par mois, 8 ans d'expérience" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  });
});

describe("Revue de sécurité : photos (taille, illisible, file, concurrence)", () => {
  afterEach(reset);
  // JPEG valide dont l'en-tête annonce 8000 × 5400 (≈ 170 Ko au lieu de plusieurs centaines de Mo décodés)
  function hugeHeaderJpeg() {
    const buf = Buffer.from(img.toJpeg(img.plainBitmap(64, 64)));
    for (let i = 2; i < buf.length - 9; i += 1) {
      if (buf[i] === 0xff && buf[i + 1] === 0xc0) { buf.writeUInt16BE(5400, i + 5); buf.writeUInt16BE(8000, i + 7); return buf; }
    }
    throw new Error("SOF introuvable");
  }
  const profile = () => {
    const fn = counter({});
    mock.method(User, "findById", () => q({ _id: USER_ID, photo: "" }));
    quiet();
    return fn;
  };

  test("dimensions lues dans l'en-tête : photo trop grande → 400, non comptée, rien décodé", async () => {
    const fn = profile();
    const res = await as("put", "/api/auth/profile", NANNY, { photo: img.dataUri(hugeHeaderJpeg(), "jpeg") });
    assert.equal(res.status, 400);
    assert.deepEqual([res.body.code, res.body.message], ["photo_too_large", "Photo trop grande : choisissez une image plus petite."]);
    assert.equal(fn.mock.callCount(), 0);
  });

  test("image illisible → 400 « Image illisible. », non comptée", async () => {
    const fn = profile();
    const png = img.toPng(img.textBitmap("07 09 10 25 24")).subarray(0, 60); // en-tête valide, données coupées
    for (const photo of [img.dataUri(png, "png"), `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]).toString("base64")}`]) {
      const res = await as("put", "/api/auth/profile", NANNY, { photo });
      assert.equal(res.status, 400);
      assert.deepEqual([res.body.code, res.body.message], ["photo_unreadable", "Image illisible."]);
    }
    assert.equal(fn.mock.callCount(), 0);
  });

  test("au plus 2 contrôles simultanés : le 3e → busy ; la route répond 503", async () => {
    const buf = img.toPng(img.textBitmap("07 09 10 25 24"));
    const results = await Promise.all([1, 2, 3].map(() => photoScan.scan(buf)));
    assert.deepEqual(results.map((r) => r.result).sort(), ["busy", "contact", "contact"]);
    profile();
    mock.method(photoScan, "scan", async () => ({ result: "busy" }));
    const res = await as("put", "/api/auth/profile", NANNY, { photo: img.dataUri(buf, "png") });
    assert.equal(res.status, 503);
    assert.deepEqual(res.body, { code: "busy", message: "Réessayez dans un instant." });
  });

  test("photo en vérification : jamais montrée aux autres", () => {
    const { maskName, hidePendingPhoto } = require("../utils/names");
    assert.equal(maskName({ firstName: "Aya", lastName: "K", photo: "data:x", photoStatus: "pending_review" }).photo, "");
    assert.equal(hidePendingPhoto({ photo: "data:x", photoStatus: "ok" }).photo, "data:x");
  });

  test("Espace ISD : valider ou refuser une photo en vérification (ancienne rétablie)", async () => {
    const doc = { _id: USER_ID, photo: "data:nouvelle", photoStatus: "pending_review", photoPrevious: "data:ancienne", async save() {} };
    mock.method(User, "findById", (id) => (String(id) === ADMIN_ID ? q({ _id: ADMIN_ID, isAdmin: true }) : { select: async () => doc }));
    const logs = mock.method(AdminLog, "create", async (d) => d);
    const handled = mock.method(Report, "updateMany", async () => ({}));
    const fn = counter({});
    quiet();
    let res = await as("post", `/api/admin/photos/${USER_ID}/reject`, ADMIN, { fraud: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(doc.photo, "data:ancienne");
    assert.equal(doc.photoStatus, "ok");
    assert.equal(logs.mock.calls[0].arguments[0].action, "photo_rejected");
    assert.equal(handled.mock.calls[0].arguments[0].kind, "photo_review");
    assert.equal(fn.mock.callCount(), 1, "refus pour coordonnées : tentative comptée");
    assert.equal((await as("post", `/api/admin/photos/${USER_ID}/approve`, ADMIN, {})).status, 409);
    Object.assign(doc, { photo: "data:nouvelle2", photoStatus: "pending_review", photoPrevious: "data:ancienne" });
    res = await as("post", `/api/admin/photos/${USER_ID}/approve`, ADMIN, {});
    assert.equal(res.status, 200);
    assert.equal(doc.photo, "data:nouvelle2");
    assert.equal(doc.photoStatus, "ok");
    mock.method(User, "find", () => q([{ _id: USER_ID, photoStatus: "pending_review" }]));
    assert.equal((await as("get", "/api/admin/photos", ADMIN)).body.users.length, 1);
  });
});

describe("Revue de sécurité : réservations (ancien parcours)", () => {
  afterEach(reset);
  const bookingApp = () => {
    const express = require("express");
    const a = express();
    a.use(express.json());
    a.use("/api/bookings", require("../routes/bookingRoutes"));
    return a;
  };
  const Booking = require("../models/Booking");
  const PROVIDER = "64b0000000000000000000c7";
  const post = (token, body) => request(bookingApp()).post("/api/bookings").set("Authorization", `Bearer ${token}`).send(body);

  test("familles seulement, vrai prestataire actif, textes contrôlés et comptés", async () => {
    require("../routes/bookingRoutes").bookingLimiter.reset();
    const create = mock.method(Booking, "create", async (d) => ({ _id: "b1", ...d }));
    const base = { providerId: PROVIDER, city: "Abidjan", price: 50000 };
    assert.equal((await post(NANNY, base)).status, 403);
    mock.method(User, "findById", () => q({ _id: PROVIDER, role: "family" }));
    assert.equal((await post(FAMILY, base)).status, 400);
    assert.equal((await post(FAMILY, { ...base, providerId: "x" })).status, 400);
    mock.restoreAll();
    mock.method(Booking, "create", create.mock.restore ? async (d) => ({ _id: "b1", ...d }) : create);
    mock.method(User, "findById", () => q({ _id: PROVIDER, role: "nanny", banPending: true }));
    assert.equal((await post(FAMILY, base)).status, 400, "compte en attente de bannissement");
    mock.restoreAll();
    const create2 = mock.method(Booking, "create", async (d) => ({ _id: "b1", ...d }));
    mock.method(User, "findById", () => q({ _id: PROVIDER, role: "nanny" }));
    counter({});
    quiet();
    let res = await post(FAMILY, { ...base, description: "Écrivez-moi : aya@gmail.com" });
    assert.equal(res.status, 400);
    assert.equal(res.body.moderation.refused, true);
    res = await post(FAMILY, { ...base, description: "Garde le soir, appelez le 0709102524" });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(create2.mock.calls[0].arguments[0].description, "Garde le soir, appelez le •••");
    assert.equal(create2.mock.calls[0].arguments[0].serviceType, "nanny");
    assert.equal(res.body.moderation.masked, true);
  });
});

describe("Revue de sécurité : comptes fermés hors des recherches", () => {
  afterEach(reset);
  test("recherche des familles, vitrine publique et proposition directe excluent bannis et ban_pending", async () => {
    let filter;
    mock.method(User, "find", (f) => { filter = f; return q([]); });
    const nannies = express => request(app).get("/api/nannies?city=Abidjan").set("Authorization", `Bearer ${FAMILY}`);
    assert.equal((await nannies()).status, 200);
    assert.equal(filter.bannedAt, null);
    assert.deepEqual(filter.banPending, { $ne: true });
    require("../routes/publicRoutes").clearCache();
    mock.method(User, "countDocuments", async () => 0);
    await request(app).get("/api/public/providers");
    assert.equal(filter.bannedAt, null);
    assert.deepEqual(filter.banPending, { $ne: true });
    mock.method(User, "findById", () => q({ _id: "64b0000000000000000000c7", role: "nanny", bannedAt: new Date() }));
    const create = mock.method(Offer, "create", async (d) => d);
    const res = await as("post", "/api/offers", FAMILY, { serviceType: "nanny", description: "Garde de deux enfants le soir", duration: "long", city: "Abidjan", targetProvider: "64b0000000000000000000c7" });
    assert.equal(res.status, 400);
    assert.ok(res.body.errors.targetProvider);
    assert.equal(create.mock.callCount(), 0);
  });
});

describe("Revue de sécurité : liste d'interdiction et configuration", () => {
  afterEach(reset);
  test("normalisation renforcée : NFKC, point final du domaine, alias Yahoo", () => {
    assert.equal(blocklist.normalizeEmail("ａｙａ@gmail.com."), "aya@gmail.com");
    assert.equal(blocklist.normalizeEmail("aya-pro@yahoo.fr"), "aya@yahoo.fr");
    assert.equal(blocklist.normalizePhone("０７ １２ ３４ ５６ ７８"), "0712345678");
  });

  test("bannissement : historique des téléphones bloqué aussi, sockets coupés", async () => {
    const old = blocklist.entriesFor({ phone: "0505050505" })[0];
    const doc = { _id: USER_ID, phone: "+2250712345678", email: "aya@gmail.com", isAdmin: false, banPending: true, bannedAt: null,
      identityHashes: [{ kind: "phone", hash: old.hash, at: new Date() }], async save() {}, toObject() { return { ...this }; } };
    mock.method(User, "findById", (id) => (String(id) === ADMIN_ID ? q({ _id: ADMIN_ID, isAdmin: true }) : { select: async () => doc }));
    mock.method(AdminLog, "create", async (d) => d);
    mock.method(Report, "updateMany", async () => ({}));
    const stored = [];
    mock.method(Blocklist, "updateOne", async (f) => { stored.push(f.hash); return {}; });
    const cut = [];
    app.set("io", { in: (room) => ({ disconnectSockets: (close) => cut.push([room, close]) }), to: () => ({ emit() {} }) });
    const res = await as("post", `/api/admin/sanctions/${USER_ID}/ban`, ADMIN, {});
    app.set("io", undefined);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(stored.length, 3);
    assert.ok(stored.includes(old.hash));
    assert.deepEqual(cut, [[`user:${USER_ID}`, true]]);
    assert.equal(res.body.user.identityHashes, undefined);
  });

  test("changement de téléphone : l'ancien est gardé en HMAC", async () => {
    mock.method(User, "findById", () => q({ _id: USER_ID, phone: "+2250505050505", photo: "" }));
    mock.method(Blocklist, "exists", async () => null);
    const fn = mock.method(User, "findByIdAndUpdate", (id, u) => q({ _id: id, ...u.$set }));
    const res = await as("put", "/api/auth/profile", FAMILY, { phone: "07 12 34 56 78" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const push = fn.mock.calls[0].arguments[1].$push.identityHashes.$each;
    assert.equal(push[0].hash, blocklist.entriesFor({ phone: "0505050505" })[0].hash);
    assert.equal(res.body.user.identityHashes, undefined);
  });

  test("production : BLOCKLIST_SECRET obligatoire (32 octets)", () => {
    const { checkEnv } = require("../config/env");
    const saved = { NODE_ENV: process.env.NODE_ENV, BLOCKLIST_SECRET: process.env.BLOCKLIST_SECRET };
    process.env.NODE_ENV = "production";
    delete process.env.BLOCKLIST_SECRET;
    assert.ok(checkEnv().some((p) => p.startsWith("BLOCKLIST_SECRET")));
    assert.throws(() => blocklist.entriesFor({ phone: "0712345678" }), /BLOCKLIST_SECRET/);
    process.env.BLOCKLIST_SECRET = "x".repeat(32);
    assert.ok(!checkEnv().some((p) => p.startsWith("BLOCKLIST_SECRET")));
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
});

describe("Revue de sécurité : facture", () => {
  afterEach(reset);
  const inv = (extra = {}) => ({
    _id: "64b0000000000000000000f7", offerId: OFFER_ID, family: USER_ID, provider: ADMIN_ID, reference: "ISD-J9ZAQL",
    status: "pending", amount: 6000, breakdown: { agreedPrice: 60000, unit: "month", kind: "percent", rate: 0.2 }, declaration: {}, gateway: {},
    saves: 0, async save() { this.saves += 1; }, ...extra,
  });
  test("barème et date de l'offre de lancement : ceux de la facture d'origine", async () => {
    mock.method(Offer, "findById", () => q({ agreedPrice: 55000, agreedUnit: "month", duration: "long" }));
    mock.method(ChatSession, "findOne", async () => null);
    const after = await payment.refreshInvoice(inv({ createdAt: new Date("2027-06-01T00:00:00Z") })); // après la fin de l'offre de lancement
    assert.equal(after.breakdown.discount, 0);
    assert.equal(after.amount, 11000);
    const during = await payment.refreshInvoice(inv({ createdAt: new Date("2026-11-01T00:00:00Z"), breakdown: { agreedPrice: 60000, unit: "month", kind: "percent", rate: 0.15 } }));
    assert.equal(during.breakdown.rate, 0.15);
    assert.equal(during.amount, computeFee({ agreedPrice: 55000, unit: "month", duration: "long" }, { ...DEFAULT_PRICING, rate: 0.15 }, new Date("2026-11-01")).amount);
  });

  test("lecture par le prestataire : jamais d'écriture", async () => {
    const i = inv();
    mock.method(Invoice, "findOne", async () => i);
    mock.method(Offer, "findById", () => q({ agreedPrice: 55000, agreedUnit: "month", duration: "long" }));
    const res = await as("get", `/api/payments/${OFFER_ID}`, tokenFor(ADMIN_ID, "nanny"));
    assert.equal(res.status, 200);
    assert.equal(i.saves, 0);
    assert.equal(res.body.invoice.amount, 6000);
  });
});

describe("Révision 3 : faux positifs, erreurs de validation, extraits, message de refus", () => {
  afterEach(reset);
  const { containsChatContact, hasContactIntent } = require("../validators/contact");

  test("montants et années successifs, nom de réseau seul : acceptés tels quels", () => {
    for (const t of ["Mes tarifs : 50 000 - 60 000 FCFA selon les horaires", "Budget : 50 000 / 60 000", "Tarifs : 25000/30000",
      "Prix: 25 000 / 30 000 / 35 000", "J'ai gardé des enfants nés en 2018 et 2020, 2022", "Wa, je suis sérieuse", "Je connais bien Tiktok",
      "Retrouvez-moi sur WhatsApp", "Disponible 2018-2020", "J'ai de la discorde"]) {
      assert.deepEqual(screenContact(t), { value: t, masked: false, refused: false }, t);
      assert.equal(containsChatContact(t), false, t);
    }
    assert.equal(hasContactIntent("Je connais bien Tiktok"), true, "rappel discret seulement");
  });

  test("toujours refusés : réseau + identifiant, liens courts, numéros déguisés en montants", () => {
    for (const t of ["mon tiktok c'est aya_k", "wa.me/2250709102524", "mon insta ayak", "facebook aya", "faceb00k aya", "w h a t s a p p moi",
      "07-50-00-00-00", "0720 2018 20", "07 000 / 10 500", "Mon WhatsApp : 0712345678", "Insta @aya_nounou"]) {
      assert.ok(containsChatContact(t), t);
    }
  });

  test("prénom ou nom : même un nom de réseau seul est refusé", async () => {
    mock.method(User, "findById", () => q({ _id: USER_ID, photo: "" }));
    counter({});
    quiet();
    const res = await as("put", "/api/auth/profile", NANNY, { firstName: "Tiktok" });
    assert.equal(res.status, 400);
    assert.ok(res.body.errors.firstName);
  });

  test("400 pour une autre erreur (tarif invalide) : rien compté, pas de moderation", async () => {
    const fn = counter({});
    mock.method(User, "findById", () => q({ _id: USER_ID, photo: "" }));
    const notes = quiet();
    const res = await as("put", "/api/auth/profile", NANNY, { pricingAmount: 12, bio: "Appelez le 0709102524" });
    assert.equal(res.status, 400);
    assert.ok(res.body.errors.pricingAmount);
    assert.equal(res.body.moderation, undefined);
    assert.equal(fn.mock.callCount(), 0, "aucune tentative");
    assert.equal(notes.notifs.mock.callCount(), 0);
  });

  test("offre et réservation : erreur d'un autre champ → rien compté ; refus de coordonnées → compté", async () => {
    const fn = counter({});
    quiet();
    let res = await as("post", "/api/offers", FAMILY, { title: "Garde", description: "Appelez le 0709102524", city: "Abidjan", serviceType: "nanny", pricingAmount: 12 });
    assert.equal(res.status, 400);
    assert.equal(res.body.moderation, undefined);
    assert.equal(fn.mock.callCount(), 0);
    mock.restoreAll();
    const fn2 = counter({});
    quiet();
    mock.method(User, "findById", () => q({ _id: "64b0000000000000000000c7", role: "nanny" }));
    require("../routes/bookingRoutes").bookingLimiter.reset();
    const express = require("express");
    const a = express();
    a.use(express.json());
    a.use("/api/bookings", require("../routes/bookingRoutes"));
    const post = (body) => request(a).post("/api/bookings").set("Authorization", `Bearer ${FAMILY}`).send(body);
    res = await post({ providerId: "64b0000000000000000000c7", city: "Abidjan", price: 12, description: "Appelez le 0709102524" });
    assert.equal(res.status, 400);
    assert.equal(res.body.moderation, undefined);
    assert.equal(fn2.mock.callCount(), 0);
    res = await post({ providerId: "64b0000000000000000000c7", city: "Abidjan", price: 12, description: "Écrivez-moi : aya@gmail.com" });
    assert.equal(res.status, 400);
    assert.equal(res.body.moderation.refused, true, "le refus de coordonnées reste compté");
    assert.equal(fn2.mock.callCount(), 1);
  });

  test("extrait : numéro réparti entre plusieurs champs jamais lisible une fois réuni", () => {
    const e = sanctions.safeExcerpt("Disponible 07 07 07 | 07 07");
    assert.doesNotMatch(e, /\d/);
    assert.equal(sanctions.safeExcerpt("Enfants de 3 et 6 ans"), "Enfants de 3 et 6 ans");
  });

  test("contenu refusé : message « Contenu refusé » ; masqué : « Coordonnées masquées »", async () => {
    assert.equal(sanctions.ALERT_REFUSED, "⚠️ Contenu refusé. Partager un numéro, un email ou un réseau social avant le paiement de la facture ISD est interdit. Les tentatives de fraude sont sévèrement punies : vous risquez d'être banni de l'application.");
    counter({});
    const notes = quiet();
    const refused = await sanctions.moderate(USER_ID, { masked: [], refused: ["bio"], excerpts: ["x"] }, "profile");
    assert.equal(refused.warning, `${sanctions.ALERT_REFUSED} Avertissement 1/3`);
    assert.equal(notes.notifs.mock.calls[0].arguments[0].title, "Contenu refusé");
    const masked = await sanctions.moderate(USER_ID, { masked: ["bio"], refused: [], excerpts: ["x"] }, "profile");
    assert.ok(masked.warning.startsWith(sanctions.ALERT));
    assert.equal(notes.notifs.mock.calls[1].arguments[0].title, "Coordonnées masquées");
  });
});
