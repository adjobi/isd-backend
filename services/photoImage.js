// Outils d'image des photos de profil (JavaScript pur, sans dépendance native).
// readDimensions : lu dans l'en-tête (JPEG SOF / PNG IHDR) AVANT tout décodage, pour refuser
// les images trop grandes sans allouer leur mémoire.
const jpeg = require("jpeg-js");
const { PNG } = require("pngjs");
const jsQR = require("jsqr");

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

// { type, width, height } ou null (en-tête illisible).
function readDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  if (buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    if (buf.toString("latin1", 12, 16) !== "IHDR") return null;
    return { type: "png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    if (marker === 0xff) { i += 1; continue; } // octets de remplissage
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    if (len < 2) return null;
    if (SOF.has(marker)) return { type: "jpeg", height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    if (marker === 0xd9 || marker === 0xda) return null; // fin d'image ou données avant tout SOF
    i += 2 + len;
  }
  return null;
}

function decode(buf) {
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    const img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 20, maxMemoryUsageInMB: 128 });
    return { width: img.width, height: img.height, data: img.data };
  }
  const png = PNG.sync.read(buf);
  return { width: png.width, height: png.height, data: png.data };
}

// Réduction par moyenne de blocs (garde la lisibilité du texte) jusqu'à maxSide.
function shrink(img, maxSide) {
  const f = Math.ceil(Math.max(img.width, img.height) / maxSide);
  if (f <= 1) return img;
  const width = Math.max(1, Math.floor(img.width / f));
  const height = Math.max(1, Math.floor(img.height / f));
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    let r = 0; let g = 0; let b = 0;
    for (let dy = 0; dy < f; dy += 1) for (let dx = 0; dx < f; dx += 1) {
      const s = ((y * f + dy) * img.width + (x * f + dx)) * 4;
      r += img.data[s]; g += img.data[s + 1]; b += img.data[s + 2];
    }
    const n = f * f;
    const d = (y * width + x) * 4;
    data[d] = r / n; data[d + 1] = g / n; data[d + 2] = b / n; data[d + 3] = 255;
  }
  return { width, height, data };
}

const clamped = (d) => (d instanceof Uint8ClampedArray ? d : new Uint8ClampedArray(d.buffer, d.byteOffset, d.length));
const findQr = (img) => !!jsQR(clamped(img.data), img.width, img.height, { inversionAttempts: "attemptBoth" });

function encodePng(img) {
  const png = new PNG({ width: img.width, height: img.height });
  Buffer.from(img.data.buffer, img.data.byteOffset, img.data.length).copy(png.data);
  return PNG.sync.write(png);
}

// Décodage + recherche de QR + image réduite pour la lecture du texte (PNG).
function prepare(buf, { qrSide = 1200, ocrSide = 1600 } = {}) {
  const img = decode(buf);
  const qr = findQr(shrink(img, qrSide));
  const ocr = shrink(img, ocrSide);
  return { qr, png: qr ? null : encodePng(ocr) };
}

module.exports = { readDimensions, decode, shrink, findQr, encodePng, prepare };
