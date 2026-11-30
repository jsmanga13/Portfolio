// The send queue. Every message is written to the database first (status 'queued'), then a single
// worker sends them one by one. This survives restarts, never sends outside the allowed hours,
// applies frequency limits, and records delivery results reported back by Twilio / SendGrid.
import { randomInt } from 'node:crypto';
import { getSettings, sqlTime, transaction } from './db.js';
import { localDate } from './weather.js';
import { optOut } from './customers.js';
import { render, withSmsFooter, buildEmail, sendSms, sendEmail, providerConfig } from './messaging.js';

// Statuses that count as "this customer was contacted" for frequency limits and cooldowns.
// dry_run is excluded, and test-run messages only count once really sent, so testing doesn't use up customers' limits.
export const CONTACTED = `('queued','sending','sent','delivered','unknown')`;
export const COUNTS_AS_CONTACT = `status IN ${CONTACTED} AND (status IN ('sent','delivered','unknown')
  OR campaign_id IS NULL OR campaign_id NOT IN (SELECT id FROM campaigns WHERE kind = 'test'))`;

const pad = (n) => String(n).padStart(2, '0');
export const hhmm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

export function inSendWindow(settings, d = new Date()) {
  const t = hhmm(d);
  return t >= (settings.send_window_start || '09:00') && t < (settings.send_window_end || '20:00');
}

/** Local date + "HH:MM" (restaurant time) -> UTC sql timestamp. */
export function localToSql(dateStr, time) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  return sqlTime(new Date(y, m - 1, d, hh, mm));
}

function nextWindowStart(settings, from = new Date()) {
  const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + 1);
  return localToSql(d.toLocaleDateString('en-CA'), settings.send_window_start || '09:00');
}

function ineligibleReason(c, ch) {
  if (!c) return 'customer_deleted';
  if (ch === 'sms') {
    if (!c.phone) return 'no_phone';
    if (c.phone_invalid) return 'phone_invalid';
    if (!c.sms_opt_in) return c.sms_opt_out_at ? 'opted_out' : 'no_consent';
  } else {
    if (!c.email) return 'no_email';
    if (c.email_invalid) return 'email_invalid';
    if (!c.email_opt_in) return c.email_opt_out_at ? 'opted_out' : 'no_consent';
  }
  return null;
}

/** Why this customer can't get a message on this channel right now (frequency limits), or null. */
export function capReason(db, settings, customerId, ch) {
  const count = (window) => db.prepare(`SELECT COUNT(*) n FROM messages WHERE customer_id = ? AND channel = ?
    AND ${COUNTS_AS_CONTACT} AND created_at >= datetime('now', ?)`).get(customerId, ch, window).n;
  const perDay = Number(settings.max_per_day || 0);
  const perWeek = Number(settings.max_per_week || 0);
  if (perDay > 0 && count('-1 day') >= perDay) return 'frequency_limit_day';
  if (perWeek > 0 && count('-7 days') >= perWeek) return 'frequency_limit_week';
  return null;
}

/**
 * Write a campaign and all its messages to the queue (skipped ones too, with the reason).
 * recipients: [{ customer_id, item? }]; content: { sms_template, email_subject, email_template }.
 * holdout_pct: share of ELIGIBLE customers randomly held back (status 'holdout', nothing sent) as a control group.
 * offer_code: fills {code} in templates; redemptions are matched against orders' promo codes.
 * Returns { campaign_id, queued, holdout, skipped: { reason: count } } or { duplicate: true }.
 */
