import { Module } from '@nestjs/common';
import { BookingsService } from './bookings.service';
import { PassengerBookingsController } from './passenger-bookings.controller';

@Module({
  controllers: [PassengerBookingsController],
  providers: [BookingsService],
  exports: [BookingsService],
})
export class BookingsModule {}
