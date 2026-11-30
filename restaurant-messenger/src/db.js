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
  -- Proof of consent: when and how the customer agreed.
  sms_consent_at TEXT,
  sms_consent_source TEXT,
  email_consent_at TEXT,
  email_consent_source TEXT,
  -- Set when the customer opts out. Imports can never opt them back in; only the customer can (texting START).
  sms_opt_out_at TEXT,
  email_opt_out_at TEXT,
  -- Set when carriers / mail servers report the address as unusable (landline, bounced, ...).
  phone_invalid INTEGER NOT NULL DEFAULT 0,
  email_invalid INTEGER NOT NULL DEFAULT 0,
  unsubscribe_token TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Append-only record of every opt-in and opt-out, for disputes.
CREATE TABLE IF NOT EXISTS consent_log (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL,
  channel TEXT NOT NULL,
  action TEXT NOT NULL,
  source TEXT,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_consent_customer ON consent_log(customer_id);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  external_id TEXT UNIQUE,
  ordered_at TEXT NOT NULL,
  date TEXT NOT NULL,
  hour INTEGER,          -- local hour of the order, NULL if the export had no time
  weather TEXT           -- condition at the time of the order (filled once weather is known)
);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_date ON orders(date);

CREATE TABLE IF NOT EXISTS order_items (
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  item TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_order ON order_items(order_id);

CREATE TABLE IF NOT EXISTS weather_hours (
  date TEXT NOT NULL,
  hour INTEGER NOT NULL,
  weather_code INTEGER,
  temp REAL,
  precip REAL,
  PRIMARY KEY (date, hour)
);

-- Summary of each day during business hours.
CREATE TABLE IF NOT EXISTS weather_days (
  date TEXT PRIMARY KEY,
  condition TEXT NOT NULL,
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
  min_matches INTEGER NOT NULL DEFAULT 3,
  min_lift REAL NOT NULL DEFAULT 1.0,
  max_age_days INTEGER NOT NULL DEFAULT 365,
  enabled INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,              -- broadcast | automation | test
  channel TEXT NOT NULL,
  rule_id INTEGER,
  dedupe_key TEXT UNIQUE,          -- stops the same daily reminder being queued twice
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Every message, including skipped ones (with the reason). Also the send queue.
-- status: queued -> sending -> sent -> delivered | undelivered | failed
--         or skipped / expired / dry_run / unknown (server stopped mid-send; never retried, to avoid duplicates)
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  campaign_id INTEGER REFERENCES campaigns(id) ON DELETE SET NULL,
  customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  rule_id INTEGER,
  channel TEXT NOT NULL,
  to_addr TEXT NOT NULL DEFAULT '',
  subject TEXT,
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  skip_reason TEXT,
  error TEXT,
  error_code TEXT,
  provider_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  send_after TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at TEXT,
  updated_at TEXT,
  UNIQUE (campaign_id, customer_id, channel)
);
CREATE INDEX IF NOT EXISTS idx_messages_customer ON messages(customer_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_status ON messages(status, send_after);
CREATE INDEX IF NOT EXISTS idx_messages_provider ON messages(provider_id);

-- Texts customers send back.
CREATE TABLE IF NOT EXISTS inbound_messages (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER,
  from_addr TEXT NOT NULL,
  body TEXT NOT NULL,
  classification TEXT NOT NULL,   -- stop | start | help | opt_out_phrase | other
  action_taken TEXT,
  handled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Automatic imports (folder drop / upload URL) and their outcome.
CREATE TABLE IF NOT EXISTS imports (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,
  filename TEXT,
  kind TEXT,
  ok INTEGER NOT NULL,
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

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
  business_open_hour: '7',
  business_close_hour: '19',
  // No message of any kind leaves outside this window (recipient-local time = restaurant time).
  send_window_start: '09:00',
  send_window_end: '20:00',
  send_time: '09:00',
  automations_enabled: '0',
  cooldown_days: '7',
  // Frequency limits per customer per channel, across blasts and reminders.
  max_per_day: '1',
  max_per_week: '3',
  half_life_days: '180',
  ignored_items: 'extra shot, oat milk, almond milk, soy milk, whole milk, skim milk, syrup, add, extra, gift card, tip, bag, water, cup, sleeve',
  sms_interval_ms: '250',
  // Measurement: share of eligible customers held back (sent nothing) to compare against.
  holdout_pct: '10',
  // A visit counts toward a campaign if it happens within this many days (1 = same day).
  reminder_window_days: '1',
  blast_window_days: '7',
  // Your cost per text segment and per email, for return-on-cost (check your Twilio/SendGrid invoices).
  sms_cost: '0.012',
  email_cost: '0.001',
  last_auto_run: '',
  last_auto_status: '',
  last_backup: '',
  last_maintenance: '',
  last_weekly_summary: '',
  stale_alert_for: '',
  orders_mapping: '',
  customers_mapping: '',
};

const DEFAULT_RULES = [
  {
    name: 'Rainy day reminder',
    condition: 'rainy',
    sms_template: "Hi {first_name}! Rainy day = {item} weather. Come warm up at {restaurant}!",
    email_subject: 'Rainy day = {item} day',
    email_template: "Hi {first_name},\n\nIt's raining today, and on rainy days you usually go for a {item}. We'd love to make you one.\n\nSee you soon,\n{restaurant}",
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
    sms_template: "It's a hot one, {first_name}! Cool off with a {item} at {restaurant}.",
    email_subject: 'Beat the heat with a {item}',
    email_template: "Hi {first_name},\n\nIt's a scorcher today, and your hot-day pick is usually a {item}. Come grab one!\n\n{restaurant}",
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
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  db.path = path;

  migrate(db);

  const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insertSetting.run(k, v);

  const ruleCount = db.prepare('SELECT COUNT(*) AS n FROM rules').get().n;
  if (ruleCount === 0) {
    const ins = db.prepare(`INSERT INTO rules (name, condition, channel, sms_template, email_subject, email_template, enabled)
      VALUES (?, ?, 'sms', ?, ?, ?, ?)`);
    for (const r of DEFAULT_RULES) {
      ins.run(r.name, r.condition, r.sms_template, r.email_subject, r.email_template, r.condition === 'rainy' ? 1 : 0);
    }
  }
  return db;
}

// Columns added after the first version. Safe to run on every start.
const ADDED_COLUMNS = [
  ['orders', 'amount', 'REAL'],
  ['orders', 'promo_code', 'TEXT'],
  ['messages', 'item', 'TEXT'],
  ['campaigns', 'local_date', 'TEXT'],
  ['campaigns', 'offer_code', 'TEXT'],
  ['campaigns', 'holdout_pct', 'INTEGER NOT NULL DEFAULT 0'],
  ['campaigns', 'window_days', 'INTEGER'],
  ['rules', 'offer_code', "TEXT NOT NULL DEFAULT ''"],
];
function migrate(db) {
  for (const [table, col, type] of ADDED_COLUMNS) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_orders_customer_date ON orders(customer_id, date)');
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

/** UTC timestamp in SQLite's datetime() format. */
export function sqlTime(d = new Date()) {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}
