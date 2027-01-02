import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FareService } from '../fares/fare.service';
import { BookingsService } from './bookings.service';

describe('BookingsService (unit)', () => {
  const fareService = new FareService({
    get: jest.fn((_k: string, d: unknown) => d),
  } as unknown as ConfigService);

  const mockRouting = {
    getRoute: jest.fn().mockResolvedValue({
      distanceMeters: 6200,
      durationSeconds: 950,
      polyline: 'poly',
      source: 'osrm',
    }),
  };

  const mockQr = {
    connect: jest.fn(),
    startTransaction: jest.fn(),
    commitTransaction: jest.fn(),
    rollbackTransaction: jest.fn(),
    release: jest.fn(),
    query: jest.fn(),
  };

  const mockDataSource = {
    createQueryRunner: jest.fn().mockReturnValue(mockQr),
    query: jest.fn(),
  };

  let service: BookingsService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new BookingsService(mockDataSource as never, fareService, mockRouting);
  });

  it('rejects duplicate active ride request for same passenger', async () => {
    mockQr.query
      .mockResolvedValueOnce([{ id: 'pp-1', user_id: 'u-1', women_only_preference: false }])
      .mockResolvedValueOnce([{ id: 'ride-existing', status: 'matching' }]);

    await expect(
      service.requestRide('u-1', {
        rideMode: 'shared',
        pickup: { lat: 18.5018, lng: 73.8636, label: 'Swargate' },
        drop: { lat: 18.4529, lng: 73.8548, label: 'Katraj' },
      }),
    ).rejects.toThrow(ConflictException);
    expect(mockQr.rollbackTransaction).toHaveBeenCalled();
  });

  it('creates ride, ride_passenger, fare_breakdown and ride_events atomically', async () => {
    mockQr.query
      .mockResolvedValueOnce([{ id: 'pp-1', user_id: 'u-1', women_only_preference: true }]) // profile
      .mockResolvedValueOnce([]) // no active ride
      .mockResolvedValueOnce([{ id: 'req-1' }]) // insert ride_requests
      .mockResolvedValueOnce([
        {
          id: 'ride-1',
          ride_type: 'shared',
          status: 'matching',
          max_seats: 3,
          occupied_seats: 1,
          women_only_locked: true,
          created_at: new Date(),
        },
      ]) // insert rides
      .mockResolvedValue([]); // ride_passengers, fare_breakdowns, ride_events

    const res = await service.requestRide('u-1', {
      rideMode: 'shared',
      pickup: { lat: 18.5018, lng: 73.8636, label: 'Swargate' },
      drop: { lat: 18.4529, lng: 73.8548, label: 'Katraj' },
    });

    expect(res.ride.id).toBe('ride-1');
    expect(res.ride.status).toBe('matching');
    expect(res.ride.womenOnly).toBe(true);
    expect(res.fareBreakdown.totalFareInr).toBe(100);
    expect(mockQr.commitTransaction).toHaveBeenCalled();
  });

  it('masks co-passenger full name and exact addresses from fellow passengers', async () => {
    mockDataSource.query
      .mockResolvedValueOnce([{ id: 'ride-1', ride_type: 'shared', status: 'matching', driver_id: null }])
      .mockResolvedValueOnce([
        {
          passenger_id: 'pp-1',
          user_id: 'u-1',
          full_name: 'Aarav Kulkarni',
          gender: 'male',
          pickup_order: 1,
          drop_order: 1,
          status: 'confirmed',
          individual_fare_inr: '60',
          pickup_label: 'Flat 12, Swargate Gate',
          drop_label: 'Katraj Chowk',
        },
        {
          passenger_id: 'pp-2',
          user_id: 'u-2',
          full_name: 'Priya Deshmukh',
          gender: 'female',
          pickup_order: 2,
          drop_order: 2,
          status: 'confirmed',
          individual_fare_inr: '60',
          pickup_label: 'Secret Home Address 42',
          drop_label: 'Private Office Gate',
        },
      ])
      .mockResolvedValueOnce([{ total_fare_inr: '120' }]);

    const res = await service.getRideDetailsForUser('ride-1', 'u-1', 'passenger');
    expect(res.passengers[0].pickupLabel).toBe('Flat 12, Swargate Gate');
    expect(res.passengers[0].isSelf).toBe(true);
    expect(res.passengers[1].displayName).toBe('Priya');
    expect(res.passengers[1].isSelf).toBe(false);
    expect(res.passengers[1].pickupLabel).toBe('Co-passenger pickup stop');
    expect(res.passengers[1].dropLabel).toBe('Co-passenger drop stop');
    // no gender, profile ids or internal columns leak to a fellow passenger
    const json = JSON.stringify(res);
    for (const leaked of ['gender', 'pp-2', 'Deshmukh', 'Secret Home', 'is_simulated', 'driver_id']) {
      expect(json).not.toContain(leaked);
    }
  });

  it('returns 404 (not 403) to non-members so ride ids cannot be probed', async () => {
    mockDataSource.query
      .mockResolvedValueOnce([{ id: 'ride-1', ride_type: 'solo', status: 'matching', driver_id: null }])
      .mockResolvedValueOnce([
        {
          passenger_id: 'pp-1',
          user_id: 'u-1',
          full_name: 'Aarav Kulkarni',
          gender: 'male',
          pickup_order: 1,
          drop_order: 1,
          status: 'confirmed',
          individual_fare_inr: '100',
          pickup_label: 'Swargate',
          drop_label: 'Katraj',
        },
      ]);

    await expect(service.getRideDetailsForUser('ride-1', 'intruder', 'passenger')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('prevents cancelling an already completed ride', async () => {
    mockQr.query
      .mockResolvedValueOnce([{ id: 'pp-1', user_id: 'u-1', women_only_preference: false }])
      .mockResolvedValueOnce([{ id: 'ride-1', status: 'completed' }])
      .mockResolvedValueOnce([{ id: 'rp-1', ride_request_id: 'req-1', status: 'confirmed' }]);

    await expect(service.cancelRide('u-1', 'ride-1', {})).rejects.toThrow(ConflictException);
    expect(mockQr.rollbackTransaction).toHaveBeenCalled();
  });

  it('does not let a passenger cancel a trip that is already in progress', async () => {
    mockQr.query
      .mockResolvedValueOnce([{ id: 'pp-1', user_id: 'u-1', women_only_preference: false }])
      .mockResolvedValueOnce([{ id: 'ride-1', status: 'in_progress' }])
      .mockResolvedValueOnce([{ id: 'rp-1', ride_request_id: 'req-1', status: 'confirmed' }]);

    await expect(service.cancelRide('u-1', 'ride-1', {})).rejects.toThrow(/in_progress/);
    expect(mockQr.commitTransaction).not.toHaveBeenCalled();
    expect(mockQr.rollbackTransaction).toHaveBeenCalled();
  });

  it('returns 404 when cancelling a ride the caller is not a member of', async () => {
    mockQr.query
      .mockResolvedValueOnce([{ id: 'pp-9', user_id: 'u-9', women_only_preference: false }])
      .mockResolvedValueOnce([{ id: 'ride-1', status: 'matching' }])
      .mockResolvedValueOnce([]); // no ride_passengers row for this caller

    await expect(service.cancelRide('u-9', 'ride-1', {})).rejects.toThrow(NotFoundException);
    expect(mockQr.commitTransaction).not.toHaveBeenCalled();
  });

  it('cancelling one passenger of a shared ride leaves the ride active for the others', async () => {
    mockQr.query
      .mockResolvedValueOnce([{ id: 'pp-1', user_id: 'u-1', women_only_preference: false }])
      .mockResolvedValueOnce([{ id: 'ride-1', status: 'offered' }])
      .mockResolvedValueOnce([{ id: 'rp-1', ride_request_id: 'req-1', status: 'confirmed' }])
      .mockResolvedValueOnce([]) // cancel own ride_passengers row
      .mockResolvedValueOnce([]) // cancel own ride_request
      .mockResolvedValueOnce([{ n: 1 }]) // one other confirmed passenger remains
      .mockResolvedValue([]);

    const res = await service.cancelRide('u-1', 'ride-1', { reason: 'Running late' });

    expect(res.status).toBe('offered');
    const sql = mockQr.query.mock.calls.map((c) => String(c[0]));
    expect(sql.some((q) => q.includes("SET status = 'cancelled'") && q.includes('UPDATE rides'))).toBe(false);
    expect(sql.some((q) => q.includes('occupied_seats'))).toBe(true);
    expect(mockQr.commitTransaction).toHaveBeenCalled();
  });

  it('cancels the whole ride when the last passenger leaves', async () => {
    mockQr.query
      .mockResolvedValueOnce([{ id: 'pp-1', user_id: 'u-1', women_only_preference: false }])
      .mockResolvedValueOnce([{ id: 'ride-1', status: 'matching' }])
      .mockResolvedValueOnce([{ id: 'rp-1', ride_request_id: 'req-1', status: 'confirmed' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ n: 0 }])
      .mockResolvedValue([]);

    const res = await service.cancelRide('u-1', 'ride-1', {});
    expect(res).toEqual({ rideId: 'ride-1', status: 'cancelled', reason: 'Cancelled by passenger' });
  });

  it('maps the database unique-violation backstop to 409 Conflict', async () => {
    const uniqueViolation = Object.assign(new Error('duplicate key'), { code: '23505' });
    mockQr.query
      .mockResolvedValueOnce([{ id: 'pp-1', user_id: 'u-1', women_only_preference: false }])
      .mockResolvedValueOnce([]) // app-level check sees nothing (race)
      .mockRejectedValueOnce(uniqueViolation); // DB index catches the duplicate

    await expect(
      service.requestRide('u-1', {
        rideMode: 'solo',
        pickup: { lat: 18.5793, lng: 73.9089, label: 'Airport' },
        drop: { lat: 18.5018, lng: 73.8636, label: 'Swargate' },
      }),
    ).rejects.toThrow(ConflictException);
    expect(mockQr.rollbackTransaction).toHaveBeenCalled();
  });

  it('locks the passenger profile row to serialise concurrent requests', async () => {
    mockQr.query
      .mockResolvedValueOnce([{ id: 'pp-1', user_id: 'u-1', women_only_preference: false }])
      .mockResolvedValueOnce([{ id: 'ride-existing', status: 'matching' }]);
    await expect(
      service.requestRide('u-1', {
        rideMode: 'solo',
        pickup: { lat: 18.5793, lng: 73.9089, label: 'Airport' },
        drop: { lat: 18.5018, lng: 73.8636, label: 'Swargate' },
      }),
    ).rejects.toThrow(ConflictException);
    expect(String(mockQr.query.mock.calls[0][0])).toContain('FOR UPDATE');
  });

  it.each([
    ['identical points', { lat: 18.5018, lng: 73.8636 }],
    ['points ~50 m apart', { lat: 18.50225, lng: 73.8636 }],
  ])('rejects a trip with %s before touching the database', async (_n, dropPoint) => {
    await expect(
      service.requestRide('u-1', {
        rideMode: 'solo',
        pickup: { lat: 18.5018, lng: 73.8636, label: 'Swargate' },
        drop: { ...dropPoint, label: 'Nearby' },
      }),
    ).rejects.toThrow(BadRequestException);
    expect(mockDataSource.createQueryRunner).not.toHaveBeenCalled();
  });

  it('returns camelCase history with pagination metadata and no internal columns', async () => {
    const row = (i: number) => ({
      id: `ride-${i}`,
      ride_type: 'solo',
      status: 'completed',
      cancellation_reason: null,
      created_at: new Date('2027-01-01T10:00:00Z'),
      started_at: null,
      completed_at: null,
      individual_fare_inr: '100.00',
      pickup_label: 'A',
      drop_label: 'B',
      estimated_distance_m: 6000,
    });
    mockDataSource.query
      .mockResolvedValueOnce([{ id: 'pp-1' }])
      .mockResolvedValueOnce([row(1), row(2), row(3)]); // limit 2 -> 3 fetched => hasMore

    const res = await service.getRideHistory('u-1', 2, 0);

    expect(res.rides).toHaveLength(2);
    expect(res.rides[0]).toEqual(expect.objectContaining({ id: 'ride-1', fareInr: 100, rideType: 'solo' }));
    expect(res.pagination).toEqual({ limit: 2, offset: 0, hasMore: true });
    expect(Object.keys(res.rides[0])).not.toContain('ride_type');
    // the caller's profile id — not a client-supplied value — scopes the query
    expect(mockDataSource.query.mock.calls[1][1][0]).toBe('pp-1');
  });

  it('allows explicit passenger conversion from shared to solo only with single member', async () => {
    mockQr.query
      .mockResolvedValueOnce([{ id: 'pp-1', user_id: 'u-1', women_only_preference: false }])
      .mockResolvedValueOnce([{ id: 'ride-1', ride_type: 'shared', status: 'matching' }])
      .mockResolvedValueOnce([{ passenger_id: 'pp-1', estimated_distance_m: 6000 }])
      .mockResolvedValue([]);

    const res = await service.handleNoMatchDecision('u-1', 'ride-1', {
      decision: 'convert_to_solo',
    });
    expect('rideType' in res && res.rideType).toBe('solo');
    expect(mockQr.commitTransaction).toHaveBeenCalled();
  });

  it('tags SOS alerts clearly as demo', async () => {
    mockQr.query
      .mockResolvedValueOnce([{ id: 'pp-1', user_id: 'u-1', women_only_preference: false }])
      .mockResolvedValueOnce([{ ok: 1 }])
      .mockResolvedValueOnce([{ id: 'sos-1', ride_id: 'ride-1', status: 'active', is_demo: true }])
      .mockResolvedValueOnce([]);

    const res = await service.triggerSos('u-1', 'ride-1', { lat: 18.49, lng: 73.86 });
    expect(res.alert.is_demo).toBe(true);
    expect(res.disclaimer).toContain('NOT a real emergency service');
  });
});
