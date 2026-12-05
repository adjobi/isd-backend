// Espace ISD : suivi des missions (lecture seule : ISD n'est pas partie à l'accord).
// Monté sous /api/admin/missions, derrière auth + adminOnly (routes/adminRoutes.js).
// Aucune coordonnée renvoyée : noms et identifiants seulement (fiche et contrat pour le détail).
const express = require("express");
const router = express.Router();
const Contract = require("../models/Contract");
const Invoice = require("../models/Invoice");
const User = require("../models/User");
const SalaryPayment = require("../models/SalaryPayment");
const { REASON_LABELS, stateOf, replacementAllowed } = require("../services/engagement");
const { lastDayOf } = require("../services/calendar/time");
const { pageOf, paged, cut, PAGE_SIZE } = require("../utils/paging");

const DAY_MS = 24 * 3600 * 1000;
const ENDED_DAYS = 60; // « Terminées » : les 60 derniers jours
const DISPUTE_DAYS = 90; // contestations plus anciennes : hors de la file
const PENDING_LATE_DAYS = 7; // engagements non confirmés depuis plus de 7 jours : à suivre
const VIEWS = ["active", "ending", "pending", "disputes", "ended"];

// Filtres par vue (exclusifs entre eux) ; « disputes » est calculée à part (versements).
const FILTERS = {
  active: () => ({ endedAt: null, "acceptedAt.family": { $ne: null }, "acceptedAt.provider": { $ne: null }, "termination.status": { $ne: "proposed" } }),
  ending: (now) => ({ $or: [{ endedAt: { $gt: now } }, { endedAt: null, "termination.status": "proposed" }] }),
  pending: () => ({ endedAt: null, "termination.status": { $ne: "proposed" }, $or: [{ "acceptedAt.family": null }, { "acceptedAt.provider": null }] }),
  ended: (now) => ({ endedAt: { $lte: now, $gte: new Date(now.getTime() - ENDED_DAYS * DAY_MS) } }),
};
const SORTS = { active: { createdAt: -1 }, ending: { endedAt: 1, "termination.effectiveAt": 1 }, pending: { createdAt: 1 }, ended: { endedAt: -1 } };
const pendingLateFilter = (now) => ({ ...FILTERS.pending(), createdAt: { $lt: new Date(now.getTime() - PENDING_LATE_DAYS * DAY_MS) } });

const serverError = (res, err) => {
  console.error("admin missions", err);
  return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
};

// Versements contestés encore ouverts : aucun versement reçu depuis pour la même échéance.
async function openDisputes(now = new Date()) {
  const disputed = await SalaryPayment.find({ status: "disputed", disputedAt: { $gte: new Date(now.getTime() - DISPUTE_DAYS * DAY_MS) } })
    .sort({ disputedAt: -1 }).limit(200).lean();
  if (!disputed.length) return [];
  const received = await SalaryPayment.find({ status: "received", contractId: { $in: [...new Set(disputed.map((p) => String(p.contractId)))] } })
    .select("contractId dueDate").lean();
  const settled = new Set(received.map((p) => `${p.contractId}|${p.dueDate}`));
  const seen = new Set();
  const open = [];
  for (const p of disputed) { // la plus récente contestation d'une échéance suffit
    const key = `${p.contractId}|${p.dueDate}`;
    if (settled.has(key) || seen.has(key)) continue;
    seen.add(key);
    open.push(p);
  }
  return open.reverse(); // les plus anciennes d'abord
}

// Compteurs pour « Aujourd'hui ».
async function todayCounts(now = new Date()) {
  const [disputes, pendingLate] = await Promise.all([openDisputes(now), Contract.countDocuments(pendingLateFilter(now))]);
  return { salaryDisputes: disputes.length, missionsPending: pendingLate, pendingDays: PENDING_LATE_DAYS };
}

async function partiesOf(contracts) {
  const ids = [...new Set(contracts.flatMap((c) => [c.family, c.provider]).filter(Boolean).map(String))];
  const users = ids.length ? await User.find({ _id: { $in: ids } }).select("firstName lastName role").lean() : [];
  const byId = new Map(users.map((u) => [String(u._id), { _id: u._id, name: `${u.firstName || ""} ${u.lastName || ""}`.trim() || "Sans nom", role: u.role }]));
  return (oid) => (oid ? byId.get(String(oid)) || { _id: oid, name: "Compte supprimé", role: null } : null);
}

