// Reçus structurés (Wave « Reçu de Transaction », Orange Money MERCHPAY en PDF, MTN, Moov), lecture
// des PDF et relevés marchands CSV / XLSX. Exemples SYNTHÉTIQUES de même forme que de vrais reçus
// (noms, numéros et identifiants inventés). Aucune base de données.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const ExcelJS = require("exceljs");
const p = require("../services/paymentParsers");
const paymentOcr = require("../services/paymentOcr");
const st = require("../services/statementImport");
const paymentMatch = require("../services/paymentMatch");
const { makePdf } = require("./support/pdf");

const ISD = "+2250707070707";
const iso = (d) => (d ? new Date(d).toISOString() : null);

// Reçu Wave de paiement marchand, avec toutes les lignes « pièges » (montants de détail, TVA,
// code de recharge, compteur, référence et référence de transaction du marchand, message avec un nombre).
const waveMerchant = ({ merchant = "ISD Services", amount = "4.000F", when = "28 nov. 2026 7:54 PM", id = "T_K7Q2M9X4B8N3P5R1", status = "✅ Effectué" } = {}) => [
  "wave", "Reçu de Transaction", "Aperçu",
  "Type de transaction Paiement",
  `Marchand ${merchant}`,
  `Montant ${amount}`,
  "Acheteur Kouassi A M",
  "07 01 01 01 01",
  "Détails",
  `Statut ${status}`,
  "Frais 0F",
  `Date et heure ${when}`,
  "Code de recharge 1111 2222 3333 4444 5555",
  "Numéro de compteur 10000000001",
  "Référence 0100000000001",
  "Quantité d'énergie 12.5 kWh",
  "PRIME FIXE 366,70F",
  "R-RTI 119,37F",
  "TVA 568,90F",
  "Règlement Dette Branchement 0,00F",
  "Coût de l'énergie 3.362,72F",
  "Référence de transaction 0a1b2c3d4e5f60718293",
  "Message Cher client, les nouveaux tarifs",
  "de l'électricité sont en vigueur",
  "depuis le 07 janvier 2024.",
  "Plus d'info au 179",
  `ID de la Transaction Wave ${id}`,
  "En partenariat avec UBA",
].join("\n");

// Reçu Orange Money MERCHPAY (texte tel que reconstitué depuis le PDF : libellé et valeur sur une ligne).
const orangeLines = ({ to = "0707070707", from = "0701010101", date = "23-11-2026 ,16:58", ref = "MP261123.1658.A12345", amount = "875 FCFA" } = {}) => [
  ["Montant transféré"], [amount],
  ["Détails du bénéficiaire"], ["Numéro", to],
  ["Détail de la transaction"], ["Expéditeur", from], ["Date", date], ["Type de service", "MERCHPAY"], ["Référence", ref],
  ["Détail du compte"], ["Compte", "Principal"], ["Montant du transfert", amount],
];
const orangeText = (o) => orangeLines(o).map((l) => l.filter(Boolean).join(" ")).join("\n");

const one = (text, opts) => { const r = p.parseTransactions(text, opts); assert.equal(r.length, 1, JSON.stringify(r)); return r[0]; };

