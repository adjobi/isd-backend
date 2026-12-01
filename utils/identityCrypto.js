// Chiffrement des images de vérification d'identité (AES-256-GCM, étiquette de 16 octets).
// Clé dédiée : IDENTITY_ENCRYPTION_KEY (64 caractères hexadécimaux), distincte de CHAT_ENCRYPTION_KEY.
// Données associées (AAD) = "<id de la demande>:<champ>" : un chiffré recopié dans une autre
// demande ou dans un autre champ (document ↔ selfie) ne se déchiffre pas.
// Format : "v1.<iv>.<étiquette>.<données>" (base64) ; le préfixe de version permettra une rotation de clé.
const crypto = require("crypto");

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

let warned = false;
function getKey() {
  const hex = process.env.IDENTITY_ENCRYPTION_KEY || "";
  const valid = /^[0-9a-fA-F]{64}$/.test(hex)
    && hex.toLowerCase() !== String(process.env.CHAT_ENCRYPTION_KEY || "").toLowerCase();
  if (valid) return Buffer.from(hex, "hex");
  if (!warned) {
    console.warn("⚠️ IDENTITY_ENCRYPTION_KEY absente, invalide ou identique à CHAT_ENCRYPTION_KEY : vérification d'identité indisponible.");
    warned = true;
  }
  return null;
}

const aad = (checkId, field) => Buffer.from(`${String(checkId)}:${field}`, "utf8");

// Renvoie "v1.iv.tag.données", ou null si aucune clé valide.
function encryptIdentity(text, checkId, field) {
  const key = getKey();
  if (!key) return null;
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(checkId, field));
  const data = Buffer.concat([cipher.update(String(text), "utf8"), cipher.final()]);
  return [VERSION, ...[iv, cipher.getAuthTag(), data].map((b) => b.toString("base64"))].join(".");
}

// Renvoie le texte, ou null (clé absente, format inconnu, données modifiées ou déplacées).
function decryptIdentity(payload, checkId, field) {
  const key = getKey();
  if (!key || typeof payload !== "string") return null;
  const parts = payload.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) return null;
  const [iv, tag, data] = parts.slice(1).map((p) => Buffer.from(p, "base64"));
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) return null;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad(checkId, field));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

const isCurrentFormat = (payload) => typeof payload === "string" && payload.startsWith(`${VERSION}.`);

// Variante binaire (captures de paiement : jusqu'à 8 Mo, sans passer par le base64).
// Format : octet de version (1) | iv (12) | étiquette (16) | données. Même clé, même AAD "<id>:<champ>".
const BYTES_VERSION = 1;
function encryptBytes(buf, id, field) {
  const key = getKey();
  if (!key || !Buffer.isBuffer(buf)) return null;
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(id, field));
  const data = Buffer.concat([cipher.update(buf), cipher.final()]);
  return Buffer.concat([Buffer.from([BYTES_VERSION]), iv, cipher.getAuthTag(), data]);
}
// Buffer, ou Binary BSON (lecture .lean() depuis MongoDB).
function toBuffer(v) {
  if (Buffer.isBuffer(v)) return v;
  if (v && v._bsontype === "Binary" && v.buffer) return Buffer.from(v.buffer.subarray(0, v.position ?? v.buffer.length));
  return null;
}
function decryptBytes(payload, id, field) {
  const key = getKey();
  const buf = toBuffer(payload);
  if (!key || !Buffer.isBuffer(buf) || buf.length < 1 + IV_BYTES + TAG_BYTES || buf[0] !== BYTES_VERSION) return null;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, buf.subarray(1, 1 + IV_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(aad(id, field));
    decipher.setAuthTag(buf.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(buf.subarray(1 + IV_BYTES + TAG_BYTES)), decipher.final()]);
  } catch {
    return null;
  }
}

module.exports = { encryptIdentity, decryptIdentity, isCurrentFormat, encryptBytes, decryptBytes, VERSION };
