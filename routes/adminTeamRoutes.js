// Espace ISD : activité de l'équipe (Administrateur seulement, droit teamActivity).
// Monté sous /api/admin/team-activity (routes/adminRoutes.js, derrière auth + adminOnly).
// Calculé à partir du journal de l'équipe (AdminLog) et des demandes d'aide (SupportRequest) :
// aucune donnée nouvelle collectée. Ni email ni téléphone des membres : nom et rôle seulement.
const express = require("express");
const router = express.Router();
const User = require("../models/User");
const AdminLog = require("../models/AdminLog");
const SupportRequest = require("../models/SupportRequest");
const { requireRight } = require("../middleware/admin");
const { range, PERIODS } = require("../services/stats");
const { roleOf, ROLE_LABELS } = require("../services/teamRoles");

const HOUR_MS = 3600 * 1000;
const FAST_HOURS = 24;
const MAX_REQUESTS = 5000;

// Familles d'actions (les actions absentes comptent seulement dans le total).
const CATEGORIES = {
  support: ["support_replied", "support_closed", "support_template_saved", "support_template_deleted"],
  payments: ["payment_confirmed", "payment_rejected", "payment_reminded", "received_payment_created", "received_payment_updated", "received_payment_deleted",
    "receipt_uploaded", "statement_uploaded", "statement_imported", "invoice_offered", "invoice_cancelled", "pricing_updated", "export_downloaded"],
  moderation: ["identity_approved", "identity_rejected", "photo_approved", "photo_rejected", "report_handled", "review_hidden", "review_shown",
    "user_banned", "user_unbanned", "restriction_lifted", "deletion_suspended", "deletion_resumed", "offer_removed", "offer_restored"],
  followUp: ["offer_reminded", "provider_nudged", "family_nudged", "offer_invited", "guarantee_notified", "availability_nudged"],
  notes: ["note_added", "note_reminder_done"],
  sensitive: ["identity_viewed", "contract_viewed", "payment_proof_viewed", "payment_receipt_viewed", "user_viewed", "blocklist_checked", "chat_viewed", "chat_blocked_revealed"],
};
const CATEGORY_OF = Object.fromEntries(Object.entries(CATEGORIES).flatMap(([k, list]) => list.map((a) => [a, k])));
const emptyCounts = () => Object.fromEntries(Object.keys(CATEGORIES).map((k) => [k, 0]));

const median = (list) => {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  const v = s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  return Math.round(v * 10) / 10;
};

// Première réponse de l'équipe à une demande : ancienne réponse unique, sinon premier message de l'équipe.
function firstReply(r) {
  if (r.reply?.at) return { at: r.reply.at, by: r.reply.by || null };
  const m = (r.thread || []).find((x) => x.from === "team");
  return m ? { at: m.at, by: m.by || null } : null;
}

// Délais de première réponse (heures) des demandes reçues sur la période.
function supportStats(requests) {
  const delays = [];
  const byMember = new Map();
  for (const r of requests) {
    const first = firstReply(r);
    if (!first) continue;
    const h = Math.max(0, (new Date(first.at) - new Date(r.createdAt)) / HOUR_MS);
    delays.push(h);
    if (first.by) {
      const k = String(first.by);
      if (!byMember.has(k)) byMember.set(k, []);
      byMember.get(k).push(h);
    }
  }
  return {
    team: {
      received: requests.length, answered: delays.length, medianHours: median(delays),
      fastShare: delays.length ? Math.round((delays.filter((h) => h <= FAST_HOURS).length / delays.length) * 100) : null,
    },
    byMember,
  };
}

router.get("/", requireRight("teamActivity"), async (req, res) => {
  try {
    const now = new Date();
    const period = PERIODS[req.query.period] ? req.query.period : "30d";
    const r = range(period, now);
    const [members, grouped, lastAll, requests, pending] = await Promise.all([
      User.find({ isAdmin: true }).select("firstName lastName adminRole").lean(),
      AdminLog.aggregate([
        { $match: { createdAt: { $gte: r.start, $lt: r.end } } },
        { $group: { _id: { admin: "$admin", action: "$action" }, n: { $sum: 1 } } },
      ]),
      AdminLog.aggregate([{ $match: { admin: { $ne: null } } }, { $group: { _id: "$admin", last: { $max: "$createdAt" } } }]),
      SupportRequest.find({ createdAt: { $gte: r.start, $lt: r.end } }).select("createdAt reply thread").limit(MAX_REQUESTS).lean(),
      SupportRequest.countDocuments({ status: "open" }),
    ]);

    const counts = new Map();
    let automatic = 0;
    for (const g of grouped || []) {
      const admin = g._id?.admin ? String(g._id.admin) : null;
      if (!admin) { if (g._id?.action === "payment_auto_validated") automatic += g.n; continue; }
      if (!counts.has(admin)) counts.set(admin, { total: 0, byCategory: emptyCounts() });
      const c = counts.get(admin);
      c.total += g.n;
      const cat = CATEGORY_OF[g._id.action];
      if (cat) c.byCategory[cat] += g.n;
    }
    const lastOf = new Map((lastAll || []).map((x) => [String(x._id), x.last]));
    const support = supportStats(requests || []);

    const items = (members || []).map((m) => {
      const k = String(m._id);
      const c = counts.get(k) || { total: 0, byCategory: emptyCounts() };
      const firsts = support.byMember.get(k) || [];
      const role = roleOf(m);
      return {
        _id: m._id, name: `${m.firstName || ""} ${m.lastName || ""}`.trim() || "Sans nom", role, roleLabel: ROLE_LABELS[role],
        lastActionAt: lastOf.get(k) || null, total: c.total, byCategory: c.byCategory,
        support: { firstReplies: firsts.length, medianHours: median(firsts) },
      };
    }).sort((a, b) => b.total - a.total || String(a.name).localeCompare(b.name, "fr"));

    return res.json({
      period, start: r.start, end: r.end, members: items, automatic,
      support: { ...support.team, pending, fastHours: FAST_HOURS },
    });
  } catch (err) {
    console.error("admin team activity", err);
    return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
  }
});

module.exports = router;
module.exports.CATEGORIES = CATEGORIES;
module.exports.firstReply = firstReply;
module.exports.median = median;
