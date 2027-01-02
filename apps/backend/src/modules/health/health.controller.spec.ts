import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HealthController } from './health.controller';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';

describe('HealthController (unit)', () => {
  const mockConfig = {
    get: jest.fn((key: string, def?: unknown) => {
      if (key === 'NODE_ENV') return 'development';
      return def;
    }),
  } as unknown as ConfigService;

  it('reports not_configured for unset Supabase and OSRM instead of faking up', async () => {
    const controller = new HealthController(
      { query: jest.fn().mockResolvedValue([{ v: '3.4.2' }]) } as never,
      { ping: jest.fn().mockResolvedValue('PONG') } as never,
      mockConfig,
    );

    const res = await controller.check();
    expect(res.status).toBe('ok');
    expect(res.services.postgres.status).toBe('up');
    expect(res.services.redis.status).toBe('up');
    expect(res.services.supabaseAuth.status).toBe('not_configured');
    expect(res.services.osrm.status).toBe('not_configured');
  });

  it('returns HTTP 503 on /health/ready when database is down', async () => {
    const controller = new HealthController(
      { query: jest.fn().mockRejectedValue(new Error('conn refused')) } as never,
      { ping: jest.fn().mockResolvedValue('PONG') } as never,
      mockConfig,
    );

    await expect(controller.ready()).rejects.toThrow(ServiceUnavailableException);
  });

  describe('public vs admin exposure', () => {
    const healthy = () =>
      new HealthController(
        { query: jest.fn().mockResolvedValue([{ v: '3.4.2' }]) } as never,
        { ping: jest.fn().mockResolvedValue('PONG') } as never,
        mockConfig,
      );

    it('/health/ready exposes only up/down, never versions, auth mode or TLS details', async () => {
      const res = (await healthy().ready()) as unknown as Record<string, unknown>;
      expect(res.status).toBe('ok');
      expect(res.services).toEqual({ postgres: { status: 'up' }, redis: { status: 'up' } });
      const json = JSON.stringify(res);
      for (const leaked of ['postgis', '3.4.2', 'authMode', 'sslEnabled', 'latency', 'environment']) {
        expect(json).not.toContain(leaked);
      }
    });

    it('/health/ready does not call external services (fast, side-effect free readiness)', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true } as Response);
      const configured = {
        get: (k: string, d?: unknown) =>
          ({ SUPABASE_URL: 'https://x.supabase.co', OSRM_BASE_URL: 'http://osrm:5000' })[k] ?? d,
      } as unknown as ConfigService;
      const controller = new HealthController(
        { query: jest.fn().mockResolvedValue([{ v: '3.4.2' }]) } as never,
        { ping: jest.fn().mockResolvedValue('PONG') } as never,
        configured,
      );
      await controller.ready();
      expect(fetchSpy).not.toHaveBeenCalled();
      // ...whereas the admin report does probe them (proves the mock would have been hit)
      await controller.check();
      expect(fetchSpy).toHaveBeenCalled();
      fetchSpy.mockRestore();
    });

    it('/health/ready 503 body does not leak which dependency failed in detail', async () => {
      const controller = new HealthController(
        { query: jest.fn().mockRejectedValue(new Error('password authentication failed for user "postgres"')) } as never,
        { ping: jest.fn().mockResolvedValue('PONG') } as never,
        mockConfig,
      );
      const err = await controller.ready().catch((e) => e);
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(JSON.stringify(err.getResponse())).not.toContain('password');
    });

    it('the detailed /health report is admin-only', () => {
      const guards = Reflect.getMetadata('__guards__', HealthController.prototype.check) as unknown[];
      expect(guards).toContain(JwtAuthGuard);
      expect(Reflect.getMetadata(ROLES_KEY, HealthController.prototype.check)).toEqual(['admin']);
    });

    it('liveness stays public and dependency-free', () => {
      expect(Reflect.getMetadata('__guards__', HealthController.prototype.live)).toBeUndefined();
      expect(healthy().live().status).toBe('ok');
    });

    it('reports TLS from the effective DB_SSL_MODE, not merely from DATABASE_URL being set', async () => {
      const cfg = (vars: Record<string, string>) =>
        ({ get: (k: string, d?: unknown) => vars[k] ?? d }) as unknown as ConfigService;
      const mk = (vars: Record<string, string>) =>
        new HealthController(
          { query: jest.fn().mockResolvedValue([{ v: '3.4.2' }]) } as never,
          { ping: jest.fn().mockResolvedValue('PONG') } as never,
          cfg(vars),
        );
      const withUrlNoSsl = await mk({ DATABASE_URL: 'postgresql://x', DB_SSL_MODE: 'disable' }).check();
      const withUrlSsl = await mk({ DATABASE_URL: 'postgresql://x' }).check();
      const local = await mk({}).check();
      expect(withUrlNoSsl.services.postgres.sslEnabled).toBe(false);
      expect(withUrlSsl.services.postgres.sslEnabled).toBe(true);
      expect(local.services.postgres.sslEnabled).toBe(false);
    });
  });
});
