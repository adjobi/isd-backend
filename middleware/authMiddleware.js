const jwt = require("jsonwebtoken");
const { touchUser } = require("../services/audience");
const sanctions = require("../services/sanctions");

module.exports = async (req, res, next) => {
  let decoded;
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader) {
      return res.status(401).json({ message: "Token manquant" });
    }

    const token = authHeader.split(" ")[1];

    if (!token) {
      return res.status(401).json({ message: "Token invalide" });
    }

    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch (error) {
    return res.status(401).json({ message: "Session expirée : reconnectez-vous." });
  }

  // Compte fermé (banni) : jetons existants refusés. État relu au plus toutes les 30 s
  // (services/sanctions.js) ; une panne de base ne bloque jamais la requête.
  const status = await sanctions.getStatus(decoded.id);
  if (status?.bannedAt) {
    return res.status(401).json({ code: "banned", message: sanctions.BANNED_MESSAGE });
  }
  // Compte supprimé : son ancien jeton ne vaut plus rien (même cache de 30 s, aucune activité comptée).
  if (status?.deleted) {
    return res.status(401).json({ code: "account_deleted", message: sanctions.DELETED_MESSAGE });
  }
  req.user = decoded;
  req.sanction = status || null;
  touchUser(decoded); // activité du jour (rétention), une écriture par compte et par jour

  return next();
};
