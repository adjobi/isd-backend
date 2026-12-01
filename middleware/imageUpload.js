// Envoi d'une capture (multipart/form-data, champ `image`, 8 Mo max). Monté APRÈS authentification
// et limiteur : aucun corps n'est lu pour un visiteur anonyme ou au-delà de la limite.
// Résultat : req.upload = { buf, fields } ; sinon 400 en français. Le type réel est vérifié ensuite
// par services/paymentOcr.js (octets magiques), jamais d'après le type déclaré.
const express = require("express");
const { parseMultipart } = require("../utils/multipart");
const { MAX_BYTES } = require("../services/paymentOcr");

const raw = express.raw({ type: "multipart/form-data", limit: MAX_BYTES + 64 * 1024 });

module.exports = function imageUpload(req, res, next) {
  if (!req.is("multipart/form-data")) {
    return res.status(400).json({ message: "Envoyez la capture comme fichier (champ « image »).", errors: { image: "Image manquante" } });
  }
  return raw(req, res, (err) => {
    if (err) {
      if (err.type === "entity.too.large") return res.status(413).json({ message: "Image trop lourde (8 Mo maximum).", errors: { image: "8 Mo maximum" } });
      return res.status(400).json({ message: "Requête mal formée" });
    }
    const parsed = parseMultipart(req.body, req.headers["content-type"]);
    const file = parsed?.files?.image;
    if (!file || !file.buf.length) {
      return res.status(400).json({ message: "Ajoutez la capture de confirmation de votre paiement.", errors: { image: "Image manquante" } });
    }
    if (file.buf.length > MAX_BYTES) return res.status(413).json({ message: "Image trop lourde (8 Mo maximum).", errors: { image: "8 Mo maximum" } });
    if (file.contentType && !["image/jpeg", "image/jpg", "image/png", "image/webp"].includes(file.contentType)) {
      return res.status(400).json({ message: "Format non pris en charge : envoyez une image JPEG, PNG ou WebP.", errors: { image: "JPEG, PNG ou WebP" } });
    }
    req.upload = { buf: file.buf, fields: parsed.fields || {} };
    req.body = {};
    return next();
  });
};
