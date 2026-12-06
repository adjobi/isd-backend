// Échange suivi des demandes d'aide : fil des messages, droit de répondre, attente.
const DAY_MS = 24 * 3600 * 1000;
const USER_REPLY_DAYS = 30; // la personne peut répondre 30 jours après le dernier message de l'équipe
const MAX_MESSAGES = 20; // messages par échange, demande initiale comprise
const LATE_HOURS = 24;

// Fil complet : demande initiale, ancienne réponse unique, puis les messages suivants.
function messagesOf(r) {
  const list = [{ from: "user", text: r.message, at: r.createdAt }];
  if (r.reply?.text) list.push({ from: "team", text: r.reply.text, by: r.reply.by, at: r.reply.at });
  for (const m of r.thread || []) list.push({ from: m.from, text: m.text, by: m.by, at: m.at });
  return list;
}
const lastTeamAt = (r) => r.lastTeamAt || r.reply?.at || null;
const waitingSince = (r) => r.waitingSince || r.createdAt;

// Pourquoi la personne ne peut pas répondre (null : elle peut).
function userReplyBlock(r, now = new Date()) {
  if (r.status === "closed") return "Cet échange est terminé. Pour une nouvelle question, envoyez une nouvelle demande.";
  if (r.status !== "answered") return "L'équipe ISD n'a pas encore répondu à votre dernier message.";
  if (messagesOf(r).length >= MAX_MESSAGES) return "Cet échange est complet. Pour continuer, envoyez une nouvelle demande.";
  const at = lastTeamAt(r);
  if (!at || now - new Date(at) > USER_REPLY_DAYS * DAY_MS) return "Cet échange date de plus de 30 jours. Envoyez une nouvelle demande.";
  return null;
}

const waitingHours = (r, now = new Date()) => Math.max(0, Math.floor((now - new Date(waitingSince(r))) / 3600000));
// Demandes en attente depuis plus de 24 h (anciennes demandes : date d'envoi).
const lateFilter = (now = new Date()) => {
  const before = new Date(now - LATE_HOURS * 3600000);
  return { status: "open", $or: [{ waitingSince: { $lt: before } }, { waitingSince: null, createdAt: { $lt: before } }] };
};

module.exports = { messagesOf, lastTeamAt, waitingSince, userReplyBlock, waitingHours, lateFilter, MAX_MESSAGES, USER_REPLY_DAYS, LATE_HOURS };
