import express from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { openDb, getSettings, setSetting, DEFAULT_SETTINGS } from './db.js';
import { importCustomers, importOrders, optIn, optOut, normalizePhone, upsertCustomer } from './customers.js';
import { ensureWeather, getTodayForecast, reclassifyAll, CONDITIONS, localDate } from './weather.js';
import { findHabitMatches, customerHabits, runAutomations, startScheduler } from './habits.js';
import { runCampaign, providerConfig, smsLive, emailLive } from './messaging.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

function safeEqual(a, b) {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && timingSafeEqual(A, B);
}

export function twilioSignature(authToken, url, params) {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('');
  return createHmac('sha1', authToken).update(data).digest('base64');
}

/** Builds the WHERE clause for a broadcast audience. */
function audienceQuery(channel, filter = {}) {
  const where = [];
  const args = [];
  if (channel === 'sms') where.push('c.sms_opt_in = 1 AND c.phone IS NOT NULL');
  else if (channel === 'email') where.push('c.email_opt_in = 1 AND c.email IS NOT NULL');
  else where.push('((c.sms_opt_in = 1 AND c.phone IS NOT NULL) OR (c.email_opt_in = 1 AND c.email IS NOT NULL))');

  const days = (n) => `-${Math.max(0, Math.floor(Number(n)))} days`;
  if (Number(filter.visited_within_days) > 0) {
    where.push("EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.id AND o.date >= date('now', 'localtime', ?))");
    args.push(days(filter.visited_within_days));
  }
  if (Number(filter.not_visited_days) > 0) {
    where.push("NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.id AND o.date >= date('now', 'localtime', ?))");
    args.push(days(filter.not_visited_days));
  }
  if (filter.item && String(filter.item).trim()) {
    where.push(`EXISTS (SELECT 1 FROM orders o JOIN order_items oi ON oi.order_id = o.id
      WHERE o.customer_id = c.id AND oi.item LIKE ?)`);
    args.push(`%${String(filter.item).trim()}%`);
  }
  return { sql: where.join(' AND '), args };
}

