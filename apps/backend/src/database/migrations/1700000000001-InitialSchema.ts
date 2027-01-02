import { MigrationInterface, QueryRunner } from 'typeorm';

export class InitialSchema1700000000001 implements MigrationInterface {
  name = 'InitialSchema1700000000001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS "pgcrypto"`);
    await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS "postgis"`);

    // 1. users
    await queryRunner.query(`
      CREATE TABLE users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        role VARCHAR(20) NOT NULL CHECK (role IN ('passenger', 'driver', 'admin')),
        phone_hash VARCHAR(128) NOT NULL UNIQUE,
        phone_masked VARCHAR(32) NOT NULL,
        full_name VARCHAR(120) NOT NULL,
        gender VARCHAR(20) NOT NULL DEFAULT 'unspecified' CHECK (gender IN ('female', 'male', 'other', 'unspecified')),
        is_active BOOLEAN NOT NULL DEFAULT true,
        is_simulated BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // 2. passenger_profiles
    await queryRunner.query(`
      CREATE TABLE passenger_profiles (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        women_only_preference BOOLEAN NOT NULL DEFAULT false,
        emergency_contact_masked VARCHAR(32),
        rating NUMERIC(3,2) NOT NULL DEFAULT 5.00,
        total_rides INT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // 3. driver_profiles
    await queryRunner.query(`
      CREATE TABLE driver_profiles (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        license_number VARCHAR(64) NOT NULL UNIQUE,
        is_online BOOLEAN NOT NULL DEFAULT false,
        availability_status VARCHAR(20) NOT NULL DEFAULT 'offline'
          CHECK (availability_status IN ('offline', 'available', 'offered', 'on_trip')),
        current_location GEOGRAPHY(Point, 4326),
        heading NUMERIC(6,2) DEFAULT 0,
        rating NUMERIC(3,2) NOT NULL DEFAULT 5.00,
        total_earnings_inr NUMERIC(12,2) NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX idx_driver_profiles_location ON driver_profiles USING GIST (current_location);
      CREATE INDEX idx_driver_profiles_online_avail ON driver_profiles (is_online, availability_status);
    `);

    // 4. vehicles
    await queryRunner.query(`
      CREATE TABLE vehicles (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        driver_id UUID NOT NULL REFERENCES driver_profiles(id) ON DELETE CASCADE,
        plate_number VARCHAR(32) NOT NULL UNIQUE,
        model VARCHAR(80) NOT NULL,
        color VARCHAR(40) NOT NULL,
        seat_capacity INT NOT NULL DEFAULT 3 CHECK (seat_capacity BETWEEN 1 AND 6),
        is_active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // 5. driver_locations
    await queryRunner.query(`
      CREATE TABLE driver_locations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        driver_id UUID NOT NULL REFERENCES driver_profiles(id) ON DELETE CASCADE,
        ride_id UUID,
        location GEOGRAPHY(Point, 4326) NOT NULL,
        speed_kmh NUMERIC(6,2) DEFAULT 0,
        heading NUMERIC(6,2) DEFAULT 0,
        is_simulated BOOLEAN NOT NULL DEFAULT false,
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX idx_driver_locations_geo ON driver_locations USING GIST (location);
      CREATE INDEX idx_driver_locations_driver_time ON driver_locations (driver_id, recorded_at DESC);
    `);

    // 6. ride_requests
    await queryRunner.query(`
      CREATE TABLE ride_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        passenger_id UUID NOT NULL REFERENCES passenger_profiles(id) ON DELETE CASCADE,
        ride_mode VARCHAR(16) NOT NULL CHECK (ride_mode IN ('solo', 'shared')),
        women_only BOOLEAN NOT NULL DEFAULT false,
        pickup_location GEOGRAPHY(Point, 4326) NOT NULL,
        pickup_label VARCHAR(160) NOT NULL,
        drop_location GEOGRAPHY(Point, 4326) NOT NULL,
        drop_label VARCHAR(160) NOT NULL,
        route_polyline TEXT,
        estimated_distance_m INT NOT NULL DEFAULT 0,
        estimated_duration_s INT NOT NULL DEFAULT 0,
        status VARCHAR(24) NOT NULL DEFAULT 'requested'
          CHECK (status IN ('requested', 'matching', 'matched', 'no_match', 'assigned', 'cancelled')),
        is_simulated BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX idx_ride_requests_pickup_geo ON ride_requests USING GIST (pickup_location);
      CREATE INDEX idx_ride_requests_drop_geo ON ride_requests USING GIST (drop_location);
    `);

    // 7. rides
    await queryRunner.query(`
      CREATE TABLE rides (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        ride_type VARCHAR(16) NOT NULL CHECK (ride_type IN ('solo', 'shared')),
        status VARCHAR(24) NOT NULL DEFAULT 'requested'
          CHECK (status IN ('requested', 'matching', 'offered', 'assigned', 'in_progress', 'completed', 'cancelled')),
        driver_id UUID REFERENCES driver_profiles(id),
        vehicle_id UUID REFERENCES vehicles(id),
        max_seats INT NOT NULL DEFAULT 3 CHECK (max_seats >= 1),
        occupied_seats INT NOT NULL DEFAULT 0 CHECK (occupied_seats >= 0 AND occupied_seats <= max_seats),
        women_only_locked BOOLEAN NOT NULL DEFAULT false,
        route_geometry GEOGRAPHY(LineString, 4326),
        total_fare_inr NUMERIC(10,2) NOT NULL DEFAULT 0,
        cancellation_reason TEXT,
        version INT NOT NULL DEFAULT 1,
        is_simulated BOOLEAN NOT NULL DEFAULT false,
        started_at TIMESTAMPTZ,
        completed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX idx_rides_single_active_driver
        ON rides (driver_id)
        WHERE driver_id IS NOT NULL AND status IN ('assigned', 'in_progress');
    `);

    // 8. ride_passengers
    await queryRunner.query(`
      CREATE TABLE ride_passengers (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        ride_id UUID NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
        passenger_id UUID NOT NULL REFERENCES passenger_profiles(id) ON DELETE CASCADE,
        ride_request_id UUID NOT NULL REFERENCES ride_requests(id) ON DELETE CASCADE,
        pickup_order INT NOT NULL DEFAULT 1,
        drop_order INT NOT NULL DEFAULT 1,
        pickup_location GEOGRAPHY(Point, 4326) NOT NULL,
        drop_location GEOGRAPHY(Point, 4326) NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'confirmed'
          CHECK (status IN ('confirmed', 'picked_up', 'dropped', 'cancelled')),
        individual_fare_inr NUMERIC(10,2) NOT NULL DEFAULT 0,
        picked_up_at TIMESTAMPTZ,
        dropped_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (ride_id, passenger_id)
      );
    `);

    // 9. ride_invitations
    await queryRunner.query(`
      CREATE TABLE ride_invitations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        ride_id UUID NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
        target_passenger_id UUID NOT NULL REFERENCES passenger_profiles(id) ON DELETE CASCADE,
        target_request_id UUID NOT NULL REFERENCES ride_requests(id) ON DELETE CASCADE,
        match_score NUMERIC(5,4) NOT NULL,
        route_overlap_pct NUMERIC(5,2) NOT NULL,
        pickup_distance_m INT NOT NULL,
        detour_seconds INT NOT NULL,
        proposed_fare_inr NUMERIC(10,2) NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'accepted', 'declined', 'expired')),
        expires_at TIMESTAMPTZ NOT NULL,
        responded_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX idx_ride_invitations_target_status ON ride_invitations (target_passenger_id, status);
    `);

    // 10. driver_offers
    await queryRunner.query(`
      CREATE TABLE driver_offers (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        ride_id UUID NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
        driver_id UUID NOT NULL REFERENCES driver_profiles(id) ON DELETE CASCADE,
        status VARCHAR(20) NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'accepted', 'rejected', 'expired')),
        expires_at TIMESTAMPTZ NOT NULL,
        responded_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX idx_driver_offers_single_accepted
        ON driver_offers (ride_id)
        WHERE status = 'accepted';
    `);

    // 11. fare_breakdowns
    await queryRunner.query(`
      CREATE TABLE fare_breakdowns (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        ride_id UUID NOT NULL UNIQUE REFERENCES rides(id) ON DELETE CASCADE,
        total_fare_inr NUMERIC(10,2) NOT NULL,
        platform_fee_inr NUMERIC(10,2) NOT NULL,
        driver_payout_inr NUMERIC(10,2) NOT NULL,
        pricing_rule_version VARCHAR(32) NOT NULL DEFAULT 'v1-pune-mvp',
        passenger_shares JSONB NOT NULL DEFAULT '[]'::jsonb,
        explanation TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // 12. ride_events
    await queryRunner.query(`
      CREATE TABLE ride_events (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        ride_id UUID NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
        event_type VARCHAR(64) NOT NULL,
        from_state VARCHAR(24),
        to_state VARCHAR(24),
        actor_id UUID,
        actor_role VARCHAR(20),
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        correlation_id VARCHAR(64),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX idx_ride_events_ride_time ON ride_events (ride_id, created_at ASC);
    `);

    // 13. notifications
    await queryRunner.query(`
      CREATE TABLE notifications (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title VARCHAR(160) NOT NULL,
        body TEXT NOT NULL,
        type VARCHAR(48) NOT NULL,
        is_read BOOLEAN NOT NULL DEFAULT false,
        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // 14. complaints
    await queryRunner.query(`
      CREATE TABLE complaints (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        ride_id UUID NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
        reporter_passenger_id UUID NOT NULL REFERENCES passenger_profiles(id) ON DELETE CASCADE,
        category VARCHAR(64) NOT NULL,
        description TEXT NOT NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'open'
          CHECK (status IN ('open', 'reviewing', 'resolved')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // 15. sos_alerts
    await queryRunner.query(`
      CREATE TABLE sos_alerts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        ride_id UUID NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
        passenger_id UUID NOT NULL REFERENCES passenger_profiles(id) ON DELETE CASCADE,
        location GEOGRAPHY(Point, 4326) NOT NULL,
        is_demo BOOLEAN NOT NULL DEFAULT true,
        status VARCHAR(24) NOT NULL DEFAULT 'active'
          CHECK (status IN ('active', 'acknowledged', 'resolved')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // 16. audit_logs
    await queryRunner.query(`
      CREATE TABLE audit_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        admin_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        action VARCHAR(80) NOT NULL,
        target_type VARCHAR(64) NOT NULL,
        target_id VARCHAR(64),
        before_state JSONB,
        after_state JSONB,
        ip_address VARCHAR(64),
        correlation_id VARCHAR(64),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX idx_audit_logs_time ON audit_logs (created_at DESC);
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const tables = [
      'audit_logs',
      'sos_alerts',
      'complaints',
      'notifications',
      'ride_events',
      'fare_breakdowns',
      'driver_offers',
      'ride_invitations',
      'ride_passengers',
      'rides',
      'ride_requests',
      'driver_locations',
      'vehicles',
      'driver_profiles',
      'passenger_profiles',
      'users',
    ];
    for (const table of tables) {
      await queryRunner.query(`DROP TABLE IF EXISTS ${table} CASCADE;`);
    }
  }
}
