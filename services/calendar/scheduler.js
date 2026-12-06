// Planificateur interne du calendrier de mission (fuseau Africa/Abidjan) : récapitulatif du matin,
// rappels de tâches, tâche en retard, créneau non pointé, résumé du jour à remplir, échéance du
// salaire (famille J-2, J et J+2 ; prestataire J, J+2 et confirmation de réception), bilan scolaire mensuel, purge des fiches enfant 30 jours après la fin,
// annonce du verrouillage quand un préavis arrive à son terme.
// - Idempotent : chaque rappel a une clé unique (ReminderLog) ; jamais deux fois le même.
// - Multi-instance : un verrou en base (SchedulerLock) ; une seule instance travaille à la fois.
// - Jamais pendant les tests (start ne fait rien si NODE_ENV=test) ; tick() s'appelle directement.
const os = require("os");
const crypto = require("crypto");
const mongoose = require("mongoose");
const Contract = require("../../models/Contract");
const Invoice = require("../../models/Invoice");
const SchedulerLock = require("../../models/SchedulerLock");
const ReminderLog = require("../../models/ReminderLog");
const ChildSheet = require("../../models/ChildSheet");
const DailyLog = require("../../models/DailyLog");
const SalaryPayment = require("../../models/SalaryPayment");
const SchoolEntry = require("../../models/SchoolEntry");
const SchoolReport = require("../../models/SchoolReport");
const MissionCalendar = require("../../models/MissionCalendar");
const { stateOf } = require("../engagement");
const { contextOf, nameOf, familyLabel, partiesMatch } = require("./access");
const t = require("./time");
const occ = require("./occurrences");
const view = require("./view");
const salary = require("./salary");
const school = require("./school");
const { notify, prefsOf, inQuietHours } = require("./notify");
const TrustCheck = require("../../models/TrustCheck");
const trust = require("../trustContacts");

const OWNER = `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString("hex")}`;
const LOCK = "calendar";
// Verrou plus long que le pire passage, et renouvelé après chaque mission traitée.
const LOCK_TTL_MS = 10 * 60 * 1000;
const INTERVAL_MS = 60 * 1000;
const WINDOW_MS = 2 * 60 * 60 * 1000; // un rappel manqué de plus de 2 h n'est plus envoyé
const CHILD_RETENTION_DAYS = 30;
const MORNING_MIN = 6 * 60 + 30;
const SALARY_MIN = 8 * 60;
const REPORT_MIN = 8 * 60;
const REMINDER_OFFSET = { at: 0, 15: 15, 60: 60 };
const hm = (time) => time.replace(":", " h ");
const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;

async function acquire(now = new Date()) {
  try {
    const doc = await SchedulerLock.findOneAndUpdate(
      { _id: LOCK, $or: [{ until: { $lte: now } }, { owner: OWNER }] },
      { $set: { owner: OWNER, until: new Date(now.getTime() + LOCK_TTL_MS) } },
      { upsert: true, new: true },
    ).lean();
    return doc?.owner === OWNER;
  } catch (err) {
    if (err?.code === 11000) return false; // une autre instance détient le verrou
    throw err;
  }
}
// Prolonge le verrou pendant un long passage ; false si une autre instance l'a repris.
async function renew(now = new Date()) {
  const r = await SchedulerLock.updateOne({ _id: LOCK, owner: OWNER }, { $set: { until: new Date(now.getTime() + LOCK_TTL_MS) } });
  return (r?.matchedCount ?? 1) > 0;
}
const release = () => SchedulerLock.updateOne({ _id: LOCK, owner: OWNER }, { $set: { until: new Date(0) } }).catch(() => {});

// Marque une clé ; false si déjà envoyée (par cette instance ou une autre).
async function once(key) {
  try {
    await ReminderLog.create({ key });
    return true;
  } catch (err) {
    if (err?.code === 11000) return false;
    throw err;
  }
}

// Rappel planifié : pas pendant les heures calmes ni pour une catégorie coupée ; une seule fois.
async function remind(io, key, userId, payload, now, stats) {
  const prefs = await prefsOf(userId);
  if (prefs.muted.includes(payload.category)) return false;
  if (inQuietHours(prefs, t.local(now).minutes)) return false;
  if (!(await once(key))) return false;
  try {
    await notify(io, userId, { ...payload, now, throwOnError: true });
  } catch {
    // Envoi échoué : la clé est rendue pour réessayer au prochain passage.
    await ReminderLog.deleteOne({ key }).catch(() => {});
    return false;
  }
  stats.sent += 1;
  return true;
}
const inWindow = (now, at) => now >= at && now - at < WINDOW_MS;

