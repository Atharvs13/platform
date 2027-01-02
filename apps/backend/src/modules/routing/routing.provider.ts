export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface RouteEstimate {
  distanceMeters: number;
  durationSeconds: number;
  polyline: string | null;
  source: 'osrm' | 'haversine_fallback';
}

export const ROUTING_PROVIDER = 'ROUTING_PROVIDER';

export interface RoutingProvider {
  getRoute(origin: GeoPoint, destination: GeoPoint): Promise<RouteEstimate>;
}
