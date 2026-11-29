// Contrôle des photos de profil : coordonnées écrites dans l'image (numéro, email, @compte, lien)
// et codes QR. Tout se passe EN LOCAL : lecture du texte par tesseract.js avec les données de langue
// embarquées (@tesseract.js-data/eng, aucun appel réseau ni CDN), codes QR par jsQR.
// Les photos ne sortent jamais du serveur.
// Délai maximal ~10 s ; en cas d'échec technique, l'appelant accepte la photo et prévient l'équipe.
const path = require("path");
const jpeg = require("jpeg-js");
const { PNG } = require("pngjs");
const jsQR = require("jsqr");
const { normalize } = require("../validators/contact");

const TIMEOUT_MS = Number(process.env.PHOTO_SCAN_TIMEOUT_MS) || 10000;
const QR_MAX_SIDE = 1200;
const LANG_DIR = path.join(path.dirname(require.resolve("@tesseract.js-data/eng/package.json")), "4.0.0_best_int");

// ---------- Lecture du texte : un seul worker, réutilisé ----------
let workerPromise = null;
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

async function shutdown() {
  const p = workerPromise;
  workerPromise = null;
  if (!p) return;
  try { await (await p).terminate(); } catch { /* déjà arrêté */ }
}

// Préchargement (au démarrage du serveur) : la première photo n'attend pas le chargement.
const warmUp = () => getWorker().catch((err) => console.error("préchargement lecture photo", err?.message || err));

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("délai dépassé")), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// ---------- Décodage (JPEG / PNG, JavaScript pur) ----------
function decode(buf) {
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    const img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 40, maxMemoryUsageInMB: 256 });
    return { width: img.width, height: img.height, data: img.data };
  }
  const png = PNG.sync.read(buf);
  return { width: png.width, height: png.height, data: png.data };
}

// Réduction (plus proche voisin) pour la recherche de QR sur les grandes images.
function shrink(img, maxSide) {
  const f = Math.ceil(Math.max(img.width, img.height) / maxSide);
  if (f <= 1) return img;
  const width = Math.floor(img.width / f);
  const height = Math.floor(img.height / f);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const s = ((y * f) * img.width + x * f) * 4;
    const d = (y * width + x) * 4;
    data[d] = img.data[s]; data[d + 1] = img.data[s + 1]; data[d + 2] = img.data[s + 2]; data[d + 3] = 255;
  }
  return { width, height, data };
}

function findQr(img) {
  const small = shrink(img, QR_MAX_SIDE);
  const data = small.data instanceof Uint8ClampedArray ? small.data : new Uint8ClampedArray(small.data.buffer, small.data.byteOffset, small.data.length);
  return !!jsQR(data, small.width, small.height, { inversionAttempts: "attemptBoth" });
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
  if (/(?:https?:\/\/|www\.)|\b[a-z0-9-]{2,}\.(?:com|ci|net|org|fr|me|io)\b|\bwa\.me\b|\bt\.me\b/.test(t)) reasons.push("link");
  if (/\b(?:whats\s?app|facebook|instagram|telegram|tik\s?tok|snapchat|messenger)\b/.test(t)) reasons.push("social");
  return reasons;
}

// Analyse d'une image (Buffer JPEG / PNG).
// { ok: true, found: false } | { ok: true, found: true, reasons } | { ok: false, error }
async function scan(buf) {
  let img;
  try {
    img = decode(buf);
  } catch (err) {
    return { ok: false, error: `décodage : ${err.message}` };
  }
  try {
    if (findQr(img)) return { ok: true, found: true, reasons: ["qr"] };
  } catch (err) {
    console.error("recherche de QR", err.message);
  }
  try {
    const started = Date.now();
    const worker = await withTimeout(getWorker(), TIMEOUT_MS);
    const { data } = await withTimeout(worker.recognize(buf), Math.max(1000, TIMEOUT_MS - (Date.now() - started)));
    const reasons = detectText(data?.text || "");
    return reasons.length ? { ok: true, found: true, reasons } : { ok: true, found: false };
  } catch (err) {
    // Worker bloqué ou en panne : on le recrée à la prochaine photo.
    shutdown();
    return { ok: false, error: err.message };
  }
}

module.exports = { scan, detectText, decode, findQr, shutdown, warmUp, TIMEOUT_MS };
