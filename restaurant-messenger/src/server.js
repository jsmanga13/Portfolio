import express from 'express';
import { createHmac, timingSafeEqual, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { openDb, getSettings, setSetting, DEFAULT_SETTINGS } from './db.js';
import { importCustomers, importOrders, optIn, optOut, upsertCustomer } from './customers.js';
import { ensureWeather, getTodayForecast, tagDates, CONDITIONS, localDate } from './weather.js';
import { findHabitMatches, customerHabits, runAutomations, startScheduler } from './habits.js';
import { providerConfig, smsLive, emailLive } from './messaging.js';
import { enqueueCampaign, capReason, campaignStats, inSendWindow, recoverInterrupted, startWorker, handleTwilioStatus, handleSendgridEvents } from './queue.js';
import { handleInbound } from './inbound.js';
import { results } from './results.js';
import { importCsvText, startInboxWatcher } from './autoimport.js';
import { applyInitialSettings, weeklySummary } from './ops.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

function safeEqual(a, b) {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && timingSafeEqual(A, B);
}

export function twilioSignature(authToken, url, params) {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('');
  return createHmac('sha1', authToken).update(data).digest('base64');
}

export function verifySendgridSignature(publicKeyB64, signature, timestamp, rawBody) {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKeyB64, 'base64'), format: 'der', type: 'spki' });
    return cryptoVerify('sha256', Buffer.concat([Buffer.from(String(timestamp)), rawBody]), key, Buffer.from(String(signature), 'base64'));
  } catch {
    return false;
  }
}

