// Paiement Mobile Money avec capture et validation automatique par le registre ISD.
// Base en mémoire (test/support/memoryDb.js) : AUCUNE connexion à MongoDB. L'OCR est remplacé par
// des textes synthétiques (paymentOcr.recognizeText) ; le décodage d'image, lui, tourne pour de vrai.
process.env.IDENTITY_ENCRYPTION_KEY = process.env.IDENTITY_ENCRYPTION_KEY || "c".repeat(64);
process.env.ISD_MOBILE_MONEY_NUMBER = "+2250707070707";
process.env.PAYMENT_OCR_TIMEOUT_MS = "400"; // délai de lecture court pour le test de la tâche OCR

const { test, describe, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const jwt = require("jsonwebtoken");
const { MemoryDb, matches, norm } = require("./support/memoryDb");
const { textBitmap, toJpeg, toPng } = require("./support/textImage");
const { tokenFor, buildApp } = require("./helpers");
const Invoice = require("../models/Invoice");
const PaymentProof = require("../models/PaymentProof");
const PaymentReceipt = require("../models/PaymentReceipt");
const ReceivedPayment = require("../models/ReceivedPayment");
const AdminLog = require("../models/AdminLog");
const User = require("../models/User");
const Notification = require("../models/Notification");
const Offer = require("../models/Offer");
const Setting = require("../models/Setting");
const payment = require("../services/payment");
const paymentOcr = require("../services/paymentOcr");
const paymentMatch = require("../services/paymentMatch");
const { purgePaymentImages } = require("../services/paymentRetention");
const paymentRoutes = require("../routes/paymentRoutes");
const adminPaymentRoutes = require("../routes/adminPaymentRoutes");

const app = buildApp();
const DAY = 86400000;
const FAMILY = "64c0000000000000000000a1";
const FAMILY2 = "64c0000000000000000000a2";
const PROVIDER = "64c0000000000000000000c1";
const ADMIN = "64c0000000000000000000e1";
const ADMIN_2FA = "64c0000000000000000000e2";
const OFFER1 = "64c0000000000000000000b1";
const OFFER2 = "64c0000000000000000000b2";
const INV1 = "64c0000000000000000000f1";
const INV2 = "64c0000000000000000000f2";
const T = {
  family: tokenFor(FAMILY, "family"), family2: tokenFor(FAMILY2, "family"), provider: tokenFor(PROVIDER, "nanny"),
  admin: tokenFor(ADMIN, "family"), admin2faNoCode: tokenFor(ADMIN_2FA, "family"),
};

// Textes synthétiques (OCR simulé).
const NOW = () => new Date();
const fmt = (d) => { const x = new Date(d); const p2 = (n) => String(n).padStart(2, "0"); return `${p2(x.getUTCDate())}/${p2(x.getUTCMonth() + 1)}/${x.getUTCFullYear()} ${p2(x.getUTCHours())}:${p2(x.getUTCMinutes())}`; };
const familySms = ({ ref = "MP261201.1530.A12345", amount = "3 000", to = "0707070707", at = NOW() } = {}) => `Orange Money\nTransfert de ${amount} FCFA vers le ${to} reussi le ${fmt(at)}. Frais: 0 FCFA. Nouveau solde: 12 500 FCFA. ID Trans: ${ref}`;
// Reçu du téléphone ISD : expéditeur = téléphone de la famille (0701010101) par défaut.
const receiptSms = ({ ref = "MP261201.1530.A12345", amount = "3 000", at = NOW(), date = true, from = "0701010101" } = {}) => `Orange Money\nVous avez recu ${amount} FCFA du ${from} (KOUASSI AYA)${date ? ` le ${fmt(at)}` : ""}. Nouveau solde: 99 000 FCFA. ID Trans: ${ref}`;

const IMG = toJpeg(textBitmap("3000 1234 5678"));
const IMG_OTHER = toPng(textBitmap("9876 5432"));
const IMG_RECEIPT = toJpeg(textBitmap("1111 2222 3333"));
const IMG_RECEIPT2 = toJpeg(textBitmap("4444 5555 6666"));

let db;
let ocrText;
let markPaid;
const as = (method, url, token, body) => { const r = request(app)[method](url).set("Authorization", `Bearer ${token}`); return body ? r.send(body) : r; };
const upload = (url, token, img = IMG, fields = {}) => {
  let r = request(app).post(url).set("Authorization", `Bearer ${token}`);
  for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
  return r.attach("image", img, { filename: "capture.jpg", contentType: "image/jpeg" });
};
const proof = async (token = T.family, offer = OFFER1, text = familySms(), img = IMG) => {
  ocrText = text;
  const r = await upload(`/api/payments/${offer}/proof`, token, img);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
};
const declare = (body, token = T.family, offer = OFFER1) => as("post", `/api/payments/${offer}/declare`, token, { operator: "orange", transactionRef: "MP261201.1530.A12345", ...body });
const received = (body = {}) => as("post", "/api/admin/payments/received", T.admin, {
  // Expéditeur par défaut : téléphone de la famille 1 (corroboration exigée pour l'automatique).
  operator: "orange", transactionRef: "MP261201.1530.A12345", amount: 3000, receivedAt: new Date().toISOString(), senderMasked: "0701010101", ...body,
});
const inv = (id) => db.all(Invoice).find((i) => i._id === id);
// Facture déclarée directement en base, avec une capture lisible portant le même identifiant.
let proofSeq = 0;
function seedDeclared(id, ref, { operator = "orange", proof = {} } = {}) {
  proofSeq += 1;
  const proofId = `64c00000000000000000cc${String(proofSeq).padStart(2, "0")}`;
  const d = db.col("Invoice").find((i) => i._id === id);
  db.seed(PaymentProof, { _id: proofId, invoiceId: id, offerId: d.offerId, family: d.family, mime: "image/jpeg", sha256: String(proofSeq).repeat(64).slice(0, 64), hasFile: true, declaredAt: new Date(), ocr: { status: "done", transactionRef: ref, ...proof } });
  d.status = "submitted";
  d.declaration = { operator, transactionRef: ref, at: new Date(), proofId };
  d.review = { state: null, reasons: [] };
  return proofId;
}
const rps = () => db.all(ReceivedPayment);

// Les factures lues sans .lean() ont save()/toObject() (comme des documents Mongoose).
function savable(Model) {
  const name = Model.modelName;
  const attach = (obj) => {
    Object.defineProperty(obj, "save", { enumerable: false, value: async function save() {
      const arr = db.col(name);
      const i = arr.findIndex((d) => String(d._id) === String(this._id));
      const next = norm({ ...this });
      next.updatedAt = new Date();
      if (i >= 0) arr[i] = next; else arr.push(next);
      return this;
    } });
    Object.defineProperty(obj, "toObject", { enumerable: false, value() { return norm({ ...this }); } });
    Object.defineProperty(obj, "markModified", { enumerable: false, value() {} });
    return obj;
  };
  const one = (filter) => {
    let lean = false;
    const q = {
      select: () => q, populate: () => q, sort: () => q, lean: () => { lean = true; return q; },
      then: (res, rej) => Promise.resolve().then(() => {
        const found = db.col(name).find((d) => matches(d, filter));
        if (!found) return null;
        const c = norm(found);
        return lean ? c : attach(c);
      }).then(res, rej),
      catch: (rej) => q.then(undefined, rej),
    };
    return q;
  };
  mock.method(Model, "findOne", (f) => one(f));
  mock.method(Model, "findById", (id) => one({ _id: String(id) }));
}

function seed() {
  db = new MemoryDb();
  for (const M of [Invoice, PaymentProof, PaymentReceipt, ReceivedPayment, AdminLog, User, Notification, Offer, Setting]) db.install(M);
  savable(Invoice);
  db.seed(User, [
    { _id: FAMILY, role: "family", firstName: "Awa", lastName: "Koné", phone: "0701010101", email: "u1@test.isd", password: "x".repeat(20) },
    { _id: FAMILY2, role: "family", firstName: "Jean", lastName: "Yao", phone: "0702020202", email: "u2@test.isd", password: "x".repeat(20) },
    { _id: PROVIDER, role: "nanny", firstName: "Ama", lastName: "Kouadio", phone: "0703030303", email: "u3@test.isd", password: "x".repeat(20) },
    { _id: ADMIN, role: "family", isAdmin: true, twoFactorEnabled: false, firstName: "Équipe", lastName: "ISD", phone: "0704040404", email: "u4@test.isd", password: "x".repeat(20) },
    { _id: ADMIN_2FA, role: "family", isAdmin: true, twoFactorEnabled: true, firstName: "Équipe", lastName: "Deux", phone: "0705050505", email: "u5@test.isd", password: "x".repeat(20) },
  ]);
  const base = { provider: PROVIDER, amount: 3000, currency: "XOF", status: "pending", breakdown: { kind: "percent", agreedPrice: 15000, unit: "month" }, createdAt: new Date(Date.now() - 3600000) };
  db.seed(Invoice, [
    { ...base, _id: INV1, offerId: OFFER1, family: FAMILY, reference: "ISD-AAAA22" },
    { ...base, _id: INV2, offerId: OFFER2, family: FAMILY2, reference: "ISD-BBBB33" },
  ]);
}

beforeEach(() => {
  seed();
  ocrText = "";
  mock.method(paymentOcr, "recognizeText", async () => ocrText);
  // markPaid (inchangé, testé dans payment.test.js) : ici seulement son effet sur la facture.
  markPaid = mock.method(payment, "markPaid", async (invoice, { method, by = null } = {}) => {
    invoice.status = "paid"; invoice.method = method; invoice.paidAt = new Date(); invoice.verifiedBy = by;
    await invoice.save();
    return invoice;
  });
  paymentRoutes.proofLimiter.reset();
  paymentRoutes.declareLimiter.reset();
  adminPaymentRoutes.receiptLimiter.reset();
});
afterEach(() => mock.restoreAll());

describe("Capture de la famille", () => {
  test("lecture : identifiant pré-rempli, image chiffrée, texte lu jamais conservé", async () => {
    const body = await proof();
    assert.equal(body.ocr.status, "done");
    assert.equal(body.ocr.transactionRef, "MP261201.1530.A12345");
    assert.equal(body.ocr.amount, 3000);
    assert.equal(body.ocr.operator, "orange");
    assert.equal(body.ocr.recipientMatch, true);
    assert.deepEqual(body.ocr.warnings, []);
    const [stored] = db.all(PaymentProof);
    assert.equal(stored.invoiceId, INV1);
    assert.equal(stored.sha256.length, 64);
    assert.ok(Buffer.isBuffer(stored.file) && stored.file[0] === 1, "image chiffrée (format binaire v1)");
    assert.ok(!stored.file.includes(Buffer.from([0xff, 0xd8, 0xff])), "pas de JPEG en clair");
    assert.ok(stored.deleteAfter > new Date(Date.now() + 6 * DAY));
    const json = JSON.stringify({ ...stored, file: undefined });
    assert.ok(!/solde|KOUASSI|Transfert/i.test(json), "aucun texte brut en base");
    assert.ok(stored.ocr.rawLen > 0);
  });

  test("avertissements : mauvais destinataire, montant insuffisant, capture illisible", async () => {
    const a = await proof(T.family, OFFER1, familySms({ to: "0505050505", amount: "2 000" }));
    assert.deepEqual(a.ocr.warnings.map((w) => w.code), ["recipient_mismatch", "amount_too_low"]);
    assert.equal(a.ocr.warnings[0].message, "Le destinataire sur la capture ne semble pas être le numéro ISD. Vérifiez avant d'envoyer.");
    assert.equal(a.ocr.warnings[1].message, "Le montant lu (2 000 F) est inférieur au montant dû (3 000 F).");
    mock.method(paymentOcr, "recognizeText", async () => { throw Object.assign(new Error("délai"), { timeout: true }); });
    const b = await upload(`/api/payments/${OFFER1}/proof`, T.family);
    assert.equal(b.status, 201);
    assert.equal(b.body.ocr.status, "failed");
    assert.deepEqual(b.body.ocr.warnings, [{ code: "unreadable", message: "Nous n'avons pas pu lire la capture. Saisissez l'identifiant vous-même." }]);
  });

  test("fichier refusé : pas une image, image absente, type réel vérifié", async () => {
    const r = await request(app).post(`/api/payments/${OFFER1}/proof`).set("Authorization", `Bearer ${T.family}`)
      .attach("image", Buffer.from("%PDF-1.4 ".repeat(100)), { filename: "x.jpg", contentType: "image/jpeg" });
    assert.equal(r.status, 400);
    assert.ok(r.body.errors.image);
    const none = await as("post", `/api/payments/${OFFER1}/proof`, T.family, { image: "x" });
    assert.equal(none.status, 400);
    assert.equal(db.all(PaymentProof).length, 0);
  });

  test("droits : prestataire 403, autre famille 404, facture déjà en vérification 409", async () => {
    assert.equal((await upload(`/api/payments/${OFFER1}/proof`, T.provider)).status, 403);
    assert.equal((await upload(`/api/payments/${OFFER1}/proof`, T.family2)).status, 404);
    db.col("Invoice").find((i) => i._id === INV1).status = "submitted";
    assert.equal((await upload(`/api/payments/${OFFER1}/proof`, T.family)).status, 409);
  });

  test("image : la famille revoit SA capture (data URL, non mise en cache) ; une autre famille 404", async () => {
    const { proofId } = await proof();
    const mine = await as("get", `/api/payments/${OFFER1}/proof/${proofId}/image`, T.family);
    assert.equal(mine.status, 200);
    assert.match(mine.body.image, /^data:image\/jpeg;base64,\/9j\//);
    assert.equal(mine.headers["cache-control"], "no-store");
    assert.equal((await as("get", `/api/payments/${OFFER1}/proof/${proofId}/image`, T.family2)).status, 404);
    assert.equal((await as("get", `/api/payments/${OFFER2}/proof/${proofId}/image`, T.family2)).status, 404);
  });

  test("limite : 10 captures par heure", async () => {
    ocrText = familySms();
    for (let i = 0; i < 10; i += 1) assert.equal((await upload(`/api/payments/${OFFER1}/proof`, T.family)).status, 201);
    assert.equal((await upload(`/api/payments/${OFFER1}/proof`, T.family)).status, 429);
  });
});

describe("Déclaration : capture obligatoire", () => {
  test("sans proofId : 400 errors.proof", async () => {
    const r = await declare({});
    assert.equal(r.status, 400);
    assert.equal(r.body.errors.proof, "Ajoutez la capture de confirmation de votre paiement.");
    assert.equal(r.body.message, "Ajoutez la capture de confirmation de votre paiement.");
  });

  test("capture d'une autre facture ou d'une autre famille : 400", async () => {
    const other = await proof(T.family2, OFFER2);
    const r = await declare({ proofId: other.proofId });
    assert.equal(r.status, 400);
    assert.ok(r.body.errors.proof);
    assert.equal(inv(INV1).status, "pending");
  });
});

describe("Rapprochement automatique", () => {
  test("déclaration puis reçu : en attente du reçu, puis validée seule à l'ajout au registre", async () => {
    const { proofId } = await proof();
    const r = await declare({ proofId });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.autoValidated, false);
    assert.equal(r.body.invoice.status, "submitted");
    assert.deepEqual(r.body.invoice.review, { state: "verifying", message: "Vérification en cours : vous serez prévenu(e) dès que votre paiement est confirmé." });
    assert.ok(!JSON.stringify(r.body).includes("receipt_not_found"), "aucun détail du registre pour la famille");
    assert.deepEqual(inv(INV1).review.reasons, ["receipt_not_found"]);
    assert.equal(inv(INV1).review.state, "waiting_receipt");
    const notes = db.all(Notification).filter((n) => n.userId === ADMIN);
    assert.equal(notes[0].title, "Paiement déclaré : chargez le reçu ISD correspondant");
    // GET famille : forme simple, jamais les raisons
    const g = await as("get", `/api/payments/${OFFER1}`, T.family);
    assert.equal(g.body.invoice.review.state, "verifying");
    assert.equal(g.body.payment.steps.length, 5);
    assert.match(g.body.payment.steps[1], /Envoyez exactement 3 000 F au numéro ISD/);

    const add = await received();
    assert.equal(add.status, 201, JSON.stringify(add.body));
    assert.deepEqual(add.body.matched, { invoiceReference: "ISD-AAAA22" });
    assert.equal(add.body.received.invoiceReference, "ISD-AAAA22");
    const after = inv(INV1);
    assert.equal(after.status, "paid");
    assert.equal(after.autoValidated, true);
    assert.equal(after.method, "manual");
    assert.equal(after.receivedPaymentId, rps()[0]._id);
    assert.equal(markPaid.mock.callCount(), 1);
    assert.equal(markPaid.mock.calls[0].arguments[1].method, "manual");
    const log = db.all(AdminLog).find((l) => l.action === "payment_auto_validated");
    assert.ok(log);
    assert.equal(log.admin, null);
    assert.equal(log.invoice, INV1);
    assert.ok(!JSON.stringify(log.details).includes("base64"));
    // Famille : payé
    assert.equal((await as("get", `/api/payments/${OFFER1}`, T.family)).body.invoice.review.state, "paid");
  });

  test("reçu puis déclaration : validée immédiatement à la déclaration", async () => {
    ocrText = receiptSms();
    const rc = await upload("/api/admin/payments/receipts", T.admin, IMG_RECEIPT);
    assert.equal(rc.status, 201, JSON.stringify(rc.body));
    assert.equal(rc.body.transactions.length, 1);
    const t = rc.body.transactions[0];
    assert.ok(t.id);
    assert.equal(t.confidence, "high");
    assert.equal(t.duplicate, false);
    assert.equal(t.matched, null);
    assert.equal(t.senderMasked, "07 •• •• •• 01 · Kouassi A.");
    assert.equal(t.suspicious, null);
    assert.ok(!JSON.stringify(db.all(PaymentReceipt)).includes("KOUASSI"));
    assert.equal(db.all(AdminLog).find((l) => l.action === "receipt_uploaded").admin, ADMIN);

    const { proofId } = await proof();
    const r = await declare({ proofId, transactionRef: "mp261201.1530.a12345" });
    assert.equal(r.status, 200);
    assert.equal(r.body.autoValidated, true);
    assert.equal(r.body.invoice.status, "paid");
    assert.equal(db.all(Notification).filter((n) => n.title.startsWith("Paiement déclaré")).length, 0, "équipe non sollicitée");
    // Même capture rechargée : doublon, rien de plus
    ocrText = receiptSms();
    const again = await upload("/api/admin/payments/receipts", T.admin, IMG_RECEIPT);
    assert.equal(again.body.suspicious, "already_uploaded");
    assert.equal(again.body.transactions[0].duplicate, true);
    assert.deepEqual(again.body.transactions[0].matched, { invoiceReference: "ISD-AAAA22" });
    assert.equal(rps().length, 1);
  });

  test("trop-perçu : validée, écart noté et signalé à l'équipe", async () => {
    await received({ amount: 5000 });
    const { proofId } = await proof();
    const r = await declare({ proofId });
    assert.equal(r.body.autoValidated, true);
    assert.equal(inv(INV1).overpaidBy, 2000);
    assert.equal(rps()[0].overpaidBy, 2000);
    assert.ok(db.all(Notification).some((n) => n.userId === ADMIN && n.title === "Trop-perçu à rembourser"));
    const list = await as("get", "/api/admin/payments/received?state=overpaid", T.admin);
    assert.equal(list.body.received.length, 1);
    assert.equal(list.body.received[0].overpaidBy, 2000);
    const admin = await as("get", "/api/admin/payments?status=paid", T.admin);
    assert.equal(admin.body.invoices[0].autoValidated, true);
    assert.equal(admin.body.invoices[0].overpaidBy, 2000);
  });

  test("identifiant presque identique (O/0) : jamais validé, suggestion à l'équipe", async () => {
    await received({ transactionRef: "MP261201.1530.A12345" });
    const { proofId } = await proof();
    const r = await declare({ proofId, transactionRef: "MP261201.153O.A12345" });
    assert.equal(r.body.autoValidated, false);
    assert.equal(inv(INV1).status, "submitted");
    assert.deepEqual(inv(INV1).review.reasons, ["proof_ref_mismatch", "ref_near_match"]);
    assert.equal(inv(INV1).review.state, "mismatch");
    const review = await as("get", "/api/admin/payments/review", T.admin);
    assert.equal(review.status, 200);
    const item = review.body.invoices[0];
    assert.deepEqual(item.reasons, ["proof_ref_mismatch", "ref_near_match"]);
    assert.deepEqual(item.reasonLabels.map((r) => r.code), item.reasons);
    assert.equal(item.proof.ocr.transactionRef, "MP261201.1530.A12345");
    assert.ok(item.candidates.some((c) => c.transactionRef === "MP261201.1530.A12345" && c.why === "near_ref"));
    assert.equal(rps()[0].invoiceId, null);
  });

  test("confiance faible : enregistrée mais non rapprochée, puis confirmée par l'équipe → validée", async () => {
    const { proofId } = await proof();
    await declare({ proofId });
    ocrText = receiptSms({ date: false }); // pas de date/heure lue
    const rc = await upload("/api/admin/payments/receipts", T.admin, IMG_RECEIPT);
    const t = rc.body.transactions[0];
    assert.equal(t.confidence, "low");
    assert.equal(t.matched, null);
    assert.deepEqual(inv(INV1).review.reasons, ["low_confidence", "date_out_of_range"]);
    assert.equal(inv(INV1).status, "submitted");
    const put = await as("put", `/api/admin/payments/received/${t.id}`, T.admin, { receivedAt: new Date().toISOString(), confidence: "high" });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.deepEqual(put.body.matched, { invoiceReference: "ISD-AAAA22" });
    assert.equal(put.body.received.confidence, "high");
    assert.equal(inv(INV1).status, "paid");
    assert.ok(db.all(AdminLog).some((l) => l.action === "received_payment_updated"));
  });

  test("réutilisation : capture déclarée pour une autre facture (fichier ou image normalisée), reçu déjà attribué", async () => {
    // Capture seulement envoyée (jamais déclarée) pour la facture 1 : ne compte pas.
    await proof(T.family, OFFER1);
    await received({ transactionRef: "TX-OTHER-0001", senderMasked: "0702020202" });
    // … mais déclarée pour la facture 2 : la facture 1, déclarée ensuite avec la même image, est bloquée.
    const p2 = await proof(T.family2, OFFER2, familySms({ ref: "TX-OTHER-0001" }));
    const r2 = await declare({ proofId: p2.proofId, transactionRef: "TX-OTHER-0001" }, T.family2, OFFER2);
    assert.equal(r2.body.autoValidated, true, "capture jamais déclarée ailleurs : pas de réutilisation");
    await received({ transactionRef: "TX-OTHER-0002" });
    // Même image avec des octets en plus (fichier différent, image normalisée identique)
    const padded = Buffer.concat([IMG, Buffer.from("octets ajoutés après la fin de l'image")]);
    const p1 = await proof(T.family, OFFER1, familySms({ ref: "TX-OTHER-0002" }), padded);
    const r1 = await declare({ proofId: p1.proofId, transactionRef: "TX-OTHER-0002" });
    assert.equal(r1.body.autoValidated, false);
    assert.deepEqual(inv(INV1).review.reasons, ["proof_reused"]);
    const stored = db.all(PaymentProof).filter((x) => x.normSha256);
    assert.ok(new Set(stored.map((x) => x.sha256)).size > new Set(stored.map((x) => x.normSha256)).size);
  });

  test("reçu déjà attribué à une autre facture : jamais une seconde fois", async () => {
    await received({ transactionRef: "TX-USED-0001" });
    seedDeclared(INV1, "TX-USED-0001");
    assert.equal((await paymentMatch.reconcileInvoice(INV1)).autoValidated, true);
    seedDeclared(INV2, "TX-USED-0001");
    const again = await paymentMatch.reconcileInvoice(INV2);
    assert.equal(again.autoValidated, false);
    assert.deepEqual(again.reasons, ["proof_reused", "sender_mismatch"]);
  });

  test("deux factures, même identifiant : aucune validée automatiquement (ref_conflict), reçu libre", async () => {
    await received({ transactionRef: "TX-RACE-0001" });
    for (const id of [INV1, INV2]) seedDeclared(id, "TX-RACE-0001");
    const results = await Promise.all([paymentMatch.reconcileInvoice(INV1), paymentMatch.reconcileInvoice(INV2)]);
    assert.equal(results.filter((r) => r.autoValidated).length, 0);
    assert.ok(results.every((r) => r.reasons.includes("ref_conflict")));
    assert.equal(rps()[0].invoiceId, null);
    assert.equal(markPaid.mock.callCount(), 0);
  });

  test("concurrence : rapprochements simultanés d'une même facture → une seule bascule", async () => {
    await received({ transactionRef: "TX-RACE-0003" });
    seedDeclared(INV1, "TX-RACE-0003");
    const rp = rps()[0];
    const results = await Promise.all([
      paymentMatch.reconcileInvoice(INV1), paymentMatch.reconcileInvoice(INV1), paymentMatch.reconcileReceived(rp._id),
    ]);
    assert.equal(results.filter((r) => r.autoValidated).length >= 1, true);
    assert.equal(markPaid.mock.callCount(), 1);
    assert.equal(inv(INV1).status, "paid");
    assert.equal(rps()[0].invoiceId, INV1);
  });

  test("concurrence HTTP : deux familles déclarent la même référence en même temps", async () => {
    await received({ transactionRef: "TX-RACE-0002" });
    const a = await proof(T.family, OFFER1, familySms({ ref: "TX-RACE-0002" }), IMG);
    const b = await proof(T.family2, OFFER2, familySms({ ref: "TX-RACE-0002" }), IMG_OTHER);
    const [ra, rb] = await Promise.all([
      declare({ proofId: a.proofId, transactionRef: "TX-RACE-0002" }, T.family, OFFER1),
      declare({ proofId: b.proofId, transactionRef: "TX-RACE-0002" }, T.family2, OFFER2),
    ]);
    assert.ok([ra, rb].every((r) => [200, 409].includes(r.status)));
    assert.ok([ra, rb].filter((r) => r.body.autoValidated).length <= 1);
    assert.ok([inv(INV1), inv(INV2)].filter((i) => i.status === "paid").length <= 1);
    assert.ok(rps().filter((r) => r.invoiceId).length <= 1);
  });
});

describe("Raisons de non-validation (règles)", () => {
  const now = new Date("2026-12-01T12:00:00Z");
  const invoice = { _id: "i1", family: FAMILY, provider: PROVIDER, amount: 3000, createdAt: new Date("2026-12-01T10:00:00Z"), declaration: { operator: "orange", transactionRef: "REF12345" } };
  const goodProof = { ocr: { status: "done", transactionRef: "ref 12345", recipientMatch: true } };
  const rp = (x = {}) => ({ _id: "r1", operator: "orange", amount: 3000, receivedAt: new Date("2026-12-01T11:00:00Z"), confidence: "high", invoiceId: null, createdBy: ADMIN, senderMasked: "07 •• •• •• 01", ...x });
  const ev = (x = {}, extra = {}) => paymentMatch.evaluate({ invoice, proof: goodProof, exact: rp(x), now, parties: { familyPhone: "0701010101" }, ...extra });

  test("tout concorde : aucune raison", () => assert.deepEqual(ev(), []));
  test("chaque condition", () => {
    assert.deepEqual(ev({ amount: 2999 }), ["amount_too_low"]);
    assert.deepEqual(ev({ operator: "wave" }), ["operator_mismatch"]);
    assert.deepEqual(ev({ receivedAt: new Date("2026-12-01T09:49:00Z") }), ["date_out_of_range"]);
    assert.deepEqual(ev({ receivedAt: new Date("2026-12-01T09:51:00Z") }), []); // tolérance 10 min
    assert.deepEqual(ev({ receivedAt: new Date("2026-12-01T12:11:00Z") }), ["date_out_of_range"]);
    assert.deepEqual(ev({ receivedAt: null }), ["date_out_of_range"]);
    assert.deepEqual(ev({ confidence: "low" }), ["low_confidence"]);
    assert.deepEqual(ev({ invoiceId: "autre" }), ["proof_reused"]);
    assert.deepEqual(ev({}, { proofReused: true }), ["proof_reused"]);
    assert.deepEqual(ev({}, { proof: { ocr: { ...goodProof.ocr, recipientMatch: false } } }), ["recipient_mismatch"]);
    assert.deepEqual(ev({}, { proof: { ocr: { ...goodProof.ocr, recipientMatch: null } } }), []);
    assert.deepEqual(ev({ createdBy: FAMILY }), ["self_involved"]);
    assert.deepEqual(ev({ confirmedBy: PROVIDER }), ["self_involved"]);
    assert.deepEqual(ev({ history: [{ by: ADMIN }, { by: PROVIDER }] }), ["self_involved"]);
    assert.deepEqual(ev({}, { parties: { adminInvolved: true, familyPhone: "0701010101" } }), ["self_involved"]);
    // Expéditeur : téléphone de la famille (chiffres visibles) ; un nom ne compare rien
    assert.deepEqual(ev({ senderMasked: "07 •• •• •• 01" }), []);
    assert.deepEqual(ev({ senderMasked: "05 •• •• •• 56" }), ["sender_mismatch"]);
    assert.deepEqual(ev({ senderMasked: "Aya K." }), ["sender_unverified"]);
    assert.deepEqual(ev({ senderMasked: null }), ["sender_unverified"]);
    assert.deepEqual(ev({ senderMasked: "05 •• •• •• 56" }, { parties: {} }), ["sender_unverified"]);
    // Nom lu concordant (nom complet + prénom ou initiale) : corroboré, même si le numéro diffère
    const named = { parties: { familyPhone: "0701010101", familyFirstName: "Awa", familyLastName: "Koné" } };
    assert.deepEqual(ev({ senderMasked: "Kone A.", senderName: "kone awa" }, named), []);
    assert.deepEqual(ev({ senderMasked: "05 •• •• •• 56 · Kone A.", senderName: "kone awa" }, named), []);
    assert.deepEqual(ev({ senderMasked: "Awa Koné" }, named), []); // saisi par l'équipe
    assert.deepEqual(ev({ senderMasked: "Awa K." }, named), ["sender_unverified"]);
    assert.deepEqual(ev({ senderMasked: "Jean Yao" }, named), ["sender_unverified"]);
    // Reçu suspect, conflit d'identifiant, date sans heure comparée au jour
    assert.deepEqual(ev({ suspicious: "same_as_family_proof" }), ["suspicious_receipt"]);
    assert.deepEqual(ev({ suspicious: "already_uploaded", suspiciousOverride: { by: ADMIN } }), ["suspicious_receipt"]);
    assert.deepEqual(ev({}, { refConflict: true }), ["ref_conflict"]);
    assert.deepEqual(ev({ receivedDateOnly: true, receivedAt: new Date("2026-12-01T00:00:00Z"), confidence: "low" }), ["low_confidence"]);
    assert.deepEqual(ev({ receivedDateOnly: true, receivedAt: new Date("2026-11-30T00:00:00Z"), confidence: "low" }), ["low_confidence", "date_out_of_range"]);
    // Capture famille
    assert.deepEqual(ev({}, { proof: { ocr: { status: "done", transactionRef: "REF12346" } } }), ["proof_ref_mismatch"]);
    assert.deepEqual(ev({}, { proof: { ocr: { status: "failed", transactionRef: null } } }), ["proof_unreadable"]);
    assert.deepEqual(ev({}, { proof: { ocr: { status: "done", transactionRef: null } } }), ["proof_unreadable"]);
    assert.deepEqual(ev({}, { proof: null }), ["proof_unreadable"]);
    assert.deepEqual(paymentMatch.evaluate({ invoice, proof: goodProof, exact: null, now }), ["receipt_not_found"]);
    assert.deepEqual(paymentMatch.evaluate({ invoice, proof: goodProof, exact: null, nearMatches: [rp()], now }), ["ref_near_match"]);
  });
  test("libellés lisibles pour chaque raison", () => {
    for (const code of ["receipt_not_found", "amount_too_low", "operator_mismatch", "date_out_of_range", "ref_near_match", "low_confidence", "proof_reused", "recipient_mismatch", "self_involved", "sender_mismatch", "proof_ref_mismatch", "proof_unreadable", "sender_unverified", "suspicious_receipt", "ref_conflict"]) {
      assert.ok(paymentMatch.REASON_LABELS[code], code);
    }
  });

  test("intégration : montant insuffisant et mauvais opérateur restent « à vérifier »", async () => {
    await received({ amount: 2000, operator: "wave" });
    const { proofId } = await proof();
    const r = await declare({ proofId });
    assert.equal(r.body.autoValidated, false);
    assert.deepEqual(inv(INV1).review.reasons, ["operator_mismatch", "amount_too_low"]);
    assert.equal(inv(INV1).status, "submitted"); // jamais de refus automatique
  });

  test("intégration : capture avec un autre destinataire bloque la validation", async () => {
    await received();
    const { proofId } = await proof(T.family, OFFER1, familySms({ to: "0505050505" }));
    const r = await declare({ proofId });
    assert.equal(r.body.autoValidated, false);
    assert.deepEqual(inv(INV1).review.reasons, ["recipient_mismatch"]);
  });
});

describe("Espace ISD : registre et droits", () => {
  test("famille 403 ; administrateur sans code de double authentification 401", async () => {
    for (const [m, url] of [["get", "/api/admin/payments/received"], ["get", "/api/admin/payments/review"], ["post", "/api/admin/payments/received"]]) {
      assert.equal((await as(m, url, T.family, {})).status, 403, url);
      const r = await as(m, url, T.admin2faNoCode, {});
      assert.equal(r.status, 401, url);
      assert.equal(r.body.code, "2FA_REQUIRED");
    }
    assert.equal((await upload("/api/admin/payments/receipts", T.family)).status, 403);
    const withCode = jwt.sign({ id: ADMIN_2FA, role: "family", mfa: true }, process.env.JWT_SECRET, { expiresIn: "1h" });
    assert.equal((await as("get", "/api/admin/payments/received", withCode)).status, 200);
  });

  test("saisie manuelle validée ; doublon 409 ; expéditeur masqué", async () => {
    const bad = await received({ amount: -5, operator: "paypal", receivedAt: "hier" });
    assert.equal(bad.status, 400);
    assert.ok(bad.body.errors.amount && bad.body.errors.operator && bad.body.errors.receivedAt);
    assert.equal((await received({ receivedAt: new Date(Date.now() + DAY).toISOString() })).status, 400);
    const ok = await received({ senderMasked: "Aya 0707123456" });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.received.senderMasked, "Aya 07 •• •• •• 56");
    assert.equal(ok.body.received.source, "manual");
    assert.equal(ok.body.matched, null);
    assert.equal((await received({ transactionRef: "mp261201.1530.a12345 " })).status, 409);
    assert.ok(db.all(AdminLog).some((l) => l.action === "received_payment_created" && l.admin === ADMIN));
  });

  test("registre paginé et filtré ; suppression seulement si non rapproché (journalisée)", async () => {
    await received({ transactionRef: "TX-FREE-0001" });
    await received({ transactionRef: "TX-USED-0002" });
    seedDeclared(INV1, "TX-USED-0002");
    assert.equal((await paymentMatch.reconcileInvoice(INV1)).autoValidated, true);
    const unmatched = await as("get", "/api/admin/payments/received?state=unmatched&page=1", T.admin);
    assert.deepEqual(unmatched.body.received.map((r) => r.transactionRef), ["TX-FREE-0001"]);
    assert.equal(unmatched.body.hasMore, false);
    assert.equal(unmatched.body.page, 1);
    const matched = await as("get", "/api/admin/payments/received?state=matched", T.admin);
    assert.equal(matched.body.received[0].invoiceReference, "ISD-AAAA22");
    const used = rps().find((r) => r.transactionRef === "TX-USED-0002");
    const free = rps().find((r) => r.transactionRef === "TX-FREE-0001");
    assert.equal((await as("delete", `/api/admin/payments/received/${used._id}`, T.admin)).status, 409);
    assert.equal((await as("put", `/api/admin/payments/received/${used._id}`, T.admin, { amount: 1 })).status, 409);
    assert.equal((await as("delete", `/api/admin/payments/received/${free._id}`, T.admin)).status, 200);
    assert.equal(rps().length, 1);
    assert.ok(db.all(AdminLog).some((l) => l.action === "received_payment_deleted"));
  });

  test("images : journalisées avant affichage ; capture famille et reçu", async () => {
    const { proofId } = await proof();
    const r = await as("get", `/api/admin/payments/proofs/${proofId}/image`, T.admin);
    assert.equal(r.status, 200);
    assert.match(r.body.image, /^data:image\/jpeg;base64,/);
    assert.ok(db.all(AdminLog).some((l) => l.action === "payment_proof_viewed" && l.invoice === INV1));
    ocrText = receiptSms();
    const rc = await upload("/api/admin/payments/receipts", T.admin, IMG_RECEIPT);
    assert.equal((await as("get", `/api/admin/payments/receipts/${rc.body.receiptId}/image`, T.admin)).status, 200);
    assert.ok(db.all(AdminLog).some((l) => l.action === "payment_receipt_viewed"));
    assert.equal((await as("get", `/api/admin/payments/receipts/${rc.body.receiptId}/image`, T.family)).status, 403);
  });

  test("validation manuelle existante : toujours possible ; refus impossible une fois rapprochée", async () => {
    const { proofId } = await proof();
    await declare({ proofId });
    mock.method(AdminLog, "create", async (x) => x);
    const ok = await as("post", `/api/admin/payments/${INV1}/confirm`, T.admin);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(inv(INV1).status, "paid");
    assert.equal(inv(INV1).autoValidated, false);
    assert.equal(markPaid.mock.calls[0].arguments[1].by, ADMIN);
    // Facture rapprochée mais pas encore réglée : refus impossible
    const d = db.col("Invoice").find((i) => i._id === INV2);
    d.status = "submitted";
    d.receivedPaymentId = "64c0000000000000000000d9";
    const rej = await as("post", `/api/admin/payments/${INV2}/reject`, T.admin, { reason: "Transaction introuvable" });
    assert.equal(rej.status, 409);
  });
});

