const User = require("../models/User");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const throttle = require("../services/loginThrottle");
const twoFactor = require("../services/twoFactor");
const sanctions = require("../services/sanctions");
const blocklist = require("../services/blocklist");
const trust = require("../services/trustContacts");
const { readText, readList, readName, readPhone, newContactReport, checkSplitContact } = require("../validators/profile");
const { readSalary } = require("../validators/salary");

// Durée des sessions : 7 jours pour l'app, 12 h pour l'Espace ISD (droits d'administration).
const SESSION = "7d";
const TEAM_SESSION = "12h";
// Message unique : ne révèle jamais si l'email existe ou si c'est le mot de passe qui est faux.
const BAD_CREDENTIALS = "Email ou mot de passe incorrect.";
// Comparaison factice quand le compte n'existe pas : même temps de réponse (pas d'indice).
const DUMMY_HASH = bcrypt.hashSync("isd-compte-inexistant", 10);

// ===============================
// REGISTER (CLEAN MARKETPLACE ISD)
// ===============================
exports.register = async (req, res) => {
  try {
    const {
      firstName,
      lastName,
      email,
      password,
      role,
      phone,
      city,
      pricingType,
      pricingAmount,
      subjects,
      commune,
    } = req.body;

    // ===== Validation détaillée par champ =====
    // Mêmes lecteurs que la modification du profil (validators/profile.js) : noms (lettres, pas de
    // coordonnées), téléphone ivoirien normalisé (+225…), ville / commune / matières (numéros masqués,
    // autres coordonnées refusées). La tentative est comptée une fois le compte créé.
    const errors = {};
    const contact = newContactReport();
    const str = (v) => typeof v === "string";

    if (!["family", "nanny", "tutor"].includes(role)) errors.role = "Profil invalide";
    const cleanFirst = str(firstName) && firstName.trim() ? readName(firstName, "firstName", "Le prénom", errors, contact) : undefined;
    if (!str(firstName) || !firstName.trim()) errors.firstName = "Le prénom est obligatoire";
    const cleanLast = str(lastName) && lastName.trim() ? readName(lastName, "lastName", "Le nom", errors, contact) : undefined;
    if (!str(lastName) || !lastName.trim()) errors.lastName = "Le nom est obligatoire";
    if (!str(email) || !email.trim()) {
      errors.email = "L'email est obligatoire";
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      errors.email = "Format d'email invalide";
    }
    if (!password) {
      errors.password = "Le mot de passe est obligatoire";
    } else if (!str(password) || password.length < 8) {
      errors.password = "Le mot de passe doit contenir au moins 8 caractères";
    }
    let cleanPhone;
    if (!str(phone) || !phone.trim()) errors.phone = "Le téléphone est obligatoire";
    else cleanPhone = readPhone(phone, errors);
    let cleanCity;
    if (!str(city) || !city.trim()) errors.city = "La ville est obligatoire";
    else cleanCity = readText(city, { field: "city", min: 2, max: 60, label: "La ville", errors, contact });
    let cleanCommune = "";
    if (commune !== undefined && commune !== null && commune !== "") {
      cleanCommune = readText(commune, { field: "commune", min: 0, max: 60, label: "La commune", errors, contact });
    }
    let cleanSubjects = [];
    if (role === "tutor" && subjects !== undefined && subjects !== null) {
      cleanSubjects = readList(subjects, { field: "subjects", label: "Matières", errors, contact });
    }
    // Tarif facultatif à l'inscription : unité du rôle et fourchette réaliste (validators/salary.js).
    let cleanPricingType;
    let cleanPricingAmount;
    if (role === "nanny" || role === "tutor") {
      const units = role === "nanny" ? ["month", "day", "hour"] : ["hour", "session", "day", "month"];
      if (pricingType !== undefined && pricingType !== null && pricingType !== "") {
        if (units.includes(pricingType)) cleanPricingType = pricingType;
        else errors.pricingType = "Unité de tarif invalide";
      }
      if (pricingAmount !== undefined && pricingAmount !== null && pricingAmount !== "") {
        const r = readSalary(pricingAmount, cleanPricingType || "month", "tarif");
        if (r.error) errors.pricingAmount = r.error; else cleanPricingAmount = r.value;
      }
    }
    // Numéro réparti entre ville, commune et matières : refus.
    checkSplitContact({ data: { firstName: cleanFirst, lastName: cleanLast, city: cleanCity, commune: cleanCommune || undefined, subjects: cleanSubjects }, stored: null, fields: ["firstName", "lastName", "city", "commune", "subjects"], errors, contact });

    if (Object.keys(errors).length > 0) {
      return res.status(400).json({
        message: "Merci de corriger les champs en surbrillance",
        errors,
      });
    }

    const normalizedEmail = email.toLowerCase().trim();

    const exist = await User.findOne({ email: normalizedEmail });
    if (exist) {
      return res.status(400).json({
        message: "Un compte existe déjà avec cet email",
        errors: { email: "Cet email est déjà utilisé" },
      });
    }

    // Téléphone ou email d'un compte fermé (liste d'interdiction, valeurs normalisées) : message neutre.
    if (await blocklist.isBlocked({ phone: cleanPhone, email: normalizedEmail })) {
      return res.status(403).json({ code: "blocked_identity", message: blocklist.BLOCKED_MESSAGE });
    }

    const hashed = await bcrypt.hash(password, 10);

    const user = await User.create({
      firstName: cleanFirst,
      lastName: cleanLast,
      email: normalizedEmail,
      password: hashed,
      role,
      phone: cleanPhone,
      city: cleanCity,
      commune: cleanCommune || "",
      // Prestataire : le type de service est toujours celui du profil (jamais celui envoyé par l'app).
      ...(role !== "family" && { serviceType: role, pricingType: cleanPricingType, pricingAmount: cleanPricingAmount }),
      ...(role === "tutor" && { subjects: cleanSubjects || [] }),
      isProfileCompleted: false,
    });
    const moderation = await sanctions.moderate(user._id, contact, "register");

    const token = jwt.sign(
      { id: user._id, role: user.role },
      process.env.JWT_SECRET,
      { expiresIn: SESSION }
    );

    return res.status(201).json({
      message: "Compte créé avec succès",
      token,
      user: {
        id: user._id,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        role: user.role,
        phone: user.phone,
        city: user.city,
        commune: user.commune,
        serviceType: user.serviceType,
        pricingType: user.pricingType,
        pricingAmount: user.pricingAmount,
        subjects: user.subjects,
        availability: user.availability,
        availabilityUpdatedAt: user.availabilityUpdatedAt || null,
        isProfileCompleted: user.isProfileCompleted,
        isAdmin: !!user.isAdmin,
        ...sanctions.publicSanction(moderation ? { fraudAttempts: moderation.attempts || 1 } : user),
      },
      ...(moderation ? { moderation } : {}),
    });

  } catch (err) {
    console.error("register", err);
    return res.status(500).json({ message: "Inscription impossible pour le moment. Réessayez." });
  }
};

