// Détection des coordonnées (chat, avis, paiements, profils publics, réponses de l'équipe ISD).
// Les coordonnées ne sont partagées qu'après paiement de la facture ISD.
//
// Le texte est d'abord NORMALISÉ pour déjouer les contournements :
//   chiffres Unicode (pleine chasse, arabes…) et lettres stylisées → ASCII
//   caractères invisibles (zéro-largeur…) et accents → supprimés
//   lettres cyrilliques/grecques qui imitent des lettres latines → latin
//   nombres en lettres → chiffres (numéros mélangés « zéro sept 09 dix… »)
//   lettres déguisées en chiffres dans un numéro (« O7 O9 1O… »)
//   chiffres déguisés en lettres dans un mot-clé (« faceb00k », « wh4tsapp »)
//   mots-clés épelés ou coupés (« w h a t s a p p », « face-book », « g.mail »)
// Dates, prix, âges et horaires doivent toujours passer : dans le chat, un faux positif
// compte comme un avertissement (fermeture au 3e).

const NUMBER_WORDS = "zero|un|une|deux|trois|quatre|cinq|six|sept|huit|neuf|dix|onze|douze|treize|quatorze|quinze|seize|vingt|trente|quarante|cinquante|soixante|cent";
const WORD_DIGITS = {
  zero: "0", un: "1", une: "1", deux: "2", trois: "3", quatre: "4", cinq: "5", six: "6", sept: "7", huit: "8", neuf: "9",
  dix: "10", onze: "11", douze: "12", treize: "13", quatorze: "14", quinze: "15", seize: "16",
  vingt: "20", trente: "30", quarante: "40", cinquante: "50", soixante: "60", cent: "100",
};

// Lettres d'autres alphabets visuellement identiques à des lettres latines.
const HOMOGLYPHS = {
  а: "a", в: "b", е: "e", ё: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", х: "x", і: "i", ј: "j", ѕ: "s", ԁ: "d", ԛ: "q", ԝ: "w",
  α: "a", β: "b", ε: "e", η: "n", ι: "i", κ: "k", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x", ω: "w",
  // Lettres des langues ivoiriennes (dioula, baoulé) : « wɔɔrɔ » → « wooro », « nsiɛn » → « nsien ».
  ɔ: "o", Ɔ: "o", ɛ: "e", Ɛ: "e", ɲ: "n", Ɲ: "n", ŋ: "n", Ŋ: "n",
};

// Valeur d'un chiffre Unicode : les blocs de chiffres font 10 caractères consécutifs commençant par 0.
function digitValue(ch) {
  const cp = ch.codePointAt(0);
  let zero = cp;
  while (cp - zero < 9 && /\p{Nd}/u.test(String.fromCodePoint(zero - 1))) zero -= 1;
  return String(cp - zero);
}

function normalize(text) {
  // Chiffres « keycap » (0️⃣) et sélecteurs de variante : on garde le chiffre seul.
  let s = String(text || "").replace(/[\p{Me}\uFE0E\uFE0F]/gu, "").normalize("NFKC");
  // « x » minuscule seul entre deux nombres : signe de multiplication (« 2 x 45 min »,
  // « 0 x 70 x 140 cm »), jamais le romain X.
  // Dimensions / durées (« 0 x 70 x 140 cm », « 2 x 45 min ») : jamais des chiffres d'un numéro.
  s = s.replace(/\d+(?:[ \t]*x[ \t]*\d+)+[ \t]*(?:cm|mm|m|km|min|mn|h|kg|g|l|ml|cl|ans?|fois|places?|jours?|semaines?|mois|personnes?|enfants?)\b/gi, (m) => (/x/.test(m) ? " # " : m));
  s = s.replace(/(?<=\d[ \t]*)x(?=[ \t]*\d)/g, " fois ");
  s = s.replace(/\p{Nd}/gu, (d) => (/[0-9]/.test(d) ? d : digitValue(d)));
  s = s.replace(/[\p{Cf}͏ᅟᅠㅤﾠ]/gu, ""); // caractères invisibles
  s = s.normalize("NFD").replace(/\p{Mn}/gu, "").toLowerCase(); // accents
  s = s.replace(/./gu, (c) => HOMOGLYPHS[c] || c);
  s = s.replace(/[‐-―−]/g, "-").replace(/[‘’ʼ]/g, "'");
  return s;
}

// Numéro : chiffres séparés par au plus 3 séparateurs (espaces, points, tirets, barres, parenthèses…).
// La virgule ne compte que collée (« 07,09,… ») pour laisser passer « 60 000, 70 000 ».
const SEP = String.raw`(?:[\s.\-_\/\\()\[\]{}|+*#~'"=]|,(?!\s))`;
const DIGIT_RUN = new RegExp(String.raw`\+?\d(?:${SEP}{0,3}\d)+`, "g");
// Date complète (8 chiffres) : « 12/05/1995 », et aussi avec des espaces « 05 12 2021 » si jour et
// mois sont valides (un numéro à 8 chiffres n'existe plus depuis 2021).
const DATE_ONLY = /^(?:\d{1,2}[/.-]\d{1,2}[/.-](?:19|20)\d{2}|(?:0?[1-9]|[12]\d|3[01]) (?:0?[1-9]|1[0-2]) (?:19|20)\d{2})$/;

