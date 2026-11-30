// Habit detection: "what does this customer order when the weather is like today?"
import { getTodayForecast, localDate } from './weather.js';
import { getSettings, setSetting } from './db.js';
import { runCampaign, providerConfig } from './messaging.js';

/**
 * Customers whose order history matches a weather condition.
 * For each customer returns their most-ordered item on days with that condition,
 * provided they ordered it at least `minMatches` times.
 */
export function findHabitMatches(db, condition, { minMatches = 1, channel = 'sms', cooldownDays = 0, excludeVisitedOn = null } = {}) {
  const rows = db.prepare(`
    SELECT o.customer_id, oi.item, COUNT(*) AS times, MAX(o.date) AS last_date
    FROM orders o
    JOIN order_items oi ON oi.order_id = o.id
    JOIN weather_days w ON w.date = o.date
    WHERE w.condition = ?
    GROUP BY o.customer_id, oi.item COLLATE NOCASE
    HAVING times >= ?
    ORDER BY o.customer_id, times DESC, last_date DESC
  `).all(condition, minMatches);

  const best = new Map();
  for (const r of rows) if (!best.has(r.customer_id)) best.set(r.customer_id, r);

  const getC = db.prepare('SELECT * FROM customers WHERE id = ?');
  const recentAuto = db.prepare(`SELECT 1 FROM messages WHERE customer_id = ? AND rule_id IS NOT NULL
    AND status IN ('sent','dry_run') AND created_at >= datetime('now', ?) LIMIT 1`);
  const visited = db.prepare('SELECT 1 FROM orders WHERE customer_id = ? AND date = ? LIMIT 1');

  const out = [];
  for (const r of best.values()) {
    const c = getC.get(r.customer_id);
    if (!c) continue;
    const reachable =
      (channel !== 'email' && c.sms_opt_in && c.phone) || (channel !== 'sms' && c.email_opt_in && c.email);
    if (!reachable) continue;
    if (cooldownDays > 0 && recentAuto.get(c.id, `-${cooldownDays} days`)) continue;
    if (excludeVisitedOn && visited.get(c.id, excludeVisitedOn)) continue;
    out.push({ customer_id: c.id, first_name: c.first_name, last_name: c.last_name, item: r.item, times: r.times, last_date: r.last_date });
  }
  return out;
}

/** Habit summary per customer, for the customer detail view. */
export function customerHabits(db, customerId) {
  return db.prepare(`
    SELECT w.condition, oi.item, COUNT(*) AS times
    FROM orders o JOIN order_items oi ON oi.order_id = o.id JOIN weather_days w ON w.date = o.date
    WHERE o.customer_id = ?
    GROUP BY w.condition, oi.item COLLATE NOCASE
    ORDER BY w.condition, times DESC
  `).all(customerId);
}

/**
 * The daily automation: check today's weather and message customers whose habits match.
 * Each customer gets at most one automated message per run (first matching rule wins)
 * and none if they got one within the cooldown window.
 */
export async function runAutomations(db, { force = false, forecast = null, fetchImpl = fetch, cfg = providerConfig(), wait = false } = {}) {
  const settings = getSettings(db);
  const today = localDate();
  if (!force && settings.last_auto_run === today) return { skipped: 'already ran today' };

  const weather = forecast ?? (await getTodayForecast(settings, fetchImpl));
  setSetting(db, 'last_auto_run', today);
  setSetting(db, 'last_auto_weather', JSON.stringify(weather));

  const rules = db.prepare('SELECT * FROM rules WHERE enabled = 1 AND condition = ? ORDER BY id').all(weather.condition);
  const already = new Set();
  const campaigns = [];
  for (const rule of rules) {
    const matches = findHabitMatches(db, rule.condition, {
      minMatches: rule.min_matches,
      channel: rule.channel,
      cooldownDays: Number(settings.cooldown_days || 0),
    }).filter((m) => !already.has(m.customer_id));
    matches.forEach((m) => already.add(m.customer_id));
    if (matches.length === 0) continue;
    const id = await runCampaign(db, {
      name: `${rule.name} - ${today}`,
      kind: 'automation',
      channel: rule.channel,
      recipients: matches.map((m) => ({ customer_id: m.customer_id, item: m.item, rule_id: rule.id })),
      content: rule,
      settings,
      cfg,
      fetchImpl,
      wait,
    });
    campaigns.push({ rule: rule.name, campaign_id: id, recipients: matches.length });
  }
  return { weather, campaigns };
}

/** Checks once a minute; runs automations at the configured send time. */
export function startScheduler(db) {
  const tick = async () => {
    try {
      const s = getSettings(db);
      if (s.automations_enabled !== '1') return;
      const now = new Date();
      const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      // Never start after 8 PM (texting quiet hours), even if the server was down at send time.
      if (hhmm >= s.send_time && hhmm < '20:00' && s.last_auto_run !== localDate(now)) {
        const result = await runAutomations(db);
        console.log('Daily automations ran:', JSON.stringify(result));
      }
    } catch (e) {
      console.error('Scheduler error:', e.message);
    }
  };
  const timer = setInterval(tick, 60_000);
  tick();
  return () => clearInterval(timer);
}