describe("Wave — reçu de paiement marchand", () => {
  test("montant principal seulement, heure 12 h, identifiant T_ + 16, pièges ignorés", () => {
    const t = one(waveMerchant(), { isdNumber: ISD, merchantNames: "ISD Services" });
    assert.equal(t.operator, "wave");
    assert.equal(t.amount, 4000); // ni 366, ni 568, ni 3 362, ni 179
    assert.equal(iso(t.receivedAt), "2026-11-28T19:54:00.000Z");
    assert.equal(t.transactionRef, "T_K7Q2M9X4B8N3P5R1"); // ni la « Référence », ni la référence hexadécimale du marchand
    assert.equal(t.status, "ok");
    assert.equal(t.structured, true);
    assert.equal(t.merchantPayment, true);
    assert.equal(t.recipientMatch, true);
    assert.equal(t.direction, "in"); // vu d'ISD : bénéficiaire = marchand ISD
    assert.equal(t.confidence, "high");
    // Acheteur : nom + numéro (ligne suivante) → corroboration de la famille, toujours masqué.
    assert.equal(t.senderMasked, "07 •• •• •• 01 · Kouassi M.");
    assert.equal(t.senderName, "kouassi a m");
    assert.ok(p.nameMatches(t.senderName, { firstName: "Aya", lastName: "Kouassi" }));
  });

  test("AM / PM : minuit et midi", () => {
    assert.equal(iso(one(waveMerchant({ when: "1 déc. 2026 12:05 AM" })).receivedAt), "2026-12-01T00:05:00.000Z");
    assert.equal(iso(one(waveMerchant({ when: "1 déc. 2026 12:05 PM" })).receivedAt), "2026-12-01T12:05:00.000Z");
    assert.equal(iso(one(waveMerchant({ when: "1 déc. 2026 9:15 am" })).receivedAt), "2026-12-01T09:15:00.000Z");
    assert.equal(one(waveMerchant({ when: "1 déc. 2026 13:05 PM" })).receivedAt, null); // 13 h PM : invalide
  });

  test("bénéficiaire : autre marchand → false ; ISD_MERCHANT_NAMES vide → null (inconnu)", () => {
    const other = one(waveMerchant({ merchant: "Prépayé Électricité" }), { isdNumber: ISD, merchantNames: "ISD Services" });
    assert.equal(other.recipientMatch, false);
    assert.equal(other.direction, "out");
    assert.equal(other.confidence, "low");
    const unknown = one(waveMerchant(), { isdNumber: ISD, merchantNames: "" });
    assert.equal(unknown.recipientMatch, null);
    assert.equal(unknown.direction, "out"); // reçu payeur, bénéficiaire inconnu : jamais entrant
    const fam = p.analyzeFamilyProof(waveMerchant(), { isdNumber: ISD, merchantNames: "" });
    assert.equal(fam.recipientMatch, null); // pas de « mauvais destinataire » pour un inconnu
    assert.equal(fam.transactionRef, "T_K7Q2M9X4B8N3P5R1");
    assert.equal(fam.amount, 4000);
    assert.equal(p.analyzeFamilyProof(waveMerchant(), { isdNumber: ISD, merchantNames: "ISD Services, ISD CI" }).recipientMatch, true);
  });

  test("ISD_MERCHANT_NAMES lu dans l'environnement ; casse, accents et ponctuation ignorés", () => {
    const before = process.env.ISD_MERCHANT_NAMES;
    process.env.ISD_MERCHANT_NAMES = " isd-services ,Autre";
    try {
      assert.equal(one(waveMerchant({ merchant: "ISD SERVICES" }), { isdNumber: ISD }).recipientMatch, true);
    } finally {
      if (before === undefined) delete process.env.ISD_MERCHANT_NAMES; else process.env.ISD_MERCHANT_NAMES = before;
    }
  });

  test("lecture OCR bruitée : parasite avant l'identifiant, « T_ » lu « T » ; identifiant sans chiffre accepté avec « _ »", () => {
    assert.equal(one(waveMerchant({ id: "~~ T_K7Q2M9X4B8N3P5R1" })).transactionRef, "T_K7Q2M9X4B8N3P5R1");
    assert.equal(one(waveMerchant({ id: "T K7Q2M9X4B8N3P5R1" })).transactionRef, "T_K7Q2M9X4B8N3P5R1");
    assert.equal(one(waveMerchant({ id: "T_QWERTYUIOPASDFGH" })).transactionRef, "T_QWERTYUIOPASDFGH");
    // Identifiant trop court : lu mais confiance faible.
    const short = one(waveMerchant({ id: "T_K7Q2M9X4" }), { isdNumber: ISD, merchantNames: "ISD Services" });
    assert.equal(short.fields.transactionRef.confidence, "low");
    assert.equal(short.confidence, "low");
  });

  test("statut en échec : confiance faible", () => {
    const t = one(waveMerchant({ status: "Échec" }), { isdNumber: ISD, merchantNames: "ISD Services" });
    assert.equal(t.status, "failed");
    assert.equal(t.confidence, "low");
  });
});