// ---------- Nombres en lettres (français, anglais, phonétique courante) ----------
const UNITS = {
  zero: 0, un: 1, une: 1, deux: 2, trois: 3, quatre: 4, cinq: 5, six: 6, sept: 7, huit: 8, neuf: 9,
  one: 1, two: 2, three: 3, four: 4, five: 5, seven: 7, eight: 8, nine: 9,
  set: 7, nef: 9, katr: 4, kat: 4, senk: 5, sink: 5, trwa: 3, wit: 8, sis: 6, de: null,
};
delete UNITS.de; // « de » : trop courant, jamais converti
const TEENS = {
  dix: 10, onze: 11, douze: 12, treize: 13, quatorze: 14, quinze: 15, seize: 16,
  ten: 10, eleven: 11, twelve: 12, di: 10, douz: 12,
};
const TENS = {
  vingt: 20, vingts: 20, vin: 20, trente: 30, quarante: 40, cinquante: 50, soixante: 60,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60,
};
const REPEAT = { double: 2, triple: 3 };
const isNumWord = (w) => w in UNITS || w in TEENS || w in TENS || w === "cent" || w === "hundred";

// Une suite de nombres en lettres → nombres (« vingt-cinq » → 25, « soixante-dix-sept » → 77,
// « quatre-vingt-neuf » → 89, « double zéro » → 0 0).
function parseNumberWords(words) {
  const out = [];
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (w in REPEAT && i + 1 < words.length && words[i + 1] in UNITS) {
      for (let k = 0; k < REPEAT[w]; k += 1) out.push(UNITS[words[i + 1]]);
      i += 2;
    } else if (w in TENS || (w === "quatre" && /^vingts?$/.test(words[i + 1] || ""))) {
      let v = w === "quatre" ? 80 : TENS[w];
      i += w === "quatre" ? 2 : 1;
      if (words[i] === "et" && (words[i + 1] === "un" || words[i + 1] === "onze")) i += 1;
      if ((v === 60 || v === 80) && words[i] in TEENS) {
        v += TEENS[words[i]];
        i += 1;
        if (v % 10 === 0 && ["sept", "huit", "neuf", "set", "wit", "nef"].includes(words[i])) { v += UNITS[words[i]]; i += 1; }
      } else if (words[i] in UNITS && UNITS[words[i]] > 0) {
        v += UNITS[words[i]];
        i += 1;
      }
      out.push(v);
    } else if (w in TEENS) {
      let v = TEENS[w];
      i += 1;
      if (v === 10 && ["sept", "huit", "neuf", "set", "wit", "nef"].includes(words[i])) { v += UNITS[words[i]]; i += 1; }
      out.push(v);
    } else if (w in UNITS) {
      out.push(UNITS[w]);
      i += 1;
    } else if (w === "cent" || w === "hundred") {
      out.push(100);
      i += 1;
    } else {
      i += 1; // « et », « double » seul
    }
  }
  return out;
}

// Remplace chaque suite de nombres en lettres par ses chiffres ; renvoie aussi le plus long
// enchaînement de mots-nombres (indice fort d'un numéro dicté).
function wordsToDigits(s) {
  const tokens = s.match(/[a-z]+|[^a-z]+/g) || [];
  let out = "";
  let run = [];
  let pending = ""; // séparateurs entre deux mots d'une même suite
  let longest = 0;
  const flush = () => {
    if (run.some(isNumWord)) {
      longest = Math.max(longest, run.filter(isNumWord).length);
      out += ` ${parseNumberWords(run).join(" ")} `;
    } else out += run.join(" ");
    run = [];
  };
  for (const t of tokens) {
    const isWord = /^[a-z]+$/.test(t);
    if (isWord && (isNumWord(t) || t in REPEAT || (t === "et" && run.length))) {
      if (!run.length) out += pending;
      pending = "";
      run.push(t);
    } else if (!isWord && run.length && /^[\s,.\-]*$/.test(t)) {
      pending = t;
    } else {
      if (run.length) flush();
      out += pending + t;
      pending = "";
    }
  }
  if (run.length) flush();
  out += pending;
  return { text: out, longest };
}

// Chiffres romains et nombres en langues locales, seulement dans une suite numérique
// (validators/numericSequence.js) : mode "strict" pour un texte, "fragment" pour la mémoire.
const { expandNumericTokens: expandRaw, romanValue, localValue } = require("./numericSequence");
const expandNumeric = (s, mode) => expandRaw(s, {
  mode, isNumWord, isRepeat: (w) => w in REPEAT, parseNumberWords,
  isPhone: (digits) => ivorianNumbers(digits).length > 0,
});

// ---------- Regroupement des chiffres ----------
// Texte réduit aux chiffres utiles : dates, heures et montants sont neutralisés (ils ne forment
// jamais un numéro), symboles et emojis deviennent des espaces.
const BREAK = " # ";
function digitText(s) {
  let t = s.replace(/[\p{So}\p{Sk}\p{Extended_Pictographic}\p{Co}]/gu, " ");
  // Dates : 12/05/1995, 01-12-2026, 12/05
  t = t.replace(/(?<!\d)\d{1,2}[/.-]\d{1,2}(?:[/.-](?:19|20)?\d{2})?(?![\d/.-]?\d)/g, BREAK);
  // Heures : 7h, 7h30, 18 h, 12:30 (pas « 07h09h10… »)
  t = t.replace(/(?<!\d[a-z]?)\b(?:[01]?\d|2[0-3])\s?(?:h|:)\s?(?:[0-5]\d)?(?![a-z:]?\s?\d)/g, BREAK);
  // Montants : 60 000, 75.000, 70000, 50 000 FCFA, 30 mille
  t = t.replace(/(?<!\d)\d{1,3}(?:[\s.]\d{3})+(?![\d])/g, BREAK);
  t = t.replace(/(?<!\d)\d+000(?!\d)/g, BREAK);
  t = t.replace(/(?<!\d)\d+\s*(?:fcfa|f cfa|cfa|francs?|mille|k)\b/g, BREAK);
  // Années (« nés en 2018 et 2020, 2022 ») ; un numéro écrit d'un bloc reste vu par DIGIT_RUN.
  t = t.replace(/(?<!\d)(?:19|20)\d{2}(?!\d)/g, BREAK);
  return t;
}

