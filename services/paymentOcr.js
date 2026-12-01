// Captures de paiement Mobile Money (preuve de la famille, reçu chargé par l'équipe ISD) :
// contrôle du type réel (octets magiques), taille et nombre de pixels lus dans l'en-tête AVANT tout
// décodage, PNG entrelacé refusé, décodage borné et ré-encodage dans un fil séparé (EXIF retiré),
// puis lecture du texte par l'OCR LOCAL existant (tesseract.js hors ligne, services/photoScan.js).
// Aucun service externe. Ces captures ne passent PAS par l'anti-fraude des photos de profil.
// WebP refusé : aucun décodeur sans dépendance supplémentaire (impossible à ré-encoder / normaliser).
// Reçu PDF (application/pdf, octets « %PDF- », 8 Mo, 5 pages au plus, non chiffré) : seule sa couche
// texte est lue (pdfjs-dist, dans le même fil borné) ; un PDF scanné, sans texte, n'est pas lu par l'OCR
// (« envoyez une capture d'écran »). Le PDF est conservé tel quel, chiffré comme les images.
//
// Le texte lu est rendu à l'appelant, qui n'en garde que les champs extraits (jamais stocké ni journalisé).
const path = require("path");
const crypto = require("crypto");
const { Worker } = require("worker_threads");
const { readDimensions, pngInterlaced } = require("./photoImage");
const { sniff } = require("./identity");
const photoScan = require("./photoScan");

const MAX_BYTES = 8 * 1024 * 1024;
const MIN_BYTES = 512;
const MAX_PIXELS = 12 * 1000 * 1000; // capture d'écran longue comprise (1080 × 10 000)
const MAX_SIDE = 12000;
const DECODE_TIMEOUT_MS = 8000;
const OCR_TIMEOUT_MS = Number(process.env.PAYMENT_OCR_TIMEOUT_MS) || 15000;
const MAX_CONCURRENT = 2;
const MIME = { jpeg: "image/jpeg", png: "image/png" };
const NOT_AN_IMAGE = "Le fichier envoyé n'est pas une image valide.";
const JPG_OR_PNG = "Envoyez une capture en JPG ou PNG.";
const PDF_MIME = "application/pdf";
const PDF_MAX_PAGES = 5;
const PDF_MAX_CHARS = 20000;
const PDF_TIMEOUT_MS = Number(process.env.PAYMENT_PDF_TIMEOUT_MS) || 5000;
const PDF_ERRORS = {
  encrypted: "PDF protégé par un mot de passe : envoyez une capture d'écran.",
  too_many_pages: `PDF trop long (${PDF_MAX_PAGES} pages au maximum) : envoyez seulement le reçu.`,
  invalid: "PDF illisible : envoyez une capture d'écran.",
};
const PDF_NO_TEXT = "PDF sans texte lisible : envoyez une capture d'écran";
const isPdf = (buf) => Buffer.isBuffer(buf) && buf.length >= 5 && buf.toString("latin1", 0, 5) === "%PDF-";
// Empreinte du texte d'un PDF (espaces et casse normalisés) : même reçu ré-exporté = même empreinte.
const textFingerprint = (text) => {
  const t = String(text || "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  return t.replace(/\s/g, "").length >= 10 ? sha256(Buffer.from(`pdf-text:${t}`, "utf8")) : null;
};

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

// { type, mime } ou { error } (message pour l'utilisateur).
function inspect(buf) {
  if (isPdf(buf)) {
    if (buf.length > MAX_BYTES) return { error: "PDF trop lourd (8 Mo maximum)." };
    if (buf.length < 64) return { error: PDF_ERRORS.invalid };
    // Chiffrement déclaré (dictionnaire /Encrypt du trailer) : refusé avant toute lecture.
    // Noms PDF échappés (« /Encr#79pt ») décodés avant le contrôle ; pdfjs vérifie aussi (worker).
    const raw = buf.toString("latin1").replace(/#([0-9A-Fa-f]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
    if (/\/Encrypt\b/.test(raw)) return { error: PDF_ERRORS.encrypted };
    return { type: "pdf", mime: PDF_MIME };
  }
  if (!Buffer.isBuffer(buf) || buf.length < MIN_BYTES) return { error: NOT_AN_IMAGE };
  if (buf.length > MAX_BYTES) return { error: "Image trop lourde (8 Mo maximum)." };
  const type = sniff(buf);
  if (type === "webp") return { error: JPG_OR_PNG };
  if (!type) return { error: `Format non pris en charge. ${JPG_OR_PNG} (ou le reçu en PDF)` };
  const dims = readDimensions(buf);
  if (!dims || !dims.width || !dims.height) return { error: NOT_AN_IMAGE };
  if (dims.width * dims.height > MAX_PIXELS || dims.width > MAX_SIDE || dims.height > MAX_SIDE) {
    return { error: "Image trop grande : envoyez une capture d'écran ordinaire." };
  }
  // PNG entrelacé : décompression non bornée dans pngjs (« bombe »), jamais produit par une capture d'écran.
  if (type === "png" && pngInterlaced(buf)) return { error: `Image non prise en charge (PNG entrelacé). ${JPG_OR_PNG}` };
  return { type, mime: MIME[type] };
}

// Fil borné (mémoire, durée) : renvoie le message du fil, ou { ok: false, error } (délai, plantage).
function runWorker(workerData, timeoutMs, maxOldGenerationSizeMb = 384) {
  return new Promise((resolve) => {
    const worker = new Worker(path.join(__dirname, "paymentWorker.js"), {
      workerData, resourceLimits: { maxOldGenerationSizeMb, maxYoungGenerationSizeMb: 64, stackSizeMb: 4 },
    });
    let done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); worker.terminate().catch(() => {}); resolve(r); } };
    const timer = setTimeout(() => finish({ ok: false, error: "timeout" }), timeoutMs);
    worker.once("message", (m) => finish(m && typeof m === "object" ? m : { ok: false, error: "invalid" }));
    worker.once("error", (err) => finish({ ok: false, error: String(err?.message || "error") }));
    worker.once("exit", (code) => finish({ ok: false, error: `exit ${code}` }));
  });
}

