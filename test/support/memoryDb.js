// Base en mémoire pour les tests du calendrier : remplace (mock.method) les méthodes statiques
// des modèles Mongoose utilisées par les routes. AUCUNE connexion à MongoDB : les tests ne
// touchent jamais la base locale (données réelles). Les documents créés passent par la
// validation du vrai schéma (valeurs par défaut, enum, required).
const { mock } = require("node:test");

const isOid = (v) => v && typeof v === "object" && typeof v.toHexString === "function";
function norm(v) {
  if (isOid(v)) return v.toHexString();
  if (v instanceof Date) return new Date(v.getTime());
  if (Buffer.isBuffer(v)) return Buffer.from(v);
  if (v && v._bsontype === "Binary") return Buffer.from(v.buffer.subarray(0, v.position ?? v.buffer.length));
  if (Array.isArray(v)) return v.map(norm);
  if (v && typeof v === "object") {
    const o = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined) o[k] = norm(x);
    return o;
  }
  return v;
}
const clone = norm;
const get = (doc, path) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), doc);
function set(doc, path, value) {
  const keys = path.split(".");
  let o = doc;
  for (const k of keys.slice(0, -1)) { if (o[k] == null || typeof o[k] !== "object") o[k] = {}; o = o[k]; }
  o[keys[keys.length - 1]] = value;
}
const scalar = (v) => (v instanceof Date ? v.getTime() : isOid(v) ? v.toHexString() : v);
const eq = (a, b) => {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  const x = scalar(a);
  const y = scalar(b);
  if (typeof x === "number" || typeof y === "number") return x === y;
  return String(x) === String(y);
};
const cmp = (a, b) => { const x = scalar(a); const y = scalar(b); return x < y ? -1 : x > y ? 1 : 0; };
const isOps = (v) => v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date) && !isOid(v) && Object.keys(v).some((k) => k.startsWith("$"));

function matchValue(value, cond) {
  if (isOps(cond)) {
    return Object.entries(cond).every(([op, c]) => {
      const vals = Array.isArray(value) ? value : [value];
      switch (op) {
        case "$in": return vals.some((v) => c.some((x) => eq(v, x)));
        case "$nin": return !vals.some((v) => c.some((x) => eq(v, x)));
        case "$ne": return !vals.some((v) => eq(v, c));
        case "$gt": return value != null && cmp(value, c) > 0;
        case "$gte": return value != null && cmp(value, c) >= 0;
        case "$lt": return value != null && cmp(value, c) < 0;
        case "$lte": return value != null && cmp(value, c) <= 0;
        case "$exists": return (value !== undefined) === !!c;
        case "$not": return !matchValue(value, c);
        default: throw new Error(`opérateur non simulé ${op}`);
      }
    });
  }
  if (cond instanceof RegExp) return typeof value === "string" && cond.test(value);
  if (Array.isArray(value) && !Array.isArray(cond)) return value.some((v) => eq(v, cond));
  return eq(value, cond);
}
function matches(doc, filter = {}) {
  return Object.entries(filter || {}).every(([k, cond]) => {
    if (k === "$or") return cond.some((f) => matches(doc, f));
    if (k === "$and") return cond.every((f) => matches(doc, f));
    return matchValue(get(doc, k), cond);
  });
}
function applyUpdate(doc, update, { insert = false } = {}) {
  const plainSet = Object.keys(update).some((k) => !k.startsWith("$")) ? update : null;
  for (const [k, v] of Object.entries(plainSet || update.$set || {})) set(doc, k, norm(v));
  if (insert) for (const [k, v] of Object.entries(update.$setOnInsert || {})) set(doc, k, norm(v));
  for (const [k, v] of Object.entries(update.$inc || {})) set(doc, k, (get(doc, k) || 0) + v);
  for (const k of Object.keys(update.$unset || {})) set(doc, k, undefined);
  for (const [k, v] of Object.entries(update.$push || {})) {
    const arr = [...(get(doc, k) || [])];
    if (v && typeof v === "object" && "$each" in v) {
      arr.push(...norm(v.$each));
      const out = typeof v.$slice === "number" ? (v.$slice < 0 ? arr.slice(v.$slice) : arr.slice(0, v.$slice)) : arr;
      set(doc, k, out);
    } else { arr.push(norm(v)); set(doc, k, arr); }
  }
  return doc;
}

class MemoryDb {
  constructor() { this.cols = new Map(); this.uniques = new Map(); this.now = () => new Date(); }
  col(name) { if (!this.cols.has(name)) this.cols.set(name, []); return this.cols.get(name); }
  all(Model) { return this.col(Model.modelName).map(clone); }
  seed(Model, docs) { for (const d of [].concat(docs)) this.insert(Model, d, { validate: false }); }