describe("Orange Money — reçu MERCHPAY", () => {
  test("opérateur déduit de la référence, montant principal, date « JJ-MM-AAAA ,HH:MM », bénéficiaire ISD", () => {
    const t = one(orangeText(), { isdNumber: ISD });
    assert.equal(t.operator, "orange");
    assert.equal(t.transactionRef, "MP261123.1658.A12345");
    assert.equal(t.amount, 875);
    assert.equal(iso(t.receivedAt), "2026-11-23T16:58:00.000Z");
    assert.equal(t.recipientMatch, true);
    assert.equal(t.direction, "in");
    assert.equal(t.inconsistent, false);
    assert.equal(t.confidence, "high");
    assert.equal(t.senderMasked, "07 •• •• •• 01"); // l'expéditeur, jamais le bénéficiaire
  });

  test("autre bénéficiaire → false ; numéro marchand ISD déclaré dans ISD_MERCHANT_NAMES → true", () => {
    const other = one(orangeText({ to: "0505050505" }), { isdNumber: ISD });
    assert.equal(other.recipientMatch, false);
    assert.equal(other.direction, "out");
    assert.equal(one(orangeText({ to: "0505050505" }), { isdNumber: ISD, merchantNames: "ISD Services, 05 05 05 05 05" }).recipientMatch, true);
    assert.equal(p.analyzeFamilyProof(orangeText({ to: "0505050505" }), { isdNumber: ISD }).recipientMatch, false);
  });

  test("référence dont la date / l'heure diffère du champ Date : incohérent, confiance faible", () => {
    const t = one(orangeText({ ref: "MP261123.1730.A12345" }), { isdNumber: ISD });
    assert.equal(t.inconsistent, true);
    assert.equal(t.confidence, "low");
    assert.equal(one(orangeText({ ref: "MP261124.1658.A12345" }), { isdNumber: ISD }).inconsistent, true);
    assert.equal(p.analyzeFamilyProof(orangeText({ ref: "MP261123.1730.A12345" }), { isdNumber: ISD }).inconsistent, true);
    assert.equal(p.refDateInconsistent("MP261123.1659.A12345", new Date("2026-11-23T16:58:00Z"), true), false); // 1 min de tolérance
  });

  test("formats exacts et extensibles", () => {
    assert.equal(p.refFormatOk("orange", "MP261123.1658.A12345"), true);
    assert.equal(p.refFormatOk("orange", "MP261123.1658.12345"), false);
    assert.equal(p.refFormatOk("wave", "T_K7Q2M9X4B8N3P5R1"), true);
    assert.equal(p.refFormatOk("wave", "T_K7Q2M9X4B8N3P5R"), false);
    assert.equal(p.operatorFromRef("MP261123.1658.A12345"), "orange");
    assert.equal(p.operatorFromRef("T_K7Q2M9X4B8N3P5R1"), "wave");
    assert.ok(Array.isArray(p.REF_FORMATS.mtn) && Array.isArray(p.REF_FORMATS.moov));
  });
});

describe("MTN MoMo et Moov Money — reçus par libellés (format de référence générique)", () => {
  const mtn = ({ to = "0707070707", ref = "MTN.CI-778899AB", label = "Transaction ID" } = {}) => [
    "MTN MoMo", "Détails de la transaction",
    "Montant transféré : 5 000 FCFA", "Frais : 50 FCFA",
    `Destinataire : ${to}`, "Expéditeur : Yao Jean 05 05 12 34 56",
    "Date et heure : 02/12/2026 09:41", "Type de service : Transfert",
    `${label} : ${ref}`, "Statut : Réussi", "Nouveau solde : 22 000 FCFA",
  ].join("\n");
  const moov = ({ to = "0707070707", ref = "MV2612021015XYZ" } = {}) => [
    "Moov Money (Flooz)", "Montant", "3.000 FCFA", "Bénéficiaire", `ISD ${to}`, "Payeur", "0101020304",
    "Date", "2026-12-02 10:15:30", "Référence", ref, "Montant du transfert 3.000 FCFA",
  ].join("\n");

  test("MTN : référence alphanumérique derrière « Transaction ID », bénéficiaire ISD → confiance haute", () => {
    const t = one(mtn(), { isdNumber: ISD });
    assert.equal(t.operator, "mtn");
    assert.equal(t.transactionRef, "MTN.CI-778899AB");
    assert.equal(t.amount, 5000); // ni les frais ni le solde
    assert.equal(iso(t.receivedAt), "2026-12-02T09:41:00.000Z");
    assert.equal(t.recipientMatch, true);
    assert.equal(t.confidence, "high");
    assert.equal(t.senderMasked, "05 •• •• •• 56 · Yao J.");
    assert.equal(one(mtn({ label: "ID de transaction" }), { isdNumber: ISD }).transactionRef, "MTN.CI-778899AB");
  });

  test("MTN : autre destinataire → sortant ; référence trop courte → confiance faible", () => {
    assert.equal(one(mtn({ to: "0505050505" }), { isdNumber: ISD }).direction, "out");
    assert.equal(one(mtn({ ref: "AB12" }), { isdNumber: ISD }).confidence, "low");
  });

  test("Moov : valeurs sur la ligne suivante, date ISO avec secondes", () => {
    const t = one(moov(), { isdNumber: ISD });
    assert.equal(t.operator, "moov");
    assert.equal(t.transactionRef, "MV2612021015XYZ");
    assert.equal(t.amount, 3000);
    assert.equal(iso(t.receivedAt), "2026-12-02T10:15:30.000Z");
    assert.equal(t.recipientMatch, true);
    assert.equal(t.confidence, "high");
    assert.equal(t.senderMasked, "01 •• •• •• 04");
  });

  test("non-régression : un SMS n'est pas pris pour un reçu structuré", () => {
    const sms = "Orange Money\nVous avez reçu 3 000 FCFA du 0707123412 le 01/12/2026 à 15:30. Nouveau solde: 15 500 FCFA. ID Trans: CI261201.1530.B67890";
    const t = one(sms);
    assert.equal(t.structured, false);
    assert.equal(t.confidence, "high");
  });
});

