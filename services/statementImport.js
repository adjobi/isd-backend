// Relevés du compte marchand ISD (CSV ou XLSX) : lecture bornée, détection des colonnes (en-têtes
// FR / EN variés), interprétation des lignes. Aucune écriture ici (voir routes/adminPaymentRoutes.js).
//
// Sécurité :
//   - XLSX lu dans le fil borné (services/paymentWorker.js : mémoire, durée) après contrôle de
//     l'archive (taille décompressée, nombre d'entrées) ; formules ignorées (valeurs seulement) ;
//   - CSV : texte UTF-8 (ou Windows-1252), séparateur ; , ou tabulation, guillemets RFC 4180 ;
//   - affichage : toute cellule commençant par = + @, ou par - suivi d'autre chose qu'un chiffre
//     (injection de formule), est préfixée d'une apostrophe ; numéros masqués, noms tronqués.
//   - confiance « high » seulement si le relevé a une colonne de statut ET une colonne de sens (ou
//     si l'équipe atteste qu'il ne contient que des paiements entrants réussis).
const crypto = require("crypto");
const parsers = require("./paymentParsers");
const { runWorker } = require("./paymentOcr");

const MAX_ROWS = 5000; // lignes de données
const MAX_COLS = 40;
const MAX_CELL = 200;
const HEADER_SCAN = 20; // l'en-tête peut suivre quelques lignes de titre
const XLSX_TIMEOUT_MS = Number(process.env.STATEMENT_XLSX_TIMEOUT_MS) || 15000;
const ZIP_MAX_UNCOMPRESSED = 60 * 1024 * 1024;
const ZIP_MAX_ENTRIES = 300;
const KEYS = ["ref", "amount", "date", "time", "sender", "status", "direction"];

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const ERR = {
  xls: "Ancien format Excel (.xls) : enregistrez le relevé en XLSX ou CSV.",
  invalid: "Relevé illisible : envoyez un fichier CSV ou XLSX.",
  empty: "Relevé vide ou sans en-tête reconnu.",
  tooMany: `Relevé trop long (${MAX_ROWS} lignes au maximum) : découpez-le.`,
  zip: "Fichier XLSX refusé (contenu compressé trop volumineux).",
};

// ---------- Affichage sûr ----------
function safeCell(v) {
  const s = String(v ?? "").replace(/[\u0000-\u001f]/g, " ").replace(/^\s+/, "").slice(0, MAX_CELL);
  return /^(?:[=+@]|-(?!\d))/.test(s) ? `'${s}` : s;
}
// Exemple de valeur d'une colonne : numéros (6 chiffres ou plus) masqués, adresses retirées.
function maskSample(v) {
  return safeCell(String(v ?? "").replace(/\+?\d(?:[\s.]?\d){5,}/g, (m) => {
    const d = parsers.localNumber(m) || m.replace(/\D/g, "");
    return d.length >= 8 && /^(?:0[157]|2[157])/.test(d) ? `${d.slice(0, 2)} •• •• •• ${d.slice(-2)}` : m;
  }).replace(/\S+@\S+/g, "•••").slice(0, 60));
}

// ---------- Lecture ----------
// Contrôle de l'archive XLSX (répertoire central ZIP) avant toute décompression.
function zipStats(buf) {
  const min = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= min; i -= 1) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return null;
  const entries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset + cdSize > buf.length || entries === 0xffff) return null;
  let p = cdOffset;
  let total = 0;
  for (let n = 0; n < entries; n += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) return null;
    const size = buf.readUInt32LE(p + 24);
    if (size === 0xffffffff) return null; // ZIP64 : jamais produit pour un relevé de cette taille
    total += size;
    p += 46 + buf.readUInt16LE(p + 28) + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return { entries, total };
}

function decodeText(buf) {
  let b = buf;
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) b = b.subarray(3);
  if ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff)) {
    return b[0] === 0xff ? b.subarray(2).toString("utf16le") : null;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(b);
  } catch {
    return new TextDecoder("windows-1252").decode(b); // export Excel français
  }
}

function detectDelimiter(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, HEADER_SCAN);
  let best = ",";
  let score = -1;
  for (const d of [";", ",", "\t", "|"]) {
    const counts = lines.map((l) => l.split(d).length - 1);
    const s = counts.filter((c) => c > 0).length * 10 + Math.max(0, ...counts);
    if (s > score) { score = s; best = d; }
  }
  return best;
}