  build(Model, data, { validate = true } = {}) {
    const d = new Model(data);
    if (validate) { const err = d.validateSync(); if (err) throw err; }
    const obj = norm(d.toObject({ depopulate: true }));
    if (Model.schema.options.timestamps) {
      const now = this.now();
      obj.createdAt = data.createdAt ? new Date(data.createdAt) : now;
      obj.updatedAt = data.updatedAt ? new Date(data.updatedAt) : now;
    }
    return obj;
  }
  checkUnique(Model, obj, ignoreId = null) {
    const keys = [[["_id"], null]];
    for (const [path, opts] of Object.entries(Model.schema.paths)) if (opts.options?.unique) keys.push([[path], null]);
    for (const idx of Model.schema.indexes()) if (idx[1]?.unique) keys.push([Object.keys(idx[0]), idx[1].partialFilterExpression || null]);
    for (const [fields, partial] of keys) {
      if (partial && !matches(obj, partial)) continue;
      const dup = this.col(Model.modelName).find((d) => String(d._id) !== String(ignoreId) && (!partial || matches(d, partial)) && fields.every((f) => eq(get(d, f), get(obj, f))));
      if (dup) { const e = new Error("E11000 duplicate key"); e.code = 11000; throw e; }
    }
  }
  insert(Model, data, opts) {
    const obj = this.build(Model, data, opts);
    this.checkUnique(Model, obj);
    this.col(Model.modelName).push(obj);
    return obj;
  }

  query(result) {
    const state = { sort: null, limit: null, skip: 0 };
    const q = {
      select: () => q, populate: () => q, lean: () => q, session: () => q,
      sort: (s) => { state.sort = s; return q; }, limit: (n) => { state.limit = n; return q; }, skip: (n) => { state.skip = n; return q; },
      exec: () => q.then((x) => x),
      then: (res, rej) => Promise.resolve().then(() => {
        let r = typeof result === "function" ? result() : result;
        if (Array.isArray(r)) {
          if (state.sort) {
            const entries = Object.entries(state.sort);
            r = [...r].sort((a, b) => { for (const [k, dir] of entries) { const c = cmp(get(a, k), get(b, k)); if (c) return dir < 0 || dir === "desc" ? -c : c; } return 0; });
          }
          if (state.skip) r = r.slice(state.skip);
          if (state.limit) r = r.slice(0, state.limit);
          return r.map(clone);
        }
        return r ? clone(r) : r;
      }).then(res, rej),
      catch: (rej) => q.then(undefined, rej),
    };
    return q;
  }

  install(Model) {
    const name = Model.modelName;
    const db = this;
    const col = () => db.col(name);
    const find1 = (filter) => col().find((d) => matches(d, filter)) || null;
    const asDoc = (obj) => ({ ...clone(obj), toObject: () => clone(obj) });
    mock.method(Model, "find", (filter) => db.query(() => col().filter((d) => matches(d, filter))));
    mock.method(Model, "findOne", (filter) => db.query(() => find1(filter)));
    mock.method(Model, "findById", (id) => db.query(() => find1({ _id: String(id) })));
    mock.method(Model, "countDocuments", async (filter) => col().filter((d) => matches(d, filter)).length);
    mock.method(Model, "distinct", async (field, filter) => [...new Set(col().filter((d) => matches(d, filter)).map((d) => get(d, field)))]);
    mock.method(Model, "create", async (data) => (Array.isArray(data) ? data.map((x) => asDoc(db.insert(Model, x))) : asDoc(db.insert(Model, data))));
    const upd = (filter, update, opts = {}) => {
      const doc = find1(filter);
      if (!doc) {
        if (!opts.upsert) return { before: null, after: null };
        const base = {};
        for (const [k, v] of Object.entries(filter)) if (!k.startsWith("$") && !isOps(v)) set(base, k, v);
        applyUpdate(base, update, { insert: true });
        const obj = db.insert(Model, base, { validate: false });
        return { before: null, after: obj, upserted: true };
      }
      const before = clone(doc);
      const next = applyUpdate(clone(doc), update);
      if (Model.schema.options.timestamps) next.updatedAt = new Date(Math.max(db.now().getTime(), new Date(doc.updatedAt || 0).getTime() + 1));
      db.checkUnique(Model, next, doc._id);
      const arr = col();
      arr[arr.indexOf(doc)] = next;
      return { before, after: next };
    };
    mock.method(Model, "findOneAndUpdate", (filter, update, opts = {}) => db.query(() => { const r = upd(filter, update, opts); return opts.new ? r.after : r.before; }));
    mock.method(Model, "findByIdAndUpdate", (id, update, opts = {}) => db.query(() => { const r = upd({ _id: String(id) }, update, opts); return opts.new ? r.after : r.before; }));
    mock.method(Model, "updateOne", async (filter, update, opts = {}) => { const r = upd(filter, update, opts); return { matchedCount: r.before ? 1 : 0, modifiedCount: r.after ? 1 : 0, upsertedCount: r.upserted ? 1 : 0 }; });
    mock.method(Model, "updateMany", async (filter, update) => {
      let n = 0;
      const arr = col();
      arr.forEach((d, i) => { if (matches(d, filter)) { arr[i] = applyUpdate(clone(d), update); n += 1; } });
      return { matchedCount: n, modifiedCount: n };
    });
    mock.method(Model, "deleteOne", async (filter) => { const d = find1(filter); if (!d) return { deletedCount: 0 }; col().splice(col().indexOf(d), 1); return { deletedCount: 1 }; });
    mock.method(Model, "deleteMany", async (filter) => { const keep = col().filter((d) => !matches(d, filter)); const n = col().length - keep.length; db.cols.set(name, keep); return { deletedCount: n }; });
    return this;
  }
}

module.exports = { MemoryDb, matches, applyUpdate, norm };
