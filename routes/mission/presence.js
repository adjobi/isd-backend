// Pointage (sans géolocalisation, horodatage serveur) et résumé du jour (carnet de bord).
const express = require("express");
const auth = require("../../middleware/authMiddleware");
const restricted = require("../../middleware/restriction");
const CheckIn = require("../../models/CheckIn");
const DailyLog = require("../../models/DailyLog");
const a = require("../../services/calendar/access");
const v = require("../../services/calendar/validate");
const t = require("../../services/calendar/time");
const occ = require("../../services/calendar/occurrences");
const view = require("../../services/calendar/view");
const ser = require("../../services/calendar/serialize");
const salary = require("../../services/calendar/salary");
const { notify, emitUpdate } = require("../../services/calendar/notify");

const router = a.params(express.Router());
const io = (req) => req.app.get("io");
const EARLY_MIN = 120;
const CORRECTION_DAYS = 7;
const hm = (d) => t.formatTime(d).replace(":", " h ");

router.post("/:offerId/checkins", auth, restricted, a.limits.checkin, async (req, res) => {
  try {
    const action = req.body?.action;
    if (!["arrive", "leave"].includes(action)) return a.bad(res, { action: "Action invalide." });
    const wanted = req.body?.slot;
    if (wanted !== undefined && wanted !== null && !t.isTime(wanted)) return a.bad(res, { slot: "Heure invalide (format HH:MM)." });
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    if (ctx.role !== "provider") return a.forbid(res, a.PROVIDER_ONLY);
    const { slots } = await view.loadSlots(ctx, ctx.today, ctx.today);
    // Pointage seulement sur un créneau confirmé (planning accepté par les deux parties).
    const working = slots.filter((s) => s.status === "planned");
    if (!working.length) {
      const absent = slots.some((s) => s.status === "absent" || s.status === "leave");
      const toConfirm = slots.some((s) => s.status === "to_confirm");
      if (!absent && !toConfirm) return a.bad(res, { date: "Aucun créneau prévu aujourd'hui." }); // rien de prévu : erreur de saisie
      return res.status(409).json({ message: absent ? "Vous avez déclaré une absence ce jour-là." : "Le planning n'est pas encore confirmé : pointage impossible." });
    }
    const nowMin = t.local(ctx.now).minutes;
    let slot;
    if (wanted) {
      slot = working.find((s) => s.start === wanted);
      if (!slot) return a.bad(res, { slot: "Aucun créneau prévu à cette date et cette heure." });
    }
    if (action === "arrive") {
      if (!slot) {
        const free = working.filter((s) => !s.checkIn);
        if (!free.length) return res.status(409).json({ message: "Arrivée déjà pointée pour ce créneau." });
        slot = free.find((s) => t.toMin(s.end) > nowMin) || free[free.length - 1];
      }
      if (slot.checkIn) return res.status(409).json({ message: "Arrivée déjà pointée pour ce créneau." });
      if (nowMin < t.toMin(slot.start) - EARLY_MIN) return res.status(409).json({ message: "Trop tôt : vous pourrez pointer 2 h avant le début du créneau." });
      let doc;
      try {
        doc = await CheckIn.create({ contractId: ctx.contractId, offerId: ctx.offerId, date: ctx.today, slotStart: slot.start, slotEnd: slot.end, arrivedAt: ctx.now, serverArrivedAt: ctx.now });
      } catch (err) {
        if (err?.code === 11000) return res.status(409).json({ message: "Arrivée déjà pointée pour ce créneau." });
        throw err;
      }
      const plain = doc.toObject ? doc.toObject() : doc;
      await notify(io(req), ctx.familyId, { title: "Arrivée pointée", category: "checkin", offerId: ctx.offerId, ref: plain._id, message: `${a.nameOf(ctx)} a pointé son arrivée à ${hm(ctx.now)}.` });
      emitUpdate(io(req), ctx, "checkin", { id: String(plain._id), date: ctx.today });
      return res.status(201).json({ checkIn: ser.checkIn(plain) });
    }
    if (!slot) {
      const open = working.filter((s) => s.checkIn && !s.checkIn.leftAt);
      if (!open.length) {
        const any = working.some((s) => s.checkIn);
        return res.status(409).json({ message: any ? "Départ déjà pointé pour ce créneau." : "Pointez d'abord votre arrivée." });
      }
      slot = open[open.length - 1];
    }
    if (!slot.checkIn) return res.status(409).json({ message: "Pointez d'abord votre arrivée." });
    if (slot.checkIn.leftAt) return res.status(409).json({ message: "Départ déjà pointé pour ce créneau." });
    // Heure serveur du départ posée une seule fois ; une correction ne la modifie jamais.
    const saved = await CheckIn.findOneAndUpdate({ _id: slot.checkIn._id, contractId: ctx.contractId, leftAt: null, serverLeftAt: null }, { $set: { leftAt: ctx.now, serverLeftAt: ctx.now } }, { new: true }).lean();
    if (!saved) return res.status(409).json({ message: "Départ déjà pointé pour ce créneau." });
    await notify(io(req), ctx.familyId, { title: "Départ pointé", category: "checkin", offerId: ctx.offerId, ref: saved._id, message: `${a.nameOf(ctx)} a pointé son départ à ${hm(ctx.now)}.` });
    emitUpdate(io(req), ctx, "checkin", { id: String(saved._id), date: ctx.today });
    return res.json({ checkIn: ser.checkIn(saved) });
  } catch (err) {
    return a.serverError(res, err, "pointage");
  }
});

