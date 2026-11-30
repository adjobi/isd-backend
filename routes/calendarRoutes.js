// « Ma semaine » : calendrier de l'utilisateur sur toutes ses missions actives, écran
// « Aujourd'hui », événements personnels privés, préférences d'alertes, modèles de tâches.
const express = require("express");
const auth = require("../middleware/authMiddleware");
const restricted = require("../middleware/restriction");
const PersonalEvent = require("../models/PersonalEvent");
const CalendarPreference = require("../models/CalendarPreference");
const User = require("../models/User");
const a = require("../services/calendar/access");
const v = require("../services/calendar/validate");
const t = require("../services/calendar/time");
const occ = require("../services/calendar/occurrences");
const view = require("../services/calendar/view");
const ser = require("../services/calendar/serialize");
const school = require("../services/calendar/schoolCalendar");
const { prefsOf } = require("../services/calendar/notify");

const router = a.params(express.Router(), ["id"]);
const MAX_EVENTS = 200;

router.get("/task-templates", auth, (req, res) => res.json({ ...v.TEMPLATES, icons: v.ICONS }));
router.get("/school-calendar", auth, (req, res) => res.json(school.current()));

router.get("/", auth, a.limits.read, async (req, res) => {
  try {
    const today = t.today();
    const monday = t.mondayOf(today);
    const w = v.readWindow(req.query, today, { defaultFrom: monday, defaultDays: 6 });
    if (w.error) return res.status(400).json({ message: w.error });
    const missions = await a.activeMissions(req.user.id);
    const out = await Promise.all(missions.map(async ({ ctx, colorIndex }) => {
      const data = await view.loadWindow(ctx, w.from, w.to);
      return {
        mission: a.missionInfo(ctx, colorIndex), occurrences: data.slots, tasks: data.taskOccs,
        absences: data.absences.map(ser.absence), salaryDue: data.salaryDue,
      };
    }));
    const personal = await PersonalEvent.find({ userId: req.user.id, date: { $gte: w.from, $lte: w.to } }).sort({ date: 1, start: 1 }).lean();
    const hasTutor = missions.some((m) => m.ctx.serviceType === "tutor");
    return res.json({ from: w.from, to: w.to, missions: out, personal: personal.map(ser.event), school: hasTutor ? school.eventsBetween(w.from, w.to) : [] });
  } catch (err) {
    return a.serverError(res, err, "ma semaine");
  }
});

router.get("/today", auth, a.limits.read, async (req, res) => {
  try {
    const now = new Date();
    const today = t.today(now);
    const missions = await a.activeMissions(req.user.id, now);
    const slots = [];
    const tasks = [];
    const late = [];
    const absences = [];
    const salaryDue = [];
    let nextSlot = null;
    await Promise.all(missions.map(async ({ ctx, colorIndex }) => {
      const data = await view.loadWindow(ctx, t.addDays(today, -6), t.addDays(today, 7));
      const tag = (x) => ({ ...x, offerId: ctx.offerId, colorIndex });
      for (const s of data.slots) {
        if (s.date === today) slots.push(tag(s));
        if (occ.isWorking(s) && t.instant(s.date, s.end) > now) {
          const at = t.instant(s.date, s.start);
          if (!nextSlot || at < nextSlot.at) nextSlot = { at, offerId: ctx.offerId, date: s.date, start: s.start, end: s.end, colorIndex };
        }
      }
      for (const o of data.taskOccs) {
        if (o.date === today) tasks.push(tag(o));
        if (o.late && o.date <= today) late.push(tag(o));
      }
      for (const d of data.salaryDue) if (d.date >= today) salaryDue.push(tag(d));
      for (const x of data.absences) if (x.from <= today && x.to >= today && x.status !== "cancelled" && x.status !== "declined") absences.push(tag(ser.absence(x)));
    }));
    const byTime = (x, y) => (x.date === y.date ? String(x.start || x.time || "99").localeCompare(String(y.start || y.time || "99")) : x.date < y.date ? -1 : 1);
    if (nextSlot) delete nextSlot.at;
    return res.json({
      date: today, now, missions: missions.map(({ ctx, colorIndex }) => a.missionInfo(ctx, colorIndex)),
      nextSlot, slots: slots.sort(byTime), tasks: tasks.sort(byTime), late: late.sort(byTime), absences,
      salaryDue: salaryDue.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0)),
    });
  } catch (err) {
    return a.serverError(res, err, "aujourd'hui");
  }
});

