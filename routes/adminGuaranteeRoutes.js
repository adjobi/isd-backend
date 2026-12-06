// Espace ISD : suivi des garanties de remplacement.
// Monté sous /api/admin/guarantees, derrière auth + adminOnly (routes/adminRoutes.js).
// - unused : mission arrêtée (ou qui s'arrête) alors que la garantie est encore utilisable et non utilisée ;
// - replacing : offres de remplacement encore ouvertes (l'équipe peut proposer des prestataires) ;
// - expiring : missions en cours dont la garantie se termine dans EXPIRING_DAYS jours.
// Règle de la garantie : services/engagement.js (replacementAllowed). Aucune coordonnée, aucun montant.
const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const Invoice = require("../models/Invoice");
const Contract = require("../models/Contract");
const Offer = require("../models/Offer");
const AdminLog = require("../models/AdminLog");
const Notification = require("../models/Notification");
const { requireRight } = require("../middleware/admin");
const { replacementAllowed, REASON_LABELS } = require("../services/engagement");
const { partiesOf } = require("./adminMissionRoutes");
const { pageOf, PAGE_SIZE } = require("../utils/paging");

const DAY_MS = 24 * 3600 * 1000;
const EXPIRING_DAYS = 7;
const LOOKBACK_DAYS = 60; // garanties terminées depuis plus longtemps : hors suivi
const REPLACING_EMPTY_DAYS = 2; // remplacement sans candidature depuis plus de 2 jours : à suivre
const NOTIFY_GAP_MS = 7 * DAY_MS;
const MAX_SCAN = 500;
const VIEWS = ["unused", "replacing", "expiring"];
const ENDING = ["notified", "immediate", "accepted"];
const daysBetween = (a, b) => Math.floor((a - new Date(b)) / DAY_MS);

const NOTICE = {
  title: "Votre garantie de remplacement",
  message: "Message de l'équipe ISD : votre mission s'est arrêtée pendant la garantie ISD. Vous pouvez demander un remplacement gratuit depuis la mission : votre offre est republiée et la prochaine mise en relation est offerte.",
};

// Mission arrêtée, ou qui s'arrête (préavis, arrêt immédiat, fin d'un commun accord), hors remplacement.
const stopping = (c) => c.endReason !== "replacement" && (!!c.endedAt || ENDING.includes(c.termination?.status));

const serverError = (res, err) => {
  console.error("admin guarantees", err);
  return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
};

// Garanties non utilisées des factures réglées récentes, avec leur contrat.
async function openGuarantees(now) {
  const invoices = await Invoice.find({ status: "paid", guaranteeUsedAt: null, guaranteeUntil: { $gte: new Date(now - LOOKBACK_DAYS * DAY_MS) } })
    .select("status guaranteeUntil guaranteeUsedAt offerId").sort({ guaranteeUntil: 1 }).limit(MAX_SCAN).lean();
  if (!invoices?.length) return [];
  const contracts = await Contract.find({ invoiceId: { $in: invoices.map((i) => i._id) } })
    .select("offerId invoiceId family provider terms endedAt endReason endedBy termination createdAt").lean();
  const byInvoice = new Map((contracts || []).map((c) => [String(c.invoiceId), c]));
  return invoices.map((inv) => ({ inv, c: byInvoice.get(String(inv._id)) })).filter((x) => x.c);
}

const unusedOf = (rows, now) => rows.filter(({ inv, c }) => stopping(c) && replacementAllowed(inv, c, now));
const expiringOf = (rows, now) => rows.filter(({ inv, c }) => !stopping(c) && new Date(inv.guaranteeUntil) > now
  && new Date(inv.guaranteeUntil) <= new Date(now.getTime() + EXPIRING_DAYS * DAY_MS));

async function replacingOffers() {
  return (await Offer.find({ replacementOf: { $ne: null }, status: "open" })
    .select("replacementOf serviceType city createdAt applications invitations").sort({ createdAt: 1 }).limit(MAX_SCAN).lean()) || [];
}

// Dernière relance de l'équipe par contrat.
async function lastNotices(contractIds) {
  if (!contractIds.length) return new Map();
  const logs = await AdminLog.find({ action: "guarantee_notified", "details.contractId": { $in: contractIds.map(String) } })
    .sort({ createdAt: -1 }).select("details createdAt").lean();
  const m = new Map();
  for (const l of logs || []) if (!m.has(String(l.details?.contractId))) m.set(String(l.details?.contractId), l.createdAt);
  return m;
}

async function todayCounts(now = new Date()) {
  const [rows, offers] = await Promise.all([openGuarantees(now), replacingOffers()]);
  const unused = unusedOf(rows, now);
  const notices = await lastNotices(unused.map(({ c }) => c._id));
  const toNotify = unused.filter(({ c }) => { const at = notices.get(String(c._id)); return !at || now - new Date(at) >= NOTIFY_GAP_MS; }).length;
  const empty = offers.filter((o) => !(o.applications || []).length && now - new Date(o.createdAt) >= REPLACING_EMPTY_DAYS * DAY_MS).length;
  return { guaranteesToFollow: toNotify + empty };
}