describe("Conservation des captures", () => {
  const blob = Buffer.from([1, 2, 3]);
  const proofDoc = (x) => ({ invoiceId: INV1, offerId: OFFER1, family: FAMILY, mime: "image/jpeg", sha256: "a".repeat(64), file: blob, hasFile: true, ...x });

  test("preuves : non déclarées 7 jours ; déclarées 90 jours après la décision", async () => {
    const now = new Date();
    db.col("Invoice").find((i) => i._id === INV1).status = "paid";
    db.col("Invoice").find((i) => i._id === INV1).paidAt = new Date(now - 91 * DAY);
    db.col("Invoice").find((i) => i._id === INV2).status = "paid";
    db.col("Invoice").find((i) => i._id === INV2).paidAt = new Date(now - 10 * DAY);
    db.seed(PaymentProof, [
      proofDoc({ _id: "64c00000000000000000aa01", createdAt: new Date(now - 8 * DAY) }),
      proofDoc({ _id: "64c00000000000000000aa02", createdAt: new Date(now - 6 * DAY) }),
      proofDoc({ _id: "64c00000000000000000aa03", createdAt: new Date(now - 100 * DAY), declaredAt: new Date(now - 99 * DAY) }),
      proofDoc({ _id: "64c00000000000000000aa04", invoiceId: INV2, createdAt: new Date(now - 12 * DAY), declaredAt: new Date(now - 11 * DAY) }),
    ]);
    const r = await purgePaymentImages(now);
    assert.deepEqual({ orphans: r.orphans, proofs: r.proofs }, { orphans: 1, proofs: 1 });
    const byId = Object.fromEntries(db.all(PaymentProof).map((p) => [p._id, p]));
    assert.equal(byId["64c00000000000000000aa01"].hasFile, false);
    assert.equal(byId["64c00000000000000000aa01"].file, undefined);
    assert.equal(byId["64c00000000000000000aa02"].hasFile, true);
    assert.equal(byId["64c00000000000000000aa03"].hasFile, false);
    assert.equal(byId["64c00000000000000000aa04"].hasFile, true);
    assert.equal(new Date(byId["64c00000000000000000aa04"].deleteAfter).getTime(), new Date(now - 10 * DAY).getTime() + 90 * DAY);
    // Données extraites conservées
    assert.equal(byId["64c00000000000000000aa03"].sha256, "a".repeat(64));
  });

  test("reçus : 90 jours après le dernier rapprochement (ou l'envoi)", async () => {
    const now = new Date();
    db.seed(PaymentReceipt, [
      { _id: "64c00000000000000000bb01", uploadedBy: ADMIN, mime: "image/jpeg", sha256: "b".repeat(64), file: blob, hasFile: true, createdAt: new Date(now - 100 * DAY) },
      { _id: "64c00000000000000000bb02", uploadedBy: ADMIN, mime: "image/jpeg", sha256: "c".repeat(64), file: blob, hasFile: true, createdAt: new Date(now - 100 * DAY) },
      { _id: "64c00000000000000000bb03", uploadedBy: ADMIN, mime: "image/jpeg", sha256: "d".repeat(64), file: blob, hasFile: true, createdAt: new Date(now - 5 * DAY) },
    ]);
    db.seed(ReceivedPayment, { operator: "orange", transactionRef: "TX-KEEP-01", amount: 3000, source: "ocr", confidence: "high", createdBy: ADMIN, receiptId: "64c00000000000000000bb02", invoiceId: INV1, matchedAt: new Date(now - 20 * DAY) });
    const r = await purgePaymentImages(now);
    assert.equal(r.receipts, 1);
    const byId = Object.fromEntries(db.all(PaymentReceipt).map((p) => [p._id, p]));
    assert.equal(byId["64c00000000000000000bb01"].hasFile, false);
    assert.equal(byId["64c00000000000000000bb02"].hasFile, true);
    assert.equal(byId["64c00000000000000000bb03"].hasFile, true);
    assert.equal(rps().length, 1, "registre conservé");
  });

  test("capture purgée : plus déclarable, image 410", async () => {
    const { proofId } = await proof();
    db.col("PaymentProof")[0].hasFile = false;
    delete db.col("PaymentProof")[0].file;
    assert.equal((await declare({ proofId })).status, 400);
    assert.equal((await as("get", `/api/payments/${OFFER1}/proof/${proofId}/image`, T.family)).status, 410);
  });
});

