// Contrôle des photos de profil : coordonnées écrites dans l'image (numéro, email, @compte, lien)
// et codes QR. Tout se passe EN LOCAL : lecture du texte par tesseract.js avec les données de langue
// embarquées (@tesseract.js-data/eng, aucun appel réseau ni CDN), codes QR par jsQR.
// Les photos ne sortent jamais du serveur.
//
// Étapes :
//   1. dimensions lues dans l'en-tête (avant décodage) : trop grande → « too_large » ;
//   2. décodage, QR et réduction dans un fil séparé (worker_threads) : la boucle d'événements
//      n'est jamais bloquée ; illisible → « unreadable » ;
//   3. lecture du texte sur l'image réduite, par un worker tesseract unique et une file d'attente
//      (un travail à la fois) ; un délai dépassé n'arrête que l'attente de CETTE photo
//      (« ocr_failed ») ; le worker n'est recréé que s'il reste bloqué, quand rien d'autre ne tourne.
// Au plus MAX_CONCURRENT contrôles en même temps : au-delà, « busy » (l'app réessaie).
const path = require("path");
const { Worker } = require("worker_threads");
const { readDimensions } = require("./photoImage");
const { normalize } = require("../validators/contact");

const TIMEOUT_MS = Number(process.env.PHOTO_SCAN_TIMEOUT_MS) || 10000;
const DECODE_TIMEOUT_MS = 5000;
const OCR_HARD_LIMIT_MS = 60000; // au-delà, le worker est considéré bloqué et recréé
const MAX_PIXELS = 2048 * 2048;
const MAX_SIDE = 4096;
const MAX_CONCURRENT = 2;
const LANG_DIR = path.join(path.dirname(require.resolve("@tesseract.js-data/eng/package.json")), "4.0.0_best_int");

// ---------- Lecture du texte : un seul worker tesseract, une file d'attente ----------
let workerPromise = null;
let queue = Promise.resolve();

function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      const { createWorker, OEM } = require("tesseract.js");
      return createWorker("eng", OEM.LSTM_ONLY, {
        langPath: LANG_DIR, // fichier local : jamais de téléchargement
        gzip: true,
        cacheMethod: "none", // rien n'est écrit sur le disque
        errorHandler: (err) => console.error("lecture photo", err?.message || err),
      });
    })();
    workerPromise.catch(() => { workerPromise = null; });
  }
  return workerPromise;
}

async function terminateWorker() {
  const p = workerPromise;
  workerPromise = null;
  if (!p) return;
  try { await (await p).terminate(); } catch { /* déjà arrêté */ }
}

function withTimeout(promise, ms, label = "délai dépassé") {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(label), { timeout: true })), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// Un travail de lecture à la fois. Exécuté dans la file : personne d'autre n'utilise le worker,
// on peut donc le recréer sans risque s'il reste bloqué.
function recognize(png) {
  const job = queue.then(async () => {
    const worker = await withTimeout(getWorker(), OCR_HARD_LIMIT_MS);
    try {
      const { data } = await withTimeout(worker.recognize(png), OCR_HARD_LIMIT_MS);
      return data?.text || "";
    } catch (err) {
      if (err.timeout) await terminateWorker();
      throw err;
    }
  });
  queue = job.catch(() => {});
  return job;
}

async function shutdown() {
  await queue;
  await terminateWorker();
}

// Préchargement (au démarrage du serveur) : la première photo n'attend pas le chargement.
const warmUp = () => getWorker().catch((err) => console.error("préchargement lecture photo", err?.message || err));

// ---------- Décodage et QR dans un fil séparé ----------
function prepareInThread(buf) {
  return new Promise((resolve) => {
    const worker = new Worker(path.join(__dirname, "photoWorker.js"), {
      workerData: { buf },
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    let done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); worker.terminate().catch(() => {}); resolve(r); } };
    const timer = setTimeout(() => finish({ ok: false, timeout: true, error: "décodage trop long" }), DECODE_TIMEOUT_MS);
    worker.once("message", (m) => finish(m.ok ? { ok: true, qr: m.qr, png: m.png ? Buffer.from(m.png) : null } : { ok: false, error: m.error }));
    worker.once("error", (err) => finish({ ok: false, error: err.message }));
    worker.once("exit", (code) => finish({ ok: false, error: `fil arrêté (${code})` }));
  });
}

