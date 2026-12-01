// Révision 4 anti-fraude : tous les champs saisis suivent la même règle ; chiffres romains et
// nombres en langues locales (dioula, baoulé, nouchi) reconnus SEULEMENT dans une suite qui
// reconstitue un numéro. Aucune base : modèles simulés.
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const User = require("../models/User");
const Invoice = require("../models/Invoice");
const Offer = require("../models/Offer");
const Contract = require("../models/Contract");
const Booking = require("../models/Booking");
const BookingReview = require("../models/BookingReview");
const MissionReview = require("../models/MissionReview");
const Notification = require("../models/Notification");
const Report = require("../models/Report");
const SupportRequest = require("../models/SupportRequest");
const { ChatSession, ChatMessage } = require("../models/Chat");
const payment = require("../services/payment");
const sanctions = require("../services/sanctions");
const publicRoutes = require("../routes/publicRoutes");
const { registerLimiter, profileLimiter } = require("../routes/authRoutes");
const { containsChatContact, screenContact, messageDigits, phoneAcrossMessages, hasContactIntent } = require("../validators/contact");
const { romanValue, localValue } = require("../validators/numericSequence");
const IdentityCheck = require("../models/IdentityCheck");
const { tokenFor, buildApp } = require("./helpers");

const app = buildApp();
const bookingApp = (() => {
  const express = require("express");
  const a = express();
  a.use(express.json());
  a.use("/api/bookings", require("../routes/bookingRoutes"));
  return a;
})();
const asBooking = (method, url, token, body) => {
  const r = request(bookingApp)[method](url).set("Authorization", `Bearer ${token}`);
  return body ? r.send(body) : r;
};
const FAMILY_ID = "64b0000000000000000000a8";
const PROVIDER_ID = "64b0000000000000000000c8";
const OTHER_ID = "64b0000000000000000000d8";
const OFFER_ID = "64b0000000000000000000b8";
const FAMILY = tokenFor(FAMILY_ID, "family");
const NANNY = tokenFor(PROVIDER_ID, "nanny");
const OTHER = tokenFor(OTHER_ID, "nanny");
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
const counter = () => mock.method(User, "findByIdAndUpdate", (id, update) => q({
  _id: id, fraudAttempts: update?.$inc?.fraudAttempts || 0, contactStrikes: update?.$inc?.contactStrikes || 0, sanctionLevel: 0,
}));
const quiet = () => {
  mock.method(Report, "create", async (d) => d);
  return mock.method(Notification, "create", async () => ({}));
};
const reset = () => {
  mock.restoreAll(); sanctions.clearCache(); registerLimiter.reset(); profileLimiter.reset();
  publicRoutes.clearCache(); publicRoutes.publicLimiter.reset();
};
const seq = (msgs) => { const f = []; return msgs.some((m) => { f.push(messageDigits(m)); return phoneAcrossMessages(f.slice(-5)); }); };

