// Directory: services/weather.js
//
// New feature (not in the original build): event-day weather forecast +
// a plain-English advisory for an outdoor tables/chairs/tent rental
// business. Tables, chairs, and tents live outdoors at the event - rain,
// high wind, and heat are direct operational risks (event postponement
// requests, wet/damaged inventory, tent anchoring needs, crew safety).
//
// Uses Open-Meteo (https://open-meteo.com) - free, no API key required,
// no attribution requirements beyond a link, generous rate limits for a
// small operator. Forecasts are only meaningful ~16 days out; beyond that
// we just say so instead of guessing.
//
// NOTE like utils/geocode.js: this couldn't be live-tested from the build
// sandbox (network there is allowlisted to package registries only,
// api.open-meteo.com is not on it). The request/response shape below
// follows Open-Meteo's published docs exactly - verify once with a real
// deployed server before relying on it in production.

const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
const MAX_FORECAST_DAYS = 16;

/**
 * @param {number} latitude
 * @param {number} longitude
 * @param {string} date  YYYY-MM-DD, the event date
 * @returns {Promise<object>} forecast + advisory, or a "too far out" notice
 */
async function getEventDayForecast(latitude, longitude, date) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const eventDate = new Date(`${date}T00:00:00`);
  const daysOut = Math.round((eventDate - today) / (1000 * 60 * 60 * 24));

  if (daysOut < 0) {
    return { available: false, reason: 'Event date is in the past.' };
  }
  if (daysOut > MAX_FORECAST_DAYS) {
    return {
      available: false,
      reason: `Event is ${daysOut} days away - weather forecasts are only reliable within ${MAX_FORECAST_DAYS} days. Check back closer to the date.`,
      days_out: daysOut,
    };
  }

  const params = new URLSearchParams({
    latitude: String(latitude),
    longitude: String(longitude),
    timezone: 'auto',
    forecast_days: String(MAX_FORECAST_DAYS),
    daily: [
      'weathercode',
      'temperature_2m_max',
      'temperature_2m_min',
      'precipitation_probability_max',
      'precipitation_sum',
      'windspeed_10m_max',
      'windgusts_10m_max',
      'uv_index_max',
    ].join(','),
  });

  const res = await fetch(`${FORECAST_URL}?${params.toString()}`);
  if (!res.ok) throw new Error(`Weather forecast request failed: ${res.status}`);
  const data = await res.json();

  const idx = (data.daily?.time || []).indexOf(date);
  if (idx === -1) {
    return { available: false, reason: 'No forecast data returned for that date yet - try again closer to the event.' };
  }

  const day = {
    date,
    weather_code: data.daily.weathercode[idx],
    condition: describeWeatherCode(data.daily.weathercode[idx]),
    temp_max_c: data.daily.temperature_2m_max[idx],
    temp_min_c: data.daily.temperature_2m_min[idx],
    rain_chance_percent: data.daily.precipitation_probability_max[idx],
    rain_mm: data.daily.precipitation_sum[idx],
    wind_max_kmh: data.daily.windspeed_10m_max[idx],
    wind_gust_kmh: data.daily.windgusts_10m_max[idx],
    uv_index_max: data.daily.uv_index_max[idx],
  };

  return {
    available: true,
    days_out: daysOut,
    forecast: day,
    advisory: buildAdvisory(day),
  };
}

// Plain-English operational advisory, not just raw numbers - this is what
// admin/staff/customers actually act on when prepping an outdoor event.
function buildAdvisory(day) {
  const flags = [];

  if (day.rain_chance_percent >= 60) {
    flags.push({
      level: 'warning',
      message: `High chance of rain (${day.rain_chance_percent}%). Recommend tent/canopy add-ons and a covered drop-off point for chairs/tables.`,
    });
  } else if (day.rain_chance_percent >= 30) {
    flags.push({
      level: 'notice',
      message: `Moderate rain chance (${day.rain_chance_percent}%). Worth confirming with the customer whether they want a tent as backup.`,
    });
  }

  if (day.wind_gust_kmh >= 40) {
    flags.push({
      level: 'warning',
      message: `Strong wind gusts expected (${day.wind_gust_kmh} km/h). Tents/canopies need extra anchoring or should be reconsidered; loose tablecloths/skirting may need clips.`,
    });
  }

  if (day.temp_max_c >= 34) {
    flags.push({
      level: 'notice',
      message: `High heat expected (${day.temp_max_c}\u00B0C). Consider suggesting shade add-ons and reminding delivery crew to stay hydrated during setup.`,
    });
  }

  if (flags.length === 0) {
    flags.push({ level: 'ok', message: 'Conditions look favorable for an outdoor setup.' });
  }

  return flags;
}

// WMO weather codes (used by Open-Meteo) -> human label, covering the
// common cases; falls back to the raw code for anything unmapped.
function describeWeatherCode(code) {
  const map = {
    0: 'Clear sky',
    1: 'Mostly clear',
    2: 'Partly cloudy',
    3: 'Overcast',
    45: 'Fog',
    48: 'Depositing rime fog',
    51: 'Light drizzle',
    53: 'Moderate drizzle',
    55: 'Dense drizzle',
    61: 'Slight rain',
    63: 'Moderate rain',
    65: 'Heavy rain',
    71: 'Slight snow',
    80: 'Slight rain showers',
    81: 'Moderate rain showers',
    82: 'Violent rain showers',
    95: 'Thunderstorm',
    96: 'Thunderstorm with hail',
    99: 'Thunderstorm with heavy hail',
  };
  return map[code] || `Weather code ${code}`;
}

module.exports = { getEventDayForecast };
