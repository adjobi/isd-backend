// Fil d'exécution séparé (worker_threads), borné en mémoire et en durée par l'appelant
// (services/paymentOcr.js, services/statementImport.js) : la boucle d'événements du serveur n'est
// jamais bloquée et un fichier piégé ne peut pas faire tomber le serveur.
//   kind "image" (défaut) : décodage borné d'une capture, réduction, ré-encodage JPEG (EXIF et autres
//                           métadonnées retirés) et image PNG pour la lecture du texte ;
//   kind "pdf"            : couche texte d'un reçu PDF (pdfjs-dist, build legacy Node) — aucun rendu,
//                           aucun canvas, aucun eval, aucune police chargée, aucun script exécuté ;
//   kind "xlsx"           : cellules (valeurs seulement, formules ignorées) de la 1re feuille d'un relevé.
const path = require("path");
const { pathToFileURL } = require("url");
const { parentPort, workerData } = require("worker_threads");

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

function prepareImage() {
  const jpeg = require("jpeg-js");
  const { decode, encodePng } = require("./photoImage");
  const img = reduce(decode(Buffer.from(workerData.buf), { maxPixels: workerData.maxPixels }));
  const stored = jpeg.encode(img, 85).data;
  const png = encodePng(img);
  return { ok: true, stored, png };
}

// ---------- PDF : couche texte seulement ----------
// Lignes reconstituées d'après la position des fragments (même hauteur → même ligne, de gauche à
// droite) : « Expéditeur » et sa valeur, placés en colonnes, se retrouvent sur la même ligne.
function linesOf(items) {
  const lines = [];
  for (const it of items) {
    const str = typeof it.str === "string" ? it.str : "";
    if (!str.trim() || !Array.isArray(it.transform)) continue;
    const x = Number(it.transform[4]) || 0;
    const y = Number(it.transform[5]) || 0;
    const h = Math.abs(Number(it.height) || Number(it.transform[3]) || 10);
    let line = lines.find((l) => Math.abs(l.y - y) <= Math.max(2, 0.6 * Math.max(h, l.h)));
    if (!line) { line = { y, h, parts: [] }; lines.push(line); }
    line.parts.push({ x, str });
  }
  lines.sort((a, b) => b.y - a.y);
  return lines.map((l) => l.parts.sort((a, b) => a.x - b.x).map((p) => p.str.trim()).join(" ").replace(/\s+/g, " ").trim());
}

async function pdfText() {
  // Avertissements de pdfjs (canvas absent : inutile pour le texte) : jamais dans les journaux du serveur.
  console.log = () => {};
  console.warn = () => {};
  const base = path.dirname(require.resolve("pdfjs-dist/package.json"));
  const pdfjs = await import(pathToFileURL(path.join(base, "legacy/build/pdf.mjs")).href);
  // « Faux » worker pdfjs dans CE fil (fichier local, jamais de téléchargement).
  pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(path.join(base, "legacy/build/pdf.worker.mjs")).href;
  const { maxPages, maxChars } = workerData;
  let doc;
  let task;
  try {
    task = pdfjs.getDocument({
      data: new Uint8Array(workerData.buf),
      isEvalSupported: false, // aucune fonction compilée depuis le PDF
      disableFontFace: true, useSystemFonts: false, enableXfa: false, enableScripting: false,
      disableAutoFetch: true, disableStream: true, disableRange: true, useWorkerFetch: false,
      isOffscreenCanvasSupported: false, isImageDecoderSupported: false,
      cMapUrl: `${path.join(base, "cmaps")}${path.sep}`, cMapPacked: true,
      standardFontDataUrl: `${path.join(base, "standard_fonts")}${path.sep}`,
      password: "", verbosity: 0, stopAtErrors: false,
    });
    doc = await task.promise;
  } catch (err) {
    return { ok: false, error: err?.name === "PasswordException" ? "encrypted" : "invalid" };
  }
  // Chiffrement signalé par pdfjs (même si le nom /Encrypt était déguisé) : refusé.
  const meta = await doc.getMetadata().catch(() => null);
  if (meta?.info?.EncryptFilterName) return { ok: false, error: "encrypted" };
  if (!doc.numPages || doc.numPages > maxPages) return { ok: false, error: "too_many_pages", pages: doc.numPages };
  const out = [];
  let length = 0;
  for (let i = 1; i <= doc.numPages && length < maxChars; i += 1) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent({ includeMarkedContent: false });
    for (const line of linesOf(content.items || [])) {
      out.push(line);
      length += line.length + 1;
      if (length >= maxChars) break;
    }
    page.cleanup();
  }
  await Promise.resolve(task.destroy()).catch(() => {});
  return { ok: true, text: out.join("\n").slice(0, maxChars), pages: doc.numPages };
}

