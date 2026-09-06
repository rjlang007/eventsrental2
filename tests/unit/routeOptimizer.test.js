const { haversineKm, routeDistanceKm, optimizeRoute } = require('../../services/routeOptimizer');

describe('haversineKm', () => {
  test('distance from a point to itself is 0', () => {
    const p = { lat: 6.1164, lng: 125.1716 };
    expect(haversineKm(p, p)).toBeCloseTo(0, 6);
  });

  test('matches a known approximate distance (Gen San to Davao, ~150km)', () => {
    const gensan = { lat: 6.1164, lng: 125.1716 };
    const davao = { lat: 7.1907, lng: 125.4553 };
    const d = haversineKm(gensan, davao);
    expect(d).toBeGreaterThan(110);
    expect(d).toBeLessThan(160);
  });
});

describe('routeDistanceKm', () => {
  test('is 0 for no stops', () => {
    expect(routeDistanceKm({ lat: 0, lng: 0 }, [])).toBe(0);
  });

  test('is depot->stop->depot round trip for a single stop', () => {
    const depot = { lat: 0, lng: 0 };
    const stop = { lat: 0, lng: 1 };
    const d = routeDistanceKm(depot, [stop]);
    // Round trip should be roughly double the one-way distance.
    expect(d).toBeCloseTo(2 * haversineKm(depot, stop), 6);
  });
});

describe('optimizeRoute', () => {
  const depot = { lat: 6.1164, lng: 125.1716 };

  test('returns stops in a shorter or equal-length order than the naive input order', () => {
    // Deliberately scrambled so the naive (input) order zig-zags across the map.
    const stops = [
      { booking_id: 1, lat: 6.20, lng: 125.10, name: 'far-north' },
      { booking_id: 2, lat: 6.10, lng: 125.20, name: 'near-depot-ish' },
      { booking_id: 3, lat: 6.25, lng: 125.05, name: 'far-northwest' },
      { booking_id: 4, lat: 6.05, lng: 125.25, name: 'south-east' },
    ];
    const naiveDistance = routeDistanceKm(depot, stops);
    const { order, distanceKm, skipped } = optimizeRoute(depot, stops);

    expect(skipped).toBe(0);
    expect(order).toHaveLength(stops.length);
    expect(distanceKm).toBeLessThanOrEqual(naiveDistance + 1e-6);
    // Every original stop must still be present exactly once.
    expect(order.map((s) => s.booking_id).sort()).toEqual(stops.map((s) => s.booking_id).sort());
  });

  test('carries ungeocoded stops along without breaking, appended at the end', () => {
    const stops = [
      { booking_id: 1, lat: 6.20, lng: 125.10 },
      { booking_id: 2, lat: null, lng: null },
      { booking_id: 3, lat: 6.10, lng: 125.20 },
    ];
    const { order, skipped } = optimizeRoute(depot, stops);
    expect(skipped).toBe(1);
    expect(order).toHaveLength(3);
    expect(order[order.length - 1].booking_id).toBe(2);
  });

  test('handles an entirely ungeocoded stop list without throwing', () => {
    const stops = [{ booking_id: 1, lat: null, lng: null }];
    const { order, distanceKm, skipped } = optimizeRoute(depot, stops);
    expect(skipped).toBe(1);
    expect(distanceKm).toBe(0);
    expect(order).toHaveLength(1);
  });
});