function missionItem(c, party, invoice, now) {
  const t = c.termination;
  const effective = c.endedAt || t?.effectiveAt || null;
  const item = {
    contractId: c._id, offerId: c.offerId, reference: c.terms?.reference || null,
    family: party(c.family), provider: party(c.provider),
    serviceType: c.terms?.serviceType || null, agreedPrice: c.terms?.agreedPrice || null, unit: c.terms?.unit || null,
    startDate: c.terms?.startDate || null, createdAt: c.createdAt || null, state: stateOf(c, now),
    confirmed: { family: !!c.acceptedAt?.family, provider: !!c.acceptedAt?.provider },
    pendingDays: c.createdAt ? Math.floor((now - new Date(c.createdAt)) / DAY_MS) : null,
    end: t || c.endedAt ? {
      mode: t?.mode || null, status: t?.status || null, by: t?.by || c.endedBy || null,
      reason: t?.reason || c.endReason || null, reasonLabel: REASON_LABELS[t?.reason] || null,
      noticeDays: t?.noticeDays ?? null, requestedAt: t?.requestedAt || null,
      effectiveAt: effective, lastDay: lastDayOf(effective), endReason: c.endReason || null,
    } : null,
  };
  if (invoice) {
    item.guarantee = {
      until: invoice.guaranteeUntil || null, used: !!invoice.guaranteeUsedAt,
      possible: replacementAllowed(invoice, c, now), replacementOfferId: invoice.replacementOfferId || null,
    };
  }
  return item;
}

async function countsAll(now) {
  const [active, ending, pending, ended, disputes] = await Promise.all([
    ...["active", "ending", "pending", "ended"].map((v) => Contract.countDocuments(FILTERS[v](now))),
    openDisputes(now),
  ]);
  return { counts: { active, ending, pending, ended, disputes: disputes.length }, disputes };
}

// ================================
// LISTE : en cours, fins en cours, à confirmer, salaires contestés, terminées
// ================================
router.get("/", async (req, res) => {
  try {
    const now = new Date();
    const view = VIEWS.includes(req.query.view) ? req.query.view : "active";
    const { counts, disputes } = await countsAll(now);
    const page = pageOf(req);

    if (view === "disputes") {
      const list = disputes.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
      const hasMore = disputes.length > page * PAGE_SIZE;
      const contracts = list.length ? await Contract.find({ _id: { $in: list.map((p) => p.contractId) } }).lean() : [];
      const party = await partiesOf(contracts);
      const byId = new Map(contracts.map((c) => [String(c._id), c]));
      const items = list.filter((p) => byId.has(String(p.contractId))).map((p) => ({
        ...missionItem(byId.get(String(p.contractId)), party, null, now),
        dispute: {
          _id: p._id, dueDate: p.dueDate, periodFrom: p.periodFrom || null, periodTo: p.periodTo || null, amount: p.amount,
          method: p.method, paidOn: p.paidOn, disputedAt: p.disputedAt, message: p.disputeMessage || "",
          ageDays: p.disputedAt ? Math.floor((now - new Date(p.disputedAt)) / DAY_MS) : null,
        },
      }));
      return res.json({ view, counts, items, page, hasMore, endedDays: ENDED_DAYS, pendingDays: PENDING_LATE_DAYS });
    }

    const { items: contracts, hasMore } = cut(await paged(Contract.find(FILTERS[view](now)).sort(SORTS[view]), page).lean());
    const party = await partiesOf(contracts);
    // Garantie de remplacement : utile pour les fins (en cours ou passées).
    let invoices = new Map();
    if ((view === "ended" || view === "ending") && contracts.length) {
      const list = await Invoice.find({ _id: { $in: contracts.map((c) => c.invoiceId) } }).select("status guaranteeUntil guaranteeUsedAt replacementOfferId").lean();
      invoices = new Map(list.map((i) => [String(i._id), i]));
    }
    const items = contracts.map((c) => missionItem(c, party, invoices.get(String(c.invoiceId)) || null, now));
    return res.json({ view, counts, items, page, hasMore, endedDays: ENDED_DAYS, pendingDays: PENDING_LATE_DAYS });
  } catch (err) {
    return serverError(res, err);
  }
});

module.exports = router;
module.exports.todayCounts = todayCounts;
module.exports.openDisputes = openDisputes;
module.exports.VIEWS = VIEWS;
module.exports.partiesOf = partiesOf;
