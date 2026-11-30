// CSV reading for automatic imports (folder drop / upload URL). Mirrors the dashboard's importer:
// columns are found by common header names, or by the mapping saved from the last dashboard import.
import { parseAmount } from './customers.js';

export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', q = false;
  text = String(text).replace(/^﻿/, '');
  // Some POS exports use semicolons or tabs.
  const firstLine = text.slice(0, text.search(/\r?\n|$/));
  const sep = [',', ';', '\t'].map((s) => [s, firstLine.split(s).length]).sort((a, b) => b[1] - a[1])[0][0];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') q = false;
      else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === sep) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f.trim() !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== '')) rows.push(row);
  return rows;
}

const norm = (h) => String(h).toLowerCase().replace(/[^a-z0-9#]+/g, ' ').trim();

export const CUSTOMER_COLUMNS = {
  name: ['name', 'full name', 'customer name', 'customer'],
  first_name: ['first name', 'first', 'firstname', 'given name'],
  last_name: ['last name', 'last', 'lastname', 'surname'],
  phone: ['phone', 'phone number', 'mobile', 'cell', 'cell phone', 'telephone', 'customer phone', 'mobile number'],
  email: ['email', 'e mail', 'email address', 'customer email'],
  sms_opt_in: ['sms opt in', 'text opt in', 'sms consent', 'accepts sms', 'marketing sms', 'sms marketing', 'sms'],
  sms_consent_at: ['sms consent date', 'sms opt in date', 'text consent date', 'sms consent at'],
  sms_consent_source: ['sms consent source', 'sms source', 'text consent source', 'sms opt in source'],
  email_opt_in: ['email opt in', 'email consent', 'accepts email', 'marketing email', 'email marketing', 'accepts marketing'],
  email_consent_at: ['email consent date', 'email opt in date', 'email consent at'],
  email_consent_source: ['email consent source', 'email source', 'email opt in source'],
};

export const ORDER_COLUMNS = {
  external_id: ['order id', 'order', 'order #', 'order number', 'order no', 'ticket', 'ticket #', 'ticket id', 'check #', 'check number', 'transaction id', 'receipt', 'receipt #', 'invoice', 'invoice #'],
  datetime: ['date time', 'datetime', 'ordered at', 'created at', 'created', 'timestamp', 'order date', 'transaction date', 'date'],
  time: ['time', 'order time', 'transaction time'],
  phone: ['phone', 'phone number', 'customer phone', 'mobile', 'cell'],
  email: ['email', 'customer email', 'email address'],
  name: ['name', 'customer', 'customer name'],
  item: ['item', 'item name', 'product', 'product name', 'menu item', 'description', 'items'],
  amount: ['amount', 'total', 'price', 'net sales', 'gross sales', 'sales', 'subtotal', 'item total', 'line total', 'order total'],
  promo_code: ['promo code', 'promo', 'discount code', 'coupon', 'coupon code', 'discount', 'discount name', 'offer code'],
};

/** field -> column index. A saved mapping ({ field: headerName }) wins over the built-in names. */
export function detectColumns(headers, columns, saved = {}) {
  const map = {};
  for (const [field, names] of Object.entries(columns)) {
    const savedIdx = saved[field] ? headers.findIndex((h) => norm(h) === norm(saved[field])) : -1;
    map[field] = savedIdx >= 0 ? savedIdx : headers.findIndex((h) => names.includes(norm(h)));
  }
  return map;
}

function savedMapping(settings, kind) {
  try { return JSON.parse(settings[`${kind}_mapping`] || '{}'); } catch { return {}; }
}

/** 'orders' | 'customers' | null, from the header row. */
export function detectKind(headers, settings) {
  const o = detectColumns(headers, ORDER_COLUMNS, savedMapping(settings, 'orders'));
  if (o.item >= 0 && o.datetime >= 0) return 'orders';
  const c = detectColumns(headers, CUSTOMER_COLUMNS, savedMapping(settings, 'customers'));
  const hasContact = c.phone >= 0 || c.email >= 0;
  const looksLikeList = ['name', 'first_name', 'last_name', 'sms_opt_in', 'email_opt_in'].some((f) => c[f] >= 0);
  if (hasContact && looksLikeList) return 'customers';
  return null;
}

/** CSV rows -> orders for importOrders(). Rows with the same order ID are grouped; amounts are summed. */
export function rowsToOrders(rows, settings) {
  const [headers, ...data] = rows;
  const m = detectColumns(headers, ORDER_COLUMNS, savedMapping(settings, 'orders'));
  const missing = ['datetime', 'item'].filter((f) => m[f] < 0);
  if (m.phone < 0 && m.email < 0) missing.push('phone or email');
  if (missing.length) throw new Error(`Couldn't find these columns: ${missing.join(', ')}. Import one file from the dashboard to teach it your column names.`);
  const get = (r, f) => (m[f] >= 0 ? String(r[m[f]] ?? '').trim() : '');
  const groups = new Map();
  let noCustomer = 0;
  for (const r of data) {
    if (!get(r, 'phone') && !get(r, 'email')) { noCustomer++; continue; }
    const when = [get(r, 'datetime'), get(r, 'time')].filter(Boolean).join(' ');
    const key = get(r, 'external_id') || `${when}|${get(r, 'phone')}|${get(r, 'email')}`;
    if (!groups.has(key)) groups.set(key, { external_id: get(r, 'external_id') || null, ordered_at: when, phone: get(r, 'phone'),
      email: get(r, 'email'), name: get(r, 'name'), items: [], amount: null, promo_code: '' });
    const g = groups.get(key);
    const amt = parseAmount(get(r, 'amount'));
    if (amt != null) g.amount = (g.amount ?? 0) + amt;
    if (get(r, 'promo_code')) g.promo_code = get(r, 'promo_code');
    get(r, 'item').split(/[;|]/).map((s) => s.trim()).filter(Boolean).forEach((it) => g.items.push(it));
  }
  return { orders: [...groups.values()], rows: data.length, rows_without_customer: noCustomer };
}

/** CSV rows -> customers for importCustomers(). Only the file's own opt-in columns can grant consent. */
export function rowsToCustomers(rows, settings) {
  const [headers, ...data] = rows;
  const m = detectColumns(headers, CUSTOMER_COLUMNS, savedMapping(settings, 'customers'));
  if (m.phone < 0 && m.email < 0) throw new Error("Couldn't find a phone or email column.");
  return data.map((r) => Object.fromEntries(Object.keys(CUSTOMER_COLUMNS).map((f) => [f, m[f] >= 0 ? r[m[f]] : undefined])));
}