// ---------- Coordonnées dans le texte lu ----------
// Plus strict que le filtre du chat : le texte lu dans une photo est bruité (visages, tissus),
// on ne retient que des formes nettes (pas de mots-clés courts comme « wa » ou « ig »).
function detectText(raw) {
  const reasons = [];
  const t = normalize(raw);
  // Lettres lues à la place de chiffres dans une suite de chiffres : o → 0, i / l / | → 1, s → 5, b → 8.
  const v = t.replace(/[0-9oilsb|]*\d[0-9oilsb|]*/g, (tok) => tok.replace(/o/g, "0").replace(/[il|]/g, "1").replace(/s/g, "5").replace(/b/g, "8"));
  for (const m of v.match(/\+?\d(?:[\s.\-_/()]{0,3}\d)+/g) || []) {
    const digits = m.replace(/\D/g, "");
    if (digits.length >= 8 && !/^\d{1,2}[/.-]\d{1,2}[/.-](?:19|20)\d{2}$/.test(m.trim())) { reasons.push("phone"); break; }
  }
  if (/[a-z0-9._-]+\s?@\s?[a-z0-9-]+\s?\.\s?[a-z]{2,}/.test(t) || /\b(?:gmail|yahoo|hotmail|outlook|icloud)\b/.test(t)) reasons.push("email");
  if (/(?:^|\s)@[a-z0-9_.]{3,}/.test(t)) reasons.push("handle");
  if (/(?:https?:\/\/|www\.)|\b[a-z0-9-]{2,}\.(?:com|ci|net|org|fr|me|io)\b|\bwa\.me\b|\bt\.me\b|\blinktr\.?ee\b/.test(t)) reasons.push("link");
  if (/\b(?:whats\s?app|facebook|instagram|telegram|tik\s?tok|snapchat|messenger)\b/.test(t)) reasons.push("social");
  return reasons;
}

// ---------- Analyse ----------
// { result: "clean" } | { result: "contact", reasons } | { result: "too_large", width, height }
// | { result: "unreadable", error } | { result: "busy" } | { result: "ocr_failed", error }
let active = 0;
async function scan(buf) {
  const dims = readDimensions(buf);
  if (!dims || !dims.width || !dims.height) return { result: "unreadable", error: "en-tête illisible" };
  if (dims.width * dims.height > MAX_PIXELS || dims.width > MAX_SIDE || dims.height > MAX_SIDE) {
    return { result: "too_large", width: dims.width, height: dims.height };
  }
  if (active >= MAX_CONCURRENT) return { result: "busy" };
  active += 1;
  try {
    const started = Date.now();
    const prep = await prepareInThread(buf);
    if (!prep.ok) return prep.timeout ? { result: "ocr_failed", error: prep.error } : { result: "unreadable", error: prep.error };
    if (prep.qr) return { result: "contact", reasons: ["qr"] };
    let text;
    try {
      text = await withTimeout(recognize(prep.png), Math.max(1000, TIMEOUT_MS - (Date.now() - started)));
    } catch (err) {
      return { result: "ocr_failed", error: err.message };
    }
    const reasons = detectText(text);
    return reasons.length ? { result: "contact", reasons } : { result: "clean" };
  } finally {
    active -= 1;
  }
}

// recognize / withTimeout : réutilisés pour les captures de paiement (services/paymentOcr.js),
// même worker tesseract local et même file d'attente.
module.exports = { scan, detectText, shutdown, warmUp, recognize, withTimeout, TIMEOUT_MS, MAX_CONCURRENT, MAX_PIXELS };