export function createApp(db, { env = process.env, fetchImpl = fetch } = {}) {
  const app = express();
  app.disable('x-powered-by');
  const cfg = () => providerConfig(env);

  app.get('/health', (req, res) => res.json({ ok: true }));

  // ---------- Public: email unsubscribe ----------
  const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>body{font-family:system-ui,sans-serif;max-width:420px;margin:15vh auto;padding:0 16px;text-align:center;color:#222}
button{font-size:16px;padding:10px 20px;border-radius:8px;border:0;background:#222;color:#fff;cursor:pointer}</style></head><body>${body}</body></html>`;

  app.get('/unsubscribe', (req, res) => {
    const c = db.prepare('SELECT id FROM customers WHERE unsubscribe_token = ?').get(String(req.query.t ?? ''));
    if (!c) return res.status(404).send(page('Not found', '<p>This unsubscribe link is not valid.</p>'));
    const t = String(req.query.t).replace(/[^a-f0-9]/g, '');
    res.send(page('Unsubscribe', `<h2>Unsubscribe from emails?</h2>
<form method="post" action="/unsubscribe?t=${t}"><button type="submit">Yes, unsubscribe me</button></form>`));
  });
  app.post('/unsubscribe', (req, res) => {
    const c = db.prepare('SELECT id FROM customers WHERE unsubscribe_token = ?').get(String(req.query.t ?? ''));
    if (!c) return res.status(404).send(page('Not found', '<p>This unsubscribe link is not valid.</p>'));
    optOut(db, c.id, 'email');
    res.send(page('Unsubscribed', '<h2>You are unsubscribed.</h2><p>You will not get any more marketing emails from us.</p>'));
  });

  // ---------- Webhooks ----------
  // Twilio inbound SMS: handles STOP / START keywords.
  app.post('/api/webhooks/twilio', express.urlencoded({ extended: false }), (req, res) => {
    const c = cfg();
    if (c.twilioToken) {
      const expected = twilioSignature(c.twilioToken, c.publicUrl + req.originalUrl, req.body);
      if (!safeEqual(expected, req.get('X-Twilio-Signature') ?? '')) return res.status(403).send('Bad signature');
    }
    const from = normalizePhone(req.body.From);
    const word = String(req.body.Body ?? '').trim().toUpperCase();
    const cust = from && db.prepare('SELECT id FROM customers WHERE phone = ?').get(from);
    if (cust) {
      if (['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'OPTOUT', 'REVOKE'].includes(word)) optOut(db, cust.id, 'sms');
      else if (['START', 'YES', 'UNSTOP'].includes(word)) optIn(db, cust.id, 'sms');
    }
    res.type('text/xml').send('<Response></Response>');
  });

  // Orders from the POS, Zapier, etc.
  app.post('/api/webhooks/order', express.json({ limit: '1mb' }), async (req, res) => {
    if (!env.WEBHOOK_SECRET || !safeEqual(env.WEBHOOK_SECRET, req.get('X-Webhook-Secret') ?? '')) {
      return res.status(401).json({ error: 'Invalid webhook secret' });
    }
    const list = Array.isArray(req.body) ? req.body : [req.body];
    const orders = list.map((o) => ({
      external_id: o.external_id ?? o.order_id ?? o.id,
      ordered_at: o.ordered_at ?? o.created_at ?? new Date().toISOString(),
      phone: o.phone ?? o.customer?.phone,
      email: o.email ?? o.customer?.email,
      first_name: o.first_name ?? o.customer?.first_name,
      last_name: o.last_name ?? o.customer?.last_name,
      name: o.name ?? o.customer?.name,
      items: (o.items ?? []).map((i) => (typeof i === 'string' ? i : i.name)),
    }));
    const result = importOrders(db, orders);
    try { await ensureWeather(db, getSettings(db), result.dates, fetchImpl); } catch (e) { result.weather_error = e.message; }
    res.json(result);
  });

  // ---------- Dashboard login (everything below) ----------
  app.use((req, res, next) => {
    const [scheme, encoded] = (req.get('Authorization') ?? '').split(' ');
    if (scheme === 'Basic' && encoded) {
      const [user, ...rest] = Buffer.from(encoded, 'base64').toString().split(':');
      if (user === 'admin' && safeEqual(rest.join(':'), env.ADMIN_PASSWORD)) return next();
    }
    res.set('WWW-Authenticate', 'Basic realm="Restaurant Messenger"').status(401).send('Login required');
  });

  app.use(express.static(join(__dirname, '..', 'public')));
  app.use('/api', express.json({ limit: '20mb' }));

  const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
    console.error(e);
    res.status(500).json({ error: e.message });
  });

  app.get('/api/stats', (req, res) => {
    const one = (sql, ...a) => db.prepare(sql).get(...a);
    res.json({
      customers: one('SELECT COUNT(*) n FROM customers').n,
      sms_opted_in: one('SELECT COUNT(*) n FROM customers WHERE sms_opt_in = 1 AND phone IS NOT NULL').n,
      email_opted_in: one('SELECT COUNT(*) n FROM customers WHERE email_opt_in = 1 AND email IS NOT NULL').n,
      orders: one('SELECT COUNT(*) n FROM orders').n,
      orders_missing_weather: one('SELECT COUNT(*) n FROM orders o LEFT JOIN weather_days w ON w.date = o.date WHERE w.date IS NULL').n,
      messages_30d: one("SELECT COUNT(*) n FROM messages WHERE created_at >= datetime('now','-30 days') AND status IN ('sent','dry_run')").n,
      sms_live: smsLive(cfg()),
      email_live: emailLive(cfg()),
      settings: getSettings(db),
      weather_breakdown: db.prepare('SELECT w.condition, COUNT(*) n FROM orders o JOIN weather_days w ON w.date = o.date GROUP BY w.condition').all(),
    });
  });

  // ----- Customers -----
  app.get('/api/customers', (req, res) => {
    const q = `%${String(req.query.q ?? '').trim()}%`;
    const page = Math.max(0, Number(req.query.page) || 0);
    const rows = db.prepare(`SELECT c.*, (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.id) AS visits,
        (SELECT MAX(date) FROM orders o WHERE o.customer_id = c.id) AS last_visit
      FROM customers c
      WHERE (c.first_name || ' ' || c.last_name) LIKE ? OR IFNULL(c.phone,'') LIKE ? OR IFNULL(c.email,'') LIKE ?
      ORDER BY last_visit DESC NULLS LAST, c.id DESC LIMIT 50 OFFSET ?`).all(q, q, q, page * 50);
    res.json(rows.map(({ unsubscribe_token, ...r }) => r));
  });

  app.post('/api/customers', (req, res) => {
    const r = upsertCustomer(db, req.body ?? {});
    if (!r) return res.status(400).json({ error: 'A valid phone or email is required' });
    res.json(r);
  });

  app.get('/api/customers/:id', (req, res) => {
    const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
    if (!c) return res.status(404).json({ error: 'Not found' });
    delete c.unsubscribe_token;
    const orders = db.prepare(`SELECT o.id, o.date, o.ordered_at, w.condition, w.temp_max, GROUP_CONCAT(oi.item, ', ') AS items
      FROM orders o LEFT JOIN weather_days w ON w.date = o.date LEFT JOIN order_items oi ON oi.order_id = o.id
      WHERE o.customer_id = ? GROUP BY o.id ORDER BY o.date DESC LIMIT 100`).all(c.id);
    const messages = db.prepare('SELECT channel, body, status, created_at FROM messages WHERE customer_id = ? ORDER BY id DESC LIMIT 50').all(c.id);
    res.json({ customer: c, habits: customerHabits(db, c.id), orders, messages });
  });

  app.patch('/api/customers/:id', (req, res) => {
    const id = Number(req.params.id);
    for (const ch of ['sms', 'email']) {
      const v = req.body?.[`${ch}_opt_in`];
      if (v === true) optIn(db, id, ch);
      if (v === false) optOut(db, id, ch);
    }
    res.json({ ok: true });
  });

  app.delete('/api/customers/:id', (req, res) => {
    db.prepare('DELETE FROM customers WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  });

  // ----- Imports -----
  app.post('/api/import/customers', (req, res) => {
    res.json(importCustomers(db, req.body?.rows ?? [], req.body?.defaults ?? {}));
  });

  app.post('/api/import/orders', wrap(async (req, res) => {
    const result = importOrders(db, req.body?.orders ?? []);
    try { result.weather_days_added = await ensureWeather(db, getSettings(db), result.dates, fetchImpl); }
    catch (e) { result.weather_error = e.message; }
    delete result.dates;
    res.json(result);
  }));

  app.post('/api/weather/backfill', wrap(async (req, res) => {
    const dates = db.prepare('SELECT DISTINCT date FROM orders').all().map((r) => r.date);
    res.json({ added: await ensureWeather(db, getSettings(db), dates, fetchImpl) });
  }));

  app.get('/api/weather/today', wrap(async (req, res) => {
    res.json(await getTodayForecast(getSettings(db), fetchImpl));
  }));

  // ----- Broadcasts -----
  app.post('/api/audience', (req, res) => {
    const { sql, args } = audienceQuery(req.body?.channel, req.body?.filter);
    res.json({ count: db.prepare(`SELECT COUNT(*) n FROM customers c WHERE ${sql}`).get(...args).n });
  });

  app.post('/api/broadcast', wrap(async (req, res) => {
    const b = req.body ?? {};
    if (!['sms', 'email', 'both'].includes(b.channel)) return res.status(400).json({ error: 'Choose a channel' });
    if (b.channel !== 'email' && !String(b.sms_template ?? '').trim()) return res.status(400).json({ error: 'Text message is empty' });
    if (b.channel !== 'sms' && !(String(b.email_subject ?? '').trim() && String(b.email_template ?? '').trim())) {
      return res.status(400).json({ error: 'Email subject and body are required' });
    }
    const { sql, args } = audienceQuery(b.channel, b.filter);
    const ids = db.prepare(`SELECT c.id FROM customers c WHERE ${sql}`).all(...args);
    if (ids.length === 0) return res.status(400).json({ error: 'No customers match this audience' });
    const id = await runCampaign(db, {
      name: b.name || `Broadcast ${localDate()}`,
      kind: 'broadcast',
      channel: b.channel,
      recipients: ids.map((r) => ({ customer_id: r.id })),
      content: b,
      settings: getSettings(db),
      cfg: cfg(),
      fetchImpl,
    });
    res.json({ campaign_id: id, recipients: ids.length });
  }));

  app.get('/api/campaigns', (req, res) => {
    res.json(db.prepare('SELECT * FROM campaigns ORDER BY id DESC LIMIT 100').all());
  });

  app.get('/api/messages', (req, res) => {
    res.json(db.prepare(`SELECT m.*, c.first_name, c.last_name FROM messages m LEFT JOIN customers c ON c.id = m.customer_id
      ORDER BY m.id DESC LIMIT 200`).all());
  });

  // ----- Weather automations -----
  app.get('/api/rules', (req, res) => res.json(db.prepare('SELECT * FROM rules ORDER BY id').all()));

  app.put('/api/rules/:id', (req, res) => {
    const r = req.body ?? {};
    if (!CONDITIONS.includes(r.condition)) return res.status(400).json({ error: 'Unknown weather condition' });
    if (!['sms', 'email', 'both'].includes(r.channel)) return res.status(400).json({ error: 'Unknown channel' });
    db.prepare(`UPDATE rules SET name=?, condition=?, channel=?, sms_template=?, email_subject=?, email_template=?, min_matches=?, enabled=? WHERE id=?`)
      .run(r.name, r.condition, r.channel, r.sms_template ?? '', r.email_subject ?? '', r.email_template ?? '',
        Math.max(1, Number(r.min_matches) || 1), r.enabled ? 1 : 0, req.params.id);
    res.json({ ok: true });
  });

  app.post('/api/rules', (req, res) => {
    const info = db.prepare(`INSERT INTO rules (name, condition, channel, sms_template, email_subject, email_template, min_matches, enabled)
      VALUES ('New reminder', 'rainy', 'sms', 'Hi {first_name}! Time for a {item} at {restaurant}?', '', '', 1, 0)`).run();
    res.json({ id: Number(info.lastInsertRowid) });
  });

  app.delete('/api/rules/:id', (req, res) => {
    db.prepare('DELETE FROM rules WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  });

  app.get('/api/rules/:id/preview', (req, res) => {
    const rule = db.prepare('SELECT * FROM rules WHERE id = ?').get(req.params.id);
    if (!rule) return res.status(404).json({ error: 'Not found' });
    const matches = findHabitMatches(db, rule.condition, {
      minMatches: rule.min_matches, channel: rule.channel, cooldownDays: Number(getSettings(db).cooldown_days || 0),
    });
    res.json({ count: matches.length, sample: matches.slice(0, 25) });
  });

  // Run now. Optional `condition` pretends today has that weather (for testing; runs in whatever mode is configured).
  app.post('/api/automations/run', wrap(async (req, res) => {
    const condition = req.body?.condition;
    const forecast = CONDITIONS.includes(condition) ? { date: localDate(), condition, simulated: true } : null;
    res.json(await runAutomations(db, { force: true, forecast, fetchImpl, cfg: cfg() }));
  }));

  // ----- Settings -----
  app.get('/api/settings', (req, res) => res.json(getSettings(db)));
  app.put('/api/settings', (req, res) => {
    const before = getSettings(db);
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (key === 'last_auto_run') continue;
      if (req.body?.[key] !== undefined) setSetting(db, key, req.body[key]);
    }
    const after = getSettings(db);
    if (['hot_threshold', 'cold_threshold'].some((k) => before[k] !== after[k])) reclassifyAll(db, after);
    if (['latitude', 'longitude', 'temperature_unit'].some((k) => before[k] !== after[k])) db.exec('DELETE FROM weather_days');
    res.json(after);
  });

  return app;
}

// Start the server when run directly.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (!process.env.ADMIN_PASSWORD) {
    console.error('Set ADMIN_PASSWORD in .env before starting (see .env.example).');
    process.exit(1);
  }
  const db = openDb();
  const app = createApp(db);
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => {
    const c = providerConfig();
    console.log(`Restaurant Messenger running on http://localhost:${port} (login: admin / your ADMIN_PASSWORD)`);
    console.log(`Texts: ${smsLive(c) ? 'LIVE via Twilio' : 'DRY RUN'}   Emails: ${emailLive(c) ? 'LIVE via SendGrid' : 'DRY RUN'}`);
  });
  startScheduler(db);
}
