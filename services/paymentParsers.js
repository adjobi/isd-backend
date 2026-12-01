// Lecture heuristique des confirmations Mobile Money (Wave, Orange Money, MTN MoMo, Moov Money) à partir
// du TEXTE lu par l'OCR local (SMS ou écrans d'application). Aucune dépendance, aucun appel réseau.
//
// Le texte brut n'est jamais conservé ni journalisé : seuls les champs extraits sortent d'ici.
// Chaque champ porte une confiance ("high" | "low") ; une transaction n'est "high" que si
// identifiant, montant, date/heure et opérateur sont tous lus avec certitude.
//
// Les formats ci-dessous sont des heuristiques (textes d'exemple synthétiques dans
// test/payment-parsers.test.js) : à ajuster sur de vrais reçus sans toucher au reste du code.

const OPERATORS = ["wave", "orange", "mtn", "moov"];

// ---------- Normalisation ----------
// Accents retirés, espaces insécables unifiés, puces de masquage unifiées. La casse est gardée.
function normalizeText(raw) {
  return String(raw || "")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[     ]/g, " ")
    .replace(/[•·●∙*]/g, "•")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ");
}

// Identifiant de transaction : majuscules, sans espaces (seule normalisation admise au rapprochement).
const normalizeRef = (s) => String(s || "").toUpperCase().replace(/\s+/g, "");
const REF_SHAPE = /^[A-Z0-9][A-Z0-9._-]{3,39}$/;

// ---------- Opérateur ----------
const OPERATOR_PATTERNS = {
  wave: /\bwave\b/i,
  orange: /\borange\s*money\b|\bOM\b|\borange\b/i,
  mtn: /\bmtn\b|\bmomo\b|\bmobile\s*money\s*mtn\b/i,
  moov: /\bmoov\b|\bflooz\b/i,
};
function detectOperator(text) {
  const found = OPERATORS.filter((op) => OPERATOR_PATTERNS[op].test(text));
  return found.length === 1 ? found[0] : null; // plusieurs marques : ambigu
}

