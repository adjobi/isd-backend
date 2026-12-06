// Espace ISD : réponses types pour les demandes d'aide.
// Monté sous /api/admin/support-templates (routes/adminRoutes.js, derrière auth + adminOnly).
// Lecture : toute l'équipe. Création, modification, suppression : Administrateur et Modération.
const express = require("express");
const mongoose = require("mongoose");
const SupportTemplate = require("../models/SupportTemplate");
const { requireRight } = require("../middleware/admin");

const MAX_TEMPLATES = 30;
const TITLE_MAX = 60;
const TEXT_MAX = 1000;
const CONTACT_REFUSED = "Réponse type refusée : elle contient des coordonnées (téléphone, email, lien ou réseau social). Seules celles d'ISD sont permises.";

module.exports = ({ hasForeignContact, cleanText, audit }) => {
  const router = express.Router();
  const serverError = (res, err) => {
    console.error("admin support templates", err);
    return res.status(500).json({ message: "Erreur serveur. Réessayez dans un instant." });
  };
  const item = (t) => ({ _id: t._id, title: t.title, text: t.text, updatedAt: t.updatedAt });

  function read(body) {
    const errors = {};
    const title = cleanText(body?.title).replace(/\n/g, " ");
    const text = cleanText(body?.text);
    if (title.length < 2 || title.length > TITLE_MAX) errors.title = `Titre de 2 à ${TITLE_MAX} caractères`;
    if (text.length < 2 || text.length > TEXT_MAX) errors.text = `Texte de 2 à ${TEXT_MAX} caractères`;
    else if (hasForeignContact(text) || hasForeignContact(title)) errors.text = "Retirez les coordonnées";
    if (Object.keys(errors).length) {
      return { status: 400, body: { message: errors.text === "Retirez les coordonnées" ? CONTACT_REFUSED : "Merci de corriger les champs en surbrillance", errors } };
    }
    return { title, text };
  }

  router.param("templateId", (req, res, next, id) => (mongoose.isValidObjectId(id) ? next() : res.status(404).json({ message: "Réponse type introuvable" })));

  router.get("/", async (req, res) => {
    try {
      const list = await SupportTemplate.find({}).sort({ title: 1 }).limit(MAX_TEMPLATES).lean();
      return res.json({ templates: list.map(item), max: MAX_TEMPLATES });
    } catch (err) {
      return serverError(res, err);
    }
  });

  router.post("/", requireRight("moderation"), async (req, res) => {
    try {
      const input = read(req.body);
      if (input.status) return res.status(input.status).json(input.body);
      if (await SupportTemplate.countDocuments({}) >= MAX_TEMPLATES) {
        return res.status(409).json({ message: `${MAX_TEMPLATES} réponses types au maximum : modifiez ou supprimez-en une.` });
      }
      const t = await SupportTemplate.create({ ...input, createdBy: req.user.id, updatedBy: req.user.id });
      await audit(req, "support_template_saved", { templateId: String(t._id), title: t.title, created: true });
      return res.status(201).json({ template: item(t) });
    } catch (err) {
      return serverError(res, err);
    }
  });

  router.put("/:templateId", requireRight("moderation"), async (req, res) => {
    try {
      const input = read(req.body);
      if (input.status) return res.status(input.status).json(input.body);
      const t = await SupportTemplate.findByIdAndUpdate(req.params.templateId, { $set: { ...input, updatedBy: req.user.id } }, { new: true }).lean();
      if (!t) return res.status(404).json({ message: "Réponse type introuvable" });
      await audit(req, "support_template_saved", { templateId: String(t._id), title: t.title, created: false });
      return res.json({ template: item(t) });
    } catch (err) {
      return serverError(res, err);
    }
  });

  router.delete("/:templateId", requireRight("moderation"), async (req, res) => {
    try {
      const t = await SupportTemplate.findByIdAndDelete(req.params.templateId).lean();
      if (!t) return res.status(404).json({ message: "Réponse type introuvable" });
      await audit(req, "support_template_deleted", { templateId: String(t._id), title: t.title });
      return res.json({ message: "Réponse type supprimée." });
    } catch (err) {
      return serverError(res, err);
    }
  });

  return router;
};
module.exports.MAX_TEMPLATES = MAX_TEMPLATES;