// Alerte « en retard » : à l'échéance d'une tâche à heure fixe ; pour une tâche « dans la
// journée », 30 min après la fin du dernier créneau du jour, ou à 20:00 sans créneau.
const ALL_DAY_LATE = "20:00";
function lateAlertAt(o, slotsToday, today) {
  if (o.time) return new Date(o.dueAt);
  if (!slotsToday.length) return t.instant(today, ALL_DAY_LATE);
  const end = Math.max(...slotsToday.map((s) => t.toMin(s.end)));
  return new Date(t.instant(today, t.fromMin(end)).getTime() + 30 * t.MIN_MS);
}

async function missionJobs(io, ctx, now, stats, morning) {
  const L = t.local(now);
  const today = L.date;
  const data = await view.loadWindow(ctx, today, t.addDays(today, 2));
  // Aucune alerte surprise : les rappels liés aux créneaux n'existent qu'une fois le planning
  // confirmé par les deux parties. Le salaire suit l'échéance fixée, ou celle par défaut.
  const planConfirmed = (data.calendar?.versions || []).length > 0;
  const slotsToday = planConfirmed ? data.slots.filter((s) => s.date === today && s.status === "planned") : [];
  const tasksToday = data.taskOccs.filter((o) => o.date === today);
  const who = nameOf(ctx, "provider");
  const fam = familyLabel(ctx.contract.terms?.family);

  // Récapitulatif du matin (regroupé par utilisateur, envoyé après la boucle).
  for (const [userId] of [[ctx.familyId], [ctx.providerId]]) {
    const m = morning.get(userId) || { slots: [], tasks: 0 };
    // Côté prestataire, chaque créneau dit pour quelle famille (« Famille Kouassi 7h00–17h00 »).
    const forWho = userId === ctx.providerId ? `${familyLabel(ctx.contract.terms?.family)} ` : "";
    m.slots.push(...slotsToday.map((s) => `${forWho}${hm(s.start)}–${hm(s.end)}`));
    m.tasks += tasksToday.length;
    morning.set(userId, m);
  }

  // Tâches : rappel à l'heure / 15 min / 1 h avant, puis « en retard » (prestataire).
  for (const o of tasksToday) {
    if (o.status === "terminee") continue;
    if (o.time && o.reminder !== "none") {
      const at = new Date(t.instant(today, o.time).getTime() - REMINDER_OFFSET[o.reminder] * t.MIN_MS);
      if (inWindow(now, at)) {
        await remind(io, `task:${o.taskId}:${today}:remind`, ctx.providerId, {
          title: "Rappel de tâche", category: "tasks", offerId: ctx.offerId, ref: o.taskId,
          message: o.reminder === "at" ? `${fam} : une tâche est prévue maintenant.` : `${fam} : une tâche est prévue à ${hm(o.time)}.`,
        }, now, stats);
      }
    }
    if (inWindow(now, lateAlertAt(o, slotsToday, today))) {
      await remind(io, `task:${o.taskId}:${today}:late`, ctx.providerId, {
        title: "Tâche en retard", category: "tasks", offerId: ctx.offerId, ref: o.taskId,
        message: `${fam} : une tâche du jour n'est pas encore terminée. Mettez à jour son statut quand c'est fait.`,
      }, now, stats);
    }
  }

  // Début de créneau non pointé (+15 min) : simple information à la famille.
  for (const s of slotsToday) {
    if (s.status !== "planned" || s.checkIn) continue;
    const at = new Date(t.instant(today, s.start).getTime() + occ.MISSED_AFTER_MIN * t.MIN_MS);
    if (inWindow(now, at)) {
      await remind(io, `noshow:${ctx.contractId}:${today}:${s.start}`, ctx.familyId, {
        title: "Créneau non pointé", category: "checkin", offerId: ctx.offerId, ref: today,
        message: `${who} n'a pas encore pointé son arrivée pour le créneau de ${hm(s.start)}. C'est peut-être un simple oubli.`,
      }, now, stats);
    }
  }

  // Résumé du jour non rempli : 30 min après la fin du dernier créneau pointé, une fois.
  const worked = slotsToday.filter((s) => s.checkIn);
  if (worked.length) {
    const last = worked.reduce((x, y) => (t.toMin(y.end) > t.toMin(x.end) ? y : x));
    const at = new Date(t.instant(today, last.end).getTime() + 30 * t.MIN_MS);
    if (inWindow(now, at) && !(await DailyLog.findOne({ contractId: ctx.contractId, date: today }).select("_id").lean())) {
      await remind(io, `log:${ctx.contractId}:${today}`, ctx.providerId, {
        title: "Résumé du jour à remplir", category: "daily_log", offerId: ctx.offerId, ref: today,
        message: "Prenez 30 secondes pour raconter la journée à la famille.",
      }, now, stats);
    }
  }

  // Salaire, à partir de 8:00 (échéance fixée par la famille, ou par défaut le jour du mois du début) :
  // - famille : J-2, J, puis J+2 si rien n'est déclaré ;
  // - prestataire : J (salaire attendu), J+2 si rien n'est déclaré, et confirmation de réception
  //   2 jours après la déclaration de la famille.
  // Jamais de montant dans les messages : l'estimation est dans l'écran Salaire.
  if (L.minutes >= SALARY_MIN) {
    const sched = data.schedule;
    const declaredFor = (due) => SalaryPayment.findOne({ contractId: ctx.contractId, dueDate: due, status: { $in: ["declared", "received"] } }).select("_id").lean();
    for (const due of data.salaryDue.map((d) => d.date)) {
      const j = due === today ? "j" : due === t.addDays(today, 2) && sched.frequency !== "session" ? "j2" : null;
      if (!j || (await declaredFor(due))) continue;
      const day = t.formatDay(due);
      await remind(io, `salary:${ctx.contractId}:${due}:${j}`, ctx.familyId, {
        title: j === "j" ? "Salaire à verser aujourd'hui" : "Salaire à verser dans 2 jours", category: "salary", offerId: ctx.offerId, ref: due,
        message: `Le salaire de ${who} est attendu le ${day}. Une fois payé, appuyez sur « J'ai versé le salaire » dans l'écran Salaire. ISD n'intervient pas dans ce paiement.`,
      }, now, stats);
      if (j === "j") {
        await remind(io, `salary-expected:${ctx.contractId}:${due}`, ctx.providerId, {
          title: "Votre salaire est attendu aujourd'hui", category: "salary", offerId: ctx.offerId, ref: due,
          message: `${fam} doit vous verser votre salaire aujourd'hui. Dès qu'elle l'indique, une alerte vous demandera de confirmer la réception.`,
        }, now, stats);
      }
    }
    // J+2 sans déclaration : relance des deux côtés (échéances mensuelles et hebdomadaires).
    if (sched.frequency !== "session") {
      const late = t.addDays(today, -2);
      const isDue = salary.dueDatesBetween(sched, late, late).length > 0
        && (!ctx.startDate || late > ctx.startDate) && !(ctx.endedAt && late > t.dateOf(ctx.endedAt));
      if (isDue && !(await declaredFor(late))) {
        const day = t.formatDay(late);
        await remind(io, `salary-late:${ctx.contractId}:${late}`, ctx.familyId, {
          title: "Salaire en retard", category: "salary", offerId: ctx.offerId, ref: late, priority: "high",
          message: `Le salaire de ${who} était attendu le ${day}. Si vous l'avez déjà payé, appuyez sur « J'ai versé le salaire » dans l'écran Salaire ; sinon, prévenez ${who} dans le chat.`,
        }, now, stats);
        await remind(io, `salary-late-p:${ctx.contractId}:${late}`, ctx.providerId, {
          title: "Salaire pas encore indiqué comme versé", category: "salary", offerId: ctx.offerId, ref: late,
          message: `Votre salaire était attendu le ${day}. Parlez-en avec ${fam} dans le chat ; en cas de souci, contactez l'aide ISD.`,
        }, now, stats);
      }
    }
    // Versement déclaré par la famille, sans réponse du prestataire depuis 2 jours.
    const waiting = await SalaryPayment.find({ contractId: ctx.contractId, status: "declared", declaredAt: { $lte: new Date(now.getTime() - 2 * t.DAY_MS) } }).select("_id dueDate").lean();
    for (const p of waiting || []) {
      await remind(io, `salary-confirm:${p._id}`, ctx.providerId, {
        title: "Confirmez la réception de votre salaire", category: "salary", offerId: ctx.offerId, ref: p._id,
        message: `${fam} indique avoir versé votre salaire (échéance du ${t.formatDay(p.dueDate)}). Ouvrez l'écran Salaire et appuyez sur « Oui, je l'ai reçu » ou sur « Je n'ai pas reçu ».`,
      }, now, stats);
    }
  }

  // Bilan scolaire mensuel : le 1er du mois à partir de 8:00, pour le mois précédent.
  if (ctx.serviceType === "tutor" && today.endsWith("-01") && L.minutes >= REPORT_MIN) {
    const month = t.monthOf(t.addDays(today, -1));
    const [entries, cal] = await Promise.all([
      SchoolEntry.find({ contractId: ctx.contractId, date: { $gte: `${month}-01`, $lte: `${month}-31` } }).lean(),
      MissionCalendar.findOne({ contractId: ctx.contractId }).select("subjects").lean(),
    ]);
    if (entries.length) {
      const report = school.buildReport({ month, entries, subjects: cal?.subjects || [] });
      try {
        await SchoolReport.create({ ...report, contractId: ctx.contractId, offerId: ctx.offerId });
      } catch (err) {
        if (err?.code !== 11000) throw err; // déjà créé (autre passage) : on n'envoie que les alertes manquantes
      }
      const monthName = new Date(`${month}-15T12:00:00Z`).toLocaleDateString("fr-FR", { month: "long", timeZone: "UTC" });
      for (const userId of [ctx.familyId, ctx.providerId]) {
        await remind(io, `school:${ctx.contractId}:${month}:${userId}`, userId, {
          title: "Bilan du mois", category: "school", offerId: ctx.offerId, ref: month,
          message: `Le bilan de ${monthName} est disponible dans « Ma semaine ».`,
        }, now, stats);
      }
    }
  }
}

