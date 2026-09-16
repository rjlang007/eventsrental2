// Delivery route optimization - plans an efficient stop order for a
// delivery staff member's day, starting and ending at the shop.
//
// This is deliberately a lightweight heuristic (nearest-neighbor + 2-opt
// improvement), not an exact TSP solver - for the handful of stops a small
// rental business does per day (realistically well under ~20), this gets
// within a few percent of optimal and runs in microseconds, which matters
// more here than provable optimality.
//
// Pure functions, no DB access - kept separate from routes/staff.js so the
// math can be unit-tested on its own (see tests/unit/routeOptimizer.test.js).

const EARTH_RADIUS_KM = 6371;

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

// Great-circle distance between two lat/lng points, in kilometers.
function haversineKm(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Total distance of a route that starts at `depot`, visits `stops` in
// order, and returns to `depot`.
function routeDistanceKm(depot, stops) {
  if (!stops.length) return 0;
  let total = haversineKm(depot, stops[0]);
  for (let i = 0; i < stops.length - 1; i++) {
    total += haversineKm(stops[i], stops[i + 1]);
  }
  total += haversineKm(stops[stops.length - 1], depot);
  return total;
}

// Greedy nearest-neighbor construction: repeatedly jump to whichever
// remaining stop is closest to the current position, starting from depot.
function nearestNeighborOrder(depot, stops) {
  const remaining = stops.slice();
  const ordered = [];
  let current = depot;
  while (remaining.length) {
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const d = haversineKm(current, remaining[i]);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    const [next] = remaining.splice(bestIdx, 1);
    ordered.push(next);
    current = next;
  }
  return ordered;
}

// 2-opt local search: repeatedly try reversing a segment of the route if
// doing so shortens the total distance, until no improving swap is found
// (or maxIterations is hit - a safety valve for larger stop counts).
function twoOptImprove(depot, order, maxIterations = 200) {
  let best = order.slice();
  let bestDist = routeDistanceKm(depot, best);
  let improved = true;
  let iterations = 0;

  while (improved && iterations < maxIterations) {
    improved = false;
    iterations++;
    for (let i = 0; i < best.length - 1; i++) {
      for (let j = i + 1; j < best.length; j++) {
        const candidate = best.slice(0, i).concat(best.slice(i, j + 1).reverse(), best.slice(j + 1));
        const candidateDist = routeDistanceKm(depot, candidate);
        if (candidateDist < bestDist - 1e-9) {
          best = candidate;
          bestDist = candidateDist;
          improved = true;
        }
      }
    }
  }
  return { order: best, distanceKm: bestDist };
}

// Main entry point. `stops` is an array of { lat, lng, ...anything-else }.
// Entries missing lat/lng are carried along but excluded from the
// optimization (appended at the end in their original relative order) so a
// booking with a bad/missing geocode never disappears from the plan - the
// admin still needs to know it has to be handled, just not automatically
// sequenced.
function optimizeRoute(depot, stops) {
  const geocoded = stops.filter((s) => s.lat != null && s.lng != null);
  const ungeocoded = stops.filter((s) => s.lat == null || s.lng == null);

  if (!geocoded.length) {
    return { order: [...ungeocoded], distanceKm: 0, skipped: ungeocoded.length };
  }

  const nn = nearestNeighborOrder(depot, geocoded);
  const { order, distanceKm } = twoOptImprove(depot, nn);

  return { order: [...order, ...ungeocoded], distanceKm, skipped: ungeocoded.length };
}

module.exports = { haversineKm, routeDistanceKm, nearestNeighborOrder, twoOptImprove, optimizeRoute };