// ---------- Batteries ----------
const BYPASS = [
  // chiffres romains (consignes)
  "0 VII 0 VII XII XXXIV LVI", "O VII O VII I II III IV V VI", "zéro VII zéro VII 12 XXXIV 56",
  "o vii o vii xii xxxiv lvi", "0-VII-0-VII-XII-XXXIV-LVI", "Appelle le 0 . VII . 0 . VII . XII . XXXIV . LVI",
  "zero seven 0 VII 12 XXXIV 56", "0 7 0 VII 1 2 3 4 5 6", "0️⃣ VII 0 VII XII XXXIV LVI", "07 🌸 VII 🌸 XII 🌸 XXXIV 🌸 LVI 🌸 0",
  "+225 0 VII 0 VII XII XXXIV LVI", "deux cent vingt-cinq 0 VII 0 VII XII XXXIV LVI",
  // dioula / malinké
  "sifiri wolonwula sifiri wolonwula tan ni fila bi saba ni naani bi duuru ni wɔɔrɔ",
  "foyi wolonfla foyi seegin kelen fila saba naani duuru wɔɔrɔ", "sifiri wolonwula, sifiri kononton, tan, mugan ni duuru, mugan ni naani",
  "0 wolonwula 0 kɔnɔntɔn 10 25 24", "zéro sept fila foyi kelen tan ni duuru 34 56",
  // baoulé
  "zéro nsuɔ zéro nsuo blu nin nnyɔn ablasan nin nnan ablanun nin nsiɛn", "0 nsuo 0 ngwlan blu 25 24",
  "zéro nsuo, zéro kun, nnyɔn nsan, nnan nnun, nsiɛn nsuɔ",
  // nouchi / argot
  "zo VII zro VII 12 34 56", "zo sept zo neuf dix vingt-cinq vingt-quatre", "zro 7 zro 9 10 25 24",
  // mélanges de langues
  "zero seven fila 0 kelen II 3 naani V 6", "0 VII zéro nnyɔn 12 XXXIV cinquante-six",
];
const HONEST = [
  // chiffres romains d'usage courant
  "Louis XIV", "classe de IIIe", "VII ans d'expérience et IV enfants", "Chapitre XII", "CM2", "XXe siècle", "Vivi", "Mix", "Civil", "DIV", "LIV",
  "Le pape Jean-Paul II et Louis XVI", "Henri IV, 1589-1610", "Elle a VI ans et il a IX ans", "Tome III, page 45", "Programme de CM1 et CM2, XIXe siècle",
  "Elizabeth II et Charles III", "Abidjan, Cocody II Plateaux, 7e tranche", "XL ou L pour la taille", "Né en 1995, VII ans d'expérience", "Le XV de France",
  "I II III, nous irons au bois", "Il vit à Treichville, mi-temps le matin", "Di, mi, il, vil, mil, ci, cv, lit", "Titre : Rocky IV", "Section CE1, CE2 et CM1",
  // prix, années, âges, horaires
  "Mes tarifs : 50 000 - 60 000 FCFA", "Je garde 2 enfants, 1 et 3 ans, depuis 2019", "Rendez-vous le 12/05/2027 à 7h30", "Budget : 75 000 / 80 000",
  "Il était une fois, un, deux, trois", "3 enfants de 4, 6 et 9 ans", "Lundi 7h-12h, mardi 14h-18h", "nés en 2018, 2020 et 2022",
  // dioula / baoulé courants
  "i ni ce", "a ka nyi", "akwaba", "n'zassa", "I ni sogoma, an bɛ", "Saba Kouassi", "Tan, nan, kun", "kelen kelen", "fila", "tan ni kelen", "on est saba",
  "Je parle dioula : i ni ce, i ka kéné wa ?", "Ani sogoma, a ka di", "Baoulé : akwaba, n'zassa, mo ahouê", "Kun, nnyɔn, nsan : je compte en baoulé avec les enfants",
  "Je compte avec les enfants : kelen, fila, saba, naani, duuru", "Nan, je ne suis pas libre samedi", "Ma fille s'appelle Saba, elle a 4 ans",
  "Woro woro jusqu'à Adjamé", "Blou de travail fourni", "Le zo du quartier", "Mon fils dit « zro » au lieu de zéro",
];

