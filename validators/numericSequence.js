// Suites numériques « exotiques » : chiffres romains et nombres en langues locales (dioula /
// malinké, baoulé, nouchi) utilisés pour dicter un numéro (« 0 VII 0 VII XII XXXIV LVI »,
// « zéro sept fila saba… »).
//
// Ces mots sont aussi des mots courants (« Louis XIV », « Chapitre XII », « saba », « tan »,
// « nan », « kun », « i ni ce ») : un mot de ces listes ne compte JAMAIS seul. Il n'est converti
// en chiffres que dans une SUITE d'au moins 2 éléments numériques voisins (chiffres, nombres en
// lettres, romains, mots locaux), séparés seulement par des espaces, une ponctuation ou des
// emojis, et :
//   - mode "strict" (texte seul) : la suite convertie forme un numéro ivoirien ;
//   - mode "fragment" (mémoire entre messages / entre champs) : la suite est convertie ; le numéro
//     n'est retenu que s'il se reconstitue en forme ivoirienne avec les fragments voisins
//     (phoneAcrossMessages) — un fragment seul ne compte jamais.
//
// Entrée : texte déjà normalisé (minuscules, sans accents, ɔ → o, ɛ → e : voir normalize()).

// ---------- Chiffres romains : 1 à 99 seulement, forme canonique ; « o » = zéro ----------
// Exclus : C, D, M (« mi », « di », « mix », « cm », « ci », « cv », « md » : mots ou sigles).
const ROMAN_RE = /^(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/;
const ROMAN_VALUES = { i: 1, v: 5, x: 10, l: 50, c: 100 };
function romanValue(w) {
  if (w === "o") return 0;
  if (!w || !ROMAN_RE.test(w)) return null;
  let total = 0;
  for (let k = 0; k < w.length; k += 1) {
    const v = ROMAN_VALUES[w[k]];
    const next = ROMAN_VALUES[w[k + 1]] || 0;
    total += v < next ? -v : v;
  }
  return total > 0 && total < 100 ? total : null;
}

// ---------- Langues locales ----------
// Clé d'orthographe : lettres doublées réduites, « ou » → « u » (« duuru », « dourou » → duru ;
// « nnyon » → nyon ; « koun » → kun ; « blou » → blu).
const spellKey = (w) => w.replace(/(.)\1+/g, "$1").replace(/ou/g, "u");
// Dioula / malinké (Côte d'Ivoire), variantes courantes.
const DIOULA = {
  sifiri: 0, foyi: 0,
  kelen: 1, kele: 1,
  fila: 2, fla: 2,
  saba: 3,
  nani: 4,
  duru: 5,
  woro: 6,
  wolonwula: 7, wolonfla: 7, woronfla: 7, wolofla: 7,
  segin: 8, seguin: 8,
  kononton: 9, konoton: 9,
  tan: 10,
  mugan: 20,
};
// Baoulé, variantes courantes (ɲ → n, ɔ → o, ɛ → e par normalize()).
const BAOULE = {
  kun: 1,
  nyon: 2, nnyon: 2,
  nsan: 3,
  nan: 4,
  nun: 5,
  nsien: 6,
  nsuo: 7,
  nmocue: 8, mocue: 8, nmotchue: 8,
  ngwlan: 9,
  blu: 10,
};
// Nouchi / argot : zéro. (« tôkô » désigne de l'argent, pas un chiffre : non retenu.)
const SLANG = { zo: 0, zro: 0 };
const LOCAL = { ...DIOULA, ...BAOULE, ...SLANG };
const LOCAL_UNITS_FOR_TENS = { ...DIOULA, ...BAOULE }; // unités 1-9 pour « bi saba » (30), « abla nsan » (30)

function localValue(w) {
  const k = spellKey(w);
  if (k in LOCAL) return LOCAL[k];
  if (w in LOCAL) return LOCAL[w];
  // Dizaines dioula soudées : « bisaba » 30 … « bikononton » 90 ; baoulé : « ablanyon » 20 …
  for (const prefix of ["bi", "abla"]) {
    if (k.startsWith(prefix) && k.length > prefix.length + 2) {
      const u = LOCAL_UNITS_FOR_TENS[k.slice(prefix.length)] ?? LOCAL_UNITS_FOR_TENS[`n${k.slice(prefix.length)}`];
      if (u >= 2 && u <= 9) return u * 10;
    }
  }
  return null;
}
const TENS_PREFIX = new Set(["bi", "abla"]); // « bi saba », « abla nsan » en deux mots
const CONNECTORS = new Set(["ni", "nin", "et", "and"]);

// ---------- Suites ----------
const GAP_MAX = 6; // séparateur : au plus 6 caractères visibles, sans lettre ni chiffre

// isNumWord / parseNumberWords : nombres en lettres français / anglais (validators/contact.js).
function expandNumericTokens(s, { mode = "strict", isNumWord, isRepeat, parseNumberWords, isPhone }) {
  const tokens = [];
  const re = /[a-z]+|\d+|[^a-z\d]+/g;
  let m;
  while ((m = re.exec(s))) tokens.push({ text: m[0], start: m.index, end: m.index + m[0].length });

  const classify = (t, i) => {
    const w = t.text;
    if (/^\d/.test(w)) return { kind: "digit", value: w };
    if (!/^[a-z]/.test(w)) return null;
    if (/^'/.test(tokens[i + 1]?.text || "")) return { kind: "word" }; // élision : « l'enfant », « n'zassa »
    if (CONNECTORS.has(w)) return { kind: "conn" };
    if (isNumWord(w) || isRepeat(w)) return { kind: "fr" };
    const r = romanValue(w);
    if (r !== null) return { kind: "roman", value: r };
    const l = localValue(w);
    if (l !== null) return { kind: "local", value: l };
    if (TENS_PREFIX.has(w)) return { kind: "tens" };
    return { kind: "word" };
  };

  const sequences = [];
  let cur = [];
  const close = () => { if (cur.length) sequences.push(cur); cur = []; };
  tokens.forEach((t, i) => {
    const c = classify(t, i);
    if (!c) {
      const visible = t.text.replace(/\s/g, "");
      if (visible.length > GAP_MAX || /'/.test(visible)) close();
      return;
    }
    if (c.kind === "word") { close(); return; }
    cur.push({ ...c, ...t });
  });
  close();

  let out = "";
  let pos = 0;
  for (const seq of sequences) {
    // Connecteurs et préfixes en bord de suite : ignorés.
    while (seq.length && ["conn", "tens"].includes(seq[0].kind)) seq.shift();
    while (seq.length && ["conn", "tens"].includes(seq[seq.length - 1].kind)) seq.pop();
    // Valeurs : dizaines locales composées (« tan ni kelen » 11, « bi saba » 30, « blu nin kun » 11).
    const items = [];
    for (let k = 0; k < seq.length; k += 1) {
      const it = seq[k];
      let base = null;
      if (it.kind === "tens") {
        const nx = seq[k + 1];
        if (!(nx && nx.kind === "local" && nx.value >= 2 && nx.value <= 9)) continue;
        base = nx.value * 10;
        k += 1;
      } else if (it.kind === "local" && it.value >= 10 && it.value % 10 === 0) base = it.value;
      if (base !== null) {
        // « … ni kelen », « … nin kun » : dizaine + unité.
        const u = seq[k + 2];
        if (seq[k + 1]?.kind === "conn" && u?.kind === "local" && u.value >= 1 && u.value <= 9) { base += u.value; k += 2; }
        items.push({ kind: "local", value: base });
        continue;
      }
      if (it.kind === "fr") {
        const words = [it.text];
        while (seq[k + 1] && (seq[k + 1].kind === "fr" || (seq[k + 1].text === "et" && seq[k + 2]?.kind === "fr"))) { k += 1; words.push(seq[k].text); }
        items.push({ kind: "fr", value: parseNumberWords(words).join(" ") });
        continue;
      }
      if (it.kind === "conn") continue;
      items.push(it);
    }
    const exotic = items.filter((x) => x.kind === "roman" || x.kind === "local").length;
    if (!exotic || items.length < 2 || !seq.length) continue;
    const digits = items.map((x) => String(x.value)).join(" ");
    const keep = mode === "strict"
      ? isPhone(digits.replace(/\D/g, ""))
      : items.length >= 2;
    if (!keep) continue;
    out += `${s.slice(pos, seq[0].start)} ${digits} `;
    pos = seq[seq.length - 1].end;
  }
  return out + s.slice(pos);
}

module.exports = { expandNumericTokens, romanValue, localValue, DIOULA, BAOULE, SLANG };
