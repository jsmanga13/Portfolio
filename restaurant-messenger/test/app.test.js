import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { openDb, getSettings, setSetting } from '../src/db.js';
import { normalizePhone, importCustomers, importOrders, orderLocalTime, optOut } from '../src/customers.js';
import { classifyDayHours, classifyOrderHour, ensureWeather, localDate } from '../src/weather.js';
import { scoreHabits, findHabitMatches, runAutomations, ignoredMatcher } from '../src/habits.js';
import { render, withSmsFooter } from '../src/messaging.js';
import { enqueueCampaign, processQueue, recoverInterrupted, handleTwilioStatus, handleSendgridEvents, inSendWindow } from '../src/queue.js';
import { classifyInbound } from '../src/inbound.js';
import { createApp, twilioSignature } from '../src/server.js';
import { results, twoProportionP, smsSegments } from '../src/results.js';
import { parseAmount } from '../src/customers.js';

const S = { hot_threshold: 85, cold_threshold: 45, business_open_hour: 7, business_close_hour: 19 };
const daysAgo = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return localDate(d); };
const hours = (fn) => Array.from({ length: 24 }, (_, hour) => ({ hour, weather_code: 1, temp: 60, precip: 0, ...fn(hour) }));

// ---- Fake weather: per-date hourly patterns ----
const PATTERNS = {
  rainyMorning: (h) => (h >= 7 && h <= 11 ? { weather_code: 61, precip: 1.2, temp: 52 } : { temp: 55 }),
  rainyAllDay: () => ({ weather_code: 63, precip: 2, temp: 50 }),
  overnightRain: (h) => (h < 5 ? { weather_code: 61, precip: 3 } : { temp: 62 }),
  dry: () => ({ temp: 65 }),
  hot: (h) => ({ temp: h >= 11 && h <= 16 ? 93 : 78 }),
};
const WEATHER = new Map();
function setWeather(date, pattern) { WEATHER.set(date, hours(PATTERNS[pattern])); }

function fakeFetch(calls = []) {
  return async (url, opts) => {
    calls.push({ url: String(url), opts });
    const u = new URL(url);
    if (u.hostname.includes('open-meteo')) {
      const start = u.searchParams.get('start_date') ?? daysAgo(8);
      const end = u.searchParams.get('end_date') ?? localDate();
      const time = [], weather_code = [], temperature_2m = [], precipitation = [];
      for (const [date, hs] of [...WEATHER].sort()) {
        if (date < start || date > end) continue;
        for (const h of hs) {
          time.push(`${date}T${String(h.hour).padStart(2, '0')}:00`);
          weather_code.push(h.weather_code); temperature_2m.push(h.temp); precipitation.push(h.precip);
        }
      }
      return new Response(JSON.stringify({ hourly: { time, weather_code, temperature_2m, precipitation } }));
    }
    if (u.hostname === 'api.twilio.com') {
      const to = new URLSearchParams(opts.body).get('To');
      if (to === '+15559990000') return new Response(JSON.stringify({ code: 21610, message: 'Attempt to send to unsubscribed recipient' }), { status: 400 });
      return new Response(JSON.stringify({ sid: 'SM' + calls.length }), { status: 201 });
    }
    if (u.hostname === 'api.sendgrid.com') return new Response('', { status: 202, headers: { 'x-message-id': 'sg' + calls.length } });
    throw new Error('unexpected fetch ' + url);
  };
}

const LIVE = { twilioSid: 'AC1', twilioToken: 'tok', twilioFrom: '+15550000000', sendgridKey: 'k', emailFrom: 'a@b.co', publicUrl: 'https://x.test' };
const NOON = () => { const d = new Date(); d.setHours(12, 0, 0, 0); return d; };

