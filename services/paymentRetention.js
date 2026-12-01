// Conservation des captures de paiement (les données extraites restent, seules les images partent) :
//   - preuve famille jamais déclarée : supprimée 7 jours après l'envoi ;
//   - preuve famille déclarée : supprimée 90 jours après la décision sur la facture
//     (paiement, refus, annulation ; une facture supprimée libère aussitôt l'image) ;
//   - relevé marchand (CSV / XLSX) : supprimé 90 jours après l'envoi (aussi par index TTL) ;
//   - reçu chargé par l'équipe : supprimé 90 jours après le dernier rapprochement d'une de ses
//     transactions, ou 90 jours après l'envoi si aucune n'a servi.
// Appelé par le planificateur (services/calendar/scheduler.js), sous son verrou ; idempotent.
const Invoice = require("../models/Invoice");
const PaymentProof = require("../models/PaymentProof");
const PaymentReceipt = require("../models/PaymentReceipt");
const ReceivedPayment = require("../models/ReceivedPayment");
const MerchantStatement = require("../models/MerchantStatement");

const DAY_MS = 24 * 60 * 60 * 1000;
const ORPHAN_DAYS = 7;
const KEEP_DAYS = 90;
const BATCH = 500;
const PURGE = (now) => ({ $set: { hasFile: false, purgedAt: now }, $unset: { file: 1 } });
const plus = (date, days) => new Date(new Date(date).getTime() + days * DAY_MS);

// Date de la décision sur une facture, ou null si elle est encore en cours.
function decisionAt(inv) {
  if (!inv) return new Date(0); // facture disparue : rien à conserver
  if (inv.status === "paid" || inv.status === "waived") return inv.paidAt || inv.updatedAt || null;
  if (inv.status === "rejected") return inv.verifiedAt || inv.updatedAt || null;
  if (inv.status === "cancelled") return inv.updatedAt || null;
  return null;
}

async function purgePaymentImages(now = new Date()) {
  const result = { orphans: 0, proofs: 0, receipts: 0 };

  // 1. Preuves jamais déclarées.
  const orphans = await PaymentProof.updateMany(
    { hasFile: true, declaredAt: null, createdAt: { $lt: plus(now, -ORPHAN_DAYS) } },
    PURGE(now),
  );
  result.orphans = orphans?.modifiedCount || 0;

  // 2. Preuves déclarées : échéance fixée à la décision, image supprimée une fois passée.
  //    Seulement les échéances inconnues ou passées (les autres attendent), les plus anciennes d'abord.
  const dueFilter = { $or: [{ deleteAfter: null }, { deleteAfter: { $lte: now } }] };
  const declared = await PaymentProof.find({ hasFile: true, declaredAt: { $ne: null }, ...dueFilter })
    .select("_id invoiceId deleteAfter").sort({ createdAt: 1 }).limit(BATCH).lean();
  for (const p of declared) {
    let due = p.deleteAfter ? new Date(p.deleteAfter) : null;
    if (!due) {
      const inv = await Invoice.findById(p.invoiceId).select("status paidAt verifiedAt updatedAt").lean();
      const at = decisionAt(inv);
      if (!at) continue;
      due = plus(at, inv ? KEEP_DAYS : 0);
      await PaymentProof.updateOne({ _id: p._id }, { $set: { deleteAfter: due } });
    }
    if (due <= now) {
      const r = await PaymentProof.updateOne({ _id: p._id, hasFile: true }, PURGE(now));
      result.proofs += r?.modifiedCount || 0;
    }
  }

  // 3. Reçus de l'équipe.
  //    Échéance (deleteAfter) posée à l'envoi, repoussée tant qu'un rapprochement récent l'exige.
  const receipts = await PaymentReceipt.find({ hasFile: true, ...dueFilter }).select("_id createdAt deleteAfter").sort({ deleteAfter: 1 }).limit(BATCH).lean();
  for (const rc of receipts) {
    if (!rc.deleteAfter && plus(rc.createdAt, KEEP_DAYS) > now) {
      await PaymentReceipt.updateOne({ _id: rc._id }, { $set: { deleteAfter: plus(rc.createdAt, KEEP_DAYS) } });
      continue;
    }
    const matched = await ReceivedPayment.find({ receiptId: rc._id, matchedAt: { $ne: null } }).select("matchedAt").sort({ matchedAt: -1 }).limit(1).lean();
    const last = matched[0]?.matchedAt;
    if (last && plus(last, KEEP_DAYS) > now) {
      await PaymentReceipt.updateOne({ _id: rc._id }, { $set: { deleteAfter: plus(last, KEEP_DAYS) } });
      continue;
    }
    const r = await PaymentReceipt.updateOne({ _id: rc._id, hasFile: true }, PURGE(now));
    result.receipts += r?.modifiedCount || 0;
  }
  // 4. Noms d'expéditeurs lus (tiers) : effacés 90 jours après l'ajout au registre.
  const names = await ReceivedPayment.updateMany({ senderName: { $ne: null }, createdAt: { $lt: plus(now, -KEEP_DAYS) } }, { $set: { senderName: null } });
  result.senderNames = names?.modifiedCount || 0;
  // 5. Relevés marchands échus (l'index TTL fait de même ; ceci garantit l'échéance sans lui).
  const statements = await MerchantStatement.deleteMany({ deleteAfter: { $lte: now } });
  result.statements = statements?.deletedCount || 0;
  return result;
}

module.exports = { purgePaymentImages, decisionAt, ORPHAN_DAYS, KEEP_DAYS };
