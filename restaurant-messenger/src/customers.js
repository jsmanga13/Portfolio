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

/** The restaurant-local date (YYYY-MM-DD) an order happened on. */
export function orderLocalDate(orderedAt) {
  const s = String(orderedAt ?? '').trim();
  // "2025-03-04" or "2025-03-04 14:22" with no zone: already local.
  if (/^\d{4}-\d{2}-\d{2}(?:[ T]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return localDate(d);
}

function splitName(full) {
  const parts = String(full ?? '').trim().split(/\s+/).filter(Boolean);
  return { first: parts[0] ?? '', last: parts.slice(1).join(' ') };
}

/**
 * Create or update a customer, matched by phone first, then email.
 * opt-in flags only ever turn ON here, and never for someone who has opted out.
 * Returns { id, created }.
 */
export function upsertCustomer(db, input) {
  const phone = normalizePhone(input.phone);
  const email = normalizeEmail(input.email);
  if (!phone && !email) return null;

  let first = (input.first_name ?? '').trim();
  let last = (input.last_name ?? '').trim();
  if (!first && input.name) ({ first, last } = splitName(input.name));

  const smsIn = input.sms_opt_in === undefined ? undefined : parseBool(input.sms_opt_in);
  const emailIn = input.email_opt_in === undefined ? undefined : parseBool(input.email_opt_in);

  let existing = phone ? db.prepare('SELECT * FROM customers WHERE phone = ?').get(phone) : undefined;
  if (!existing && email) existing = db.prepare('SELECT * FROM customers WHERE email = ?').get(email);

  if (!existing) {
    const info = db.prepare(`INSERT INTO customers (first_name, last_name, phone, email, sms_opt_in, email_opt_in, unsubscribe_token)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(first, last, phone, email, smsIn ? 1 : 0, emailIn ? 1 : 0, randomBytes(16).toString('hex'));
    return { id: Number(info.lastInsertRowid), created: true };
  }

  const upd = {
    first_name: existing.first_name || first,
    last_name: existing.last_name || last,
    phone: existing.phone,
    email: existing.email,
    sms_opt_in: existing.sms_opt_in,
    email_opt_in: existing.email_opt_in,
  };
  if (!upd.phone && phone && !db.prepare('SELECT 1 FROM customers WHERE phone = ?').get(phone)) upd.phone = phone;
  if (!upd.email && email && !db.prepare('SELECT 1 FROM customers WHERE email = ?').get(email)) upd.email = email;
  if (smsIn && !existing.sms_opt_out_at) upd.sms_opt_in = 1;
  if (emailIn && !existing.email_opt_out_at) upd.email_opt_in = 1;

  db.prepare(`UPDATE customers SET first_name=?, last_name=?, phone=?, email=?, sms_opt_in=?, email_opt_in=? WHERE id=?`)
    .run(upd.first_name, upd.last_name, upd.phone, upd.email, upd.sms_opt_in, upd.email_opt_in, existing.id);
  return { id: existing.id, created: false };
}

/** Rows: [{ first_name?, last_name?, name?, phone?, email?, sms_opt_in?, email_opt_in? }] */
export function importCustomers(db, rows, defaults = {}) {
  let created = 0, updated = 0, skipped = 0;
  transaction(db, () => {
    for (const row of rows) {
      const r = { ...row };
      if (r.sms_opt_in === undefined || r.sms_opt_in === '') r.sms_opt_in = defaults.sms_opt_in;
      if (r.email_opt_in === undefined || r.email_opt_in === '') r.email_opt_in = defaults.email_opt_in;
      const res = upsertCustomer(db, r);
      if (!res) skipped++;
      else if (res.created) created++;
      else updated++;
    }
  });
  return { created, updated, skipped };
}

/**
 * Orders: [{ external_id?, ordered_at, phone?, email?, first_name?, name?, items: [..] }]
 * Customers are matched/created by phone or email (no opt-in is granted here).
 * Returns { imported, duplicates, skipped, dates }.
 */
export function importOrders(db, orders) {
  let imported = 0, duplicates = 0, skipped = 0;
  const dates = new Set();
  const insOrder = db.prepare('INSERT INTO orders (customer_id, external_id, ordered_at, date) VALUES (?, ?, ?, ?)');
  const insItem = db.prepare('INSERT INTO order_items (order_id, item) VALUES (?, ?)');
  const findExt = db.prepare('SELECT 1 FROM orders WHERE external_id = ?');

  transaction(db, () => {
    for (const o of orders) {
      const items = (o.items ?? []).map((i) => String(i).trim()).filter(Boolean);
      const date = orderLocalDate(o.ordered_at);
      if (!date || items.length === 0) { skipped++; continue; }
      const ext = o.external_id ? String(o.external_id) : null;
      if (ext && findExt.get(ext)) { duplicates++; continue; }
      const cust = upsertCustomer(db, { phone: o.phone, email: o.email, first_name: o.first_name, last_name: o.last_name, name: o.name });
      if (!cust) { skipped++; continue; }
      const info = insOrder.run(cust.id, ext, String(o.ordered_at), date);
      for (const item of items) insItem.run(Number(info.lastInsertRowid), item);
      dates.add(date);
      imported++;
    }
  });
  return { imported, duplicates, skipped, dates: [...dates] };
}

export function optOut(db, customerId, channel) {
  const col = channel === 'email' ? 'email' : 'sms';
  db.prepare(`UPDATE customers SET ${col}_opt_in = 0, ${col}_opt_out_at = datetime('now') WHERE id = ?`).run(customerId);
}

export function optIn(db, customerId, channel) {
  const col = channel === 'email' ? 'email' : 'sms';
  db.prepare(`UPDATE customers SET ${col}_opt_in = 1, ${col}_opt_out_at = NULL WHERE id = ?`).run(customerId);
}
