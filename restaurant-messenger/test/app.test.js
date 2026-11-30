import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, getSettings, setSetting } from '../src/db.js';
import { normalizePhone, importCustomers, importOrders, orderLocalDate, optOut } from '../src/customers.js';
import { classifyDay, ensureWeather } from '../src/weather.js';
import { findHabitMatches, runAutomations } from '../src/habits.js';
import { render, withSmsFooter, runCampaign } from '../src/messaging.js';
import { createApp, twilioSignature } from '../src/server.js';

const S = { hot_threshold: 85, cold_threshold: 45 };

// Fake Open-Meteo: 2025-03-03 rainy, 2025-03-04 nice, 2025-07-10 hot.
const WEATHER = {
  '2025-03-03': [61, 55, 8.2],
  '2025-03-04': [1, 60, 0],
  '2025-03-05': [63, 50, 4],
  '2025-07-10': [0, 92, 0],
};
function fakeFetch(calls = []) {
  return async (url, opts) => {
    calls.push({ url: String(url), opts });
    const u = new URL(url);
    if (u.hostname.includes('open-meteo')) {
      const days = Object.keys(WEATHER).filter((d) => d >= (u.searchParams.get('start_date') ?? '') && d <= (u.searchParams.get('end_date') ?? '9999'));
      return new Response(JSON.stringify({ daily: {
        time: days, weather_code: days.map((d) => WEATHER[d][0]),
        temperature_2m_max: days.map((d) => WEATHER[d][1]), precipitation_sum: days.map((d) => WEATHER[d][2]),
      } }));
    }
    if (u.hostname === 'api.twilio.com') return new Response(JSON.stringify({ sid: 'SM' + calls.length }), { status: 201 });
    throw new Error('unexpected fetch ' + url);
  };
}

async function seeded() {
  const db = openDb(':memory:');
  importCustomers(db, [
    { name: 'Ana Ruiz', phone: '(555) 123-4567', email: 'ana@example.com', sms_opt_in: 'yes' },
    { first_name: 'Ben', phone: '555-222-3333', sms_opt_in: 'no' },
    { first_name: 'Cy', phone: '5554445555', sms_opt_in: 'Y' },
  ]);
  const r = importOrders(db, [
    { external_id: '1', ordered_at: '2025-03-03 08:10', phone: '5551234567', items: ['Cappuccino', 'Croissant'] },
    { external_id: '2', ordered_at: '2025-03-05 09:00', phone: '5551234567', items: ['cappuccino'] },
    { external_id: '3', ordered_at: '2025-03-04 09:00', phone: '5551234567', items: ['Iced Latte'] },
    { external_id: '4', ordered_at: '2025-03-03 12:00', phone: '5552223333', items: ['Mocha'] },
    { external_id: '5', ordered_at: '2025-03-03 13:00', phone: '5554445555', items: ['Chai'] },
    { external_id: '5', ordered_at: '2025-03-03 13:00', phone: '5554445555', items: ['Chai'] }, // duplicate
  ]);
  assert.equal(r.imported, 5);
  assert.equal(r.duplicates, 1);
  await ensureWeather(db, getSettings(db), r.dates, fakeFetch());
  return db;
}

test('phone normalization', () => {
  assert.equal(normalizePhone('(555) 123-4567'), '+15551234567');
  assert.equal(normalizePhone('1-555-123-4567'), '+15551234567');
  assert.equal(normalizePhone('+44 20 7946 0958'), '+442079460958');
  assert.equal(normalizePhone('12345'), null);
});

test('order dates are restaurant-local', () => {
  assert.equal(orderLocalDate('2025-03-03 23:30'), '2025-03-03');
  assert.equal(orderLocalDate('2025-03-03'), '2025-03-03');
  assert.equal(orderLocalDate('nonsense'), null);
});

test('weather classification', () => {
  assert.equal(classifyDay({ weather_code: 61, temp_max: 55, precip: 5 }, S), 'rainy');
  assert.equal(classifyDay({ weather_code: 73, temp_max: 30, precip: 5 }, S), 'snowy');
  assert.equal(classifyDay({ weather_code: 0, temp_max: 95, precip: 0 }, S), 'hot');
  assert.equal(classifyDay({ weather_code: 3, temp_max: 40, precip: 0 }, S), 'cold');
  assert.equal(classifyDay({ weather_code: 2, temp_max: 70, precip: 0 }, S), 'nice');
  assert.equal(classifyDay({ weather_code: 3, temp_max: 70, precip: 6 }, S), 'rainy');
});

test('rainy-day habit finds cappuccino for Ana, respects opt-in', async () => {
  const db = await seeded();
  const m = findHabitMatches(db, 'rainy');
  const ana = m.find((x) => x.first_name === 'Ana');
  assert.equal(ana.item.toLowerCase(), 'cappuccino');
  assert.equal(ana.times, 2);
  assert.ok(!m.some((x) => x.first_name === 'Ben'), 'Ben did not opt in');
  assert.ok(m.some((x) => x.first_name === 'Cy'));
  assert.equal(findHabitMatches(db, 'rainy', { minMatches: 2 }).length, 1);
});

