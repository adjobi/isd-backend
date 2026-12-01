// Relances de l'assistante ISD : quand une étape attend dans une discussion (accord sur la mission,
// salaire, date de début, facture, engagements, fin de mission), l'assistante écrit dans le chat à
// la personne qui doit agir (ou aux deux), avec une notification.
// - 2 relances au plus par attente : après 24 h puis après 72 h ; une nouvelle proposition ouvre une
//   nouvelle attente. Une attente de plus de 7 jours n'est plus relancée.
// - Une attente commencée avant la mise en service des relances n'est jamais relancée (pas de
//   rafale au déploiement) : date du premier passage, enregistrée une fois (Setting « assistantReminders »).
// - Entre 8 h et 20 h (heure d'Abidjan = UTC) seulement.
// - Textes fixes (services/assistant.js) : aucune donnée envoyée à l'IA pour les relances.
// - Idempotent (ReminderLog) et une seule instance à la fois (SchedulerLock), comme le calendrier.
// - Jamais pendant les tests ; ASSISTANT_REMINDERS=0 coupe les relances sur une instance.
const os = require("os");
const crypto = require("crypto");
const mongoose = require("mongoose");
const { ChatSession } = require("../models/Chat");
const Offer = require("../models/Offer");
const Invoice = require("../models/Invoice");
const Contract = require("../models/Contract");
const SchedulerLock = require("../models/SchedulerLock");
const Setting = require("../models/Setting");
const ReminderLog = require("../models/ReminderLog");
const chat = require("./chat");
const assistant = require("./assistant");

const OWNER = `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString("hex")}`;
const LOCK = "assistant";
const LOCK_TTL_MS = 10 * 60 * 1000;
const INTERVAL_MS = 15 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const DELAYS_H = [24, 72]; // relances successives d'une même attente
const MAX_AGE_MS = 7 * 24 * HOUR;
const DAY_START_H = 8;
const DAY_END_H = 20;
const BATCH = 500;
// Étapes relancées (les autres n'attendent personne ou se règlent ailleurs).
const NUDGED = new Set(["mission_confirm", "salary_propose", "salary_reply", "start_date_propose", "start_date_reply",
  "invoice_pay", "invoice_rejected", "engagements", "end_response"]);
const TITLES = {
  mission_confirm: "La mission attend votre accord", salary_propose: "Convenez du salaire", salary_reply: "Une proposition de salaire vous attend",
  start_date_propose: "Convenez d'une date de début", start_date_reply: "Une date de début vous attend", invoice_pay: "Facture ISD à régler",
  invoice_rejected: "Paiement à corriger", engagements: "Engagements à confirmer", end_response: "Fin de mission proposée",
};

async function acquire(now) {
  try {
    const doc = await SchedulerLock.findOneAndUpdate(
      { _id: LOCK, $or: [{ until: { $lte: now } }, { owner: OWNER }] },
      { $set: { owner: OWNER, until: new Date(now.getTime() + LOCK_TTL_MS) } },
      { upsert: true, new: true },
    ).lean();
    return doc?.owner === OWNER;
  } catch (err) {
    if (err?.code === 11000) return false;
    throw err;
  }
}
const release = () => SchedulerLock.updateOne({ _id: LOCK, owner: OWNER }, { $set: { until: new Date(0) } }).catch(() => {});

async function once(key) {
  try {
    await ReminderLog.create({ key });
    return true;
  } catch (err) {
    if (err?.code === 11000) return false;
    throw err;
  }
}

// Date de mise en service des relances : fixée au premier passage, jamais modifiée ensuite.
const SETTING_KEY = "assistantReminders";
async function serviceStart(now) {
  const read = () => Setting.findOne({ key: SETTING_KEY }).lean();
  let doc;
  try {
    doc = await Setting.findOneAndUpdate(
      { key: SETTING_KEY },
      { $setOnInsert: { value: { since: now } } },
      { upsert: true, new: true },
    ).lean();
  } catch (err) {
    if (err?.code !== 11000) throw err;
    doc = await read(); // créée au même moment par une autre instance
  }
  const since = doc?.value?.since ? new Date(doc.value.since) : null;
  return since && !Number.isNaN(since.getTime()) ? since : now;
}

// Relance due pour cette situation à `now` : index de la relance (0, 1) ou -1. Fonction pure.
// startedAt : mise en service des relances ; une attente commencée avant n'est pas relancée.
function dueIndex(sit, now, startedAt = null) {
  if (!sit || !sit.actor || !NUDGED.has(sit.step) || !sit.since) return -1;
  if (startedAt && new Date(sit.since) < startedAt) return -1;
  const age = now.getTime() - new Date(sit.since).getTime();
  if (age > MAX_AGE_MS) return -1;
  for (let i = DELAYS_H.length - 1; i >= 0; i -= 1) if (age >= DELAYS_H[i] * HOUR) return i;
  return -1;
}
const daytime = (now) => now.getUTCHours() >= DAY_START_H && now.getUTCHours() < DAY_END_H;

// Texte de relance pour la personne qui doit agir (ou les deux).
function reminderText(sit) {
  const role = sit.actor === "both" ? "family" : sit.actor; // « both » : ACT est rédigé pour les deux
  return `Petit rappel de l'Assistante ISD : ${assistant.nextStep(sit, role)}\n\nUne question ? Écrivez « @ISD » suivi de votre question.`;
}

