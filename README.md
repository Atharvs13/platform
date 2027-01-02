# Shared Mobility Platform — Backend

NestJS modular monolith · PostgreSQL + PostGIS (Supabase in production) · Redis · OSRM routing.

> **Status:** Phases 1–3 (foundation, auth, fares/routing, booking). Driver, Matching and Admin
> modules, WebSockets, push notifications and payments are **not implemented yet** and are not
> claimed anywhere below. See [docs/SUPABASE_INTEGRATION.md](docs/SUPABASE_INTEGRATION.md) for what
> must be configured before real-service verification is possible.

## Quick start (local, no external accounts)

```bash
npm install
cp .env.development.example .env      # then fill JWT_*_SECRET and PHONE_HASH_PEPPER (openssl rand -hex 32)
npm run docker:up:local               # local PostGIS + Redis (skip if using a Supabase DATABASE_URL: `npm run docker:up` starts Redis only)
npm run migration:run
npm run backend:dev                   # http://localhost:3000/api/v1
```

`AUTH_MODE=dev_mock` (local only) accepts the fixed OTP `123456` for **passenger/driver** accounts.
It is refused for admins and the app will not boot with it unless `NODE_ENV` is `development` or `test`.

### Container

```bash
npm run docker:up:app
curl http://localhost:3000/api/v1/health/ready
```

The image is multi-stage, runs as the unprivileged `node` user and bakes in **no** secrets.

## Configuration

| Variable | Purpose |
|---|---|
| `AUTH_MODE` | `supabase` (default, fail-closed) or `dev_mock` (dev/test only) |
| `PHONE_HASH_PEPPER` | ≥32 chars. Keys the phone-number lookup hash. **Changing it orphans all users.** |
| `DATABASE_URL`, `DB_SSL_MODE` | Supabase Postgres. Empty → discrete `DB_*` vars (local Docker). |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY` | Phone OTP. `SUPABASE_SERVICE_ROLE_KEY` is **not used** in Phase 3. |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | ≥32 chars each |
| `REDIS_URL` / `REDIS_HOST` | OTP counters, rate limits |

Templates: `.env.example`, `.env.development.example`, `.env.production.example`. Real `.env` files are git-ignored.

## Tests

```bash
npm run backend:test                                   # unit + HTTP-contract tests, no services needed
npm run backend:test:live                              # live tests: real PostgreSQL/PostGIS + Redis (sets RUN_LIVE_INT_TESTS=true)
```

Live tests are **skipped by default**. If `DATABASE_URL` is set (a managed database) they refuse to run
unless `INT_TEST_ALLOW_REMOTE_DB=true`. They create only rows whose `phone_hash` starts with `inttest-`
and delete everything they create. The OSRM routing provider is stubbed in live tests (it is an external
HTTP service); the stub labels its output `haversine_fallback`.

---

# API reference

Base URL: `/api/v1`. JSON in/out. Protected endpoints require `Authorization: Bearer <accessToken>`.

## Ride lifecycle

```
requested → matching → offered → assigned → in_progress → completed
    │           │          │         │            │
    └───────────┴──────────┴─────────┴────────────┴──→ cancelled
                           offered → matching   (driver declined / expired)
```

`completed` and `cancelled` are terminal. Enforced in two places: `RideStateMachine`
(application) and a database trigger (`trg_rides_status_transition`), so no code path — including
future modules or manual SQL — can make an illegal jump.

A **passenger** may cancel only in `requested`, `matching`, `offered`, `assigned`. Once a trip is
`in_progress` the passenger cannot cancel (409). Phase 3 creates rides in `matching`; the transitions to
`offered`/`assigned`/`in_progress`/`completed` are driven by the Matching and Driver modules (later phases).

## Authentication

### `POST /auth/otp/request`
```json
{ "phone": "+919822000001", "role": "passenger" }
```
`phone` must be E.164 with `+`. `role`: `passenger | driver | admin`.

```json
{ "provider": "supabase", "message": "OTP sent to your mobile number via SMS",
  "expiresInSeconds": 300, "resendAfterSeconds": 60 }