// Contacts de confiance (mission de nounou, famille) tant que les deux contacts ne sont pas cochés :
// 1) « validated » : dès que possible après la validation des engagements (hors heures calmes),
//    seulement si elle date de moins de 7 jours (pas de rattrapage massif) ;
// 2) « eve » : la veille du premier créneau confirmé (ou de la date de début sans planning) à 18:00,
//    jamais pour une veille antérieure à la mise en ligne (TRUST_LAUNCH_AT).
// Nounou sans contacts (ancienne candidature) : aucun rappel. Message neutre, catégorie « trust ».
const TRUST_EVE_TIME = "18:00";
const TRUST_EVE_HORIZON_DAYS = 31;
async function trustJobs(io, ctx, now, stats) {
  if (ctx.serviceType !== "nanny") return;
  const validated = trust.validatedAt(ctx.contract);
  if (!validated || now < validated) return;
  const from = ctx.startDate || t.dateOf(validated);
  const recent = now - validated <= trust.REMINDER_MAX_AGE_MS;
  const eveKey = `trust:eve:${ctx.contractId}`;
  // Au-delà de l'horizon du premier créneau : plus rien à envoyer pour cette mission.
  const eveOpen = now < t.instant(t.addDays(from, TRUST_EVE_HORIZON_DAYS), "00:00")
    && !(await ReminderLog.findOne({ key: eveKey }).select("_id").lean());
  if (!recent && !eveOpen) return;
  const nanny = await trust.loadNanny(ctx.providerId);
  if (!trust.isComplete(nanny)) return;
  if (trust.allCalled(nanny, await trust.checksOf(ctx.contractId))) return;
  const payload = { title: trust.REMINDER.title, message: trust.REMINDER.message, category: "trust", offerId: ctx.offerId };
  if (recent) await remind(io, `trust:validated:${ctx.contractId}`, ctx.familyId, payload, now, stats);
  if (!eveOpen) return;

  // Premier créneau confirmé (planning des deux parties), sinon la date de début.
  let first = null;
  const cal = await view.calendarOf(ctx);
  if ((cal?.versions || []).length) {
    const { slots } = await view.loadSlots(ctx, from, t.addDays(from, TRUST_EVE_HORIZON_DAYS), { cal });
    first = slots.filter(occ.isWorking).map((s) => s.date).sort()[0] || null;
  } else {
    first = ctx.startDate;
  }
  if (!first) return;
  const at = t.instant(t.addDays(first, -1), TRUST_EVE_TIME);
  if (at < trust.TRUST_LAUNCH_AT) return;
  if (inWindow(now, at)) await remind(io, eveKey, ctx.familyId, payload, now, stats);
}

