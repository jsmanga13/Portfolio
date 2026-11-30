import { randomBytes } from 'node:crypto';
import { localDate } from './weather.js';
import { transaction } from './db.js';

/** Normalize to E.164 (+15551234567). Assumes US/Canada for 10-digit numbers. */
export function normalizePhone(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const digits = s.replace(/\D/g, '');
  if (s.startsWith('+') && digits.length >= 8 && digits.length <= 15) return '+' + digits;
  if (digits.length === 10) return '+1' + digits;
  if (digits.length === 11 && digits.startsWith('1')) return '+' + digits;
  return null;
}

export function normalizeEmail(raw) {
  if (raw == null) return null;
  const s = String(raw).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
}

export function parseBool(v) {
  if (v === true || v === 1) return true;
  if (v == null) return false;
  return ['1', 'y', 'yes', 'true', 't', 'opted in', 'opt-in', 'subscribed', 'x'].includes(String(v).trim().toLowerCase());
}

/** The restaurant-local date and hour of an order. Hour is null when the value has no time. */
export function orderLocalTime(orderedAt) {
  const s = String(orderedAt ?? '').trim();
  // "2025-03-04" or "2025-03-04 14:22" with no zone: already local.
  const m = s.match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}):\d{2}(?::\d{2}(?:\.\d+)?)?)?$/);
  if (m) return { date: m[1], hour: m[2] != null ? Number(m[2]) : null };
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return { date: localDate(d), hour: s.includes(':') ? d.getHours() : null };
}
export const orderLocalDate = (v) => orderLocalTime(v)?.date ?? null;

/** Parse a consent date from an import; returns 'YYYY-MM-DD HH:MM:SS' (UTC) or null. */
function parseConsentDate(v) {
  if (!v || !String(v).trim()) return null;
  const d = new Date(String(v).trim());
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 19).replace('T', ' ');
}

function splitName(full) {
  const parts = String(full ?? '').trim().split(/\s+/).filter(Boolean);
  return { first: parts[0] ?? '', last: parts.slice(1).join(' ') };
}

export function logConsent(db, customerId, channel, action, source, detail = null) {
  db.prepare('INSERT INTO consent_log (customer_id, channel, action, source, detail) VALUES (?, ?, ?, ?, ?)')
    .run(customerId, channel, action, source ?? null, detail);
}

/**
 * Create or update a customer, matched by phone first, then email.
 * Opt-in only ever turns ON here, never for someone who has opted out, and is recorded with its source.
 * input.sms_consent_source / sms_consent_at (and email_*) describe how consent was given.
 * Returns { id, created }.
 */
export function upsertCustomer(db, input) {
  const phone = normalizePhone(input.phone);
  const email = normalizeEmail(input.email);
  if (!phone && !email) return null;

  let first = (input.first_name ?? '').trim();
  let last = (input.last_name ?? '').trim();
  if (!first && input.name) ({ first, last } = splitName(input.name));

  let existing = phone ? db.prepare('SELECT * FROM customers WHERE phone = ?').get(phone) : undefined;
  if (!existing && email) existing = db.prepare('SELECT * FROM customers WHERE email = ?').get(email);

  let id, created = false;
  if (!existing) {
    const info = db.prepare(`INSERT INTO customers (first_name, last_name, phone, email, unsubscribe_token) VALUES (?, ?, ?, ?, ?)`)
      .run(first, last, phone, email, randomBytes(16).toString('hex'));
    id = Number(info.lastInsertRowid);
    created = true;
    existing = db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
  } else {
    id = existing.id;
    const upd = { first_name: existing.first_name || first, last_name: existing.last_name || last, phone: existing.phone, email: existing.email };
    if (!upd.phone && phone && !db.prepare('SELECT 1 FROM customers WHERE phone = ?').get(phone)) upd.phone = phone;
    if (!upd.email && email && !db.prepare('SELECT 1 FROM customers WHERE email = ?').get(email)) upd.email = email;
    db.prepare('UPDATE customers SET first_name=?, last_name=?, phone=?, email=? WHERE id=?')
      .run(upd.first_name, upd.last_name, upd.phone, upd.email, id);
  }

  for (const ch of ['sms', 'email']) {
    if (!parseBool(input[`${ch}_opt_in`])) continue;
    if (existing[`${ch}_opt_out_at`] || existing[`${ch}_opt_in`]) continue; // opted out, or already in
    const source = String(input[`${ch}_consent_source`] ?? '').trim() || 'Import (no source given)';
    const at = parseConsentDate(input[`${ch}_consent_at`]);
    db.prepare(`UPDATE customers SET ${ch}_opt_in = 1, ${ch}_consent_at = COALESCE(?, datetime('now')), ${ch}_consent_source = ? WHERE id = ?`)
      .run(at, source, id);
    logConsent(db, id, ch, 'opt_in', source, at ? `Consent date given: ${at} UTC` : null);
  }
  return { id, created };
}

