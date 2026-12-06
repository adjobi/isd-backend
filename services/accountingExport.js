// Export comptable mensuel de l'Espace ISD (CSV pour Excel / LibreOffice).
// - factures : factures réglées dans le mois (y compris offertes par l'équipe et garantie, à 0 FCFA) ;
// - encaissements : paiements reçus sur le compte ISD dans le mois.
// Aucune coordonnée (ni téléphone, ni email, ni expéditeur Mobile Money) ; mois calendaire UTC
// (heure d'Abidjan). Format : séparateur « ; », UTF-8 avec BOM, fins de ligne CRLF, montants entiers.
const Invoice = require("../models/Invoice");
const ReceivedPayment = require("../models/ReceivedPayment");
const Offer = require("../models/Offer");
const User = require("../models/User");

const FIRST_MONTH = "2025-01";
const OPERATOR = { wave: "Wave", orange: "Orange Money", mtn: "MTN MoMo", moov: "Moov Money" };
const SERVICE = { nanny: "Nounou", tutor: "Répétiteur" };
const SOURCE = { ocr: "Reçu du téléphone ISD", manual: "Saisie", statement: "Relevé de l'opérateur" };
const pad = (n) => String(n).padStart(2, "0");
const monthOf = (d = new Date()) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;

// « AAAA-MM » valide (janvier 2025 → mois en cours) → { month, start, end }, sinon null.
function readMonth(s, now = new Date()) {
  if (typeof s !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(s)) return null;
  if (s < FIRST_MONTH || s > monthOf(now)) return null;
  const [y, m] = s.split("-").map(Number);
  return { month: s, start: new Date(Date.UTC(y, m - 1, 1)), end: new Date(Date.UTC(y, m, 1)) };
}

