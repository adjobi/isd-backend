// Images de test générées dans le code (aucun fichier binaire) : texte en police bitmap 5×7
// agrandie, sur fond clair, encodé en PNG ou JPEG.
const { PNG } = require("pngjs");
const jpeg = require("jpeg-js");

const FONT = {
  0: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  1: ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  2: ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  3: ["11111", "00010", "00100", "00010", "00001", "10001", "01110"],
  4: ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  5: ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  6: ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  7: ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  8: ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  9: ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
};

// Flou léger (moyenne sur un carré de rayon r) : contours adoucis, comme une vraie photo.
function blur({ width, height, data }, r) {
  const out = Buffer.from(data);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) for (let c = 0; c < 3; c += 1) {
    let sum = 0;
    let n = 0;
    for (let dy = -r; dy <= r; dy += 1) for (let dx = -r; dx <= r; dx += 1) {
      const xx = x + dx;
      const yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= width || yy >= height) continue;
      sum += data[(yy * width + xx) * 4 + c];
      n += 1;
    }
    out[(y * width + x) * 4 + c] = Math.round(sum / n);
  }
  return { width, height, data: out };
}

// Pixels RGBA d'un texte (chiffres et espaces), échelle `scale`, marge blanche, flou léger.
function textBitmap(text, { scale = 4, margin = 40, blurRadius = 1 } = {}) {
  const chars = String(text).split("");
  const cw = 6 * scale;
  const width = chars.length * cw + margin * 2;
  const height = 7 * scale + margin * 2;
  const data = Buffer.alloc(width * height * 4, 255);
  chars.forEach((c, i) => {
    const g = FONT[c];
    if (!g) throw new Error(`caractère non pris en charge : ${c}`);
    for (let y = 0; y < 7; y += 1) for (let x = 0; x < 5; x += 1) {
      if (g[y][x] !== "1") continue;
      for (let dy = 0; dy < scale; dy += 1) for (let dx = 0; dx < scale; dx += 1) {
        const px = margin + i * cw + x * scale + dx;
        const py = margin + y * scale + dy;
        const o = (py * width + px) * 4;
        data[o] = 20; data[o + 1] = 20; data[o + 2] = 20;
      }
    }
  });
  return blurRadius ? blur({ width, height, data }, blurRadius) : { width, height, data };
}

// Image « propre » : dégradé doux, sans texte (imite une photo de profil).
function plainBitmap(width = 200, height = 200) {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const o = (y * width + x) * 4;
    data[o] = 180 + Math.round((x / width) * 60);
    data[o + 1] = 140 + Math.round((y / height) * 50);
    data[o + 2] = 120;
    data[o + 3] = 255;
  }
  return { width, height, data };
}

const toPng = ({ width, height, data }) => {
  const png = new PNG({ width, height });
  data.copy(png.data);
  return PNG.sync.write(png);
};
const toJpeg = (bmp, quality = 90) => jpeg.encode(bmp, quality).data;
const dataUri = (buf, type = "png") => `data:image/${type};base64,${buf.toString("base64")}`;

module.exports = { textBitmap, plainBitmap, toPng, toJpeg, dataUri };
