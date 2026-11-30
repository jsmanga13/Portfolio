// Weather via Open-Meteo (free, no API key): https://open-meteo.com
// Stored hourly. Each order is tagged with the weather around the time it was placed;
// each day gets a summary for business hours (used for the forecast and for orders with no time).

export const CONDITIONS = ['rainy', 'snowy', 'hot', 'cold', 'nice'];

const RAIN_CODES = new Set([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82, 95, 96, 99]);
const SNOW_CODES = new Set([71, 73, 75, 77, 85, 86]);

const isSnowHour = (h) => SNOW_CODES.has(h.weather_code);
const isRainHour = (h) => (RAIN_CODES.has(h.weather_code) && (h.precip ?? 0) >= 0.1) || (h.precip ?? 0) >= 0.5;

function tempCondition(tempMax, settings) {
  if (tempMax == null) return 'nice';
  if (tempMax >= Number(settings.hot_threshold ?? 85)) return 'hot';
  if (tempMax <= Number(settings.cold_threshold ?? 45)) return 'cold';
  return 'nice';
}

function businessHours(hours, settings) {
  const open = Number(settings.business_open_hour ?? 7);
  const close = Number(settings.business_close_hour ?? 19);
  return hours.filter((h) => h.hour >= open && h.hour < close);
}

/** Condition for a whole day, judged on business hours only (overnight rain doesn't count). */
export function classifyDayHours(hours, settings) {
  const biz = businessHours(hours, settings);
  if (biz.length === 0) return null;
  const precip = biz.reduce((a, h) => a + (h.precip ?? 0), 0);
  const tempMax = Math.max(...biz.map((h) => h.temp ?? -Infinity));
  if (biz.filter(isSnowHour).length >= 2) return { condition: 'snowy', temp_max: tempMax, precip };
  if (biz.filter(isRainHour).length >= 2 || precip >= 2) return { condition: 'rainy', temp_max: tempMax, precip };
  return { condition: tempCondition(tempMax, settings), temp_max: tempMax, precip };
}

/**
 * Condition at the moment of an order: precipitation within an hour either side of the order,
 * temperature from that day's business-hours high.
 */
export function classifyOrderHour(hours, hour, settings) {
  const near = hours.filter((h) => Math.abs(h.hour - hour) <= 1);
  if (near.some(isSnowHour)) return 'snowy';
  if (near.some(isRainHour)) return 'rainy';
  const biz = businessHours(hours, settings);
  const tempMax = Math.max(...(biz.length ? biz : hours).map((h) => h.temp ?? -Infinity));
  return tempCondition(Number.isFinite(tempMax) ? tempMax : null, settings);
}

/** Today's date (YYYY-MM-DD) in the server's time zone (set TZ in .env). */
export function localDate(d = new Date()) {
  return d.toLocaleDateString('en-CA');
}

function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function baseParams(settings) {
  return new URLSearchParams({
    latitude: settings.latitude,
    longitude: settings.longitude,
    hourly: 'weather_code,temperature_2m,precipitation',
    temperature_unit: settings.temperature_unit === 'celsius' ? 'celsius' : 'fahrenheit',
    timezone: 'auto',
  });
}

function hoursFromResponse(hourly) {
  const out = [];
  for (let i = 0; i < (hourly?.time?.length ?? 0); i++) {
    const [date, time] = hourly.time[i].split('T');
    const h = { date, hour: Number(time.slice(0, 2)), weather_code: hourly.weather_code[i], temp: hourly.temperature_2m[i], precip: hourly.precipitation[i] };
    if (h.weather_code == null && h.temp == null) continue; // not available yet
    out.push(h);
  }
  return out;
}