async function prepareInThread(buf) {
  const m = await runWorker({ buf, maxPixels: MAX_PIXELS }, DECODE_TIMEOUT_MS);
  return m.ok ? { ok: true, stored: Buffer.from(m.stored), png: Buffer.from(m.png) } : { ok: false, error: m.error };
}

// Couche texte d'un PDF : { ok, text, pages } ou { ok: false, error: encrypted|too_many_pages|invalid|timeout… }.
function pdfTextInThread(buf) {
  return runWorker({ kind: "pdf", buf, maxPages: PDF_MAX_PAGES, maxChars: PDF_MAX_CHARS }, PDF_TIMEOUT_MS, 256);
}

// Lecture du texte (remplacée dans les tests : texte synthétique → parseurs). Renvoie la tâche
// elle-même, sans délai : analyze() n'attend qu'OCR_TIMEOUT_MS mais compte la tâche comme active
// jusqu'à sa vraie fin (le worker tesseract continue après un délai dépassé).
function recognizeText(png) {
  return photoScan.recognize(png);
}

// Analyse d'une capture : { error } (refusée), { busy: true }, ou
// { stored: { buf, mime }, sha256, normSha256, size, ocr: { status: "done"|"failed", text } }.
// sha256 : fichier reçu ; normSha256 : image ré-encodée normalisée (renvoi ré-enregistré / sans EXIF).
// Deux files séparées : familles (MAX_CONCURRENT places) et équipe (1 place réservée) — un afflux
// de captures de familles ne bloque jamais le chargement des reçus par l'équipe.
const POOLS = { family: { max: MAX_CONCURRENT, active: 0 }, team: { max: 1, active: 0 } };
const poolOf = (name) => POOLS[name] || POOLS.family;
async function analyze(buf, { pool: poolName = "family" } = {}) {
  const info = inspect(buf);
  if (info.error) return { error: info.error };
  const pool = poolOf(poolName);
  if (pool.active >= pool.max) return { busy: true };
  pool.active += 1;
  if (info.type === "pdf") {
    try {
      return await analyzePdf(buf);
    } finally {
      pool.active -= 1;
    }
  }
  let handedOver = false; // la lecture en cours libère elle-même sa place
  const release = () => { pool.active -= 1; };
  try {
    const prep = await prepareInThread(buf);
    if (!prep.ok) return { error: "Image illisible : envoyez une autre capture." };
    let text = "";
    let status = "done";
    const job = Promise.resolve().then(() => module.exports.recognizeText(prep.png));
    handedOver = true;
    job.catch(() => {}).finally(release);
    try {
      text = String((await photoScan.withTimeout(job, OCR_TIMEOUT_MS)) || "");
    } catch (err) {
      status = "failed";
      console.error("lecture capture de paiement :", err?.timeout ? "délai dépassé" : "échec");
    }
    return {
      kind: "image", sha256: sha256(buf), normSha256: sha256(prep.stored), size: buf.length,
      stored: { buf: prep.stored, mime: "image/jpeg" }, ocr: { status, text },
    };
  } finally {
    if (!handedOver) release();
  }
}

// Reçu PDF : texte extrait (pas d'OCR) ; PDF conservé tel quel (chiffré par l'appelant).
async function analyzePdf(buf) {
  const r = await pdfTextInThread(buf);
  if (!r.ok) return { error: PDF_ERRORS[r.error] || PDF_ERRORS.invalid };
  const text = String(r.text || "");
  const readable = text.replace(/\s/g, "").length >= 10;
  return {
    kind: "pdf", sha256: sha256(buf), normSha256: readable ? textFingerprint(text) : null, size: buf.length, pages: r.pages,
    stored: { buf, mime: PDF_MIME },
    ocr: readable ? { status: "done", text } : { status: "failed", text: "", message: PDF_NO_TEXT },
  };
}

// Affichage d'un PDF conservé : texte extrait à la volée (jamais stocké). { kind, text: [lignes], pages }
// ou { busy: true }. Même file que l'appelant (famille ou équipe).
async function pdfView(buf, { pool: poolName = "family" } = {}) {
  const pool = poolOf(poolName);
  if (pool.active >= pool.max) return { busy: true };
  pool.active += 1;
  try {
    const r = await pdfTextInThread(buf);
    return { kind: "pdf", text: r.ok ? String(r.text || "").split("\n").filter((l) => l.trim()) : [], pages: r.ok ? r.pages : null };
  } finally {
    pool.active -= 1;
  }
}

module.exports = { analyze, pdfView, inspect, runWorker, textFingerprint, isPdf, PDF_MIME, PDF_MAX_PAGES, PDF_NO_TEXT, PDF_ERRORS, recognizeText, sha256, activeCount: (name) => (name ? poolOf(name).active : POOLS.family.active + POOLS.team.active), MAX_BYTES, MAX_PIXELS, OCR_TIMEOUT_MS, JPG_OR_PNG };
