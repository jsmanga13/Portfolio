// Running on its own: nightly upkeep, an alert when order data stops arriving, and a weekly summary email.
import { getSettings, setSetting } from './db.js';
import { ensureWeather, localDate } from './weather.js';
import { results } from './results.js';
import { sendAlert, providerConfig, smsLive, emailLive } from './messaging.js';

const money = (v) => (v == null ? '-' : `$${Number(v).toFixed(2)}`);
const pct = (v) => (v == null ? '-' : `${(v * 100).toFixed(1)}%`);

/** Plain-text weekly report for the owner. */
export function weeklySummary(db, cfg = providerConfig()) {
  const s = getSettings(db);
  const one = (sql, ...a) => db.prepare(sql).get(...a).n;
  const week = "created_at >= datetime('now', '-7 days')";
  const sent = one(`SELECT COUNT(*) n FROM messages WHERE ${week} AND status IN ('sent','delivered','undelivered','dry_run')`);
  const delivered = one(`SELECT COUNT(*) n FROM messages WHERE ${week} AND status = 'delivered'`);
  const failed = one(`SELECT COUNT(*) n FROM messages WHERE ${week} AND status IN ('failed','undelivered')`);
  const optOuts = one(`SELECT COUNT(*) n FROM consent_log WHERE ${week} AND action = 'opt_out'`);
  const optIns = one(`SELECT COUNT(*) n FROM consent_log WHERE ${week} AND action = 'opt_in'`);
  const inbox = one('SELECT COUNT(*) n FROM inbound_messages WHERE handled = 0');
  const newOrders = one("SELECT COUNT(*) n FROM orders WHERE date >= date('now', 'localtime', '-7 days')");
  const lastOrder = db.prepare('SELECT MAX(date) d FROM orders').get().d;
  const failedImports = db.prepare(`SELECT filename, summary FROM imports WHERE ${week} AND ok = 0 ORDER BY id DESC LIMIT 5`).all();
  const reminderDays = db.prepare(`SELECT COUNT(*) n FROM campaigns WHERE kind = 'automation' AND ${week}`).get().n;
  const r = results(db, { days: 90 });
  const rem = r.reminders;

  const verdicts = {
    working: 'WORKING - reminders clearly bring in extra visits.',
    leaning_positive: 'Looks positive, not certain yet.',
    no_clear_difference: 'No clear difference yet.',
    leaning_negative: 'Looks negative - consider changing the messages.',
    hurting: 'Messaged customers visit LESS than held-back ones - review the reminders.',
    too_early: 'Too early to tell - keep going.',
    no_control: 'Nothing held back, so results cannot be measured.',
    none: 'No finished reminder days yet.',
  };
  const needs = [];
  if (s.automations_enabled !== '1') needs.push('Automatic weather reminders are OFF (Settings).');
  if (!smsLive(cfg)) needs.push('Texting is in dry-run mode (no Twilio keys).');
  if (inbox) needs.push(`${inbox} text repl${inbox === 1 ? 'y' : 'ies'} waiting in the Inbox.`);
  if (!lastOrder || lastOrder < localDate(new Date(Date.now() - 3 * 864e5))) needs.push(`No new orders since ${lastOrder ?? 'ever'} - check the automatic order import.`);
  for (const f of failedImports) needs.push(`Import failed (${f.filename ?? 'upload'}): ${f.summary}`);

  return [
    `Weekly summary - ${s.restaurant_name}`,
    '',
    needs.length ? 'NEEDS ATTENTION\n' + needs.map((n) => `- ${n}`).join('\n') + '\n' : 'Nothing needs your attention.\n',
    'LAST 7 DAYS',
    `- Weather reminder days: ${reminderDays}`,
    `- Messages sent: ${sent} (${delivered} confirmed delivered, ${failed} failed)`,
    `- Opt-ins: ${optIns}, opt-outs: ${optOuts}`,
    `- Orders imported: ${newOrders} (latest order date: ${lastOrder ?? 'none'})`,
    '',
    'ARE REMINDERS WORKING? (last 90 days)',
    `- ${verdicts[rem.verdict] ?? rem.verdict}`,
    `- Visit rate: ${pct(rem.messaged.visit_rate)} messaged vs ${pct(rem.held_back.visit_rate)} held back (${rem.messaged.customers} vs ${rem.held_back.customers} customers)`,
    rem.extra_visits != null ? `- Extra visits: ${rem.extra_visits}${r.has_amounts ? `, extra revenue ${money(rem.extra_revenue)} for ${money(rem.cost)} in message costs` : ''}` : null,
    '',
    `Open the dashboard: ${cfg.publicUrl}`,
  ].filter((l) => l !== null).join('\n');
}

/**
 * Called every minute by the scheduler; each job runs at most once per day/week.
 *  - nightly: look up weather for any orders still missing it
 *  - daily: email once if order data has gone stale (reminders and results depend on it)
 *  - Monday at the send time: weekly summary email
 */
export async function runOps(db, { cfg = providerConfig(), fetchImpl = fetch, now = new Date() } = {}) {
  const s = getSettings(db);
  const today = localDate(now);
  const done = [];

  if (s.last_maintenance !== today) {
    setSetting(db, 'last_maintenance', today);
    const dates = db.prepare('SELECT DISTINCT date FROM orders WHERE weather IS NULL').all().map((r) => r.date);
    if (dates.length) {
      try { await ensureWeather(db, s, dates, fetchImpl); done.push('weather_backfill'); } catch (e) { console.error('Weather backfill failed:', e.message); }
    }
    const lastOrder = db.prepare('SELECT MAX(date) d FROM orders').get().d;
    const staleCutoff = localDate(new Date(now.getTime() - 3 * 864e5));
    if (lastOrder && lastOrder < staleCutoff && s.stale_alert_for !== lastOrder) {
      setSetting(db, 'stale_alert_for', lastOrder);
      await sendAlert(cfg, s, 'No new orders are coming in',
        `The last order the messenger received is from ${lastOrder}.\n\nWeather reminders and results depend on fresh order data. Check that the daily sales export from your POS is still being sent to the messenger (upload address or inbox folder), then look at the Import tab for errors.\n\n${cfg.publicUrl}`, fetchImpl);
      done.push('stale_alert');
    }
  }

  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  if (now.getDay() === 1 && hhmm >= (s.send_time || '09:00') && s.last_weekly_summary !== today) {
    setSetting(db, 'last_weekly_summary', today);
    await sendAlert(cfg, s, 'Weekly summary', weeklySummary(db, cfg), fetchImpl);
    done.push('weekly_summary');
  }
  return done;
}

/** Settings given at install time (setup.sh -> .env), applied once on first start. */
export function applyInitialSettings(db, env = process.env) {
  if (getSettings(db).initialized === '1') return false;
  const map = {
    RESTAURANT_NAME: 'restaurant_name', BUSINESS_ADDRESS: 'business_address', LATITUDE: 'latitude', LONGITUDE: 'longitude',
    OPEN_HOUR: 'business_open_hour', CLOSE_HOUR: 'business_close_hour', SEND_WINDOW_START: 'send_window_start',
    SEND_WINDOW_END: 'send_window_end', AUTOMATIONS_ENABLED: 'automations_enabled',
  };
  for (const [envKey, key] of Object.entries(map)) {
    if (env[envKey] != null && String(env[envKey]).trim() !== '') setSetting(db, key, String(env[envKey]).trim());
  }
  setSetting(db, 'initialized', '1');
  return true;
}
