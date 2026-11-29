// Liste d'interdiction (comptes fermés) : téléphone et email normalisés, stockés en HMAC-SHA256.
const crypto = require("crypto");
const Blocklist = require("../models/Blocklist");

// Message unique (inscription et profil) : ne révèle pas pourquoi l'identité est refusée.
const BLOCKED_MESSAGE = "Inscription impossible avec ces informations. Contactez le support si besoin.";

// Production : BLOCKLIST_SECRET obligatoire (config/env.js) et JAMAIS changée (sinon la liste
// devient inopérante). La clé dérivée de JWT_SECRET ne sert qu'en développement.
function key() {
  if (process.env.BLOCKLIST_SECRET) return process.env.BLOCKLIST_SECRET;
  if (process.env.NODE_ENV === "production") throw new Error("BLOCKLIST_SECRET manquant");
  return crypto.createHmac("sha256", String(process.env.JWT_SECRET || "")).update("isd-blocklist-v1").digest("hex");
}

// Téléphone : chiffres seuls, sans 00225 / 225, 10 derniers chiffres.
function normalizePhone(v) {
  let d = String(v || "").normalize("NFKC").replace(/\D/g, "");
  if (d.startsWith("00225")) d = d.slice(5);
  else if (d.startsWith("225") && d.length >= 13) d = d.slice(3);
  d = d.slice(-10);
  return d.length >= 8 ? d : "";
}

// Email : minuscules ; « +suffixe » retiré ; gmail : points retirés (googlemail = gmail).
// Yahoo : alias « nom-mot@yahoo.… » (partie après le tiret retirée). Point final du domaine retiré.
const YAHOO = /^(?:yahoo|ymail|rocketmail)\./;
function normalizeEmail(v) {
  const s = String(v || "").normalize("NFKC").trim().toLowerCase();
  const at = s.lastIndexOf("@");
  if (at < 1) return "";
  let local = s.slice(0, at);
  let domain = s.slice(at + 1).replace(/\.+$/, "");
  local = local.split("+")[0];
  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain === "gmail.com") local = local.replace(/\./g, "");
  if (YAHOO.test(domain)) local = local.split("-")[0];
  return local && domain ? `${local}@${domain}` : "";
}

const hmac = (kind, value) => crypto.createHmac("sha256", key()).update(`${kind}:${value}`).digest("hex");

function entriesFor({ phone, email }) {
  const out = [];
  const p = normalizePhone(phone);
  const e = normalizeEmail(email);
  if (p) out.push({ kind: "phone", hash: hmac("phone", p) });
  if (e) out.push({ kind: "email", hash: hmac("email", e) });
  return out;
}

// Téléphone ou email interdit ? (une erreur de base n'empêche jamais l'inscription : false)
async function isBlocked({ phone, email }) {
  const hashes = entriesFor({ phone, email }).map((x) => x.hash);
  if (!hashes.length) return false;
  try {
    return !!(await Blocklist.exists({ hash: { $in: hashes } }));
  } catch (err) {
    console.error("liste d'interdiction", err.message);
    return false;
  }
}

// Ajout : téléphone et email actuels + historique (anciens téléphones / emails, déjà en HMAC).
async function add(user, by = null) {
  const entries = [...entriesFor(user), ...(user.identityHashes || []).map((h) => ({ kind: h.kind, hash: h.hash }))];
  const seen = new Set();
  for (const e of entries) {
    if (!e.hash || seen.has(e.hash)) continue;
    seen.add(e.hash);
    await Blocklist.updateOne({ hash: e.hash }, { $setOnInsert: { kind: e.kind, hash: e.hash, user: user._id, by } }, { upsert: true });
  }
}

// Retrait : uniquement les entrées ajoutées pour CE compte.
async function remove(user) {
  await Blocklist.deleteMany({ user: user._id });
}

module.exports = { normalizePhone, normalizeEmail, entriesFor, isBlocked, add, remove, BLOCKED_MESSAGE };
