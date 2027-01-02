# Supabase, real OTP and external-services integration

This document states **what exists, what was verified against what, and what you must provide**.
Nothing here claims a service is connected unless credentials for it were present and a test ran.

## 1. Verification status (as of Phase 3)

| Capability | Code present | Verified against |
|---|---|---|
| PostgreSQL + PostGIS schema, 3 migrations (apply, revert, re-apply) | yes | **Local** `postgis/postgis:16-3.4` container (PostGIS 3.4.3) |
| Booking API, state machine trigger, unique-index race protection | yes | **Local** Postgres + Redis, 33 live tests + manual E2E |
| Supabase **Postgres** connectivity (`DATABASE_URL`, TLS) | yes | **NOT verified** — no `DATABASE_URL` supplied |
| Supabase **Phone Auth** (real SMS OTP) | yes (`SupabasePhoneAuthProvider`) | **NOT verified** — no Supabase project or SMS provider configured |
| Development mock OTP | yes, dev/test only | Local, unit + live E2E |
| OSRM routing | yes, with labelled fallback | Not verified against OSRM — only the fallback path ran |
| Push notifications (FCM), payments | interfaces only | Not implemented (later phases) |
| WebSockets / real-time | not started | — |

The `/health` (admin) report shows `supabaseAuth: not_configured` until `SUPABASE_URL` is set; it is never faked as `up`.

## 2. What you need to supply

### A. Supabase project
1. Create a project (choose a region near users — e.g. Mumbai `ap-south-1`).
2. **Database → Extensions**: enable **PostGIS**. (The first migration also runs `CREATE EXTENSION IF NOT EXISTS postgis`.)
3. Collect, into your secret manager / untracked `.env`:
   * `SUPABASE_URL` — `https://<ref>.supabase.co`
   * `SUPABASE_ANON_KEY` — used for phone OTP
   * `DATABASE_URL` — see the connection note below
   * `SUPABASE_SERVICE_ROLE_KEY` — **do not set yet.** Nothing in Phase 3 needs it, and it bypasses RLS.

**Connection note — IPv4.** The *direct* connection host (`db.<ref>.supabase.co`) is IPv6-only on most plans.
Many home/office networks in India have no IPv6, so it will time out. Use the **Session pooler** connection
string (`aws-0-<region>.pooler.supabase.com:5432`, user `postgres.<ref>`) for both migrations and the running
server. Avoid the *transaction* pooler (port 6543): this app uses explicit transactions and row locks.

Set `DB_SSL_MODE=require` (or `verify-full` with Supabase's CA in production).

### B. SMS provider for Phone Auth
Supabase → **Authentication → Providers → Phone**: enable it and connect one of the supported providers
(Twilio / Twilio Verify, MessageBird, Vonage, Textlocal). You must supply that provider's account SID /
auth token / sender or service id **in the Supabase dashboard**; they never touch this repository.

**India-specific:** A2P SMS to Indian numbers generally requires **DLT registration** (entity, sender header,
approved template) with the telecom operator; approval can take days to weeks, and trial Twilio accounts can
only text pre-verified numbers. Confirm the exact requirements with your chosen provider before planning a
launch date. Set **SMS OTP Expiry** in the dashboard equal to `OTP_EXPIRY_SECONDS`.

### C. Development without sending SMS
Supabase lets you define **test phone numbers with fixed OTPs** (Auth → Providers → Phone → *Test phone numbers*).
That exercises the *real* Supabase flow (`AUTH_MODE=supabase`) at zero SMS cost and is the right way to run
integration tests against Supabase. The local `dev_mock` mode is for offline development only.

### D. Other accounts (later phases — not needed now)
* OSRM: a self-hosted OSRM instance (or hosted routing) → `OSRM_BASE_URL`. The public demo server must not be used in production.
* FCM: Firebase project + service account → `FCM_*`.
* Payments: Razorpay/Stripe account → `PAYMENT_PROVIDER` and keys.
* Managed Redis with TLS (e.g. Upstash) → `REDIS_URL=rediss://…` (needed for production OTP rate limiting).

## 3. Migration plan

1. Fill `.env` (or `.env.production` in your secret manager) from the templates. Required: `JWT_*`, `PHONE_HASH_PEPPER`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `DATABASE_URL`, `AUTH_MODE=supabase`.
2. Confirm connectivity: `npm run migration:run` against a **staging** project first.
3. Provision the first admin (admins cannot self-register): set `ADMIN_PHONE=+91…` and run `npm --workspace=apps/backend run admin:create`.
   It uses the same keyed hash as login, so the admin can then sign in with a real SMS OTP.
4. Run live tests against staging: `INT_TEST_ALLOW_REMOTE_DB=true npm run backend:test:live`.
5. Never run `npm run seed` against Supabase: it writes fake demo users and refuses to run when `NODE_ENV=production`
   or when `DATABASE_URL` is set (unless `ALLOW_SEED_ON_REMOTE_DB=true`, intended only for a disposable dev project).

## 4. Secret handling

* `.env*` (except `*.example`) is git-ignored and excluded from the Docker build context.
* The Docker image contains no secrets; pass them at runtime.
* The frontends must only ever receive the Supabase **URL + anon key** if they talk to Supabase at all. Today they
  should not: all access goes through this API, and RLS is enabled with no anon policies.
* `PHONE_HASH_PEPPER` and the JWT secrets must be distinct, random, ≥32 chars. Rotate JWT secrets freely (sessions
  end); do **not** rotate the pepper without a re-hash migration.

## 5. Known gaps and decisions for you

1. **Runtime DB role.** The server connects as the privileged `postgres` role, which bypasses RLS. Before launch, create
   a dedicated least-privilege role for the API (no DDL) with explicit policies, and keep `postgres` for migrations only.
2. **Access-token revocation.** Access tokens live 15 min and are not re-checked against `users.is_active` per request, so a
   deactivated user keeps access for up to 15 minutes. Acceptable for now; revisit with the Admin module.
3. **Single refresh session per user.** One `refresh_token_hash` column means a new login on another device signs the previous one out.
4. **Rate limiting** uses Nest's in-memory throttler for per-IP limits (resets on restart, per instance). OTP limits are Redis-backed
   and shared. Behind a load balancer, `trust proxy` must be configured or all clients share one IP — not yet wired.
5. **PostGIS schema.** PostGIS is installed in `public` (which also exposes `spatial_ref_sys` through Supabase's Data API).
   Supabase recommends the `extensions` schema; moving it is a follow-up migration once the target project exists.
6. **Real-time, driver, matching, admin and analytics** requirements from the upgraded brief are later phases; only their
   persistence layer (`ride_events`, `driver_locations`, `audit_logs`, …) exists.
