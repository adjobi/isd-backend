// Envoi d'un fichier (multipart/form-data). Monté APRÈS authentification et limiteur : aucun corps
// n'est lu pour un visiteur anonyme ou au-delà de la limite. Résultat : req.upload = { buf, fields,
// filename } ; sinon 400 / 413 en français. Le type réel est vérifié ensuite d'après les octets
// (services/paymentOcr.js, services/statementImport.js), jamais d'après le type déclaré.
//   imageUpload     : capture de paiement, champ `image` (ou `file`), JPEG / PNG / WebP / PDF, 8 Mo ;
//   statementUpload : relevé marchand, champ `file`, CSV / XLSX, 5 Mo.
const express = require("express");
const { parseMultipart } = require("../utils/multipart");
const { MAX_BYTES } = require("../services/paymentOcr");

function fileUpload({ fieldNames, maxBytes, types, missing, missingError, tooBig, tooBigError, badType, badTypeError }) {
  const raw = express.raw({ type: "multipart/form-data", limit: maxBytes + 64 * 1024 });
  const key = fieldNames[0];
  return function upload(req, res, next) {
    if (!req.is("multipart/form-data")) {
      return res.status(400).json({ message: missing, errors: { [key]: missingError } });
    }
    return raw(req, res, (err) => {
      if (err) {
        if (err.type === "entity.too.large") return res.status(413).json({ message: tooBig, errors: { [key]: tooBigError } });
        return res.status(400).json({ message: "Requête mal formée" });
      }
      const parsed = parseMultipart(req.body, req.headers["content-type"]);
      const name = fieldNames.find((n) => parsed?.files?.[n]);
      const file = name ? parsed.files[name] : null;
      if (!file || !file.buf.length) return res.status(400).json({ message: missing, errors: { [key]: missingError } });
      if (file.buf.length > maxBytes) return res.status(413).json({ message: tooBig, errors: { [key]: tooBigError } });
      if (file.contentType && !types.includes(file.contentType)) return res.status(400).json({ message: badType, errors: { [key]: badTypeError } });
      req.upload = { buf: file.buf, fields: parsed.fields || {}, filename: String(file.filename || "").slice(0, 120) };
      req.body = {};
      return next();
    });
  };
}

// Capture d'écran ou reçu PDF (le nom du champ reste `image` ; `file` accepté aussi).
const imageUpload = fileUpload({
  fieldNames: ["image", "file"],
  maxBytes: MAX_BYTES,
  types: ["image/jpeg", "image/jpg", "image/png", "image/webp", "application/pdf", "application/octet-stream"],
  missing: "Ajoutez la capture de confirmation de votre paiement.",
  missingError: "Image manquante",
  tooBig: "Fichier trop lourd (8 Mo maximum).",
  tooBigError: "8 Mo maximum",
  badType: "Format non pris en charge : envoyez une image JPEG, PNG ou WebP, ou le reçu en PDF.",
  badTypeError: "JPEG, PNG, WebP ou PDF",
});

const STATEMENT_MAX_BYTES = 5 * 1024 * 1024;
const statementUpload = fileUpload({
  fieldNames: ["file"],
  maxBytes: STATEMENT_MAX_BYTES,
  types: [
    "text/csv", "text/plain", "application/csv", "text/comma-separated-values", "application/vnd.ms-excel",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/octet-stream", "application/zip",
  ],
  missing: "Ajoutez le relevé (fichier CSV ou XLSX, champ « file »).",
  missingError: "Fichier manquant",
  tooBig: "Relevé trop lourd (5 Mo maximum).",
  tooBigError: "5 Mo maximum",
  badType: "Format non pris en charge : envoyez un relevé CSV ou XLSX.",
  badTypeError: "CSV ou XLSX",
});

module.exports = imageUpload;
module.exports.imageUpload = imageUpload;
module.exports.statementUpload = statementUpload;
module.exports.fileUpload = fileUpload;
module.exports.STATEMENT_MAX_BYTES = STATEMENT_MAX_BYTES;
