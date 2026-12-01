// Parseurs des confirmations Mobile Money : textes d'exemple SYNTHÉTIQUES (aucun vrai reçu).
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const p = require("../services/paymentParsers");

const ISD = "+225 07 07 07 07 07";
const T = {
  orangeIn: "Orange Money\nVous avez reçu 3 000 FCFA du 0707123412 (KOUASSI AYA) le 01/12/2026 à 15:30. Nouveau solde: 15 500 FCFA. ID Trans: CI261201.1530.B67890",
  orangeOut: "Transfert de 3000 FCFA vers le 0707070707 réussi le 01/12/2026 15:30. Frais: 0 FCFA. Nouveau solde: 12 500 FCFA. ID Trans: MP261201.1530.A12345. Orange Money",
  mtnIn: "MTN MoMo: Vous avez recu 3.000 FCFA de KOUAME JEAN (2250505123456) le 2026-12-01 15:30:12. Solde: 20.000 FCFA. ID de transaction: 9876543210.",
  moovIn: "Moov Money: Depot recu de XOF 3000 du 01 02 03 04 05 le 01/12/26 a 15h30. Ref: MOV2612011530ABC. Nouveau solde: XOF 8000",
  waveOut: "Transfert envoyé\n-3 000F\nÀ ISD SERVICES\n+225 07 07 07 07 07\n1 décembre 2026 à 15:30\nID de transaction\nT_4KQ8ZP2M7XWD3RN5\nFrais 0F\nWave",
  waveIn: "Wave\nTransfert reçu\n+3 000F\nDe Aya Kouassi\n07 •• •• •• 12\n1 déc. 2026, 15:30\nID de transaction T_9HG2KD7Q1ZXA4MP7",
  history: "Orange Money\nVous avez reçu 3 000 FCFA du 0707123412 le 01/12/2026 15:30. Ref: CI261201.1530.B67890\n"
    + "Vous avez reçu 5.000 FCFA du 0505998877 le 01/12/2026 16:02. Nouveau solde: 23 500 FCFA. Ref: CI261201.1602.C11111\n"
    + "Vous avez reçu 2 000 F du 0101010101 le 30/11/2026 09:15. Ref: CI261130.0915.D22222",
};
const one = (text, opts) => { const r = p.parseTransactions(text, opts); assert.equal(r.length, 1, JSON.stringify(r)); return r[0]; };
const iso = (d) => (d ? new Date(d).toISOString() : null);

describe("Parseurs Mobile Money — SMS et écrans", () => {
  test("Orange Money reçu : identifiant, montant, date, expéditeur masqué, confiance haute", () => {
    const t = one(T.orangeIn);
    assert.equal(t.operator, "orange");
    assert.equal(t.transactionRef, "CI261201.1530.B67890");
    assert.equal(t.amount, 3000); // le solde (15 500) n'est jamais pris pour le montant
    assert.equal(iso(t.receivedAt), "2026-12-01T15:30:00.000Z");
    assert.equal(t.direction, "in");
    assert.equal(t.senderMasked, "07 •• •• •• 12 · Kouassi A.");
    assert.equal(t.senderName, "kouassi aya"); // pour la vérification de l'expéditeur seulement
    assert.equal(t.receivedDateOnly, false);
    assert.equal(t.confidence, "high");
  });

  test("Orange Money envoyé : sens « out », frais et solde ignorés", () => {
    const t = one(T.orangeOut);
    assert.equal(t.direction, "out");
    assert.equal(t.amount, 3000);
    assert.equal(t.transactionRef, "MP261201.1530.A12345");
  });

  test("MTN MoMo : identifiant numérique, date ISO avec secondes, nom tronqué", () => {
    const t = one(T.mtnIn);
    assert.equal(t.operator, "mtn");
    assert.equal(t.transactionRef, "9876543210"); // point final retiré
    assert.equal(t.amount, 3000);
    assert.equal(iso(t.receivedAt), "2026-12-01T15:30:12.000Z");
    assert.equal(t.confidence, "high");
    assert.equal(t.senderMasked, "05 •• •• •• 56 · Kouame J."); // 225 collé au numéro reconnu
    assert.ok(!`${t.senderMasked}${t.senderName}`.includes("123456"), "numéro complet jamais rendu");
  });

  test("Moov Money : « XOF 3000 », date courte « 01/12/26 a 15h30 »", () => {
    const t = one(T.moovIn);
    assert.equal(t.operator, "moov");
    assert.equal(t.amount, 3000);
    assert.equal(iso(t.receivedAt), "2026-12-01T15:30:00.000Z");
    assert.equal(t.transactionRef, "MOV2612011530ABC");
    assert.equal(t.senderMasked, "01 •• •• •• 05");
  });

  test("Wave (écran) : envoyé et reçu, montant signé « -3 000F », date en toutes lettres", () => {
    const out = one(T.waveOut);
    assert.equal(out.operator, "wave");
    assert.equal(out.direction, "out");
    assert.equal(out.transactionRef, "T_4KQ8ZP2M7XWD3RN5");
    assert.equal(out.amount, 3000);
    assert.equal(iso(out.receivedAt), "2026-12-01T15:30:00.000Z");
    const inc = one(T.waveIn);
    assert.equal(inc.direction, "in");
    assert.equal(inc.senderMasked, "07 •• •• •• 12");
    assert.equal(inc.confidence, "high");
  });

  test("historique : trois transactions distinctes sur une capture", () => {
    const list = p.parseTransactions(T.history);
    assert.deepEqual(list.map((t) => [t.transactionRef, t.amount, iso(t.receivedAt)]), [
      ["CI261201.1530.B67890", 3000, "2026-12-01T15:30:00.000Z"],
      ["CI261201.1602.C11111", 5000, "2026-12-01T16:02:00.000Z"],
      ["CI261130.0915.D22222", 2000, "2026-11-30T09:15:00.000Z"],
    ]);
    assert.ok(list.every((t) => t.operator === "orange" && t.confidence === "high"));
  });
});