// ---------- Identifiant de transaction ----------
// Libellés reconnus devant l'identifiant (texte sans accents).
const REF_LABEL = /(?:id\s*(?:de\s*(?:la\s*)?)?transaction|transaction\s*id|financial\s*transaction\s*id|id\s*trans(?:action)?\b|txn\s*id|trans\s*id|n[°o]\s*(?:de\s*)?transaction|numero\s*de\s*transaction|ref(?:erence)?(?:\s*(?:de\s*)?transaction)?)\s*[:#.]?\s*\n?\s*([A-Za-z0-9][A-Za-z0-9._-]{3,45})/gi;
// Format EXACT de l'identifiant par opérateur (au-delà : confiance faible, l'équipe confirme).
// Liste extensible : ajouter ici les formats exacts relevés sur de vrais reçus (MTN, Moov…).
//   wave   : « ID de la Transaction Wave » : T_ + 16 caractères (majuscules, chiffres) ;
//   orange : paiement marchand MERCHPAY « MP » + AAMMJJ.HHMM.lettre+5 chiffres ; les transferts
//            (SMS) gardent le même gabarit avec un autre préfixe de 2 lettres (« CI… »).
const REF_FORMATS = {
  wave: [/^T_[A-Z0-9]{16}$/],
  orange: [/^MP\d{6}\.\d{4}\.[A-Z]\d{5}$/, /^[A-Z]{2}\d{6}\.\d{4}\.[A-Z]\d{5}$/],
  mtn: [/^\d{8,14}$/],
  moov: [/^[A-Z0-9]{8,30}$/],
};
// MTN / Moov : format exact inconnu ; derrière un libellé explicite (« Référence », « ID de transaction »,
// « Transaction ID ») d'un reçu structuré, une référence alphanumérique de 6 à 40 caractères est admise.
const LABELED_REF_GENERIC = { mtn: /^[A-Z0-9][A-Z0-9._-]{5,39}$/, moov: /^[A-Z0-9][A-Z0-9._-]{5,39}$/ };
function refFormatOk(operator, ref, { labeled = false } = {}) {
  const value = normalizeRef(ref);
  if (!operator || !value) return false;
  if ((REF_FORMATS[operator] || []).some((re) => re.test(value))) return true;
  return !!(labeled && LABELED_REF_GENERIC[operator] && LABELED_REF_GENERIC[operator].test(value) && /\d/.test(value));
}
// Opérateur déduit d'un identifiant au format exact (reçu sans nom d'opérateur, ex. PDF Orange MERCHPAY).
const STRICT_FORMATS = { wave: /^T_[A-Z0-9]{16}$/, orange: /^MP\d{6}\.\d{4}\.[A-Z]\d{5}$/ };
function operatorFromRef(ref) {
  const value = normalizeRef(ref);
  const found = Object.keys(STRICT_FORMATS).filter((op) => STRICT_FORMATS[op].test(value));
  return found.length === 1 ? found[0] : null;
}
// Identifiants au format exact présents n'importe où dans le texte (prioritaires sur les libellés).
// Wave : l'OCR rend parfois « T_ » par « T » suivi d'une espace ou d'un tiret.
const STRICT_ANYWHERE = [
  { op: "wave", re: /(?<![A-Za-z0-9])T([_ -]?)([A-Z0-9]{16})(?![A-Za-z0-9])/g, build: (m) => `T_${m[2]}` },
  { op: "orange", re: /(?<![A-Za-z0-9])([A-Z]{2}\d{6}\.\d{4}\.[A-Z]\d{5})(?![A-Za-z0-9])/g, build: (m) => m[1] },
];
function findStrictRefs(text, operator = null) {
  const out = [];
  for (const { op, re, build } of STRICT_ANYWHERE) {
    if (operator && operator !== op) continue;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      const value = build(m);
      // Wave sans « _ » lu : au moins un chiffre et une lettre (jamais un mot ou un simple nombre).
      if (op === "wave" && m[1] !== "_" && !(/\d/.test(value.slice(2)) && /[A-Z]/.test(value.slice(2)))) continue;
      if (refFormatOk(op, value)) out.push({ value, index: m.index, operator: op });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}
function findRefs(text) {
  const out = [];
  REF_LABEL.lastIndex = 0;
  let m;
  while ((m = REF_LABEL.exec(text))) {
    const value = normalizeRef(m[1]).replace(/[._-]+$/, "");
    if (!/\d/.test(value) || !REF_SHAPE.test(value)) continue; // un mot, pas un identifiant
    out.push({ value, index: m.index });
  }
  return out;
}

// ---------- Montant ----------
// « 3 000 F », « 3.000 FCFA », « XOF 3000 », « 3000 XOF », « +3 000F », « 3 000,00 FCFA ».
const NUM = "(\\d{1,3}(?:[ .,]\\d{3})+|\\d{1,9})(?:,\\d{2}(?!\\d))?";
const AMOUNT_AFTER = new RegExp(`([+-]?)\\s?${NUM}\\s?(?:f\\s?cfa|fcfa|xof|cfa|f)(?![a-z])`, "gi");
const AMOUNT_BEFORE = new RegExp(`(?:xof|fcfa|cfa)\\s?${NUM}`, "gi");
const NOT_THE_AMOUNT = /(solde|frais|commission|balance|taxe|fee|plafond|disponible)[^\n\d]{0,25}$/i;
const AMOUNT_HINT = /(montant|recu|transfert|envoye|paiement|depot|de|of)\s*[:]?\s*$/i;
const toInt = (s) => Number(String(s).replace(/[ .,]/g, ""));

function findAmounts(text) {
  const found = [];
  for (const re of [AMOUNT_AFTER, AMOUNT_BEFORE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      const signed = re === AMOUNT_AFTER && !!m[1];
      const num = re === AMOUNT_AFTER ? m[2] : m[1];
      const value = toInt(num);
      if (!Number.isInteger(value) || value <= 0 || value > 100000000) continue;
      const before = text.slice(Math.max(0, m.index - 30), m.index);
      if (NOT_THE_AMOUNT.test(before)) continue;
      found.push({ value, index: m.index, hinted: signed || AMOUNT_HINT.test(before) });
    }
  }
  return found.sort((a, b) => a.index - b.index);
}

// ---------- Date et heure (Côte d'Ivoire : UTC+0, Africa/Abidjan) ----------
const MONTHS = {
  janvier: 1, janv: 1, jan: 1, fevrier: 2, fevr: 2, fev: 2, feb: 2, mars: 3, mar: 3, avril: 4, avr: 4, apr: 4,
  mai: 5, may: 5, juin: 6, jun: 6, juillet: 7, juil: 7, jul: 7, aout: 8, aug: 8, septembre: 9, sept: 9, sep: 9,
  octobre: 10, oct: 10, novembre: 11, nov: 11, decembre: 12, dec: 12,
};
// Heure facultative, au format 24 h ou 12 h (« 7:54 PM », Wave).
const TIME = "(?:\\s*(?:a|,|-|le)?\\s*(\\d{1,2})\\s?[:hH]\\s?(\\d{2})(?:\\s?:\\s?(\\d{2}))?(?:\\s?([aApP])\\.?\\s?[mM]\\b\\.?)?)?";
const DATE_NUMERIC = new RegExp(`\\b(\\d{1,2})[/.-](\\d{1,2})[/.-](\\d{4}|\\d{2})\\b${TIME}`, "gi");
const DATE_ISO = new RegExp(`\\b(\\d{4})-(\\d{2})-(\\d{2})(?:T|\\s)?${TIME}`, "gi");
const DATE_WORDS = new RegExp(`\\b(\\d{1,2})(?:er)?\\s+(${Object.keys(MONTHS).join("|")})\\.?,?\\s+(\\d{4})${TIME}`, "gi");

function buildDate(y, mo, d, h, mi, s, ampm) {
  const year = y < 100 ? 2000 + y : y;
  if (ampm && h !== undefined && !Number.isNaN(h)) {
    if (h < 1 || h > 12) return null;
    const pm = /p/i.test(ampm);
    h = (h % 12) + (pm ? 12 : 0);
  }
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const hasTime = h !== undefined && h !== null && !Number.isNaN(h);
  if (hasTime && (h > 23 || mi > 59 || (s || 0) > 59)) return null;
  const date = new Date(Date.UTC(year, mo - 1, d, hasTime ? h : 0, hasTime ? mi : 0, hasTime ? s || 0 : 0));
  if (date.getUTCDate() !== d) return null; // 31/02
  return { date, hasTime };
}
const n = (v) => (v === undefined ? undefined : Number(v));

function findDates(text) {
  const out = [];
  const push = (r, index) => { if (r) out.push({ ...r, index }); };
  let m;
  DATE_ISO.lastIndex = 0;
  while ((m = DATE_ISO.exec(text))) push(buildDate(n(m[1]), n(m[2]), n(m[3]), n(m[4]), n(m[5]), n(m[6]), m[7]), m.index);
  DATE_NUMERIC.lastIndex = 0;
  while ((m = DATE_NUMERIC.exec(text))) push(buildDate(n(m[3]), n(m[2]), n(m[1]), n(m[4]), n(m[5]), n(m[6]), m[7]), m.index);
  DATE_WORDS.lastIndex = 0;
  while ((m = DATE_WORDS.exec(text.toLowerCase()))) push(buildDate(n(m[3]), MONTHS[m[2]], n(m[1]), n(m[4]), n(m[5]), n(m[6]), m[7]), m.index);
  return out.sort((a, b) => a.index - b.index);
}

// ---------- Numéros (Côte d'Ivoire : 10 chiffres, 01 / 05 / 07 / 21 / 25 / 27) ----------
const PHONE = /(?<!\d)(?:(?:\+|00)?\s?225[\s.]?)?((?:0[157]|2[157])(?:[\s.]?\d){8})(?!\d)/g;
const MASKED_PHONE = /\b((?:0[157]|2[157]))[\s.]?(?:•|x|X)[\s.•xX]*?(\d{2,4})\b/g;
const digitsOf = (s) => String(s || "").replace(/\D/g, "");
// Numéro ivoirien sur 10 chiffres (indicatif 225 retiré).
function localNumber(s) {
  const d = digitsOf(s);
  if (d.length === 15 && d.startsWith("00225")) return d.slice(5);
  if (d.length === 13 && d.startsWith("225")) return d.slice(3);
  return d.length === 10 ? d : null;
}
function findPhones(text) {
  const out = [];
  let m;
  PHONE.lastIndex = 0;
  while ((m = PHONE.exec(text))) out.push({ digits: digitsOf(m[1]), index: m.index, masked: false });
  MASKED_PHONE.lastIndex = 0;
  while ((m = MASKED_PHONE.exec(text))) out.push({ prefix: m[1], suffix: m[2], index: m.index, masked: true });
  return out.sort((a, b) => a.index - b.index);
}
// Un numéro lu (complet ou masqué) correspond-il au numéro attendu ?
function phoneMatches(phone, expected) {
  const target = localNumber(expected);
  if (!target || !phone) return null;
  if (!phone.masked) return phone.digits === target;
  return target.startsWith(phone.prefix) && target.endsWith(phone.suffix);
}
// « 07 •• •• •• 12 » : seuls les 2 premiers et 2 derniers chiffres restent.
function maskPhone(phone) {
  if (!phone) return null;
  const first = phone.masked ? phone.prefix : phone.digits.slice(0, 2);
  const last = phone.masked ? phone.suffix.slice(-2) : phone.digits.slice(-2);
  return `${first} •• •• •• ${last}`;
}
// Nom normalisé pour comparaison : sans accents, minuscules, lettres et espaces.
function normalizeName(s) {
  return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z\s'-]/g, " ").replace(/['-]/g, " ").replace(/\s+/g, " ").trim();
}
// Le nom lu correspond-il à la famille ? Nom de famille complet + prénom complet ou son initiale.
// Les initiales (« A. ») comptent comme initiale du prénom.
function nameMatches(readName, { firstName, lastName } = {}) {
  const tokens = normalizeName(readName).split(" ").filter(Boolean);
  const last = normalizeName(lastName).split(" ").filter(Boolean);
  const first = normalizeName(firstName).split(" ").filter(Boolean);
  if (!tokens.length || !last.length || !first.length) return false;
  if (!last.every((w) => tokens.includes(w))) return false;
  const rest = tokens.filter((w) => !last.includes(w));
  return rest.some((w) => first.includes(w) || (w.length === 1 && first.some((f) => f[0] === w)));
}