// Groupes de chiffres séparés par de courts intervalles (≤ 6 caractères visibles :
// « 07 et 09 », « 07a09 », « 07 - - - - 09 », espaces multiples).
const GAP_MAX = 6;
function digitGroups(t) {
  const groups = [];
  const re = /\d+|[^\d]+/g;
  let cur = "";
  let m;
  while ((m = re.exec(t))) {
    const part = m[0];
    if (/^\d/.test(part)) cur += part;
    else if (part.includes("#") || part.replace(/\s/g, "").length > GAP_MAX) {
      if (cur) groups.push(cur);
      cur = "";
    }
  }
  if (cur) groups.push(cur);
  return groups;
}

// Suite de montants ou d'années (« 50 000 - 60 000 FCFA », « 25000/30000 », « 2018-2020 ») :
// jamais un numéro. Chaque groupe (séparé par « - », « / » ou « , ») doit être un montant
// (multiple de 500 entre 500 et 2 000 000, sans 0 initial ; ou suivi d'une devise) ou une année.
const CURRENCY_AFTER = /^\s*(?:f\s?cfa|cfa|francs?|f|k|mille)\b/;
const isYear = (g) => /^(?:1[5-9]|20)\d{2}$/.test(g); // « Henri IV, 1589-1610 », « 2018-2020 »
function isAmount(g) {
  if (!/^[1-9]\d{0,2}(?:[ .]\d{3})+$|^[1-9]\d{2,6}$/.test(g)) return false;
  const n = Number(g.replace(/[ .]/g, ""));
  return n >= 500 && n <= 2000000 && n % 500 === 0;
}
function amountsOrYears(match, after = "") {
  const groups = match.trim().split(/\s*[-/,]\s*/).filter(Boolean);
  if (groups.length < 2) return false;
  const currency = CURRENCY_AFTER.test(after);
  return groups.every((g) => isAmount(g) || isYear(g) || (currency && /^[1-9][\d .]*$/.test(g)))
    && (groups.every(isYear) || !groups.some(isYear));
}

// Formes des numéros ivoiriens : mobiles 01/05/07 et fixes 21/25/27, 10 chiffres, indicatif 225 facultatif.
const IVORIAN = /(?:225)?0[157]\d{8}|(?:225)?2[157]\d{8}/g;
function ivorianNumbers(digits) {
  return digits.match(IVORIAN) || [];
}
const isAllowed = (number, allowPhones) => allowPhones.some((p) => {
  const core = number.replace(/^225(?=\d{10}$)/, "");
  return core === p.slice(-10) || number === p;
});

function hasPhoneNumber(s, allowPhones) {
  const expanded = expandNumeric(s, "strict");
  if (expanded !== s && hasPhoneNumberPlain(expanded, allowPhones)) return true;
  return hasPhoneNumberPlain(s, allowPhones);
}
function hasPhoneNumberPlain(s, allowPhones) {
  const words = wordsToDigits(s).text;
  // Dans une suite qui contient déjà un chiffre : o → 0, i / l / | → 1.
  const variants = [s, words].map((v) => v.replace(/[0-9oil|]*\d[0-9oil|]*/g, (tok) => tok.replace(/o/g, "0").replace(/[il|]/g, "1")));
  for (const v of variants) {
    const run = new RegExp(DIGIT_RUN.source, "g");
    let x;
    while ((x = run.exec(v))) {
      const m = x[0];
      const digits = m.replace(/\D/g, "");
      if (digits.length < 8) continue;
      if (digits.length === 8 && DATE_ONLY.test(m)) continue;
      if (amountsOrYears(m, v.slice(x.index + m.length))) continue;
      if (allowPhones.some((p) => digits === p || digits === p.slice(-10) || digits === `00${p}`)) continue;
      return true;
    }
    // Chiffres éparpillés (lettres, mots, emojis, longs séparateurs entre eux)
    for (const g of digitGroups(digitText(v))) {
      if (ivorianNumbers(g).some((n) => !isAllowed(n, allowPhones))) return true;
    }
  }
  return false;
}

// Chiffres d'un message, pour la mémoire entre messages (numéro dicté en plusieurs fois).
function messageDigits(text) {
  const s = expandNumeric(normalize(text), "fragment");
  const words = wordsToDigits(s).text.replace(/[0-9oil|]*\d[0-9oil|]*/g, (tok) => tok.replace(/o/g, "0").replace(/[il|]/g, "1"));
  return digitGroups(digitText(words)).join("");
}

