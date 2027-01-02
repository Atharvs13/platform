import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../auth/decorators/current-user.decorator';
import { CORRELATION_ID_HEADER } from '../../common/correlation-id.middleware';
import { BookingsService } from './bookings.service';
import {
  CancelRideDto,
  EstimateRideDto,
  NoMatchDecisionDto,
  RequestRideDto,
  RideHistoryQueryDto,
  SosAlertDto,
  UpdatePassengerProfileDto,
} from './dto/booking.dto';

@Controller('passenger')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('passenger')
export class PassengerBookingsController {
  constructor(private readonly bookingsService: BookingsService) {}

  @Get('profile')
  getProfile(@CurrentUser() user: AuthUser) {
    return this.bookingsService.getPassengerProfile(user.userId);
  }

  @Patch('profile')
  updateProfile(@CurrentUser() user: AuthUser, @Body() dto: UpdatePassengerProfileDto) {
    return this.bookingsService.updatePassengerProfile(user.userId, dto);
  }

  @Post('rides/estimate')
  @HttpCode(HttpStatus.OK)
  estimateRide(@CurrentUser() user: AuthUser, @Body() dto: EstimateRideDto) {
    return this.bookingsService.estimateRide(user.userId, dto);
  }

  @Post('rides/request')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  requestRide(
    @CurrentUser() user: AuthUser,
    @Body() dto: RequestRideDto,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.bookingsService.requestRide(user.userId, dto, correlationId);
  }

  @Get('rides/active')
  getActiveRide(@CurrentUser() user: AuthUser) {
    return this.bookingsService.getActiveRide(user.userId);
  }

  @Get('rides/history')
  getRideHistory(@CurrentUser() user: AuthUser, @Query() query: RideHistoryQueryDto) {
    return this.bookingsService.getRideHistory(user.userId, query.limit, query.offset);
  }

  @Get('rides/:id')
  getRideById(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) rideId: string) {
    return this.bookingsService.getRideDetailsForUser(rideId, user.userId, user.role);
  }

  @Post('rides/:id/no-match-decision')
  @HttpCode(HttpStatus.OK)
  noMatchDecision(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) rideId: string,
    @Body() dto: NoMatchDecisionDto,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.bookingsService.handleNoMatchDecision(user.userId, rideId, dto, correlationId);
  }

  @Post('rides/:id/cancel')
  @HttpCode(HttpStatus.OK)
  cancelRide(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) rideId: string,
    @Body() dto: CancelRideDto,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.bookingsService.cancelRide(user.userId, rideId, dto, correlationId);
  }

  @Post('rides/:id/sos')
  @HttpCode(HttpStatus.CREATED)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  triggerSos(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) rideId: string,
    @Body() dto: SosAlertDto,
    @Headers(CORRELATION_ID_HEADER) correlationId?: string,
  ) {
    return this.bookingsService.triggerSos(user.userId, rideId, dto, correlationId);
  }
}
