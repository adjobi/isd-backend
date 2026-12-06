// Statuts de disponibilité périmés (prestataires). Le statut est réglé à la main : il peut rester
// « Disponible » pendant une mission ou après des semaines sans ouvrir l'app, ou « Occupé / En congé »
// longtemps après la fin d'une mission. Trois cas :
//   - inactive   : « Disponible », aucune activité depuis INACTIVE_DAYS jours (plus proposé aux familles,
//                  voir services/matching.js, sans changer son statut) ;
//   - in_mission : « Disponible » avec une mission en cours (peut-être occupé, peut-être pas : temps partiel) ;
//   - long_status: « Occupé », « En congé » ou « En vacances » depuis LONG_STATUS_DAYS jours, sans mission.
// Relance automatique (inactive, long_status) au plus une fois tous les REMIND_GAP_DAYS jours.
const User = require("../models/User");
const Contract = require("../models/Contract");
const Notification = require("../models/Notification");

const DAY_MS = 24 * 3600 * 1000;
const INACTIVE_DAYS = 21;
const LONG_STATUS_DAYS = 45;
const REMIND_GAP_DAYS = 14;
const RUN_LIMIT = 200;
const KINDS = ["inactive", "in_mission", "long_status"];
const NOT_AVAILABLE = ["busy", "away", "holiday"];
const ago = (now, days) => new Date(now.getTime() - days * DAY_MS);

const base = () => ({ role: { $in: ["nanny", "tutor"] }, bannedAt: null, banPending: { $ne: true }, deletion: null, deletedAt: null });

// Prestataires avec une mission en cours (payée, pas encore terminée).
async function onMission(now = new Date()) {
  const ids = await Contract.distinct("provider", { $or: [{ endedAt: null }, { endedAt: { $gt: now } }] });
  return (ids || []).map(String);
}

// Filtre MongoDB d'un cas (missionIds : prestataires en mission, calculés une fois).
function filterOf(kind, now, missionIds) {
  if (kind === "inactive") return { ...base(), availability: "available", lastActiveAt: { $ne: null, $lt: ago(now, INACTIVE_DAYS) } };
  if (kind === "in_mission") return { ...base(), availability: "available", _id: { $in: missionIds } };
  if (kind === "long_status") return { ...base(), availability: { $in: NOT_AVAILABLE }, availabilityUpdatedAt: { $ne: null, $lt: ago(now, LONG_STATUS_DAYS) }, _id: { $nin: missionIds } };
  throw new Error(`cas inconnu : ${kind}`);
}

const remindable = (u, now) => !u.availabilityRemindedAt || new Date(u.availabilityRemindedAt) <= ago(now, REMIND_GAP_DAYS);

const TEXT = {
  inactive: ["Votre statut est-il toujours « Disponible » ?",
    "Vous n'avez pas ouvert ISD depuis quelques semaines : votre profil n'est plus proposé aux familles. Confirmez votre statut (ou changez-le) depuis votre tableau de bord pour réapparaître."],
  long_status: ["Êtes-vous de nouveau disponible ?",
    "Votre statut indique que vous n'êtes pas disponible depuis plus d'un mois. Si vous cherchez une mission, passez-le à « Disponible » depuis votre tableau de bord : les familles pourront vous trouver."],
  in_mission: ["Votre statut est-il à jour ?",
    "Vous avez une mission en cours et votre statut indique « Disponible ». Si vous ne pouvez pas prendre d'autre mission, passez-le à « Occupé·e » depuis votre tableau de bord."],
};

// Envoie la relance d'un cas (sans vérifier le délai : à faire avant).
async function remind(user, kind, now = new Date()) {
  const [title, message] = TEXT[kind];
  await Notification.create({ userId: user._id, type: "system_alert", title, message, metadata: { kind: "availability_check", case: kind } });
  await User.updateOne({ _id: user._id }, { $set: { availabilityRemindedAt: now } });
}

// Planificateur : relance automatique des cas « inactive » et « long_status ».
async function runDue(now = new Date()) {
  const missionIds = await onMission(now);
  const gap = { $or: [{ availabilityRemindedAt: null }, { availabilityRemindedAt: { $lte: ago(now, REMIND_GAP_DAYS) } }] };
  let reminded = 0;
  for (const kind of ["inactive", "long_status"]) {
    const users = await User.find({ $and: [filterOf(kind, now, missionIds), gap] }).select("_id").limit(RUN_LIMIT).lean();
    for (const u of users || []) {
      try {
        await remind(u, kind, now);
        reminded += 1;
      } catch (err) {
        console.error("relance de disponibilité", err?.message);
      }
    }
  }
  return { reminded };
}

// Statut tel que vu par le prestataire lui-même.
const selfAvailability = (u) => ({ availabilityUpdatedAt: u?.availabilityUpdatedAt || null });

module.exports = { KINDS, filterOf, onMission, remind, remindable, runDue, selfAvailability, INACTIVE_DAYS, LONG_STATUS_DAYS, REMIND_GAP_DAYS };