```
(`dev_mock` mode additionally returns `demoOtp`; this field never appears in `supabase` mode.)
The response is identical whether or not the number is eligible — no SMS is sent (and no cost incurred)
for an unknown admin number, a number registered under another role, or a deactivated account.

Limits: 60 s resend cooldown, 5 requests/hour/number, 10 requests/min/IP.

### `POST /auth/otp/verify`
```json
{ "phone": "+919822000001", "role": "passenger", "otp": "123456", "fullName": "Aarav Kulkarni" }
```
```json
{ "user": { "id": "…", "role": "passenger", "fullName": "Aarav Kulkarni", "phoneMasked": "+91-XXXXXX0001" },
  "accessToken": "…", "refreshToken": "…" }
```
Max 5 wrong attempts per OTP. Admin accounts cannot self-register.

### `POST /auth/refresh` · `GET /auth/me`
Refresh tokens rotate; presenting a used token returns `401`.

## Booking (role: `passenger`)

All endpoints below are under `/passenger`, require a passenger JWT, and only ever act on the
authenticated user's own data — the user id comes from the token, never from the request.

### `POST /passenger/rides/estimate`
Fare and route preview; creates nothing. Body: `{ "pickup": Location, "drop": Location }`.

### `POST /passenger/rides/request` → `201`
```json
{
  "rideMode": "shared",
  "womenOnly": false,
  "pickup": { "lat": 18.5793, "lng": 73.9089, "label": "Pune Airport" },
  "drop":   { "lat": 18.5018, "lng": 73.8636, "label": "Swargate" }
}
```
| Field | Rules |
|---|---|
| `rideMode` | `solo` \| `shared` |
| `womenOnly` | optional boolean; defaults to the passenger's profile preference |
| `pickup` / `drop` | required objects |
| `lat` / `lng` | JSON **numbers** (strings rejected), finite, lat ∈ [-90, 90], lng ∈ [-180, 180] |
| `label` | string, 2–160 chars, trimmed |
| pickup vs drop | at least **200 m** apart |
| any other field | rejected (`400`) — e.g. `passengerId`, `status` |

```json
{
  "ride": { "id": "d37a32a1-…", "rideType": "shared", "status": "matching", "maxSeats": 3,
            "occupiedSeats": 1, "womenOnly": false, "rideRequestId": "4420…",
            "distanceMeters": 12611, "durationSeconds": 1891,
            "routingSource": "haversine_fallback", "createdAt": "2027-01-02T16:41:19.665Z" },
  "fareBreakdown": { "totalFareInr": 100, "platformFeeInr": 15, "driverPayoutInr": 85,
                     "pricingRuleVersion": "v1-pune-configurable", "passengerShares": [ … ],
                     "explanation": "Solo ride flat configurable fare ₹100 (…)" }
}
```
* The ride starts in `matching`. The initial fare is the solo fare; a shared discount only applies after a
  co-passenger explicitly accepts.
* `routingSource` is `osrm` when OSRM answered, otherwise `haversine_fallback` (a labelled straight-line
  estimate). It is never silently substituted.
* A passenger can have **one open ride at a time** (see *Duplicate requests*).

### `GET /passenger/rides/:id`
```json
{
  "ride": { "id": "…", "rideType": "shared", "status": "matching", "maxSeats": 3, "occupiedSeats": 1,
            "womenOnly": false, "totalFareInr": 100, "cancellationReason": null,
            "startedAt": null, "completedAt": null, "createdAt": "…" },
  "passengers": [ { "isSelf": true, "displayName": "Sample Rider", "pickupOrder": 1, "dropOrder": 1,
                    "status": "confirmed", "individualFareInr": 100,
                    "pickupLabel": "Pune Airport", "dropLabel": "Swargate" } ],
  "fareBreakdown": { "totalFareInr": 100, "platformFeeInr": 15, "driverPayoutInr": 85,
                     "pricingRuleVersion": "…", "passengerShares": [ { "isSelf": true, "distanceShareRatio": 1, "fareInr": 100 } ],
                     "explanation": "…" }
}
```
Co-passengers appear only as first name + generic stop labels ("Co-passenger pickup stop"). No phone,
gender, profile id or address of another rider is ever returned. A ride that is not yours returns **404**,
identical to a ride that does not exist.

### `GET /passenger/rides/history?limit=20&offset=0`
`limit` 1–50 (default 20), `offset` ≥ 0. Newest first, only the caller's rides.
```json
{ "rides": [ { "id": "…", "rideType": "shared", "status": "matching", "fareInr": 100,
               "pickupLabel": "Pune Airport", "dropLabel": "Swargate", "estimatedDistanceM": 12611,
               "cancellationReason": null, "createdAt": "…", "startedAt": null, "completedAt": null } ],
  "pagination": { "limit": 20, "offset": 0, "hasMore": false } }