// Ana: cappuccino on 3 rainy mornings, iced latte on dry days -> rainy habit "Cappuccino".
// Ben: no consent. Cy: always orders Mocha in any weather (lift 1.0). Di: one rainy chai only.
async function seeded() {
  const db = openDb(':memory:');
  setSetting(db, 'sms_interval_ms', '0');
  setSetting(db, 'holdout_pct', '0'); // these tests check sending; holdout has its own tests
  importCustomers(db, [
    { name: 'Ana Ruiz', phone: '(555) 123-4567', email: 'ana@example.com', sms_opt_in: 'yes', sms_consent_source: 'Paper form', email_opt_in: 'yes', email_consent_source: 'Paper form' },
    { first_name: 'Ben', phone: '555-222-3333' },
    { first_name: 'Cy', phone: '5554445555', sms_opt_in: 'Y', sms_consent_source: 'Tablet sign-up' },
    { first_name: 'Di', phone: '5556667777', sms_opt_in: 'Y', sms_consent_source: 'Tablet sign-up' },
  ]);
  const R = [daysAgo(3), daysAgo(10), daysAgo(20)];
  const D = [daysAgo(4), daysAgo(11), daysAgo(21), daysAgo(30)];
  R.forEach((d) => setWeather(d, 'rainyMorning'));
  D.forEach((d) => setWeather(d, 'dry'));
  setWeather(daysAgo(5), 'overnightRain');
  const orders = [];
  let id = 0;
  const add = (phone, date, time, items) => orders.push({ external_id: String(++id), ordered_at: `${date} ${time}`, phone, items });
  R.forEach((d) => add('5551234567', d, '08:15', ['Cappuccino', 'Oat milk']));
  D.forEach((d) => add('5551234567', d, '08:15', ['Iced Latte']));
  add('5551234567', daysAgo(5), '09:00', ['Iced Latte']); // overnight rain -> not a rainy order
  R.forEach((d) => add('5552223333', d, '08:00', ['Mocha']));
  [...R, ...D].forEach((d) => add('5554445555', d, '10:00', ['Mocha']));
  add('5556667777', R[0], '09:30', ['Chai']);
  const r = importOrders(db, orders);
  assert.equal(r.skipped, 0);
  await ensureWeather(db, getSettings(db), r.dates, fakeFetch());
  return db;
}

test('phone normalization', () => {
  assert.equal(normalizePhone('(555) 123-4567'), '+15551234567');
  assert.equal(normalizePhone('1-555-123-4567'), '+15551234567');
  assert.equal(normalizePhone('+44 20 7946 0958'), '+442079460958');
  assert.equal(normalizePhone('12345'), null);
});

test('order time parsing keeps the hour, or null when there is no time', () => {
  assert.deepEqual(orderLocalTime('2025-03-03 08:10'), { date: '2025-03-03', hour: 8 });
  assert.deepEqual(orderLocalTime('2025-03-03'), { date: '2025-03-03', hour: null });
  assert.deepEqual(orderLocalTime('3/4/2025 2:22 PM'), { date: '2025-03-04', hour: 14 });
  assert.equal(orderLocalTime('3/4/2025').hour, null);
  assert.equal(orderLocalTime('nonsense'), null);
});

test('weather: overnight rain does not make a rainy day; orders use the weather at their hour', () => {
  assert.equal(classifyDayHours(hours(PATTERNS.overnightRain), S).condition, 'nice');
  assert.equal(classifyDayHours(hours(PATTERNS.rainyMorning), S).condition, 'rainy');
  assert.equal(classifyDayHours(hours(PATTERNS.hot), S).condition, 'hot');
  assert.equal(classifyOrderHour(hours(PATTERNS.rainyMorning), 8, S), 'rainy');
  assert.equal(classifyOrderHour(hours(PATTERNS.rainyMorning), 15, S), 'nice'); // rain had stopped by 3pm
  assert.equal(classifyOrderHour(hours(PATTERNS.overnightRain), 9, S), 'nice');
});

test('habits: needs repeat orders, ignores add-ons, rejects items not linked to the weather', async () => {
  const db = await seeded();
  const rainy = scoreHabits(db, 'rainy', { minMatches: 3, minLift: 1 });
  const byName = (n) => rainy.find((m) => m.customer_id === db.prepare('SELECT id FROM customers WHERE first_name = ?').get(n).id);
  assert.equal(byName('Ana').item, 'Cappuccino'); // not "Oat milk"
  assert.ok(byName('Ana').lift > 1);
  assert.equal(byName('Cy').lift, 1); // orders Mocha in all weather
  assert.equal(byName('Di'), undefined); // only 1 rainy order
  assert.equal(scoreHabits(db, 'rainy', { minMatches: 3, minLift: 1.5 }).some((m) => m.item === 'Mocha'), false);
  assert.ok(ignoredMatcher('oat milk, bag')('Oat Milk'));
  assert.ok(!ignoredMatcher('bag')('Bagel'));
});