// CSV (RFC 4180) : champs entre guillemets, "" pour un guillemet, retours à la ligne dans un champ.
function parseCsv(text, maxRows = MAX_ROWS + HEADER_SCAN + 1) {
  const delimiter = detectDelimiter(text);
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  let tooMany = false;
  const pushRow = () => {
    row.push(cell);
    cell = "";
    if (row.some((c) => c.trim())) {
      if (rows.length >= maxRows) tooMany = true;
      else rows.push(row.slice(0, MAX_COLS).map((c) => c.trim().slice(0, MAX_CELL)));
    }
    row = [];
  };
  for (let i = 0; i < text.length && !tooMany; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === "\"") {
        if (text[i + 1] === "\"") { cell += "\""; i += 1; } else quoted = false;
      } else if (cell.length < 4 * MAX_CELL) cell += ch;
    } else if (ch === "\"" && !cell.trim()) { quoted = true; cell = ""; }
    else if (ch === delimiter) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i += 1; pushRow(); }
    else if (cell.length < 4 * MAX_CELL) cell += ch;
  }
  if (!tooMany && (cell || row.length)) pushRow();
  return { rows, tooMany };
}

// Fichier → { format, rows } ou { error }.
async function readStatement(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) return { error: ERR.invalid };
  if (buf.length >= 4 && buf.readUInt32BE(0) === 0xd0cf11e0) return { error: ERR.xls };
  if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) {
    const zip = zipStats(buf);
    if (!zip) return { error: ERR.invalid };
    if (zip.total > ZIP_MAX_UNCOMPRESSED || zip.entries > ZIP_MAX_ENTRIES) return { error: ERR.zip };
    const r = await runWorker({ kind: "xlsx", buf, maxRows: MAX_ROWS + HEADER_SCAN + 1, maxCols: MAX_COLS, maxCell: MAX_CELL }, XLSX_TIMEOUT_MS, 256);
    if (!r.ok) return { error: r.error === "zip" ? ERR.zip : ERR.invalid };
    if (r.tooMany) return { error: ERR.tooMany };
    return { format: "xlsx", rows: r.rows.map((row) => row.map((c) => String(c ?? ""))), formulas: r.formulas || 0 };
  }
  if (buf.includes(0) && !(buf[0] === 0xff || buf[0] === 0xfe)) return { error: ERR.invalid }; // binaire
  const text = decodeText(buf);
  if (text == null) return { error: ERR.invalid };
  const { rows, tooMany } = parseCsv(text);
  if (tooMany) return { error: ERR.tooMany };
  return { format: "csv", rows, formulas: 0 };
}

// ---------- Colonnes ----------
const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const has = (h, re) => re.test(` ${h} `);
// Clé d'un en-tête (ou null). Ordre : exclusions, date / heure, montant, statut, sens, identifiant, expéditeur.
function classifyHeader(raw) {
  const h = norm(raw);
  if (!h) return null;
  if (has(h, / (frais|fee|fees|commission|solde|balance|tva|taxe|tax) /)) return null;
  if (/^(heure|time|hour|heure de (la )?transaction)$/.test(h)) return "time";
  if (has(h, / (date|horodatage|timestamp|datetime|created|cree le|effectue le|le) /)) return "date";
  if (has(h, / (montant|amount|somme|valeur|value|credit|prix|total) /)) return "amount";
  if (has(h, / (statut|status|etat|state|resultat|result) /)) return "status";
  if (has(h, / (sens|direction|type|nature|operation|categorie|category|mouvement) /)) return "direction";
  if (has(h, / (transaction|reference|ref|id|identifiant|txn|trx|code) /) && !has(h, / (client|compteur|marchand|merchant) id /)) return "ref";
  if (has(h, / (expediteur|emetteur|payeur|acheteur|client|sender|payer|from|de|numero|telephone|tel|msisdn|phone|mobile|nom|name|contrepartie|counterparty|source|beneficiaire) /)) return "sender";
  return null;
}
// Préférence quand plusieurs colonnes ont la même clé (ex. « ID de transaction » plutôt que « ID client »).
function headerScore(key, raw) {
  const h = norm(raw);
  if (key === "ref") return has(h, / transaction /) ? 3 : has(h, / (reference|ref) /) ? 2 : 1;
  if (key === "amount") return has(h, / (montant|amount) /) ? 2 : 1;
  if (key === "sender") return has(h, / (numero|telephone|tel|msisdn|phone|mobile) /) ? 2 : 1;
  if (key === "date") return has(h, / (heure|time) /) ? 2 : 1;
  return 1;
}

