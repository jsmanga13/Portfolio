import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY,
  first_name TEXT NOT NULL DEFAULT '',
  last_name TEXT NOT NULL DEFAULT '',
  phone TEXT UNIQUE,
  email TEXT UNIQUE,
  sms_opt_in INTEGER NOT NULL DEFAULT 0,
  email_opt_in INTEGER NOT NULL DEFAULT 0,
  -- Set when the customer opts out. Imports can never opt them back in; only the customer can (texting START).
  sms_opt_out_at TEXT,
  email_opt_out_at TEXT,
  unsubscribe_token TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  external_id TEXT UNIQUE,
  ordered_at TEXT NOT NULL,
  date TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_date ON orders(date);

CREATE TABLE IF NOT EXISTS order_items (
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  item TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_order ON order_items(order_id);

CREATE TABLE IF NOT EXISTS weather_days (
  date TEXT PRIMARY KEY,
  condition TEXT NOT NULL,
  weather_code INTEGER,
  temp_max REAL,
  precip REAL
);

CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  condition TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'sms',
  sms_template TEXT NOT NULL DEFAULT '',
  email_subject TEXT NOT NULL DEFAULT '',
  email_template TEXT NOT NULL DEFAULT '',
  min_matches INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  channel TEXT NOT NULL,
  total INTEGER NOT NULL DEFAULT 0,
  sent INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  campaign_id INTEGER REFERENCES campaigns(id) ON DELETE SET NULL,
  rule_id INTEGER REFERENCES rules(id) ON DELETE SET NULL,
  channel TEXT NOT NULL,
  to_addr TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  provider_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_customer ON messages(customer_id, created_at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export const DEFAULT_SETTINGS = {
  restaurant_name: 'Our Cafe',
  business_address: '',
  latitude: '40.7128',
  longitude: '-74.0060',
  temperature_unit: 'fahrenheit',
  hot_threshold: '85',
  cold_threshold: '45',
  send_time: '08:00',
  automations_enabled: '0',
  cooldown_days: '7',
  sms_interval_ms: '250',
  last_auto_run: '',
};

const DEFAULT_RULES = [
  {
    name: 'Rainy day reminder',
    condition: 'rainy',
    sms_template: "Hi {first_name}! It's a rainy one today - perfect weather for your usual {item}. Come warm up at {restaurant}!",
    email_subject: 'Rainy day = {item} day',
    email_template: "Hi {first_name},\n\nIt's raining today, and last time it rained you treated yourself to a {item}. We'd love to make you another one.\n\nSee you soon,\n{restaurant}",
  },
  {
    name: 'Snow day reminder',
    condition: 'snowy',
    sms_template: "Snow day, {first_name}! Your {item} is waiting for you at {restaurant}.",
    email_subject: 'Snow day treat: {item}',
    email_template: "Hi {first_name},\n\nIt's snowing! Swing by {restaurant} for a {item} to warm up.\n\n{restaurant}",
  },
  {
    name: 'Hot day reminder',
    condition: 'hot',
    sms_template: "It's a hot one, {first_name}! Cool off with your favorite {item} at {restaurant}.",
    email_subject: 'Beat the heat with a {item}',
    email_template: "Hi {first_name},\n\nIt's a scorcher today. Your go-to hot-day pick was a {item} - come grab one!\n\n{restaurant}",
  },
  {
    name: 'Cold day reminder',
    condition: 'cold',
    sms_template: "Brr, {first_name}! A {item} from {restaurant} sounds about right today.",
    email_subject: 'Cold outside? {item} inside.',
    email_template: "Hi {first_name},\n\nIt's chilly today. Come in for your usual {item}.\n\n{restaurant}",
  },
  {
    name: 'Nice day reminder',
    condition: 'nice',
    sms_template: "Beautiful day, {first_name}! Perfect for a {item} at {restaurant}.",
    email_subject: 'A nice day for a {item}',
    email_template: "Hi {first_name},\n\nThe weather's lovely today - come enjoy a {item}.\n\n{restaurant}",
  },
];

export function openDb(path = process.env.DATABASE_PATH || './data/messenger.db') {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);

  const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insertSetting.run(k, v);

  const ruleCount = db.prepare('SELECT COUNT(*) AS n FROM rules').get().n;
  if (ruleCount === 0) {
    const ins = db.prepare(`INSERT INTO rules (name, condition, channel, sms_template, email_subject, email_template, min_matches, enabled)
      VALUES (?, ?, 'sms', ?, ?, ?, 1, ?)`);
    for (const r of DEFAULT_RULES) {
      ins.run(r.name, r.condition, r.sms_template, r.email_subject, r.email_template, r.condition === 'rainy' ? 1 : 0);
    }
  }
  return db;
}

export function getSettings(db) {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

export function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

export function transaction(db, fn) {
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
