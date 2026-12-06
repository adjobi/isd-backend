const mongoose = require("mongoose");
const userSchema = new mongoose.Schema(
  {
    // ======================
    // AUTH
    // ======================
    role: { type: String, enum: ["family", "nanny", "tutor"], required: true },
    email: { type: String, unique: true, required: true, lowercase: true, trim: true },
    password: { type: String, required: true },
    // Droits d'administration ISD (validation des paiements, tarifs).
    // Jamais modifiable depuis l'app : uniquement par scripts/make-admin.js.
    isAdmin: { type: Boolean, default: false },
    // Rôle dans l'équipe (services/teamRoles.js) : null = administrateur. Uniquement par scripts/make-admin.js.
    adminRole: { type: String, enum: ["admin", "finance", "moderation", "viewer", null], default: null },
    // Compte dédié à l'équipe ISD (scripts/create-team-account.js) : connexion « Équipe ISD » uniquement,
    // jamais compté comme famille dans les statistiques.
    teamOnly: { type: Boolean, default: false },
    // Double authentification (code de l'application d'authentification), obligatoire pour l'Espace ISD.
    twoFactorEnabled: { type: Boolean, default: false },
    // Secrets : jamais renvoyés par les requêtes (select: false), clé chiffrée (AES-256-GCM).
    twoFactor: {
      type: new mongoose.Schema({
        secret: String,          // clé active, chiffrée
        pendingSecret: String,   // clé en cours d'activation, chiffrée
        lastStep: { type: Number, default: -1 }, // dernier code utilisé (pas de rejeu)
        recoveryCodes: { type: [String], default: [] }, // codes de secours, hachés (SHA-256)
        enabledAt: Date,
      }, { _id: false }),
      default: undefined,
      select: false,
    },

    // ======================
    // PROFILE COMMON
    // ======================
    firstName: { type: String, required: true, trim: true },
    lastName: { type: String, required: true, trim: true },
    phone: { type: String, required: true },
    city: { type: String, required: true },           // ville
    commune: { type: String, default: "" },             // ✅ commune d'habitation
    photo: { type: String, default: "" },                // ✅ photo de profil (base64 ou URL)
    photoUpdatedAt: { type: Date, default: null },       // version de la photo (adresse publique)
    photoPublic: { type: Boolean, default: false },      // prestataire : accepte que sa photo soit visible sur le site public
    // Photo dont la lecture automatique (texte, QR) a échoué : enregistrée mais jamais montrée aux
    // autres tant que l'équipe ISD ne l'a pas validée (Espace ISD › Photos à vérifier).
    photoStatus: { type: String, enum: ["ok", "pending_review"], default: "ok" },
    photoPrevious: { type: String, default: "", select: false }, // rétablie si l'équipe refuse la nouvelle
    bio: { type: String, default: "" },                  // description du profil
    values: { type: [String], default: [] },             // ✅ valeurs (ex: ponctualité, bienveillance)
    skills: { type: [String], default: [] },              // ✅ compétences (premiers secours, cuisine, etc.)

    // ======================
    // PROVIDER DATA (NANNY / TUTOR)
    // ======================
    serviceType: { type: String, enum: ["nanny", "tutor"] },
    subjects: { type: [String], default: [] },
    pricingType: { type: String, enum: ["hour", "day", "session", "month"] },
    pricingAmount: { type: Number },

    // ======================
    // CONTACTS DE CONFIANCE (nounous uniquement, services/trustContacts.js)
    // Deux proches que la famille appelle avant de confier son enfant. Jamais sélectionnés par
    // défaut (select: false) : ils ne sortent QUE par /api/trust-contacts/me (la nounou),
    // /api/payments/:offerId/trust-contacts (la famille, engagements validés) et la vue contrat admin.
    // Aucune valeur écrite pour les comptes existants (default: undefined).
    // ======================
    trustContacts: {
      type: [new mongoose.Schema({
        firstName: { type: String, required: true, trim: true, maxlength: 40 },
        lastName: { type: String, required: true, trim: true, maxlength: 40 },
        phone: { type: String, required: true },           // normalisé +225XXXXXXXXXX
        relation: { type: String, enum: ["parent", "sibling", "spouse", "uncle_aunt", "cousin", "grandparent", "former_employer", "other"], required: true },
        relationOther: { type: String, default: null, maxlength: 40 },
      })],
      default: undefined,
      select: false,
    },
    trustContactsConsentAt: { type: Date, default: null, select: false },
    trustContactsConsentVersion: { type: String, default: null, select: false }, // version du texte de consentement
    trustContactsUpdatedAt: { type: Date, default: null, select: false },

    // ======================
    // MARKETPLACE STATUS
    // ======================
    availability: { type: String, enum: ["available", "busy", "away", "holiday"], default: "available" },
    // Dernier choix (ou confirmation) du statut, dernière relance « statut à vérifier »
    // (services/availabilityCheck.js) ; dernière activité dans l'app (une écriture par jour).
    availabilityUpdatedAt: { type: Date, default: null },
    availabilityRemindedAt: { type: Date, default: null },
    lastActiveAt: { type: Date, default: null },
    rating: { type: Number, default: 0 },               // moyenne des avis publiés des familles
    reviewCount: { type: Number, default: 0 },
    isVerified: { type: Boolean, default: false },       // identité vérifiée par l'équipe ISD (routes/identityRoutes.js)
    verifiedAt: { type: Date },                           // date de la vérification ; supprimée si le nom change
    isProfileCompleted: { type: Boolean, default: false },
    lastLogin: { type: Date, default: null },
    // Jeton de notification push (future build de production) : rien n'en dépend pour l'instant.
    pushToken: { type: String, default: null, select: false },
    // Tentatives de partage de coordonnées refusées (chat, candidature, offre, profil) : jamais renvoyé
    // à l'utilisateur ; tous les 5, un signalement est créé pour l'équipe ISD (services/moderation.js).
    contactStrikes: { type: Number, default: 0, select: false },

    // ======================
    // ANTI-FRAUDE (services/sanctions.js) : compteur unifié de tentatives de partage de coordonnées
    // (chat, profil, offre, candidature, photo). Toutes les 3 tentatives : sanction suivante.
    // ======================
    fraudAttempts: { type: Number, default: 0 },
    sanctionLevel: { type: Number, default: 0 },          // 1 et 2 : restreint 72 h ; 3+ : restreint sans fin (banPending)
    restrictedUntil: { type: Date, default: null },
    banPending: { type: Boolean, default: false },        // en attente de la décision de l'équipe ISD
    bannedAt: { type: Date, default: null },              // compte fermé : connexion et jetons refusés
    // Suppression demandée par le titulaire (services/accountDeletion.js) : compte désactivé pendant
    // le délai de rétractation, puis anonymisé (deletedAt). Absent tant qu'aucune demande n'est en cours.
    deletion: {
      type: new mongoose.Schema({
        requestedAt: Date, effectiveAt: Date, reason: { type: String, default: "", maxlength: 300 },
        remindedAt: { type: Date, default: null },
        suspendedAt: { type: Date, default: null }, suspendedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
        suspendReason: { type: String, default: "", maxlength: 300 },
        blockedAt: { type: Date, default: null }, blockers: { type: [String], default: [] },
        pausedOffers: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
      }, { _id: false }),
      default: undefined,
    },
    deletedAt: { type: Date, default: null },             // compte anonymisé : plus de connexion possible
    // Historique des tentatives (extraits MASQUÉS), 50 dernières : réservé à l'équipe ISD.
    // Anciens téléphones / emails du compte, en HMAC (services/blocklist.js) : ajoutés à la liste
    // d'interdiction si le compte est fermé. Jamais en clair.
    identityHashes: {
      type: [new mongoose.Schema({ kind: String, hash: String, at: Date }, { _id: false })],
      default: [],
      select: false,
    },
    fraudLog: {
      type: [new mongoose.Schema({
        source: String, at: Date, fields: [String], excerpt: String,
      }, { _id: false })],
      default: [],
      select: false,
    },
  },
  { timestamps: true }
);
module.exports = mongoose.model("User", userSchema);
