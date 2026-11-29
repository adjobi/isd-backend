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
  const o = { select: () => o, sort: () => o, limit: () => o, populate: () => o, lean: async () => doc };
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

const reset = () => { mock.restoreAll(); sanctions.clearCache(); throttle.reset(); };
after(() => photoScan.shutdown());

describe("Masquage des coordonnées", () => {
  afterEach(reset);
  test("coordonnées localisables masquées par « ••• », le reste est gardé", () => {
    assert.equal(maskContacts("Appelez-moi au 07 09 10 25 24 merci"), "Appelez-moi au ••• merci");
    assert.equal(maskContacts("Mon email : aya.k@gmail.com !"), "Mon email : ••• !");
    assert.equal(maskContacts("Contact +225 0709102524 ou wa.me/2250709102524"), "Contact ••• ou •••");
    assert.equal(maskContacts("Mon insta : aya.k"), "Mon •••");
    assert.equal(maskContacts("Ｏ７ ０９ １０ ２５ ２４ fin"), "••• fin");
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
    const res = await as("put", "/api/auth/profile", NANNY, { bio: "Appelez le 0709102524", skills: ["Cuisine", "aya@gmail.com"], commune: "Cocody" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.user.bio, "Appelez le •••");
    assert.deepEqual(res.body.user.skills, ["Cuisine"]); // élément réduit à « ••• » : retiré
    const strikes = fn.mock.calls.filter((c) => c.arguments[1].$inc);
    assert.equal(strikes.length, 1);
    const entry = strikes[0].arguments[1].$push.fraudLog.$each[0];
    assert.equal(entry.source, "profile");
    assert.deepEqual(entry.fields, ["bio", "skills"]);
    assert.doesNotMatch(entry.excerpt, /0709102524|gmail/); // extrait masqué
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
    const res = await request(app).post("/api/auth/register").send({ ...base, firstName: "Aya", commune: "Cocody 0709102524", subjects: ["Maths", "insta : aya.k"] });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const saved = create.mock.calls[0].arguments[0];
    assert.equal(saved.commune, "Cocody •••");
    assert.deepEqual(saved.subjects, ["Maths"]);
    assert.equal(res.body.moderation.attempts, 1);
    assert.equal(res.body.user.fraudAttempts, 1);
    const bad = await request(app).post("/api/auth/register").send({ ...base, firstName: "Aya whatsapp" });
    assert.equal(bad.status, 400);
    assert.ok(bad.body.errors.firstName);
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
    for (const [method, url, body] of [["get", `/api/payments/${OFFER_ID}`], ["post", `/api/payments/${OFFER_ID}/declare`, { operator: "wave", transactionRef: "ABC12345" }]]) {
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
      assert.deepEqual(r.body, { code: "blocked_identity", message: "Ce numéro ou cet email ne peut pas être utilisé sur ISD." });
    }
    assert.equal(create.mock.callCount(), 0);
    // Changement de téléphone vers un numéro interdit
    sanctions.clearCache();
    banned.mock.mockImplementation(async () => null);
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
    const hashes = del.mock.calls[0].arguments[0].$or[1].hash.$in;
    assert.deepEqual(hashes, blocklist.entriesFor(doc).map((e) => e.hash));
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
    mock.method(photoScan, "scan", async () => ({ ok: false, error: "délai dépassé" }));
    const photo = img.dataUri(img.toJpeg(img.plainBitmap()), "jpeg");
    const res = await as("put", "/api/auth/profile", NANNY, { photo });
    assert.equal(res.status, 200);
    assert.equal(saved(fn).length, 1);
    assert.equal(reports.mock.calls[0].arguments[0].kind, "photo_review");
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
    mock.method(Offer, "findById", () => q({ _id: OFFER_ID, family: ADMIN_ID, agreedPrice: 55000 }));
    const other = await request(bookingApp()).post("/api/bookings").set("Authorization", `Bearer ${FAMILY}`).send({ offerId: OFFER_ID, price: 1 });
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
