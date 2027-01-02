import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { resolveAuthMode } from '../../config/env.config';
import { RedisService } from '../../redis/redis.service';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { JwtStrategy } from './strategies/jwt.strategy';
import { RolesGuard } from './guards/roles.guard';
import { OTP_AUTH_PROVIDER } from './providers/otp-auth.provider';
import { SupabasePhoneAuthProvider } from './providers/supabase-phone-auth.provider';
import { DevMockOtpProvider } from './providers/dev-mock-otp.provider';

@Module({
  imports: [PassportModule, JwtModule.register({})],
  controllers: [AuthController],
  providers: [
    AuthService,
    JwtStrategy,
    RolesGuard,
    {
      provide: OTP_AUTH_PROVIDER,
      inject: [ConfigService, RedisService],
      useFactory: (configService: ConfigService, redisService: RedisService) => {
        const mode = resolveAuthMode(process.env);
        if (mode === 'supabase') {
          return new SupabasePhoneAuthProvider(configService);
        }
        return new DevMockOtpProvider(redisService, configService);
      },
    },
  ],
  exports: [AuthService, RolesGuard, JwtModule],
})
export class AuthModule {}
