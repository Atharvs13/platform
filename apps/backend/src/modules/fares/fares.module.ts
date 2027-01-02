import { Global, Module } from '@nestjs/common';
import { FareService } from './fare.service';

@Global()
@Module({
  providers: [FareService],
  exports: [FareService],
})
export class FaresModule {}