describe("Parseurs — montants, dates, confiance", () => {
  test("formats de montant", () => {
    for (const [text, v] of [["3 000 F", 3000], ["3.000 FCFA", 3000], ["XOF 3000", 3000], ["3000 XOF", 3000], ["3 000 F", 3000], ["3 000,00 FCFA", 3000], ["1.500.000 FCFA", 1500000], ["+3 000F", 3000]]) {
      assert.equal(p.findAmounts(p.normalizeText(text))[0]?.value, v, text);
    }
    assert.equal(p.findAmounts(p.normalizeText("Nouveau solde: 15 500 FCFA")).length, 0);
    assert.equal(p.findAmounts(p.normalizeText("Frais: 100 F")).length, 0);
  });

  test("dates françaises", () => {
    const d = (s) => iso(p.findDates(p.normalizeText(s))[0]?.date);
    assert.equal(d("le 1er décembre 2026 à 08h05"), "2026-12-01T08:05:00.000Z");
    assert.equal(d("1 déc. 2026, 15:30"), "2026-12-01T15:30:00.000Z");
    assert.equal(d("01-12-2026 15:30"), "2026-12-01T15:30:00.000Z");
    assert.equal(d("31/02/2026 10:00"), null); // date impossible
  });

  test("confiance faible : date sans heure, identifiant absent, format d'opérateur inattendu, opérateurs ambigus", () => {
    assert.equal(one("Orange Money: Vous avez reçu 3 000 FCFA le 01/12/2026. Ref: CI261201.1530.B67890").confidence, "low");
    const noRef = one("Wave Transfert reçu +3 000F 1 déc. 2026, 15:30");
    assert.equal(noRef.transactionRef, null);
    assert.equal(noRef.confidence, "low");
    const mtn = one("MTN MoMo: Vous avez recu 3000 FCFA le 01/12/2026 15:30. ID de transaction: AB12CD34EF");
    assert.equal(mtn.fields.transactionRef.confidence, "low");
    assert.equal(mtn.confidence, "low");
    const both = one("Wave ou Orange Money ? Vous avez reçu 3 000 FCFA le 01/12/2026 15:30. Ref: AB12345678");
    assert.equal(both.operator, null);
    assert.equal(both.confidence, "low");
  });

  test("opérateur choisi par l'équipe : appliqué s'il est absent, confiance faible s'il contredit la capture", () => {
    const text = "Vous avez reçu 3 000 FCFA le 01/12/2026 15:30. Ref: AB12345678";
    assert.equal(one(text, { operatorHint: "moov" }).operator, "moov");
    assert.equal(one(text, { operatorHint: "moov" }).confidence, "high");
    assert.equal(one(`Wave ${text}`, { operatorHint: "moov" }).confidence, "low");
  });
});

