// Données publiques du site vitrine (sans compte) : profils anonymisés, avis et chiffres réels.
// Jamais de téléphone, d'email ni de nom complet : les coordonnées restent réservées à la mise
// en relation payée. La photo n'est montrée que si le prestataire l'a accepté (photoPublic).
const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const User = require("../models/User");
const MissionReview = require("../models/MissionReview");
const { shortName } = require("../services/reviews");
const { getPricing, launchActive } = require("../services/pricing");
const { containsChatContact, maskForDisplay: maskContacts, onlyMasks } = require("../validators/contact");
const { recordVisit } = require("../services/audience");
const { contactInfo } = require("./supportRoutes");

const SERVICES = ["nanny", "tutor"];
const publicLimiter = require("../middleware/rateLimit")({ windowMs: 60 * 1000, max: 120, message: "Trop de requêtes. Réessayez dans une minute." });
router.use(publicLimiter);
const MAX_LIMIT = 24;
const CACHE_MS = 60 * 1000;
const cache = new Map();

// Petite mise en cache : la vitrine est la page la plus vue, la base n'a pas à suivre chaque visite.
async function cached(key, compute) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = await compute();
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return value;
}
const clearCache = () => cache.clear();

const clean = (v) => (typeof v === "string" ? v.trim().replace(/\s+/g, " ") : "");
const excerpt = (text, max = 160) => {
  const t = clean(text);
  if (!t || containsChatContact(t)) return "";
  return t.length > max ? `${t.slice(0, max - 1).replace(/\s+\S*$/, "")}…` : t;
};
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Profil tel que montré au public.
function publicProfile(u) {
  return {
    id: String(u._id),
    firstName: clean(u.firstName).split(" ")[0],
    initial: clean(u.lastName).charAt(0).toUpperCase(),
    serviceType: u.serviceType || (u.role === "tutor" ? "tutor" : "nanny"),
    commune: maskContacts(clean(u.commune)),
    city: maskContacts(clean(u.city)),
    subjects: (u.subjects || []).map(maskContacts).filter((s) => !onlyMasks(s)).slice(0, 4),
    skills: (u.skills || []).filter((s) => !containsChatContact(s)).slice(0, 4),
    pricingType: u.pricingType || null,
    pricingAmount: Number(u.pricingAmount) || null,
    photo: u.photoPublic && u.photoUpdatedAt && u.photoStatus !== "pending_review" ? `/api/public/providers/${u._id}/photo?v=${new Date(u.photoUpdatedAt).getTime().toString(36)}` : null,
    rating: Number(u.rating) || 0,
    reviewCount: Number(u.reviewCount) || 0,
    available: (u.availability || "available") === "available",
    verified: !!u.isVerified,
    bio: excerpt(maskContacts(u.bio || "")),
    since: u.createdAt,
  };
}

const providerFilter = (service, commune) => {
  // Comptes fermés ou en attente de décision (anti-fraude) : jamais montrés.
  const f = { role: { $in: service ? [service] : SERVICES }, bannedAt: null, banPending: { $ne: true } };
  if (commune) f.commune = new RegExp(`^${escapeRegex(commune)}$`, "i");
  return f;
};

router.get("/providers", async (req, res) => {
  try {
    const service = SERVICES.includes(req.query.service) ? req.query.service : null;
    const commune = clean(req.query.commune).slice(0, 40);
    const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(req.query.limit, 10) || 12));
    const data = await cached(`p:${service}:${commune.toLowerCase()}:${limit}`, async () => {
      const filter = providerFilter(service, commune);
      const [list, total] = await Promise.all([
        User.find(filter)
          .select("firstName lastName role serviceType commune city subjects skills pricingType pricingAmount rating reviewCount availability isVerified bio createdAt photoPublic photoUpdatedAt photoStatus")
          .sort({ isVerified: -1, rating: -1, updatedAt: -1 })
          .limit(limit)
          .lean(),
        User.countDocuments(filter),
      ]);
      return { total, providers: list.map(publicProfile) };
    });
    res.set("Cache-Control", "public, max-age=60");
    return res.json(data);
  } catch (err) {
    console.error("public providers", err);
    return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
  }
});

// Photo d'un prestataire qui a accepté qu'elle soit publique. Adresse versionnée (?v=) :
// mise en cache longue, une nouvelle photo change l'adresse.
router.get("/providers/:id/photo", async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(404).end();
    const u = await User.findOne({ _id: req.params.id, role: { $in: SERVICES }, photoPublic: true, photoStatus: { $ne: "pending_review" }, bannedAt: null, banPending: { $ne: true } }).select("photo").lean();
    const m = u && /^data:image\/(jpeg|png);base64,(.+)$/.exec(u.photo || "");
    if (!m) return res.status(404).end();
    res.set({ "Content-Type": `image/${m[1]}`, "Cache-Control": "public, max-age=604800", "X-Content-Type-Options": "nosniff" });
    return res.send(Buffer.from(m[2], "base64"));
  } catch (err) {
    console.error("public photo", err);
    return res.status(500).end();
  }
});