/** Rows: [{ first_name?, last_name?, name?, phone?, email?, sms_opt_in?, email_opt_in?, *_consent_at?, *_consent_source? }] */
export function importCustomers(db, rows, defaults = {}) {
  let created = 0, updated = 0, skipped = 0;
  transaction(db, () => {
    for (const row of rows) {
      const r = { ...row };
      for (const k of ['sms_opt_in', 'email_opt_in', 'sms_consent_source', 'email_consent_source', 'sms_consent_at', 'email_consent_at']) {
        if (r[k] === undefined || r[k] === '') r[k] = defaults[k];
      }
      const res = upsertCustomer(db, r);
      if (!res) skipped++;
      else if (res.created) created++;
      else updated++;
    }
  });
  return { created, updated, skipped };
}

/** "$12.50", "12,50", "1,234.00" -> number, or null. */
export function parseAmount(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  let s = String(v).replace(/[^0-9.,-]/g, '');
  if (/,\d{2}$/.test(s) && !s.includes('.')) s = s.replace(',', '.');
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) && s !== '' ? n : null;
}

/**
 * Orders: [{ external_id?, ordered_at, amount?, promo_code?, phone?, email?, first_name?, name?, items: [..] }]
 * Customers are matched/created by phone or email (no opt-in is granted here).
 * Returns { imported, duplicates, skipped, dates }.
 */
export function importOrders(db, orders) {
  let imported = 0, duplicates = 0, skipped = 0;
  const dates = new Set();
  const insOrder = db.prepare('INSERT INTO orders (customer_id, external_id, ordered_at, date, hour, amount, promo_code) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const insItem = db.prepare('INSERT INTO order_items (order_id, item) VALUES (?, ?)');
  const findExt = db.prepare('SELECT 1 FROM orders WHERE external_id = ?');

  transaction(db, () => {
    for (const o of orders) {
      const items = (o.items ?? []).map((i) => String(i).trim()).filter(Boolean);
      const t = orderLocalTime(o.ordered_at);
      if (!t || items.length === 0) { skipped++; continue; }
      const ext = o.external_id ? String(o.external_id) : null;
      if (ext && findExt.get(ext)) { duplicates++; continue; }
      const cust = upsertCustomer(db, { phone: o.phone, email: o.email, first_name: o.first_name, last_name: o.last_name, name: o.name });
      if (!cust) { skipped++; continue; }
      const amount = parseAmount(o.amount);
      const code = String(o.promo_code ?? '').trim().toUpperCase() || null;
      const info = insOrder.run(cust.id, ext, String(o.ordered_at), t.date, t.hour, amount, code);
      for (const item of items) insItem.run(Number(info.lastInsertRowid), item);
      dates.add(t.date);
      imported++;
    }
  });
  return { imported, duplicates, skipped, dates: [...dates] };
}

export function optOut(db, customerId, channel, source, detail = null) {
  const col = channel === 'email' ? 'email' : 'sms';
  const c = db.prepare(`SELECT ${col}_opt_in AS on_, ${col}_opt_out_at AS out FROM customers WHERE id = ?`).get(customerId);
  if (!c) return;
  db.prepare(`UPDATE customers SET ${col}_opt_in = 0, ${col}_opt_out_at = COALESCE(${col}_opt_out_at, datetime('now')) WHERE id = ?`).run(customerId);
  if (c.on_ || !c.out) logConsent(db, customerId, col, 'opt_out', source, detail);
}

/** Opt in with a recorded source. Clears a previous opt-out (only call when the customer asked). */
export function optIn(db, customerId, channel, source, detail = null) {
  const col = channel === 'email' ? 'email' : 'sms';
  db.prepare(`UPDATE customers SET ${col}_opt_in = 1, ${col}_opt_out_at = NULL, ${col}_consent_at = datetime('now'), ${col}_consent_source = ? WHERE id = ?`)
    .run(source, customerId);
  logConsent(db, customerId, col, 'opt_in', source, detail);
}
