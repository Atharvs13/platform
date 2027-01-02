import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource, QueryRunner } from 'typeorm';
import { FareService } from '../fares/fare.service';
import { ROUTING_PROVIDER, RoutingProvider } from '../routing/routing.provider';
import {
  CancelRideDto,
  EstimateRideDto,
  NoMatchDecisionDto,
  RequestRideDto,
  SosAlertDto,
  UpdatePassengerProfileDto,
} from './dto/booking.dto';
import { haversineDistanceMeters } from '../routing/osrm-routing.service';
import { RideLifecycleState, RideStateMachine } from './ride-state-machine';

/** Pickup and drop closer than this are treated as the same point (no real trip). */
export const MIN_TRIP_DISTANCE_M = 200;

const OPEN_RIDE_STATUSES_SQL = `'requested', 'matching', 'offered', 'assigned', 'in_progress'`;

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505';
}

@Injectable()
export class BookingsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly fareService: FareService,
    @Inject(ROUTING_PROVIDER) private readonly routingProvider: RoutingProvider,
  ) {}

  async getPassengerProfile(userId: string) {
    const rows = await this.dataSource.query(
      `SELECT u.id AS user_id, u.full_name, u.phone_masked, u.gender, u.is_active, u.is_simulated,
              pp.id AS passenger_profile_id, pp.women_only_preference, pp.emergency_contact_masked,
              pp.rating, pp.total_rides
       FROM users u
       INNER JOIN passenger_profiles pp ON pp.user_id = u.id
       WHERE u.id = $1
       LIMIT 1`,
      [userId],
    );
    if (!rows[0]) {
      throw new NotFoundException('Passenger profile not found');
    }
    return rows[0];
  }

  async updatePassengerProfile(userId: string, dto: UpdatePassengerProfileDto) {
    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();
    try {
      const profile = await this.getPassengerProfileRow(qr, userId);

      if (dto.fullName !== undefined || dto.gender !== undefined) {
        await qr.query(
          `UPDATE users
           SET full_name = COALESCE($2, full_name),
               gender = COALESCE($3, gender),
               updated_at = NOW()
           WHERE id = $1`,
          [userId, dto.fullName?.trim() ?? null, dto.gender ?? null],
        );
      }

      if (dto.womenOnlyPreference !== undefined) {
        await qr.query(
          `UPDATE passenger_profiles
           SET women_only_preference = $2,
               updated_at = NOW()
           WHERE id = $1`,
          [profile.id, dto.womenOnlyPreference],
        );
      }

      await qr.commitTransaction();
      return this.getPassengerProfile(userId);
    } catch (err) {
      await qr.rollbackTransaction();
      throw err;
    } finally {
      await qr.release();
    }
  }

  async estimateRide(userId: string, dto: EstimateRideDto) {
    this.assertValidTrip(dto.pickup, dto.drop);
    const route = await this.routingProvider.getRoute(
      { lat: dto.pickup.lat, lng: dto.pickup.lng },
      { lat: dto.drop.lat, lng: dto.drop.lng },
    );

    const soloFare = this.fareService.calculateSoloFare(userId, route.distanceMeters);
    const sharedFare = this.fareService.calculateSharedFare([
      { passengerId: userId, soloDistanceMeters: route.distanceMeters },
      { passengerId: 'co_passenger_preview', soloDistanceMeters: route.distanceMeters },
    ]);

    return {
      pickup: dto.pickup,
      drop: dto.drop,
      distanceMeters: route.distanceMeters,
      durationSeconds: route.durationSeconds,
      polyline: route.polyline,
      routingSource: route.source,
      options: {
        solo: {
          fareInr: soloFare.totalFareInr,
          platformFeeInr: soloFare.platformFeeInr,
          driverPayoutInr: soloFare.driverPayoutInr,
          explanation: soloFare.explanation,
        },
        shared: {
          perPassengerFareInr: sharedFare.passengerShares[0].fareInr,
          totalPoolFareInr: sharedFare.totalFareInr,
          platformFeeInr: sharedFare.platformFeeInr,
          driverPayoutInr: sharedFare.driverPayoutInr,
          explanation: sharedFare.explanation,
        },
      },
    };
  }

  async requestRide(userId: string, dto: RequestRideDto, correlationId?: string) {
    this.assertValidTrip(dto.pickup, dto.drop);
    const route = await this.routingProvider.getRoute(
      { lat: dto.pickup.lat, lng: dto.pickup.lng },
      { lat: dto.drop.lat, lng: dto.drop.lng },
    );

    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();

    try {
      // Serialise concurrent requests from the same passenger on their profile row.
      const profile = await this.getPassengerProfileRow(qr, userId, true);

      // Ensure passenger doesn't already have an active ride
      const activeExisting = await qr.query(
        `SELECT r.id, r.status
         FROM rides r
         INNER JOIN ride_passengers rp ON rp.ride_id = r.id
         WHERE rp.passenger_id = $1
           AND rp.status IN ('confirmed', 'picked_up')
           AND r.status IN (${OPEN_RIDE_STATUSES_SQL})
         LIMIT 1`,
        [profile.id],
      );
      if (activeExisting[0]) {
        throw new ConflictException(
          `Passenger already has an active ride (${activeExisting[0].id}) in status ${activeExisting[0].status}`,
        );
      }

      const womenOnly = Boolean(dto.womenOnly ?? profile.women_only_preference);
      const maxSeats = dto.rideMode === 'solo' ? 1 : 3;

      // 1. Insert RideRequest
      const reqRes = await qr.query(
        `INSERT INTO ride_requests (
           passenger_id, ride_mode, women_only,
           pickup_location, pickup_label, drop_location, drop_label,
           route_polyline, estimated_distance_m, estimated_duration_s,
           status, is_simulated
         )
         VALUES (
           $1, $2, $3,
           ST_SetSRID(ST_MakePoint($4, $5), 4326)::geography, $6,
           ST_SetSRID(ST_MakePoint($7, $8), 4326)::geography, $9,
           $10, $11, $12,
           'matching', false
         )
         RETURNING id`,
        [
          profile.id,
          dto.rideMode,
          womenOnly,
          dto.pickup.lng,
          dto.pickup.lat,
          dto.pickup.label,
          dto.drop.lng,
          dto.drop.lat,
          dto.drop.label,
          route.polyline,
          route.distanceMeters,
          route.durationSeconds,
        ],
      );
      const rideRequestId = reqRes[0].id;

      // 2. Calculate initial fare breakdown (solo fare guaranteed until a co-passenger explicitly accepts)
      const soloFare = this.fareService.calculateSoloFare(profile.id, route.distanceMeters);

      // 3. Create Ride in 'requested', then transition via state machine to 'matching'
      RideStateMachine.assertTransition('requested', 'matching');
      const rideRes = await qr.query(
        `INSERT INTO rides (
           ride_type, status, max_seats, occupied_seats, women_only_locked,
           total_fare_inr, is_simulated
         )
         VALUES ($1, 'matching', $2, 1, $3, $4, false)
         RETURNING id, ride_type, status, max_seats, occupied_seats, women_only_locked, total_fare_inr, created_at`,
        [dto.rideMode, maxSeats, womenOnly, soloFare.totalFareInr],
      );
      const ride = rideRes[0];

      // 4. Add requesting passenger to RidePassengers
      await qr.query(
        `INSERT INTO ride_passengers (
           ride_id, passenger_id, ride_request_id, pickup_order, drop_order,
           pickup_location, drop_location, status, individual_fare_inr
         )
         VALUES (
           $1, $2, $3, 1, 1,
           ST_SetSRID(ST_MakePoint($4, $5), 4326)::geography,
           ST_SetSRID(ST_MakePoint($6, $7), 4326)::geography,
           'confirmed', $8
         )`,
        [
          ride.id,
          profile.id,
          rideRequestId,
          dto.pickup.lng,
          dto.pickup.lat,
          dto.drop.lng,
          dto.drop.lat,
          soloFare.totalFareInr,
        ],
      );

      // 5. Persist initial FareBreakdown
      await qr.query(
        `INSERT INTO fare_breakdowns (
           ride_id, total_fare_inr, platform_fee_inr, driver_payout_inr,
           pricing_rule_version, passenger_shares, explanation
         )
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
        [
          ride.id,
          soloFare.totalFareInr,
          soloFare.platformFeeInr,
          soloFare.driverPayoutInr,
          soloFare.pricingRuleVersion,
          JSON.stringify(soloFare.passengerShares),
          soloFare.explanation,
        ],
      );

      // 6. Record durable business events in RideEvents
      await this.recordRideEvent(
        qr,
        ride.id,
        'RIDE_REQUESTED',
        null,
        'requested',
        userId,
        'passenger',
        { rideMode: dto.rideMode, routingSource: route.source, womenOnly },
        correlationId,
      );
      await this.recordRideEvent(
        qr,
        ride.id,
        'MATCHING_STARTED',
        'requested',
        'matching',
        userId,
        'passenger',
        { distanceMeters: route.distanceMeters, durationSeconds: route.durationSeconds },
        correlationId,
      );

      await qr.commitTransaction();

      return {
        ride: {
          id: ride.id,
          rideType: ride.ride_type,
          status: ride.status,
          maxSeats: ride.max_seats,
          occupiedSeats: ride.occupied_seats,
          womenOnly: ride.women_only_locked,
          rideRequestId,
          distanceMeters: route.distanceMeters,
          durationSeconds: route.durationSeconds,
          routingSource: route.source,
          createdAt: ride.created_at,
        },
        fareBreakdown: soloFare,
      };
    } catch (err) {
      await qr.rollbackTransaction();
      if (isUniqueViolation(err)) {
        // Backstop: uq_ride_requests_one_open_per_passenger
        throw new ConflictException('Passenger already has an active ride request');
      }
      throw err;
    } finally {
      await qr.release();
    }
  }

  async getActiveRide(userId: string) {
    const profileRows = await this.dataSource.query(
      `SELECT id FROM passenger_profiles WHERE user_id = $1 LIMIT 1`,
      [userId],
    );
    if (!profileRows[0]) {
      throw new NotFoundException('Passenger profile not found');
    }
    const active = await this.dataSource.query(
      `SELECT r.id
       FROM rides r
       INNER JOIN ride_passengers rp ON rp.ride_id = r.id
       WHERE rp.passenger_id = $1
         AND rp.status IN ('confirmed', 'picked_up')
         AND r.status IN ('requested', 'matching', 'offered', 'assigned', 'in_progress')
       ORDER BY r.created_at DESC
       LIMIT 1`,
      [profileRows[0].id],
    );
    if (!active[0]) {
      return { activeRide: null };
    }
    const details = await this.getRideDetailsForUser(active[0].id, userId, 'passenger');
    return { activeRide: details };
  }

  async getRideHistory(userId: string, limit = 20, offset = 0) {
    const profileRows = await this.dataSource.query(
      `SELECT id FROM passenger_profiles WHERE user_id = $1 LIMIT 1`,
      [userId],
    );
    if (!profileRows[0]) {
      throw new NotFoundException('Passenger profile not found');
    }

    // Fetch one extra row to compute hasMore without a COUNT(*).
    const rows = await this.dataSource.query(
      `SELECT r.id, r.ride_type, r.status, r.cancellation_reason,
              r.created_at, r.started_at, r.completed_at,
              rp.individual_fare_inr,
              rr.pickup_label, rr.drop_label, rr.estimated_distance_m
       FROM ride_passengers rp
       INNER JOIN rides r ON r.id = rp.ride_id
       INNER JOIN ride_requests rr ON rr.id = rp.ride_request_id
       WHERE rp.passenger_id = $1
       ORDER BY r.created_at DESC, r.id DESC
       LIMIT $2 OFFSET $3`,
      [profileRows[0].id, limit + 1, offset],
    );

    const page = rows.slice(0, limit);
    return {
      rides: page.map(
        (r: {
          id: string;
          ride_type: string;
          status: string;
          cancellation_reason: string | null;
          created_at: Date;
          started_at: Date | null;
          completed_at: Date | null;
          individual_fare_inr: string;
          pickup_label: string;
          drop_label: string;
          estimated_distance_m: number;
        }) => ({
          id: r.id,
          rideType: r.ride_type,
          status: r.status,
          fareInr: Number(r.individual_fare_inr),
          pickupLabel: r.pickup_label,
          dropLabel: r.drop_label,
          estimatedDistanceM: r.estimated_distance_m,
          cancellationReason: r.cancellation_reason,
          createdAt: r.created_at,
          startedAt: r.started_at,
          completedAt: r.completed_at,
        }),
      ),
      pagination: { limit, offset, hasMore: rows.length > limit },
    };
  }

  async getRideDetailsForUser(rideId: string, userId: string, role: string) {
    const rideRows = await this.dataSource.query(
      `SELECT id, ride_type, status, driver_id, max_seats, occupied_seats,
              women_only_locked, total_fare_inr, cancellation_reason,
              started_at, completed_at, created_at
       FROM rides WHERE id = $1 LIMIT 1`,
      [rideId],
    );
    const ride = rideRows[0];
    if (!ride) {
      throw new NotFoundException('Ride not found');
    }

    const passengers = await this.dataSource.query(
      `SELECT rp.passenger_id, pp.user_id, u.full_name,
              rp.pickup_order, rp.drop_order, rp.status, rp.individual_fare_inr,
              rr.pickup_label, rr.drop_label
       FROM ride_passengers rp
       INNER JOIN passenger_profiles pp ON pp.id = rp.passenger_id
       INNER JOIN users u ON u.id = pp.user_id
       INNER JOIN ride_requests rr ON rr.id = rp.ride_request_id
       WHERE rp.ride_id = $1
       ORDER BY rp.pickup_order ASC`,
      [rideId],
    );

    const self = passengers.find((p: { user_id: string }) => p.user_id === userId);
    let isAssignedDriver = false;
    if (ride.driver_id && role === 'driver') {
      const driverCheck = await this.dataSource.query(
        `SELECT 1 FROM driver_profiles WHERE id = $1 AND user_id = $2 LIMIT 1`,
        [ride.driver_id, userId],
      );
      isAssignedDriver = Boolean(driverCheck[0]);
    }

    // Same 404 for "does not exist" and "not yours": ride IDs cannot be probed for existence.
    if (role !== 'admin' && !self && !isAssignedDriver) {
      throw new NotFoundException('Ride not found');
    }

    // Privacy: co-passengers see only a first name and generic stop labels — never a full name,
    // gender, profile id, phone or exact address.
    const maskedPassengers = passengers.map(
      (p: {
        passenger_id: string;
        user_id: string;
        full_name: string;
        pickup_order: number;
        drop_order: number;
        status: string;
        individual_fare_inr: string;
        pickup_label: string;
        drop_label: string;
      }) => {
        const isSelf = p.user_id === userId;
        const reveal = isSelf || role === 'admin';
        return {
          isSelf,
          displayName: reveal ? p.full_name : p.full_name.split(' ')[0] || 'Rider',
          pickupOrder: p.pickup_order,
          dropOrder: p.drop_order,
          status: p.status,
          individualFareInr: Number(p.individual_fare_inr),
          pickupLabel: reveal ? p.pickup_label : 'Co-passenger pickup stop',
          dropLabel: reveal ? p.drop_label : 'Co-passenger drop stop',
        };
      },
    );

    const fareRows = await this.dataSource.query(
      `SELECT total_fare_inr, platform_fee_inr, driver_payout_inr,
              pricing_rule_version, passenger_shares, explanation
       FROM fare_breakdowns WHERE ride_id = $1 LIMIT 1`,
      [rideId],
    );
    const fare = fareRows[0];

    return {
      ride: {
        id: ride.id,
        rideType: ride.ride_type,
        status: ride.status,
        maxSeats: ride.max_seats,
        occupiedSeats: ride.occupied_seats,
        womenOnly: ride.women_only_locked,
        totalFareInr: Number(ride.total_fare_inr),
        cancellationReason: ride.cancellation_reason,
        startedAt: ride.started_at,
        completedAt: ride.completed_at,
        createdAt: ride.created_at,
      },
      passengers: maskedPassengers,
      fareBreakdown: fare
        ? {
            totalFareInr: Number(fare.total_fare_inr),
            platformFeeInr: Number(fare.platform_fee_inr),
            driverPayoutInr: Number(fare.driver_payout_inr),
            pricingRuleVersion: fare.pricing_rule_version,
            passengerShares: (
              (fare.passenger_shares ?? []) as Array<{
                passengerId: string;
                distanceMeters: number;
                distanceShareRatio: number;
                fareInr: number;
              }>
            ).map((share) => ({
              isSelf: Boolean(self) && share.passengerId === self.passenger_id,
              distanceShareRatio: share.distanceShareRatio,
              fareInr: share.fareInr,
            })),
            explanation: fare.explanation,
          }
        : null,
    };
  }

  async handleNoMatchDecision(
    userId: string,
    rideId: string,
    dto: NoMatchDecisionDto,
    correlationId?: string,
  ) {
    if (dto.decision === 'cancel') {
      return this.cancelRide(
        userId,
        rideId,
        { reason: 'No shared match found — passenger opted to cancel free of charge' },
        correlationId,
      );
    }

    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();
    try {
      const profile = await this.getPassengerProfileRow(qr, userId);
      const rideRows = await qr.query(`SELECT * FROM rides WHERE id = $1 FOR UPDATE`, [rideId]);
      const ride = rideRows[0];
      if (!ride) throw new NotFoundException('Ride not found');

      if (ride.ride_type !== 'shared') {
        throw new BadRequestException('Ride is already a solo ride');
      }
      if (ride.status !== 'matching') {
        throw new ConflictException(`Cannot convert ride to solo from status ${ride.status}`);
      }

      const memberRows = await qr.query(
        `SELECT rp.passenger_id, rr.estimated_distance_m
         FROM ride_passengers rp
         INNER JOIN ride_requests rr ON rr.id = rp.ride_request_id
         WHERE rp.ride_id = $1 AND rp.status = 'confirmed'`,
        [rideId],
      );
      const isSelfMember = memberRows.some(
        (m: { passenger_id: string }) => m.passenger_id === profile.id,
      );
      if (!isSelfMember) {
        throw new ForbiddenException('You are not a member of this ride');
      }
      if (memberRows.length > 1) {
        throw new ConflictException('Cannot convert to solo once multiple passengers have joined');
      }

      const soloFare = this.fareService.calculateSoloFare(
        profile.id,
        memberRows[0].estimated_distance_m || 0,
      );

      await qr.query(
        `UPDATE rides
         SET ride_type = 'solo', max_seats = 1, total_fare_inr = $2, version = version + 1, updated_at = NOW()
         WHERE id = $1`,
        [rideId, soloFare.totalFareInr],
      );
      await qr.query(
        `UPDATE ride_passengers SET individual_fare_inr = $3 WHERE ride_id = $1 AND passenger_id = $2`,
        [rideId, profile.id, soloFare.totalFareInr],
      );
      await qr.query(
        `UPDATE fare_breakdowns
         SET total_fare_inr = $2, platform_fee_inr = $3, driver_payout_inr = $4,
             passenger_shares = $5::jsonb, explanation = $6
         WHERE ride_id = $1`,
        [
          rideId,
          soloFare.totalFareInr,
          soloFare.platformFeeInr,
          soloFare.driverPayoutInr,
          JSON.stringify(soloFare.passengerShares),
          soloFare.explanation,
        ],
      );
      await this.recordRideEvent(
        qr,
        rideId,
        'RIDE_CONVERTED_TO_SOLO',
        ride.status,
        ride.status,
        userId,
        'passenger',
        { explicitConsent: true, newFareInr: soloFare.totalFareInr },
        correlationId,
      );

      await qr.commitTransaction();
      return {
        rideId,
        rideType: 'solo',
        status: ride.status,
        fareBreakdown: soloFare,
      };
    } catch (err) {
      await qr.rollbackTransaction();
      throw err;
    } finally {
      await qr.release();
    }
  }

  async cancelRide(
    userId: string,
    rideId: string,
    dto: CancelRideDto,
    correlationId?: string,
  ) {
    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();
    try {
      const profile = await this.getPassengerProfileRow(qr, userId);

      const rideRows = await qr.query(`SELECT * FROM rides WHERE id = $1 FOR UPDATE`, [rideId]);
      const ride = rideRows[0];
      const member = ride
        ? await qr.query(
            `SELECT id, ride_request_id, status FROM ride_passengers
             WHERE ride_id = $1 AND passenger_id = $2 LIMIT 1`,
            [rideId, profile.id],
          )
        : [];
      // Same 404 for "no such ride" and "not your ride": no existence leak, no cross-user cancel.
      if (!ride || !member[0]) {
        throw new NotFoundException('Ride not found');
      }

      const currentState = ride.status as RideLifecycleState;
      if (!RideStateMachine.canPassengerCancel(currentState)) {
        throw new ConflictException(
          `Ride cannot be cancelled by the passenger while it is ${currentState}`,
        );
      }
      if (member[0].status !== 'confirmed') {
        throw new ConflictException('Your seat on this ride is already cancelled');
      }

      const reason = dto.reason?.trim() || 'Cancelled by passenger';

      // Only THIS passenger's seat and request are cancelled.
      await qr.query(`UPDATE ride_passengers SET status = 'cancelled' WHERE id = $1`, [
        member[0].id,
      ]);
      await qr.query(
        `UPDATE ride_requests SET status = 'cancelled', updated_at = NOW() WHERE id = $1`,
        [member[0].ride_request_id],
      );

      const remaining = await qr.query(
        `SELECT count(*)::int AS n FROM ride_passengers
         WHERE ride_id = $1 AND status IN ('confirmed', 'picked_up')`,
        [rideId],
      );

      let resultingStatus: RideLifecycleState;
      if (remaining[0].n === 0) {
        RideStateMachine.assertTransition(currentState, 'cancelled');
        await qr.query(
          `UPDATE rides
           SET status = 'cancelled', cancellation_reason = $2, version = version + 1, updated_at = NOW()
           WHERE id = $1`,
          [rideId, reason],
        );
        resultingStatus = 'cancelled';
        await this.recordRideEvent(
          qr, rideId, 'RIDE_CANCELLED', currentState, 'cancelled',
          userId, 'passenger', { reason }, correlationId,
        );
      } else {
        // Other riders remain: the ride continues without this passenger.
        await qr.query(
          `UPDATE rides
           SET occupied_seats = GREATEST(occupied_seats - 1, 0), version = version + 1, updated_at = NOW()
           WHERE id = $1`,
          [rideId],
        );
        resultingStatus = currentState;
        await this.recordRideEvent(
          qr, rideId, 'PASSENGER_LEFT_RIDE', currentState, currentState,
          userId, 'passenger', { reason }, correlationId,
        );
      }

      await qr.commitTransaction();
      return { rideId, status: resultingStatus, reason };
    } catch (err) {
      await qr.rollbackTransaction();
      throw err;
    } finally {
      await qr.release();
    }
  }

  async triggerSos(
    userId: string,
    rideId: string,
    dto: SosAlertDto,
    correlationId?: string,
  ) {
    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();
    try {
      const profile = await this.getPassengerProfileRow(qr, userId);
      const member = await qr.query(
        `SELECT 1 FROM ride_passengers WHERE ride_id = $1 AND passenger_id = $2 LIMIT 1`,
        [rideId, profile.id],
      );
      if (!member[0]) {
        throw new ForbiddenException('You are not a member of this ride');
      }

      const alertRes = await qr.query(
        `INSERT INTO sos_alerts (ride_id, passenger_id, location, is_demo, status)
         VALUES ($1, $2, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, true, 'active')
         RETURNING id, ride_id, status, is_demo, created_at`,
        [rideId, profile.id, dto.lng, dto.lat],
      );

      await this.recordRideEvent(
        qr,
        rideId,
        'SOS_TRIGGERED',
        null,
        null,
        userId,
        'passenger',
        { sosAlertId: alertRes[0].id, isDemo: true },
        correlationId,
      );

      await qr.commitTransaction();
      return {
        alert: alertRes[0],
        disclaimer: 'DEMO SOS alert logged for monitoring only — NOT a real emergency service.',
      };
    } catch (err) {
      await qr.rollbackTransaction();
      throw err;
    } finally {
      await qr.release();
    }
  }

  private assertValidTrip(
    pickup: { lat: number; lng: number },
    drop: { lat: number; lng: number },
  ): void {
    if (haversineDistanceMeters(pickup, drop) < MIN_TRIP_DISTANCE_M) {
      throw new BadRequestException(
        `Pickup and drop must be at least ${MIN_TRIP_DISTANCE_M} m apart`,
      );
    }
  }

  private async getPassengerProfileRow(qr: QueryRunner, userId: string, lock = false) {

    const rows = await qr.query(
      `SELECT id, user_id, women_only_preference FROM passenger_profiles WHERE user_id = $1 LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
      [userId],
    );
    if (!rows[0]) {
      throw new NotFoundException('Passenger profile not found');
    }
    return rows[0];
  }

  private async recordRideEvent(
    qr: QueryRunner,
    rideId: string,
    eventType: string,
    fromState: string | null,
    toState: string | null,
    actorId: string,
    actorRole: string,
    metadata: Record<string, unknown>,
    correlationId?: string,
  ): Promise<void> {
    await qr.query(
      `INSERT INTO ride_events (
         ride_id, event_type, from_state, to_state, actor_id, actor_role, metadata, correlation_id
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
      [
        rideId,
        eventType,
        fromState,
        toState,
        actorId,
        actorRole,
        JSON.stringify(metadata),
        correlationId ?? null,
      ],
    );
  }
}
