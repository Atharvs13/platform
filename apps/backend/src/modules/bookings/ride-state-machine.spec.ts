import { ConflictException } from '@nestjs/common';
import { RideLifecycleState, RideStateMachine } from './ride-state-machine';

describe('RideStateMachine (unit)', () => {
  const validPairs: Array<[RideLifecycleState, RideLifecycleState]> = [
    ['requested', 'matching'],
    ['requested', 'cancelled'],
    ['matching', 'offered'],
    ['matching', 'cancelled'],
    ['offered', 'assigned'],
    ['offered', 'matching'],
    ['offered', 'cancelled'],
    ['assigned', 'in_progress'],
    ['assigned', 'cancelled'],
    ['in_progress', 'completed'],
    ['in_progress', 'cancelled'],
  ];

  it.each(validPairs)('allows transition %s -> %s', (from, to) => {
    expect(RideStateMachine.canTransition(from, to)).toBe(true);
    expect(() => RideStateMachine.assertTransition(from, to)).not.toThrow();
  });

  const invalidPairs: Array<[RideLifecycleState, RideLifecycleState]> = [
    ['requested', 'completed'],
    ['requested', 'assigned'],
    ['matching', 'in_progress'],
    ['offered', 'completed'],
    ['completed', 'cancelled'],
    ['completed', 'in_progress'],
    ['cancelled', 'matching'],
    ['cancelled', 'assigned'],
  ];

  it.each(invalidPairs)('rejects invalid transition %s -> %s', (from, to) => {
    expect(RideStateMachine.canTransition(from, to)).toBe(false);
    expect(() => RideStateMachine.assertTransition(from, to)).toThrow(ConflictException);
  });

  it('identifies terminal states accurately', () => {
    expect(RideStateMachine.isTerminal('completed')).toBe(true);
    expect(RideStateMachine.isTerminal('cancelled')).toBe(true);
    expect(RideStateMachine.isTerminal('in_progress')).toBe(false);
  });

  describe('passenger cancellation policy', () => {
    it.each(['requested', 'matching', 'offered', 'assigned'] as RideLifecycleState[])(
      'lets a passenger cancel while %s',
      (state) => {
        expect(RideStateMachine.canPassengerCancel(state)).toBe(true);
      },
    );

    it.each(['in_progress', 'completed', 'cancelled'] as RideLifecycleState[])(
      'does not let a passenger cancel while %s',
      (state) => {
        expect(RideStateMachine.canPassengerCancel(state)).toBe(false);
      },
    );
  });
});
