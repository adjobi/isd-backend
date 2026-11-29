// Alertes du calendrier : notification in-app (modèle Notification existant, type system_alert)
// + événement temps réel, selon les préférences de l'utilisateur (catégories coupées, heures calmes).
const Notification = require("../../models/Notification");
const CalendarPreference = require("../../models/CalendarPreference");
const t = require("./time");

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
async function notify(io, userId, { title, message, category, offerId, ref = null, scheduled = false, priority = "normal", now = new Date() }) {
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
    console.error("alerte calendrier :", err?.name || "erreur");
    return false;
  }
}

// Mise à jour en temps réel pour les deux parties d'une mission.
function emitUpdate(io, ctx, kind, extra = {}) {
  if (!io) return;
  const payload = { offerId: ctx.offerId, kind, ...extra };
  for (const id of [ctx.familyId, ctx.providerId]) if (id) io.to(room(id)).emit("calendar:update", payload);
}

module.exports = { DEFAULT_PREFS, prefsOf, inQuietHours, notify, emitUpdate };
