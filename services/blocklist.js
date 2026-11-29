// Liste d'interdiction (comptes fermés) : téléphone et email normalisés, stockés en HMAC-SHA256.
// Clé : BLOCKLIST_SECRET, sinon dérivée de JWT_SECRET (changer JWT_SECRET sans BLOCKLIST_SECRET
// rendrait la liste inopérante : définir BLOCKLIST_SECRET en production).
const crypto = require("crypto");
const Blocklist = require("../models/Blocklist");

const BLOCKED_MESSAGE = "Ce numéro ou cet email ne peut pas être utilisé sur ISD.";

function key() {
  if (process.env.BLOCKLIST_SECRET) return process.env.BLOCKLIST_SECRET;
  return crypto.createHmac("sha256", String(process.env.JWT_SECRET || "")).update("isd-blocklist-v1").digest("hex");
}

// Téléphone : chiffres seuls, sans 00225 / 225, 10 derniers chiffres.
function normalizePhone(v) {
  let d = String(v || "").replace(/\D/g, "");
  if (d.startsWith("00225")) d = d.slice(5);
  else if (d.startsWith("225") && d.length >= 13) d = d.slice(3);
  d = d.slice(-10);
  return d.length >= 8 ? d : "";
}

// Email : minuscules ; « +suffixe » retiré ; gmail : points retirés (googlemail = gmail).
function normalizeEmail(v) {
  const s = String(v || "").trim().toLowerCase();
  const at = s.lastIndexOf("@");
  if (at < 1) return "";
  let local = s.slice(0, at);
  let domain = s.slice(at + 1);
  local = local.split("+")[0];
  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain === "gmail.com") local = local.replace(/\./g, "");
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

async function add(user, by = null) {
  for (const e of entriesFor(user)) {
    await Blocklist.updateOne({ hash: e.hash }, { $setOnInsert: { ...e, user: user._id, by } }, { upsert: true });
  }
}

async function remove(user) {
  const hashes = entriesFor(user).map((x) => x.hash);
  await Blocklist.deleteMany({ $or: [{ user: user._id }, { hash: { $in: hashes } }] });
}

module.exports = { normalizePhone, normalizeEmail, entriesFor, isBlocked, add, remove, BLOCKED_MESSAGE };
