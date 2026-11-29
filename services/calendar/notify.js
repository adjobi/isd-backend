// Alertes du calendrier : notification in-app (modèle Notification existant, type system_alert)
// + événement temps réel, selon les préférences de l'utilisateur (catégories coupées, heures calmes).
const Notification = require("../../models/Notification");
const CalendarPreference = require("../../models/CalendarPreference");
const t = require("./time");

// Les alertes du calendrier sont NEUTRES : qui, quel type, quand. Jamais de texte saisi (titre ou
// note de tâche, motif d'absence ou de correction, message), ni motif médical, ni montant :
// le contenu reste dans le calendrier, verrouillé à la fin de la mission.
// Texte d'une future notification push (build de production) : rien d'autre ne doit en sortir.
const PUSH_TEXT = Object.freeze({ title: "ISD", body: "Du nouveau dans « Ma semaine »." });
// Notification d'une mission terminée (verrouillée) : réduite à une ligne neutre à la lecture.
const LOCKED_NOTE = Object.freeze({ title: "Calendrier de mission", message: "Mission terminée : le calendrier est archivé." });

const DEFAULT_PREFS = { muted: [], quietHours: { start: "21:00", end: "06:00" }, localReminders: true };

async function prefsOf(userId) {
  const p = await CalendarPreference.findOne({ userId }).lean();
  return {
    muted: p?.muted || [],
    quietHours: { ...DEFAULT_PREFS.quietHours, ...(p?.quietHours || {}) },
    localReminders: p?.localReminders !== false,
  };
}

// Heures calmes (par défaut 21:00–6:00, à cheval sur minuit possible).
function inQuietHours(prefs, minutes) {
  const s = t.toMin(prefs.quietHours.start);
  const e = t.toMin(prefs.quietHours.end);
  return s < e ? minutes >= s && minutes < e : minutes >= s || minutes < e;
}

const room = (id) => `user:${String(id)}`;

// Notifie un utilisateur. scheduled : rappel du planificateur (jamais pendant les heures calmes).
// Renvoie true si envoyé. N'échoue jamais (une alerte manquée ne bloque pas l'action).
async function notify(io, userId, { title, message, category, offerId, ref = null, scheduled = false, priority = "normal", now = new Date(), throwOnError = false }) {
  try {
    const prefs = await prefsOf(userId);
    if (prefs.muted.includes(category)) return false;
    if (scheduled && inQuietHours(prefs, t.local(now).minutes)) return false;
    await Notification.create({
      userId, title, message, type: "system_alert", priority,
      metadata: { offerId: offerId ? String(offerId) : null, kind: "calendar", category, ...(ref ? { ref: String(ref) } : {}) },
    });
    if (io) io.to(room(userId)).emit("calendar:notification", { title, message, category, offerId: offerId ? String(offerId) : null, kind: "calendar" });
    return true;
  } catch (err) {
    console.error("alerte calendrier :", err?.name || "erreur", err?.code || "");
    if (throwOnError) throw err;
    return false;
  }
}

// Mise à jour en temps réel pour les deux parties d'une mission.
function emitUpdate(io, ctx, kind, extra = {}) {
  if (!io) return;
  const payload = { offerId: ctx.offerId, kind, ...extra };
  for (const id of [ctx.familyId, ctx.providerId]) if (id) io.to(room(id)).emit("calendar:update", payload);
}

// Lecture des notifications : celles du calendrier d'une mission terminée sont réduites à une ligne
// neutre (titre et message remplacés, métadonnées réduites à l'offre et à la catégorie).
async function neutralizeLocked(list, now = new Date()) {
  const cal = list.filter((n) => n?.metadata?.kind === "calendar" && n.metadata.offerId);
  if (!cal.length) return list;
  const Contract = require("../../models/Contract");
  const { stateOf } = require("../engagement");
  const ids = [...new Set(cal.map((n) => String(n.metadata.offerId)))];
  const contracts = await Contract.find({ offerId: { $in: ids } }).select("offerId endedAt acceptedAt").lean();
  const locked = new Set(contracts.filter((c) => stateOf(c, now) === "ended").map((c) => String(c.offerId)));
  return list.map((n) => (n?.metadata?.kind === "calendar" && locked.has(String(n.metadata.offerId))
    ? { ...n, ...LOCKED_NOTE, metadata: { kind: "calendar", offerId: String(n.metadata.offerId), category: n.metadata.category, locked: true } }
    : n));
}

module.exports = { DEFAULT_PREFS, PUSH_TEXT, LOCKED_NOTE, prefsOf, inQuietHours, notify, emitUpdate, neutralizeLocked };
