import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GeoPoint, RouteEstimate, RoutingProvider } from './routing.provider';

export function haversineDistanceMeters(a: GeoPoint, b: GeoPoint): number {
  const R = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h =
    sinLat * sinLat + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLng * sinLng;
  return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(h))));
}

@Injectable()
export class OsrmRoutingService implements RoutingProvider {
  private readonly logger = new Logger(OsrmRoutingService.name);

  constructor(private readonly configService: ConfigService) {}

  async getRoute(origin: GeoPoint, destination: GeoPoint): Promise<RouteEstimate> {
    const baseUrl = this.configService.get<string>('OSRM_BASE_URL')?.trim();
    if (!baseUrl) {
      return this.fallbackEstimate(origin, destination);
    }

    const url =
      `${baseUrl.replace(/\/$/, '')}/route/v1/driving/` +
      `${origin.lng},${origin.lat};${destination.lng},${destination.lat}` +
      `?overview=full&geometries=polyline`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) {
        this.logger.warn(`OSRM returned HTTP ${response.status}; using labeled fallback estimate`);
        return this.fallbackEstimate(origin, destination);
      }
      const data = (await response.json()) as {
        code?: string;
        routes?: Array<{ distance: number; duration: number; geometry?: string }>;
      };
      const route = data.routes?.[0];
      if (data.code !== 'Ok' || !route) {
        this.logger.warn(`OSRM response invalid (${data.code}); using labeled fallback estimate`);
        return this.fallbackEstimate(origin, destination);
      }
      return {
        distanceMeters: Math.round(route.distance),
        durationSeconds: Math.round(route.duration),
        polyline: route.geometry ?? null,
        source: 'osrm',
      };
    } catch (err) {
      this.logger.warn(
        `OSRM unreachable (${err instanceof Error ? err.message : 'error'}); using labeled fallback estimate`,
      );
      return this.fallbackEstimate(origin, destination);
    } finally {
      clearTimeout(timeout);
    }
  }

  private fallbackEstimate(origin: GeoPoint, destination: GeoPoint): RouteEstimate {
    const straightMeters = haversineDistanceMeters(origin, destination);
    // Conservative Pune urban road factor (1.28x) at ~24 km/h (6.67 m/s)
    const roadMeters = Math.round(straightMeters * 1.28);
    const durationSeconds = Math.max(60, Math.round(roadMeters / 6.67));
    return {
      distanceMeters: roadMeters,
      durationSeconds,
      polyline: null,
      source: 'haversine_fallback',
    };
  }
}