// ===============================
// LOGIN
// ===============================
exports.login = async (req, res) => {
  try {
    const { email, password, role } = req.body; // ✅ on récupère le rôle attendu

    if (!email || !email.trim()) {
      return res.status(400).json({
        message: "L'email est obligatoire",
        errors: { email: "L'email est obligatoire" },
      });
    }
    if (!password) {
      return res.status(400).json({
        message: "Le mot de passe est obligatoire",
        errors: { password: "Le mot de passe est obligatoire" },
      });
    }

    const normalizedEmail = email.toLowerCase().trim();
    const ip = req.ip || "inconnue";

    // Trop de tentatives : on refuse sans même vérifier le mot de passe.
    const wait = throttle.check(ip, normalizedEmail);
    if (wait) {
      res.set("Retry-After", String(wait));
      return res.status(429).json({
        message: `Trop de tentatives de connexion. Réessayez dans ${Math.ceil(wait / 60)} min.`,
      });
    }
    throttle.attempt(ip);

    const user = await User.findOne({ email: normalizedEmail });
    const match = await bcrypt.compare(String(password), user ? user.password : DUMMY_HASH);
    if (!user || !match) {
      throttle.failure(normalizedEmail);
      return res.status(401).json({ message: BAD_CREDENTIALS });
    }
    throttle.success(normalizedEmail);

    // Compte fermé par l'équipe ISD (mot de passe correct : on peut le dire).
    if (user.bannedAt) {
      return res.status(403).json({ code: "banned", message: sanctions.BANNED_MESSAGE });
    }

    // Le profil et les droits ne sont indiqués qu'après un mot de passe correct.
    // Connexion « Équipe ISD » : n'importe quel profil, mais administrateur obligatoire.
    const teamLogin = role === "team";
    if (user.teamOnly && !teamLogin) {
      return res.status(403).json({
        message: "Ce compte est réservé à l'équipe ISD : connectez-vous avec « Équipe ISD ».",
        errors: { role: "Compte de l'équipe ISD" },
      });
    }
    if (role && !teamLogin && user.role !== role) {
      return res.status(403).json({
        code: "wrong_role",
        message: `Ce compte est un compte "${user.role}". Veuillez vous connecter depuis le bon profil.`,
        errors: { role: `Ce compte est un compte "${user.role}"` },
      });
    }
    if (teamLogin && !user.isAdmin) {
      return res.status(403).json({
        message: "Accès réservé à l'équipe ISD.",
        errors: { role: "Ce compte n'a pas les droits d'administration" },
      });
    }

    // Double authentification active : le mot de passe ne suffit pas, on demande le code
    // (quel que soit le profil choisi : le compte peut avoir les droits d'administration).
    if (user.twoFactorEnabled) {
      return res.json({
        twoFactorRequired: true,
        challenge: twoFactor.signChallenge(user, { team: teamLogin }),
        message: "Saisissez le code de votre application d'authentification.",
      });
    }

    return res.json(session(user, { team: teamLogin, trustComplete: await trustCompleteOf(user) }));

  } catch (err) {
    console.error("login", err);
    return res.status(500).json({ message: "Connexion impossible pour le moment. Réessayez." });
  }
};