// ================================
// Revue de sécurité (E1–E4, M1–M6, F1–F3)
// ================================
const zlib = require("zlib");
const photoImage = require("../services/photoImage");
const { parseMultipart } = require("../utils/multipart");

// PNG fabriqué à la main : en-tête IHDR (entrelacement au choix) et IDAT compressé.
function pngWith({ width, height, interlace, raw }) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = interlace;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

describe("Revue : images (E1, M1)", () => {
  test("bombe PNG entrelacée : refusée à l'envoi, décodage borné (photos de profil comprises)", async () => {
    // 100 × 100 annoncés, 64 Mo de zéros compressés en quelques dizaines de Ko.
    const bomb = pngWith({ width: 100, height: 100, interlace: 1, raw: Buffer.alloc(64 * 1024 * 1024) });
    assert.ok(bomb.length < 200 * 1024, `fichier compact (${bomb.length} octets)`);
    const r = await request(app).post(`/api/payments/${OFFER1}/proof`).set("Authorization", `Bearer ${T.family}`)
      .attach("image", bomb, { filename: "c.png", contentType: "image/png" });
    assert.equal(r.status, 400);
    assert.match(r.body.message, /entrelacé/);
    assert.throws(() => photoImage.decode(bomb), /trop volumineuses/);
    // Dimensions contrôlées avant tout décodage
    const huge = pngWith({ width: 5000, height: 5000, interlace: 0, raw: Buffer.alloc(10) });
    assert.throws(() => photoImage.decode(huge), /trop grande/);
  });

  test("PNG entrelacé légitime (petit) : toujours décodé pour les photos de profil", () => {
    const w = 4; const h = 4;
    // Adam7 sur 4×4 : passes 1, 3, 5, 6, 7 non vides ; données brutes nulles de bonne taille.
    const sizes = [[1, 1], [1, 1], [2, 1], [2, 2], [4, 2]]; // (largeur, hauteur) des passes non vides
    const raw = Buffer.concat(sizes.map(([pw, ph]) => Buffer.alloc(ph * (1 + pw * 3))));
    const img = photoImage.decode(pngWith({ width: w, height: h, interlace: 1, raw }));
    assert.equal(img.width, 4);
  });

  test("WebP refusé : « Envoyez une capture en JPG ou PNG. »", async () => {
    const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 4, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(1100)]);
    const r = await request(app).post(`/api/payments/${OFFER1}/proof`).set("Authorization", `Bearer ${T.family}`)
      .attach("image", webp, { filename: "c.webp", contentType: "image/webp" });
    assert.equal(r.status, 400);
    assert.equal(r.body.message, "Envoyez une capture en JPG ou PNG.");
  });

  test("capture famille illisible : jamais de validation automatique (proof_unreadable)", async () => {
    await received();
    mock.method(paymentOcr, "recognizeText", async () => { throw new Error("échec"); });
    const up = await upload(`/api/payments/${OFFER1}/proof`, T.family);
    const r = await declare({ proofId: up.body.proofId });
    assert.equal(r.body.autoValidated, false);
    assert.deepEqual(inv(INV1).review.reasons, ["proof_unreadable"]);
  });

  test("tâche OCR comptée active jusqu'à sa vraie fin (après un délai dépassé)", async () => {
    let finish;
    mock.method(paymentOcr, "recognizeText", () => new Promise((resolve) => { finish = resolve; }));
    const r = await paymentOcr.analyze(IMG);
    assert.equal(r.ocr.status, "failed");
    assert.equal(paymentOcr.activeCount(), 1, "la lecture tourne encore");
    finish("texte");
    await new Promise((x) => setImmediate(x));
    assert.equal(paymentOcr.activeCount(), 0);
  });
});

