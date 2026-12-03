import { describe, expect, it } from 'vitest';
import { IDLE_INTERACTION } from '../../engines/rtc/chatController';
import {
  describeThrowHint,
  FIREBALL_SEND_FAILED,
  INTERACTION_NEEDS_PARTNER,
  INTERACTION_UNAVAILABLE,
  isThrowAvailable,
} from './chatText';

const open = { ...IDLE_INTERACTION, status: 'open', available: true } as const;

describe('throw button availability and hint', () => {
  it('is available without a partner and unavailable while a local flight plays', () => {
    expect(isThrowAvailable('idle', IDLE_INTERACTION)).toBe(true);
    expect(isThrowAvailable('searching', IDLE_INTERACTION)).toBe(true);
    expect(isThrowAvailable('connecting', { ...IDLE_INTERACTION, outgoing: 1 })).toBe(false);
    expect(describeThrowHint('idle', IDLE_INTERACTION)).toBe(INTERACTION_NEEDS_PARTNER);
  });

  it('keeps the channel rules while connected', () => {
    expect(isThrowAvailable('connected', open)).toBe(true);
    expect(isThrowAvailable('connected', IDLE_INTERACTION)).toBe(false);
    expect(describeThrowHint('connected', open)).toBeNull();
    expect(describeThrowHint('connected', IDLE_INTERACTION)).toBe(INTERACTION_UNAVAILABLE);
    expect(describeThrowHint('connected', { ...open, sendFailed: true })).toBe(FIREBALL_SEND_FAILED);
  });
});