describe("Révision 4 : chiffres romains et langues locales dans un numéro", () => {
  afterEach(reset);

  test("valeurs : romains 1 à 99 en forme canonique, « o » = zéro ; mots locaux et variantes", () => {
    assert.deepEqual(["o", "i", "iv", "vii", "xii", "xxxiv", "lvi", "xcix"].map(romanValue), [0, 1, 4, 7, 12, 34, 56, 99]);
    for (const w of ["mi", "di", "il", "vil", "mix", "civil", "vivi", "div", "cm", "ci", "cv", "iiii", "vv", "ic"]) assert.equal(romanValue(w), null, w);
    assert.deepEqual(["sifiri", "foyi", "kelen", "fla", "naani", "dourou", "wooro", "wolonfla", "seguin", "kononton", "tan", "mugan"].map(localValue), [0, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 20]);
    assert.deepEqual(["koun", "nnyon", "nsan", "nnan", "noun", "nsien", "nsuo", "mocue", "nngwlan", "blou", "zo", "zro"].map(localValue), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 0, 0]);
    assert.equal(localValue("bisaba"), 30);
    assert.equal(localValue("ablanyon"), 20);
  });

  test("contournements : tous reconnus (texte seul)", () => {
    for (const t of BYPASS) {
      assert.ok(containsChatContact(t), t);
      // Numéro localisable → masqué ; sinon (romains, mots locaux) → refus. Jamais lisible ensuite.
      const r = screenContact(t);
      assert.ok(r.refused || (r.masked && !containsChatContact(r.value)), t);
    }
  });

  test("phrases honnêtes : jamais masquées, refusées ni bloquées", () => {
    for (const t of HONEST) {
      assert.deepEqual(screenContact(t), { value: t, masked: false, refused: false }, t);
      assert.equal(containsChatContact(t), false, t);
    }
  });

  test("dicté en plusieurs messages : reconstitué ; phrases honnêtes successives : jamais", () => {
    assert.equal(seq(["0 VII", "0 VII XII", "XXXIV LVI"]), true);
    assert.equal(seq(["sifiri wolonwula", "sifiri wolonwula", "tan ni fila bi saba ni naani 56"]), true);
    assert.equal(seq(["zéro nsuo zéro", "nsuo 12", "34 ablanun nin nsiɛn"]), true);
    assert.equal(seq(["zo VII", "zro VII 12", "XXXIV LVI"]), true);
    assert.equal(seq(["Louis XIV", "Chapitre XII", "VII ans", "IV enfants", "Elle a VI ans"]), false);
    assert.equal(seq(["kelen kelen", "on est saba", "a ka nyi", "i ni ce", "akwaba"]), false);
    assert.equal(seq(["Henri IV", "1589-1610", "Louis XIV", "1643-1715"]), false);
  });

  test("un mot local ou romain seul : jamais un rappel non plus", () => {
    for (const t of ["saba", "tan", "nan", "kun", "XIV", "VII"]) assert.equal(hasContactIntent(t), false, t);
  });
});

