// Hands-off imports. Two ways in, both feeding the same importer:
//  1. Drop folder: any .csv placed in data/inbox/ is imported within a minute, then moved to processed/ or failed/.
//  2. Upload URL: POST a CSV to /api/upload?token=IMPORT_TOKEN (for Zapier/Make "email attachment -> webhook",
//     a scheduled script, or the POS if it can push reports).
import { readdirSync, readFileSync, renameSync, statSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { getSettings } from './db.js';
import { parseCsv, detectKind, rowsToOrders, rowsToCustomers } from './csv.js';
import { importOrders, importCustomers } from './customers.js';
import { ensureWeather, localDate } from './weather.js';

function logImport(db, { source, filename, kind, ok, summary }) {
  db.prepare('INSERT INTO imports (source, filename, kind, ok, summary) VALUES (?, ?, ?, ?, ?)')
    .run(source, filename ?? null, kind ?? null, ok ? 1 : 0, summary);
}

/**
 * Import one CSV (orders or customers, detected from its headers unless `kind` is given).
 * Never throws: returns { ok, kind, summary, ... } and records it in the imports log.
 */
export async function importCsvText(db, text, { source = 'upload', filename = null, kind = 'auto', fetchImpl = fetch } = {}) {
  const settings = getSettings(db);
  let result;
  try {
    const rows = parseCsv(text);
    if (rows.length < 2) throw new Error('The file is empty.');
    const k = kind === 'auto' ? detectKind(rows[0], settings) : kind;
    if (k === 'orders') {
      const { orders, rows: n, rows_without_customer } = rowsToOrders(rows, settings);
      const r = importOrders(db, orders);
      let weather = '';
      try { await ensureWeather(db, settings, r.dates, fetchImpl); } catch (e) { weather = ` Weather lookup failed (${e.message}); will retry tonight.`; }
      const linked = n ? Math.round(((n - rows_without_customer) / n) * 100) : 0;
      result = { ok: true, kind: k, imported: r.imported, duplicates: r.duplicates, skipped: r.skipped, linked_pct: linked,
        summary: `${r.imported} new orders, ${r.duplicates} already imported, ${r.skipped} unusable. ${linked}% of rows had a customer phone/email.${weather}` };
    } else if (k === 'customers') {
      const cust = rowsToCustomers(rows, settings);
      // Consent only from the file's own columns; record where it came from.
      const src = `Auto-import: ${filename ?? source}`;
      const r = importCustomers(db, cust, { sms_consent_source: src, email_consent_source: src });
      result = { ok: true, kind: k, ...r, summary: `${r.created} new customers, ${r.updated} updated, ${r.skipped} without a valid phone/email.` };
    } else {
      throw new Error("Couldn't tell whether this is an orders or customers file. Import one from the dashboard first so it learns your column names.");
    }
  } catch (e) {
    result = { ok: false, kind: kind === 'auto' ? null : kind, summary: e.message };
  }
  logImport(db, { source, filename, kind: result.kind, ok: result.ok, summary: result.summary });
  return result;
}

/** Import every finished .csv in the inbox folder. Returns the results. */
export async function scanInbox(db, inboxDir, { fetchImpl = fetch, minAgeMs = 10_000 } = {}) {
  if (!existsSync(inboxDir)) mkdirSync(inboxDir, { recursive: true });
  const out = [];
  const files = readdirSync(inboxDir).filter((f) => f.toLowerCase().endsWith('.csv')).sort();
  for (const f of files) {
    const path = join(inboxDir, f);
    if (Date.now() - statSync(path).mtimeMs < minAgeMs) continue; // still being written
    const r = await importCsvText(db, readFileSync(path, 'utf8'), { source: 'folder', filename: f, fetchImpl });
    const dest = join(inboxDir, r.ok ? 'processed' : 'failed');
    mkdirSync(dest, { recursive: true });
    renameSync(path, join(dest, `${localDate()}_${Date.now()}_${f}`));
    out.push({ file: f, ...r });
  }
  return out;
}

export function startInboxWatcher(db, inboxDir = join(dirname(db.path || './data/x'), 'inbox'), opts = {}) {
  const tick = () => scanInbox(db, inboxDir, opts).catch((e) => console.error('Inbox import error:', e.message));
  const timer = setInterval(tick, 60_000);
  tick();
  return () => clearInterval(timer);
}