describe("Montants isolés", () => {
  test("formats FR / EN, signe, décimales tronquées", () => {
    for (const [v, n] of [["3 000", 3000], ["3.000", 3000], ["3,000", 3000], ["4.000F", 4000], ["875 FCFA", 875], ["3.362,72F", 3362], ["3,362.72", 3362],
      ["366,70", 366], ["-1 500", -1500], ["(2 000)", -2000], ["1 500 000 XOF", 1500000], [2500, 2500], ["3 000", 3000]]) {
      assert.equal(p.parseAmountValue(v), n, String(v));
    }
    for (const v of ["", "abc", "1.000.5", "12 34", "3,00,0"]) assert.equal(p.parseAmountValue(v), null, v);
  });
});

describe("PDF — couche texte (pdfjs-dist, fil borné)", () => {
  test("reçu Orange PDF construit à la main : texte en lignes, puis lecture du reçu", async () => {
    const r = await paymentOcr.analyze(makePdf([orangeLines()]));
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.kind, "pdf");
    assert.equal(r.stored.mime, "application/pdf");
    assert.equal(r.ocr.status, "done");
    assert.match(r.ocr.text, /Expéditeur 0701010101/); // libellé et valeur (décalés de 3 pt) sur une ligne
    assert.ok(/^[0-9a-f]{64}$/.test(r.normSha256));
    const t = one(r.ocr.text, { isdNumber: ISD });
    assert.deepEqual([t.operator, t.transactionRef, t.amount, iso(t.receivedAt), t.confidence], ["orange", "MP261123.1658.A12345", 875, "2026-11-23T16:58:00.000Z", "high"]);
  });

  test("même texte, autre fichier (titre différent) : même empreinte de texte, autre sha256", async () => {
    const a = await paymentOcr.analyze(makePdf([orangeLines()], { title: "A" }));
    const b = await paymentOcr.analyze(makePdf([orangeLines()], { title: "B" }));
    assert.notEqual(a.sha256, b.sha256);
    assert.equal(a.normSha256, b.normSha256);
  });

  test("PDF sans texte (scanné) : lecture échouée, message dédié", async () => {
    const r = await paymentOcr.analyze(makePdf([[]], { noText: true }));
    assert.equal(r.ocr.status, "failed");
    assert.equal(r.ocr.message, "PDF sans texte lisible : envoyez une capture d'écran");
    assert.equal(r.normSha256, null);
  });

  test("PDF malveillants : chiffré, trop de pages, illisible, faux en-tête", async () => {
    assert.match((await paymentOcr.analyze(makePdf([orangeLines()], { encrypt: true }))).error, /protégé/);
    assert.match((await paymentOcr.analyze(makePdf(Array.from({ length: 6 }, () => [["Page", "x"]])))).error, /5 pages/);
    assert.match((await paymentOcr.analyze(Buffer.from(`%PDF-1.7\n${"garbage ".repeat(40)}`))).error, /PDF illisible/);
    // Sans « %PDF- » au tout début : pas un PDF (ni une image).
    assert.match((await paymentOcr.analyze(Buffer.concat([Buffer.from(" "), makePdf([orangeLines()])]))).error, /Format non pris en charge|pas une image/);
    assert.equal(paymentOcr.isPdf(Buffer.from("%PDF-")), true);
  });

  test("JavaScript embarqué : jamais exécuté, seul le texte est lu", async () => {
    const marker = `isd_pdf_js_${Date.now()}`;
    const r = await paymentOcr.analyze(makePdf([orangeLines()], { javascript: `globalThis.${marker} = 1; app.alert('x'); this.submitForm('http://example.invalid');` }));
    assert.equal(r.ocr.status, "done");
    assert.ok(!/app\.alert|submitForm/.test(r.ocr.text));
    assert.equal(globalThis[marker], undefined);
    assert.equal(one(r.ocr.text, { isdNumber: ISD }).transactionRef, "MP261123.1658.A12345");
  });

  test("4 pages acceptées (5 au plus)", async () => {
    const r = await paymentOcr.analyze(makePdf([orangeLines(), [["Page", "2"]], [["Page", "3"]], [["Page", "4"]]]));
    assert.equal(r.ocr.status, "done");
    assert.equal(r.pages, 4);
  });
});

