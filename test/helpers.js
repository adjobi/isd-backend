const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

// Pas de base en test : une requête non simulée échoue tout de suite au lieu d'attendre 10 s.
mongoose.set("bufferCommands", false);

process.env.JWT_SECRET = process.env.JWT_SECRET || "secret-de-test";

const tokenFor = (id, role) => jwt.sign({ id, role }, process.env.JWT_SECRET, { expiresIn: "1h" });

// Application minimale montant uniquement les routes testées (pas de DB, pas de socket).
const buildApp = () => {
  const app = express();
  const { jsonParsers, bodyErrorHandler } = require("../middleware/bodyParsing");
  jsonParsers(app);
  app.use("/api/auth", require("../routes/authRoutes"));
  app.use("/api/auth", require("../routes/twoFactorRoutes"));
  app.use("/api/nannies", require("../routes/nannyRoutes"));
  app.use("/api/offers", require("../routes/offerRoutes"));
  app.use("/api/notifications", require("../routes/notificationRoutes"));
  app.use("/api/chat", require("../routes/chatRoutes"));
  app.use("/api/payments", require("../routes/paymentRoutes"));
  app.use("/api/actions", require("../routes/actionRoutes"));
  app.use("/api/support", require("../routes/supportRoutes"));
  app.use("/api/identity", require("../routes/identityRoutes"));
  app.use("/api/public", require("../routes/publicRoutes"));
  app.use("/api/admin", require("../routes/adminRoutes"));
  app.use("/api/missions", require("../routes/missionRoutes"));
  app.use("/api/calendar", require("../routes/calendarRoutes"));
  app.use("/api/trust-contacts", require("../routes/trustContactRoutes"));
  app.use("/api/account", require("../routes/accountRoutes"));
  app.use(bodyErrorHandler);
  return app;
};

// Imite la chaîne Mongoose find().select().sort().skip().limit().lean()
const chain = (result, calls) => {
  const q = {};
  ["select", "sort", "skip", "limit", "populate"].forEach((m) => {
    q[m] = (arg) => { calls[m] = arg; return q; };
  });
  q.lean = async () => result;
  return q;
};

module.exports = { tokenFor, buildApp, chain };
