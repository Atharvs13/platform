import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface PassengerDistanceInput {
  passengerId: string;
  soloDistanceMeters: number;
}

export interface PassengerShare {
  passengerId: string;
  distanceMeters: number;
  distanceShareRatio: number;
  fareInr: number;
}

export interface FareCalculationResult {
  rideMode: 'solo' | 'shared';
  totalFareInr: number;
  platformFeeInr: number;
  driverPayoutInr: number;
  pricingRuleVersion: string;
  passengerShares: PassengerShare[];
  explanation: string;
}

@Injectable()
export class FareService {
  readonly pricingRuleVersion = 'v1-pune-configurable';

  constructor(private readonly configService: ConfigService) {}

  getConfig() {
    return {
      soloFareInr: Number(this.configService.get('FARE_SOLO_INR', 100)),
      soloPlatformFeeInr: Number(this.configService.get('FARE_SOLO_PLATFORM_FEE_INR', 15)),
      sharedTwoPerPassengerInr: Number(this.configService.get('FARE_SHARED_TWO_INR', 60)),
      sharedTwoPlatformFeeInr: Number(
        this.configService.get('FARE_SHARED_TWO_PLATFORM_FEE_INR', 20),
      ),
    };
  }

  calculateSoloFare(passengerId: string, distanceMeters: number): FareCalculationResult {
    const cfg = this.getConfig();
    const totalFareInr = cfg.soloFareInr;
    const platformFeeInr = cfg.soloPlatformFeeInr;
    const driverPayoutInr = totalFareInr - platformFeeInr;

    return {
      rideMode: 'solo',
      totalFareInr,
      platformFeeInr,
      driverPayoutInr,
      pricingRuleVersion: this.pricingRuleVersion,
      passengerShares: [
        {
          passengerId,
          distanceMeters,
          distanceShareRatio: 1,
          fareInr: totalFareInr,
        },
      ],
      explanation:
        `Solo ride flat configurable fare ₹${totalFareInr} ` +
        `(Platform fee ₹${platformFeeInr}, Driver payout ₹${driverPayoutInr}).`,
    };
  }

  calculateSharedFare(passengers: PassengerDistanceInput[]): FareCalculationResult {
    if (passengers.length === 0) {
      throw new Error('At least one passenger is required to calculate a fare.');
    }
    if (passengers.length === 1) {
      return this.calculateSoloFare(passengers[0].passengerId, passengers[0].soloDistanceMeters);
    }

    const cfg = this.getConfig();
    // Base total pool: ₹60 per passenger for 2 shared riders (₹120 total).
    // For >2 riders, scale linearly at the configured per-passenger rate.
    const count = passengers.length;
    const totalFareInr = cfg.sharedTwoPerPassengerInr * count;
    const platformFeeInr = Math.round((cfg.sharedTwoPlatformFeeInr / 2) * count);
    const driverPayoutInr = totalFareInr - platformFeeInr;

    const totalDistance = passengers.reduce(
      (sum, p) => sum + Math.max(1, p.soloDistanceMeters),
      0,
    );

    // Check if distances are equal (within 5% tolerance) -> exact ₹60 each split
    const avgDist = totalDistance / count;
    const isRoughlyEqual = passengers.every(
      (p) => Math.abs(Math.max(1, p.soloDistanceMeters) - avgDist) / avgDist <= 0.05,
    );

    let shares: PassengerShare[];
    let explanation: string;

    if (isRoughlyEqual) {
      const equalFare = Math.floor(totalFareInr / count);
      let remainder = totalFareInr - equalFare * count;
      shares = passengers.map((p) => {
        const extra = remainder > 0 ? 1 : 0;
        remainder -= extra;
        return {
          passengerId: p.passengerId,
          distanceMeters: p.soloDistanceMeters,
          distanceShareRatio: Number((1 / count).toFixed(4)),
          fareInr: equalFare + extra,
        };
      });
      explanation =
        `Shared ride (${count} passengers, equal-distance corridor): ` +
        `₹${cfg.sharedTwoPerPassengerInr} each (Total ₹${totalFareInr}, ` +
        `Platform fee ₹${platformFeeInr}, Driver payout ₹${driverPayoutInr}).`;
    } else {
      // Unequal-distance proportional allocation with exact sum rounding
      const rawShares = passengers.map((p) => {
        const d = Math.max(1, p.soloDistanceMeters);
        const ratio = d / totalDistance;
        const exact = totalFareInr * ratio;
        return {
          passengerId: p.passengerId,
          distanceMeters: p.soloDistanceMeters,
          distanceShareRatio: Number(ratio.toFixed(4)),
          floored: Math.floor(exact),
          fraction: exact - Math.floor(exact),
        };
      });
      let remainder = totalFareInr - rawShares.reduce((s, r) => s + r.floored, 0);
      const sortedIndices = rawShares
        .map((r, i) => ({ i, f: r.fraction }))
        .sort((a, b) => b.f - a.f);

      const bonus = new Set<number>();
      for (let k = 0; k < remainder; k++) {
        bonus.add(sortedIndices[k].i);
      }

      shares = rawShares.map((r, i) => ({
        passengerId: r.passengerId,
        distanceMeters: r.distanceMeters,
        distanceShareRatio: r.distanceShareRatio,
        fareInr: r.floored + (bonus.has(i) ? 1 : 0),
      }));

      const breakdownStr = shares
        .map((s) => `${(s.distanceMeters / 1000).toFixed(1)}km → ₹${s.fareInr}`)
        .join(', ');
      explanation =
        `Shared ride (${count} passengers, unequal-distance proportional split of ₹${totalFareInr}): ` +
        `${breakdownStr} (Platform fee ₹${platformFeeInr}, Driver payout ₹${driverPayoutInr}).`;
    }

    return {
      rideMode: 'shared',
      totalFareInr,
      platformFeeInr,
      driverPayoutInr,
      pricingRuleVersion: this.pricingRuleVersion,
      passengerShares: shares,
      explanation,
    };
  }
}
