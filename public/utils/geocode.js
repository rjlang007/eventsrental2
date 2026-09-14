// Section 4: "Delivery zone/fee calculator based on mapped address."
// Uses OpenStreetMap's Nominatim (nominatim.openstreetmap.org) - free,
// no API key required, subject to their usage policy (max ~1 req/sec,
// requires a descriptive User-Agent). Fine for a small operator's booking
// volume; swap for a paid geocoder (Google/Mapbox) if volume grows and you
// want higher rate limits or better address-matching accuracy.
//
// NOTE: this file could not be live-tested in the build sandbox (outbound
// network is allowlisted to package registries only), so the request/response
// handling below follows Nominatim's documented API contract but hasn't been
// exercised against the live service - verify it once deployed with real
// network access before relying on it for pricing.

const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';

async function geocodeAddress(address) {
  const url = `${NOMINATIM_URL}?format=json&limit=1&q=${encodeURIComponent(address)}`;
  const res = await fetch(url, {
    headers: {
      // Nominatim's usage policy requires a real identifying User-Agent.
      'User-Agent': process.env.GEOCODER_USER_AGENT || 'rental-system/1.0 (contact: set GEOCODER_USER_AGENT in .env)',
    },
  });
  if (!res.ok) throw new Error(`Geocoding request failed: ${res.status}`);

  const results = await res.json();
  if (!results.length) return null;

  return { latitude: Number(results[0].lat), longitude: Number(results[0].lon), display_name: results[0].display_name };
}

// Haversine formula - great-circle distance between two lat/lng points, in km.
function haversineDistanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371; // Earth's radius in km
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

module.exports = { geocodeAddress, haversineDistanceKm };