const day = (d) => {
  if (!d) return "";
  const x = new Date(d);
  return `${pad(x.getUTCDate())}/${pad(x.getUTCMonth() + 1)}/${x.getUTCFullYear()}`;
};
// Cellule CSV : formules neutralisées (=, +, -, @, tabulation, retour), guillemets si besoin.
function cell(v) {
  if (v == null) return "";
  if (typeof v === "number") return Number.isFinite(v) ? String(Math.round(v)) : "";
  let s = String(v).replace(/\r\n?|\n/g, " ");
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[;"]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const toCsv = (rows) => `﻿${rows.map((r) => r.map(cell).join(";")).join("\r\n")}\r\n`;

const invoiceFilter = (r) => ({ status: "paid", paidAt: { $gte: r.start, $lt: r.end } });
const receivedFilter = (r) => ({ $or: [
  { receivedAt: { $gte: r.start, $lt: r.end } },
  { receivedAt: null, createdAt: { $gte: r.start, $lt: r.end } },
] });

function modeOf(inv) {
  if (inv.gesture?.kind === "offered") return "Offerte par l'équipe";
  if (inv.method === "waived") return "Garantie de remplacement";
  if (inv.method === "cinetpay") return "Paiement en ligne";
  return "Mobile Money vérifié";
}
function validationOf(inv) {
  if (inv.method === "waived") return "";
  if (inv.method === "cinetpay") return "Opérateur";
  if (inv.autoValidated) return "Automatique";
  return inv.verifiedBy ? "Équipe ISD" : "";
}

async function invoiceRows(r) {
  const invoices = await Invoice.find(invoiceFilter(r)).sort({ paidAt: 1 }).lean();
  const [families, offers, received] = await Promise.all([
    invoices.length ? User.find({ _id: { $in: [...new Set(invoices.map((i) => String(i.family)))] } }).select("firstName lastName").lean() : [],
    invoices.length ? Offer.find({ _id: { $in: invoices.map((i) => i.offerId) } }).select("serviceType").lean() : [],
    invoices.some((i) => i.receivedPaymentId) ? ReceivedPayment.find({ _id: { $in: invoices.map((i) => i.receivedPaymentId).filter(Boolean) } }).select("transactionRef").lean() : [],
  ]);
  const name = new Map(families.map((u) => [String(u._id), `${u.firstName || ""} ${u.lastName || ""}`.trim()]));
  const service = new Map(offers.map((o) => [String(o._id), SERVICE[o.serviceType] || ""]));
  const rp = new Map(received.map((p) => [String(p._id), p.transactionRef]));
  const header = ["Date de paiement", "Référence facture", "Service", "Famille", "Montant encaissé (FCFA)", "Forfait d'origine (FCFA)",
    "Mode", "Opérateur", "Référence de transaction", "Validation", "Encaissement rapproché", "Trop-perçu (FCFA)"];
  const rows = invoices.map((i) => [
    day(i.paidAt), i.reference, service.get(String(i.offerId)) || "", name.get(String(i.family)) || "Compte supprimé",
    // Offerte ou garantie : aucun paiement, donc ni opérateur ni transaction (même si une déclaration refusée existe).
    i.amount || 0, i.gesture?.originalAmount ?? i.amount ?? 0, modeOf(i), i.method === "waived" ? "" : OPERATOR[i.declaration?.operator] || "",
    i.method === "waived" ? "" : i.method === "cinetpay" ? i.gateway?.transactionId || "" : i.declaration?.transactionRef || "",
    validationOf(i), i.receivedPaymentId ? rp.get(String(i.receivedPaymentId)) || "oui" : "", i.overpaidBy || 0,
  ]);
  const total = invoices.reduce((s, i) => s + (i.amount || 0), 0);
  return { rows: [header, ...rows, ["Total", `${invoices.length} facture${invoices.length > 1 ? "s" : ""}`, "", "", total]], count: invoices.length, total, invoices };
}

async function receivedRows(r) {
  const list = await ReceivedPayment.find(receivedFilter(r)).sort({ receivedAt: 1, createdAt: 1 }).lean();
  const ids = list.map((p) => p.invoiceId).filter(Boolean);
  const invoices = ids.length ? await Invoice.find({ _id: { $in: ids } }).select("reference").lean() : [];
  const ref = new Map(invoices.map((i) => [String(i._id), i.reference]));
  const header = ["Date de réception", "Opérateur", "Référence de transaction", "Montant (FCFA)", "Facture rapprochée", "Trop-perçu (FCFA)", "Origine", "Vérifié sur le compte ISD"];
  const rows = list.map((p) => [
    day(p.receivedAt || p.createdAt), OPERATOR[p.operator] || p.operator, p.transactionRef, p.amount || 0,
    p.invoiceId ? ref.get(String(p.invoiceId)) || "oui" : "Non rapprochée", p.overpaidBy || 0, SOURCE[p.source] || p.source,
    p.verifiedOnIsdAccount?.at ? "Oui" : "Non",
  ]);
  const total = list.reduce((s, p) => s + (p.amount || 0), 0);
  return { rows: [header, ...rows, ["Total", `${list.length} paiement${list.length > 1 ? "s" : ""}`, "", total]], count: list.length, total, list };
}

async function summary(r) {
  const [inv, rec, cancelled] = await Promise.all([
    invoiceRows(r), receivedRows(r),
    Invoice.countDocuments({ status: "cancelled", "gesture.at": { $gte: r.start, $lt: r.end } }),
  ]);
  return {
    month: r.month,
    invoices: { count: inv.count, total: inv.total, offered: inv.invoices.filter((i) => i.gesture?.kind === "offered").length, cancelled },
    received: {
      count: rec.count, total: rec.total, unmatched: rec.list.filter((p) => !p.invoiceId).length,
      overpaid: rec.list.reduce((s, p) => s + (p.overpaidBy || 0), 0),
    },
  };
}

module.exports = { FIRST_MONTH, readMonth, monthOf, cell, toCsv, invoiceRows, receivedRows, summary, invoiceFilter, receivedFilter };