// Un numéro reconstitué à partir des derniers fragments (dont celui du message courant) ?
// fragments : chaînes de chiffres, du plus ancien au plus récent ; la dernière est le message courant.
function phoneAcrossMessages(fragments, { allowPhones = [] } = {}) {
  const list = fragments.filter(Boolean);
  if (list.length < 2) return false;
  const current = list[list.length - 1];
  const joined = list.join("");
  const before = joined.slice(0, joined.length - current.length);
  const found = ivorianNumbers(joined).filter((n) => !isAllowed(n, allowPhones));
  if (!found.length) return false;
  // Le numéro doit utiliser le message courant (sinon il a déjà été traité).
  return ivorianNumbers(before).length < found.length || !before.includes(found[found.length - 1]);
}

// ---------- Mémoire du chat (numéro dicté en plusieurs messages) ----------
// Un message n'entre dans la mémoire que s'il ressemble à un MORCEAU DE NUMÉRO : chiffres,
// nombres en lettres, romains ou mots locaux, avec au plus quelques mots de liaison
// (« puis », « ensuite », « c'est »…) ou d'intention (« mon numéro »). Jamais : une année, une
// période, un prix, une date, une heure, une quantité avec unité (« 2 jours sur 7 »,
// « Henri IV, 1589-1610 », « 2 x 45 min »), ni un texte ordinaire. 2 chiffres au moins.
const CHAT_FILLER = new Set(("puis ensuite apres et alors donc ok bon voila voici c est c'est cest le la les suite fin debut reste encore "
  + "plus enfin moi stp svp oui la-suite et-puis du coup bref donc tiens").split(/\s+/));
