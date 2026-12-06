// Espace ISD : rappels des notes internes (communs à toute l'équipe).
// Monté sous /api/admin/notes, derrière auth + adminOnly (routes/adminRoutes.js).
// La création d'une note se fait depuis la fiche : POST /api/admin/users/:userId/notes.
const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const TeamNote = require("../models/TeamNote");
const AdminLog = require("../models/AdminLog");
const { requireRight } = require("../middleware/admin");
const { dueFilter, noteItem, dayOf } = require("../services/teamNotes");
const { pageOf, paged, cut } = require("../utils/paging");

const serverError = (res, err) => {
  console.error("admin notes", err);
  return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
};

// Rappels dus (jour atteint, pas encore faits), les plus anciens d'abord.
router.get("/reminders", async (req, res) => {
  try {
    const now = new Date();
    const page = pageOf(req);
    const { items, hasMore } = cut(await paged(TeamNote.find(dueFilter(now)).sort({ remindOn: 1, createdAt: 1 })
      .populate("user", "firstName lastName role").populate("author", "firstName lastName"), page).lean());
    return res.json({
      today: dayOf(now), page, hasMore,
      reminders: items.map((n) => ({
        ...noteItem(n),
        user: n.user?._id ? { _id: n.user._id, name: `${n.user.firstName || ""} ${n.user.lastName || ""}`.trim() || "Sans nom", role: n.user.role } : null,
      })),
    });
  } catch (err) {
    return serverError(res, err);
  }
});

// Rappel traité.
router.post("/:noteId/done", requireRight("notes"), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.noteId)) return res.status(404).json({ message: "Note introuvable" });
    const now = new Date();
    const note = await TeamNote.findOneAndUpdate(
      { _id: req.params.noteId, remindOn: { $type: "string" }, doneAt: null },
      { $set: { doneAt: now, doneBy: req.user.id } },
      { new: true }
    ).lean();
    if (!note) {
      const existing = await TeamNote.findById(req.params.noteId).select("remindOn doneAt").lean();
      if (!existing) return res.status(404).json({ message: "Note introuvable" });
      if (!existing.remindOn) return res.status(409).json({ message: "Cette note n'a pas de rappel." });
      return res.status(409).json({ message: "Ce rappel est déjà marqué comme fait." });
    }
    try {
      await AdminLog.create({ admin: req.user.id, action: "note_reminder_done", details: { userId: String(note.user), noteId: String(note._id), remindOn: note.remindOn }, ip: req.ip || "" });
    } catch (err) {
      console.error("journal admin note_reminder_done", err.message);
    }
    return res.json({ message: "Rappel marqué comme fait.", doneAt: now });
  } catch (err) {
    return serverError(res, err);
  }
});

module.exports = router;
