// Formes renvoyées à l'app (contrat : api-contract-calendrier). Jamais de champ interne superflu.
const t = require("./time");

const idOf = (v) => (v ? String(v._id || v) : null);
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o?.[k] ?? null]));

const slotDef = (s) => ({ days: s.days || [], start: s.start, end: s.end, subjects: s.subjects || [] });
function plan(cal, today) {
  const versions = (cal?.versions || []).map((v) => ({ slots: v.slots.map(slotDef), effectiveFrom: v.effectiveFrom, proposedBy: v.proposedBy, confirmedAt: v.confirmedAt }))
    .sort((a, b) => (a.effectiveFrom === b.effectiveFrom ? new Date(a.confirmedAt) - new Date(b.confirmedAt) : a.effectiveFrom < b.effectiveFrom ? -1 : 1));
  let current = null;
  for (const v of versions) if (v.effectiveFrom <= today) current = v;
  if (!current && versions.length) [current] = versions;
  const p = cal?.pending;
  return { current, versions, pending: p ? { slots: p.slots.map(slotDef), effectiveFrom: p.effectiveFrom, by: p.by, at: p.at } : null };
}

const exception = (e) => ({ _id: idOf(e), ...pick(e, ["kind", "date", "start", "end", "toDate", "toStart", "toEnd", "by", "status", "createdAt", "respondedAt"]) });
const task = (x) => ({
  _id: idOf(x), ...pick(x, ["title", "details", "date", "time", "durationMin", "priority", "icon", "reminder", "templateKey", "stoppedFrom", "createdAt", "updatedAt"]),
  repeat: { kind: x.repeat?.kind || "none", days: x.repeat?.days || [], until: x.repeat?.until || null },
  history: (x.history || []).map((h) => ({ by: h.by, action: h.action, at: h.at, fields: h.fields || [] })),
});
const occurrenceStatus = (o) => ({ taskId: idOf(o.taskId), date: o.date, status: o.status, note: o.note || "", updatedAt: o.updatedAt || null, history: o.history || [] });
// Pointage : heures retenues (éventuellement corrigées) ET heures serveur d'origine, côte à côte.
const MAX_CORRECTIONS = 3;
const checkIn = (c) => ({
  _id: idOf(c), ...pick(c, ["date", "slotStart", "slotEnd", "arrivedAt", "leftAt"]),
  original: { arrivedAt: c.serverArrivedAt || c.arrivedAt || null, leftAt: c.serverLeftAt || null },
  corrected: (c.corrections || []).length > 0,
  correctionsLeft: Math.max(0, MAX_CORRECTIONS - (c.corrections || []).length),
  corrections: (c.corrections || []).map((k) => pick(k, ["field", "from", "to", "reason", "at"])),
});
const LOG_KEYS = { nanny: ["meals", "napMinutes", "mood", "activities", "incidents", "note"], tutor: ["notions", "homework", "difficulty", "note"] };
const log = (l) => ({ _id: idOf(l), date: l.date, kind: l.kind, ...pick(l, LOG_KEYS[l.kind] || []), createdAt: l.createdAt, updatedAt: l.updatedAt });
const absence = (a) => ({ _id: idOf(a), ...pick(a, ["kind", "by", "from", "to", "reason", "message", "status", "createdAt", "respondedAt"]) });
const RECEIPT_MENTION = "Reçu entre les parties, ce n'est pas une facture ISD.";
function payment(p, ctx) {
  const out = {
    _id: idOf(p), ...pick(p, ["dueDate", "periodFrom", "periodTo", "amount", "method", "paidOn", "declaredAt", "status", "receivedAt", "disputedAt", "disputeMessage"]),
    receipt: null,
  };
  if (p.status === "received" && p.receiptNumber) {
    const terms = ctx?.contract?.terms || {};
    const fam = [terms.family?.firstName, terms.family?.lastName].filter(Boolean).join(" ");
    const pro = [terms.provider?.firstName, terms.provider?.lastName].filter(Boolean).join(" ");
    const method = p.method === "cash" ? "espèces" : "Mobile Money";
    out.receipt = {
      number: p.receiptNumber, issuedAt: p.receivedAt, mention: RECEIPT_MENTION,
      lines: [
        `Salaire de ${Number(p.amount).toLocaleString("fr-FR")} FCFA versé le ${t.formatLong(p.paidOn)} (${method}).`,
        p.periodFrom && p.periodTo ? `Période : du ${t.formatLong(p.periodFrom)} au ${t.formatLong(p.periodTo)}.` : `Échéance : ${t.formatLong(p.dueDate)}.`,
        `Versé par : ${fam || "la famille"}. Reçu par : ${pro || "le prestataire"}, confirmé le ${t.formatLong(t.dateOf(p.receivedAt))}.`,
      ],
    };
  }
  return out;
}
const schoolEntry = (e) => ({ _id: idOf(e), ...pick(e, ["kind", "date", "subject", "rating", "comment", "score", "outOf", "label", "by", "createdAt"]) });
const schoolReport = (r) => ({ _id: idOf(r), ...pick(r, ["month", "sessions", "bySubject", "priorities", "createdAt"]) });
const event = (e) => ({ _id: idOf(e), ...pick(e, ["title", "date", "start", "end", "kind", "note", "createdAt", "updatedAt"]) });

module.exports = { LOG_KEYS, MAX_CORRECTIONS, plan, exception, task, occurrenceStatus, checkIn, log, absence, payment, schoolEntry, schoolReport, event, RECEIPT_MENTION };