// Nom tronqué : « Aya K. ».
function maskName(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean).slice(0, 3);
  if (!parts.length) return null;
  const cap = (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  if (parts.length === 1) return cap(parts[0]).slice(0, 20);
  return `${cap(parts[0]).slice(0, 20)} ${parts[parts.length - 1].charAt(0).toUpperCase()}.`;
}

// ---------- Sens de la transaction ----------
const INCOMING = /(vous avez recu|recu de|depot recu|transfert recu|reception de|a recu|credite|paiement recu|money received|received)/i;
const OUTGOING = /(vous avez (?:transfere|envoye|paye)|transfert (?:de\s[^\n]{0,30}?)?vers|transfert envoye|envoye a|paiement effectue|retrait de|transfert de [^\n]{0,30}?(?:au|a)\s+(?:\+?225|0[157]))/i;
function detectDirection(text) {
  const inc = INCOMING.test(text);
  const out = OUTGOING.test(text);
  if (inc && !out) return "in";
  if (out && !inc) return "out";
  return null;
}

// Contrepartie : numéro (ou nom) placé après « de / du / vers / au / à / destinataire ».
const COUNTERPARTY_NAME = /\b(?:de|from|par|a|to|beneficiaire|destinataire)\s*:?\s+([A-Z][A-Za-z'-]{1,30}(?:\s+[A-Z][A-Za-z'-]{1,30}){0,3})/g;
const NAME_STOP = /^(?:ISD|ID|Ref|Transaction|FCFA|XOF|Solde|Frais|Wave|Orange|MTN|Moov|Money|Mobile|Le|La|Vous)$/i;
// Nom entre parenthèses après un numéro : « du 0701010101 (KOUASSI AYA) ».
const PAREN_NAME = /\(([A-Z][A-Za-z'-]{1,30}(?:\s+[A-Z][A-Za-z'-]{1,30}){0,3})\)/;
function findName(text) {
  const p = PAREN_NAME.exec(text);
  if (p && !p[1].split(/\s+/).some((w) => NAME_STOP.test(w))) return p[1];
  COUNTERPARTY_NAME.lastIndex = 0;
  let m;
  while ((m = COUNTERPARTY_NAME.exec(text))) {
    const words = m[1].split(/\s+/).filter((w) => !NAME_STOP.test(w));
    if (words.length && words.length === m[1].split(/\s+/).length) return words.join(" ");
  }
  return null;
}