describe("Parseurs — capture de la famille et identifiants proches", () => {
  test("destinataire : numéro ISD lu → true ; autre numéro → false ; rien → null", () => {
    assert.equal(p.analyzeFamilyProof(T.waveOut, { isdNumber: ISD }).recipientMatch, true);
    assert.equal(p.analyzeFamilyProof(T.orangeOut, { isdNumber: ISD }).recipientMatch, true);
    const other = T.orangeOut.replace("0707070707", "0505050505");
    const r = p.analyzeFamilyProof(other, { isdNumber: ISD });
    assert.equal(r.recipientMatch, false);
    assert.equal(r.transactionRef, "MP261201.1530.A12345");
    assert.equal(r.amount, 3000);
    assert.equal(r.operator, "orange");
    assert.equal(p.analyzeFamilyProof("Wave Transfert envoyé -3 000F À ISD SERVICES ID de transaction T_4KQ8ZP2M7XWD", { isdNumber: ISD }).recipientMatch, null);
    assert.equal(p.analyzeFamilyProof(T.waveOut, { isdNumber: null }).recipientMatch, null);
    assert.equal(p.analyzeFamilyProof("", { isdNumber: ISD }).found, false);
  });

  test("numéro masqué comparé au numéro ISD", () => {
    assert.equal(p.phoneMatches({ masked: true, prefix: "07", suffix: "07" }, ISD), true);
    assert.equal(p.phoneMatches({ masked: true, prefix: "05", suffix: "07" }, ISD), false);
  });

  test("identifiant presque identique : une seule confusion OCR (O/0, I/1, S/5, B/8)", () => {
    assert.equal(p.isNearMatch("MP261201.153O.A12345", "MP261201.1530.A12345"), true);
    assert.equal(p.isNearMatch("T_4KQ8ZP2M7XWD", "T_4KQ8ZP2M7XWD"), false); // identique : pas « proche »
    assert.equal(p.isNearMatch("ABI2345", "AB12345"), true);
    assert.equal(p.isNearMatch("AB5S", "AB55"), true);
    assert.equal(p.isNearMatch("AB12345", "AB12346"), false); // 5/6 : pas une confusion OCR
    assert.equal(p.isNearMatch("OB12345", "08I2345"), false); // deux écarts
    assert.equal(p.isNearMatch("AB1234", "AB12345"), false);
  });

  test("autres confusions OCR plausibles : A/4, O/9, G/9, T/7, U/V", () => {
    for (const [a, b] of [["AB4C123", "ABAC123"], ["T9X1234", "TOX1234"], ["G12345", "912345"], ["T712345", "TT12345"], ["UX12345", "VX12345"]]) assert.equal(p.isNearMatch(a, b), true, `${a} / ${b}`);
  });

  test("numéros ivoiriens : +225, 00225, 225 collé", () => {
    assert.equal(p.localNumber("00225 07 01 01 01 01"), "0701010101");
    assert.equal(p.localNumber("+2250701010101"), "0701010101");
    assert.equal(p.findPhones("du 002250701010101 le")[0].digits, "0701010101");
  });

  test("nom de l'expéditeur comparé au nom de la famille (accents, casse, ordre)", () => {
    const fam = { firstName: "Awa", lastName: "Koné" };
    assert.equal(p.nameMatches("KONE AWA", fam), true);
    assert.equal(p.nameMatches("Awa Kone", fam), true);
    assert.equal(p.nameMatches("koné a.", fam), true); // nom complet + initiale du prénom
    assert.equal(p.nameMatches("Awa K.", fam), false); // nom de famille absent
    assert.equal(p.nameMatches("Kone Jean", fam), false);
    assert.equal(p.nameMatches("Awa Traore", fam), false);
    assert.equal(p.nameMatches("", fam), false);
    assert.equal(p.nameMatches("Kouadio Marie Claire", { firstName: "Marie Claire", lastName: "Kouadio" }), true);
  });

  test("date sans heure : signalée (receivedDateOnly)", () => {
    const t = one("Orange Money: Vous avez reçu 3 000 FCFA le 01/12/2026. Ref: CI261201.1530.B67890");
    assert.equal(t.receivedDateOnly, true);
    assert.equal(iso(t.receivedAt), "2026-12-01T00:00:00.000Z");
  });

  test("normalisation de l'identifiant : majuscules, sans espaces", () => {
    assert.equal(p.normalizeRef(" t_4kq8 zp2m7xwd "), "T_4KQ8ZP2M7XWD");
  });
});
