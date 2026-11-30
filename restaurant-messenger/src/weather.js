// Weather lookups via Open-Meteo (free, no API key): https://open-meteo.com
// Each day is reduced to one "condition": snowy, rainy, hot, cold or nice.

export const CONDITIONS = ['rainy', 'snowy', 'hot', 'cold', 'nice'];

const RAIN_CODES = new Set([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82, 95, 96, 99]);
const SNOW_CODES = new Set([71, 73, 75, 77, 85, 86]);

export function classifyDay({ weather_code, temp_max, precip }, settings) {
  const hot = Number(settings.hot_threshold ?? 85);
  const cold = Number(settings.cold_threshold ?? 45);
  if (SNOW_CODES.has(weather_code)) return 'snowy';
  if ((RAIN_CODES.has(weather_code) && (precip ?? 0) >= 0.5) || (precip ?? 0) >= 2) return 'rainy';
  if (temp_max != null && temp_max >= hot) return 'hot';
  if (temp_max != null && temp_max <= cold) return 'cold';
  return 'nice';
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
    daily: 'weather_code,temperature_2m_max,precipitation_sum',
    temperature_unit: settings.temperature_unit === 'celsius' ? 'celsius' : 'fahrenheit',
    timezone: 'auto',
  });
}

function rowsFromDaily(daily, settings) {
  const out = [];
  for (let i = 0; i < (daily?.time?.length ?? 0); i++) {
    const day = {
      date: daily.time[i],
      weather_code: daily.weather_code[i],
      temp_max: daily.temperature_2m_max[i],
      precip: daily.precipitation_sum[i],
    };
    if (day.weather_code == null && day.temp_max == null) continue; // no data yet
    out.push({ ...day, condition: classifyDay(day, settings) });
  }
  return out;
}

async function getJson(fetchImpl, url) {
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error(`Weather request failed (${res.status}): ${await res.text()}`);
  return res.json();
}

/** Forecast for today, returned as { date, condition, temp_max, precip, weather_code }. */
export async function getTodayForecast(settings, fetchImpl = fetch) {
  const p = baseParams(settings);
  p.set('forecast_days', '1');
  const data = await getJson(fetchImpl, `https://api.open-meteo.com/v1/forecast?${p}`);
  const [today] = rowsFromDaily(data.daily, settings);
  if (!today) throw new Error('No forecast returned');
  return today;
}

/**
 * Make sure weather_days has a row for every date given (past dates only).
 * Recent days come from the forecast API (past_days); older ones from the archive API.
 */
export async function ensureWeather(db, settings, dates, fetchImpl = fetch) {
  const today = localDate();
  const have = new Set(db.prepare('SELECT date FROM weather_days').all().map((r) => r.date));
  const missing = [...new Set(dates)].filter((d) => d && d <= today && !have.has(d)).sort();
  if (missing.length === 0) return 0;

  const recentCutoff = addDays(today, -7);
  const recent = missing.filter((d) => d >= recentCutoff);
  const old = missing.filter((d) => d < recentCutoff);
  const rows = [];

  if (recent.length) {
    const p = baseParams(settings);
    p.set('past_days', '8');
    p.set('forecast_days', '1');
    const data = await getJson(fetchImpl, `https://api.open-meteo.com/v1/forecast?${p}`);
    rows.push(...rowsFromDaily(data.daily, settings));
  }

  // Archive requests, one per calendar year of missing dates.
  const years = [...new Set(old.map((d) => d.slice(0, 4)))];
  for (const y of years) {
    const inYear = old.filter((d) => d.startsWith(y));
    const p = baseParams(settings);
    p.set('start_date', inYear[0]);
    p.set('end_date', inYear[inYear.length - 1]);
    const data = await getJson(fetchImpl, `https://archive-api.open-meteo.com/v1/archive?${p}`);
    rows.push(...rowsFromDaily(data.daily, settings));
  }

  const ins = db.prepare(`INSERT INTO weather_days (date, condition, weather_code, temp_max, precip) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(date) DO UPDATE SET condition=excluded.condition, weather_code=excluded.weather_code,
      temp_max=excluded.temp_max, precip=excluded.precip`);
  let n = 0;
  for (const r of rows) {
    if (!missing.includes(r.date)) continue;
    ins.run(r.date, r.condition, r.weather_code, r.temp_max, r.precip);
    n++;
  }
  return n;
}

/** Re-classify stored days (e.g. after changing the hot/cold thresholds). */
export function reclassifyAll(db, settings) {
  const rows = db.prepare('SELECT date, weather_code, temp_max, precip FROM weather_days').all();
  const upd = db.prepare('UPDATE weather_days SET condition = ? WHERE date = ?');
  for (const r of rows) upd.run(classifyDay(r, settings), r.date);
  return rows.length;
}
