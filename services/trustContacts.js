// Contacts de confiance des nounous : deux proches que la famille appelle avant de confier son enfant.
// - Saisis par la nounou (PUT /api/trust-contacts/me), obligatoires pour entrer dans une mise en
//   relation (candidature, accord sur la mission, salaire, réservation).
// - Montrés à la famille UNIQUEMENT quand la facture ISD est réglée ET les engagements validés par
//   les deux parties (mission active ou en préavis) ; plus rien après la fin de la mission.
// - Jamais sérialisés ailleurs (User.trustContacts est en select: false) ; jamais journalisés.
// Ces champs ne passent pas par le masquage anti-fraude (c'est leur objet) et ne comptent jamais de
// tentative ; les noms et le lien « Autre » refusent toutefois email, lien, réseau social et numéro.
const mongoose = require("mongoose");
const User = require("../models/User");
const TrustCheck = require("../models/TrustCheck");
const { readName, readText, readPhone } = require("../validators/profile");
const { normalizePhone } = require("./blocklist");

const RELATIONS = [
  { value: "parent", label: "Parent" },
  { value: "sibling", label: "Frère / sœur" },
  { value: "spouse", label: "Conjoint(e)" },
  { value: "uncle_aunt", label: "Oncle / tante" },
  { value: "cousin", label: "Cousin(e)" },
  { value: "grandparent", label: "Grand-parent" },
  { value: "former_employer", label: "Ancien employeur" },
  { value: "other", label: "Autre" },
];
const RELATION_VALUES = RELATIONS.map((r) => r.value);
const RELATION_LABELS = Object.fromEntries(RELATIONS.map((r) => [r.value, r.label]));
const NAME_MAX = 40;
const NOTE_MAX = 300;
const COUNT = 2;
// Ignorer les missions dont les engagements sont validés depuis plus de 7 jours (pas de rattrapage).
const REMINDER_MAX_AGE_MS = 7 * 86400000;
// Mise en ligne de la fonctionnalité : aucun rappel « veille » dont l'heure précède cette date.
const TRUST_LAUNCH_AT = new Date("2026-12-01T00:00:00Z");
// Version du texte de consentement (à changer si CONSENT_TEXT change).
const CONSENT_VERSION = "2026-12-01";
// Avis « ont changé » : au plus un par mission et par 24 h.
const CHANGED_NOTICE_MS = 86400000;

const REQUIRED = Object.freeze({
  code: "trust_contacts_required",
  message: "Ajoutez vos deux contacts de confiance pour pouvoir postuler. Les familles les appellent avant de vous confier leur enfant.",
});
const NOT_READY = Object.freeze({
  code: "trust_contacts_not_ready",
  message: "Les contacts de confiance s'affichent une fois les engagements validés par les deux parties.",
});
const NOT_APPLICABLE = Object.freeze({ code: "not_applicable", message: "Les contacts de confiance concernent uniquement les missions de nounou." });
const MISSING_MESSAGE = "Votre nounou n'a pas encore renseigné ses contacts de confiance. Demandez-les-lui dans le chat avant de lui confier votre enfant.";
const CONSENT_TEXT = "Ces personnes sont d'accord pour être contactées par une famille ISD au sujet de mon travail.";
const REMINDER = Object.freeze({
  title: "Contacts de confiance",
  message: "Pensez à appeler les contacts de confiance de votre nounou avant de lui confier votre enfant.",
});
const CHANGED = Object.freeze({ title: "Contacts de confiance", message: "Les contacts de confiance de votre nounou ont changé." });
const AVAILABLE = Object.freeze({ title: "Contacts de confiance", message: "Les contacts de confiance de votre nounou sont disponibles. Appelez-les avant de lui confier votre enfant." });
const CALLED = Object.freeze({ title: "Contacts de confiance", message: "La famille a appelé un de vos contacts de confiance." });

const idOf = (v) => (v ? String(v._id || v) : null);
const samePhone = (a, b) => { const x = normalizePhone(a); return !!x && x === normalizePhone(b); };
const relationLabel = (c) => (c.relation === "other" && c.relationOther ? c.relationOther : RELATION_LABELS[c.relation] || "");

// Deux contacts complets, numéros différents, consentement donné.
function isComplete(user) {
  const list = user?.trustContacts;
  if (!Array.isArray(list) || list.length !== COUNT || !user.trustContactsConsentAt) return false;
  if (!list.every((c) => c && c.firstName && c.lastName && c.phone && RELATION_VALUES.includes(c.relation) && (c.relation !== "other" || c.relationOther))) return false;
  return !samePhone(list[0].phone, list[1].phone);
}