// Jeton de session et profil renvoyés à l'app après une connexion réussie.
// `mfa` : le code de double authentification a été vérifié (exigé pour l'Espace ISD).
// Nounou : contacts de confiance complets ? (indicateur seulement ; jamais bloquant pour la connexion)
async function trustCompleteOf(user) {
  if (user?.role !== "nanny") return undefined;
  try {
    return trust.isComplete(await trust.loadNanny(user._id));
  } catch {
    return false;
  }
}
exports.trustCompleteOf = trustCompleteOf;

function session(user, { team = false, mfa = false, trustComplete } = {}) {
  const token = jwt.sign(
    { id: user._id, role: user.role, ...(team ? { team: true } : {}), ...(mfa ? { mfa: true } : {}) },
    process.env.JWT_SECRET,
    { expiresIn: team ? TEAM_SESSION : SESSION }
  );
  return {
    message: "Connexion réussie",
    token,
    user: {
      id: user._id,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      role: user.role,
      phone: user.phone,
      city: user.city,
      serviceType: user.serviceType,
      pricingType: user.pricingType,
      pricingAmount: user.pricingAmount,
      subjects: user.subjects,
      availability: user.availability,
      availabilityUpdatedAt: user.availabilityUpdatedAt || null,
      isProfileCompleted: user.isProfileCompleted,
      isAdmin: !!user.isAdmin,
      twoFactorEnabled: !!user.twoFactorEnabled,
      ...(user.role === "nanny" ? { trustContactsComplete: !!trustComplete } : {}),
      ...sanctions.publicSanction(user),
      // Suppression programmée : l'app propose aussitôt de l'annuler.
      deletion: require("../services/accountDeletion").publicDeletion(user.deletion),
    },
  };
}
exports.session = session;

// ===============================
// LOGIN : ÉTAPE « CODE » (double authentification)
// ===============================
exports.loginTwoFactor = async (req, res) => {
  try {
    const challenge = twoFactor.readChallenge(req.body?.challenge);
    if (!challenge) {
      return res.status(401).json({ message: "Délai dépassé : reconnectez-vous avec votre mot de passe.", code: "CHALLENGE_EXPIRED" });
    }
    const user = await twoFactor.loadSecrets(challenge.id);
    if (!user) return res.status(401).json({ message: "Délai dépassé : reconnectez-vous avec votre mot de passe.", code: "CHALLENGE_EXPIRED" });

    const ip = req.ip || "inconnue";
    const wait = throttle.check(ip, user.email);
    if (wait) {
      res.set("Retry-After", String(wait));
      return res.status(429).json({ message: `Trop de codes faux. Réessayez dans ${Math.ceil(wait / 60)} min.` });
    }
    throttle.attempt(ip);

    const via = await twoFactor.checkCode(user, req.body?.code);
    if (!via) {
      throttle.failure(user.email);
      return res.status(401).json({ message: "Code incorrect ou déjà utilisé.", errors: { code: "Code incorrect ou déjà utilisé" } });
    }
    throttle.success(user.email);

    const full = await User.findById(user._id);
    if (full?.bannedAt) return res.status(403).json({ code: "banned", message: sanctions.BANNED_MESSAGE });
    const out = session(full, { team: challenge.team, mfa: true, trustComplete: await trustCompleteOf(full) });
    if (via === "recovery") {
      const left = (user.twoFactor.recoveryCodes || []).length - 1;
      out.recoveryCodesLeft = left;
      out.message = `Connexion réussie avec un code de secours (il en reste ${left}).`;
    }
    return res.json(out);
  } catch (err) {
    console.error("login 2fa", err);
    return res.status(500).json({ message: "Connexion impossible pour le moment. Réessayez." });
  }
};
