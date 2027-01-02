import { Global, Module } from '@nestjs/common';
import { OsrmRoutingService } from './osrm-routing.service';
import { ROUTING_PROVIDER } from './routing.provider';

@Global()
@Module({
  providers: [
    OsrmRoutingService,
    { provide: ROUTING_PROVIDER, useExisting: OsrmRoutingService },
  ],
  exports: [ROUTING_PROVIDER, OsrmRoutingService],
})
export class RoutingModule {}
