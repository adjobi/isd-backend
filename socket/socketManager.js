// Temps réel (Socket.io) : connexion authentifiée par le jeton de l'app.
// Les salons de chat (un par discussion et par rôle) ne sont rejoints qu'après vérification
// côté serveur ; seul le serveur diffuse les messages (via les routes /api/chat et /api/offers).
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { ChatSession } = require("../models/Chat");
const Offer = require("../models/Offer");
const { participantRole, otherRole, room, idOf } = require("../services/chat");
const sanctions = require("../services/sanctions");

const onlineUsers = new Map(); // userId -> socket.id (dernière connexion)
const userSockets = new Map(); // userId -> Map(socket.id -> socket), dans l'ordre de connexion

// Limites contre les abus : connexions simultanées par compte (au-delà, la plus ancienne est
// fermée, pour ne pas bloquer une reconnexion) et demandes « rejoindre » par connexion.
const MAX_SOCKETS_PER_USER = 5;
const JOIN_LIMIT = Object.freeze({ max: 20, windowMs: 60 * 1000 });
const JOIN_LIMIT_MESSAGE = "Trop de demandes, réessayez dans un instant.";

// Options du serveur Socket.io. L'app n'utilise que le WebSocket (pas de long-polling) ; les
// messages passent par l'API HTTP, le socket ne reçoit que de petits événements.
function socketOptions(origins) {
  return {
    cors: { origin: origins },
    transports: ["websocket"],
    maxHttpBufferSize: 16 * 1024,
    connectTimeout: 10 * 1000,
  };
}

// Fenêtre glissante : true si la demande est permise (et comptée).
function allowJoin(socket, now = Date.now()) {
  const recent = (socket.data.joinTimes || []).filter((t) => now - t < JOIN_LIMIT.windowMs);
  const ok = recent.length < JOIN_LIMIT.max;
  if (ok) recent.push(now);
  socket.data.joinTimes = recent;
  return ok;
}
const isProviderRole = (role) => role === "nanny" || role === "tutor";
const rawId = (payload) => (payload && typeof payload === "object" ? payload.sessionId || payload.offerId : payload);

// Discussion demandée : { sessionId } (ou son identifiant seul) ; ancienne app : identifiant d'offre,
// résolu vers la discussion de l'utilisateur (prestataire : la sienne ; famille : celle de l'accord).
async function resolveSession(payload, user) {
  const raw = rawId(payload);
  if (typeof raw !== "string" || !mongoose.Types.ObjectId.isValid(raw)) return null;
  const fields = "offerId familyId providerId";
  const byId = await ChatSession.findById(raw).select(fields).lean();
  if (byId) return byId;
  let providerId = isProviderRole(user.role) ? user.id : null;
  if (!providerId) {
    const offer = await Offer.findById(raw).select("acceptedProvider").lean();
    providerId = idOf(offer?.acceptedProvider);
  }
  if (!providerId) return null;
  return ChatSession.findOne({ offerId: raw, providerId }).select(fields).lean();
}

function initSocket(io) {
  io.use(async (socket, next) => {
    let decoded;
    try {
      const token = socket.handshake.auth?.token;
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch {
      return next(new Error("Authentification requise"));
    }
    // Compte fermé (banni) : pas de temps réel non plus.
    const status = await sanctions.getStatus(decoded.id);
    if (status?.bannedAt) return next(new Error(sanctions.BANNED_MESSAGE));
    if (status?.deleted) return next(new Error(sanctions.DELETED_MESSAGE)); // compte supprimé
    socket.data.userId = String(decoded.id);
    socket.data.role = decoded.role;
    socket.data.chats = new Map(); // sessionId -> { role, offerId }
    return next();
  });

  // Identifiant reçu du client → discussion déjà rejointe par ce socket (sessionId ou ancien offerId).
  const joinedKey = (socket, payload) => {
    const raw = rawId(payload);
    if (typeof raw !== "string") return null;
    if (socket.data.chats.has(raw)) return raw;
    for (const [sid, c] of socket.data.chats) if (c.offerId === raw) return sid;
    return null;
  };

  const leave = (socket, sessionId) => {
    const c = socket.data.chats.get(sessionId);
    if (!c) return;
    socket.data.chats.delete(sessionId);
    socket.leave(room(sessionId, c.role));
    socket.to(room(sessionId, otherRole(c.role))).emit("chat:presence", { sessionId, offerId: c.offerId, role: c.role, online: false });
  };

  io.on("connection", (socket) => {
    const userId = socket.data.userId;
    onlineUsers.set(userId, socket.id);
    socket.join(`user:${userId}`);
    let mine = userSockets.get(userId);
    if (!mine) userSockets.set(userId, (mine = new Map()));
    mine.set(socket.id, socket);
    for (const [id, old] of mine) {
      if (mine.size <= MAX_SOCKETS_PER_USER) break;
      mine.delete(id);
      old.disconnect(true);
    }

    socket.on("chat:join", async (payload, ack) => {
      const reply = typeof ack === "function" ? ack : () => {};
      if (!allowJoin(socket)) return reply({ ok: false, message: JOIN_LIMIT_MESSAGE });
      try {
        const session = await resolveSession(payload, { id: userId, role: socket.data.role });
        const role = participantRole(session, userId);
        if (!role) return reply({ ok: false });
        const sessionId = idOf(session._id);
        const offerId = idOf(session.offerId);
        socket.data.chats.set(sessionId, { role, offerId });
        socket.join(room(sessionId, role));
        socket.to(room(sessionId, otherRole(role))).emit("chat:presence", { sessionId, offerId, role, online: true });
        const others = await io.in(room(sessionId, otherRole(role))).fetchSockets();
        return reply({ ok: true, sessionId, offerId, role, otherOnline: others.length > 0 });
      } catch (err) {
        console.error("chat:join", err.message);
        return reply({ ok: false });
      }
    });

    socket.on("chat:leave", (payload) => {
      const key = joinedKey(socket, payload);
      if (key) leave(socket, key);
    });

    socket.on("chat:typing", (payload) => {
      const key = joinedKey(socket, payload);
      if (!key) return;
      const c = socket.data.chats.get(key);
      socket.to(room(key, otherRole(c.role))).emit("chat:typing", { sessionId: key, offerId: c.offerId, role: c.role, typing: !!payload?.typing });
    });

    socket.on("disconnect", () => {
      for (const sessionId of [...socket.data.chats.keys()]) leave(socket, sessionId);
      if (onlineUsers.get(userId) === socket.id) onlineUsers.delete(userId);
      const set = userSockets.get(userId);
      if (set) { set.delete(socket.id); if (!set.size) userSockets.delete(userId); }
    });
  });

  return onlineUsers;
}

module.exports = initSocket;
module.exports.resolveSession = resolveSession;
module.exports.socketOptions = socketOptions;
module.exports.MAX_SOCKETS_PER_USER = MAX_SOCKETS_PER_USER;
module.exports.JOIN_LIMIT = JOIN_LIMIT;
