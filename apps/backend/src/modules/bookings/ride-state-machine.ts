import { ConflictException } from '@nestjs/common';

export type RideLifecycleState =
  | 'requested'
  | 'matching'
  | 'offered'
  | 'assigned'
  | 'in_progress'
  | 'completed'
  | 'cancelled';

const ALLOWED_TRANSITIONS: Record<RideLifecycleState, ReadonlyArray<RideLifecycleState>> = {
  requested: ['matching', 'cancelled'],
  matching: ['offered', 'cancelled'],
  offered: ['assigned', 'matching', 'cancelled'],
  assigned: ['in_progress', 'cancelled'],
  in_progress: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

/**
 * States in which a PASSENGER may cancel. Once the trip is in progress (or finished) the
 * passenger can no longer cancel unilaterally; that needs an admin/support flow.
 * The generic transition table above still allows in_progress -> cancelled for such flows.
 */
const PASSENGER_CANCELLABLE: ReadonlyArray<RideLifecycleState> = [
  'requested',
  'matching',
  'offered',
  'assigned',
];

export class RideStateMachine {
  static canPassengerCancel(state: RideLifecycleState): boolean {
    return PASSENGER_CANCELLABLE.includes(state);
  }

  static canTransition(from: RideLifecycleState, to: RideLifecycleState): boolean {
    const allowed = ALLOWED_TRANSITIONS[from];
    return Array.isArray(allowed) && allowed.includes(to);
  }

  static assertTransition(from: RideLifecycleState, to: RideLifecycleState): void {
    if (!this.canTransition(from, to)) {
      throw new ConflictException(`Invalid ride state transition: ${from} -> ${to}`);
    }
  }

  static isTerminal(state: RideLifecycleState): boolean {
    return state === 'completed' || state === 'cancelled';
  }
}