const CHAT_INTENT = new Set("numero num numer tel telephone portable contact appelle appelez appel bipe joins joignez mon ma whatsapp wa".split(" "));
function chatFragment(text) {
  const s = expandNumeric(normalize(text), "fragment");
  if (/[%€$£]/.test(s)) return null;
  let filler = 0;
  let intent = false;
  for (const w of s.match(/[a-z][a-z']*/g) || []) {
    if (isNumWord(w) || w in REPEAT) continue;
    if (CHAT_INTENT.has(w)) { intent = true; continue; }
    if (CHAT_FILLER.has(w)) { filler += 1; continue; }
    return null; // autre mot : texte ordinaire, unité, nom (« Henri IV », « jours », « min »)
  }
  const words = wordsToDigits(s).text.replace(/[0-9oil|]*\d[0-9oil|]*/g, (tok) => tok.replace(/o/g, "0").replace(/[il|]/g, "1"));
  if (/(?<!\d)\d{1,2}[/.-]\d{1,2}(?:[/.-](?:19|20)?\d{2})?(?![\d/.-]?\d)/.test(words)) return null; // date
  if (/(?<!\d)(?:[01]?\d|2[0-3])\s?(?:h|:)\s?(?:[0-5]\d)?(?![a-z:]?\s?\d)/.test(words)) return null; // heure
  if (/(?<!\d)(?:1[5-9]|20)\d{2}(?!\d)/.test(words)) return null; // année, période
  // Montant (« 50 000 », « 75000 ») : sans 0 initial, multiple de 500. « 070 910 » reste un morceau.
  if ((words.match(/(?<!\d)\d{1,3}(?:[\s.]\d{3})+(?!\d)|(?<!\d)\d+000(?!\d)/g) || []).some(isAmount)) return null;
  const t = words.replace(/[\p{So}\p{Sk}\p{Extended_Pictographic}\p{Co}]/gu, " ");
  const d = digitGroups(t).join("");
  if (d.length < 2) return null;
  return { d, pure: filler === 0 || intent, intent };
}

// Numéro reconstitué dans la mémoire du chat : fragments dans l'ordre d'envoi, le numéro commence
// au DÉBUT d'un fragment (01/05/07/21/25/27, « 225 » facultatif) et utilise le message courant.
// list : [{ d, pure }] du plus ancien au courant. Renvoie null ou { strong } (strong : tous les
// morceaux utilisés sont purement numériques ou annoncés comme un numéro).
const IVORIAN_START = /^(?:225)?(?:0[157]|2[157])\d{8}/;
function chatPhoneAcross(list, { allowPhones = [] } = {}) {
  const frags = list.filter((f) => f && f.d);
  if (frags.length < 2) return null;
  for (let k = 0; k < frags.length - 1; k += 1) {
    const joined = frags.slice(k).map((f) => f.d).join("");
    const m = IVORIAN_START.exec(joined);
    if (!m || isAllowed(m[0], allowPhones)) continue;
    if (m[0].length <= frags.slice(k, -1).map((f) => f.d).join("").length) continue; // sans le message courant
    let len = 0;
    let n = k;
    while (n < frags.length && len < m[0].length) { len += frags[n].d.length; n += 1; }
    const used = frags.slice(k, n);
    return { strong: used.every((f) => f.pure !== false) || used.some((f) => f.intent) };
  }
  return null;
}

// ---------- Chaîne suspecte (« alerte cas de fraude et masque à partir du deuxième message ») ----------
// Début suspect : morceau de numéro (chatFragment) qui commence par un indicatif ivoirien
// (01/05/07/21/25/27, précédé ou non de 225 / +225 / 00225), sans être un numéro complet.
// Renvoie les chiffres du début (sans 00 / 225), ou null.
// Message PUREMENT numérique : chiffres, nombres en lettres, romains, mots locaux, avec au plus un
// mot de liaison (« puis », « et », « c'est »…) et des mots d'intention (« mon numéro »). Ni
// question, ni article, préposition ou mot de contexte (« Le 27 ? », « à 8h », « né le 07 09 »).
const CHAIN_LINK = new Set(["puis", "ensuite", "et", "apres", "c'est", "cest", "est", "voici", "voila", "suite", "fin", "reste"]);
function numericOnly(text) {
  if (/[?¿]/.test(String(text || ""))) return false;
  const expanded = expandNumeric(normalize(text), "fragment");
  let links = 0;
  for (const w of expanded.match(/[a-z][a-z']*/g) || []) {
    if (isNumWord(w) || w in REPEAT || CHAT_INTENT.has(w) || w === "c") continue;
    if (CHAIN_LINK.has(w)) { links += 1; continue; }
    return false;
  }
  return links <= 1 && /\d/.test(wordsToDigits(expanded).text);
}
const coreDigits = (d) => d.replace(/^00(?=225)/, "").replace(/^225(?=[02])/, "");
function chainStart(text) {
  if (!numericOnly(text)) return null;
  const f = chatFragment(text); // ni année, montant, date, heure pour ouvrir une chaîne
  if (!f) return null;
  const core = coreDigits(f.d);
  if (!/^(?:0[157]|2[157])/.test(core) || core.length >= 10) return null;
  return core;
}
// Numéro atteint par la chaîne : 10 chiffres, ou 8 (ancien format).
const chainComplete = (digits) => /^(?:0[157]|2[157])\d{6}/.test(coreDigits(digits));

// Chiffres d'un message de la chaîne qui comptent pour la reconstitution : années, montants et
// nombres compris (« 2025 », « 2400 ») ; heures, dates et quantités avec unité exclues
// (« à 14h », « le 12/05 », « 3 enfants ») — masquées quand même, mais jamais une tentative.
const QUANTITY = /\d+\s*(?:h\d*|heures?|min(?:utes?)?|mn|jours?|j|semaines?|mois|ans?|fois|enfants?|eleves?|seances?|cm|mm|km|kg|g|l|ml|cl|%|places?|personnes?)\b/g;
function chainDigits(text) {
  // Chiffres dans une phrase (date, heure, âge…) : masqués, jamais comptés pour la tentative.
  if (!numericOnly(text)) return "";
  let s = expandNumeric(normalize(text), "fragment");
  s = wordsToDigits(s).text;
  s = s.replace(/(?<!\d)\d{1,2}[/.-]\d{1,2}(?:[/.-](?:19|20)?\d{2})?(?![\d/.-]?\d)/g, " ");
  s = s.replace(/(?<!\d)(?:[01]?\d|2[0-3])\s?(?:h|:)\s?(?:[0-5]\d)?(?![a-z:]?\s?\d)/g, " ");
  s = s.replace(QUANTITY, " ");
  return s.replace(/\D/g, "");
}

// Masque chaque élément numérique d'un message (chiffres, nombres en lettres FR / EN, romains en
// MAJUSCULES, mots dioula / baoulé / nouchi) : { value, count }.
const MASKED_WORDS = new Set([...Object.keys(UNITS), ...Object.keys(TEENS), ...Object.keys(TENS), "cent", "cents", "hundred", "mille", "thousand", "double", "triple"]);
function maskNumericTokens(text) {
  let count = 0;
  const value = String(text || "").replace(/\p{Nd}+(?:[\uFE0F\u20E3]+)?|\p{L}+/gu, (tok) => {
    if (/^\p{Nd}/u.test(tok)) { count += 1; return MASK; }
    const w = normalize(tok);
    const roman = tok === tok.toUpperCase() && /^[IVXLCO]+$/.test(tok) && romanValue(w) !== null;
    if (MASKED_WORDS.has(w) || roman || localValue(w) !== null) { count += 1; return MASK; }
    return tok;
  });
  return { value, count };
}

// Intention de partager ses coordonnées, sans coordonnée : signalée, jamais bloquée.
const INTENT = /\b(?:(?:mon|ma|notre|ton|ta|votre|ses?|son)\s+(?:numero|num|tel|telephone|portable|contact|mail|e-?mail|adresse mail)|(?:appelle|appel|appelez|bipe|bipez|biper|contacte|contactez|joins|joignez|ecris|ecrivez|texte|sms)[- ]?(?:moi|nous)|donne(?:[- ]moi)?\s+ton\s+(?:numero|num|contact|tel))\b/;
const mentionsSocialNetwork = (text) => mentionsSocial(normalize(text));
const hasContactIntent = (text) => { const s = normalize(text); return INTENT.test(s) || mentionsSocial(s); };

// Mots-clés longs : tolèrent 2 séparateurs entre les lettres, et le « leet » (0→o, 4→a…).
const LONG_KEYWORDS = ["whatsapp", "whatsap", "watsap", "watsapp", "ouatsap", "wassap", "facebook", "messenger", "instagram", "telegram", "snapchat",
  "tiktok", "linkedin", "twitter", "gmail", "yahoo", "hotmail", "outlook", "icloud", "arobase", "protonmail",
  "viber", "skype", "discord", "botim", "wechat", "youtube"];
const LEET = { 0: "o", 1: "i", 3: "e", 4: "a", 5: "s", 7: "t", 8: "b", "@": "a", $: "s" };
const SPACED_KEYWORDS = new RegExp(`(?:^|[^a-z])(?:${LONG_KEYWORDS.map((k) => k.split("").join("[^a-z0-9]{0,2}")).join("|")})`, "g");
const EMAIL_PROVIDERS = new Set(["gmail", "yahoo", "hotmail", "outlook", "icloud", "arobase", "protonmail"]);
// Mot-clé long écrit d'un bloc (« whatsapp ») : géré par socialWithIdentifier ; sauf fournisseur d'email.
// Épelé / coupé / leet : toujours un contact. Suivi d'une lettre (« discorde », « telegramme ») : autre mot.
function spacedKeyword(text, original = null) {
  SPACED_KEYWORDS.lastIndex = 0;
  let m;
  while ((m = SPACED_KEYWORDS.exec(text))) {
    const start = m.index + (m[0].length - m[0].replace(/^[^a-z]/, "").length);
    const end = m.index + m[0].length;
    const word = text.slice(start, end);
    if (/[a-z]/.test(text[end] || "")) continue;
    if (/[^a-z]/.test(word) || EMAIL_PROVIDERS.has(word)) return true;
    // Version « leet » : des chiffres remplaçaient des lettres à cet endroit → déguisement.
    if (original !== null && original.slice(start, end) !== word) return true;
  }
  return false;
}

const PATTERNS = [
  // Numéro écrit entièrement en lettres : au moins 6 nombres à la suite
  new RegExp(`(?:\\b(?:${NUMBER_WORDS})(?:[\\s,.\\-]+|$)){6,}`),
  // Email, y compris déguisé : « jean (at) gmail (dot) com », « jean arobase … point com »
  /[^\s@]+@[^\s@]+\.[a-z]{2,}/,
  /[a-z0-9._-]+\s*@\s*[a-z0-9-]+\s*\.\s*[a-z]{2,}\b/,
  /[([{<]\s*(?:at|arobase|chez)\s*[)\]}>]/,
  /\b(?:point|dot)\s*(?:com|ci|fr|net|org)\b/,
  // Liens et noms de domaine
  /(?:https?:\/\/|www\.)/,
  /\b[a-z0-9-]+\.(?:com|ci|net|org|fr|me|io|ly|co|app)\b/,
  // Liens de messagerie : toujours un contact
  /\b(?:wa\.me|t\.me|w\.a)\b/,
  // Pseudo @...
  /(?:^|\s)@[a-z0-9_.]{3,}/,
  // Pages de liens
  /\blinktr\.?ee\b|\blinktree\b/,
];

// Réseaux sociaux et messageries : le NOM seul (« Je connais bien Tiktok », « Wa, je suis sérieuse »)
// n'est pas une coordonnée (rappel au plus, voir hasContactIntent). Il le devient avec un
// identifiant à côté : « mon tiktok c'est aya_k », « insta : aya », « tiktok aya », « ayakouassi sur ig ».
const SOCIAL_RE = new RegExp(String.raw`\b(?:whats\s*app|whatsap|watsap|ouatsap|wa|facebook|fb|messenger|insta(?:gram)?|ig|tik\s*tok|snap(?:\s*chat)?|telegram|signal|imo|linkedin|twitter|wh?ass?app?|wh?atsp|wtsp|wsp|wpp|whatsa|viber|skype|discord|botim|we\s*chat|tg|you\s*tube|threads|faceb+o+k|(?:fe(?:ss?e?|ce|s)|fa(?:ce|ss?e?|is))\s*-?\s*b(?:ou|oo|u)(?:c|k|q)|f(?:c)?bk|livre\s+des\s+visages)\b`, "g");
// Mots courants qui ne sont pas un identifiant (après ou avant un nom de réseau).
const STOPWORDS = new Set(("je j tu il elle on nous vous ils elles me moi te toi se le la les l un une des du de d au aux en et ou mais donc or ni car "
  + "pour par avec sans sur sous dans chez vers ce cet cette ces mon ma mes ton ta tes son sa ses notre nos votre vos leur leurs "
  + "qui que quoi dont ne pas plus tres bien aussi tout tous toute toutes souvent toujours jamais parfois beaucoup peu "
  + "est es suis sont sommes etes ai as a avons avez ont etait sera fait faire utilise utiliser connais connait aime adore poste "
  + "page compte groupe profil appli application reseau reseaux social sociaux merci bonjour bonsoir svp oui non ok "
  + "si comme quand alors deja encore ici la-bas apres avant depuis pendant entre selon contre").split(/\s+/));
const IDENT = /[_.@\d]/;
const wordsIn = (text) => (text.match(/[a-z0-9_.@'-]+/g) || []).map((w) => w.replace(/^'+|'+$/g, ""));
const isPlainWord = (w) => !!w && /^[a-z][a-z'-]*$/.test(w) && !STOPWORDS.has(w) && !STOPWORDS.has(w.split("'").pop());
// Avant « sur / via » : un verbe (« retrouvez-moi sur WhatsApp », « je poste sur… ») n'est pas un pseudo.
const isVerbLike = (w) => /-(?:moi|nous|vous|toi|les|le|la)$/.test(w) || /(?:ez|er|ons|ir)$/.test(w);

function socialWithIdentifier(s) {
  const total = wordsIn(s).length;
  SOCIAL_RE.lastIndex = 0;
  let m;
  while ((m = SOCIAL_RE.exec(s))) {
    const after = s.slice(m.index + m[0].length);
    const before = s.slice(0, m.index);
    // « insta : aya », « fb: Aya Kouassi », « mon tiktok c'est ayak », « -> aya »
    const labelled = /^\s*(?:[:=]|->|c'est|c est|cest)\s*([a-z0-9_.@'-]+)/.exec(after);
    if (labelled && (IDENT.test(labelled[1]) || isPlainWord(labelled[1]))) return true;
    // Identifiant collé (« tiktok aya_k », « fb 0701… »)
    const next = /^\s*@?([a-z0-9_.@'-]+)/.exec(after);
    const prev = /([a-z0-9_.@'-]+)\s+(?:sur|on|via|par)?\s*$/.exec(before);
    if (next && IDENT.test(next[1]) && /[a-z0-9]/.test(next[1])) return true;
    if (prev && IDENT.test(prev[1]) && /[a-z0-9]/.test(prev[1])) return true;
    // Texte court « nom + réseau » : « tiktok aya », « faceboook aya », « ayakouassi sur ig »
    if (total <= 4) {
      if (next && /^\s+/.test(after) && isPlainWord(next[1]) && !/^\s*[,;!?]/.test(after)) return true;
      const name = /([a-z][a-z'-]*)\s+(?:sur|on|via)\s*$/.exec(before);
      if (name && isPlainWord(name[1]) && !isVerbLike(name[1])) return true;
    }
    // « mon profil fcbk Jean », « page insta aya »
    if (/\b(?:profil|page|compte|nom|pseudo)\s*$/.test(before) && next && /^\s+/.test(after) && isPlainWord(next[1])) return true;
    // « mon insta ayak »
    if (/\b(?:mon|ma|notre|mes)\s*$/.test(before) && next && /^\s+/.test(after) && isPlainWord(next[1])) return true;
  }
  return false;
}
// Nom de réseau présent (même seul) : sert au rappel discret, jamais à un refus.
const mentionsSocial = (s) => { SOCIAL_RE.lastIndex = 0; return SOCIAL_RE.test(s); };

// Une faute de frappe tolérée sur les mots-clés longs (« faceboook », « whatsaap », « instagam ») :
// distance d'édition ≤ 1 pour les mots-clés de 8 lettres et plus.
const FUZZY_KEYWORDS = ["whatsapp", "facebook", "messenger", "instagram", "telegram", "snapchat", "linkedin", "protonmail"];
function editDistanceAtMost1(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i += 1; j += 1; continue; }
    edits += 1;
    if (edits > 1) return false;
    if (a.length > b.length) i += 1;
    else if (a.length < b.length) j += 1;
    else { i += 1; j += 1; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}
// Faute de frappe sur un nom de réseau : même règle que le nom exact (identifiant à côté).
const fuzzyToKeyword = (s) => s.replace(/[a-z]{7,11}/g, (w) => (FUZZY_KEYWORDS.some((k) => k !== w && editDistanceAtMost1(w, k)) ? "facebook" : w));

// Options (réponses de l'équipe ISD) : les coordonnées d'ISD elle-même restent autorisées.
//   allowPhones : numéros au format international sans « + » (ex. "2250709102524")
//   allowEmails : adresses email
//   allowIsdWhatsapp : « notre WhatsApp », « le WhatsApp d'ISD »
function containsChatContact(text, { allowPhones = [], allowEmails = [], allowIsdWhatsapp = false } = {}) {
  let s = normalize(text);
  for (const e of allowEmails) if (e) s = s.split(normalize(e)).join(" ");
  if (allowIsdWhatsapp) {
    s = s.replace(/\b(?:notre|nos|le|au|sur|via)\s+whats\s*app\s+(?:de\s+l'equipe\s+|d'|de\s+)?isd\b|\bnotre\s+whats\s*app\b|\bwhats\s*app\s+isd\b/g, " ");
  }
  if (hasPhoneNumber(s, allowPhones.filter(Boolean))) return true;
  // Numéro dicté en lettres en partie seulement (« zéro sept zéro neuf dix ») : commence par zéro.
  const w = wordsToDigits(s);
  if (w.longest >= 4 && digitGroups(digitText(w.text)).some((g) => /^0[1-9]\d{4,}/.test(g))) return true;
  if (PATTERNS.some((re) => re.test(s))) return true;
  if (socialWithIdentifier(s) || socialWithIdentifier(fuzzyToKeyword(s))) return true;
  // Nom de réseau écrit avec des lettres d'un autre alphabet ou en pleine chasse (« fасеbооk »,
  // « ｗｈａｔｓａｐｐ ») : déguisement délibéré → contact.
  if (/[\u0370-\u03ff\u0400-\u04ff\uff00-\uffef\u{1d400}-\u{1d7ff}]/u.test(String(text || "")) && mentionsSocial(s)) return true;
  // Mots-clés épelés, coupés ou en « leet » (« w h a t s a p p », « faceb00k ») : déguisement
  // délibéré → toujours un contact. Fournisseurs d'email (gmail, yahoo…) : toujours un contact.
  return spacedKeyword(s) || spacedKeyword(s.replace(/[0134578@$]/g, (c) => LEET[c]), s);
}

// ---------- Masquage (profils, offres, candidatures) ----------
// Seuls les NUMÉROS de téléphone localisables sont masqués (« ••• ») : le reste du texte est gardé.
// Email, lien, réseau social ou pseudo : le champ est REFUSÉ (masquer laisserait l'identifiant
// en clair : « aya.kouassi at ••• ••• », « Mon ••• c'est aya_k »).
// Le texte est normalisé caractère par caractère en gardant la position d'origine de chaque
// caractère : un numéro trouvé dans le texte normalisé est masqué dans le texte d'origine.
const MASK = "•••";

function normalizeChar(c) {
  let s = c.replace(/[\p{Me}︎️]/gu, "").normalize("NFKC");
  s = s.replace(/\p{Nd}/gu, (d) => (/[0-9]/.test(d) ? d : digitValue(d)));
  s = s.replace(/[\p{Cf}͏ᅟᅠㅤﾠ]/gu, "");
  s = s.normalize("NFD").replace(/\p{Mn}/gu, "").toLowerCase();
  s = s.replace(/./gu, (x) => HOMOGLYPHS[x] || x);
  return s.replace(/[‐-―−]/g, "-").replace(/[‘’ʼ]/g, "'");
}

// Texte normalisé + pour chaque caractère normalisé, [début, fin[ du caractère d'origine.
function normalizeWithMap(text) {
  let out = "";
  const map = [];
  let i = 0;
  for (const c of String(text || "")) {
    const n = normalizeChar(c);
    for (let k = 0; k < n.length; k += 1) map.push([i, i + c.length]);
    out += n;
    i += c.length;
  }
  return { text: out, map };
}

// Numéro entièrement en lettres (6 nombres ou plus à la suite).
const NUMBER_WORDS_RUN = new RegExp(String.raw`(?:\b(?:${NUMBER_WORDS})\b[\s,.\-]*){6,}`, "g");

function maskContacts(text) {
  if (typeof text !== "string" || !text) return text;
  const original = text;
  const { text: norm, map } = normalizeWithMap(original);
  if (!norm) return original;
  const ranges = [];
  const add = (start, end) => { if (end > start) ranges.push([map[start][0], map[end - 1][1]]); };
  NUMBER_WORDS_RUN.lastIndex = 0;
  let m;
  while ((m = NUMBER_WORDS_RUN.exec(norm))) add(m.index, m.index + m[0].replace(/[\s,.\-]+$/, "").length);
  // o → 0, i / l / | → 1 dans une suite qui contient déjà un chiffre (même longueur).
  const variant = norm.replace(/[0-9oil|]*\d[0-9oil|]*/g, (tok) => tok.replace(/o/g, "0").replace(/[il|]/g, "1"));
  const run = new RegExp(DIGIT_RUN.source, "g");
  while ((m = run.exec(variant))) {
    const digits = m[0].replace(/\D/g, "");
    if (digits.length < 8 || (digits.length === 8 && DATE_ONLY.test(m[0]))) continue;
    if (amountsOrYears(m[0], variant.slice(m.index + m[0].length))) continue;
    add(m.index, m.index + m[0].length);
  }
  if (!ranges.length) return original;
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }
  let out = "";
  let pos = 0;
  for (const [a, b] of merged) {
    out += original.slice(pos, a) + MASK;
    pos = b;
  }
  return out + original.slice(pos);
}

// Un « ••• » collé (espaces seulement) à un mot contenant « _ », « . » ou des chiffres :
// identifiant possible (« aya_k ••• », « •••.ci ») → refus.
const TOKEN = String.raw`[\p{L}\p{N}_.@\-]+`;
const NEIGHBOUR = new RegExp(String.raw`(${TOKEN})[ \t]*${MASK}|${MASK}[ \t]*(${TOKEN})`, "gu");
function maskTouchesIdentifier(value) {
  NEIGHBOUR.lastIndex = 0;
  let m;
  while ((m = NEIGHBOUR.exec(value))) {
    const tok = (m[1] || m[2] || "").replace(/^-+|-+$/g, "");
    if (/[\p{L}\p{N}]/u.test(tok) && /[_.\d]/.test(tok)) return true;
    NEIGHBOUR.lastIndex = m.index + 1;
  }
  return false;
}

// Texte public : { value, masked, refused }.
// Numéros masqués ; refus si une autre coordonnée (email, lien, réseau social, pseudo, déguisement)
// subsiste après masquage, ou si un masque touche un identifiant.
function screenContact(text) {
  if (!containsChatContact(text)) return { value: text, masked: false, refused: false };
  const value = maskContacts(text);
  if (value === text || containsChatContact(value) || maskTouchesIdentifier(value)) return { value: undefined, masked: false, refused: true };
  return { value, masked: true, refused: false };
}

// Affichage public (données anciennes) : numéros masqués ; texte entièrement retiré si une autre
// coordonnée subsiste.
function maskForDisplay(text) {
  if (typeof text !== "string" || !text) return text;
  const v = maskContacts(text);
  return containsChatContact(v) || maskTouchesIdentifier(v) ? "" : v;
}

// Un texte réduit à des masques et de la ponctuation (élément de liste vide après masquage).
const onlyMasks = (s) => !String(s || "").replace(/•/g, "").replace(/[\p{P}\p{S}\s]/gu, "");

module.exports = { containsChatContact, normalize, messageDigits, phoneAcrossMessages, hasContactIntent, maskContacts, maskForDisplay, screenContact, onlyMasks, mentionsSocialNetwork, chatFragment, chatPhoneAcross, chainStart, chainDigits, chainComplete, numericOnly, maskNumericTokens, MASK };