// Lecture de PUT /api/trust-contacts/me. ownPhone : téléphone du compte de la nounou.
// Renvoie { contacts } ou { errors } (clés « contacts.0.phone », « consent »…).
function validate(body, { ownPhone } = {}) {
  const errors = {};
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  if (b.consent !== true) errors.consent = "Confirmez que ces personnes sont d'accord pour être contactées.";
  const list = b.contacts;
  if (!Array.isArray(list) || list.length !== COUNT) {
    errors.contacts = "Indiquez exactement deux contacts de confiance.";
    return { errors };
  }
  const contacts = list.map((raw, i) => {
    const p = `contacts.${i}`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) { errors[p] = "Contact invalide."; return null; }
    const firstName = readName(raw.firstName ?? "", `${p}.firstName`, "Le prénom", errors, null);
    if (firstName !== undefined && firstName.length > NAME_MAX) errors[`${p}.firstName`] = `Le prénom : ${NAME_MAX} caractères maximum`;
    const lastName = readName(raw.lastName ?? "", `${p}.lastName`, "Le nom", errors, null);
    if (lastName !== undefined && lastName.length > NAME_MAX) errors[`${p}.lastName`] = `Le nom : ${NAME_MAX} caractères maximum`;
    const phoneErr = {};
    const phone = raw.phone === undefined || raw.phone === null || raw.phone === "" ? undefined : readPhone(raw.phone, phoneErr);
    if (raw.phone === undefined || raw.phone === null || raw.phone === "") errors[`${p}.phone`] = "Le téléphone est obligatoire";
    else if (phoneErr.phone) errors[`${p}.phone`] = phoneErr.phone;
    else if (ownPhone && samePhone(phone, ownPhone)) errors[`${p}.phone`] = "Indiquez le numéro d'un proche, pas le vôtre.";
    const relation = RELATION_VALUES.includes(raw.relation) ? raw.relation : undefined;
    if (!relation) errors[`${p}.relation`] = "Choisissez le lien avec ce contact.";
    let relationOther = null;
    if (relation === "other") {
      const has = typeof raw.relationOther === "string" && raw.relationOther.trim();
      if (!has) errors[`${p}.relationOther`] = "Précisez le lien avec ce contact.";
      else relationOther = readText(raw.relationOther, { field: `${p}.relationOther`, min: 1, max: NAME_MAX, label: "Le lien", errors, contact: null, mask: false }) ?? null;
    }
    return { firstName, lastName, phone, relation, relationOther };
  });
  if (contacts[0]?.phone && contacts[1]?.phone && samePhone(contacts[0].phone, contacts[1].phone) && !errors["contacts.1.phone"]) {
    errors["contacts.1.phone"] = "Les deux contacts doivent avoir des numéros différents.";
  }
  if (Object.keys(errors).length) return { errors };
  return { contacts };
}

// Remplacement complet : un contact strictement identique (prénom, nom, numéro, lien) garde son
// identifiant (et donc la case « J'ai appelé » de la famille) ; toute modification = nouveau
// contact, case remise à zéro et familles prévenues.
const norm = (v) => String(v || "").trim().toLowerCase();
const sameContact = (a, b) => samePhone(a.phone, b.phone) && norm(a.firstName) === norm(b.firstName) && norm(a.lastName) === norm(b.lastName)
  && a.relation === b.relation && norm(a.relation === "other" ? a.relationOther : "") === norm(b.relation === "other" ? b.relationOther : "");
function assignIds(previous, next) {
  const prev = Array.isArray(previous) ? previous : [];
  const used = new Set();
  let changed = false;
  const contacts = next.map((c) => {
    const match = prev.find((o) => o?._id && !used.has(idOf(o)) && sameContact(o, c));
    if (match) { used.add(idOf(match)); return { ...c, _id: match._id }; }
    changed = true;
    return { ...c, _id: new mongoose.Types.ObjectId() };
  });
  return { contacts, changed: changed && prev.length > 0 };
}

// Numéro masqué pour l'instantané conservé par ISD : « 07 •• •• •• 12 ».
function maskPhone(phone) {
  const d = normalizePhone(phone);
  if (d.length !== 10) return "•• •• •• •• ••";
  return `${d.slice(0, 2)} •• •• •• ${d.slice(8)}`;
}
// Instantané minimal d'un contact au moment de la première coche (trace ISD si le contact change).
const snapshotOf = (c) => ({ firstName: c.firstName, lastName: c.lastName, relationLabel: relationLabel(c), phoneMasked: maskPhone(c.phone) });

// Vue de la nounou elle-même (ses propres contacts, téléphones compris).
const ownView = (list) => (Array.isArray(list) ? list : []).map((c) => ({
  _id: c._id, firstName: c.firstName, lastName: c.lastName, phone: c.phone,
  relation: c.relation, relationOther: c.relation === "other" ? c.relationOther || null : null, relationLabel: relationLabel(c),
}));

// Nounou du compte (avec ses contacts : à ne jamais renvoyer tel quel).
const loadNanny = (id) => User.findById(id).select("role serviceType firstName phone +trustContacts +trustContactsConsentAt +trustContactsConsentVersion").lean();

