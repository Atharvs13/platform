import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phase 3 – booking system hardening.
 *
 *  1. ride_requests.status now covers the full lifecycle (adds in_progress / completed) so that a
 *     finished ride can release the passenger; previously 'assigned' would have blocked rebooking.
 *  2. Partial unique index: a passenger can have at most ONE open ride request. This is the
 *     race-proof backstop for the application-level duplicate check.
 *  3. A trigger enforces the ride state machine inside the database, so no code path (including
 *     future Driver/Matching/Admin modules or manual SQL) can make an illegal status jump.
 *     Keep in sync with src/modules/bookings/ride-state-machine.ts.
 *  4. Indexes for history, status monitoring and membership lookups.
 *
 * Function search_path is pinned, as recommended for Supabase (function_search_path_mutable).
 */
export class BookingHardening1700000000003 implements MigrationInterface {
  name = 'BookingHardening1700000000003';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE ride_requests DROP CONSTRAINT IF EXISTS ride_requests_status_check;
      ALTER TABLE ride_requests ADD CONSTRAINT ride_requests_status_check
        CHECK (status IN ('requested','matching','matched','no_match','assigned','in_progress','completed','cancelled'));
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_ride_requests_one_open_per_passenger
        ON ride_requests (passenger_id)
        WHERE status IN ('requested','matching','matched','assigned','in_progress');
    `);

    await queryRunner.query(`
      ALTER TABLE ride_passengers
        ADD CONSTRAINT uq_ride_passengers_request UNIQUE (ride_request_id);
    `);

    await queryRunner.query(`
      CREATE INDEX idx_ride_passengers_passenger_status ON ride_passengers (passenger_id, status);
      CREATE INDEX idx_ride_requests_passenger_created ON ride_requests (passenger_id, created_at DESC);
      CREATE INDEX idx_rides_status_created ON rides (status, created_at DESC);
    `);

    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION enforce_ride_status_transition()
      RETURNS trigger
      LANGUAGE plpgsql
      SET search_path = ''
      AS $fn$
      BEGIN
        IF NEW.status IS DISTINCT FROM OLD.status THEN
          IF NOT (
            (OLD.status = 'requested'   AND NEW.status IN ('matching', 'cancelled')) OR
            (OLD.status = 'matching'    AND NEW.status IN ('offered', 'cancelled')) OR
            (OLD.status = 'offered'     AND NEW.status IN ('assigned', 'matching', 'cancelled')) OR
            (OLD.status = 'assigned'    AND NEW.status IN ('in_progress', 'cancelled')) OR
            (OLD.status = 'in_progress' AND NEW.status IN ('completed', 'cancelled'))
          ) THEN
            RAISE EXCEPTION 'Invalid ride state transition: % -> %', OLD.status, NEW.status
              USING ERRCODE = 'check_violation';
          END IF;
        END IF;
        RETURN NEW;
      END;
      $fn$;
    `);

    await queryRunner.query(`
      CREATE TRIGGER trg_rides_status_transition
        BEFORE UPDATE OF status ON rides
        FOR EACH ROW EXECUTE FUNCTION enforce_ride_status_transition();
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TRIGGER IF EXISTS trg_rides_status_transition ON rides;`);
    await queryRunner.query(`DROP FUNCTION IF EXISTS enforce_ride_status_transition();`);
    await queryRunner.query(`
      DROP INDEX IF EXISTS idx_rides_status_created;
      DROP INDEX IF EXISTS idx_ride_requests_passenger_created;
      DROP INDEX IF EXISTS idx_ride_passengers_passenger_status;
      ALTER TABLE ride_passengers DROP CONSTRAINT IF EXISTS uq_ride_passengers_request;
      DROP INDEX IF EXISTS uq_ride_requests_one_open_per_passenger;
    `);
    await queryRunner.query(`
      UPDATE ride_requests SET status = 'assigned' WHERE status IN ('in_progress', 'completed');
      ALTER TABLE ride_requests DROP CONSTRAINT IF EXISTS ride_requests_status_check;
      ALTER TABLE ride_requests ADD CONSTRAINT ride_requests_status_check
        CHECK (status IN ('requested','matching','matched','no_match','assigned','cancelled'));
    `);
  }
}