describe("Revue : rapprochement (E2, E4, M2, M3, M6)", () => {
  test("famille membre de l'équipe : self_involved", async () => {
    db.col("User").find((u) => u._id === FAMILY).isAdmin = true;
    await received();
    seedDeclared(INV1, "MP261201.1530.A12345");
    const r = await paymentMatch.reconcileInvoice(INV1);
    assert.deepEqual(r.reasons, ["self_involved"]);
  });

  test("expéditeur ≠ téléphone de la famille : sender_mismatch (revue manuelle, jamais refus)", async () => {
    await received({ senderMasked: "0505123456" });
    seedDeclared(INV1, "MP261201.1530.A12345");
    const r = await paymentMatch.reconcileInvoice(INV1);
    assert.deepEqual(r.reasons, ["sender_mismatch"]);
    assert.equal(inv(INV1).status, "submitted");
  });

  test("identifiant lu sur la capture ≠ identifiant saisi : proof_ref_mismatch", async () => {
    await received({ transactionRef: "TX-TYPED-0001" });
    const { proofId } = await proof(); // capture : MP261201.1530.A12345
    const r = await declare({ proofId, transactionRef: "TX-TYPED-0001" });
    assert.equal(r.body.autoValidated, false);
    assert.deepEqual(inv(INV1).review.reasons, ["proof_ref_mismatch"]);
  });

  test("correction journalisée avant / après ; la validation automatique cite l'auteur du registre", async () => {
    const add = await received({ transactionRef: "TX-FIX-0001", amount: 2000 });
    seedDeclared(INV1, "TX-FIX-0001");
    await paymentMatch.reconcileInvoice(INV1);
    const put = await as("put", `/api/admin/payments/received/${add.body.received._id}`, T.admin, { amount: 3000 });
    assert.equal(put.status, 200);
    const log = db.all(AdminLog).find((l) => l.action === "received_payment_updated");
    assert.equal(log.details.before.amount, 2000);
    assert.equal(log.details.after.amount, 3000);
    assert.equal(log.details.after.transactionRef, "TX-FIX-0001");
    const auto = db.all(AdminLog).find((l) => l.action === "payment_auto_validated");
    assert.equal(auto.details.registryCreatedBy, ADMIN);
    assert.equal(auto.details.registryConfirmedBy, ADMIN);
  });

  test("validation manuelle ET automatique simultanées : une seule bascule", async () => {
    await received();
    seedDeclared(INV1, "MP261201.1530.A12345");
    const [auto, manual] = await Promise.all([
      paymentMatch.reconcileInvoice(INV1),
      paymentMatch.confirmManual(INV1, { by: ADMIN }),
    ]);
    assert.equal(markPaid.mock.callCount(), 1);
    assert.equal(inv(INV1).status, "paid");
    assert.equal([auto.autoValidated, manual.ok].filter(Boolean).length, 1);
    assert.equal(rps().filter((r) => r.invoiceId).length, 1);
  });

  test("validation manuelle : rattache l'entrée libre du registre, sinon avertit", async () => {
    // Entrée de confiance faible (pas de validation auto), même identifiant
    db.seed(ReceivedPayment, { operator: "orange", transactionRef: "TX-MAN-0001", amount: 5000, receivedAt: new Date(), source: "ocr", confidence: "low", createdBy: ADMIN });
    seedDeclared(INV1, "TX-MAN-0001");
    await paymentMatch.reconcileInvoice(INV1);
    const r = await as("post", `/api/admin/payments/${INV1}/confirm`, T.admin);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.warnings, []);
    assert.equal(rps()[0].invoiceId, INV1);
    assert.equal(inv(INV1).receivedPaymentId, rps()[0]._id);
    assert.equal(inv(INV1).overpaidBy, 2000);
    assert.equal(inv(INV1).autoValidated, false);
    // Sans entrée au registre : validée, avec avertissement
    seedDeclared(INV2, "TX-MAN-0002");
    const r2 = await as("post", `/api/admin/payments/${INV2}/confirm`, T.admin);
    assert.equal(r2.status, 200);
    assert.deepEqual(r2.body.warnings.map((w) => w.code), ["no_received_payment"]);
  });

  test("déclaration refusée si la facture est déjà rattachée à un paiement reçu", async () => {
    const { proofId } = await proof();
    db.col("Invoice").find((i) => i._id === INV1).receivedPaymentId = "64c0000000000000000000d9";
    assert.equal((await declare({ proofId })).status, 409);
  });

  test("reprise périodique d'une facture verrouillée non finalisée", async () => {
    await received({ transactionRef: "TX-STUCK-001" });
    const rp = rps()[0];
    seedDeclared(INV1, "TX-STUCK-001");
    Object.assign(db.col("Invoice").find((i) => i._id === INV1), { receivedPaymentId: rp._id, autoValidated: true });
    db.col("ReceivedPayment")[0].invoiceId = INV1;
    assert.equal(await paymentMatch.resumeLocked(), 1);
    assert.equal(inv(INV1).status, "paid");
    assert.equal(await paymentMatch.resumeLocked(), 0);
  });
});