// Suivi des appels (TrustCheck) : supprimé 30 jours après la fin effective (ou si la mission a
// disparu) ; expireAt (index TTL) posé dès qu'une fin est connue, seconde sécurité.
async function purgeTrustChecks(now = new Date()) {
  const ids = await TrustCheck.distinct("contractId", {});
  let purged = 0;
  for (const id of ids) {
    const c = await Contract.findById(id).select("endedAt").lean();
    if (!c || (c.endedAt && retentionEnd(c.endedAt) <= now)) {
      const r = await TrustCheck.deleteMany({ contractId: id });
      purged += r?.deletedCount || 0;
    } else if (c.endedAt) {
      await TrustCheck.updateMany({ contractId: id }, { $set: { expireAt: retentionEnd(c.endedAt) } });
    }
  }
  return purged;
}

// Fiches enfant : supprimées 30 jours après la fin effective (ou si la mission a disparu) ;
// expireAt (index TTL) posé dès qu'une fin est connue, seconde sécurité si ce passage ne tourne pas.
const retentionEnd = (endedAt) => new Date(new Date(endedAt).getTime() + CHILD_RETENTION_DAYS * t.DAY_MS);
async function purgeChildSheets(now = new Date()) {
  const sheets = await ChildSheet.find({}).select("_id contractId expireAt").lean();
  let purged = 0;
  for (const s of sheets) {
    const c = await Contract.findById(s.contractId).select("endedAt").lean();
    const expired = !c || (c.endedAt && retentionEnd(c.endedAt) <= now);
    if (expired) {
      const r = await ChildSheet.deleteOne({ _id: s._id });
      purged += r?.deletedCount || 0;
    } else if (c.endedAt && (!s.expireAt || new Date(s.expireAt).getTime() !== retentionEnd(c.endedAt).getTime())) {
      await ChildSheet.updateOne({ _id: s._id }, { $set: { expireAt: retentionEnd(c.endedAt) } });
    }
  }
  return purged;
}

