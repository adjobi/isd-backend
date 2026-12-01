// Captures de paiement Mobile Money (preuve de la famille, reçu chargé par l'équipe ISD) :
// contrôle du type réel (octets magiques), taille et nombre de pixels lus dans l'en-tête AVANT tout
// décodage, PNG entrelacé refusé, décodage borné et ré-encodage dans un fil séparé (EXIF retiré),
// puis lecture du texte par l'OCR LOCAL existant (tesseract.js hors ligne, services/photoScan.js).
// Aucun service externe. Ces captures ne passent PAS par l'anti-fraude des photos de profil.
// WebP refusé : aucun décodeur sans dépendance supplémentaire (impossible à ré-encoder / normaliser).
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

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

// { type, mime } ou { error } (message pour l'utilisateur).
function inspect(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < MIN_BYTES) return { error: NOT_AN_IMAGE };
  if (buf.length > MAX_BYTES) return { error: "Image trop lourde (8 Mo maximum)." };
  const type = sniff(buf);
  if (type === "webp") return { error: JPG_OR_PNG };
  if (!type) return { error: `Format non pris en charge. ${JPG_OR_PNG}` };
  const dims = readDimensions(buf);
  if (!dims || !dims.width || !dims.height) return { error: NOT_AN_IMAGE };
  if (dims.width * dims.height > MAX_PIXELS || dims.width > MAX_SIDE || dims.height > MAX_SIDE) {
    return { error: "Image trop grande : envoyez une capture d'écran ordinaire." };
  }
  // PNG entrelacé : décompression non bornée dans pngjs (« bombe »), jamais produit par une capture d'écran.
  if (type === "png" && pngInterlaced(buf)) return { error: `Image non prise en charge (PNG entrelacé). ${JPG_OR_PNG}` };
  return { type, mime: MIME[type] };
}

function prepareInThread(buf) {
  return new Promise((resolve) => {
    const worker = new Worker(path.join(__dirname, "paymentWorker.js"), {
      workerData: { buf, maxPixels: MAX_PIXELS },
      resourceLimits: { maxOldGenerationSizeMb: 384 },
    });
    let done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); worker.terminate().catch(() => {}); resolve(r); } };
    const timer = setTimeout(() => finish({ ok: false, error: "décodage trop long" }), DECODE_TIMEOUT_MS);
    worker.once("message", (m) => finish(m.ok ? { ok: true, stored: Buffer.from(m.stored), png: Buffer.from(m.png) } : { ok: false, error: m.error }));
    worker.once("error", (err) => finish({ ok: false, error: err.message }));
    worker.once("exit", (code) => finish({ ok: false, error: `fil arrêté (${code})` }));
  });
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
let active = 0;
async function analyze(buf) {
  const info = inspect(buf);
  if (info.error) return { error: info.error };
  if (active >= MAX_CONCURRENT) return { busy: true };
  active += 1;
  let handedOver = false; // la lecture en cours libère elle-même sa place
  const release = () => { active -= 1; };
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
      sha256: sha256(buf), normSha256: sha256(prep.stored), size: buf.length,
      stored: { buf: prep.stored, mime: "image/jpeg" }, ocr: { status, text },
    };
  } finally {
    if (!handedOver) release();
  }
}

module.exports = { analyze, inspect, recognizeText, sha256, activeCount: () => active, MAX_BYTES, MAX_PIXELS, OCR_TIMEOUT_MS, JPG_OR_PNG };