describe("Revue : reçus de l'équipe (E3)", () => {
  test("paiement sortant ignoré ; autre destinataire lu → confiance faible", async () => {
    ocrText = familySms({ ref: "MP261201.1530.Z99999" }); // transfert ENVOYÉ
    const out = await upload("/api/admin/payments/receipts", T.admin, IMG_RECEIPT);
    assert.equal(out.body.transactions.length, 0);
    assert.equal(out.body.ignored, 1);
    ocrText = `${receiptSms({ ref: "TX-DEST-0001" })} Destinataire: 0505050505`;
    const r = await upload("/api/admin/payments/receipts", T.admin, IMG_RECEIPT2);
    assert.equal(r.body.transactions[0].confidence, "low");
  });

  test("reçu identique à une capture de famille : suspicious, confiance faible", async () => {
    await proof(); // capture famille IMG
    ocrText = receiptSms({ ref: "TX-SUSP-0001" });
    const r = await upload("/api/admin/payments/receipts", T.admin, IMG);
    assert.equal(r.body.suspicious, "same_as_family_proof");
    assert.equal(r.body.transactions[0].confidence, "low");
    assert.equal(r.body.transactions[0].suspicious, "same_as_family_proof");
    assert.equal(rps()[0].confidence, "low");
  });
});

