import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { RolesGuard } from '../auth/guards/roles.guard';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { BookingsService } from './bookings.service';
import { PassengerBookingsController } from './passenger-bookings.controller';

/**
 * HTTP-layer contract tests: real Nest pipeline, real JwtStrategy/guards/ValidationPipe.
 * Only BookingsService is mocked, so NO database is involved here. Database behaviour is covered
 * by test/booking.int-spec.ts (live PostgreSQL/PostGIS).
 */
describe('PassengerBookingsController (HTTP contract, service mocked)', () => {
  const SECRET = 'x'.repeat(40);
  const RIDE_ID = '11111111-1111-4111-8111-111111111111';
  const valid = {
    rideMode: 'solo',
    pickup: { lat: 18.5793, lng: 73.9089, label: 'Pune Airport' },
    drop: { lat: 18.5018, lng: 73.8636, label: 'Swargate' },
  };

  const service = {
    requestRide: jest.fn().mockResolvedValue({ ride: { id: RIDE_ID } }),
    getRideDetailsForUser: jest.fn().mockResolvedValue({ ride: { id: RIDE_ID } }),
    getRideHistory: jest.fn().mockResolvedValue({ rides: [], pagination: {} }),
    cancelRide: jest.fn().mockResolvedValue({ rideId: RIDE_ID, status: 'cancelled' }),
    estimateRide: jest.fn(),
    getActiveRide: jest.fn(),
    getPassengerProfile: jest.fn(),
    updatePassengerProfile: jest.fn(),
    handleNoMatchDecision: jest.fn(),
    triggerSos: jest.fn(),
  };

  let app: INestApplication;
  let jwt: JwtService;
  const token = (role: string, sub = 'user-1') =>
    jwt.sign({ sub, role, fullName: 'T', phoneMasked: '+91-XXXXXX0000' }, { secret: SECRET });
  const bearer = (role: string, sub?: string) => ({ Authorization: `Bearer ${token(role, sub)}` });

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET = SECRET;
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), PassportModule, JwtModule.register({})],
      controllers: [PassengerBookingsController],
      providers: [JwtStrategy, RolesGuard, { provide: BookingsService, useValue: service }],
    }).compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    jwt = moduleRef.get(JwtService);
  });

  afterAll(async () => app.close());
  beforeEach(() => jest.clearAllMocks());

  describe('authentication', () => {
    it.each([
      ['POST', '/api/v1/passenger/rides/request'],
      ['GET', '/api/v1/passenger/rides/history'],
      ['GET', `/api/v1/passenger/rides/${RIDE_ID}`],
      ['POST', `/api/v1/passenger/rides/${RIDE_ID}/cancel`],
    ])('%s %s requires a token (401)', async (method, url) => {
      const res = await request(app.getHttpServer())[method.toLowerCase() as 'get' | 'post'](url);
      expect(res.status).toBe(401);
    });

    it('rejects a token signed with the wrong secret', async () => {
      const forged = new JwtService({}).sign(
        { sub: 'u', role: 'passenger', fullName: 'x', phoneMasked: 'x' },
        { secret: 'y'.repeat(40) },
      );
      await request(app.getHttpServer())
        .get('/api/v1/passenger/rides/history')
        .set('Authorization', `Bearer ${forged}`)
        .expect(401);
    });

    it('rejects an expired token', async () => {
      const expired = jwt.sign(
        { sub: 'u', role: 'passenger', fullName: 'x', phoneMasked: 'x' },
        { secret: SECRET, expiresIn: '-10s' },
      );
      await request(app.getHttpServer())
        .get('/api/v1/passenger/rides/history')
        .set('Authorization', `Bearer ${expired}`)
        .expect(401);
    });
  });

  describe('authorization (RBAC)', () => {
    it.each(['driver', 'admin'])('forbids the %s role on passenger endpoints (403)', async (role) => {
      await request(app.getHttpServer())
        .post('/api/v1/passenger/rides/request')
        .set(bearer(role))
        .send(valid)
        .expect(403);
      expect(service.requestRide).not.toHaveBeenCalled();
    });
  });

  describe('ownership comes from the token, never from the request', () => {
    it('passes the authenticated user id to the service', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/passenger/rides/request')
        .set(bearer('passenger', 'token-user'))
        .send(valid)
        .expect(201);
      // 3rd arg is the correlation id; undefined here because the correlation middleware is not mounted
      expect(service.requestRide).toHaveBeenCalledWith('token-user', expect.objectContaining({ rideMode: 'solo' }), undefined);
    });

    it.each(['passengerId', 'userId', 'status', 'driverId'])(
      'rejects a client-supplied %s (mass-assignment guard)',
      async (field) => {
        await request(app.getHttpServer())
          .post('/api/v1/passenger/rides/request')
          .set(bearer('passenger'))
          .send({ ...valid, [field]: 'injected' })
          .expect(400);
        expect(service.requestRide).not.toHaveBeenCalled();
      },
    );

    it('cancel uses the token user id and the path ride id', async () => {
      await request(app.getHttpServer())
        .post(`/api/v1/passenger/rides/${RIDE_ID}/cancel`)
        .set(bearer('passenger', 'token-user'))
        .send({ reason: 'Plans changed' })
        .expect(200);
      expect(service.cancelRide).toHaveBeenCalledWith(
        'token-user',
        RIDE_ID,
        { reason: 'Plans changed' },
        undefined,
      );
    });
  });

  describe('coordinate and payload validation (400)', () => {
    const post = (body: unknown) =>
      request(app.getHttpServer())
        .post('/api/v1/passenger/rides/request')
        .set(bearer('passenger'))
        .send(body as object);

    it.each([
      ['latitude 91', { ...valid, pickup: { ...valid.pickup, lat: 91 } }],
      ['latitude -91', { ...valid, drop: { ...valid.drop, lat: -91 } }],
      ['longitude 181', { ...valid, pickup: { ...valid.pickup, lng: 181 } }],
      ['longitude -181', { ...valid, drop: { ...valid.drop, lng: -181 } }],
      ['numeric string latitude', { ...valid, pickup: { ...valid.pickup, lat: '18.5' } }],
      ['null longitude', { ...valid, pickup: { ...valid.pickup, lng: null } }],
      ['missing pickup', { rideMode: 'solo', drop: valid.drop }],
      ['missing drop', { rideMode: 'solo', pickup: valid.pickup }],
      ['missing label', { ...valid, pickup: { lat: 18.5, lng: 73.9 } }],
      ['one-character label', { ...valid, pickup: { ...valid.pickup, label: 'A' } }],
      ['over-long label', { ...valid, pickup: { ...valid.pickup, label: 'x'.repeat(161) } }],
      ['unknown ride mode', { ...valid, rideMode: 'pool' }],
      ['non-boolean womenOnly', { ...valid, womenOnly: 'yes' }],
      ['empty body', {}],
    ])('rejects %s', async (_name, body) => {
      await post(body).expect(400);
      expect(service.requestRide).not.toHaveBeenCalled();
    });

    it('accepts boundary coordinates', async () => {
      await post({
        ...valid,
        pickup: { lat: 90, lng: 180, label: 'North pole edge' },
        drop: { lat: -90, lng: -180, label: 'South pole edge' },
      }).expect(201);
    });

    it('trims labels before they reach the service', async () => {
      await post({ ...valid, pickup: { ...valid.pickup, label: '   Airport   ' } }).expect(201);
      expect(service.requestRide.mock.calls[0][1].pickup.label).toBe('Airport');
    });

    it('rejects a non-UUID ride id on get and cancel', async () => {
      await request(app.getHttpServer())
        .get('/api/v1/passenger/rides/not-a-uuid')
        .set(bearer('passenger'))
        .expect(400);
      await request(app.getHttpServer())
        .post('/api/v1/passenger/rides/not-a-uuid/cancel')
        .set(bearer('passenger'))
        .send({})
        .expect(400);
    });

    it('rejects an over-long cancellation reason', async () => {
      await request(app.getHttpServer())
        .post(`/api/v1/passenger/rides/${RIDE_ID}/cancel`)
        .set(bearer('passenger'))
        .send({ reason: 'x'.repeat(241) })
        .expect(400);
    });
  });

  describe('history pagination', () => {
    const get = (qs: string) =>
      request(app.getHttpServer())
        .get(`/api/v1/passenger/rides/history${qs}`)
        .set(bearer('passenger', 'token-user'));

    it('defaults to limit 20, offset 0', async () => {
      await get('').expect(200);
      expect(service.getRideHistory).toHaveBeenCalledWith('token-user', 20, 0);
    });

    it('coerces query-string numbers', async () => {
      await get('?limit=5&offset=10').expect(200);
      expect(service.getRideHistory).toHaveBeenCalledWith('token-user', 5, 10);
    });

    it.each(['?limit=0', '?limit=51', '?limit=-1', '?offset=-1', '?limit=abc', '?limit=1.5'])(
      'rejects %s',
      async (qs) => {
        await get(qs).expect(400);
        expect(service.getRideHistory).not.toHaveBeenCalled();
      },
    );
  });
});
