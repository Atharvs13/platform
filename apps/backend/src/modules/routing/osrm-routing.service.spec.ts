import { ConfigService } from '@nestjs/config';
import { haversineDistanceMeters, OsrmRoutingService } from './osrm-routing.service';

describe('OsrmRoutingService (unit)', () => {
  const swargate = { lat: 18.5018, lng: 73.8636 };
  const katraj = { lat: 18.4529, lng: 73.8548 };

  it('computes realistic Swargate->Katraj haversine distance (~5.5km)', () => {
    const meters = haversineDistanceMeters(swargate, katraj);
    expect(meters).toBeGreaterThan(5000);
    expect(meters).toBeLessThan(6200);
  });

  it('returns labeled haversine_fallback when OSRM_BASE_URL is not configured', async () => {
    const cfg = { get: jest.fn().mockReturnValue('') } as unknown as ConfigService;
    const svc = new OsrmRoutingService(cfg);
    const res = await svc.getRoute(swargate, katraj);
    expect(res.source).toBe('haversine_fallback');
    expect(res.polyline).toBeNull();
    expect(res.distanceMeters).toBeGreaterThan(6000);
  });

  it('parses real OSRM response and tags source as osrm', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        code: 'Ok',
        routes: [{ distance: 6420.4, duration: 980.2, geometry: 'encoded_poly' }],
      }),
    }) as unknown as typeof fetch;

    try {
      const cfg = { get: jest.fn().mockReturnValue('http://osrm.local:5000') } as unknown as ConfigService;
      const svc = new OsrmRoutingService(cfg);
      const res = await svc.getRoute(swargate, katraj);
      expect(res.source).toBe('osrm');
      expect(res.distanceMeters).toBe(6420);
      expect(res.durationSeconds).toBe(980);
      expect(res.polyline).toBe('encoded_poly');
    } finally {
      global.fetch = originalFetch;
    }
  });
});
