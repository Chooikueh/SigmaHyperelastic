// Separate validation from rendering. One interrupted or incompatible record
// must not disable the whole comparison chart or hide later material fits.
import {parseResults} from '../results/results.js';
import {normalizeOgdenParameters} from '../materials/material.js';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// The previous editor also accepted coefficients stored as numeric text.
const coefficient = value => typeof value === 'string' && value.trim() ? Number(value) : value;

export function readRunList(raw) {
  const rows = parseResults(raw);
  if (!Array.isArray(rows)) throw new Error('Expected a list of saved runs.');
  const value = [];
  for (const row of rows) {
    // A run is one trajectory. Never discard individual points and silently
    // join the remaining samples across a gap in the original record.
    if (!record(row) || !Array.isArray(row.samples) || !row.samples.length ||
        !row.samples.every(s => record(s) && Object.hasOwn(s,'p') && (s.p === null || Number.isFinite(s.p))) ||
        ['name','color','note'].some(k => row[k] != null && typeof row[k] !== 'string') ||
        (row.visible !== undefined && typeof row.visible !== 'boolean')) continue;
    value.push({...row, visible:row.visible ?? true});
  }
  return {value, skipped:rows.length - value.length};
}

export function readMaterialMap(raw) {
  const rows = JSON.parse(raw);
  if (!record(rows)) throw new Error('Expected a map of custom materials.');
  const value = {};
  let skipped = 0;
  for (const [key, data] of Object.entries(rows)) {
    if (!/^custom_[a-z0-9_]*$/i.test(key) || !record(data) ||
        typeof data.name !== 'string' || !data.name.trim()) {
      skipped++;
      continue;
    }
    try {
      // Validate with the solver's own rules, but keep the input convention
      // and coefficients. Storing the normalized values would convert twice.
      const terms = data.terms.map(t => ({...t,mu:coefficient(t.mu),alpha:coefficient(t.alpha)}));
      const material = {...data, terms, convention:data.convention ?? 'ogden-original'};
      normalizeOgdenParameters(material);
      value[key] = material;
    } catch {
      skipped++;
    }
  }
  return {value, skipped};
}

// Reading a workspace is always non-destructive. If any entries were unreadable,
// preserve the exact stored bytes before the user next elects to save. A failed
// backup (e.g. quota) must leave the original in place and surface a save error.
//
// Two editor tabs share one store. Each tab holds its own list in memory, so
// a plain write would replace whatever the other tab saved in the meantime.
// `seen` is the stored text this tab last read or wrote. When the store holds
// different text at the next write, `merge` receives it and returns the text
// to store. Text that `merge` cannot read is backed up like a damaged record.
export function workspaceStore(key, decode, storage = () => globalThis.localStorage) {
  let loaded = false, damaged = null, seen = null;
  const keep = (db, raw) => {
    let backup = key + ':recovery', index = 1;
    while (db.getItem(backup) !== null && db.getItem(backup) !== raw) {
      backup = key + ':recovery:' + (++index);
    }
    if (db.getItem(backup) === null) db.setItem(backup, raw);
  };
  return {
    read() {
      loaded = false;
      const raw = storage().getItem(key);
      loaded = true;
      damaged = raw;
      seen = raw;
      if (raw === null) return null;
      const result = decode(raw);
      if (!result.skipped) damaged = null;
      return result;
    },
    write(encoded, merge = null) {
      if (!loaded) throw new Error('The stored workspace could not be read.');
      const db = storage(), current = db.getItem(key);
      if (damaged !== null) {
        if (current !== damaged) throw new Error('The stored workspace changed. Reload to recover it.');
        keep(db, damaged);
      } else if (merge && current !== null && current !== seen) {
        try { encoded = merge(current); }
        catch { keep(db, current); }
      }
      db.setItem(key, encoded);
      damaged = null;
      seen = encoded;
    },
  };
}