// Destinataire explicitement indiqué (« Destinataire : 07… », « vers 07… », « sur le 07… »).
const RECIPIENT = /\b(?:destinataire|beneficiaire|vers(?:\s+le)?|sur\s+le(?:\s+numero)?|to)\s*:?\s*((?:\+?\s?225[\s.]?)?(?:0[157]|2[157])(?:[\s.]?\d){8}|(?:0[157]|2[157])[\s.]?(?:•|x|X)[\s.•xX]*?\d{2,4})/i;
function findRecipient(text) {
  const m = RECIPIENT.exec(text);
  if (!m) return null;
  return findPhones(m[1])[0] || null;
}

// ---------- Découpage en transactions (historique, plusieurs SMS sur une capture) ----------
const START = /(vous avez recu|vous avez transfere|vous avez envoye|transfert (?:de|recu|envoye)|depot (?:recu|de)|paiement (?:recu|de|effectue)|retrait de|reception de)/gi;
function splitBlocks(text) {
  const starts = [];
  START.lastIndex = 0;
  let m;
  while ((m = START.exec(text))) starts.push(m.index);
  if (starts.length < 2) return [text];
  const blocks = [];
  for (let i = 0; i < starts.length; i += 1) {
    const from = i === 0 ? 0 : starts[i];
    blocks.push(text.slice(from, starts[i + 1] ?? text.length));
  }
  return blocks;
}