// ---------- Événements personnels (visibles du seul auteur) ----------
router.get("/events", auth, a.limits.read, async (req, res) => {
  try {
    const today = t.today();
    const w = v.readWindow(req.query, today, { defaultFrom: today, defaultDays: 30 });
    if (w.error) return res.status(400).json({ message: w.error });
    const events = await PersonalEvent.find({ userId: req.user.id, date: { $gte: w.from, $lte: w.to } }).sort({ date: 1, start: 1 }).lean();
    return res.json({ events: events.map(ser.event) });
  } catch (err) {
    return a.serverError(res, err, "événements");
  }
});

router.post("/events", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const today = t.today();
    const r = v.readEvent(req.body, today);
    if (r.errors) return a.bad(res, r.errors);
    const count = await PersonalEvent.countDocuments({ userId: req.user.id, date: { $gte: today } });
    if (count >= MAX_EVENTS) return res.status(409).json({ message: `${MAX_EVENTS} événements à venir maximum.` });
    const doc = await PersonalEvent.create({ ...r.value, userId: req.user.id });
    return res.status(201).json({ event: ser.event(doc.toObject ? doc.toObject() : doc) });
  } catch (err) {
    return a.serverError(res, err, "événement");
  }
});

router.patch("/events/:id", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const current = await PersonalEvent.findOne({ _id: req.params.id, userId: req.user.id }).lean();
    if (!current) return res.status(404).json({ message: "Événement introuvable" });
    const r = v.readEvent(req.body, t.today(), { partial: true });
    if (r.errors) return a.bad(res, r.errors);
    const next = { ...current, ...r.value };
    if (next.end && !next.start) return a.bad(res, { start: "Indiquez l'heure de début." });
    if (next.start && next.end && t.toMin(next.end) <= t.toMin(next.start)) return a.bad(res, { end: "L'heure de fin doit être après l'heure de début." });
    const saved = await PersonalEvent.findOneAndUpdate({ _id: current._id, userId: req.user.id }, { $set: r.value }, { new: true }).lean();
    if (!saved) return res.status(404).json({ message: "Événement introuvable" });
    return res.json({ event: ser.event(saved) });
  } catch (err) {
    return a.serverError(res, err, "événement");
  }
});

router.delete("/events/:id", auth, restricted, a.limits.write, async (req, res) => {
  try {
    const r = await PersonalEvent.deleteOne({ _id: req.params.id, userId: req.user.id });
    if (!r?.deletedCount) return res.status(404).json({ message: "Événement introuvable" });
    return res.json({ deleted: true });
  } catch (err) {
    return a.serverError(res, err, "événement");
  }
});

// ---------- Préférences d'alertes ----------
router.get("/preferences", auth, a.limits.read, async (req, res) => {
  try {
    return res.json({ preferences: await prefsOf(req.user.id) });
  } catch (err) {
    return a.serverError(res, err, "préférences");
  }
});

// Réglage personnel : permis même pour un compte restreint (aucun contenu visible par d'autres).
router.put("/preferences", auth, a.limits.write, async (req, res) => {
  try {
    const r = v.readPreferences(req.body);
    if (r.errors) return a.bad(res, r.errors);
    const set = {};
    if (r.value.muted) set.muted = r.value.muted;
    if (r.value.quietHours) set.quietHours = r.value.quietHours;
    if (r.value.localReminders !== undefined) set.localReminders = r.value.localReminders;
    await CalendarPreference.findOneAndUpdate({ userId: req.user.id }, { $set: set, $setOnInsert: { userId: req.user.id } }, { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
    return res.json({ preferences: await prefsOf(req.user.id) });
  } catch (err) {
    return a.serverError(res, err, "préférences");
  }
});

// Jeton push (future build de production) : enregistré, jamais renvoyé, rien n'en dépend.
router.put("/push-token", auth, a.limits.write, async (req, res) => {
  try {
    const token = req.body?.token;
    if (token !== null && (typeof token !== "string" || !token.trim() || token.length > 200 || /\s/.test(token.trim()))) {
      return a.bad(res, { token: "Jeton invalide." });
    }
    await User.updateOne({ _id: req.user.id }, { $set: { pushToken: token === null ? null : token.trim() } });
    return res.json({ ok: true });
  } catch (err) {
    return a.serverError(res, err, "jeton push");
  }
});

module.exports = router;