/** Builds the WHERE clause for a broadcast audience. */
function audienceQuery(channel, filter = {}) {
  const where = [];
  const args = [];
  const sms = 'c.sms_opt_in = 1 AND c.phone IS NOT NULL AND c.phone_invalid = 0';
  const email = 'c.email_opt_in = 1 AND c.email IS NOT NULL AND c.email_invalid = 0';
  if (channel === 'sms') where.push(sms);
  else if (channel === 'email') where.push(email);
  else where.push(`((${sms}) OR (${email}))`);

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

const csvCell = (v) => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function createApp(db, { env = process.env, fetchImpl = fetch } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  const cfg = () => providerConfig(env);

  const wrapAsync = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
    console.error(e);
    res.status(500).json({ error: e.message });
  });

  app.get('/health', (req, res) => res.json({ ok: true }));

  // ---------- Public: email unsubscribe ----------
  const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>body{font-family:system-ui,sans-serif;max-width:420px;margin:15vh auto;padding:0 16px;text-align:center;color:#222}
button{font-size:16px;padding:10px 20px;border-radius:8px;border:0;background:#222;color:#fff;cursor:pointer}</style></head><body>${body}</body></html>`;
  const byToken = (t) => db.prepare('SELECT id FROM customers WHERE unsubscribe_token = ?').get(String(t ?? ''));

  // The link in the email body shows a confirm button (so link scanners can't unsubscribe people by accident).
  app.get('/unsubscribe', (req, res) => {
    if (!byToken(req.query.t)) return res.status(404).send(page('Not found', '<p>This unsubscribe link is not valid.</p>'));
    const t = String(req.query.t).replace(/[^a-f0-9]/g, '');
    res.send(page('Unsubscribe', `<h2>Unsubscribe from emails?</h2>
<form method="post" action="/unsubscribe?t=${t}"><button type="submit">Yes, unsubscribe me</button></form>`));
  });
  // POST is both the confirm button and RFC 8058 one-click unsubscribe from Gmail/Yahoo.
  app.post('/unsubscribe', express.urlencoded({ extended: false }), (req, res) => {
    const c = byToken(req.query.t);
    if (!c) return res.status(404).send(page('Not found', '<p>This unsubscribe link is not valid.</p>'));
    const oneClick = req.body?.['List-Unsubscribe'] === 'One-Click';
    optOut(db, c.id, 'email', oneClick ? 'One-click unsubscribe (mail app)' : 'Unsubscribe link in email');
    res.send(page('Unsubscribed', '<h2>You are unsubscribed.</h2><p>You will not get any more marketing emails from us.</p>'));
  });

  // ---------- Webhooks ----------
  const twilioVerified = (req) => {
    const c = cfg();
    if (!c.twilioToken) return true; // dry-run setups
    return safeEqual(twilioSignature(c.twilioToken, c.publicUrl + req.originalUrl, req.body), req.get('X-Twilio-Signature') ?? '');
  };
  const xml = (s) => String(s).replace(/[<>&]/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[ch]));

  // Texts customers send to your number.
  app.post('/api/webhooks/twilio', express.urlencoded({ extended: false }), (req, res) => {
    if (!twilioVerified(req)) return res.status(403).send('Bad signature');
    const { reply } = handleInbound(db, { from: req.body.From, body: req.body.Body }, getSettings(db));
    res.type('text/xml').send(reply ? `<Response><Message>${xml(reply)}</Message></Response>` : '<Response></Response>');
  });

  // Delivery reports for texts we sent.
  app.post('/api/webhooks/twilio-status', express.urlencoded({ extended: false }), (req, res) => {
    if (!twilioVerified(req)) return res.status(403).send('Bad signature');
    handleTwilioStatus(db, req.body);
    res.sendStatus(204);
  });

  // Delivery / bounce / spam reports for emails.
  app.post('/api/webhooks/sendgrid', express.raw({ type: '*/*', limit: '5mb' }), (req, res) => {
    const c = cfg();
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    const signed = c.sendgridWebhookKey && verifySendgridSignature(c.sendgridWebhookKey,
      req.get('X-Twilio-Email-Event-Webhook-Signature'), req.get('X-Twilio-Email-Event-Webhook-Timestamp'), raw);
    const tokenOk = c.webhookSecret && safeEqual(c.webhookSecret, req.query.token ?? '');
    if (!signed && !tokenOk) return res.status(403).send('Unverified');
    let events;
    try { events = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).send('Bad JSON'); }
    res.json({ processed: handleSendgridEvents(db, events) });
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
      amount: o.amount ?? o.total,
      promo_code: o.promo_code ?? o.discount_code ?? o.coupon,
    }));
    const result = importOrders(db, orders);
    try { await ensureWeather(db, getSettings(db), result.dates, fetchImpl); } catch (e) { result.weather_error = e.message; }
    delete result.dates;
    res.json(result);
  });

  // Automatic imports: POST a CSV (raw body, or JSON { csv } / { file_url }) with the import token.
  // kind = orders | customers | auto (default: detected from the headers).
  app.post('/api/upload', express.text({ type: () => true, limit: '50mb' }), wrapAsync(async (req, res) => {
    const token = cfg().importToken;
    if (!token || !safeEqual(token, req.get('X-Import-Token') ?? req.query.token ?? '')) return res.status(401).json({ error: 'Invalid import token' });
    let text = typeof req.body === 'string' ? req.body : '';
    let filename = req.query.filename ? String(req.query.filename).slice(0, 200) : null;
    if (/^\s*\{/.test(text)) {
      let j;
      try { j = JSON.parse(text); } catch { return res.status(400).json({ error: 'Bad JSON' }); }
      filename = filename ?? j.filename ?? null;
      if (j.csv) text = String(j.csv);
      else if (j.file_url && /^https:\/\//.test(j.file_url)) {
        const f = await fetchImpl(j.file_url);
        if (!f.ok) return res.status(400).json({ error: `Could not download file_url (${f.status})` });
        text = await f.text();
      } else return res.status(400).json({ error: 'Send CSV text, or JSON with "csv" or an https "file_url"' });
    }
    const kind = ['orders', 'customers'].includes(req.query.kind) ? req.query.kind : 'auto';
    const r = await importCsvText(db, text, { source: 'upload', filename, kind, fetchImpl });
    res.status(r.ok ? 200 : 422).json(r);
  }));

  // ---------- Dashboard login (everything below), with brute-force protection ----------
  const failures = new Map(); // ip -> [timestamps]
  app.use((req, res, next) => {
    const ip = req.ip ?? 'unknown';
    const recent = (failures.get(ip) ?? []).filter((t) => Date.now() - t < 15 * 60_000);
    if (recent.length >= 10) return res.status(429).send('Too many failed logins. Try again in 15 minutes.');
    const [scheme, encoded] = (req.get('Authorization') ?? '').split(' ');
    if (scheme === 'Basic' && encoded) {
      const [user, ...rest] = Buffer.from(encoded, 'base64').toString().split(':');
      if (user === 'admin' && safeEqual(rest.join(':'), env.ADMIN_PASSWORD)) { failures.delete(ip); return next(); }
      recent.push(Date.now());
      failures.set(ip, recent);
    }
    res.set('WWW-Authenticate', 'Basic realm="Restaurant Messenger"').status(401).send('Login required');
  });

  app.use(express.static(join(__dirname, '..', 'public')));
  app.use('/api', express.json({ limit: '20mb' }));

  const wrap = wrapAsync;

  app.get('/api/stats', (req, res) => {
    const one = (sql, ...a) => db.prepare(sql).get(...a);
    const settings = getSettings(db);
    let lastAuto = null;
    try { lastAuto = settings.last_auto_status ? JSON.parse(settings.last_auto_status) : null; } catch { /* ignore */ }
    res.json({
      customers: one('SELECT COUNT(*) n FROM customers').n,
      sms_opted_in: one('SELECT COUNT(*) n FROM customers WHERE sms_opt_in = 1 AND phone IS NOT NULL AND phone_invalid = 0').n,
      email_opted_in: one('SELECT COUNT(*) n FROM customers WHERE email_opt_in = 1 AND email IS NOT NULL AND email_invalid = 0').n,
      orders: one('SELECT COUNT(*) n FROM orders').n,
      orders_missing_weather: one('SELECT COUNT(*) n FROM orders WHERE weather IS NULL').n,
      messages_30d: one("SELECT COUNT(*) n FROM messages WHERE created_at >= datetime('now','-30 days') AND status IN ('sent','delivered','dry_run')").n,
      queued: one("SELECT COUNT(*) n FROM messages WHERE status = 'queued'").n,
      in_send_window: inSendWindow(settings),
      inbox_unhandled: one('SELECT COUNT(*) n FROM inbound_messages WHERE handled = 0').n,
      warnings: {
        tmobile_cap_7d: one("SELECT COUNT(*) n FROM messages WHERE error_code = '30023' AND updated_at >= datetime('now','-7 days')").n,
        carrier_filtered_7d: one("SELECT COUNT(*) n FROM messages WHERE error_code = '30007' AND updated_at >= datetime('now','-7 days')").n,
        unknown: one("SELECT COUNT(*) n FROM messages WHERE status = 'unknown'").n,
        spam_reports_30d: one("SELECT COUNT(*) n FROM consent_log WHERE source = 'Marked our email as spam' AND created_at >= datetime('now','-30 days')").n,
      },
      last_auto: lastAuto,
      last_import: db.prepare('SELECT filename, ok, summary, created_at FROM imports ORDER BY id DESC LIMIT 1').get() ?? null,
      last_order_date: one('SELECT MAX(date) n FROM orders').n,
      sms_live: smsLive(cfg()),
      email_live: emailLive(cfg()),
      settings,
      weather_breakdown: db.prepare('SELECT weather AS condition, COUNT(*) n FROM orders WHERE weather IS NOT NULL GROUP BY weather').all(),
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
    const b = req.body ?? {};
    for (const ch of ['sms', 'email']) {
      if (b[`${ch}_opt_in`] && !String(b[`${ch}_consent_source`] ?? '').trim()) {
        return res.status(400).json({ error: `Say how the customer gave ${ch === 'sms' ? 'text' : 'email'} consent` });
      }
    }
    const r = upsertCustomer(db, b);
    if (!r) return res.status(400).json({ error: 'A valid phone or email is required' });
    res.json(r);
  });

  app.get('/api/customers/:id', (req, res) => {
    const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
    if (!c) return res.status(404).json({ error: 'Not found' });
    delete c.unsubscribe_token;
    const orders = db.prepare(`SELECT o.id, o.date, o.hour, o.weather AS condition, GROUP_CONCAT(oi.item, ', ') AS items
      FROM orders o LEFT JOIN order_items oi ON oi.order_id = o.id
      WHERE o.customer_id = ? GROUP BY o.id ORDER BY o.date DESC, o.hour DESC LIMIT 100`).all(c.id);
    const messages = db.prepare('SELECT channel, body, status, skip_reason, error, created_at FROM messages WHERE customer_id = ? ORDER BY id DESC LIMIT 50').all(c.id);
    const consent = db.prepare('SELECT channel, action, source, detail, created_at FROM consent_log WHERE customer_id = ? ORDER BY id DESC').all(c.id);
    res.json({ customer: c, habits: customerHabits(db, c.id), orders, messages, consent });
  });

  // Staff changes to consent. Opting someone in requires saying how they consented.
  app.patch('/api/customers/:id', (req, res) => {
    const id = Number(req.params.id);
    const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
    if (!c) return res.status(404).json({ error: 'Not found' });
    for (const ch of ['sms', 'email']) {
      const v = req.body?.[`${ch}_opt_in`];
      if (v === true && !c[`${ch}_opt_in`]) {
        const source = String(req.body?.[`${ch}_consent_source`] ?? '').trim();
        if (!source) return res.status(400).json({ error: 'Say how the customer gave consent' });
        optIn(db, id, ch, `Staff: ${source}`);
      }
      if (v === false && c[`${ch}_opt_in`]) optOut(db, id, ch, 'Staff removed consent', req.body?.note ?? null);
    }
    res.json({ ok: true });
  });

  app.delete('/api/customers/:id', (req, res) => {
    db.prepare('DELETE FROM customers WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  });

  // Every opt-in and opt-out ever recorded, for disputes and carrier audits.
  app.get('/api/consent-log.csv', (req, res) => {
    const rows = db.prepare(`SELECT l.created_at, c.first_name, c.last_name, c.phone, c.email, l.channel, l.action, l.source, l.detail
      FROM consent_log l LEFT JOIN customers c ON c.id = l.customer_id ORDER BY l.id`).all();
    const header = ['when_utc', 'first_name', 'last_name', 'phone', 'email', 'channel', 'action', 'source', 'detail'];
    res.set('Content-Type', 'text/csv').set('Content-Disposition', `attachment; filename="consent-log-${localDate()}.csv"`)
      .send([header.join(','), ...rows.map((r) => Object.values(r).map(csvCell).join(','))].join('\n'));
  });

  // ----- Imports -----
  app.post('/api/import/customers', (req, res) => {
    const d = req.body?.defaults ?? {};
    for (const ch of ['sms', 'email']) {
      if (d[`${ch}_opt_in`] && !String(d[`${ch}_consent_source`] ?? '').trim()) {
        return res.status(400).json({ error: `Describe how these customers gave ${ch === 'sms' ? 'text' : 'email'} consent` });
      }
    }
    res.json(importCustomers(db, req.body?.rows ?? [], d));
  });

  app.post('/api/import/orders', wrap(async (req, res) => {
    const result = importOrders(db, req.body?.orders ?? []);
    try { result.orders_tagged = await ensureWeather(db, getSettings(db), result.dates, fetchImpl); }
    catch (e) { result.weather_error = e.message; }
    delete result.dates;
    res.json(result);
  }));

  // Remember the column choices from a dashboard import, so automatic imports read files the same way.
  app.post('/api/import/mapping', (req, res) => {
    const kind = req.body?.kind;
    if (!['orders', 'customers'].includes(kind)) return res.status(400).json({ error: 'kind must be orders or customers' });
    setSetting(db, `${kind}_mapping`, JSON.stringify(req.body?.mapping ?? {}));
    res.json({ ok: true });
  });

  app.get('/api/imports', (req, res) => {
    res.json({
      imports: db.prepare('SELECT * FROM imports ORDER BY id DESC LIMIT 50').all(),
      upload_url: `${cfg().publicUrl}/api/upload`,
      upload_configured: Boolean(cfg().importToken),
    });
  });

  app.get('/api/weekly-summary', (req, res) => res.type('text/plain').send(weeklySummary(db, cfg())));

  app.post('/api/weather/backfill', wrap(async (req, res) => {
    const dates = db.prepare('SELECT DISTINCT date FROM orders').all().map((r) => r.date);
    res.json({ orders_tagged: await ensureWeather(db, getSettings(db), dates, fetchImpl) });
  }));

  app.get('/api/weather/today', wrap(async (req, res) => {
    res.json(await getTodayForecast(getSettings(db), fetchImpl));
  }));

  // ----- Broadcasts -----
  app.post('/api/audience', (req, res) => {
    const { sql, args } = audienceQuery(req.body?.channel, req.body?.filter);
    const ids = db.prepare(`SELECT c.id FROM customers c WHERE ${sql}`).all(...args);
    const settings = getSettings(db);
    const chans = req.body?.channel === 'both' ? ['sms', 'email'] : [req.body?.channel];
    const capped = ids.filter((r) => chans.every((ch) => capReason(db, settings, r.id, ch))).length;
    res.json({ count: ids.length, capped, in_send_window: inSendWindow(settings), window_start: settings.send_window_start });
  });

  app.post('/api/broadcast', (req, res) => {
    const b = req.body ?? {};
    if (!['sms', 'email', 'both'].includes(b.channel)) return res.status(400).json({ error: 'Choose a channel' });
    if (b.channel !== 'email' && !String(b.sms_template ?? '').trim()) return res.status(400).json({ error: 'Text message is empty' });
    if (b.channel !== 'sms' && !(String(b.email_subject ?? '').trim() && String(b.email_template ?? '').trim())) {
      return res.status(400).json({ error: 'Email subject and body are required' });
    }
    const { sql, args } = audienceQuery(b.channel, b.filter);
    const ids = db.prepare(`SELECT c.id FROM customers c WHERE ${sql}`).all(...args);
    if (ids.length === 0) return res.status(400).json({ error: 'No customers match this audience' });
    const settings = getSettings(db);
    let r;
    try {
      r = enqueueCampaign(db, {
        name: b.name || `Blast ${localDate()}`, kind: 'broadcast', channel: b.channel,
        recipients: ids.map((x) => ({ customer_id: x.id })), content: b, settings,
        holdout_pct: b.holdout ? Number(settings.holdout_pct || 0) : 0, offer_code: b.offer_code,
      });
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
    res.json({ ...r, in_send_window: inSendWindow(settings), window_start: settings.send_window_start });
  });

  // ----- Results (messaged vs. held-back customers) -----
  app.get('/api/results', (req, res) => res.json(results(db, { days: Number(req.query.days) || 90 })));

  app.get('/api/campaigns', (req, res) => res.json(campaignStats(db)));

  // Stop whatever hasn't been sent yet.
  app.post('/api/campaigns/:id/cancel', (req, res) => {
    const n = db.prepare(`UPDATE messages SET status = 'skipped', skip_reason = 'cancelled', updated_at = datetime('now')
      WHERE campaign_id = ? AND status = 'queued'`).run(req.params.id).changes;
    res.json({ cancelled: n });
  });

  app.get('/api/messages', (req, res) => {
    const status = String(req.query.status ?? '');
    const rows = db.prepare(`SELECT m.*, c.first_name, c.last_name FROM messages m LEFT JOIN customers c ON c.id = m.customer_id
      WHERE (? = '' OR m.status = ?) ORDER BY m.id DESC LIMIT 200`).all(status, status);
    res.json(rows);
  });

  // ----- Inbox -----
  app.get('/api/inbox', (req, res) => {
    res.json(db.prepare(`SELECT i.*, c.first_name, c.last_name, c.sms_opt_in FROM inbound_messages i
      LEFT JOIN customers c ON c.id = i.customer_id ORDER BY i.handled, i.id DESC LIMIT 200`).all());
  });
  app.patch('/api/inbox/:id', (req, res) => {
    db.prepare('UPDATE inbound_messages SET handled = ? WHERE id = ?').run(req.body?.handled ? 1 : 0, req.params.id);
    res.json({ ok: true });
  });
  app.post('/api/inbox/:id/opt-out', (req, res) => {
    const m = db.prepare('SELECT * FROM inbound_messages WHERE id = ?').get(req.params.id);
    if (!m?.customer_id) return res.status(400).json({ error: 'This number is not a known customer' });
    optOut(db, m.customer_id, 'sms', 'Staff: opted out from inbox reply', m.body.slice(0, 300));
    db.prepare("UPDATE inbound_messages SET handled = 1, action_taken = 'opted_out_by_staff' WHERE id = ?").run(m.id);
    res.json({ ok: true });
  });

  // ----- Weather reminders -----
  app.get('/api/rules', (req, res) => res.json(db.prepare('SELECT * FROM rules ORDER BY id').all()));

  app.put('/api/rules/:id', (req, res) => {
    const r = req.body ?? {};
    if (!CONDITIONS.includes(r.condition)) return res.status(400).json({ error: 'Unknown weather condition' });
    if (!['sms', 'email', 'both'].includes(r.channel)) return res.status(400).json({ error: 'Unknown channel' });
    const code = String(r.offer_code ?? '').trim().toUpperCase();
    if (!code && /\{code\}/.test([r.sms_template, r.email_subject, r.email_template].join(' '))) {
      return res.status(400).json({ error: 'The message uses {code} - enter an offer code' });
    }
    db.prepare(`UPDATE rules SET name=?, condition=?, channel=?, sms_template=?, email_subject=?, email_template=?,
      min_matches=?, min_lift=?, max_age_days=?, offer_code=?, enabled=? WHERE id=?`)
      .run(r.name, r.condition, r.channel, r.sms_template ?? '', r.email_subject ?? '', r.email_template ?? '',
        Math.max(1, Number(r.min_matches) || 1), Math.max(0, Number(r.min_lift) || 0), Math.max(30, Number(r.max_age_days) || 365),
        code, r.enabled ? 1 : 0, req.params.id);
    res.json({ ok: true });
  });

  app.post('/api/rules', (req, res) => {
    const info = db.prepare(`INSERT INTO rules (name, condition, channel, sms_template, enabled)
      VALUES ('New reminder', 'rainy', 'sms', 'Hi {first_name}! Time for a {item} at {restaurant}?', 0)`).run();
    res.json({ id: Number(info.lastInsertRowid) });
  });

  app.delete('/api/rules/:id', (req, res) => {
    db.prepare('DELETE FROM rules WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  });

  app.get('/api/rules/:id/preview', (req, res) => {
    const rule = db.prepare('SELECT * FROM rules WHERE id = ?').get(req.params.id);
    if (!rule) return res.status(404).json({ error: 'Not found' });
    const matches = findHabitMatches(db, rule);
    res.json({ count: matches.length, sample: matches.slice(0, 25) });
  });

  // Test run: pretend today has this weather. Uses whatever mode is configured (live sends are real).
  app.post('/api/automations/run', wrap(async (req, res) => {
    const condition = req.body?.condition;
    if (!CONDITIONS.includes(condition)) return res.status(400).json({ error: 'Pick a weather condition' });
    const result = await runAutomations(db, { force: true, test: true, forecast: { date: localDate(), condition, simulated: true }, fetchImpl });
    res.json({ ...result, in_send_window: inSendWindow(getSettings(db)) });
  }));

  // ----- Settings -----
  app.get('/api/settings', (req, res) => res.json(getSettings(db)));
  app.put('/api/settings', (req, res) => {
    const before = getSettings(db);
    const next = { ...before };
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (['last_auto_run', 'last_auto_status', 'last_backup', 'last_maintenance', 'last_weekly_summary', 'stale_alert_for'].includes(key)) continue;
      if (req.body?.[key] !== undefined) next[key] = String(req.body[key]);
    }
    const time = /^\d{2}:\d{2}$/;
    if (![next.send_window_start, next.send_window_end, next.send_time].every((t) => time.test(t))) {
      return res.status(400).json({ error: 'Times must look like 09:00' });
    }
    if (next.send_window_start < '08:00' || next.send_window_end > '21:00' || next.send_window_start >= next.send_window_end) {
      return res.status(400).json({ error: 'Sending hours must be within 8:00 AM - 9:00 PM (federal quiet hours). Some states are stricter.' });
    }
    if (next.send_time < next.send_window_start || next.send_time >= next.send_window_end) {
      return res.status(400).json({ error: 'The daily reminder time must be inside the sending hours' });
    }
    const hp = Number(next.holdout_pct);
    if (!(hp >= 0 && hp <= 50)) return res.status(400).json({ error: 'Hold back between 0% and 50%' });
    if (!(Number(next.reminder_window_days) >= 1 && Number(next.blast_window_days) >= 1)) {
      return res.status(400).json({ error: 'Measurement windows must be at least 1 day' });
    }
    const open = Number(next.business_open_hour), close = Number(next.business_close_hour);
    if (!(open >= 0 && close <= 24 && open < close)) return res.status(400).json({ error: 'Check the business hours' });
    for (const [k, v] of Object.entries(next)) if (v !== before[k]) setSetting(db, k, v);
    if (['latitude', 'longitude', 'temperature_unit'].some((k) => before[k] !== next[k])) {
      db.exec('DELETE FROM weather_hours; DELETE FROM weather_days; UPDATE orders SET weather = NULL;');
    } else if (['hot_threshold', 'cold_threshold', 'business_open_hour', 'business_close_hour'].some((k) => before[k] !== next[k])) {
      tagDates(db, next);
    }
    res.json(getSettings(db));
  });

  return app;
}

// Start the server when run directly.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (!process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD.length < 12) {
    console.error('Set ADMIN_PASSWORD (at least 12 characters) in .env before starting (see .env.example).');
    process.exit(1);
  }
  const db = openDb();
  if (applyInitialSettings(db)) console.log('Applied first-run settings from .env');
  const recovered = recoverInterrupted(db);
  if (recovered) console.warn(`${recovered} message(s) were mid-send when the server stopped; marked "unknown" (not resent).`);
  const app = createApp(db);
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => {
    const c = providerConfig();
    console.log(`Restaurant Messenger running on http://localhost:${port} (login: admin / your ADMIN_PASSWORD)`);
    console.log(`Texts: ${smsLive(c) ? 'LIVE via Twilio' : 'DRY RUN'}   Emails: ${emailLive(c) ? 'LIVE via SendGrid' : 'DRY RUN'}`);
    if ((smsLive(c) || emailLive(c)) && !c.publicUrl.startsWith('https://')) {
      console.warn('PUBLIC_URL is not https - delivery reports, STOP handling and unsubscribe links will not work.');
    }
  });
  startWorker(db);
  startScheduler(db);
  startInboxWatcher(db);
}
