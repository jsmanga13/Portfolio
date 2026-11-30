// Did the messages work? Compares customers who were messaged with a randomly held-back control group
// from the same campaign: visit rate, spend, offer-code redemptions, and whether the difference is
// bigger than chance. Everything is "intention to treat": a messaged customer counts even if delivery failed.
import { getSettings } from './db.js';

// Normal CDF via the Abramowitz-Stegun erf approximation (error < 1.5e-7).
function normalCdf(z) {
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(z * z) / 2);
  return z >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/** Two-sided p-value for a difference between two proportions (x1/n1 vs x2/n2). */
export function twoProportionP(x1, n1, x2, n2) {
  if (n1 < 1 || n2 < 1) return null;
  const p = (x1 + x2) / (n1 + n2);
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
  if (se === 0) return x1 / n1 === x2 / n2 ? 1 : 0;
  return 2 * (1 - normalCdf(Math.abs(x1 / n1 - x2 / n2) / se));
}

export function smsSegments(body) {
  const gsm = /^[\x20-\x7E\n\r£¥èéùìòÇØøÅå€]*$/.test(body);
  const len = [...body].length;
  if (gsm) return len <= 160 ? 1 : Math.ceil(len / 153);
  return len <= 70 ? 1 : Math.ceil(len / 67);
}

const round = (v, d = 2) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);

function summarize(rows) {
  const n = rows.length;
  const visits = rows.filter((r) => r.visited).length;
  const spend = rows.reduce((a, r) => a + (r.spend || 0), 0);
  return {
    customers: n,
    visited: visits,
    visit_rate: n ? visits / n : null,
    spend: round(spend),
    spend_per_customer: n ? spend / n : null,
    redeemed: rows.filter((r) => r.redeemed).length,
    bought_item: rows.filter((r) => r.bought_item).length,
  };
}

/** Compare a messaged group with its control group. Works for one campaign or many pooled. */
function compare(treated, held, cost) {
  const t = summarize(treated), h = summarize(held);
  const out = { messaged: t, held_back: h, cost: round(cost) };
  const tidy = () => {
    for (const g of [t, h]) { g.visit_rate = round(g.visit_rate, 4); g.spend_per_customer = round(g.spend_per_customer); }
    return out;
  };
  if (!h.customers || !t.customers) {
    out.verdict = !h.customers && !t.customers ? 'none' : h.customers ? 'no_messaged' : 'no_control';
    return tidy();
  }
  out.lift_points = (t.visit_rate - h.visit_rate) * 100;               // percentage points
  out.lift_relative = h.visit_rate > 0 ? t.visit_rate / h.visit_rate - 1 : null;
  out.extra_visits = (t.visit_rate - h.visit_rate) * t.customers;
  out.extra_revenue = round((t.spend_per_customer - h.spend_per_customer) * t.customers);
  out.revenue_per_dollar = cost > 0 && out.extra_revenue != null ? round(out.extra_revenue / cost) : null;
  out.p_value = twoProportionP(t.visited, t.customers, h.visited, h.customers);
  if (h.customers < 30) out.verdict = 'too_early';
  else if (out.p_value < 0.05) out.verdict = out.lift_points > 0 ? 'working' : 'hurting';
  else if (out.p_value < 0.2) out.verdict = out.lift_points > 0 ? 'leaning_positive' : 'leaning_negative';
  else out.verdict = 'no_clear_difference';
  out.lift_points = round(out.lift_points, 1);
  out.lift_relative = round(out.lift_relative, 3);
  out.extra_visits = round(out.extra_visits, 1);
  out.p_value = round(out.p_value, 4);
  return tidy();
}

