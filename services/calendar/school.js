// Bilan mensuel du suivi scolaire (répétiteur) : résumé des séances, progrès, prochaines priorités.
// Fonction pure ; l'envoi est fait par le planificateur (1er du mois, 8:00).
const round1 = (n) => Math.round(n * 10) / 10;

function trendOf(ratings) {
  if (ratings.length < 2) return null;
  const half = Math.floor(ratings.length / 2);
  const avg = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
  const diff = avg(ratings.slice(ratings.length - half)) - avg(ratings.slice(0, half));
  if (diff >= 0.5) return "up";
  if (diff <= -0.5) return "down";
  return "stable";
}

function buildReport({ month, entries = [], subjects = [] }) {
  const inMonth = entries.filter((e) => e.date.startsWith(month)).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const names = [...new Set([...subjects.map((s) => s.name), ...inMonth.map((e) => e.subject)])];
  const bySubject = names.map((subject) => {
    const sessions = inMonth.filter((e) => e.kind === "session" && e.subject === subject);
    const ratings = sessions.map((e) => e.rating).filter(Number.isFinite);
    return {
      subject, sessions: sessions.length,
      avgRating: ratings.length ? round1(ratings.reduce((s, x) => s + x, 0) / ratings.length) : null,
      trend: trendOf(ratings),
      grades: inMonth.filter((e) => e.kind === "grade" && e.subject === subject).map((g) => ({ date: g.date, score: g.score, outOf: g.outOf, label: g.label || "" })),
    };
  }).filter((s) => s.sessions || s.grades.length);
  const priorities = [];
  for (const s of bySubject) {
    if (s.avgRating !== null && s.avgRating < 2.5) priorities.push(`Renforcer ${s.subject} : séances difficiles ce mois-ci.`);
    else if (s.trend === "down") priorities.push(`Surveiller ${s.subject} : les séances sont moins faciles.`);
  }
  for (const s of subjects) {
    if (s.objectives && priorities.length < 5) priorities.push(`Objectif en ${s.name} : ${s.objectives.length > 120 ? `${s.objectives.slice(0, 119)}…` : s.objectives}`);
  }
  if (!priorities.length) priorities.push("Continuer sur cette lancée.");
  return { month, sessions: inMonth.filter((e) => e.kind === "session").length, bySubject, priorities: priorities.slice(0, 5) };
}

module.exports = { buildReport, trendOf };