test('imports never re-opt-in someone who opted out', async () => {
  const db = await seeded();
  const ana = db.prepare("SELECT id FROM customers WHERE first_name='Ana'").get();
  optOut(db, ana.id, 'sms');
  importCustomers(db, [{ phone: '5551234567', sms_opt_in: 'yes' }]);
  assert.equal(db.prepare('SELECT sms_opt_in FROM customers WHERE id=?').get(ana.id).sms_opt_in, 0);
});

test('templates and SMS footer', () => {
  assert.equal(render('Hi {first_name}, {item}!', { first_name: '', item: 'Mocha' }), 'Hi there, Mocha!');
  assert.equal(withSmsFooter('Hello'), 'Hello Reply STOP to opt out.');
  assert.equal(withSmsFooter('Text STOP to quit'), 'Text STOP to quit');
});

test('automation sends rainy reminders once and honors cooldown', async () => {
  const db = await seeded();
  setSetting(db, 'sms_interval_ms', '0');
  const calls = [];
  const cfg = { twilioSid: 'AC1', twilioToken: 'tok', twilioFrom: '+15550000000', publicUrl: 'http://x' };
  const res = await runAutomations(db, { force: true, forecast: { condition: 'rainy' }, fetchImpl: fakeFetch(calls), cfg, wait: true });
  assert.equal(res.campaigns[0].recipients, 2);
  const msgs = db.prepare("SELECT * FROM messages ORDER BY id").all();
  assert.equal(msgs.length, 2);
  assert.match(msgs.find((m) => m.to_addr === '+15551234567').body, /cappuccino/i);
  assert.ok(msgs.every((m) => m.status === 'sent'));
  assert.equal(calls.filter((c) => c.url.includes('twilio')).length, 2);

  // Second run within cooldown sends nothing.
  const again = await runAutomations(db, { force: true, forecast: { condition: 'rainy' }, fetchImpl: fakeFetch(calls), cfg, wait: true });
  assert.equal(again.campaigns.length, 0);
});

test('dry run when no credentials', async () => {
  const db = await seeded();
  importCustomers(db, [{ email: 'ana@example.com', email_opt_in: 'yes' }]);
  const id = await runCampaign(db, {
    name: 't', kind: 'broadcast', channel: 'both', recipients: [{ customer_id: 1 }],
    content: { sms_template: 'Hi {first_name}', email_subject: 'Hey', email_template: 'Body' },
    settings: getSettings(db), cfg: { publicUrl: 'http://x' }, wait: true,
  });
  const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(id);
  assert.equal(c.sent, 2);
  const email = db.prepare("SELECT body FROM messages WHERE channel='email'").get();
  assert.match(email.body, /Unsubscribe: http:\/\/x\/unsubscribe\?t=[a-f0-9]+/);
});

test('HTTP: auth, Twilio STOP webhook, order webhook', async () => {
  const db = await seeded();
  const env = { ADMIN_PASSWORD: 'pw', WEBHOOK_SECRET: 'sec', TWILIO_AUTH_TOKEN: 'tok', PUBLIC_URL: 'http://test' };
  const app = createApp(db, { env, fetchImpl: fakeFetch() });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(base + '/api/stats')).status, 401);
    const auth = { Authorization: 'Basic ' + Buffer.from('admin:pw').toString('base64') };
    assert.equal((await fetch(base + '/api/stats', { headers: auth })).status, 200);

    const params = { From: '+15551234567', Body: 'stop' };
    const sig = twilioSignature('tok', 'http://test/api/webhooks/twilio', params);
    assert.equal((await fetch(base + '/api/webhooks/twilio', { method: 'POST', body: new URLSearchParams(params) })).status, 403);
    const ok = await fetch(base + '/api/webhooks/twilio', { method: 'POST', body: new URLSearchParams(params), headers: { 'X-Twilio-Signature': sig } });
    assert.equal(ok.status, 200);
    assert.equal(db.prepare("SELECT sms_opt_in FROM customers WHERE phone='+15551234567'").get().sms_opt_in, 0);

    const order = { order_id: 'W1', ordered_at: '2025-07-10 10:00', customer: { first_name: 'Dee', phone: '555-999-0000' }, items: [{ name: 'Iced Tea' }] };
    assert.equal((await fetch(base + '/api/webhooks/order', { method: 'POST', body: JSON.stringify(order), headers: { 'Content-Type': 'application/json' } })).status, 401);
    const r = await fetch(base + '/api/webhooks/order', { method: 'POST', body: JSON.stringify(order), headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': 'sec' } });
    assert.equal((await r.json()).imported, 1);
    assert.equal(db.prepare("SELECT condition FROM weather_days WHERE date='2025-07-10'").get().condition, 'hot');
  } finally {
    server.close();
  }
});