test('habit matches only include customers with consent', async () => {
  const db = await seeded();
  const rule = db.prepare("SELECT * FROM rules WHERE condition = 'rainy'").get();
  const names = findHabitMatches(db, rule).map((m) => m.first_name).sort();
  assert.deepEqual(names, ['Ana', 'Cy']); // Ben has no consent, Di has too few orders
});

test('consent: recorded with source, logged, and never re-granted by import after opt-out', async () => {
  const db = await seeded();
  const ana = db.prepare("SELECT * FROM customers WHERE first_name='Ana'").get();
  assert.equal(ana.sms_consent_source, 'Paper form');
  assert.ok(ana.sms_consent_at);
  optOut(db, ana.id, 'sms', 'test');
  importCustomers(db, [{ phone: '5551234567', sms_opt_in: 'yes', sms_consent_source: 'x' }]);
  assert.equal(db.prepare('SELECT sms_opt_in FROM customers WHERE id=?').get(ana.id).sms_opt_in, 0);
  const log = db.prepare('SELECT action FROM consent_log WHERE customer_id=? AND channel=? ORDER BY id').all(ana.id, 'sms').map((r) => r.action);
  assert.deepEqual(log, ['opt_in', 'opt_out']);
});

test('inbound text classification', () => {
  assert.equal(classifyInbound('STOP'), 'stop');
  assert.equal(classifyInbound(' stop. '), 'stop');
  assert.equal(classifyInbound('Please stop texting me'), 'opt_out_phrase');
  assert.equal(classifyInbound('wrong number'), 'opt_out_phrase');
  assert.equal(classifyInbound('remove me from this list'), 'opt_out_phrase');
  assert.equal(classifyInbound("Thanks! I'll stop by later"), 'other');
  assert.equal(classifyInbound('who is this?'), 'other');
  assert.equal(classifyInbound('HELP'), 'help');
  assert.equal(classifyInbound('start'), 'start');
});

test('templates and SMS footer', () => {
  assert.equal(render('Hi {first_name}, {item}!', { first_name: '', item: 'Mocha' }), 'Hi there, Mocha!');
  assert.equal(withSmsFooter('Hello'), 'Hello Reply STOP to opt out.');
  assert.equal(withSmsFooter('Text STOP to quit'), 'Text STOP to quit');
});

test('send window: nothing is sent outside sending hours', async () => {
  const db = await seeded();
  const s = getSettings(db);
  const late = new Date(); late.setHours(21, 30, 0, 0);
  assert.equal(inSendWindow(s, late), false);
  const r = enqueueCampaign(db, { name: 'b', kind: 'broadcast', channel: 'sms', recipients: [{ customer_id: 1 }], content: { sms_template: 'Hi' } });
  assert.equal(r.queued, 1);
  assert.equal(await processQueue(db, { cfg: LIVE, fetchImpl: fakeFetch(), now: () => late }), 0);
  assert.equal(db.prepare("SELECT status FROM messages").get().status, 'queued');
  assert.equal(await processQueue(db, { cfg: LIVE, fetchImpl: fakeFetch(), now: NOON }), 1);
  assert.equal(db.prepare("SELECT status FROM messages").get().status, 'sent');
});

test('frequency limit applies across blasts and reminders; skipped messages say why', async () => {
  const db = await seeded();
  const content = { sms_template: 'Hi' };
  enqueueCampaign(db, { name: 'a', kind: 'broadcast', channel: 'sms', recipients: [{ customer_id: 1 }, { customer_id: 2 }], content });
  const second = enqueueCampaign(db, { name: 'b', kind: 'broadcast', channel: 'sms', recipients: [{ customer_id: 1 }], content });
  assert.equal(second.queued, 0);
  assert.equal(second.skipped.frequency_limit_day, 1);
  const ben = db.prepare("SELECT skip_reason FROM messages WHERE customer_id = 2").get();
  assert.equal(ben.skip_reason, 'no_consent');
});