```

### `GET /passenger/rides/active`
`{ "activeRide": <ride detail> | null }`.

### `POST /passenger/rides/:id/cancel`
Body (optional): `{ "reason": "Change of plans" }` (2–240 chars).
```json
{ "rideId": "d37a32a1-…", "status": "cancelled", "reason": "Change of plans" }
```
Only the passenger's own seat is cancelled. If other riders remain on a shared ride, the ride continues
(status unchanged, one seat released); when the last passenger leaves the ride becomes `cancelled`.
Every cancellation is written to `ride_events`.

### Other passenger endpoints
`GET|PATCH /passenger/profile`, `POST /passenger/rides/:id/no-match-decision`, `POST /passenger/rides/:id/sos`
(SOS is a **demo** alert and is labelled as such — it does not contact any emergency service).

## Health

| Endpoint | Auth | Returns |
|---|---|---|
| `GET /health/live` | public | process is up |
| `GET /health/ready` | public | `{status, services:{postgres:{status}, redis:{status}}}`; **503** if either is down. No versions or config. |
| `GET /health` | **admin** | latency, PostGIS version, TLS state, plus Supabase/OSRM probes. Unconfigured services report `not_configured`, never `up`. |

## Errors

All errors use the NestJS shape `{ "message": string | string[], "error": string, "statusCode": number }`.

| Status | When | Example `message` |
|---|---|---|
| 400 | Validation failed, bad UUID, pickup ≈ drop, non-E.164 phone | `["pickup.lat must be a latitude string or number"]`, `Pickup and drop must be at least 200 m apart` |
| 401 | Missing/invalid/expired token; wrong OTP; revoked refresh token | `Unauthorized` |
| 403 | Authenticated but wrong role (e.g. driver on `/passenger/*`) | `Insufficient permissions for this resource` |
| 404 | Ride missing **or not yours**; passenger profile missing | `Ride not found` |
| 409 | Duplicate active ride; invalid state transition; already cancelled; trip in progress | `Passenger already has an active ride (…) in status matching`, `Ride cannot be cancelled by the passenger while it is in_progress` |
| 429 | Rate limit, OTP cooldown, too many OTP attempts | `Please wait 42s before requesting another OTP` |
| 503 | SMS provider unavailable; `/health/ready` dependency down | `SMS OTP dispatch failed: …` |

## Duplicate requests

Three layers make "one open ride per passenger" race-proof:
1. the passenger's profile row is locked (`SELECT … FOR UPDATE`) for the duration of the request transaction;
2. an application check for an existing open ride (409 with the existing ride id);
3. a partial unique index `uq_ride_requests_one_open_per_passenger` as the database backstop — a unique
   violation is mapped to `409`.

Verified by a live test firing two simultaneous requests: exactly one `201`, one `409`.

## Database (Phase 3 additions — migration `1700000000003`)

* `ride_requests.status` now covers the whole lifecycle (`in_progress`, `completed` added) so a finished
  ride releases the passenger.
* `uq_ride_requests_one_open_per_passenger` (partial unique), `uq_ride_passengers_request`.
* Indexes: `idx_ride_passengers_passenger_status`, `idx_ride_requests_passenger_created`, `idx_rides_status_created`;
  GiST indexes on `ride_requests` pickup/drop, `driver_profiles.current_location` and `driver_locations.location`
  exist from the initial migration (`ride_passengers`/`sos_alerts` geometry is not spatially indexed yet).
* Trigger `trg_rides_status_transition` (function `search_path` pinned, per Supabase advisories).
* Row Level Security is enabled on every application table with **no** anon policies; clients can only reach
  data through this API. The backend connects with a privileged database role, which bypasses RLS.
* All multi-statement writes (request, cancel, profile update, OTP verify) run in a single transaction.