router.patch("/:offerId/checkins/:id", auth, restricted, a.limits.checkin, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    if (ctx.role !== "provider") return a.forbid(res, a.PROVIDER_ONLY);
    const r = v.readCorrection(req.body);
    if (r.errors) return a.bad(res, r.errors);
    const c = await CheckIn.findOne({ _id: req.params.id, contractId: ctx.contractId }).lean();
    if (!c) return res.status(404).json({ message: "Pointage introuvable" });
    if (t.daysBetween(c.date, ctx.today) > CORRECTION_DAYS) return res.status(409).json({ message: `Correction possible pendant ${CORRECTION_DAYS} jours.` });
    if ((c.corrections || []).length >= ser.MAX_CORRECTIONS) return res.status(409).json({ code: "corrections_limit", message: `${ser.MAX_CORRECTIONS} corrections maximum pour ce pointage.` });
    const arrivedAt = r.value.arrivedAt ? t.instant(c.date, r.value.arrivedAt) : new Date(c.arrivedAt);
    const leftAt = r.value.leftAt ? t.instant(c.date, r.value.leftAt) : (c.leftAt ? new Date(c.leftAt) : null);
    const serverArrived = new Date(c.serverArrivedAt || c.arrivedAt);
    const leftRef = c.serverLeftAt ? new Date(c.serverLeftAt) : t.instant(c.date, c.slotEnd);
    const BOUND_MESSAGE = "Correction limitée à 3 h autour de l'heure pointée.";
    if (r.value.arrivedAt && Math.abs(arrivedAt - serverArrived) > salary.CORRECTION_BOUND_MS) return a.bad(res, { arrivedAt: BOUND_MESSAGE });
    if (r.value.leftAt && Math.abs(leftAt - leftRef) > salary.CORRECTION_BOUND_MS) return a.bad(res, { leftAt: BOUND_MESSAGE });
    if (arrivedAt > ctx.now || (leftAt && leftAt > ctx.now)) return a.bad(res, { [r.value.leftAt ? "leftAt" : "arrivedAt"]: "Heure dans le futur." });
    if (leftAt && leftAt <= arrivedAt) return a.bad(res, { leftAt: "Le départ doit être après l'arrivée." });
    const at = new Date();
    const corrections = [];
    if (r.value.arrivedAt) corrections.push({ field: "arrivedAt", from: c.arrivedAt, to: arrivedAt, reason: r.value.reason, at });
    if (r.value.leftAt) corrections.push({ field: "leftAt", from: c.leftAt || null, to: leftAt, reason: r.value.reason, at });
    const saved = await CheckIn.findOneAndUpdate(
      { _id: c._id, updatedAt: c.updatedAt },
      { $set: { arrivedAt, leftAt }, $push: { corrections: { $each: corrections } } },
      { new: true },
    ).lean();
    if (!saved) return res.status(409).json({ message: "Ce pointage vient d'être modifié. Rechargez et réessayez." });
    await notify(io(req), ctx.familyId, {
      title: "Pointage corrigé", category: "checkin", offerId: ctx.offerId, ref: c._id,
      message: `${a.nameOf(ctx)} a corrigé son pointage du ${t.formatDay(c.date)}.`,
    });
    emitUpdate(io(req), ctx, "checkin", { id: String(c._id), date: c.date });
    return res.json({ checkIn: ser.checkIn(saved) });
  } catch (err) {
    return a.serverError(res, err, "correction de pointage");
  }
});