describe("Relevés marchands — lecture et colonnes", () => {
  const NOW = { now: new Date("2026-12-02T00:00:00Z") };
  const csvFr = [
    "Relevé de compte marchand;;;;;",
    "Période : novembre 2026;;;;;",
    "ID de transaction;Date;Montant (FCFA);Expéditeur;Statut;Type",
    "MP261201.1530.A12345;01/12/2026 15:30;3 000;Kouassi Aya 0701010101;Réussi;Paiement marchand",
    "MP261201.1602.C11111;01/12/2026 16:02;\"5 000\";0505998877;Échec;Paiement marchand",
    "MP261201.1700.D22222;01/12/2026 17:00;10 000;ISD;Réussi;Retrait",
    "XY-123;01/12/2026;2 000;=HYPERLINK(\"http://x\");Réussi;Paiement",
    ";;;;;",
  ].join("\r\n");

  test("CSV « ; » avec lignes de titre, montants « 3 000 », dates FR, en-têtes FR", async () => {
    const read = await st.readStatement(Buffer.from(`﻿${csvFr}`, "utf8"));
    assert.equal(read.format, "csv");
    const layout = st.detectLayout(read.rows);
    assert.equal(layout.headerRow, 2);
    assert.deepEqual(layout.mapping, {
      ref: "ID de transaction", amount: "Montant (FCFA)", date: "Date", time: null, sender: "Expéditeur", status: "Statut", direction: "Type",
    });
    const rows = st.interpretAll(read.rows, layout, layout.mapping, NOW).map((x) => x.row);
    assert.equal(rows.length, 4); // ligne vide ignorée
    assert.deepEqual(rows.map((r) => [r.ok, r.reason]), [[true, null], [false, "not_successful"], [false, "outgoing"], [false, "operator_unknown"]]);
    assert.equal(rows[0].amount, 3000);
    assert.equal(rows[0].operator, "orange");
    assert.equal(rows[0].confidence, "high");
    assert.equal(rows[0].senderMasked, "07 •• •• •• 01 · Kouassi A.");
    assert.equal(rows[0].senderName, "kouassi aya");
    // Avec l'opérateur choisi : la ligne sans heure est importable en confiance faible.
    const withOp = st.interpretRow(read.rows[6], layout.columns, layout.mapping, { operator: "moov", ...NOW });
    assert.equal(withOp.ok, true);
    assert.equal(withOp.confidence, "low");
    assert.ok(!/^[=+\-@]/.test(withOp.senderMasked || ""), "injection de formule neutralisée");
  });

  test("CSV « , » guillemets, en-têtes EN, dates ISO, montants « 3,000 », sens « Credit / Debit »", async () => {
    const csv = [
      "Transaction ID,Amount,Fee,Date,Counterparty mobile,Status,Direction",
      "T_K7Q2M9X4B8N3P5R1,\"3,000\",0,2026-12-01T15:30:00Z,+225 07 01 01 01 01,SUCCEEDED,Credit",
      "T_K7Q2M9X4B8N3P5R2,\"1,500.00\",15,2026-12-01 16:00:00,0505050505,succeeded,Debit",
      "T_K7Q2M9X4B8N3P5R3,-2000,0,2026-12-01 16:30,0505050505,succeeded,",
    ].join("\n");
    const read = await st.readStatement(Buffer.from(csv));
    const layout = st.detectLayout(read.rows);
    assert.equal(layout.mapping.ref, "Transaction ID");
    assert.equal(layout.mapping.amount, "Amount"); // jamais « Fee »
    assert.equal(layout.mapping.sender, "Counterparty mobile");
    const rows = st.interpretAll(read.rows, layout, layout.mapping, NOW).map((x) => x.row);
    assert.deepEqual(rows.map((r) => [r.ok, r.direction, r.amount, r.operator]), [
      [true, "in", 3000, "wave"], [false, "out", 1500, "wave"], [false, "out", 2000, "wave"],
    ]);
    assert.equal(iso(rows[0].receivedAt), "2026-12-01T15:30:00.000Z");
    assert.equal(rows[0].confidence, "high");
    assert.equal(rows[0].senderMasked, "07 •• •• •• 01");
  });

  test("CSV Windows-1252, colonnes Date et Heure séparées, tabulation", async () => {
    const csv = "Référence\tDate\tHeure\tMontant\nMP261201.0930.B55555\t01/12/2026\t09:30\t2 500\n";
    const read = await st.readStatement(Buffer.from(csv, "latin1"));
    const layout = st.detectLayout(read.rows);
    assert.equal(layout.mapping.ref, "Référence");
    assert.equal(layout.mapping.time, "Heure");
    const [row] = st.interpretAll(read.rows, layout, layout.mapping, NOW).map((x) => x.row);
    assert.equal(iso(row.receivedAt), "2026-12-01T09:30:00.000Z");
    assert.equal(row.hasTime, true);
    assert.equal(row.direction, "in"); // pas de colonne de sens : montant positif = entrant
    // Ni statut ni sens : confiance faible, sauf attestation « que des entrants réussis ».
    assert.equal(row.confidence, "low");
    const [sure] = st.interpretAll(read.rows, layout, layout.mapping, { ...NOW, successfulIncomingOnly: true }).map((x) => x.row);
    assert.equal(sure.confidence, "high");
  });

  test("XLSX : dates Excel, nombres, formule ignorée (valeur seulement), en-têtes injectés neutralisés", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Relevé");
    ws.addRow(["Export Wave Business"]);
    ws.addRow(["Transaction ID", "Date", "Montant", "Nom du client", "Statut", "=cmd"]);
    ws.addRow(["T_K7Q2M9X4B8N3P5R1", new Date(Date.UTC(2026, 11, 1, 15, 30)), 3000, "Awa Koné", "Effectué", "x"]);
    ws.addRow(["T_K7Q2M9X4B8N3P5R2", new Date(Date.UTC(2026, 11, 1)), { formula: "1000*9", result: 9000 }, "Jean Yao", "Effectué", "y"]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const read = await st.readStatement(buf);
    assert.equal(read.format, "xlsx", read.error);
    assert.equal(read.formulas, 1);
    const layout = st.detectLayout(read.rows);
    assert.equal(layout.headerRow, 1);
    assert.equal(layout.mapping.sender, "Nom du client");
    assert.ok(layout.columns.includes("'=cmd"), "nom de colonne commençant par = préfixé");
    const rows = st.interpretAll(read.rows, layout, layout.mapping, NOW).map((x) => x.row);
    assert.equal(rows[0].amount, 3000);
    assert.equal(iso(rows[0].receivedAt), "2026-12-01T15:30:00.000Z");
    assert.equal(rows[0].confidence, "low"); // pas de colonne de sens
    assert.equal(st.interpretAll(read.rows, layout, layout.mapping, { ...NOW, successfulIncomingOnly: true })[0].row.confidence, "high");
    assert.equal(rows[0].senderName, "awa kone");
    assert.equal(rows[1].amount, null); // formule : ni évaluée ni reprise
    assert.equal(rows[1].reason, "amount_invalid");
  });

  test("fichiers refusés : ancien XLS, binaire, archive XLSX trop décompressée, trop de lignes", async () => {
    assert.equal((await st.readStatement(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3, 4]))).error, st.ERR.xls);
    assert.equal((await st.readStatement(Buffer.from([1, 0, 2, 0, 3]))).error, st.ERR.invalid);
    // Répertoire central ZIP annonçant 100 Mo décompressés (bombe) : refusé avant décompression.
    const cd = Buffer.alloc(46 + 9);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt32LE(100 * 1024 * 1024, 24); cd.writeUInt16LE(9, 28); cd.write("big.xml__", 46);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0);
    const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(local.length, 16);
    assert.equal((await st.readStatement(Buffer.concat([local, cd, eocd]))).error, st.ERR.zip);
    const many = ["ID;Montant;Date", ...Array.from({ length: 5100 }, (_, i) => `TX${100000 + i};1000;01/12/2026 10:00`)].join("\n");
    assert.equal((await st.readStatement(Buffer.from(many))).error, st.ERR.tooMany);
  });

  test("mapping envoyé : noms de colonnes existants, obligatoires, clés absentes reprises", () => {
    const cols = ["ID", "Montant", "Date", "Statut"];
    const det = { ref: "ID", amount: "Montant", date: "Date", status: "Statut" };
    assert.deepEqual(st.readMapping({ status: null }, cols, det).mapping, { ref: "ID", amount: "Montant", date: "Date", time: null, sender: null, status: null, direction: null });
    assert.equal(st.readMapping({ ref: "Inconnue" }, cols, det).errors.ref, "Colonne inconnue");
    assert.equal(st.readMapping({ date: null }, cols, det).errors.date, "Colonne obligatoire");
    assert.ok(st.readMapping([], cols, det).errors.mapping);
  });

  test("affichage sûr : = + @ et - suivi d'un non-chiffre neutralisés ; montant négatif intact ; numéros masqués", () => {
    assert.equal(st.safeCell("=1+1"), "'=1+1");
    assert.equal(st.safeCell("@SUM(A1)"), "'@SUM(A1)");
    assert.equal(st.safeCell("+33"), "'+33");
    assert.equal(st.safeCell("-2 000"), "-2 000");
    assert.equal(st.safeCell("-cmd|' /C calc'!A0"), "'-cmd|' /C calc'!A0");
    assert.equal(st.safeCell("\t=1+1"), "'=1+1"); // espace ou tabulation en tête retirés
    assert.equal(st.maskSample("Awa 0701010101"), "Awa 07 •• •• •• 01");
  });
});