test('automation: queued once per day, expires at end of window, cooldown respected', async () => {
  const db = await seeded();
  const calls = [];
  const res = await runAutomations(db, { force: true, forecast: { condition: 'rainy' }, fetchImpl: fakeFetch(calls) });
  assert.equal(res.campaigns[0].queued, 2);
  const again = await runAutomations(db, { force: true, forecast: { condition: 'rainy' }, fetchImpl: fakeFetch(calls) });
  assert.equal(again.campaigns.length, 0, 'same rule, same day -> not queued twice');
  await processQueue(db, { cfg: LIVE, fetchImpl: fakeFetch(calls), now: NOON });
  const msgs = db.prepare("SELECT * FROM messages WHERE status = 'sent'").all();
  assert.equal(msgs.length, 2);
  assert.match(msgs.find((m) => m.to_addr === '+15551234567').body, /Cappuccino/);
  assert.ok(msgs.every((m) => m.expires_at));

  const rule = db.prepare("SELECT * FROM rules WHERE condition = 'rainy'").get();
  assert.equal(findHabitMatches(db, rule).length, 0, 'within cooldown');
});

test('expired reminders are never sent late', async () => {
  const db = await seeded();
  await runAutomations(db, { force: true, forecast: { condition: 'rainy' } });
  const justBefore = new Date(NOON().getTime() - 60_000).toISOString().slice(0, 19).replace('T', ' ');
  db.prepare('UPDATE messages SET expires_at = ?').run(justBefore);
  assert.equal(await processQueue(db, { cfg: LIVE, fetchImpl: fakeFetch(), now: NOON }), 0);
  assert.ok(db.prepare("SELECT status FROM messages").all().every((m) => m.status === 'expired'));
});

test('restart mid-send: message marked unknown and not resent', async () => {
  const db = await seeded();
  enqueueCampaign(db, { name: 'b', kind: 'broadcast', channel: 'sms', recipients: [{ customer_id: 1 }], content: { sms_template: 'Hi' } });
  db.exec("UPDATE messages SET status = 'sending'");
  assert.equal(recoverInterrupted(db), 1);
  assert.equal(await processQueue(db, { cfg: LIVE, fetchImpl: fakeFetch(), now: NOON }), 0);
  assert.equal(db.prepare('SELECT status FROM messages').get().status, 'unknown');
});

test('delivery reports: delivered, landline, T-Mobile cap retry, unsubscribed recipient', async () => {
  const db = await seeded();
  importCustomers(db, [{ first_name: 'Ed', phone: '5559990000', sms_opt_in: 'yes', sms_consent_source: 'form' }]);
  const ids = db.prepare('SELECT id FROM customers WHERE sms_opt_in = 1').all().map((r) => ({ customer_id: r.id }));
  enqueueCampaign(db, { name: 'b', kind: 'broadcast', channel: 'sms', recipients: ids, content: { sms_template: 'Hi' } });
  await processQueue(db, { cfg: LIVE, fetchImpl: fakeFetch(), now: NOON });
  const sent = db.prepare("SELECT m.*, c.first_name FROM messages m JOIN customers c ON c.id = m.customer_id").all();
  const by = (n) => sent.find((m) => m.first_name === n);

  // Ed had replied STOP directly to Twilio -> 21610 -> opted out here too.
  assert.equal(by('Ed').status, 'failed');
  assert.equal(db.prepare("SELECT sms_opt_in FROM customers WHERE first_name='Ed'").get().sms_opt_in, 0);

  handleTwilioStatus(db, { MessageSid: by('Ana').provider_id, MessageStatus: 'delivered' });
  handleTwilioStatus(db, { MessageSid: by('Cy').provider_id, MessageStatus: 'undelivered', ErrorCode: '30006' });
  handleTwilioStatus(db, { MessageSid: by('Di').provider_id, MessageStatus: 'undelivered', ErrorCode: '30023' });
  const st = (n) => db.prepare("SELECT m.status, m.send_after FROM messages m JOIN customers c ON c.id=m.customer_id WHERE c.first_name=?").get(n);
  assert.equal(st('Ana').status, 'delivered');
  assert.equal(st('Cy').status, 'undelivered');
  assert.equal(db.prepare("SELECT phone_invalid FROM customers WHERE first_name='Cy'").get().phone_invalid, 1);
  assert.equal(st('Di').status, 'queued', 'blast hit T-Mobile cap -> retried tomorrow');
  assert.ok(st('Di').send_after > db.prepare("SELECT datetime('now') t").get().t);
});