export function enqueueCampaign(db, { name, kind, channel, rule_id = null, dedupe_key = null, recipients, content, settings = getSettings(db),
  expires_at = null, holdout_pct = 0, offer_code = null, random = (n) => randomInt(n) }) {
  const channels = channel === 'both' ? ['sms', 'email'] : [channel];
  const code = String(offer_code ?? '').trim().toUpperCase() || null;
  const usesCode = /\{code\}/.test([content.sms_template, content.email_subject, content.email_template].join(' '));
  if (usesCode && !code) throw new Error('The message uses {code} but no offer code is set');
  const pct = Math.min(50, Math.max(0, Math.round(Number(holdout_pct) || 0)));
  const windowDays = Number(kind === 'broadcast' ? settings.blast_window_days : settings.reminder_window_days) || 1;
  return transaction(db, () => {
    if (dedupe_key && db.prepare('SELECT 1 FROM campaigns WHERE dedupe_key = ?').get(dedupe_key)) return { duplicate: true };
    const info = db.prepare(`INSERT INTO campaigns (name, kind, channel, rule_id, dedupe_key, local_date, offer_code, holdout_pct, window_days)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(name, kind, channel, rule_id, dedupe_key, localDate(), code, pct, windowDays);
    const campaignId = Number(info.lastInsertRowid);
    const getC = db.prepare('SELECT * FROM customers WHERE id = ?');
    const ins = db.prepare(`INSERT OR IGNORE INTO messages (campaign_id, customer_id, rule_id, channel, to_addr, subject, body, item, status, skip_reason, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    let queued = 0, holdout = 0;
    const skipped = {};
    for (const r of recipients) {
      const c = getC.get(r.customer_id);
      const reasons = channels.map((ch) => ineligibleReason(c, ch) ?? capReason(db, settings, c.id, ch));
      // Randomize per customer (not per channel), and only among customers we could actually message,
      // so the held-back group is comparable to the messaged group.
      const held = reasons.some((x) => !x) && pct > 0 && random(100) < pct;
      if (held) holdout++;
      channels.forEach((ch, i) => {
        const vars = { first_name: c?.first_name, last_name: c?.last_name, item: r.item ?? '', restaurant: settings.restaurant_name, code: code ?? '' };
        const addr = (ch === 'sms' ? c?.phone : c?.email) ?? '';
        const subject = ch === 'email' ? render(content.email_subject, vars) : null;
        const body = ch === 'sms' ? withSmsFooter(render(content.sms_template, vars)) : render(content.email_template, vars);
        const reason = reasons[i];
        const status = reason ? 'skipped' : held ? 'holdout' : 'queued';
        ins.run(campaignId, c?.id ?? null, rule_id, ch, addr, subject, body, r.item ?? null, status, reason, expires_at);
        if (reason) skipped[reason] = (skipped[reason] ?? 0) + 1;
        else if (!held) queued++;
      });
    }
    return { campaign_id: campaignId, queued, holdout, skipped };
  });
}

/** On startup: anything left mid-send is marked unknown and NOT resent (avoids double texts). */
export function recoverInterrupted(db) {
  return db.prepare(`UPDATE messages SET status = 'unknown', error = 'Server stopped while sending; not retried to avoid a duplicate',
    updated_at = datetime('now') WHERE status = 'sending'`).run().changes;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PHONE_INVALID_CODES = new Set(['21211', '21614', '30005', '30006']); // invalid / not mobile / unknown / landline
const T_MOBILE_CAP = '30023';

function applyProviderError(db, msg, code) {
  if (!code || !msg.customer_id) return;
  if (PHONE_INVALID_CODES.has(code)) db.prepare('UPDATE customers SET phone_invalid = 1 WHERE id = ?').run(msg.customer_id);
  if (code === '21610') optOut(db, msg.customer_id, 'sms', 'Twilio: recipient had replied STOP', `Error 21610 on message ${msg.id}`);
}

/**
 * Send queued messages that are due. Returns how many were attempted.
 * Stops when the queue is empty, the send window closes, or `limit` is reached.
 */
export async function processQueue(db, { cfg = providerConfig(), fetchImpl = fetch, now = () => new Date(), limit = Infinity } = {}) {
  const settings = getSettings(db);
  db.prepare(`UPDATE messages SET status = 'expired', updated_at = datetime('now')
    WHERE status = 'queued' AND expires_at IS NOT NULL AND expires_at <= ?`).run(sqlTime(now()));

  const next = db.prepare(`SELECT * FROM messages WHERE status = 'queued' AND (send_after IS NULL OR send_after <= ?) ORDER BY id LIMIT 1`);
  const claim = db.prepare(`UPDATE messages SET status = 'sending', attempts = attempts + 1, updated_at = datetime('now') WHERE id = ? AND status = 'queued'`);
  const finish = db.prepare(`UPDATE messages SET status = ?, error = ?, error_code = ?, provider_id = ?, skip_reason = ?,
    sent_at = CASE WHEN ? IN ('sent','dry_run') THEN datetime('now') ELSE sent_at END, updated_at = datetime('now') WHERE id = ?`);
  const getC = db.prepare('SELECT * FROM customers WHERE id = ?');
  const interval = Number(settings.sms_interval_ms ?? 250);

  let n = 0;
  while (n < limit && inSendWindow(settings, now())) {
    const msg = next.get(sqlTime(now()));
    if (!msg) break;
    if (claim.run(msg.id).changes !== 1) continue;
    n++;
    const c = getC.get(msg.customer_id);
    const reason = ineligibleReason(c, msg.channel);
    if (reason) { finish.run('skipped', null, null, null, reason, 'skipped', msg.id); continue; }

    let result;
    try {
      if (msg.channel === 'sms') {
        result = await sendSms({ to: c.phone, body: msg.body, cfg, fetchImpl });
      } else {
        const email = buildEmail({ text: msg.body, customer: c, settings, cfg });
        result = await sendEmail({ to: c.email, subject: msg.subject, ...email, settings, cfg, messageId: msg.id, fetchImpl });
      }
    } catch (e) {
      result = { status: 'failed', error: e.message };
    }
    finish.run(result.status, result.error ?? null, result.error_code ?? null, result.provider_id ?? null, null, result.status, msg.id);
    if (result.status === 'failed') applyProviderError(db, msg, result.error_code);
    if (msg.channel === 'sms' && result.status === 'sent' && interval > 0) await sleep(interval);
  }
  return n;
}

/** Background worker: keeps draining the queue. Returns a stop function. */
export function startWorker(db, opts = {}) {
  let running = true;
  (async () => {
    while (running) {
      let n = 0;
      try { n = await processQueue(db, opts); } catch (e) { console.error('Queue error:', e.message); }
      if (n === 0) await sleep(5000);
    }
  })();
  return () => { running = false; };
}

/** Twilio delivery status callback. */
export function handleTwilioStatus(db, params, now = new Date()) {
  const msg = db.prepare('SELECT m.*, c.kind FROM messages m LEFT JOIN campaigns c ON c.id = m.campaign_id WHERE m.provider_id = ?')
    .get(String(params.MessageSid ?? ''));
  if (!msg) return null;
  const status = String(params.MessageStatus ?? '');
  const code = params.ErrorCode ? String(params.ErrorCode) : null;
  if (status === 'delivered') {
    db.prepare("UPDATE messages SET status = 'delivered', updated_at = datetime('now') WHERE id = ?").run(msg.id);
  } else if (status === 'undelivered' || status === 'failed') {
    // T-Mobile daily cap: retry blasts tomorrow. Weather reminders aren't retried ("it's raining today" would be wrong tomorrow).
    if (code === T_MOBILE_CAP && msg.kind === 'broadcast' && msg.attempts < 3) {
      db.prepare(`UPDATE messages SET status = 'queued', send_after = ?, error = 'T-Mobile daily limit reached; retrying tomorrow',
        error_code = ?, provider_id = NULL, updated_at = datetime('now') WHERE id = ?`).run(nextWindowStart(getSettings(db), now), code, msg.id);
    } else {
      db.prepare(`UPDATE messages SET status = ?, error_code = ?, error = COALESCE(error, ?), updated_at = datetime('now') WHERE id = ?`)
        .run(status, code, code ? `Carrier error ${code}` : null, msg.id);
      applyProviderError(db, msg, code);
    }
  }
  return msg.id;
}

/** SendGrid event webhook (array of events). */
export function handleSendgridEvents(db, events) {
  let n = 0;
  for (const e of Array.isArray(events) ? events : []) {
    const msg = e.msg_id ? db.prepare('SELECT * FROM messages WHERE id = ? AND channel = ?').get(Number(e.msg_id), 'email') : null;
    const customerId = msg?.customer_id ?? db.prepare('SELECT id FROM customers WHERE email = ?').get(String(e.email ?? '').toLowerCase())?.id;
    const setStatus = (s, err) => msg && db.prepare(`UPDATE messages SET status = ?, error = COALESCE(?, error), updated_at = datetime('now') WHERE id = ?`).run(s, err, msg.id);
    switch (e.event) {
      case 'delivered': setStatus('delivered'); break;
      case 'bounce':
        setStatus('failed', `Bounced: ${e.reason ?? e.type ?? ''}`.trim());
        if (customerId && e.type !== 'blocked') db.prepare('UPDATE customers SET email_invalid = 1 WHERE id = ?').run(customerId);
        break;
      case 'dropped':
        setStatus('failed', `Dropped: ${e.reason ?? ''}`.trim());
        if (customerId && /bounce|invalid/i.test(e.reason ?? '')) db.prepare('UPDATE customers SET email_invalid = 1 WHERE id = ?').run(customerId);
        if (customerId && /unsubscribe|spam/i.test(e.reason ?? '')) optOut(db, customerId, 'email', `SendGrid: ${e.reason}`);
        break;
      case 'spamreport':
        if (customerId) optOut(db, customerId, 'email', 'Marked our email as spam');
        break;
      case 'unsubscribe':
      case 'group_unsubscribe':
        if (customerId) optOut(db, customerId, 'email', 'Unsubscribed via SendGrid');
        break;
      default: continue;
    }
    n++;
  }
  return n;
}

export function campaignStats(db, limit = 100) {
  const camps = db.prepare('SELECT * FROM campaigns ORDER BY id DESC LIMIT ?').all(limit);
  const stat = db.prepare('SELECT status, COUNT(*) n FROM messages WHERE campaign_id = ? GROUP BY status');
  const reasons = db.prepare("SELECT skip_reason, COUNT(*) n FROM messages WHERE campaign_id = ? AND status = 'skipped' GROUP BY skip_reason");
  return camps.map((c) => ({
    ...c,
    counts: Object.fromEntries(stat.all(c.id).map((r) => [r.status, r.n])),
    skip_reasons: Object.fromEntries(reasons.all(c.id).map((r) => [r.skip_reason, r.n])),
  }));
}
