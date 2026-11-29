// Fil d'exécution séparé (worker_threads) : décodage et recherche de QR d'une photo, pour ne
// jamais bloquer la boucle d'événements du serveur. Lancé par services/photoScan.js.
const { parentPort, workerData } = require("worker_threads");
const { prepare } = require("./photoImage");

try {
  const { qr, png } = prepare(Buffer.from(workerData.buf));
  parentPort.postMessage({ ok: true, qr, png });
} catch (err) {
  parentPort.postMessage({ ok: false, error: String(err?.message || err) });
}