/** Per-customer outcomes for one campaign: group, visited in window, spend, code redeemed, bought the suggested item. */
function campaignRows(db, c) {
  return db.prepare(`
    WITH g AS (
      SELECT customer_id,
        CASE WHEN MAX(status = 'holdout') = 1 THEN 'held' ELSE 'messaged' END AS grp,
        MAX(item) AS item
      FROM messages WHERE campaign_id = ? AND customer_id IS NOT NULL AND status NOT IN ('skipped')
      GROUP BY customer_id
    ),
    w AS (SELECT ? AS start, date(?, ?) AS stop)
    SELECT g.customer_id, g.grp,
      EXISTS (SELECT 1 FROM orders o, w WHERE o.customer_id = g.customer_id AND o.date >= w.start AND o.date < w.stop) AS visited,
      (SELECT COALESCE(SUM(o.amount), 0) FROM orders o, w WHERE o.customer_id = g.customer_id AND o.date >= w.start AND o.date < w.stop) AS spend,
      EXISTS (SELECT 1 FROM orders o, w WHERE o.customer_id = g.customer_id AND o.date >= w.start AND o.date < w.stop
              AND ? IS NOT NULL AND o.promo_code = ?) AS redeemed,
      EXISTS (SELECT 1 FROM orders o JOIN order_items oi ON oi.order_id = o.id, w WHERE o.customer_id = g.customer_id
              AND o.date >= w.start AND o.date < w.stop AND g.item IS NOT NULL AND LOWER(oi.item) = LOWER(g.item)) AS bought_item
    FROM g
  `).all(c.id, c.local_date, c.local_date, `+${c.window_days || 1} days`, c.offer_code, c.offer_code);
}

function campaignCost(db, c, settings) {
  const msgs = db.prepare(`SELECT channel, body FROM messages WHERE campaign_id = ?
    AND status IN ('sent','delivered','undelivered','dry_run','unknown','sending')`).all(c.id);
  const sms = Number(settings.sms_cost || 0), email = Number(settings.email_cost || 0);
  return msgs.reduce((a, m) => a + (m.channel === 'sms' ? smsSegments(m.body) * sms : email), 0);
}

/**
 * Results for campaigns started in the last `days` days (test runs excluded), each on its own and pooled:
 * all reminders, each reminder rule, and all blasts.
 */
export function results(db, { days = 90, settings = getSettings(db) } = {}) {
  const lastOrder = db.prepare('SELECT MAX(date) d FROM orders').get().d;
  const hasAmounts = Boolean(db.prepare('SELECT 1 FROM orders WHERE amount IS NOT NULL LIMIT 1').get());
  const camps = db.prepare(`SELECT c.*, r.name AS rule_name FROM campaigns c LEFT JOIN rules r ON r.id = c.rule_id
    WHERE c.kind != 'test' AND c.local_date IS NOT NULL AND c.local_date >= date('now', 'localtime', ?)
    ORDER BY c.id DESC`).all(`-${Math.max(1, Number(days))} days`);

  const pools = { reminders: { t: [], h: [], cost: 0 }, blasts: { t: [], h: [], cost: 0 } };
  const byRule = new Map();
  const campaigns = [];
  for (const c of camps) {
    const windowEnd = db.prepare('SELECT date(?, ?) d').get(c.local_date, `+${(c.window_days || 1) - 1} days`).d;
    const complete = Boolean(lastOrder && lastOrder >= windowEnd);
    const rows = campaignRows(db, c);
    const t = rows.filter((r) => r.grp === 'messaged'), h = rows.filter((r) => r.grp === 'held');
    const cost = campaignCost(db, c, settings);
    const res = compare(t, h, cost);
    if (!complete) res.verdict = 'waiting_for_orders';
    campaigns.push({ id: c.id, name: c.name, kind: c.kind, rule_name: c.rule_name, date: c.local_date, window_end: windowEnd,
      offer_code: c.offer_code, holdout_pct: c.holdout_pct, complete, ...res });
    if (!complete) continue; // only pool campaigns whose order data is in
    const pool = c.kind === 'broadcast' ? pools.blasts : pools.reminders;
    pool.t.push(...t); pool.h.push(...h); pool.cost += cost;
    if (c.rule_id) {
      if (!byRule.has(c.rule_id)) byRule.set(c.rule_id, { rule_id: c.rule_id, name: c.rule_name, campaigns: 0, t: [], h: [], cost: 0 });
      const b = byRule.get(c.rule_id);
      b.campaigns++; b.t.push(...t); b.h.push(...h); b.cost += cost;
    }
  }
  return {
    days: Number(days),
    last_order_date: lastOrder,
    has_amounts: hasAmounts,
    reminders: compare(pools.reminders.t, pools.reminders.h, pools.reminders.cost),
    blasts: compare(pools.blasts.t, pools.blasts.h, pools.blasts.cost),
    by_rule: [...byRule.values()].map((b) => ({ rule_id: b.rule_id, name: b.name, campaigns: b.campaigns, ...compare(b.t, b.h, b.cost) })),
    campaigns,
  };
}