// Noms de colonnes uniques (en-tête vide → « Colonne 3 », doublon → « Montant (2) »).
function columnNames(headerCells, width) {
  const seen = new Map();
  const out = [];
  for (let i = 0; i < width; i += 1) {
    // Nom déjà sûr à l'affichage (préfixe ' devant = + - @) : c'est aussi la valeur du mapping.
    let name = safeCell(String(headerCells[i] ?? "").replace(/\s+/g, " ").trim().slice(0, 60)) || `Colonne ${i + 1}`;
    const k = name.toLowerCase();
    const n = (seen.get(k) || 0) + 1;
    seen.set(k, n);
    if (n > 1) name = `${name} (${n})`;
    out.push(name);
  }
  return out;
}

// En-tête : parmi les premières lignes, celle qui reconnaît le plus de colonnes (au moins identifiant + montant).
function detectLayout(rows) {
  let best = null;
  for (let r = 0; r < Math.min(HEADER_SCAN, rows.length); r += 1) {
    const keys = rows[r].map(classifyHeader);
    const found = new Set(keys.filter(Boolean));
    const score = found.size + (found.has("ref") ? 2 : 0) + (found.has("amount") ? 2 : 0);
    if (found.has("ref") && found.has("amount") && (!best || score > best.score)) best = { row: r, score };
  }
  if (!best) return null;
  const header = rows[best.row];
  const width = Math.min(MAX_COLS, Math.max(header.length, ...rows.slice(best.row + 1, best.row + 50).map((x) => x.length)));
  const columns = columnNames(header, width);
  const mapping = Object.fromEntries(KEYS.map((k) => [k, null]));
  const scores = {};
  header.slice(0, width).forEach((cell, i) => {
    const key = classifyHeader(cell);
    if (!key) return;
    const s = headerScore(key, cell);
    if (mapping[key] == null || s > scores[key]) { mapping[key] = columns[i]; scores[key] = s; }
  });
  return { headerRow: best.row, columns, mapping };
}

// Mapping envoyé par l'équipe : noms de colonnes existants ou null ; identifiant, montant et date requis.
// Clé absente : valeur détectée gardée (`fallback`).
function readMapping(input, columns, fallback = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { errors: { mapping: "Correspondance des colonnes invalide" } };
  const errors = {};
  const mapping = {};
  for (const k of KEYS) {
    const v = Object.prototype.hasOwnProperty.call(input, k) ? input[k] : fallback[k] ?? null;
    if (v === null || v === undefined || v === "") mapping[k] = null;
    else if (typeof v !== "string" || !columns.includes(v)) errors[k] = "Colonne inconnue";
    else mapping[k] = v;
  }
  for (const k of ["ref", "amount", "date"]) if (!errors[k] && !mapping[k]) errors[k] = "Colonne obligatoire";
  return Object.keys(errors).length ? { errors } : { mapping };
}

// ---------- Lignes ----------
const IN_WORDS = /\b(entrant|entree|credit|cr|recu|reception|depot|encaissement|paiement marchand|paiement recu|paiement|payment|merchpay|merchant payment|incoming|in|received|collection|vente|sale)\b/;
const OUT_WORDS = /\b(sortant|sortie|debit|dr|retrait|envoi|envoye|transfert sortant|payout|withdrawal|versement|remboursement|refund|reversal|annulation|outgoing|out|sent|frais|fee|achat|purchase|cashout|cash out)\b/;
const OK_WORDS = /\b(effectue|effectuee|reussi|reussie|succes|success|successful|succeeded|complete|completed|termine|terminee|valide|validee|approuve|ok|paye|paid|done)\b/;
const KO_WORDS = /\b(echec|echoue|failed|failure|annule|annulee|cancelled|canceled|rejete|refuse|declined|en attente|pending|expire|expired|en cours|processing|reverse|reversed|rembourse)\b/;