// ---------- Montant isolé (valeur d'un libellé, cellule de relevé) ----------
// « 4.000F », « 875 FCFA », « 3 000 », « 3.362,72F », « -1 500 », « (2 000) ». Partie décimale
// tronquée (FCFA entier, jamais arrondie à la hausse). null si illisible ou ambigu.
function parseAmountValue(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) && Math.abs(raw) <= 100000000 ? Math.trunc(raw) : null;
  const str = String(raw ?? "").replace(/[   ']/g, " ").trim();
  if (!/\d/.test(str) || str.length > 40) return null;
  const negative = /^\(.*\)$/.test(str) || /^\s*-/.test(str) || /-\s*$/.test(str);
  let t = str.replace(/[^\d.,\s]/g, " ").replace(/\s+/g, " ").trim();
  if (/^\d{1,3}(?: \d{3})+(?:[.,]\d{1,2})?$/.test(t)) t = t.replace(/ /g, "");
  if (/\s/.test(t)) return null; // plusieurs nombres
  const m = /^(\d+(?:([.,])\d{3})*)(?:([.,])(\d{1,2}))?$/.exec(t);
  if (!m) return null;
  if (m[2] && m[3] && m[2] === m[3]) return null; // « 1.000.5 »
  if (m[2] && m[1].split(m[2]).slice(1).some((g) => g.length !== 3)) return null;
  const value = Number(m[1].replace(/[.,]/g, ""));
  if (!Number.isSafeInteger(value) || value > 100000000) return null;
  return negative ? -value : value;
}

// ---------- Destinataire ISD (numéro Mobile Money, comptes marchands) ----------
// ISD_MERCHANT_NAMES (facultatif) : noms de marchand ISD tels qu'affichés sur les reçus (Wave
// « Marchand … »), séparés par des virgules ; une entrée en chiffres est un numéro marchand ISD.
const normalizeMerchant = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
function merchantIdentity(raw = process.env.ISD_MERCHANT_NAMES) {
  const names = [];
  const numbers = [];
  for (const part of String(raw || "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 20)) {
    const num = /^[+\d\s.]+$/.test(part) ? localNumber(part) : null;
    if (num) numbers.push(num);
    else {
      const name = normalizeMerchant(part);
      if (name.length >= 2) names.push(name);
    }
  }
  return { names, numbers };
}
// true (ISD), false (clairement un autre destinataire), null (inconnu : rien de comparable).
// Nom : égalité STRICTE du nom normalisé (jamais une sous-chaîne : « ISD Services Fraude » ≠ « ISD
// Services »). Numéro masqué (« 07 •• •• •• 07 ») : jamais une preuve, donc ni true ni false.
function recipientCheck({ phone = null, name = null } = {}, { isdNumber = null, merchant = merchantIdentity() } = {}) {
  const results = [];
  if (phone && !phone.masked) {
    const targets = [localNumber(isdNumber), ...merchant.numbers].filter(Boolean);
    if (targets.length) results.push(targets.some((t) => phoneMatches(phone, t) === true));
  }
  if (name && merchant.names.length) {
    const read = normalizeMerchant(name);
    if (read) results.push(merchant.names.includes(read));
  }
  if (results.includes(false)) return false;
  if (results.includes(true)) return true;
  return null;
}

// ---------- Reçu structuré « libellé : valeur » (Wave, Orange MERCHPAY, MTN, Moov ; écrans et PDF) ----------
// Une ligne commence par un libellé connu ; la valeur suit sur la même ligne ou sur la ligne suivante.
// Les lignes sans libellé connu (détails de facture d'électricité, messages…) sont ignorées : seule
// la ligne « Montant » principale donne le montant, seul l'identifiant de l'opérateur est retenu.
const LINE_LABELS = [
  ["section_recipient", /^details? (?:du |de la |de l')?(?:beneficiaire|destinataire|marchand)|^(?:beneficiary|recipient) details/],
  ["section_sender", /^details? (?:de l'|du |de la )?(?:expediteur|payeur|emetteur)|^sender details/],
  ["section_other", /^details? (?:de la transaction|du compte|du paiement)|^transaction details|^account details|^details$|^apercu$/],
  ["ignore", /^(?:numero de compteur|code de recharge|quantite d'energie|cout de l'energie|message|tva|reglement dette|prime fixe|en partenariat)/],
  ["ref_wave", /^id de la transaction wave/],
  ["ref_id", /^(?:id|identifiant|numero|n°|no) (?:de )?(?:la )?transaction|^(?:financial )?transaction id|^txn id|^trans id|^id trans(?:action)?|^transaction ref(?:erence)?/],
  ["ref_other", /^reference de (?:la )?transaction|^reference (?:externe|marchand|client)/],
  ["ref", /^reference|^ref\.?/],
  ["amount_alt", /^montant du transfert|^montant total|^total/],
  ["amount", /^montant(?: transfere| paye| envoye| recu| de la transaction)?|^amount(?: sent| paid| received)?/],
  ["fees", /^frais|^fees?|^commission/],
  ["balance", /^(?:nouveau )?solde|^balance/],
  ["recipient_number", /^(?:numero|telephone|tel) (?:du |de la |de l')?(?:beneficiaire|destinataire|marchand)/],
  ["sender_number", /^(?:numero|telephone|tel) (?:du |de la |de l')?(?:expediteur|payeur|emetteur|acheteur)/],
  ["merchant", /^marchand|^merchant|^commercant/],
  ["recipient", /^beneficiaire|^destinataire|^recipient|^receiver|^payee/],
  ["sender", /^expediteur|^acheteur|^payeur|^emetteur|^sender|^payer/],
  ["number", /^numero(?: de telephone)?|^telephone|^phone(?: number)?|^tel/],
  ["name", /^nom|^name/],
  ["datetime", /^date et heure|^date ?\/ ?heure|^date (?:de (?:la )?)?(?:transaction|paiement|operation)|^transaction date|^date/],
  ["time", /^heure|^time/],
  ["status", /^statut|^status|^etat/],
  ["type", /^type de (?:transaction|service|paiement|operation)|^transaction type|^type|^service/],
  ["account", /^compte|^account/],
];
const LABEL_CATEGORY = {
  ref_wave: "ref", ref_id: "ref", ref: "ref", amount: "amount", amount_alt: "amount", recipient_number: "recipient", merchant: "recipient",
  recipient: "recipient", sender_number: "sender", sender: "sender", datetime: "date", time: "date", status: "status", type: "type", fees: "fees",
};
function lineLabel(line) {
  const low = line.toLowerCase();
  for (const [key, re] of LINE_LABELS) {
    const m = re.exec(low);
    if (m && (low.length === m[0].length || /[\s:\-–]/.test(low[m[0].length]))) {
      return { key, value: line.slice(m[0].length).replace(/^[\s:\-–]+/, "").trim() };
    }
  }
  return null;
}
const PHONE_ONLY = /^[+\d\s.•xX()]{8,22}$/;
// Partie (expéditeur, bénéficiaire) : numéro (complet ou masqué) et / ou nom.
function readParty(value) {
  const phone = findPhones(value)[0] || null;
  const name = value.replace(/(?:\+|00)?\s?(?:225[\s.]?)?(?:\d[\s.•xX]*){6,}/g, " ").replace(/[^A-Za-z'.\s-]/g, " ").replace(/\s+/g, " ").trim();
  return { phone, name: /[A-Za-z]{2}/.test(name) ? name.slice(0, 60) : null };
}
const STATUS_OK = /effectue|reussi|succes|success|complete|termine|valide|approuve|^ok\b/i;
const STATUS_FAILED = /echec|echoue|fail|annule|cancel|rejete|refuse|en attente|pending|expire|en cours/i;
const TYPE_MERCHANT = /paiement|payment|merchpay|marchand|merchant|achat/i;
const PAYER_TEXT = /vous avez (?:paye|effectue un paiement|regle)|you (?:have )?paid/i;
const TIME_ONLY = /(\d{1,2})\s?[:hH]\s?(\d{2})(?:\s?:\s?(\d{2}))?(?:\s?([aApP])\.?\s?[mM]\b)?/;

// Référence Orange « XXAAMMJJ.HHMM.… » : date et heure incluses, à comparer au champ Date.
// Renvoie true si elles divergent (reçu probablement modifié), false sinon (ou rien à comparer).
function refDateInconsistent(ref, date, hasTime) {
  const m = /^[A-Z]{2}(\d{2})(\d{2})(\d{2})\.(\d{2})(\d{2})\./.exec(String(ref || ""));
  if (!m || !date) return false;
  const embedded = Date.UTC(2000 + Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  if (Number.isNaN(embedded)) return true;
  if (!hasTime) return dayOf(embedded) !== dayOf(new Date(date).getTime());
  return Math.abs(embedded - new Date(date).getTime()) > 60 * 1000;
}
const dayOf = (t) => Math.floor(t / 86400000);

function parseStructured(text, { operatorHint = null, isdNumber = null, merchant = merchantIdentity() } = {}) {
  const items = text.split("\n").map((l) => l.trim()).filter(Boolean).map((line) => ({ line, label: lineLabel(line) }));
  const cats = new Set(items.map((i) => i.label && LABEL_CATEGORY[i.label.key]).filter(Boolean));
  if (!cats.has("amount") || cats.size < 3) return null;

  const refs = [];
  const amounts = { main: [], alt: [] };
  const parties = { recipient: { phone: null, name: null }, sender: { phone: null, name: null } };
  let merchantName = null;
  let dateValue = null;
  let timeValue = null;
  let status = null;
  let type = null;
  let section = null;
  const setParty = (who, party) => {
    if (party.phone && !parties[who].phone) parties[who].phone = party.phone;
    if (party.name && !parties[who].name) parties[who].name = party.name;
  };
  for (let i = 0; i < items.length; i += 1) {
    const { label } = items[i];
    if (!label) continue;
    const { key } = label;
    if (key === "section_recipient") { section = "recipient"; continue; }
    if (key === "section_sender") { section = "sender"; continue; }
    if (key === "section_other") { section = null; continue; }
    if (key === "ignore") continue;
    let { value } = label;
    const next = items[i + 1];
    if (!value && next && !next.label) { value = next.line; i += 1; }
    // Nom puis numéro sur la ligne suivante (Wave « Acheteur »).
    const withPhoneBelow = () => {
      const after = items[i + 1];
      if (!findPhones(value).length && after && !after.label && PHONE_ONLY.test(after.line) && findPhones(after.line).length) { value = `${value} ${after.line}`; i += 1; }
    };
    switch (key) {
      case "ref_wave": case "ref_id": case "ref": {
        // Parasites de lecture (« ~~ », « | ») ignorés : premier mot ayant la forme d'un identifiant.
        const kind = key === "ref_wave" ? "wave" : key === "ref_id" ? "id" : "reference";
        const clean = value.replace(/[^A-Za-z0-9._\s-]/g, " ").trim();
        const compact = normalizeRef(clean);
        const tokens = [compact, ...clean.split(/\s+/).map((w) => normalizeRef(w).replace(/[._-]+$/, ""))];
        const token = tokens.find((w) => REF_SHAPE.test(w) && (/\d/.test(w) || (kind === "wave" && STRICT_FORMATS.wave.test(w))));
        if (token) refs.push({ value: token, kind });
        break;
      }
      case "amount": case "amount_alt": {
        const v = parseAmountValue(value);
        if (v != null && v > 0) amounts[key === "amount" ? "main" : "alt"].push(v);
        break;
      }
      case "merchant": withPhoneBelow(); { const p = readParty(value); merchantName = merchantName || p.name; setParty("recipient", p); } break;
      case "recipient": case "recipient_number": withPhoneBelow(); setParty("recipient", readParty(value)); break;
      case "sender": case "sender_number": withPhoneBelow(); setParty("sender", readParty(value)); break;
      case "number": case "name": if (section) setParty(section, readParty(value)); break;
      case "datetime": if (!dateValue) dateValue = value; break;
      case "time": if (!timeValue) timeValue = value; break;
      case "status": if (!status) status = STATUS_FAILED.test(value) ? "failed" : STATUS_OK.test(value) ? "ok" : null; break;
      case "type": if (!type) type = value; break;
      default: break;
    }
  }

  // Opérateur : nom lu, sinon déduit d'un identifiant au format exact.
  const strict = findStrictRefs(text);
  let operator = detectOperator(text) || operatorFromRef(strict[0]?.value || refs[0]?.value);
  let opConfidence = operator ? "high" : "low";
  if (operatorHint && OPERATORS.includes(operatorHint)) {
    if (operator && operator !== operatorHint) opConfidence = "low";
    else { operator = operatorHint; opConfidence = "high"; }
  }

  // Identifiant : format exact n'importe où, sinon libellé explicite (Wave : « ID de la Transaction
  // Wave » ; Orange : « Référence » ; autres : « ID de transaction » puis « Référence »).
  let ref = null;
  let refConfidence = "low";
  const strictOwn = [...new Set(strict.filter((r) => !operator || r.operator === operator).map((r) => r.value))];
  if (strictOwn.length) {
    ref = strictOwn[0];
    refConfidence = strictOwn.length === 1 ? "high" : "low";
  } else {
    const order = operator === "wave" ? ["wave", "id"] : operator === "orange" ? ["reference", "id"] : ["id", "wave", "reference"];
    for (const kind of order) {
      const list = [...new Set(refs.filter((r) => r.kind === kind).map((r) => r.value))];
      if (!list.length) continue;
      ref = list[0];
      refConfidence = list.length === 1 && refFormatOk(operator, ref, { labeled: true }) ? "high" : "low";
      break;
    }
  }

  const amount = amounts.main[0] ?? amounts.alt[0] ?? null;
  const amountConfidence = amounts.main.length && new Set(amounts.main).size === 1 && amounts.alt.every((a) => a === amounts.main[0]) ? "high" : "low";

  let date = dateValue ? findDates(dateValue)[0] || null : null;
  if (date && !date.hasTime && timeValue) {
    const t = TIME_ONLY.exec(timeValue);
    if (t) {
      const d = new Date(date.date);
      const withTime = buildDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), Number(t[1]), Number(t[2]), t[3] ? Number(t[3]) : 0, t[4]);
      if (withTime) date = withTime;
    }
  }

  const inconsistent = !!(ref && date && refDateInconsistent(ref, date.date, date.hasTime));
  const merchantPayment = !!merchantName || /merchpay/i.test(text) || (type ? TYPE_MERCHANT.test(type) : false);
  // Reçu PAYEUR : section acheteur / expéditeur / payeur, ou « vous avez payé ». (Un bénéficiaire
  // reconnu par recipientCheck en fait aussi un reçu payeur, voir plus bas.)
  const payerSide = !!(parties.sender.phone || parties.sender.name) || items.some((i) => i.label && ["sender", "sender_number", "section_sender"].includes(i.label.key)) || PAYER_TEXT.test(text);
  const recipientMatch = recipientCheck({ phone: parties.recipient.phone, name: parties.recipient.name || merchantName }, { isdNumber, merchant });
  // Sens vu d'ISD : entrant si le bénéficiaire est ISD (reçu payeur ou reçu du compte ISD) ou si le
  // reçu dit explicitement « reçu » ; sinon sortant (reçu d'un payeur vers quelqu'un d'autre).
  const cleaned = text.replace(/recu de (?:la )?(?:transaction|paiement)/gi, " ");
  const direction = recipientMatch === true ? "in" : recipientMatch === false ? "out" : (detectDirection(cleaned) === "in" ? "in" : "out");
  const fields = {
    operator: { value: operator, confidence: operator ? opConfidence : "low" },
    transactionRef: { value: ref, confidence: ref ? refConfidence : "low" },
    amount: { value: amount, confidence: amount != null ? amountConfidence : "low" },
    receivedAt: { value: date ? date.date : null, confidence: date && date.hasTime ? "high" : "low" },
  };
  // Reçu structuré : « high » seulement si le bénéficiaire est ISD (recipientMatch === true).
  const confidence = direction === "in" && recipientMatch === true && status !== "failed" && !inconsistent
    && ["operator", "transactionRef", "amount", "receivedAt"].every((k) => fields[k].value != null && fields[k].confidence === "high") ? "high" : "low";
  const sender = parties.sender;
  return {
    operator: fields.operator.value,
    transactionRef: ref,
    amount,
    receivedAt: fields.receivedAt.value,
    direction,
    recipientMatch,
    counterparty: sender.phone,
    senderMasked: [maskPhone(sender.phone), maskName(sender.name)].filter(Boolean).join(" · ") || null,
    senderName: sender.name ? normalizeName(sender.name).slice(0, 60) || null : null,
    receivedDateOnly: !!(date && !date.hasTime),
    structured: true,
    merchantPayment,
    payerReceipt: payerSide || recipientMatch === true,
    status,
    inconsistent,
    confidence,
    fields,
  };
}

// ---------- Une transaction (SMS, écran d'historique) ----------
// isdNumber : numéro ISD ; un destinataire lu différent rend la transaction douteuse (confiance faible).
function parseBlock(block, { operatorHint = null, fallbackOperator = null, isdNumber = null } = {}) {
  const fields = {};
  // Opérateur : lu dans le bloc, sinon dans la capture, sinon indiqué par l'équipe.
  const own = detectOperator(block);
  let operator = own || fallbackOperator || null;
  let opConfidence = own || fallbackOperator ? "high" : "low";
  if (operatorHint && OPERATORS.includes(operatorHint)) {
    if (operator && operator !== operatorHint) opConfidence = "low"; // désaccord : à confirmer
    else { operator = operatorHint; opConfidence = "high"; }
  }
  fields.operator = { value: operator, confidence: operator ? opConfidence : "low" };

  // Identifiant au format exact de l'opérateur, sinon derrière un libellé.
  const strictRefs = findStrictRefs(block, operator);
  const refs = strictRefs.length ? strictRefs : findRefs(block);
  const ref = refs[0] || null;
  const distinctRefs = new Set(refs.map((r) => r.value));
  let refConfidence = ref && distinctRefs.size === 1 ? "high" : "low";
  if (ref && operator && REF_FORMATS[operator] && !refFormatOk(operator, ref.value)) refConfidence = "low";
  fields.transactionRef = { value: ref ? ref.value : null, confidence: ref ? refConfidence : "low" };

  const amounts = findAmounts(block);
  const distinct = new Set(amounts.map((a) => a.value));
  const amount = amounts.find((a) => a.hinted) || amounts[0] || null;
  fields.amount = { value: amount ? amount.value : null, confidence: amount && (distinct.size === 1 || amount.hinted) ? "high" : "low" };

  const dates = findDates(block);
  const date = dates.find((d) => d.hasTime) || dates[0] || null;
  fields.receivedAt = { value: date ? date.date : null, confidence: date && date.hasTime ? "high" : "low" };

  const direction = detectDirection(block);
  const phones = findPhones(block);
  const phone = phones[0] || null;
  const name = findName(block);

  const recipient = findRecipient(block);
  // Numéro masqué : jamais une preuve du destinataire (null).
  const recipientMatch = recipient && !recipient.masked && localNumber(isdNumber) ? phoneMatches(recipient, isdNumber) : null;
  // Confiance haute : tous les champs nets, paiement ENTRANT, et aucun autre destinataire lu.
  const confidence = direction === "in" && recipientMatch !== false
    && ["operator", "transactionRef", "amount", "receivedAt"].every((k) => fields[k].value != null && fields[k].confidence === "high") ? "high" : "low";
  return {
    operator: fields.operator.value,
    transactionRef: fields.transactionRef.value,
    amount: fields.amount.value,
    receivedAt: fields.receivedAt.value,
    direction,
    recipientMatch,
    counterparty: phone,
    // Affichage : numéro masqué et nom tronqué. senderName (nom lu, normalisé) ne sert qu'à vérifier
    // l'expéditeur au rapprochement ; il est effacé dès le rapprochement (et à 90 jours sinon).
    senderMasked: [maskPhone(phone), maskName(name)].filter(Boolean).join(" · ") || null,
    senderName: name ? normalizeName(name).slice(0, 60) || null : null,
    receivedDateOnly: !!(date && !date.hasTime),
    structured: false,
    merchantPayment: false,
    payerReceipt: PAYER_TEXT.test(block),
    status: null,
    inconsistent: false,
    confidence,
    fields,
  };
}

// Toutes les transactions lues dans un texte. `operatorHint` : opérateur choisi par l'équipe.
// Un reçu structuré (« libellé : valeur ») est UNE transaction ; sinon découpage des SMS / historique.
function parseTransactions(raw, { operatorHint = null, isdNumber = null, merchantNames } = {}) {
  const text = normalizeText(raw);
  const structured = parseStructured(text, { operatorHint, isdNumber, merchant: merchantIdentity(merchantNames) });
  if (structured) return structured.transactionRef || structured.amount ? [structured] : [];
  const fallbackOperator = detectOperator(text);
  return splitBlocks(text)
    .map((block) => parseBlock(block, { operatorHint, fallbackOperator, isdNumber }))
    .filter((t) => t.transactionRef || t.amount);
}

// Capture de la famille (paiement envoyé) : identifiant, montant, opérateur et destinataire.
// recipientMatch : true (numéro ISD lu), false (autre destinataire lu), null (indéterminé).
function analyzeFamilyProof(raw, { isdNumber = null, merchantNames } = {}) {
  const text = normalizeText(raw);
  const txs = parseTransactions(raw, { isdNumber, merchantNames });
  const tx = txs.find((t) => t.transactionRef && t.direction !== "in") || txs.find((t) => t.transactionRef) || txs[0] || null;
  let recipientMatch = null;
  // Reçu structuré (paiement marchand, reçu PDF) : bénéficiaire lu dans son champ ; null si inconnu.
  if (tx?.structured) recipientMatch = tx.recipientMatch;
  else if (localNumber(isdNumber)) {
    const phones = findPhones(text);
    // Numéros masqués exclus : seul un numéro complet peut confirmer (ou contredire) le destinataire.
    if (phones.some((p) => !p.masked && phoneMatches(p, isdNumber) === true)) recipientMatch = true;
    else if (tx?.counterparty && !tx.counterparty.masked && tx.direction !== "in") recipientMatch = phoneMatches(tx.counterparty, isdNumber);
  }
  return {
    transactionRef: tx?.transactionRef || null,
    amount: tx?.amount ?? null,
    operator: tx?.operator || null,
    recipientMatch,
    inconsistent: !!tx?.inconsistent,
    found: !!tx,
  };
}

// ---------- Rapprochement : identifiant presque identique (erreur de lecture OCR) ----------
// Une seule position diffère, et par une confusion typique d'OCR. Jamais validé automatiquement.
const CONFUSABLE = [
  ["O", "0"], ["Q", "0"], ["D", "0"], ["I", "1"], ["L", "1"], ["T", "1"], ["S", "5"], ["B", "8"], ["Z", "2"], ["G", "6"],
  ["A", "4"], ["O", "9"], ["G", "9"], ["Q", "9"], ["T", "7"], ["Z", "7"], ["I", "L"], ["O", "Q"], ["O", "D"], ["U", "V"], ["M", "N"], ["E", "F"], ["C", "G"],
];
const confusable = (a, b) => CONFUSABLE.some(([x, y]) => (a === x && b === y) || (a === y && b === x));
function isNearMatch(a, b) {
  const x = normalizeRef(a);
  const y = normalizeRef(b);
  if (!x || x === y || x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) {
    if (x[i] === y[i]) continue;
    diff += 1;
    if (diff > 1 || !confusable(x[i], y[i])) return false;
  }
  return diff === 1;
}

// Lecture OCR équivalente : même longueur, et chaque caractère différent est une confusion OCR
// connue (paire de CONFUSABLE), quel qu'en soit le nombre. Sert UNIQUEMENT à corroborer la capture de
// la famille avec l'identifiant qu'elle a saisi ; le rapprochement avec le registre reste exact.
function ocrEquivalent(a, b) {
  const x = normalizeRef(a);
  const y = normalizeRef(b);
  if (!x || x.length !== y.length) return false;
  for (let i = 0; i < x.length; i += 1) if (x[i] !== y[i] && !confusable(x[i], y[i])) return false;
  return true;
}

module.exports = {
  ocrEquivalent,
  OPERATORS, REF_FORMATS, refFormatOk, operatorFromRef, findStrictRefs, parseAmountValue, merchantIdentity, recipientCheck,
  parseStructured, refDateInconsistent, lineLabel, normalizeText, normalizeRef, detectOperator, findRefs, findAmounts, findDates, findPhones,
  phoneMatches, findRecipient, maskPhone, normalizeName, nameMatches, maskName, localNumber, detectDirection, splitBlocks, parseBlock, parseTransactions,
  analyzeFamilyProof, isNearMatch,
};
