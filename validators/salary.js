// Garde-fou du salaire : fourchette réaliste selon l'unité (heure, séance, jour, mois).
// Bloque les erreurs d'unité (ex. 35 000 FCFA « par heure » au lieu de par mois).
// Utilisé pour les propositions de salaire (chat), le tarif du profil et l'inscription.
// L'application affiche les mêmes fourchettes (isd-mobile, src/constants/offers.js) : garder les deux alignées.

const RANGES = Object.freeze({
  hour: { min: 500, max: 25000 },
  session: { min: 500, max: 50000 },
  day: { min: 1000, max: 50000 },
  month: { min: 10000, max: 1000000 },
});
const UNIT_LABEL = { hour: "par heure", session: "par séance", day: "par jour", month: "par mois" };
const fcfa = (n) => `${n.toLocaleString("fr-FR").replace(/\s/g, " ")} FCFA`;

// Montant entier dans la fourchette de l'unité. { value } ou { error }.
// noun : « salaire » (propositions) ou « tarif » (profil, inscription).
function readSalary(v, unit, noun = "salaire") {
  const range = RANGES[unit] || RANGES.month;
  const label = UNIT_LABEL[unit] || UNIT_LABEL.month;
  if (typeof v !== "number" || !Number.isInteger(v)) return { error: "Indiquez un montant entier en FCFA." };
  if (v >= range.min && v <= range.max) return { value: v };
  let error = `Pour un ${noun} ${label}, indiquez un montant entre ${range.min.toLocaleString("fr-FR").replace(/\s/g, " ")} et ${fcfa(range.max)}.`;
  // Montant trop élevé pour une petite unité mais plausible par mois : on suggère l'erreur d'unité.
  if (v > range.max && unit !== "month" && v >= RANGES.month.min && v <= RANGES.month.max) error += " Vouliez-vous dire par mois ?";
  return { error };
}

module.exports = { RANGES, readSalary };
