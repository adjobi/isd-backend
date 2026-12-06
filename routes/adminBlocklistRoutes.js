// Espace ISD : vérifier si un téléphone ou un email est dans la liste d'interdiction.
// Monté sous /api/admin/blocklist (routes/adminRoutes.js, derrière auth + adminOnly).
// Même normalisation et même empreinte qu'à l'inscription (services/blocklist.js) : la réponse
// est exactement celle que verrait la personne. La liste n'est jamais listée ni montrée en clair ;
// la valeur cherchée n'est ni conservée ni journalisée (ni elle, ni son empreinte).
const express = require("express");
const router = express.Router();
const User = require("../models/User");
const Blocklist = require("../models/Blocklist");
const AdminLog = require("../models/AdminLog");
const { requireRight } = require("../middleware/admin");
const blocklist = require("../services/blocklist");

const MAX_PER_HOUR = 30;
const HOUR_MS = 3600 * 1000;
const MAX_LENGTH = 120;
const LABEL = { phone: "Ce numéro", email: "Cet email" };

const readValue = (v) => (typeof v === "string" ? v.trim() : v === undefined || v === null ? "" : null);

router.post("/check", requireRight("moderation"), async (req, res) => {
  try {
    const phone = readValue(req.body?.phone);
    const email = readValue(req.body?.email);
    const errors = {};
    if (phone === null || (phone && phone.length > MAX_LENGTH)) errors.phone = "Numéro invalide.";
    if (email === null || (email && email.length > MAX_LENGTH)) errors.email = "Email invalide.";
    if (!errors.phone && phone && !blocklist.normalizePhone(phone)) errors.phone = "Numéro illisible : au moins 8 chiffres.";
    if (!errors.email && email && !blocklist.normalizeEmail(email)) errors.email = "Email illisible : vérifiez l'adresse.";
    if (!errors.phone && !errors.email && !phone && !email) errors.phone = "Saisissez un numéro ou un email.";
    if (Object.keys(errors).length) return res.status(400).json({ message: Object.values(errors)[0], errors });

    const since = new Date(Date.now() - HOUR_MS);
    const recent = await AdminLog.countDocuments({ admin: req.user.id, action: "blocklist_checked", createdAt: { $gt: since } });
    if (recent >= MAX_PER_HOUR) return res.status(429).json({ message: `Limite atteinte : ${MAX_PER_HOUR} vérifications par heure. Réessayez plus tard.` });

    const entries = [
      ...(phone ? blocklist.entriesFor({ phone }) : []),
      ...(email ? blocklist.entriesFor({ email }) : []),
    ];
    const found = await Blocklist.find({ hash: { $in: entries.map((e) => e.hash) } }).select("hash user createdAt").lean();
    const byHash = new Map((found || []).map((f) => [f.hash, f]));
    const userIds = [...new Set((found || []).map((f) => String(f.user)))];
    const users = userIds.length ? await User.find({ _id: { $in: userIds } }).select("firstName lastName role phone email bannedAt").lean() : [];
    const userOf = new Map((users || []).map((u) => [String(u._id), u]));

    const results = entries.map((e) => {
      const hit = byHash.get(e.hash);
      if (!hit) return { kind: e.kind, blocked: false, message: `${LABEL[e.kind]} n'est pas dans la liste d'interdiction.` };
      const u = userOf.get(String(hit.user));
      // Valeur actuelle du compte fermé, ou ancienne (historique en empreintes).
      const current = !!u && blocklist.entriesFor({ [e.kind]: u[e.kind] }).some((x) => x.hash === e.hash);
      return {
        kind: e.kind, blocked: true, since: hit.createdAt, current,
        account: u ? { _id: u._id, name: `${u.firstName || ""} ${u.lastName || ""}`.trim() || "Sans nom", role: u.role, bannedAt: u.bannedAt || null } : null,
        message: `${LABEL[e.kind]} est interdit : il est lié à un compte fermé${current ? "" : " (ancienne coordonnée du compte)"}.`,
      };
    });

    try {
      await AdminLog.create({
        admin: req.user.id, action: "blocklist_checked", ip: req.ip || "",
        details: { kinds: results.map((r) => r.kind), blocked: results.filter((r) => r.blocked).map((r) => r.kind) },
      });
    } catch (err) {
      console.error("journal admin blocklist_checked", err.message);
    }
    return res.json({ results, limit: { perHour: MAX_PER_HOUR, left: Math.max(0, MAX_PER_HOUR - recent - 1) } });
  } catch (err) {
    console.error("admin blocklist check", err);
    return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
  }
});

module.exports = router;
