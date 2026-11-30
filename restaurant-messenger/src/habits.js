// Habit detection: "what does this customer order when the weather is like today?"
import { existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getTodayForecast, localDate } from './weather.js';
import { getSettings, setSetting } from './db.js';
import { providerConfig, sendAlert } from './messaging.js';
import { runOps } from './ops.js';
import { enqueueCampaign, COUNTS_AS_CONTACT, localToSql, hhmm } from './queue.js';

/** Build a matcher for add-ons / non-items ("Oat milk", "Extra shot", "Bag") from the settings list. */
export function ignoredMatcher(list) {
  const words = String(list ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (words.length === 0) return () => false;
  const re = new RegExp(`(^|[^a-z])(${words.join('|')})($|[^a-z])`, 'i');
  return (item) => re.test(item);
}

/**
 * Score every customer's items for one weather condition.
 *  - times:  orders of the item in that weather (within max_age_days)
 *  - lift:   how much more often they pick it in that weather than in general (1.0 = same as usual)
 *  - score:  times weighted by recency (half-life in settings), used to pick the best item
 * Returns [{ customer_id, item, times, visits_in_weather, lift, last_date }] best item per customer.
 */
export function scoreHabits(db, condition, { minMatches = 3, minLift = 1, maxAgeDays = 365, settings = getSettings(db), today = localDate() } = {}) {
  const ignored = ignoredMatcher(settings.ignored_items);
  const halfLife = Math.max(1, Number(settings.half_life_days || 180));
  const rows = db.prepare(`
    SELECT o.id AS order_id, o.customer_id, o.date, o.weather, oi.item
    FROM orders o JOIN order_items oi ON oi.order_id = o.id
    WHERE o.weather IS NOT NULL AND o.date >= date(?, ?)
  `).all(today, `-${Math.max(1, Number(maxAgeDays))} days`);

  const todayMs = Date.parse(today + 'T12:00:00Z');
  const per = new Map(); // customer -> { visits:Set, visitsCond:Set, items: Map }
  for (const r of rows) {
    let c = per.get(r.customer_id);
    if (!c) per.set(r.customer_id, (c = { visits: new Set(), visitsCond: new Set(), items: new Map() }));
    c.visits.add(r.order_id);
    if (r.weather === condition) c.visitsCond.add(r.order_id);
    if (ignored(r.item)) continue;
    const key = r.item.trim().toLowerCase();
    let it = c.items.get(key);
    if (!it) c.items.set(key, (it = { names: new Map(), orders: new Set(), ordersCond: new Set(), score: 0, last: '' }));
    it.names.set(r.item.trim(), (it.names.get(r.item.trim()) ?? 0) + 1);
    it.orders.add(r.order_id);
    if (r.weather === condition && !it.ordersCond.has(r.order_id)) {
      it.ordersCond.add(r.order_id);
      const ageDays = Math.max(0, (todayMs - Date.parse(r.date + 'T12:00:00Z')) / 864e5);
      it.score += Math.pow(0.5, ageDays / halfLife);
      if (r.date > it.last) it.last = r.date;
    }
  }

  const out = [];
  for (const [customerId, c] of per) {
    if (c.visitsCond.size === 0) continue;
    let best = null;
    for (const it of c.items.values()) {
      const times = it.ordersCond.size;
      if (times < minMatches) continue;
      const lift = (times / c.visitsCond.size) / (it.orders.size / c.visits.size);
      if (lift + 1e-9 < minLift) continue;
      if (!best || it.score > best.score) best = { ...it, times, lift };
    }
    if (!best) continue;
    const name = [...best.names.entries()].sort((a, b) => b[1] - a[1])[0][0]; // most common spelling
    out.push({ customer_id: customerId, item: name, times: best.times, visits_in_weather: c.visitsCond.size,
      lift: Math.round(best.lift * 100) / 100, last_date: best.last });
  }
  return out;
}

/** Customers to remind for a rule: habit match + reachable on the channel + outside the reminder cooldown. */
export function findHabitMatches(db, rule, settings = getSettings(db)) {
  const matches = scoreHabits(db, rule.condition, {
    minMatches: rule.min_matches ?? 3, minLift: rule.min_lift ?? 1, maxAgeDays: rule.max_age_days ?? 365, settings,
  });
  const cooldown = Number(settings.cooldown_days || 0);
  const getC = db.prepare('SELECT * FROM customers WHERE id = ?');
  const recentReminder = db.prepare(`SELECT 1 FROM messages WHERE customer_id = ? AND rule_id IS NOT NULL
    AND (${COUNTS_AS_CONTACT} OR status = 'holdout') AND created_at >= datetime('now', ?) LIMIT 1`);
  const out = [];
  for (const m of matches) {
    const c = getC.get(m.customer_id);
    if (!c) continue;
    const sms = c.sms_opt_in && c.phone && !c.phone_invalid;
    const email = c.email_opt_in && c.email && !c.email_invalid;
    if (!((rule.channel !== 'email' && sms) || (rule.channel !== 'sms' && email))) continue;
    if (cooldown > 0 && recentReminder.get(c.id, `-${cooldown} days`)) continue;
    out.push({ ...m, first_name: c.first_name, last_name: c.last_name });
  }
  return out.sort((a, b) => b.times - a.times);
}

/**
 * The daily automation: check today's business-hours forecast and queue reminders for customers whose habits match.
 * Each customer gets at most one reminder per run (first matching rule wins). Reminders expire at the end of
 * today's send window, so a "rainy today" text is never delivered tomorrow.
 */
export async function runAutomations(db, { force = false, forecast = null, fetchImpl = fetch, test = false } = {}) {
  const settings = getSettings(db);
  const today = localDate();
  if (!force && settings.last_auto_run === today) return { skipped: 'already ran today' };

  const weather = forecast ?? (await getTodayForecast(settings, fetchImpl));
  if (!test) setSetting(db, 'last_auto_run', today);

  const rules = db.prepare('SELECT * FROM rules WHERE enabled = 1 AND condition = ? ORDER BY id').all(weather.condition);
  const already = new Set();
  const campaigns = [];
  for (const rule of rules) {
    const matches = findHabitMatches(db, rule, settings).filter((m) => !already.has(m.customer_id));
    matches.forEach((m) => already.add(m.customer_id));
    if (matches.length === 0) continue;
    const res = enqueueCampaign(db, {
      name: `${test ? 'TEST: ' : ''}${rule.name} - ${today}`,
      kind: test ? 'test' : 'automation',
      channel: rule.channel,
      rule_id: rule.id,
      dedupe_key: test ? null : `rule:${rule.id}:${today}`,
      recipients: matches.map((m) => ({ customer_id: m.customer_id, item: m.item })),
      content: rule,
      settings,
      holdout_pct: Number(settings.holdout_pct || 0),
      offer_code: rule.offer_code || null,
      expires_at: localToSql(today, settings.send_window_end || '20:00'),
    });
    if (res.duplicate) continue;
    campaigns.push({ rule: rule.name, campaign_id: res.campaign_id, queued: res.queued, holdout: res.holdout, skipped: res.skipped });
  }
  const result = { weather, campaigns };
  if (!test) setSetting(db, 'last_auto_status', JSON.stringify({ at: new Date().toISOString(), ok: true, ...result }));
  return result;
}

/** Daily SQLite backup (keeps the last 14). */
export function backupDb(db, today = localDate()) {
  if (!db.path || db.path === ':memory:') return null;
  const dir = join(dirname(db.path), 'backups');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `messenger-${today}.db`);
  if (existsSync(file)) unlinkSync(file);
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`); // consistent snapshot even while the app is writing
  const old = readdirSync(dir).filter((f) => /^messenger-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort().slice(0, -14);
  for (const f of old) unlinkSync(join(dir, f));
  return file;
}

/** Checks once a minute: daily backup, and reminders at the configured send time (inside the send window). */
export function startScheduler(db, { cfg = providerConfig(), fetchImpl = fetch } = {}) {
  let failuresToday = 0, failDay = '';
  const tick = async () => {
    const s = getSettings(db);
    const now = new Date();
    const today = localDate(now);
    try {
      if (s.last_backup !== today && backupDb(db, today)) setSetting(db, 'last_backup', today);
    } catch (e) { console.error('Backup failed:', e.message); }
    try { await runOps(db, { cfg, fetchImpl, now }); } catch (e) { console.error('Upkeep failed:', e.message); }

    if (s.automations_enabled !== '1') return;
    const t = hhmm(now);
    if (t < s.send_time || t >= (s.send_window_end || '20:00') || s.last_auto_run === today) return;
    try {
      const result = await runAutomations(db, { fetchImpl });
      console.log('Daily reminders queued:', JSON.stringify(result));
    } catch (e) {
      console.error('Daily reminders failed:', e.message);
      setSetting(db, 'last_auto_status', JSON.stringify({ at: now.toISOString(), ok: false, error: e.message }));
      if (failDay !== today) { failDay = today; failuresToday = 0; }
      failuresToday++;
      // Alert once after a few failed attempts (e.g. weather service down), not every minute.
      if (failuresToday === 5) await sendAlert(cfg, s, 'Daily weather reminders failed', `Today's reminders could not run.\n\nError: ${e.message}\n\nThe app keeps retrying until the send window closes.`, fetchImpl);
    }
  };
  const timer = setInterval(tick, 60_000);
  tick();
  return () => clearInterval(timer);
}

/** Habit summary per customer, for the customer detail view. */
export function customerHabits(db, customerId) {
  const ignored = ignoredMatcher(getSettings(db).ignored_items);
  return db.prepare(`
    SELECT o.weather AS condition, oi.item, COUNT(*) AS times
    FROM orders o JOIN order_items oi ON oi.order_id = o.id
    WHERE o.customer_id = ? AND o.weather IS NOT NULL
    GROUP BY o.weather, LOWER(oi.item)
    ORDER BY o.weather, times DESC
  `).all(customerId).filter((h) => !ignored(h.item));
}
