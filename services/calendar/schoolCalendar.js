// Calendrier scolaire ivoirien pré-rempli : fichiers versionnés config/schoolCalendar/ci-AAAA-AAAA.json
// (DATES INDICATIVES, à mettre à jour chaque année). Le fichier le plus récent est utilisé.
const fs = require("fs");
const path = require("path");

const DIR = path.join(__dirname, "..", "..", "config", "schoolCalendar");
let cache = null;

function load() {
  if (cache) return cache;
  const files = fs.readdirSync(DIR).filter((f) => /^ci-\d{4}-\d{4}\.json$/.test(f)).sort();
  cache = files.map((f) => JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8")));
  return cache;
}

// Calendrier de l'année scolaire en cours (le plus récent disponible).
const current = () => { const all = load(); return all[all.length - 1] || null; };

// Événements de toutes les années connues qui recoupent [from, to].
function eventsBetween(from, to) {
  const out = [];
  for (const cal of load()) {
    for (const e of cal.events) if (e.from <= to && e.to >= from) out.push({ ...e, schoolYear: cal.schoolYear, indicative: true });
  }
  return out;
}

module.exports = { current, eventsBetween };