function classifyDirection(v) {
  const t = norm(v);
  if (!t) return null;
  if (OUT_WORDS.test(t)) return "out";
  if (IN_WORDS.test(t)) return "in";
  return null;
}
function classifyStatus(v) {
  const t = norm(v);
  if (!t) return null;
  if (KO_WORDS.test(t)) return "failed";
  if (OK_WORDS.test(t)) return "success";
  return null;
}

// Date / heure d'une cellule : ISO (avec fuseau éventuel), « 01/12/2026 15:30 », « 1 déc. 2026 »,
// numéro de série Excel. { date, hasTime } ou null.
function parseDateCell(v) {
  const s = String(v ?? "").trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return null;
    const midnight = d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0;
    return { date: d, hasTime: !midnight }; // cellule date Excel sans heure → minuit
  }
  if (/^\d{5}(?:\.\d+)?$/.test(s)) { // numéro de série Excel (1900)
    const serial = Number(s);
    if (serial < 30000 || serial > 80000) return null;
    const d = new Date(Math.round((serial - 25569) * 86400000));
    return { date: d, hasTime: serial % 1 !== 0 };
  }
  const found = parsers.findDates(parsers.normalizeText(s));
  return found[0] ? { date: found[0].date, hasTime: found[0].hasTime } : null;
}
function withTimeCell(date, v) {
  const m = /(\d{1,2})\s?[:hH]\s?(\d{2})(?:\s?:\s?(\d{2}))?(?:\s?([aApP])\.?\s?[mM])?/.exec(String(v ?? ""));
  if (!date || !m) return date;
  let h = Number(m[1]);
  if (m[4]) { if (h < 1 || h > 12) return date; h = (h % 12) + (/p/i.test(m[4]) ? 12 : 0); }
  const mi = Number(m[2]);
  const se = m[3] ? Number(m[3]) : 0;
  if (h > 23 || mi > 59 || se > 59) return date;
  const d = new Date(date.date);
  return { date: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, mi, se)), hasTime: true };
}