router.get("/:offerId/checkins", auth, a.limits.read, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    const w = v.readWindow(req.query, ctx.today, { defaultFrom: t.addDays(ctx.today, -29), defaultDays: 29 });
    if (w.error) return res.status(400).json({ message: w.error });
    const list = await CheckIn.find({ contractId: ctx.contractId, date: { $gte: w.from, $lte: w.to } }).sort({ date: 1, slotStart: 1 }).lean();
    const minutes = list.reduce((n, c) => { const e = salary.effectiveTimes(c); return n + (e.leftAt ? Math.max(0, Math.round((e.leftAt - e.arrivedAt) / t.MIN_MS)) : 0); }, 0);
    return res.json({ checkIns: list.map(ser.checkIn), totals: { days: new Set(list.map((c) => c.date)).size, minutes } });
  } catch (err) {
    return a.serverError(res, err, "pointages");
  }
});

// ---------- Résumé du jour ----------
router.get("/:offerId/logs", auth, a.limits.read, async (req, res) => {
  try {
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    const w = v.readWindow(req.query, ctx.today, { defaultFrom: t.addDays(ctx.today, -13), defaultDays: 13 });
    if (w.error) return res.status(400).json({ message: w.error });
    const logs = await DailyLog.find({ contractId: ctx.contractId, date: { $gte: w.from, $lte: w.to } }).sort({ date: -1 }).lean();
    return res.json({ logs: logs.map(ser.log) });
  } catch (err) {
    return a.serverError(res, err, "résumés");
  }
});

router.put("/:offerId/logs/:date", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const { date } = req.params;
    if (!t.isDate(date)) return res.status(400).json({ message: "Date invalide." });
    const ctx = await a.loadMission(req, res);
    if (!ctx) return undefined;
    if (ctx.role !== "provider") return a.forbid(res, a.PROVIDER_ONLY);
    if (date > ctx.today || date < t.addDays(ctx.today, -1) || (ctx.startDate && date < ctx.startDate)) {
      return a.bad(res, { date: "Résumé possible pour aujourd'hui ou hier." });
    }
    if (a.afterEnd(ctx, date)) return res.status(409).json({ message: a.AFTER_END });
    // Fusion : les rubriques absentes du corps gardent leur valeur déjà enregistrée.
    const existing = await DailyLog.findOne({ contractId: ctx.contractId, date }).lean();
    const kept = existing ? Object.fromEntries(ser.LOG_KEYS[ctx.serviceType].filter((k) => existing[k] !== undefined).map((k) => [k, existing[k]])) : {};
    const r = v.readLog({ ...kept, ...(req.body && typeof req.body === "object" ? req.body : {}) }, ctx.serviceType);
    if (r.errors) return a.bad(res, r.errors);
    let saved;
    let created = false;
    if (existing) {
      saved = await DailyLog.findOneAndUpdate({ _id: existing._id }, { $set: r.value }, { new: true }).lean();
    } else {
      try {
        const doc = await DailyLog.create({ ...r.value, contractId: ctx.contractId, offerId: ctx.offerId, date, kind: ctx.serviceType });
        saved = doc.toObject ? doc.toObject() : doc;
        created = true;
      } catch (err) {
        if (err?.code !== 11000) throw err;
        saved = await DailyLog.findOneAndUpdate({ contractId: ctx.contractId, date }, { $set: r.value }, { new: true }).lean();
      }
    }
    if (created) {
      await notify(io(req), ctx.familyId, {
        title: "Résumé de la journée", category: "daily_log", offerId: ctx.offerId, ref: date,
        message: `${a.nameOf(ctx)} a rempli le résumé du ${t.formatDay(date)}.`,
      });
    }
    emitUpdate(io(req), ctx, "daily_log", { date });
    return res.status(created ? 201 : 200).json({ log: ser.log(saved) });
  } catch (err) {
    return a.serverError(res, err, "résumé du jour");
  }
});

module.exports = router;