// Avis publiés d'un prestataire (fiche vue par une famille) : moyenne, nombre, derniers commentaires.
// Nom de la famille réduit au prénom et à l'initiale ; coordonnées masquées dans les commentaires.
const PROVIDER_REVIEWS = 10;
router.get("/providers/:id/reviews", async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(404).json({ message: "Prestataire introuvable" });
    const id = req.params.id;
    const data = await cached(`pr:${id}`, async () => {
      const provider = await User.findOne({ _id: id, ...providerFilter(null, "") }).select("_id").lean();
      if (!provider) return null;
      const oid = new mongoose.Types.ObjectId(id);
      const [list, stats] = await Promise.all([
        MissionReview.find({ provider: id, status: "published", comment: { $nin: ["", null] } })
          .sort({ createdAt: -1 }).limit(PROVIDER_REVIEWS).populate("family", "firstName lastName").lean(),
        MissionReview.aggregate([
          { $match: { provider: oid, status: "published" } },
          { $group: { _id: null, avg: { $avg: "$rating" }, n: { $sum: 1 } } },
        ]),
      ]);
      return {
        total: stats[0]?.n || 0,
        average: stats[0] ? Math.round(stats[0].avg * 10) / 10 : 0,
        reviews: (list || []).filter((r) => r.family && !onlyMasks(maskContacts(r.comment || ""))).map((r) => ({
          rating: r.rating,
          comment: maskContacts(r.comment || ""),
          family: shortName(r.family),
          date: r.createdAt,
        })),
      };
    });
    if (!data) return res.status(404).json({ message: "Prestataire introuvable" });
    res.set("Cache-Control", "public, max-age=60");
    return res.json(data);
  } catch (err) {
    console.error("public provider reviews", err);
    return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
  }
});

// Derniers avis publiés des familles (avec un commentaire), pour la vitrine.
router.get("/reviews", async (req, res) => {
  try {
    const service = SERVICES.includes(req.query.service) ? req.query.service : null;
    const limit = Math.min(12, Math.max(1, parseInt(req.query.limit, 10) || 6));
    const data = await cached(`r:${service}:${limit}`, async () => {
      const filter = { status: "published", comment: { $nin: ["", null] } };
      // (un ancien avis réduit à rien par le masquage est retiré de la liste plus bas)
      if (service) filter.serviceType = service;
      const [list, stats] = await Promise.all([
        MissionReview.find(filter).sort({ createdAt: -1 }).limit(limit)
          .populate("family", "firstName lastName").populate("provider", "firstName lastName commune").lean(),
        MissionReview.aggregate([
          { $match: { status: "published", ...(service ? { serviceType: service } : {}) } },
          { $group: { _id: null, avg: { $avg: "$rating" }, n: { $sum: 1 } } },
        ]),
      ]);
      return {
        total: stats[0]?.n || 0,
        average: stats[0] ? Math.round(stats[0].avg * 10) / 10 : 0,
        reviews: list.filter((r) => r.family && r.provider && maskContacts(r.comment || "").trim()).map((r) => ({
          rating: r.rating,
          comment: maskContacts(r.comment || ""), // anciens avis : coordonnées jamais affichées
          serviceType: r.serviceType,
          family: shortName(r.family),
          provider: shortName(r.provider),
          commune: clean(r.provider.commune),
          date: r.createdAt,
        })),
      };
    });
    res.set("Cache-Control", "public, max-age=60");
    return res.json(data);
  } catch (err) {
    console.error("public reviews", err);
    return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
  }
});

// Chiffres réels pour la vitrine : prestataires par service et par commune, tarifs ISD.
// Mesure d'audience anonyme (site vitrine et app) : sans cookie, sans IP conservée.
router.post("/visit", async (req, res) => {
  try {
    await recordVisit({ body: req.body, ip: req.ip || "", ua: req.get("user-agent") || "", host: req.get("host") });
  } catch (err) {
    console.error("POST /public/visit", err.message);
  }
  return res.status(204).end();
});

// Moyens de contacter l'équipe ISD (écran « Aide et contact » de l'app).
router.get("/contact", (req, res) => res.json(contactInfo()));

router.get("/summary", async (req, res) => {
  try {
    const data = await cached("summary", async () => {
      const [byCommune, pricing] = await Promise.all([
        User.aggregate([
          { $match: { role: { $in: SERVICES } } },
          { $group: { _id: { role: "$role", commune: "$commune" }, n: { $sum: 1 } } },
        ]),
        getPricing(),
      ]);
      const totals = { nanny: 0, tutor: 0 };
      const communes = {};
      for (const row of byCommune) {
        const { role, commune } = row._id;
        totals[role] += row.n;
        const key = clean(commune);
        if (!key) continue;
        communes[key] = communes[key] || { nanny: 0, tutor: 0 };
        communes[key][role] += row.n;
      }
      return {
        totals,
        communes,
        pricing: {
          ratePercent: Math.round((pricing.rate || 0) * 100),
          minFee: pricing.minFee,
          shortFlat: pricing.shortFlat,
          guaranteeDays: pricing.guaranteeDays,
          launch: launchActive(pricing) ? { discountPercent: Math.round(pricing.launchDiscount * 100), until: pricing.launchUntil } : null,
        },
      };
    });
    res.set("Cache-Control", "public, max-age=60");
    return res.json(data);
  } catch (err) {
    console.error("public summary", err);
    return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
  }
});

module.exports = router;
module.exports.clearCache = clearCache;
module.exports.publicLimiter = publicLimiter;
module.exports.publicProfile = publicProfile;