// Expéditeur : numéro masqué et / ou nom tronqué (+ nom normalisé pour la corroboration).
function readSender(v) {
  const s = String(v ?? "").trim();
  if (!s) return { senderMasked: null, senderName: null };
  const phone = parsers.findPhones(s)[0] || null;
  const name = s.replace(/(?:\+|00)?\s?(?:225[\s.]?)?(?:\d[\s.•xX]*){6,}/g, " ").replace(/[^A-Za-zÀ-ÿ'\s-]/g, " ").replace(/\s+/g, " ").trim();
  const hasName = /[A-Za-zÀ-ÿ]{2}/.test(name);
  const masked = [parsers.maskPhone(phone), hasName ? parsers.maskName(name) : null].filter(Boolean).join(" · ") || null;
  return {
    senderMasked: masked ? safeCell(masked).replace(/^'/, "").slice(0, 60) : null,
    senderName: hasName ? parsers.normalizeName(name).slice(0, 60) || null : null,
  };
}

// Ligne → { ref, operator, amount, receivedAt, hasTime, senderMasked, senderName, status, direction, confidence, ok, reason }.
// ok : ligne importable (paiement ENTRANT réussi, identifiant + montant + date lisibles, opérateur connu).
// successfulIncomingOnly : attestation de l'équipe (relevé sans colonne de statut ou de sens ne
// contenant que des paiements entrants réussis) ; sans elle, ces relevés restent en confiance faible.
function interpretRow(cells, columns, mapping, { operator = null, now = new Date(), successfulIncomingOnly = false } = {}) {
  const at = (key) => (mapping[key] ? cells[columns.indexOf(mapping[key])] ?? "" : "");
  const refRaw = parsers.normalizeRef(String(at("ref")).replace(/^'/, ""));
  const ref = /^[A-Z0-9][A-Z0-9._-]{3,39}$/.test(refRaw) ? refRaw : null;
  const amountRaw = parsers.parseAmountValue(at("amount"));
  let date = parseDateCell(at("date"));
  if (date && !date.hasTime && mapping.time) date = withTimeCell(date, at("time"));
  const sender = mapping.sender ? readSender(at("sender")) : { senderMasked: null, senderName: null };
  const status = mapping.status ? classifyStatus(at("status")) : "success";
  let direction = mapping.direction ? classifyDirection(at("direction")) : null;
  if (amountRaw != null && amountRaw < 0) direction = "out";
  else if (!mapping.direction && amountRaw != null) direction = "in"; // relevé marchand sans colonne de sens
  const op = operator || (ref ? parsers.operatorFromRef(ref) : null);
  const amount = amountRaw == null ? null : Math.abs(amountRaw);
  let reason = null;
  if (!ref) reason = "ref_invalid";
  else if (!amount) reason = "amount_invalid";
  else if (!date) reason = "date_invalid";
  else if (date.date.getTime() > now.getTime() + 10 * 60 * 1000 || date.date.getTime() < now.getTime() - 400 * 86400000) reason = "date_out_of_range";
  else if (status === "failed") reason = "not_successful";
  else if (status == null) reason = "status_unknown";
  else if (direction === "out") reason = "outgoing";
  else if (direction == null) reason = "direction_unknown";
  else if (!op) reason = "operator_unknown";
  const sure = (mapping.status && mapping.direction) || successfulIncomingOnly;
  const confidence = !reason && sure && parsers.refFormatOk(op, ref, { labeled: true }) && date.hasTime ? "high" : "low";
  return {
    ref, operator: op, amount, receivedAt: date ? date.date : null, hasTime: !!date?.hasTime,
    senderMasked: sender.senderMasked, senderName: sender.senderName,
    status: status || "unknown", direction: direction || "unknown", confidence, ok: !reason, reason,
  };
}

const REASON_LABELS = {
  ref_invalid: "Identifiant de transaction absent ou invalide",
  amount_invalid: "Montant absent ou invalide",
  date_invalid: "Date absente ou illisible",
  date_out_of_range: "Date dans le futur ou trop ancienne",
  not_successful: "Transaction non réussie (échec, annulée, en attente)",
  status_unknown: "Statut non reconnu",
  outgoing: "Paiement sortant (retrait, transfert, remboursement)",
  direction_unknown: "Sens non reconnu (entrant / sortant)",
  operator_unknown: "Opérateur inconnu : choisissez-le",
};

// Lignes au statut ou au sens non reconnu : au-delà de 20 %, l'import est refusé (colonnes à revoir).
const UNRECOGNIZED_MAX = 0.2;
function unrecognizedOf(all) {
  const n = all.filter((x) => x.row.reason === "status_unknown" || x.row.reason === "direction_unknown").length;
  return { unrecognized: n, importBlocked: all.length > 0 && n / all.length > UNRECOGNIZED_MAX };
}
const UNRECOGNIZED_MESSAGE = (n, total) => `Statut ou sens non reconnu sur ${n} ligne(s) sur ${total} (plus de 20 %) : vérifiez les colonnes « Statut » et « Type / Sens » avant d'importer.`;

// Forme de l'aperçu (affichage sûr, sans donnée brute de tiers).
const previewRow = (r, line) => ({
  line, ref: r.ref, amount: r.amount, date: r.receivedAt ? r.receivedAt.toISOString() : null, hasTime: r.hasTime,
  sender: r.senderMasked, status: r.status, direction: r.direction, operator: r.operator, confidence: r.confidence,
  ok: r.ok, reason: r.reason, reasonLabel: r.reason ? REASON_LABELS[r.reason] : null,
});

// Lignes de données (après l'en-tête) interprétées. firstLine : numéro de ligne (1) de la 1re donnée.
function interpretAll(rows, layout, mapping, opts) {
  const data = rows.slice(layout.headerRow + 1);
  return data.map((cells, i) => ({ line: layout.headerRow + 2 + i, row: interpretRow(cells, layout.columns, mapping, opts) }));
}

// Exemple (masqué) de valeur pour chaque colonne, dans l'ordre de `columns`.
function columnSamples(rows, layout) {
  const data = rows.slice(layout.headerRow + 1, layout.headerRow + 30);
  return layout.columns.map((name, i) => maskSample((data.find((r) => String(r[i] ?? "").trim()) || [])[i] ?? ""));
}

module.exports = {
  readStatement, parseCsv, detectLayout, classifyHeader, readMapping, interpretRow, interpretAll, previewRow, columnSamples,
  parseDateCell, classifyDirection, classifyStatus, safeCell, maskSample, zipStats, sha256,
  unrecognizedOf, UNRECOGNIZED_MESSAGE, KEYS, MAX_ROWS, REASON_LABELS, ERR,
};