describe("Révision 4 : numéro réparti entre plusieurs champs (romains, langues locales, nom)", () => {
  afterEach(reset);
  const profile = (body, stored = {}) => {
    const fn = counter();
    mock.method(User, "findById", () => q({ _id: PROVIDER_ID, photo: "", ...stored }));
    quiet();
    return as("put", "/api/auth/profile", NANNY, body).then((res) => ({ res, fn }));
  };

  test("profil : bio + compétences en romains, compté une fois", async () => {
    const { res, fn } = await profile({ bio: "Disponible 0 VII 0 VII", skills: ["XII XXXIV LVI"] });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.moderation.refused, true);
    assert.equal(fn.mock.callCount(), 1);
  });

  test("profil : prénom et nom en nombres → refus (compté) ; nom ordinaire accepté", async () => {
    let r = await profile({ firstName: "Zéro Sept Zéro Sept", lastName: "Douze Trente-Quatre Cinquante-Six" });
    assert.equal(r.res.status, 400, JSON.stringify(r.res.body));
    assert.ok(r.res.body.errors.firstName && r.res.body.errors.lastName);
    assert.equal(r.fn.mock.callCount(), 1);
    reset();
    mock.method(User, "findById", () => q({ _id: PROVIDER_ID, photo: "", firstName: "Sifiri", bio: "Garde d'enfants" }));
    mock.method(User, "findByIdAndUpdate", (id, u) => q({ _id: id, ...u.$set }));
    mock.method(IdentityCheck, "updateMany", async () => ({}));
    const ok = await as("put", "/api/auth/profile", NANNY, { lastName: "Wolonwula" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });

  test("inscription : prénom + nom + ville formant un numéro → refus", async () => {
    mock.method(User, "findOne", async () => null);
    const res = await request(app).post("/api/auth/register").send({
      firstName: "Sifiri Wolonwula", lastName: "Sifiri Wolonwula", city: "tan ni fila 34 56", email: "qa-r4@exemple.ci",
      password: "motdepasse1", role: "family", phone: "0701020304",
    });
    assert.equal(res.status, 400, JSON.stringify(res.body));
  });

  test("profil honnête (romains, dioula) : enregistré, rien compté", async () => {
    const fn = counter();
    mock.method(User, "findById", () => q({ _id: PROVIDER_ID, photo: "" }));
    mock.method(User, "findByIdAndUpdate", (id, u) => q({ _id: id, ...u.$set }));
    const res = await as("put", "/api/auth/profile", NANNY, { bio: "VII ans d'expérience, classe de IIIe et CM2. Je parle dioula : i ni ce, a ka nyi. Akwaba !", skills: ["Cuisine", "Louis XIV"] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(!fn.mock.calls.some((c) => c.arguments[1]?.$inc));
  });
});

describe("Révision 4 : avis (publics) — refus, tentative comptée, anciens avis masqués", () => {
  afterEach(reset);
  const contract = { _id: "64b0000000000000000000f8", offerId: OFFER_ID, family: FAMILY_ID, provider: PROVIDER_ID,
    terms: { startDate: new Date(Date.now() - 20 * DAY) }, acceptedAt: { family: new Date(Date.now() - 21 * DAY), provider: new Date(Date.now() - 21 * DAY) }, endedAt: null };
  const paid = () => {
    mock.method(Invoice, "findOne", async () => ({ _id: "i1", offerId: OFFER_ID, family: FAMILY_ID, provider: PROVIDER_ID, status: "paid" }));
    mock.method(payment, "ensureContract", async () => contract);
  };

  test("avis de mission : numéro (même romain) ou email → 400 « Contenu refusé », compté", async () => {
    for (const comment of ["Super, appelez-la au 07 01 02 03 04", "Écrivez à awa.k@gmail.com", "Top ! 0 VII 0 VII I II III IV V VI"]) {
      reset();
      paid();
      const fn = counter();
      quiet();
      const save = mock.method(MissionReview.prototype, "save", async function () { return this; });
      mock.method(MissionReview, "findOne", async () => null);
      const res = await as("put", `/api/payments/${OFFER_ID}/review`, FAMILY, { rating: 5, comment });
      assert.equal(res.status, 400, comment);
      assert.equal(res.body.moderation.refused, true, comment);
      assert.ok(res.body.moderation.warning.startsWith(sanctions.ALERT_REFUSED));
      assert.equal(fn.mock.calls[0].arguments[1].$push.fraudLog.$each[0].source, "review");
      assert.equal(save.mock.callCount(), 0);
    }
  });

  test("avis : note invalide seule → 400 sans moderation ; commentaire honnête accepté", async () => {
    paid();
    const fn = counter();
    let res = await as("put", `/api/payments/${OFFER_ID}/review`, FAMILY, { rating: 9, comment: "Très bien" });
    assert.equal(res.status, 400);
    assert.equal(res.body.moderation, undefined);
    assert.equal(fn.mock.callCount(), 0);
    mock.method(MissionReview, "findOne", async () => null);
    mock.method(User, "findById", () => q({ role: "nanny", serviceType: "nanny" }));
    mock.method(MissionReview.prototype, "save", async function () { return this; });
    mock.method(MissionReview, "aggregate", async () => [{ avg: 5, n: 1 }]);
    mock.method(User, "updateOne", async () => ({}));
    mock.method(Notification, "create", async () => ({}));
    res = await as("put", `/api/payments/${OFFER_ID}/review`, FAMILY, { rating: 5, comment: "VII ans d'expérience, a ka nyi !" });
    assert.equal(res.status, 201, JSON.stringify(res.body));
  });

  test("réservation : avis avec coordonnées → 400 compté ; seulement par les parties", async () => {
    const booking = { _id: "b1", familyId: FAMILY_ID, providerId: PROVIDER_ID, status: "completed", async save() {} };
    mock.method(Booking, "findById", async () => booking);
    const create = mock.method(BookingReview, "create", async (d) => d);
    const fn = counter();
    quiet();
    assert.equal((await asBooking("post", "/api/bookings/b1/review", OTHER, { rating: 5, comment: "aya@gmail.com" })).status, 403);
    assert.equal(fn.mock.callCount(), 0);
    let res = await asBooking("post", "/api/bookings/b1/review", FAMILY, { rating: 5, comment: "Appelez le zéro VII zéro VII 12 XXXIV 56" });
    assert.equal(res.status, 400);
    assert.equal(res.body.moderation.refused, true);
    assert.equal(fn.mock.callCount(), 1);
    assert.equal(create.mock.callCount(), 0);
    res = await asBooking("post", "/api/bookings/b1/review", FAMILY, { rating: 4, comment: "Très ponctuelle" });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(create.mock.calls[0].arguments[0].comment, "Très ponctuelle");
  });

  test("vitrine et mission : anciens avis avec coordonnées jamais affichés", async () => {
    mock.method(MissionReview, "find", () => q([
      { rating: 5, comment: "Appelez-la au 0701020304, top", serviceType: "nanny", createdAt: new Date(), family: { firstName: "Marie", lastName: "Yao" }, provider: { firstName: "Awa", lastName: "Koné" } },
      { rating: 5, comment: "Son insta : awa_k", serviceType: "nanny", createdAt: new Date(), family: { firstName: "Paul", lastName: "Yao" }, provider: { firstName: "Awa", lastName: "Koné" } },
    ]));
    mock.method(MissionReview, "aggregate", async () => [{ avg: 5, n: 2 }]);
    const res = await request(app).get("/api/public/reviews");
    assert.equal(res.status, 200);
    assert.equal(res.body.reviews.length, 1);
    assert.equal(res.body.reviews[0].comment, "Appelez-la au •••, top");
    assert.ok(!JSON.stringify(res.body).includes("awa_k"));
  });
});

describe("Révision 4 : remplacement, réservations, champs exemptés", () => {
  afterEach(reset);
  const paidInvoice = () => ({ _id: "64b0000000000000000000e8", offerId: OFFER_ID, family: FAMILY_ID, provider: PROVIDER_ID, status: "paid",
    guaranteeUntil: new Date(Date.now() + 10 * DAY), reference: "ISD-R4", async save() {} });
  const replacementMocks = () => {
    mock.method(Invoice, "findOne", async () => paidInvoice());
    mock.method(Offer, "findById", async () => ({ _id: OFFER_ID, family: FAMILY_ID, serviceType: "nanny", description: "Garde", duration: "long", agreedPrice: 60000, city: "Abidjan", subjects: [] }));
    mock.method(Offer, "create", async (d) => ({ _id: "nouvelle", ...d }));
    mock.method(Contract, "findOne", async () => null);
    mock.method(ChatSession, "findOne", async () => null);
    mock.method(ChatMessage, "create", async (d) => d);
  };

  test("raison du remplacement : email refusé (compté), numéro masqué (compté), honnête : rien", async () => {
    replacementMocks();
    let fn = counter();
    quiet();
    let res = await as("post", `/api/payments/${OFFER_ID}/replacement`, FAMILY, { reason: "Elle est partie, voici son mail awa.k@gmail.com" });
    assert.equal(res.status, 400);
    assert.equal(res.body.moderation.refused, true);
    assert.equal(fn.mock.calls[0].arguments[1].$push.fraudLog.$each[0].source, "replacement");
    reset();
    replacementMocks();
    fn = counter();
    quiet();
    res = await as("post", `/api/payments/${OFFER_ID}/replacement`, FAMILY, { reason: "Partie sans prévenir, son numéro 07 01 02 03 04" });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.moderation.masked, true);
    reset();
    replacementMocks();
    fn = counter();
    quiet();
    res = await as("post", `/api/payments/${OFFER_ID}/replacement`, FAMILY, { reason: "Horaires incompatibles avec l'école, VII h du matin" });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.moderation, undefined);
    assert.equal(fn.mock.callCount(), 0);
  });

  test("réservation : seul le prestataire répond à une demande en attente ; parties seulement pour démarrer / terminer", async () => {
    const booking = { _id: "b2", familyId: FAMILY_ID, providerId: PROVIDER_ID, status: "pending", saves: 0, async save() { this.saves += 1; } };
    mock.method(Booking, "findById", async () => booking);
    // Nounou avec ses deux contacts de confiance (barrière testée dans test/trust-contacts.test.js).
    mock.method(require("../services/trustContacts"), "loadNanny", async () => ({
      role: "nanny", trustContactsConsentAt: new Date(),
      trustContacts: [{ _id: "c1", firstName: "Aya", lastName: "Koné", phone: "+2250711111111", relation: "sibling" }, { _id: "c2", firstName: "Paul", lastName: "Traoré", phone: "+2250522222222", relation: "parent" }],
    }));
    assert.equal((await asBooking("put", "/api/bookings/b2/action", OTHER, { status: "accepted" })).status, 403);
    assert.equal((await asBooking("put", "/api/bookings/b2/action", FAMILY, { status: "accepted" })).status, 403);
    assert.equal((await asBooking("put", "/api/bookings/b2/action", NANNY, { status: "completed" })).status, 400);
    assert.equal((await asBooking("put", "/api/bookings/b2/start", NANNY)).status, 409);
    assert.equal((await asBooking("put", "/api/bookings/b2/action", NANNY, { status: "accepted" })).status, 200);
    assert.equal(booking.status, "accepted");
    assert.equal((await asBooking("put", "/api/bookings/b2/action", NANNY, { status: "rejected" })).status, 409);
    assert.equal((await asBooking("put", "/api/bookings/b2/start", OTHER)).status, 403);
    assert.equal((await asBooking("put", "/api/bookings/b2/complete", OTHER)).status, 403);
    assert.equal((await asBooking("put", "/api/bookings/b2/start", FAMILY)).status, 200);
    assert.equal((await asBooking("put", "/api/bookings/b2/complete", NANNY)).status, 200);
    assert.equal(booking.status, "completed");
  });

  test("exempté : demande au support (lue par l'équipe ISD seulement) — jamais comptée", async () => {
    const fn = counter();
    mock.method(SupportRequest, "countDocuments", async () => 0);
    const create = mock.method(SupportRequest, "create", async (d) => ({ _id: "s1", createdAt: new Date(), status: "open", ...d }));
    mock.method(Notification, "create", async () => ({}));
    mock.method(User, "find", () => q([]));
    mock.method(User, "findOne", () => q(null));
    mock.method(User, "findById", () => q({ _id: FAMILY_ID, firstName: "Awa", lastName: "K", role: "family" }));
    const res = await as("post", "/api/support", FAMILY, { topic: "payment", message: "Rappelez-moi au 07 01 02 03 04 ou aya@gmail.com svp" });
    assert.ok([200, 201].includes(res.status), JSON.stringify(res.body));
    assert.match(create.mock.calls[0].arguments[0].message, /07 01 02 03 04/);
    assert.equal(fn.mock.callCount(), 0);
  });
});