describe("Rapprochement — reçu incohérent", () => {
  test("proof_inconsistent : capture famille ou entrée du registre incohérente", () => {
    const now = new Date();
    const invoice = { _id: "i1", amount: 3000, createdAt: new Date(now - 3600000), declaration: { operator: "orange", transactionRef: "MP261201.1530.A12345" }, family: "f", provider: "p" };
    const exact = { _id: "r1", operator: "orange", transactionRef: "MP261201.1530.A12345", amount: 3000, receivedAt: now, confidence: "high", senderMasked: "07 •• •• •• 01", inconsistent: true };
    const proof = { ocr: { status: "done", transactionRef: "MP261201.1530.A12345", inconsistent: true } };
    const reasons = paymentMatch.evaluate({ invoice, proof, exact, parties: { familyPhone: "0701010101" }, now });
    assert.deepEqual(reasons, ["proof_inconsistent"]);
    assert.ok(paymentMatch.REASON_LABELS.proof_inconsistent);
  });
});

describe("Corroboration de la capture famille — confusions OCR", () => {
  const now = new Date();
  const declared = "T_K7Q2M9X4B8N3P6R1";
  const base = (ocrRef, mime = "image/jpeg") => ({
    invoice: { _id: "i1", amount: 3000, createdAt: new Date(now - 3600000), declaration: { operator: "wave", transactionRef: declared }, family: "f", provider: "p" },
    proof: { mime, ocr: { status: "done", transactionRef: ocrRef } },
    exact: { _id: "r1", operator: "wave", transactionRef: declared, amount: 3000, receivedAt: now, confidence: "high", senderMasked: "07 •• •• •• 01" },
    parties: { familyPhone: "0701010101" }, now,
  });
  test("image : plusieurs confusions connues (4→A, 6→G) tolérées ; autre écart → proof_ref_mismatch", () => {
    assert.equal(p.ocrEquivalent("T_K7Q2M9XAB8N3PGR1", declared), true);
    assert.deepEqual(paymentMatch.evaluate(base("T_K7Q2M9XAB8N3PGR1")), []);
    assert.deepEqual(paymentMatch.evaluate(base("T_K7Q2M9X4B8N3P7R1")), ["proof_ref_mismatch"]); // 6/7 : pas une confusion
    assert.deepEqual(paymentMatch.evaluate(base("T_K7Q2M9X4B8N3P6R")), ["proof_ref_mismatch"]); // longueur différente
  });
  test("PDF (texte natif) : comparaison stricte ; registre ↔ déclaration toujours exact", () => {
    assert.deepEqual(paymentMatch.evaluate(base("T_K7Q2M9XAB8N3PGR1", "application/pdf")), ["proof_ref_mismatch"]);
    const b = base(declared);
    b.exact = null; // registre avec l'identifiant lu par OCR : jamais pris pour l'identifiant déclaré
    assert.ok(paymentMatch.evaluate(b).includes("receipt_not_found"));
  });
});

