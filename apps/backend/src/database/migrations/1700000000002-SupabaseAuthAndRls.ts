import { MigrationInterface, QueryRunner } from 'typeorm';

const ALL_PUBLIC_TABLES = [
  'users',
  'passenger_profiles',
  'driver_profiles',
  'vehicles',
  'driver_locations',
  'ride_requests',
  'rides',
  'ride_passengers',
  'ride_invitations',
  'driver_offers',
  'fare_breakdowns',
  'ride_events',
  'notifications',
  'complaints',
  'sos_alerts',
  'audit_logs',
];

export class SupabaseAuthAndRls1700000000002 implements MigrationInterface {
  name = 'SupabaseAuthAndRls1700000000002';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Link local users table to Supabase Auth (auth.users.id) without hard FK
    // so the migration works identically on both Supabase and local Postgres.
    await queryRunner.query(`
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS supabase_auth_id UUID UNIQUE,
        ADD COLUMN IF NOT EXISTS otp_verified_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS refresh_token_hash VARCHAR(128);
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_users_supabase_auth_id
        ON users (supabase_auth_id)
        WHERE supabase_auth_id IS NOT NULL;
    `);

    // Enable Row Level Security (RLS) on all public tables with NO anon policies.
    // All client access must go through the NestJS backend, which enforces JWT + RBAC.
    for (const table of ALL_PUBLIC_TABLES) {
      await queryRunner.query(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of ALL_PUBLIC_TABLES) {
      await queryRunner.query(`ALTER TABLE public.${table} DISABLE ROW LEVEL SECURITY;`);
    }

    await queryRunner.query(`DROP INDEX IF EXISTS idx_users_supabase_auth_id;`);
    await queryRunner.query(`
      ALTER TABLE users
        DROP COLUMN IF EXISTS refresh_token_hash,
        DROP COLUMN IF EXISTS last_login_at,
        DROP COLUMN IF EXISTS otp_verified_at,
        DROP COLUMN IF EXISTS supabase_auth_id;
    `);
  }
}