async function getJson(fetchImpl, url) {
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error(`Weather request failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

const groupByDate = (hours) => {
  const m = new Map();
  for (const h of hours) (m.get(h.date) ?? m.set(h.date, []).get(h.date)).push(h);
  return m;
};

/** Forecast for today during business hours: { date, condition, temp_max, precip }. */
export async function getTodayForecast(settings, fetchImpl = fetch) {
  const p = baseParams(settings);
  p.set('forecast_days', '1');
  const data = await getJson(fetchImpl, `https://api.open-meteo.com/v1/forecast?${p}`);
  const hours = hoursFromResponse(data.hourly);
  const date = hours[0]?.date;
  const day = classifyDayHours(hours, settings);
  if (!day) throw new Error('No forecast returned');
  return { date, ...day };
}

/**
 * Make sure hourly weather is stored for every date given (past dates only), then tag orders on those dates.
 * Recent days come from the forecast API (past_days); older ones from the archive API.
 */
export async function ensureWeather(db, settings, dates, fetchImpl = fetch) {
  const today = localDate();
  const have = new Set(db.prepare('SELECT DISTINCT date FROM weather_hours').all().map((r) => r.date));
  const wanted = [...new Set(dates)].filter((d) => d && d <= today);
  const missing = wanted.filter((d) => !have.has(d)).sort();

  if (missing.length) {
    const recentCutoff = addDays(today, -7);
    const recent = missing.filter((d) => d >= recentCutoff);
    const old = missing.filter((d) => d < recentCutoff);
    const hours = [];
    if (recent.length) {
      const p = baseParams(settings);
      p.set('past_days', '8');
      p.set('forecast_days', '1');
      hours.push(...hoursFromResponse((await getJson(fetchImpl, `https://api.open-meteo.com/v1/forecast?${p}`)).hourly));
    }
    for (const y of [...new Set(old.map((d) => d.slice(0, 4)))]) {
      const inYear = old.filter((d) => d.startsWith(y));
      const p = baseParams(settings);
      p.set('start_date', inYear[0]);
      p.set('end_date', inYear[inYear.length - 1]);
      hours.push(...hoursFromResponse((await getJson(fetchImpl, `https://archive-api.open-meteo.com/v1/archive?${p}`)).hourly));
    }
    const missingSet = new Set(missing);
    const ins = db.prepare(`INSERT INTO weather_hours (date, hour, weather_code, temp, precip) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(date, hour) DO UPDATE SET weather_code=excluded.weather_code, temp=excluded.temp, precip=excluded.precip`);
    // Only store complete past days, so a partial "today" is refetched later.
    for (const [date, hs] of groupByDate(hours)) {
      if (!missingSet.has(date) || (date === today && hs.length < 24)) continue;
      for (const h of hs) ins.run(h.date, h.hour, h.weather_code, h.temp, h.precip);
    }
  }
  return tagDates(db, settings, wanted);
}

/** (Re)compute day summaries and order weather for the given dates (all dates if omitted). */
export function tagDates(db, settings, dates = null) {
  const list = dates ?? db.prepare('SELECT DISTINCT date FROM weather_hours').all().map((r) => r.date);
  const getHours = db.prepare('SELECT * FROM weather_hours WHERE date = ? ORDER BY hour');
  const upDay = db.prepare(`INSERT INTO weather_days (date, condition, temp_max, precip) VALUES (?, ?, ?, ?)
    ON CONFLICT(date) DO UPDATE SET condition=excluded.condition, temp_max=excluded.temp_max, precip=excluded.precip`);
  const getOrders = db.prepare('SELECT id, hour FROM orders WHERE date = ?');
  const setOrder = db.prepare('UPDATE orders SET weather = ? WHERE id = ?');
  let tagged = 0;
  for (const date of list) {
    const hours = getHours.all(date);
    if (hours.length === 0) continue;
    const day = classifyDayHours(hours, settings);
    if (day) upDay.run(date, day.condition, day.temp_max, day.precip);
    for (const o of getOrders.all(date)) {
      setOrder.run(o.hour == null ? day?.condition ?? null : classifyOrderHour(hours, o.hour, settings), o.id);
      tagged++;
    }
  }
  return tagged;
}
