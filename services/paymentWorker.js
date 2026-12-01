// Fil d'exécution séparé (worker_threads) : décodage borné d'une capture de paiement, réduction,
// ré-encodage JPEG (EXIF et autres métadonnées retirés) et image PNG pour la lecture du texte.
// Lancé par services/paymentOcr.js ; la boucle d'événements du serveur n'est jamais bloquée.
const { parentPort, workerData } = require("worker_threads");
const jpeg = require("jpeg-js");
const { decode, encodePng } = require("./photoImage");

const TARGET_PIXELS = 4 * 1000 * 1000; // image conservée et lue : ~4 Mpx au plus

// Réduction par moyenne de blocs (facteur entier) et composition sur fond blanc (transparence).
function reduce(img) {
  const f = Math.max(1, Math.ceil(Math.sqrt((img.width * img.height) / TARGET_PIXELS)));
  const width = Math.max(1, Math.floor(img.width / f));
  const height = Math.max(1, Math.floor(img.height / f));
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    let r = 0; let g = 0; let b = 0;
    for (let dy = 0; dy < f; dy += 1) for (let dx = 0; dx < f; dx += 1) {
      const s = ((y * f + dy) * img.width + (x * f + dx)) * 4;
      const a = img.data[s + 3] / 255;
      r += img.data[s] * a + 255 * (1 - a);
      g += img.data[s + 1] * a + 255 * (1 - a);
      b += img.data[s + 2] * a + 255 * (1 - a);
    }
    const n = f * f;
    const d = (y * width + x) * 4;
    data[d] = r / n; data[d + 1] = g / n; data[d + 2] = b / n; data[d + 3] = 255;
  }
  return { width, height, data };
}

try {
  const img = reduce(decode(Buffer.from(workerData.buf), { maxPixels: workerData.maxPixels }));
  const stored = jpeg.encode(img, 85).data;
  const png = encodePng(img);
  parentPort.postMessage({ ok: true, stored, png });
} catch (err) {
  parentPort.postMessage({ ok: false, error: String(err?.message || err) });
}