// ---------- XLSX : valeurs des cellules de la première feuille ----------
const isFormula = (v) => !!v && typeof v === "object" && ("formula" in v || "sharedFormula" in v);
function cellText(value) {
  if (value == null) return "";
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "string") return value;
  if (typeof value === "object") {
    if (isFormula(value)) return ""; // formule : ni évaluée ni reprise
    if (Array.isArray(value.richText)) return value.richText.map((r) => r?.text || "").join("");
    if (typeof value.text === "string") return value.text; // lien
  }
  return "";
}
// Archive XLSX vérifiée AVANT exceljs : chaque en-tête local doit concorder avec le répertoire central
// (signature, nom, méthode, tailles si connues), pas de chiffrement, et chaque entrée est réellement
// décompressée avec arrêt au-delà de maxEntry octets ; sa taille réelle doit être celle annoncée.
function checkZip(buf, { maxEntry, maxTotal, maxEntries }) {
  const zlib = require("zlib");
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return false;
  const entries = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (entries > maxEntries) return false;
  let total = 0;
  for (let n = 0; n < entries; n += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) return false;
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const comp = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const name = buf.subarray(p + 46, p + 46 + nameLen);
    const local = buf.readUInt32LE(p + 42);
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    if (flags & 0x1) return false; // entrée chiffrée
    if (size > maxEntry || local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) return false;
    const lNameLen = buf.readUInt16LE(local + 26);
    if (buf.readUInt16LE(local + 8) !== method || !buf.subarray(local + 30, local + 30 + lNameLen).equals(name)) return false;
    // Tailles locales : nulles si un descripteur suit (bit 3), sinon identiques au répertoire central.
    if (!(buf.readUInt16LE(local + 6) & 0x8) && (buf.readUInt32LE(local + 18) !== comp || buf.readUInt32LE(local + 22) !== size)) return false;
    const start = local + 30 + lNameLen + buf.readUInt16LE(local + 28);
    if (start + comp > buf.length) return false;
    const data = buf.subarray(start, start + comp);
    let out;
    try {
      if (method === 0) out = data;
      else if (method === 8) out = zlib.inflateRawSync(data, { maxOutputLength: maxEntry });
      else return false;
    } catch {
      return false; // au-delà de maxEntry ou flux corrompu
    }
    if (out.length !== size) return false;
    total += out.length;
    if (total > maxTotal) return false;
  }
  return true;
}

async function xlsxRows() {
  const ExcelJS = require("exceljs");
  const { maxRows, maxCols, maxCell } = workerData;
  const buf = Buffer.from(workerData.buf);
  if (!checkZip(buf, { maxEntry: 50 * 1024 * 1024, maxTotal: 60 * 1024 * 1024, maxEntries: 300 })) return { ok: false, error: "zip" };
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf);
  } catch {
    return { ok: false, error: "invalid" };
  }
  const ws = wb.worksheets[0];
  if (!ws) return { ok: false, error: "invalid" };
  const rows = [];
  let formulas = 0;
  let tooMany = false;
  ws.eachRow({ includeEmpty: false }, (row) => {
    if (rows.length >= maxRows) { tooMany = true; return; }
    const cells = [];
    for (let c = 1; c <= Math.min(maxCols, row.cellCount); c += 1) {
      const v = row.getCell(c).value;
      if (isFormula(v)) formulas += 1;
      cells.push(cellText(v).slice(0, maxCell));
    }
    rows.push(cells);
  });
  return { ok: true, rows, formulas, tooMany };
}

(async () => {
  let result;
  try {
    const kind = workerData.kind || "image";
    result = kind === "pdf" ? await pdfText() : kind === "xlsx" ? await xlsxRows() : prepareImage();
  } catch (err) {
    result = { ok: false, error: String(err?.message || err).slice(0, 200) };
  }
  parentPort.postMessage(result);
})();