describe("Revue : limites et divers (M4, M5, F1, F2)", () => {
  test("au plus 5 captures non déclarées par facture (les plus anciennes supprimées)", async () => {
    ocrText = familySms();
    for (let i = 0; i < 7; i += 1) {
      assert.equal((await upload(`/api/payments/${OFFER1}/proof`, T.family)).status, 201);
      db.col("PaymentProof").forEach((x, j) => { x.createdAt = new Date(Date.now() - (100 - j) * 1000); });
    }
    const all = db.all(PaymentProof);
    assert.equal(all.filter((x) => x.hasFile).length, 5);
    assert.equal(all.filter((x) => !x.hasFile && x.file === undefined).length, 2);
  });

  test("déclaration : 10 tentatives par heure (le doublon 409 compte)", async () => {
    const { proofId } = await proof();
    db.col("Invoice").find((i) => i._id === INV2).status = "paid"; // identifiant rattaché à une facture payée : 409
    db.col("Invoice").find((i) => i._id === INV2).declaration = { operator: "orange", transactionRef: "TX-DUP-0001" };
    for (let i = 0; i < 10; i += 1) assert.equal((await declare({ proofId, transactionRef: "TX-DUP-0001" })).status, 409);
    assert.equal((await declare({ proofId, transactionRef: "TX-DUP-0001" })).status, 429);
  });

  test("purge : échéances futures ignorées, reçus repoussés par un rapprochement récent", async () => {
    const now = new Date();
    db.seed(PaymentProof, { _id: "64c00000000000000000aa09", invoiceId: INV1, offerId: OFFER1, family: FAMILY, mime: "image/jpeg", sha256: "e".repeat(64), file: Buffer.from([1]), hasFile: true, declaredAt: new Date(now - 5 * DAY), deleteAfter: new Date(now.getTime() + DAY), createdAt: new Date(now - 5 * DAY) });
    db.seed(PaymentReceipt, { _id: "64c00000000000000000bb09", uploadedBy: ADMIN, mime: "image/jpeg", sha256: "f".repeat(64), file: Buffer.from([1]), hasFile: true, createdAt: new Date(now - 100 * DAY), deleteAfter: new Date(now - 10 * DAY) });
    db.seed(ReceivedPayment, { operator: "orange", transactionRef: "TX-RECENT-01", amount: 3000, source: "ocr", confidence: "high", createdBy: ADMIN, receiptId: "64c00000000000000000bb09", invoiceId: INV2, matchedAt: new Date(now - 5 * DAY) });
    const r = await purgePaymentImages(now);
    assert.deepEqual(r, { orphans: 0, proofs: 0, receipts: 0, senderNames: 0 });
    const rc = db.all(PaymentReceipt)[0];
    assert.equal(rc.hasFile, true);
    assert.equal(new Date(rc.deleteAfter).getTime(), new Date(now - 5 * DAY).getTime() + 90 * DAY);
  });

  test("multipart : pas de pollution de prototype, délimiteur suivi de CRLF obligatoire", () => {
    const b = "XyZ";
    const body = Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="__proto__"\r\n\r\npolluted\r\n--${b}\r\nContent-Disposition: form-data; name="image"; filename="a.jpg"\r\nContent-Type: image/jpeg\r\n\r\nDATA\r\n--${b}--\r\n`);
    const parsed = parseMultipart(body, `multipart/form-data; boundary=${b}`);
    assert.equal(Object.getPrototypeOf(parsed.fields), null);
    assert.equal(parsed.fields.__proto__, "polluted"); // simple clé
    assert.equal({}.polluted, undefined);
    assert.equal(parsed.files.image.buf.toString(), "DATA");
    const bad = Buffer.from(`--${b}XContent-Disposition: form-data; name="image"\r\n\r\nX\r\n--${b}--`);
    assert.equal(parseMultipart(bad, `multipart/form-data; boundary=${b}`), null);
  });
});

// ================================
// Retours E2E (suspicion, vol d'identifiant, blocage de la victime, faibles)
// ================================
describe("E2E : reçu suspect", () => {
  test("suspicion enregistrée, exposée, dérogation explicite exigée, jamais d'automatique", async () => {
    const { proofId } = await proof(); // capture famille IMG
    await declare({ proofId });
    ocrText = receiptSms(); // même identifiant, même image que la capture de la famille
    const rc = await upload("/api/admin/payments/receipts", T.admin, IMG);
    assert.equal(rc.body.suspicious, "same_as_family_proof");
    assert.equal(db.all(PaymentReceipt)[0].suspicious, "same_as_family_proof");
    const entry = rps()[0];
    assert.equal(entry.suspicious, "same_as_family_proof");
    const low = await as("get", "/api/admin/payments/received?state=low", T.admin);
    assert.equal(low.body.received[0].suspicious, "same_as_family_proof");
    assert.equal(low.body.received[0].suspiciousOverridden, false);
    assert.equal(low.body.received[0].senderName, undefined, "nom lu jamais renvoyé");
    // Confirmation sans dérogation : 409
    const no = await as("put", `/api/admin/payments/received/${entry._id}`, T.admin, { confidence: "high" });
    assert.equal(no.status, 409);
    assert.equal(no.body.code, "suspicious_receipt");
    // Avec dérogation : confirmée, journalisée, mais la facture reste à vérifier
    const yes = await as("put", `/api/admin/payments/received/${entry._id}`, T.admin, { confidence: "high", overrideSuspicious: true });
    assert.equal(yes.status, 200);
    assert.equal(yes.body.matched, null);
    assert.equal(yes.body.received.suspiciousOverridden, true);
    assert.equal(inv(INV1).status, "submitted");
    assert.ok(inv(INV1).review.reasons.includes("suspicious_receipt"));
    const log = db.all(AdminLog).find((l) => l.action === "received_payment_updated");
    assert.equal(log.details.overrideSuspicious, true);
    assert.equal(log.admin, ADMIN);
    assert.ok(rps()[0].history.some((h) => h.action === "suspicion_overridden" && h.by === ADMIN));
    const review = await as("get", "/api/admin/payments/review", T.admin);
    assert.ok(review.body.invoices[0].candidates.some((c) => c.suspicious === "same_as_family_proof"));
    // « Valider » (geste manuel) : rattachée, avec avertissement
    const ok = await as("post", `/api/admin/payments/${INV1}/confirm`, T.admin);
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.warnings.map((w) => w.code), ["suspicious_receipt"]);
    assert.equal(rps()[0].invoiceId, INV1);
  });
});

describe("E2E : vol d'identifiant et blocage de la victime", () => {
  test("une autre famille déclare l'identifiant d'un paiement reçu : jamais validée (expéditeur)", async () => {
    await received({ transactionRef: "TX-STOLEN-01" }); // payé depuis le téléphone de la famille 1
    const p2 = await proof(T.family2, OFFER2, familySms({ ref: "TX-STOLEN-01" }));
    const r = await declare({ proofId: p2.proofId, transactionRef: "TX-STOLEN-01" }, T.family2, OFFER2);
    assert.equal(r.status, 200);
    assert.equal(r.body.autoValidated, false);
    assert.deepEqual(inv(INV2).review.reasons, ["sender_mismatch"]);
    assert.equal(rps()[0].invoiceId, null);
  });

  test("expéditeur corroboré par le NOM lu (numéro d'un proche) : validée", async () => {
    ocrText = receiptSms({ ref: "CI261201.1530.N12345", from: "0505123456" }).replace("KOUASSI AYA", "KONE AWA");
    await upload("/api/admin/payments/receipts", T.admin, IMG_RECEIPT);
    assert.equal(rps()[0].senderName, "kone awa");
    const { proofId } = await proof(T.family, OFFER1, familySms({ ref: "CI261201.1530.N12345" }));
    const r = await declare({ proofId, transactionRef: "CI261201.1530.N12345" });
    assert.equal(r.body.autoValidated, true, JSON.stringify(inv(INV1).review));
    assert.equal(rps()[0].senderName, null, "nom lu effacé au rapprochement");
  });

  test("sans expéditeur vérifiable : sender_unverified", async () => {
    await received({ transactionRef: "TX-NOSENDER-1", senderMasked: "" });
    const { proofId } = await proof(T.family, OFFER1, familySms({ ref: "TX-NOSENDER-1" }));
    const r = await declare({ proofId, transactionRef: "TX-NOSENDER-1" });
    assert.equal(r.body.autoValidated, false);
    assert.deepEqual(inv(INV1).review.reasons, ["sender_unverified"]);
  });

  test("la victime n'est pas bloquée : identifiant déjà déclaré ailleurs → accepté, les deux en ref_conflict", async () => {
    const thief = await proof(T.family2, OFFER2, familySms({ ref: "TX-VICTIM-01" }));
    assert.equal((await declare({ proofId: thief.proofId, transactionRef: "TX-VICTIM-01" }, T.family2, OFFER2)).status, 200);
    const victim = await proof(T.family, OFFER1, familySms({ ref: "TX-VICTIM-01" }), IMG_OTHER);
    const r = await declare({ proofId: victim.proofId, transactionRef: "TX-VICTIM-01" });
    assert.equal(r.status, 200);
    assert.equal(r.body.invoice.review.state, "verifying");
    assert.ok(inv(INV1).review.reasons.includes("ref_conflict"));
    assert.ok(inv(INV2).review.reasons.includes("ref_conflict"));
    // Le reçu arrive : aucune des deux n'est validée automatiquement
    const add = await received({ transactionRef: "TX-VICTIM-01" });
    assert.equal(add.body.matched, null);
    assert.equal(inv(INV1).status, "submitted");
    assert.equal(inv(INV2).status, "submitted");
    const review = await as("get", "/api/admin/payments/review", T.admin);
    assert.ok(review.body.invoices.every((i) => i.reasons.includes("ref_conflict")));
    assert.ok(review.body.invoices.every((i) => i.proof.reused === false));
    assert.ok(review.body.invoices[0].reasonLabels.some((l) => l.code === "ref_conflict" && l.label === "Même identifiant déclaré par une autre famille"));
  });
});

describe("E2E : faibles", () => {
  test("identifiant saisi avec des espaces internes : normalisé comme le registre", async () => {
    await received();
    const { proofId } = await proof();
    const r = await declare({ proofId, transactionRef: " mp261201 .1530. a12345 " });
    assert.equal(r.status, 200);
    assert.equal(inv(INV1).declaration.transactionRef, "MP261201.1530.A12345");
    assert.equal(r.body.autoValidated, true);
  });

  test("expéditeur saisi avec +225 ou 00225 : masqué sur le numéro local", async () => {
    const a = await received({ transactionRef: "TX-MASK-0001", senderMasked: "+225 07 01 01 01 01" });
    assert.equal(a.body.received.senderMasked, "07 •• •• •• 01");
    const b = await received({ transactionRef: "TX-MASK-0002", senderMasked: "Awa 002250701010101" });
    assert.equal(b.body.received.senderMasked, "Awa 07 •• •• •• 01");
  });

  test("fichier de plus de 8 Mo : 413", async () => {
    const big = Buffer.concat([IMG, Buffer.alloc(8 * 1024 * 1024 + 10 - IMG.length)]);
    const r = await request(app).post(`/api/payments/${OFFER1}/proof`).set("Authorization", `Bearer ${T.family}`)
      .attach("image", big, { filename: "c.jpg", contentType: "image/jpeg" });
    assert.equal(r.status, 413);
  });
});
