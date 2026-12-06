// Espace ISD : export comptable mensuel (Administrateur, Finances).
// Monté sous /api/admin/exports, derrière auth + adminOnly (routes/adminRoutes.js).
const express = require("express");
const router = express.Router();
const AdminLog = require("../models/AdminLog");
const { requireRight } = require("../middleware/admin");
const exp = require("../services/accountingExport");

router.use(requireRight("payments"));

const MONTH_REFUSED = `Mois invalide : choisissez un mois entre ${exp.FIRST_MONTH} et le mois en cours (format AAAA-MM).`;
const monthOr400 = (req, res) => {
  const r = exp.readMonth(req.query.month);
  if (!r) res.status(400).json({ message: MONTH_REFUSED, errors: { month: MONTH_REFUSED } });
  return r;
};
const serverError = (res, err) => {
  console.error("admin export", err);
  return res.status(500).json({ message: "Export indisponible pour le moment. Réessayez." });
};

router.get("/summary", async (req, res) => {
  try {
    const r = monthOr400(req, res);
    if (!r) return undefined;
    return res.json(await exp.summary(r));
  } catch (err) {
    return serverError(res, err);
  }
});

const FILES = { "invoices.csv": ["factures", exp.invoiceRows], "received.csv": ["encaissements", exp.receivedRows] };
router.get("/:file", async (req, res) => {
  try {
    const f = FILES[req.params.file];
    if (!f) return res.status(404).json({ message: "Export introuvable" });
    const r = monthOr400(req, res);
    if (!r) return undefined;
    const { rows, count } = await f[1](r);
    try {
      await AdminLog.create({ admin: req.user.id, action: "export_downloaded", details: { file: f[0], month: r.month, rows: count }, ip: req.ip || "" });
    } catch (err) {
      console.error("journal admin export_downloaded", err.message);
    }
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="${f[0]}-${r.month}.csv"`);
    res.set("Cache-Control", "no-store");
    return res.send(exp.toCsv(rows));
  } catch (err) {
    return serverError(res, err);
  }
});

module.exports = router;