describe("Revue sécurité — parseurs, PDF, XLSX", () => {
  test("E3 : nom de marchand à égalité stricte ; numéro masqué jamais une preuve", () => {
    const merchant = p.merchantIdentity("ISD Services");
    assert.equal(p.recipientCheck({ name: "ISD SERVICES" }, { merchant }), true);
    assert.equal(p.recipientCheck({ name: "ISD Services Fraude" }, { merchant }), false); // pas de sous-chaîne
    assert.equal(p.recipientCheck({ name: "Paiement ISD Services" }, { merchant }), false);
    assert.equal(p.recipientCheck({ phone: { masked: true, prefix: "07", suffix: "07" } }, { isdNumber: ISD, merchant }), null);
    assert.equal(p.recipientCheck({ phone: { masked: true, prefix: "05", suffix: "05" } }, { isdNumber: ISD, merchant }), null);
    const masked = "Orange Money\nTransfert de 3000 FCFA vers le 07 •• •• •• 07 réussi le 01/12/2026 15:30. ID Trans: MP261201.1530.A12345";
    assert.equal(p.analyzeFamilyProof(masked, { isdNumber: ISD }).recipientMatch, null);
  });

  test("C1 : reçu payeur signalé (acheteur, expéditeur, « vous avez payé », bénéficiaire reconnu) ; SMS entrant non", () => {
    assert.equal(one(waveMerchant(), { isdNumber: ISD, merchantNames: "ISD Services" }).payerReceipt, true);
    assert.equal(one(orangeText(), { isdNumber: ISD }).payerReceipt, true);
    assert.equal(one("Orange Money\nVous avez payé 3 000 FCFA le 01/12/2026 15:30. Ref: MP261201.1530.A12345").payerReceipt, true);
    const sms = "Orange Money\nVous avez reçu 3 000 FCFA du 0707123412 le 01/12/2026 à 15:30. ID Trans: CI261201.1530.B67890";
    assert.equal(one(sms, { isdNumber: ISD }).payerReceipt, false);
  });

  test("C2 : reçu structuré dont le bénéficiaire n'est pas confirmé ISD → « low », même s'il dit « reçu »", () => {
    const text = ["MTN MoMo", "Transfert reçu", "Montant : 5 000 FCFA", "Date et heure : 02/12/2026 09:41", "Transaction ID : MTN.CI-778899AB", "Statut : Réussi"].join("\n");
    const t = one(text, { isdNumber: ISD });
    assert.equal(t.recipientMatch, null);
    assert.equal(t.direction, "in");
    assert.equal(t.confidence, "low");
  });

  test("F1 : nom /Encrypt déguisé (« /Encr#79pt ») refusé ; chiffrement signalé par pdfjs refusé", async () => {
    const pdf = makePdf([orangeLines()], { encrypt: true });
    const disguised = Buffer.from(pdf.toString("latin1").replace("/Encrypt ", "/Encr#79pt "), "latin1");
    assert.match((await paymentOcr.analyze(disguised)).error, /protégé/);
    const r = await paymentOcr.runWorker({ kind: "pdf", buf: pdf, maxPages: 5, maxChars: 20000 }, 10000, 256);
    assert.deepEqual([r.ok, r.error], [false, "encrypted"]);
  });

  test("M2 : XLSX dont l'en-tête local diffère du répertoire central, ou qui se décompresse au-delà de 50 Mo : refusé", async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet("R").addRow(["ID", "Montant", "Date"]);
    const good = Buffer.from(await wb.xlsx.writeBuffer());
    assert.equal((await st.readStatement(good)).format, "xlsx");
    const tampered = Buffer.from(good);
    tampered[30] ^= 0x01; // nom de la 1re entrée locale ≠ répertoire central
    assert.equal((await st.readStatement(tampered)).error, st.ERR.zip);
    // Entrée annoncée à 1 000 octets qui se décompresse en 51 Mo.
    const zlib = require("zlib");
    const data = zlib.deflateRawSync(Buffer.alloc(51 * 1024 * 1024));
    const name = Buffer.from("xl/workbook.xml");
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(1000, 22); local.writeUInt16LE(name.length, 26);
    const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(1000, 24); cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(0, 42);
    const body = Buffer.concat([local, name, data]);
    const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cd.length + name.length, 12); eocd.writeUInt32LE(body.length, 16);
    assert.equal((await st.readStatement(Buffer.concat([body, cd, name, eocd]))).error, st.ERR.zip);
  });

  test("trop-perçu > 1 000 F : large_overpayment (jamais automatique)", () => {
    const now = new Date();
    const base = {
      invoice: { _id: "i1", amount: 3000, createdAt: new Date(now - 3600000), declaration: { operator: "orange", transactionRef: "MP261201.1530.A12345" }, family: "f", provider: "p" },
      proof: { ocr: { status: "done", transactionRef: "MP261201.1530.A12345" } },
      parties: { familyPhone: "0701010101" }, now,
    };
    const exact = (amount) => ({ _id: "r1", operator: "orange", transactionRef: "MP261201.1530.A12345", amount, receivedAt: now, confidence: "high", senderMasked: "07 •• •• •• 01" });
    assert.deepEqual(paymentMatch.evaluate({ ...base, exact: exact(4000) }), []);
    assert.deepEqual(paymentMatch.evaluate({ ...base, exact: exact(4001) }), ["large_overpayment"]);
    assert.equal(paymentMatch.REASON_LABELS.large_overpayment, "Montant reçu nettement supérieur au montant dû : vérifiez avant de valider");
  });

  test("E1 : plus de 20 % de lignes au statut / sens non reconnu → import bloqué", () => {
    const mk = (reason) => ({ row: { reason } });
    assert.deepEqual(st.unrecognizedOf([mk(null), mk(null), mk(null), mk(null), mk("status_unknown")]), { unrecognized: 1, importBlocked: false });
    assert.deepEqual(st.unrecognizedOf([mk(null), mk(null), mk("direction_unknown"), mk("status_unknown")]), { unrecognized: 2, importBlocked: true });
  });
});
