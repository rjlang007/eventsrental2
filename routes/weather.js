// Directory: routes/weather.js
//
// New feature (not in the original build). Mounted flat at
// app.use('/', weatherRoutes) in server.js.
//
// Lets the booking form and admin/owner dashboards show an event-day
// weather forecast + plain-English advisory (rain/wind/heat), since
// tables/chairs/tents for this business live outdoors at the event.

const express = require('express');
const router = express.Router();
const { getEventDayForecast } = require('../services/weather');

// GET /weather/forecast?lat=6.2196&lng=125.0693&date=2026-09-05
// Public — same trust level as /quotation/preview, it's just informational.
// If lat/lng are omitted, falls back to the business's own coordinates
// (BUSINESS_LAT/BUSINESS_LNG in .env) — useful for a pickup-only booking
// where there's no delivery address to geocode yet.
router.get('/weather/forecast', async (req, res) => {
  const { date } = req.query;
  const lat = req.query.lat ? Number(req.query.lat) : Number(process.env.BUSINESS_LAT);
  const lng = req.query.lng ? Number(req.query.lng) : Number(process.env.BUSINESS_LNG);

  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'Query param "date" is required as YYYY-MM-DD' });
  }
  if (Number.isNaN(lat) || Number.isNaN(lng)) {
    return res.status(400).json({ error: 'lat/lng not provided and BUSINESS_LAT/BUSINESS_LNG are not set in .env' });
  }

  try {
    const forecast = await getEventDayForecast(lat, lng, date);
    res.json(forecast);
  } catch (err) {
    console.error('Weather forecast failed:', err);
    // Never break booking flow over a weather-provider hiccup — degrade gracefully.
    res.status(200).json({ available: false, reason: 'Weather forecast temporarily unavailable.' });
  }
});

module.exports = router;
