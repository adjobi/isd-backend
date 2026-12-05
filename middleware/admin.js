// Réservé aux administrateurs ISD (droit relu en base à chaque requête, jamais pris du jeton).
// Session d'administration courte : un jeton de plus de 12 h ne donne plus accès à l'Espace ISD,
// même s'il reste valide pour le reste de l'app (on redemande le mot de passe).
// Double authentification obligatoire en production (voir services/twoFactor.js).
const User = require("../models/User");
const { adminRequires2fa } = require("../services/twoFactor");
const { roleOf, can } = require("../services/teamRoles");

const ADMIN_SESSION_SECONDS = 12 * 60 * 60;

module.exports = async (req, res, next) => {
  try {
    const age = Math.floor(Date.now() / 1000) - (req.user?.iat || 0);
    if (age > ADMIN_SESSION_SECONDS) {
      return res.status(401).json({ message: "Session d'administration expirée : reconnectez-vous." });
    }
    const user = await User.findById(req.user.id).select("isAdmin twoFactorEnabled adminRole").lean();
    if (!user?.isAdmin) return res.status(403).json({ message: "Accès réservé à l'équipe ISD." });
    // Double authentification : activée → la session doit avoir été ouverte avec le code ;
    // pas encore activée → refus en production (l'app propose de l'activer).
    if (user.twoFactorEnabled && !req.user.mfa) {
      return res.status(401).json({ code: "2FA_REQUIRED", message: "Reconnectez-vous avec le code de votre application d'authentification." });
    }
    if (!user.twoFactorEnabled && adminRequires2fa()) {
      return res.status(403).json({ code: "2FA_SETUP_REQUIRED", message: "Activez la double authentification pour accéder à l'Espace ISD." });
    }
    req.adminRole = roleOf(user);
    return next();
  } catch (err) {
    console.error("admin", err);
    return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
  }
};

module.exports.ADMIN_SESSION_SECONDS = ADMIN_SESSION_SECONDS;

// Action réservée à un droit du rôle (après le middleware ci-dessus) : 403 sinon.
const ROLE_REFUSED = "Votre rôle dans l'équipe ne permet pas cette action. Demandez à un administrateur.";
module.exports.requireRight = (right) => (req, res, next) => (can(req.adminRole, right)
  ? next()
  : res.status(403).json({ code: "ROLE_FORBIDDEN", message: ROLE_REFUSED }));
module.exports.ROLE_REFUSED = ROLE_REFUSED;
