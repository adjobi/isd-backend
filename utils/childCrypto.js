// Chiffrement de la fiche enfant (données de santé de mineurs) : AES-256-GCM, étiquette de 16 octets.
// Clé dédiée : CHILD_DATA_KEY (au moins 32 octets ; 64 caractères hexadécimaux = 32 octets bruts,
// toute autre valeur est condensée en SHA-256). Obligatoire en production (config/env.js) ; en
// développement seulement, sans valeur, une clé est dérivée de JWT_SECRET.
// Données associées (AAD) = "child-sheet:<id du récapitulatif>" : un chiffré recopié dans une autre
// mission ne se déchiffre pas. Format : "v1.<iv>.<étiquette>.<données>" (base64).
// Ne JAMAIS journaliser le texte clair ni le chiffré.
const crypto = require("crypto");

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

function keyFrom(raw) {
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, "hex");
  return crypto.createHash("sha256").update(raw, "utf8").digest();
}

function getKey() {
  const raw = process.env.CHILD_DATA_KEY || "";
  if (Buffer.byteLength(raw, "utf8") >= 32) return keyFrom(raw);
  if (process.env.NODE_ENV === "production") throw new Error("CHILD_DATA_KEY manquante");
  return crypto.createHmac("sha256", String(process.env.JWT_SECRET || "isd-dev")).update("isd-child-sheet-v1").digest();
}

const aad = (contractId) => Buffer.from(`child-sheet:${String(contractId)}`, "utf8");

function encryptChild(obj, contractId) {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(contractId));
  const data = Buffer.concat([cipher.update(JSON.stringify(obj), "utf8"), cipher.final()]);
  return [VERSION, ...[iv, cipher.getAuthTag(), data].map((b) => b.toString("base64"))].join(".");
}

// Renvoie l'objet, ou null (clé changée, format inconnu, données modifiées ou déplacées).
function decryptChild(payload, contractId) {
  if (typeof payload !== "string") return null;
  const parts = payload.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) return null;
  const [iv, tag, data] = parts.slice(1).map((p) => Buffer.from(p, "base64"));
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) return null;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", getKey(), iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad(contractId));
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8"));
  } catch {
    return null;
  }
}

module.exports = { encryptChild, decryptChild, VERSION };
