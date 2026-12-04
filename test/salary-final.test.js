// Solde de fin de mission : période (jusqu'au dernier jour travaillé INCLUS), prorata sur la période
// habituelle qui le contient, jamais de chevauchement avec le mois déjà payé.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const salary = require("../services/calendar/salary");
const t = require("../services/calendar/time");

const MONTHLY_5 = { frequency: "monthly", dayOfMonth: 5, weekday: null };
const est = (period) => salary.estimate({ unit: "month", agreedPrice: 68000, frequency: "monthly", period }).amount;

describe("Dernier jour travaillé (time.lastDayOf)", () => {
  test("fin à minuit : la veille ; fin en cours de journée : le jour même", () => {
    assert.equal(t.lastDayOf(new Date("2026-12-25T00:00:00Z")), "2026-12-24");
    assert.equal(t.lastDayOf(new Date("2026-12-24T14:30:00Z")), "2026-12-24");
    assert.equal(t.lastDayOf(null), null);
  });
});

describe("Solde de fin de mission (salary.periodForDue)", () => {
  test("mission du 9 au 24 décembre, échéance le 5 : 16 jours sur 31 (cas de la recette)", () => {
    const p = salary.periodForDue(MONTHLY_5, "2026-12-24", "2026-12-09", "2026-12-24");
    assert.deepEqual([p.periodFrom, p.periodTo, p.fullFrom, p.fullTo, p.final], ["2026-12-09", "2026-12-24", "2026-12-05", "2027-01-04", true]);
    assert.equal(est(p), Math.round((68000 * 16) / 31)); // 35 097, et non 20 816
    assert.equal(salary.estimate({ unit: "month", agreedPrice: 68000, frequency: "monthly", period: p }).label, salary.FINAL_LABEL);
  });

  test("mission commencée plus tôt : le solde part de la dernière échéance, sans chevaucher le mois payé", () => {
    const p = salary.periodForDue(MONTHLY_5, "2026-12-24", "2026-11-09", "2026-12-24");
    assert.equal(p.periodFrom, "2026-12-05");
    assert.equal(p.periodTo, "2026-12-24");
    assert.equal(est(p), Math.round((68000 * 20) / 31));
    // L'échéance habituelle du 5 décembre couvre toujours du 9 novembre (début) au 4 décembre.
    const regular = salary.periodForDue(MONTHLY_5, "2026-12-05", "2026-11-09", "2026-12-24");
    assert.deepEqual([regular.periodFrom, regular.periodTo, !!regular.final], ["2026-11-09", "2026-12-04", false]);
  });

  test("dernier jour = jour d'échéance habituel : la période habituelle plus ce dernier jour", () => {
    const p = salary.periodForDue(MONTHLY_5, "2026-12-05", "2026-10-01", "2026-12-05");
    assert.deepEqual([p.periodFrom, p.periodTo, p.fullFrom, p.fullTo], ["2026-11-05", "2026-12-05", "2026-11-05", "2026-12-04"]);
    assert.equal(est(p), Math.round((68000 * 31) / 30));
  });

  test("échéance habituelle (mission en cours) et fréquence « par séance » : calcul inchangé", () => {
    assert.deepEqual(salary.periodForDue(MONTHLY_5, "2027-01-05", "2026-12-09", null), salary.periodFor(MONTHLY_5, "2027-01-05", "2026-12-09"));
    const session = { frequency: "session", dayOfMonth: null, weekday: null };
    assert.equal(salary.isFinalDue(session, "2026-12-24", "2026-12-24"), false);
  });

  test("échéance hebdomadaire (le vendredi) : solde au prorata de la semaine en cours", () => {
    const weekly = { frequency: "weekly", dayOfMonth: null, weekday: 5 };
    const p = salary.periodForDue(weekly, "2026-12-23", "2026-12-01", "2026-12-23"); // mercredi
    assert.deepEqual([p.periodFrom, p.periodTo, p.fullFrom, p.fullTo], ["2026-12-18", "2026-12-23", "2026-12-18", "2026-12-24"]);
  });
});
