import { Controller, Get, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { RedisService } from '../../redis/redis.service';
import { buildSslConfig, resolveAuthMode } from '../../config/env.config';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';

type ServiceState = 'up' | 'down' | 'not_configured';

@Controller('health')
export class HealthController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly redisService: RedisService,
    private readonly configService: ConfigService,
  ) {}

  @Get('live')
  live() {
    return { status: 'ok', timestamp: new Date().toISOString() };
  }

  /**
   * Public readiness probe (load balancer / orchestrator). Checks only hard dependencies and
   * reveals nothing beyond up/down.
   */
  @Get('ready')
  async ready() {
    const [postgres, redis] = await Promise.all([this.probePostgres(), this.probeRedis()]);
    const body = {
      status: postgres.status === 'up' && redis.status === 'up' ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      services: {
        postgres: { status: postgres.status },
        redis: { status: redis.status },
      },
    };
    if (body.status !== 'ok') {
      throw new ServiceUnavailableException(body);
    }
    return body;
  }

  /** Detailed operational report incl. Supabase/OSRM probes. Admin only. */
  @Get()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  async check() {
    const [pg, redis] = await Promise.all([this.probePostgres(), this.probeRedis()]);

    const supabaseUrl = this.configService.get<string>('SUPABASE_URL')?.trim();
    const supabaseStatus = await this.probeHttp(
      supabaseUrl ? `${supabaseUrl.replace(/\/$/, '')}/auth/v1/health` : undefined,
      this.configService.get<string>('SUPABASE_ANON_KEY')?.trim(),
    );

    const osrmUrl = this.configService.get<string>('OSRM_BASE_URL')?.trim();
    const osrmStatus = await this.probeHttp(
      osrmUrl
        ? `${osrmUrl.replace(/\/$/, '')}/route/v1/driving/73.8636,18.5018;73.8548,18.4529?overview=false`
        : undefined,
    );

    const hasDatabaseUrl = Boolean(this.configService.get<string>('DATABASE_URL')?.trim());
    const sslEnabled =
      buildSslConfig(this.configService.get<string>('DB_SSL_MODE'), hasDatabaseUrl) !== false;

    return {
      status: pg.status === 'up' && redis.status === 'up' ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      environment: this.configService.get<string>('NODE_ENV', 'development'),
      authMode: resolveAuthMode(process.env),
      services: {
        postgres: {
          status: pg.status,
          latencyMs: pg.latencyMs,
          postgis: pg.postgis,
          sslEnabled,
        },
        redis: { status: redis.status, latencyMs: redis.latencyMs },
        supabaseAuth: { status: supabaseStatus },
        osrm: { status: osrmStatus },
      },
    };
  }

  @Get('admin-check')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('admin')
  adminOnlyCheck() {
    return { ok: true, scope: 'admin' };
  }

  private async probePostgres(): Promise<{
    status: ServiceState;
    latencyMs: number;
    postgis: string;
  }> {
    const start = Date.now();
    try {
      const res = await this.dataSource.query(`SELECT PostGIS_Version() AS v`);
      return { status: 'up', latencyMs: Date.now() - start, postgis: res[0]?.v ?? 'unknown' };
    } catch {
      return { status: 'down', latencyMs: -1, postgis: 'unknown' };
    }
  }

  private async probeRedis(): Promise<{ status: ServiceState; latencyMs: number }> {
    const start = Date.now();
    try {
      const pong = await this.redisService.ping();
      return pong === 'PONG'
        ? { status: 'up', latencyMs: Date.now() - start }
        : { status: 'down', latencyMs: -1 };
    } catch {
      return { status: 'down', latencyMs: -1 };
    }
  }

  private async probeHttp(url?: string, apiKey?: string): Promise<ServiceState> {
    if (!url) return 'not_configured';
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    try {
      const headers: Record<string, string> = {};
      if (apiKey) headers['apikey'] = apiKey;
      const res = await fetch(url, { headers, signal: controller.signal });
      return res.ok ? 'up' : 'down';
    } catch {
      return 'down';
    } finally {
      clearTimeout(timeout);
    }
  }
}
