const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const http = require("http");
const { Server } = require("socket.io");

dotenv.config();

// Configuration vérifiée avant tout : en production, on refuse de démarrer si elle est dangereuse.
const { checkEnv, corsOrigins, isProd, isFatal } = require("./config/env");
const envProblems = checkEnv();
if (envProblems.length) {
  envProblems.forEach((p) => console.error("❌ Configuration :", p));
  // Production : toute configuration dangereuse ; partout : clé de la fiche enfant absente
  // hors développement (NODE_ENV=development) et tests.
  if (isProd() || envProblems.some(isFatal)) process.exit(1);
}

const connectDB = require("./config/db");
const { jsonParsers, bodyErrorHandler } = require("./middleware/bodyParsing");

// =====================
// ROUTES
// =====================
const authRoutes = require("./routes/authRoutes");
const bookingRoutes = require("./routes/bookingRoutes");
const nannyRoutes = require("./routes/nannyRoutes");
const offerRoutes = require("./routes/offerRoutes");
const chatRoutes = require("./routes/chatRoutes");
const paymentRoutes = require("./routes/paymentRoutes");
const actionRoutes = require("./routes/actionRoutes");
const publicRoutes = require("./routes/publicRoutes");
const adminRoutes = require("./routes/adminRoutes");

// (OPTIONNEL MAIS RECOMMANDÉ)
let notificationRoutes;
try {
  notificationRoutes = require("./routes/notificationRoutes");
} catch (e) {
  console.log("⚠️ notificationRoutes not found");
}

// =====================
// SOCKET
// =====================
const initSocket = require("./socket/socketManager");

// =====================
// DB
// =====================
connectDB();

const app = express();
app.disable("x-powered-by");
// Derrière le proxy HTTPS (Caddy) : l'adresse IP réelle du visiteur sert aux limites de tentatives.
if (process.env.TRUST_PROXY) app.set("trust proxy", Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);

// =====================
// MIDDLEWARES
// =====================
const allowedOrigins = corsOrigins();
app.use(cors({
  origin: allowedOrigins,
  methods: ["GET", "POST", "PUT", "DELETE"]
}));

jsonParsers(app);

// =====================
// HTTP SERVER
// =====================
const server = http.createServer(app);

// =====================
// SOCKET.IO
// =====================
const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
  },
});

// SAFE INIT SOCKET
let onlineUsers = new Map();

try {
  onlineUsers = initSocket(io);
} catch (err) {
  console.log("⚠️ Socket init failed:", err.message);
}

// GLOBALS
app.set("io", io);
app.set("onlineUsers", onlineUsers);

// =====================
// ROUTES
// =====================
app.use("/api/auth", authRoutes);
app.use("/api/auth", require("./routes/twoFactorRoutes"));
app.use("/api/bookings", bookingRoutes);
app.use("/api/nannies", nannyRoutes);
app.use("/api/offers", offerRoutes);
if (notificationRoutes) {
  app.use("/api/notifications", notificationRoutes);
}
app.use("/api/chat", chatRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/actions", actionRoutes);
app.use("/api/support", require("./routes/supportRoutes"));
app.use("/api/identity", require("./routes/identityRoutes"));
app.use("/api/public", publicRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/missions", require("./routes/missionRoutes"));
app.use("/api/calendar", require("./routes/calendarRoutes"));
app.use("/api/trust-contacts", require("./routes/trustContactRoutes"));

// =====================
// TEST ROUTES
// =====================
app.get("/", (req, res) => {
  res.send("ISD Real-Time API 🚀");
});

// Santé du service (surveillance, redémarrage automatique) : API et base joignables.
app.get("/api/health", (req, res) => {
  const dbUp = require("mongoose").connection.readyState === 1;
  res.status(dbUp ? 200 : 503).json({ status: dbUp ? "ok" : "base indisponible" });
});

app.use(bodyErrorHandler);

// =====================
// START SERVER
// =====================
const PORT = process.env.PORT || 5000;

server.listen(PORT, () => {
  console.log("🚀 Server running on port", PORT);
  // Rétention des photos de vérification d'identité : au démarrage puis toutes les 24 h.
  // Les tests ne chargent jamais server.js (test/helpers.js monte les routes seules) ;
  // scheduleRetention ne fait de toute façon rien si NODE_ENV=test.
  require("./services/identity").scheduleRetention();
  // Lecture locale des photos de profil (tesseract.js, données embarquées) : préchargée pour
  // que la première photo n'attende pas l'initialisation.
  if (process.env.NODE_ENV !== "test") require("./services/photoScan").warmUp();
  // Calendrier de mission : rappels, récapitulatif du matin, purge des fiches enfant (jamais en test).
  require("./services/calendar/scheduler").start(io);
  // Relances de l'assistante ISD dans les discussions (jamais pendant les tests).
  require("./services/assistantScheduler").start(io);
});