// Résumés du jour (données sur des mineurs) : contenu effacé 30 jours après la fin effective ;
// seul le nombre de résumés reste (index TTL impossible ici : il supprimerait aussi ce décompte).
const LOG_CONTENT_RESET = { meals: null, napMinutes: null, mood: null, activities: [], incidents: "", notions: "", homework: null, difficulty: null, note: "" };
async function purgeDailyLogs(now = new Date()) {
  const ids = await DailyLog.distinct("contractId", { contentPurgedAt: null });
  let purged = 0;
  for (const id of ids) {
    const c = await Contract.findById(id).select("endedAt").lean();
    if (c && !(c.endedAt && retentionEnd(c.endedAt) <= now)) continue;
    const r = await DailyLog.updateMany({ contractId: id, contentPurgedAt: null }, { $set: { ...LOG_CONTENT_RESET, contentPurgedAt: now } });
    purged += r?.modifiedCount || 0;
  }
  return purged;
}

let lastPurge = 0;
async function tick(io, now = new Date(), { force = false } = {}) {
  const stats = { ran: false, sent: 0, locked: 0, purged: 0 };
  if (!force && mongoose.connection.readyState !== 1) return stats;
  if (!(await acquire(now))) return stats;
  stats.ran = true;
  try {
    const since = new Date(now.getTime() - 2 * t.DAY_MS);
    const contracts = await Contract.find({
      "acceptedAt.family": { $ne: null }, "acceptedAt.provider": { $ne: null },
      $or: [{ endedAt: null }, { endedAt: { $gt: since } }],
    }).lean();
    const invoices = contracts.length ? await Invoice.find({ offerId: { $in: contracts.map((c) => c.offerId) } }).select("offerId family provider status").lean() : [];
    const invoiceOf = new Map(invoices.map((i) => [String(i.offerId), i]));
    const morning = new Map();
    for (const contract of contracts) {
      if (!partiesMatch(invoiceOf.get(String(contract.offerId)), contract)) continue; // même contrôle que les routes
      const state = stateOf(contract, now);
      if (state === "ended") {
        // Fin de préavis atteinte sans action : les parties quittent le calendrier en temps réel.
        // Déjà annoncée (fin immédiate, routes/paymentRoutes.js, ou ancienne clé) : pas de second envoi.
        const legacy = await ReminderLog.findOne({ key: `locked:${contract._id}` }).select("_id").lean();
        if (!legacy && await once(require("../payment").lockedKey(contract.offerId))) {
          for (const id of [contract.family, contract.provider]) io?.to(`user:${String(id)}`).emit("mission:locked", { offerId: String(contract.offerId) });
          stats.locked += 1;
        }
        continue;
      }
      if (state !== "active" && state !== "ending") continue;
      const ctx = contextOf({ invoice: null, contract, role: "family", state, now });
      try {
        await missionJobs(io, ctx, now, stats, morning);
      } catch (err) {
        console.error("planificateur calendrier (mission) :", err?.name || "erreur", err?.code || "");
      }
      try {
        await trustJobs(io, ctx, now, stats);
      } catch (err) {
        console.error("planificateur (contacts de confiance) :", err?.name || "erreur", err?.code || "");
      }
      if (!(await renew(now))) { stats.lost = true; break; } // verrou repris par une autre instance
    }
    const L = t.local(now);
    if (L.minutes >= MORNING_MIN && L.minutes < 10 * 60) {
      for (const [userId, m] of morning) {
        if (!m.slots.length && !m.tasks) continue;
        const parts = [];
        if (m.slots.length) parts.push(`${plural(m.slots.length, "créneau", "créneaux")} (${m.slots.join(", ")})`);
        if (m.tasks) parts.push(plural(m.tasks, "tâche", "tâches"));
        await remind(io, `morning:${userId}:${L.date}`, userId, { title: "Aujourd'hui", category: "morning", offerId: null, message: `Aujourd'hui : ${parts.join(", ")}.` }, now, stats);
      }
    }
    if (force || now.getTime() - lastPurge > 60 * 60 * 1000) {
      stats.purged = await purgeChildSheets(now);
      stats.logsPurged = await purgeDailyLogs(now);
      try {
        stats.trustPurged = await purgeTrustChecks(now);
      } catch (err) {
        console.error("purge des contacts de confiance :", err?.name || "erreur", err?.code || "");
      }
      // Captures de paiement (preuves famille, reçus ISD) : 7 / 90 jours. Base réelle seulement
      // (les tests appellent services/paymentRetention.js directement).
      if (mongoose.connection.readyState === 1) {
        try {
          stats.paymentImagesPurged = await require("../paymentRetention").purgePaymentImages(now);
          // Factures verrouillées sur un paiement reçu mais jamais finalisées (arrêt, erreur) : reprise.
          stats.paymentsResumed = await require("../paymentMatch").resumeLocked({ io });
        } catch (err) {
          console.error("purge des captures de paiement :", err?.name || "erreur", err?.code || "");
        }
        // Suppressions de compte : rappel 2 jours avant, puis anonymisation à l'échéance.
        try {
          stats.deletions = await require("../accountDeletion").runDue(now, { io });
        } catch (err) {
          console.error("suppressions de compte :", err?.name || "erreur", err?.code || "");
        }
        // Statuts de disponibilité périmés : relance (au plus tous les 14 jours par prestataire).
        try {
          stats.availability = await require("../availabilityCheck").runDue(now);
        } catch (err) {
          console.error("statuts de disponibilité :", err?.name || "erreur", err?.code || "");
        }
      }
      lastPurge = now.getTime();
    }
  } finally {
    await release();
  }
  return stats;
}

let timer = null;
function start(io, { intervalMs = INTERVAL_MS } = {}) {
  // Jamais en test (NODE_ENV=test ou lanceur node --test), ni si coupé sur cette instance.
  if (process.env.NODE_ENV === "test" || process.env.NODE_TEST_CONTEXT || process.env.CALENDAR_SCHEDULER === "0" || timer) return null;
  const run = () => tick(io).catch((err) => console.error("planificateur calendrier :", err?.name || "erreur", err?.code || ""));
  setTimeout(run, 10 * 1000).unref();
  timer = setInterval(run, intervalMs);
  timer.unref();
  return timer;
}
function stop() { if (timer) clearInterval(timer); timer = null; }

module.exports = { start, stop, tick, lateAlertAt, acquire, renew, release, once, purgeChildSheets, purgeDailyLogs, purgeTrustChecks, trustJobs, LOCK_TTL_MS, OWNER, CHILD_RETENTION_DAYS };
