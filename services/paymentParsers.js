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
// Format attendu par opérateur (au-delà : confiance faible, l'équipe confirme).
const REF_FORMATS = {
  wave: /^T_?[A-Z0-9]{8,30}$/,
  orange: /^[A-Z]{2}\d{6}\.\d{4}\.[A-Z0-9]{4,10}$|^[A-Z0-9]{8,30}$/,
  mtn: /^\d{8,14}$/,
  moov: /^[A-Z0-9]{8,30}$/,
};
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
const TIME = "(?:\\s*(?:a|,|-|le)?\\s*(\\d{1,2})\\s?[:hH]\\s?(\\d{2})(?:\\s?:\\s?(\\d{2}))?)?";
const DATE_NUMERIC = new RegExp(`\\b(\\d{1,2})[/.-](\\d{1,2})[/.-](\\d{4}|\\d{2})\\b${TIME}`, "gi");
const DATE_ISO = new RegExp(`\\b(\\d{4})-(\\d{2})-(\\d{2})(?:T|\\s)?${TIME}`, "gi");
const DATE_WORDS = new RegExp(`\\b(\\d{1,2})(?:er)?\\s+(${Object.keys(MONTHS).join("|")})\\.?,?\\s+(\\d{4})${TIME}`, "gi");

function buildDate(y, mo, d, h, mi, s) {
  const year = y < 100 ? 2000 + y : y;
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
  while ((m = DATE_ISO.exec(text))) push(buildDate(n(m[1]), n(m[2]), n(m[3]), n(m[4]), n(m[5]), n(m[6])), m.index);
  DATE_NUMERIC.lastIndex = 0;
  while ((m = DATE_NUMERIC.exec(text))) push(buildDate(n(m[3]), n(m[2]), n(m[1]), n(m[4]), n(m[5]), n(m[6])), m.index);
  DATE_WORDS.lastIndex = 0;
  while ((m = DATE_WORDS.exec(text.toLowerCase()))) push(buildDate(n(m[3]), MONTHS[m[2]], n(m[1]), n(m[4]), n(m[5]), n(m[6])), m.index);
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

// ---------- Une transaction ----------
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

  const refs = findRefs(block);
  const ref = refs[0] || null;
  const distinctRefs = new Set(refs.map((r) => r.value));
  let refConfidence = ref && distinctRefs.size === 1 ? "high" : "low";
  if (ref && operator && REF_FORMATS[operator] && !REF_FORMATS[operator].test(ref.value)) refConfidence = "low";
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
  const recipientMatch = recipient && localNumber(isdNumber) ? phoneMatches(recipient, isdNumber) : null;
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
    confidence,
    fields,
  };
}

// Toutes les transactions lues dans un texte. `operatorHint` : opérateur choisi par l'équipe.
function parseTransactions(raw, { operatorHint = null, isdNumber = null } = {}) {
  const text = normalizeText(raw);
  const fallbackOperator = detectOperator(text);
  return splitBlocks(text)
    .map((block) => parseBlock(block, { operatorHint, fallbackOperator, isdNumber }))
    .filter((t) => t.transactionRef || t.amount);
}

// Capture de la famille (paiement envoyé) : identifiant, montant, opérateur et destinataire.
// recipientMatch : true (numéro ISD lu), false (autre destinataire lu), null (indéterminé).
function analyzeFamilyProof(raw, { isdNumber = null } = {}) {
  const text = normalizeText(raw);
  const txs = parseTransactions(raw);
  const tx = txs.find((t) => t.transactionRef && t.direction !== "in") || txs.find((t) => t.transactionRef) || txs[0] || null;
  let recipientMatch = null;
  if (localNumber(isdNumber)) {
    const phones = findPhones(text);
    if (phones.some((p) => phoneMatches(p, isdNumber) === true)) recipientMatch = true;
    else if (tx?.counterparty && tx.direction !== "in") recipientMatch = phoneMatches(tx.counterparty, isdNumber);
  }
  return {
    transactionRef: tx?.transactionRef || null,
    amount: tx?.amount ?? null,
    operator: tx?.operator || null,
    recipientMatch,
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

module.exports = {
  OPERATORS, REF_FORMATS, normalizeText, normalizeRef, detectOperator, findRefs, findAmounts, findDates, findPhones,
  phoneMatches, findRecipient, maskPhone, normalizeName, nameMatches, maskName, localNumber, detectDirection, splitBlocks, parseBlock, parseTransactions,
  analyzeFamilyProof, isNearMatch,
};