test('email events: bounce marks address invalid, spam report opts out', async () => {
  const db = await seeded();
  importCustomers(db, [{ first_name: 'Fi', email: 'fi@example.com', email_opt_in: 'yes', email_consent_source: 'form' }]);
  handleSendgridEvents(db, [
    { event: 'bounce', type: 'bounce', email: 'fi@example.com', reason: '550 no such user' },
    { event: 'spamreport', email: 'ana@example.com' },
  ]);
  assert.equal(db.prepare("SELECT email_invalid FROM customers WHERE email='fi@example.com'").get().email_invalid, 1);
  assert.equal(db.prepare("SELECT email_opt_in FROM customers WHERE email='ana@example.com'").get().email_opt_in, 0);
});

test('HTTP: auth + lockout, inbound opt-out reply, signed webhooks, one-click unsubscribe, settings validation', async () => {
  const db = await seeded();
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const env = { ADMIN_PASSWORD: 'pw', WEBHOOK_SECRET: 'sec', TWILIO_AUTH_TOKEN: 'tok', PUBLIC_URL: 'http://test',
    SENDGRID_WEBHOOK_PUBLIC_KEY: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') };
  const app = createApp(db, { env, fetchImpl: fakeFetch() });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { Authorization: 'Basic ' + Buffer.from('admin:pw').toString('base64'), 'Content-Type': 'application/json' };
  try {
    assert.equal((await fetch(base + '/api/stats')).status, 401);
    assert.equal((await fetch(base + '/api/stats', { headers: auth })).status, 200);

    // Plain-language opt-out gets processed and confirmed.
    const params = { From: '+15551234567', Body: 'please stop texting me' };
    const sig = twilioSignature('tok', 'http://test/api/webhooks/twilio', params);
    assert.equal((await fetch(base + '/api/webhooks/twilio', { method: 'POST', body: new URLSearchParams(params) })).status, 403);
    const r = await fetch(base + '/api/webhooks/twilio', { method: 'POST', body: new URLSearchParams(params), headers: { 'X-Twilio-Signature': sig } });
    assert.match(await r.text(), /<Message>.*unsubscribed/);
    assert.equal(db.prepare("SELECT sms_opt_in FROM customers WHERE phone='+15551234567'").get().sms_opt_in, 0);

    // Unrecognized reply lands in the inbox, unhandled.
    const p2 = { From: '+15554445555', Body: 'Are you open Sunday?' };
    await fetch(base + '/api/webhooks/twilio', { method: 'POST', body: new URLSearchParams(p2), headers: { 'X-Twilio-Signature': twilioSignature('tok', 'http://test/api/webhooks/twilio', p2) } });
    assert.equal((await (await fetch(base + '/api/stats', { headers: auth })).json()).inbox_unhandled, 1);

    // SendGrid signed event webhook.
    const body = JSON.stringify([{ event: 'spamreport', email: 'ana@example.com' }]);
    const ts = '1700000000';
    const goodSig = sign('sha256', Buffer.from(ts + body), privateKey).toString('base64');
    const sg = (s) => fetch(base + '/api/webhooks/sendgrid', { method: 'POST', body,
      headers: { 'Content-Type': 'application/json', 'X-Twilio-Email-Event-Webhook-Signature': s, 'X-Twilio-Email-Event-Webhook-Timestamp': ts } });
    assert.equal((await sg('bad')).status, 403);
    assert.equal((await sg(goodSig)).status, 200);
    assert.equal(db.prepare("SELECT email_opt_in FROM customers WHERE email='ana@example.com'").get().email_opt_in, 0);

    // RFC 8058 one-click unsubscribe.
    importCustomers(db, [{ first_name: 'Gil', email: 'gil@example.com', email_opt_in: 'yes', email_consent_source: 'form' }]);
    const tok = db.prepare("SELECT unsubscribe_token t FROM customers WHERE email='gil@example.com'").get().t;
    const u = await fetch(`${base}/unsubscribe?t=${tok}`, { method: 'POST', body: new URLSearchParams({ 'List-Unsubscribe': 'One-Click' }) });
    assert.equal(u.status, 200);
    assert.equal(db.prepare("SELECT email_opt_in FROM customers WHERE email='gil@example.com'").get().email_opt_in, 0);

    // Order webhook tags weather by hour.
    const today3 = daysAgo(3);
    const order = { order_id: 'W1', ordered_at: `${today3} 08:30`, customer: { phone: '555-999-1111' }, items: [{ name: 'Tea' }] };
    const ow = await fetch(base + '/api/webhooks/order', { method: 'POST', body: JSON.stringify(order), headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': 'sec' } });
    assert.equal((await ow.json()).imported, 1);
    assert.equal(db.prepare("SELECT weather FROM orders WHERE external_id='W1'").get().weather, 'rainy');

    // Settings: no sends allowed past 9 PM; opt-in requires a consent source.
    const bad = await fetch(base + '/api/settings', { method: 'PUT', headers: auth, body: JSON.stringify({ send_window_end: '22:00' }) });
    assert.equal(bad.status, 400);
    const noSource = await fetch(base + '/api/import/customers', { method: 'POST', headers: auth,
      body: JSON.stringify({ rows: [{ phone: '5550001111' }], defaults: { sms_opt_in: true } }) });
    assert.equal(noSource.status, 400);
    const csv = await (await fetch(base + '/api/consent-log.csv', { headers: auth })).text();
    assert.match(csv, /opt_out,Asked to stop in a text reply/);

    // Brute-force lockout.
    const wrong = { Authorization: 'Basic ' + Buffer.from('admin:nope').toString('base64') };
    for (let i = 0; i < 10; i++) await fetch(base + '/api/stats', { headers: wrong });
    assert.equal((await fetch(base + '/api/stats', { headers: auth })).status, 429);
  } finally {
    server.close();
  }
});

test('test runs do not use up frequency limits until really sent', async () => {
  const db = await seeded();
  await runAutomations(db, { force: true, test: true, forecast: { condition: 'rainy' } });
  const r = enqueueCampaign(db, { name: 'b', kind: 'broadcast', channel: 'sms', recipients: [{ customer_id: 1 }], content: { sms_template: 'Hi' } });
  assert.equal(r.queued, 1);
});

test('stats helpers', () => {
  assert.ok(twoProportionP(40, 100, 10, 100) < 0.001);
  assert.ok(twoProportionP(11, 100, 10, 100) > 0.5);
  assert.equal(smsSegments('a'.repeat(160)), 1);
  assert.equal(smsSegments('a'.repeat(161)), 2);
  assert.equal(smsSegments('Hi 😀'), 1);
  assert.equal(parseAmount('$1,234.50'), 1234.5);
  assert.equal(parseAmount('12,50'), 12.5);
  assert.equal(parseAmount(''), null);
});

test('holdout + results: messaged customers compared with held-back ones', async () => {
  const db = openDb(':memory:');
  setSetting(db, 'sms_interval_ms', '0');
  const rows = Array.from({ length: 200 }, (_, i) => ({ first_name: 'C' + i, phone: `555${String(1000000 + i)}`, sms_opt_in: 'yes', sms_consent_source: 'form' }));
  importCustomers(db, rows);
  const ids = db.prepare('SELECT id FROM customers ORDER BY id').all().map((r) => ({ customer_id: r.id, item: 'Cappuccino' }));
  // Deterministic split: every 2nd customer held back (50%).
  let k = 0;
  const res = enqueueCampaign(db, { name: 'Rainy', kind: 'automation', channel: 'sms', recipients: ids,
    content: { sms_template: 'Rain! Show code {code}' }, holdout_pct: 50, offer_code: 'rain1', random: () => (k++ % 2 === 0 ? 0 : 99) });
  assert.equal(res.holdout, 100);
  assert.equal(res.queued, 100);
  await processQueue(db, { cfg: { publicUrl: 'http://x' }, now: NOON }); // dry run
  assert.match(db.prepare("SELECT body FROM messages WHERE status = 'dry_run'").get().body, /RAIN1/);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM messages WHERE status = 'holdout'").get().n, 100);

  // Today: 40% of messaged customers visit (half with the code), 10% of held-back ones.
  const groups = db.prepare('SELECT customer_id, status FROM messages').all();
  const msgd = groups.filter((g) => g.status !== 'holdout').map((g) => g.customer_id);
  const held = groups.filter((g) => g.status === 'holdout').map((g) => g.customer_id);
  const phone = (id) => db.prepare('SELECT phone FROM customers WHERE id = ?').get(id).phone;
  const today = localDate();
  const orders = [
    ...msgd.slice(0, 40).map((id, i) => ({ external_id: 'm' + i, ordered_at: `${today} 10:00`, phone: phone(id), items: ['Cappuccino'], amount: '$6.00', promo_code: i < 20 ? 'RAIN1' : '' })),
    ...held.slice(0, 10).map((id, i) => ({ external_id: 'h' + i, ordered_at: `${today} 10:00`, phone: phone(id), items: ['Latte'], amount: '5.00' })),
  ];
  importOrders(db, orders);

  const r = results(db);
  const c = r.campaigns[0];
  assert.equal(c.complete, true);
  assert.equal(c.messaged.customers, 100);
  assert.equal(c.held_back.customers, 100);
  assert.equal(c.messaged.visit_rate, 0.4);
  assert.equal(c.held_back.visit_rate, 0.1);
  assert.equal(c.lift_points, 30);
  assert.equal(c.extra_visits, 30);
  assert.equal(c.messaged.redeemed, 20);
  assert.equal(c.messaged.bought_item, 40);
  assert.equal(c.extra_revenue, 190); // (2.40 - 0.50) * 100
  assert.equal(c.cost, 1.2);          // 100 single-segment texts at $0.012
  assert.equal(c.verdict, 'working');
  assert.equal(r.reminders.messaged.customers, 100); // pooled
});

test('results wait for order data, and {code} needs an offer code', async () => {
  const db = openDb(':memory:');
  importCustomers(db, [{ first_name: 'A', phone: '5551112222', sms_opt_in: 'yes', sms_consent_source: 'form' }]);
  assert.throws(() => enqueueCampaign(db, { name: 'x', kind: 'broadcast', channel: 'sms', recipients: [{ customer_id: 1 }], content: { sms_template: 'Use {code}' } }), /offer code/);
  enqueueCampaign(db, { name: 'x', kind: 'broadcast', channel: 'sms', recipients: [{ customer_id: 1 }], content: { sms_template: 'Hi' }, holdout_pct: 10 });
  const r = results(db);
  assert.equal(r.campaigns[0].verdict, 'waiting_for_orders'); // no orders imported through the window yet
});

// ---------- Hands-off operation ----------
import { mkdtempSync, writeFileSync, readdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCsv } from '../src/csv.js';
import { importCsvText, scanInbox } from '../src/autoimport.js';
import { runOps, applyInitialSettings, weeklySummary } from '../src/ops.js';

const ORDERS_CSV = `Ticket #;Date;Time;Customer Phone;Menu Item;Net Sales;Discount Name
T1;${localDate()};08:10;(555) 123-4567;Cappuccino;4.75;RAIN1
T1;${localDate()};08:10;(555) 123-4567;Croissant;3.50;
T2;${localDate()};09:00;;Latte;5.00;
`;

test('automatic CSV import: detects orders vs customers, semicolons, saved column names', async () => {
  const db = openDb(':memory:');
  assert.equal(parseCsv('a;b\n1;2')[1][1], '2');
  const r = await importCsvText(db, ORDERS_CSV, { filename: 'sales.csv', fetchImpl: fakeFetch() });
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'orders');
  assert.equal(r.imported, 1);
  assert.equal(r.linked_pct, 67);
  const o = db.prepare('SELECT amount, promo_code FROM orders').get();
  assert.equal(o.amount, 8.25);
  assert.equal(o.promo_code, 'RAIN1');

  // Unusual header names fail until the dashboard teaches them (saved mapping).
  const odd = `Txn,When,Cell,Thing\nX1,${localDate()} 10:00,5559876543,Mocha\n`;
  assert.equal((await importCsvText(db, odd, { fetchImpl: fakeFetch() })).ok, false);
  setSetting(db, 'orders_mapping', JSON.stringify({ external_id: 'Txn', datetime: 'When', phone: 'Cell', item: 'Thing' }));
  assert.equal((await importCsvText(db, odd, { fetchImpl: fakeFetch() })).imported, 1);

  // Customers: consent only from the file's own column, source recorded.
  const c = await importCsvText(db, 'Name,Mobile,SMS Opt In\nZoe Q,5550101010,Yes\nYan,5550202020,\n', { filename: 'members.csv' });
  assert.equal(c.kind, 'customers');
  const zoe = db.prepare("SELECT * FROM customers WHERE first_name='Zoe'").get();
  assert.equal(zoe.sms_opt_in, 1);
  assert.equal(zoe.sms_consent_source, 'Auto-import: members.csv');
  assert.equal(db.prepare("SELECT sms_opt_in FROM customers WHERE first_name='Yan'").get().sms_opt_in, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM imports').get().n, 4);
});

test('drop folder: files are imported and moved', async () => {
  const db = openDb(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'inbox-'));
  writeFileSync(join(dir, 'sales.csv'), ORDERS_CSV);
  writeFileSync(join(dir, 'junk.csv'), 'foo,bar\n1,2\n');
  const old = new Date(Date.now() - 60_000);
  for (const f of ['sales.csv', 'junk.csv']) utimesSync(join(dir, f), old, old);
  const out = await scanInbox(db, dir, { fetchImpl: fakeFetch() });
  assert.equal(out.length, 2);
  assert.equal(readdirSync(join(dir, 'processed')).length, 1);
  assert.equal(readdirSync(join(dir, 'failed')).length, 1);
  assert.equal(readdirSync(dir).filter((f) => f.endsWith('.csv')).length, 0);
});

test('upload URL requires the import token', async () => {
  const db = openDb(':memory:');
  const app = createApp(db, { env: { ADMIN_PASSWORD: 'pw', IMPORT_TOKEN: 'tok123' }, fetchImpl: fakeFetch() });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(base + '/api/upload?token=nope', { method: 'POST', body: ORDERS_CSV })).status, 401);
    const ok = await fetch(base + '/api/upload?token=tok123&filename=daily.csv', { method: 'POST', body: ORDERS_CSV, headers: { 'Content-Type': 'text/csv' } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).imported, 1);
    const js = await fetch(base + '/api/upload', { method: 'POST', headers: { 'X-Import-Token': 'tok123', 'Content-Type': 'application/json' }, body: JSON.stringify({ csv: 'x,y\n1,2' }) });
    assert.equal(js.status, 422);
  } finally { server.close(); }
});