// Barrière « avant de postuler » : nounou sans ses deux contacts → 403 trust_contacts_required.
// Renvoie true si l'action peut continuer. Les répétiteurs et familles ne sont pas concernés.
async function requireComplete(req, res) {
  if (req.user?.role !== "nanny") return true;
  const user = await module.exports.loadNanny(req.user.id);
  if (isComplete(user)) return true;
  res.status(403).json({ ...REQUIRED });
  return false;
}

// État des appels d'une mission (contacts actuels de la nounou + cases de la famille).
function missionView(nanny, checks, role) {
  if (!isComplete(nanny)) {
    return role === "family"
      ? { contacts: [], allCalled: false, missing: true, message: MISSING_MESSAGE }
      : { contacts: [], allCalled: false, missing: true };
  }
  const byContact = new Map((checks || []).map((c) => [idOf(c.contactId), c]));
  const contacts = nanny.trustContacts.map((c) => {
    const chk = byContact.get(idOf(c._id));
    const calledAt = chk?.calledAt || null;
    if (role === "family") {
      return {
        _id: c._id, firstName: c.firstName, lastName: c.lastName, phone: c.phone,
        relation: c.relation, relationLabel: relationLabel(c), called: !!calledAt, calledAt, note: chk?.note || null,
      };
    }
    // Nounou : ni nom de famille, ni téléphone, ni note.
    return { _id: c._id, firstName: c.firstName, relationLabel: relationLabel(c), called: !!calledAt, calledAt };
  });
  return { contacts, allCalled: contacts.every((c) => c.called), missing: false };
}

const allCalled = (nanny, checks) => isComplete(nanny) && missionView(nanny, checks, "family").allCalled;

// Instant où les engagements sont devenus valables (seconde confirmation).
function validatedAt(contract) {
  const f = contract?.acceptedAt?.family;
  const p = contract?.acceptedAt?.provider;
  if (!f || !p) return null;
  return new Date(Math.max(new Date(f).getTime(), new Date(p).getTime()));
}

// Note facultative de la famille (jamais montrée à la nounou).
function readNote(v) {
  if (v === undefined) return { keep: true };
  if (v === null) return { value: null };
  if (typeof v !== "string") return { error: "Note invalide." };
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "").trim();
  if (s.length > NOTE_MAX) return { error: `Note : ${NOTE_MAX} caractères maximum.` };
  return { value: s || null };
}

const checksOf = (contractId) => TrustCheck.find({ contractId }).lean();

// Contacts modifiés ou retirés : pour chaque mission en cours (engagements validés, active ou
// préavis), événement temps réel « trust:updated » { offerId } (sans contenu) vers la famille et,
// si `notice`, avis neutre « ont changé » au plus une fois par mission et par 24 h (ReminderLog).
async function notifyChanged(io, providerId, { notice = true, available = false, now = new Date() } = {}) {
  const Contract = require("../models/Contract");
  const ReminderLog = require("../models/ReminderLog");
  const chat = require("./chat");
  const { stateOf, bothAccepted } = require("./engagement");
  const contracts = await Contract.find({ provider: providerId, "acceptedAt.family": { $ne: null }, "acceptedAt.provider": { $ne: null } })
    .select("offerId family acceptedAt endedAt").lean();
  for (const c of contracts) {
    const state = stateOf(c, now);
    if (!bothAccepted(c) || (state !== "active" && state !== "ending")) continue;
    if (notice) {
      // Clé distincte pour « disponibles » : un retrait juste après un ajout reste annoncé.
      const key = `trust:${available ? "available" : "changed"}:${idOf(c)}`;
      let send = !!(await ReminderLog.findOneAndUpdate({ key, at: { $lte: new Date(now.getTime() - CHANGED_NOTICE_MS) } }, { $set: { at: now } }, { new: true }));
      if (!send) {
        try { await ReminderLog.create({ key, at: now }); send = true; } catch (err) { if (err?.code !== 11000) throw err; }
      }
      const text = available ? AVAILABLE : CHANGED;
      if (send) await chat.notify(c.family, text.title, text.message, c.offerId, null, "system_alert");
    }
    if (io) io.to(`user:${idOf(c.family)}`).emit("trust:updated", { offerId: idOf(c.offerId) });
  }
}

module.exports = {
  RELATIONS, RELATION_VALUES, RELATION_LABELS, REQUIRED, NOT_READY, NOT_APPLICABLE, MISSING_MESSAGE, CONSENT_TEXT, REMINDER, CHANGED, AVAILABLE, CALLED,
  NOTE_MAX, REMINDER_MAX_AGE_MS, TRUST_LAUNCH_AT, CONSENT_VERSION, CHANGED_NOTICE_MS,
  maskPhone, snapshotOf, samePhone, notifyChanged,
  isComplete, validate, assignIds, ownView, loadNanny, requireComplete, missionView, allCalled, validatedAt, readNote, checksOf, relationLabel,
};