function endInfo(c) {
  const t = c.termination;
  if (!t && !c.endedAt) return null;
  return {
    by: t?.by || c.endedBy || null, mode: t?.mode || null, status: t?.status || null,
    reasonLabel: REASON_LABELS[t?.reason] || null, effectiveAt: c.endedAt || t?.effectiveAt || null,
  };
}

// ================================
// LISTE
// ================================
router.get("/", async (req, res) => {
  try {
    const now = new Date();
    const view = VIEWS.includes(req.query.view) ? req.query.view : "unused";
    const page = pageOf(req);
    const [rows, offers] = await Promise.all([openGuarantees(now), replacingOffers()]);
    const unused = unusedOf(rows, now);
    const expiring = expiringOf(rows, now);
    const counts = { unused: unused.length, replacing: offers.length, expiring: expiring.length };
    const slice = (list) => list.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    const hasMore = (list) => list.length > page * PAGE_SIZE;

    let items;
    let more;
    if (view === "replacing") {
      const pageOffers = slice(offers);
      more = hasMore(offers);
      const contracts = pageOffers.length ? await Contract.find({ offerId: { $in: pageOffers.map((o) => o.replacementOf) } })
        .select("offerId family provider terms endedAt endReason endedBy termination").lean() : [];
      const byOffer = new Map((contracts || []).map((c) => [String(c.offerId), c]));
      const party = await partiesOf(contracts || []);
      items = pageOffers.map((o) => {
        const c = byOffer.get(String(o.replacementOf)) || null;
        return {
          contractId: c?._id || null, offerId: o.replacementOf, reference: c?.terms?.reference || null, serviceType: o.serviceType,
          family: c ? party(c.family) : null, provider: c ? party(c.provider) : null,
          replacement: {
            offerId: o._id, serviceType: o.serviceType, city: o.city || null, createdAt: o.createdAt, ageDays: daysBetween(now, o.createdAt),
            applications: (o.applications || []).length, invitations: (o.invitations || []).length,
          },
        };
      });
    } else {
      const list = view === "unused" ? unused : expiring;
      const pageRows = slice(list);
      more = hasMore(list);
      const party = await partiesOf(pageRows.map(({ c }) => c));
      const notices = view === "unused" ? await lastNotices(pageRows.map(({ c }) => c._id)) : new Map();
      items = pageRows.map(({ inv, c }) => {
        const at = notices.get(String(c._id)) || null;
        return {
          contractId: c._id, offerId: c.offerId, reference: c.terms?.reference || null, serviceType: c.terms?.serviceType || null,
          family: party(c.family), provider: party(c.provider), guaranteeUntil: inv.guaranteeUntil,
          daysLeft: Math.max(0, Math.ceil((new Date(inv.guaranteeUntil) - now) / DAY_MS)), end: endInfo(c),
          ...(view === "unused" ? { notifiedAt: at, canNotify: !at || now - new Date(at) >= NOTIFY_GAP_MS } : {}),
        };
      });
    }
    return res.json({ view, counts, items, page, hasMore: more, days: { expiring: EXPIRING_DAYS } });
  } catch (err) {
    return serverError(res, err);
  }
});

// ================================
// PRÉVENIR LA FAMILLE (Administrateur, Modération)
// ================================
router.post("/:contractId/notify", requireRight("followUp"), async (req, res) => {
  try {
    const id = req.params.contractId;
    if (!mongoose.isValidObjectId(id)) return res.status(404).json({ message: "Mission introuvable" });
    const now = new Date();
    const c = await Contract.findById(id).select("offerId invoiceId family endedAt endReason endedBy termination").lean();
    if (!c) return res.status(404).json({ message: "Mission introuvable" });
    const inv = await Invoice.findById(c.invoiceId).select("status guaranteeUntil guaranteeUsedAt").lean();
    if (!stopping(c) || !replacementAllowed(inv, c, now)) {
      return res.status(409).json({ message: "La garantie n'est plus utilisable pour cette mission (déjà utilisée, terminée, ou mission toujours en cours)." });
    }
    const recent = await AdminLog.findOne({ action: "guarantee_notified", "details.contractId": String(id), createdAt: { $gt: new Date(now - NOTIFY_GAP_MS) } }).select("createdAt").lean();
    if (recent) return res.status(429).json({ message: "La famille a déjà été prévenue il y a moins de 7 jours." });
    try {
      await Notification.create({ userId: c.family, type: "system_alert", ...NOTICE, metadata: { kind: "guarantee_notice", offerId: String(c.offerId) } });
    } catch (err) {
      console.error("garantie (notification)", err.message);
      return res.status(500).json({ message: "Notification non envoyée. Réessayez." });
    }
    try {
      await AdminLog.create({ admin: req.user.id, action: "guarantee_notified", ip: req.ip || "", details: { contractId: String(id), offerId: String(c.offerId), userId: String(c.family) } });
    } catch (err) {
      console.error("journal admin guarantee_notified", err.message);
    }
    return res.json({ message: "La famille est prévenue.", notifiedAt: now });
  } catch (err) {
    return serverError(res, err);
  }
});

module.exports = router;
module.exports.todayCounts = todayCounts;
module.exports.NOTICE = NOTICE;