async function tick(io, now = new Date(), { force = false } = {}) {
  const stats = { ran: false, sent: 0 };
  if (!force && mongoose.connection.readyState !== 1) return stats;
  if (!daytime(now)) return stats;
  if (!(await acquire(now))) return stats;
  stats.ran = true;
  try {
    const startedAt = await serviceStart(now);
    // Par lots, dans l'ordre des identifiants : toutes les discussions finissent par être vues.
    const filter = { status: { $ne: "closed" }, updatedAt: { $gt: new Date(now.getTime() - 2 * MAX_AGE_MS) } };
    let last = null;
    for (;;) {
      const sessions = await ChatSession.find(last ? { ...filter, _id: { $gt: last } } : filter).sort({ _id: 1 }).limit(BATCH).lean();
      if (!sessions.length) break;
      await processBatch(io, sessions, now, stats, startedAt);
      if (sessions.length < BATCH) break;
      last = sessions[sessions.length - 1]._id;
    }
    await boostOffers(now, startedAt, stats);
    return stats;
  } finally {
    await release();
  }
}

async function processBatch(io, sessions, now, stats, startedAt) {
  const offerIds = [...new Set(sessions.map((s) => String(s.offerId)))];
  const [offers, invoices, contracts] = await Promise.all([
    Offer.find({ _id: { $in: offerIds } }).select("serviceType duration agreedPrice agreedUnit applications").lean(),
    Invoice.find({ offerId: { $in: offerIds } }).select("offerId provider status amount declarationCount createdAt updatedAt").lean(),
    Contract.find({ offerId: { $in: offerIds } }).select("offerId provider acceptedAt endedAt termination createdAt").lean(),
  ]);
  const offerOf = new Map(offers.map((d) => [String(d._id), d]));
  // Facture et contrat : par couple (offre, prestataire).
  const pair = (offerId, providerId) => `${offerId}:${chat.idOf(providerId)}`;
  const byPair = (list) => new Map(list.map((d) => [pair(d.offerId, d.provider), d]));
  const invoiceOf = byPair(invoices);
  const contractOf = byPair(contracts);
  for (const session of sessions) {
    const key = String(session.offerId);
    const offer = offerOf.get(key);
    const snap = {
      session,
      offer,
      app: (offer?.applications || []).find((a) => chat.idOf(a.provider) === chat.idOf(session.providerId)) || null,
      invoice: session.startDate ? invoiceOf.get(pair(key, session.providerId)) || null : null,
      contract: session.isPaid ? contractOf.get(pair(key, session.providerId)) || null : null,
    };
    const sit = assistant.situation(snap);
    const i = dueIndex(sit, now, startedAt);
    if (i < 0) continue;
    if (!(await once(`assistant:${session._id}:${sit.stamp}:${i}`))) continue;
    const visibleTo = sit.actor === "both" ? null : sit.actor;
    const text = reminderText(sit);
    const msg = await chat.systemMessage(session, text, { visibleTo, meta: { kind: assistant.KIND.reminder, step: sit.step } });
    // Relance privée : la discussion ne remonte pas chez l'autre partie.
    if (!visibleTo) await ChatSession.updateOne({ _id: session._id }, { $set: { lastMessageAt: new Date() } });
    chat.emitMessage(io, msg, session);
    const targets = visibleTo ? [visibleTo] : ["family", "provider"];
    for (const r of targets) {
      if (await chat.isInRoom(io, session._id, r)) continue;
      await chat.notify(r === "family" ? session.familyId : session.providerId, TITLES[sit.step] || "Assistante ISD",
        assistant.nextStep(sit, r), session.offerId, session._id);
    }
    stats.sent += 1;
  }
}

// Offre publique sans candidature depuis 48 h : une notification à la famille, une seule fois.
// Seulement pour les offres publiées après la mise en service (pas de rafale au déploiement).
const BOOST_AFTER_MS = 48 * HOUR;
async function boostOffers(now, startedAt, stats) {
  const offers = await Offer.find({
    status: "open", targetProvider: null, "applications.0": { $exists: false },
    createdAt: { $lte: new Date(now.getTime() - BOOST_AFTER_MS), $gte: new Date(Math.max(startedAt.getTime(), now.getTime() - MAX_AGE_MS)) },
  }).select("_id family").limit(BATCH).lean();
  for (const o of offers || []) {
    if (!(await once(`offer-boost:${o._id}`))) continue;
    await chat.notify(o.family, "Votre offre attend des candidats",
      "Aucune candidature pour le moment : invitez des prestataires suggérés ou précisez votre offre.", String(o._id), null, "system_alert");
    stats.boosted = (stats.boosted || 0) + 1;
  }
}

let timer = null;
function start(io, { intervalMs = INTERVAL_MS } = {}) {
  if (process.env.NODE_ENV === "test" || process.env.NODE_TEST_CONTEXT || process.env.ASSISTANT_REMINDERS === "0" || timer) return null;
  const run = () => tick(io).catch((err) => console.error("relances assistante :", err?.name || "erreur", err?.code || ""));
  setTimeout(run, 30 * 1000).unref();
  timer = setInterval(run, intervalMs);
  timer.unref();
  return timer;
}
function stop() { if (timer) clearInterval(timer); timer = null; }

module.exports = { start, stop, tick, dueIndex, reminderText, daytime, DELAYS_H, MAX_AGE_MS, OWNER, serviceStart, SETTING_KEY };
