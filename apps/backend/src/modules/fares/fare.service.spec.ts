import { ConfigService } from '@nestjs/config';
import { FareService } from './fare.service';

describe('FareService (unit)', () => {
  const configService = {
    get: jest.fn((_key: string, def: unknown) => def),
  } as unknown as ConfigService;

  const fareService = new FareService(configService);

  it('calculates solo ride fare at ₹100 with platform fee & driver payout', () => {
    const res = fareService.calculateSoloFare('p1', 6200);
    expect(res.totalFareInr).toBe(100);
    expect(res.platformFeeInr).toBe(15);
    expect(res.driverPayoutInr).toBe(85);
    expect(res.passengerShares[0].fareInr).toBe(100);
    expect(res.explanation).toContain('₹100');
  });

  it('calculates equal-distance shared ride for two passengers at ₹60 each', () => {
    const res = fareService.calculateSharedFare([
      { passengerId: 'p1', soloDistanceMeters: 6000 },
      { passengerId: 'p2', soloDistanceMeters: 6100 },
    ]);
    expect(res.totalFareInr).toBe(120);
    expect(res.platformFeeInr).toBe(20);
    expect(res.driverPayoutInr).toBe(100);
    expect(res.passengerShares.map((s) => s.fareInr)).toEqual([60, 60]);
  });

  it('allocates unequal-distance shared fares proportionally with exact sum invariant', () => {
    const res = fareService.calculateSharedFare([
      { passengerId: 'short', soloDistanceMeters: 2000 },
      { passengerId: 'long', soloDistanceMeters: 6000 },
    ]);
    const sum = res.passengerShares.reduce((s, p) => s + p.fareInr, 0);
    expect(sum).toBe(res.totalFareInr);
    expect(res.passengerShares[0].fareInr).toBe(30);
    expect(res.passengerShares[1].fareInr).toBe(90);
    expect(res.explanation).toContain('unequal-distance');
  });
});
