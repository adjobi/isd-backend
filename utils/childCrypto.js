// Chiffrement de la fiche enfant (données de santé de mineurs) : AES-256-GCM, étiquette de 16 octets.
// Clé dédiée : CHILD_DATA_KEY, 64 caractères hexadécimaux (comme CHAT_ENCRYPTION_KEY), obligatoire
// hors développement et tests (config/env.js refuse alors de démarrer). En développement / test
// seulement, sans valeur, une clé est dérivée de JWT_SECRET.
// Rotation : CHILD_DATA_KEYS_OLD = anciennes clés (64 hex, séparées par des virgules), acceptées
// pour le déchiffrement uniquement ; chaque chiffré porte l'identifiant de sa clé.
// Données associées (AAD) = "child-sheet:<id du récapitulatif>" : un chiffré recopié dans une autre
// mission ne se déchiffre pas. Format : "v2.<kid>.<iv>.<étiquette>.<données>" (base64).
// Ne JAMAIS journaliser le texte clair ni le chiffré.
const crypto = require("crypto");

const VERSION = "v2";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEX64 = /^[0-9a-fA-F]{64}$/;

const isTestEnv = () => process.env.NODE_ENV === "test" || !!process.env.NODE_TEST_CONTEXT;
const fallbackAllowed = () => process.env.NODE_ENV === "development" || isTestEnv();
const kidOf = (key) => crypto.createHash("sha256").update(key).digest("hex").slice(0, 8);

function currentKey() {
  const raw = process.env.CHILD_DATA_KEY || "";
  if (HEX64.test(raw)) return Buffer.from(raw, "hex");
  if (!fallbackAllowed()) throw new Error("CHILD_DATA_KEY manquante ou invalide (64 caractères hexadécimaux)");
  return crypto.createHmac("sha256", String(process.env.JWT_SECRET || "isd-dev")).update("isd-child-sheet-v1").digest();
}
function oldKeys() {
  return (process.env.CHILD_DATA_KEYS_OLD || "").split(",").map((s) => s.trim()).filter((s) => HEX64.test(s)).map((s) => Buffer.from(s, "hex"));
}
function keyById(kid) {
  for (const k of [currentKey(), ...oldKeys()]) if (kidOf(k) === kid) return k;
  return null;
}

const aad = (contractId) => Buffer.from(`child-sheet:${String(contractId)}`, "utf8");

function encryptChild(obj, contractId) {
  const key = currentKey();
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(contractId));
  const data = Buffer.concat([cipher.update(JSON.stringify(obj), "utf8"), cipher.final()]);
  return [VERSION, kidOf(key), ...[iv, cipher.getAuthTag(), data].map((b) => b.toString("base64"))].join(".");
}

function open(key, ivB, tagB, dataB, contractId) {
  const [iv, tag, data] = [ivB, tagB, dataB].map((p) => Buffer.from(p, "base64"));
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) return null;
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(aad(contractId));
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8"));
}

// Renvoie l'objet, ou null (clé inconnue, format inconnu, données modifiées ou déplacées).
function decryptChild(payload, contractId) {
  if (typeof payload !== "string") return null;
  const parts = payload.split(".");
  try {
    if (parts.length === 5 && parts[0] === VERSION) {
      const key = keyById(parts[1]);
      return key ? open(key, parts[2], parts[3], parts[4], contractId) : null;
    }
    if (parts.length === 4 && parts[0] === "v1") return open(currentKey(), parts[1], parts[2], parts[3], contractId); // développement uniquement
    return null;
  } catch {
    return null;
  }
}

// Fiche chiffrée avec une ancienne clé (à rechiffrer à la prochaine écriture).
const needsRotation = (payload) => typeof payload === "string" && !payload.startsWith(`${VERSION}.${kidOf(currentKey())}.`);

module.exports = { encryptChild, decryptChild, needsRotation, kidOf, fallbackAllowed, VERSION };