test('upkeep: stale-data alert once, weekly summary on Monday, first-run settings once', async () => {
  const db = openDb(':memory:');
  const calls = [];
  const cfg = { sendgridKey: 'k', emailFrom: 'a@b.co', alertEmail: 'owner@b.co', publicUrl: 'https://x.test' };
  importOrders(db, [{ external_id: 'o1', ordered_at: daysAgo(6) + ' 09:00', phone: '5551112222', items: ['Latte'] }]);
  const monday = new Date(); monday.setDate(monday.getDate() + ((8 - monday.getDay()) % 7)); monday.setHours(10, 0, 0, 0);
  const done = await runOps(db, { cfg, fetchImpl: fakeFetch(calls), now: monday });
  assert.ok(done.includes('stale_alert'));
  assert.ok(done.includes('weekly_summary'));
  const emails = calls.filter((c) => c.url.includes('sendgrid')).map((c) => JSON.parse(c.opts.body));
  assert.equal(emails.length, 2);
  assert.match(emails[1].subject, /Weekly summary/);
  assert.match(emails[1].content[0].value, /NEEDS ATTENTION/);
  assert.deepEqual(await runOps(db, { cfg, fetchImpl: fakeFetch(calls), now: monday }), [], 'nothing repeats the same day');
  assert.match(weeklySummary(db, cfg), /Orders imported/);

  assert.equal(applyInitialSettings(db, { RESTAURANT_NAME: 'Bean There', LATITUDE: '41.88' }), true);
  assert.equal(getSettings(db).restaurant_name, 'Bean There');
  setSetting(db, 'restaurant_name', 'Changed later');
  assert.equal(applyInitialSettings(db, { RESTAURANT_NAME: 'Bean There' }), false);
  assert.equal(getSettings(db).restaurant_name, 'Changed later');
});
