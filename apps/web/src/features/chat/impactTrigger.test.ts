import { describe, expect, it } from 'vitest';
import { createImpactTrigger, IMPACT_TRIGGER_MEMORY, impactKey } from './impactTrigger';

describe('impactKey', () => {
  it('scopes an id and maps null to null', () => {
    expect(impactKey('local', 3)).toBe('local:3');
    expect(impactKey('m_1', 3)).toBe('m_1:3');
    expect(impactKey('local', null)).toBeNull();
  });
});

describe('createImpactTrigger', () => {
  it('fires once per new landed key', () => {
    const trigger = createImpactTrigger(null);
    expect(trigger.next(null)).toBe(false);
    expect(trigger.next('m_a:1')).toBe(true);
    expect(trigger.next('m_a:1')).toBe(false);
    expect(trigger.next('m_a:2')).toBe(true);
  });

  it('treats the key present at mount as consumed', () => {
    const trigger = createImpactTrigger('m_a:4');
    expect(trigger.next('m_a:4')).toBe(false);
    expect(trigger.next('m_a:5')).toBe(true);
  });

  it('never replays after re-renders, a reset to null or a reconnect republishing the same key', () => {
    const trigger = createImpactTrigger(null);
    expect(trigger.next('m_a:1')).toBe(true);
    for (let i = 0; i < 5; i += 1) expect(trigger.next('m_a:1')).toBe(false);
    expect(trigger.next(null)).toBe(false);
    expect(trigger.next('m_a:1')).toBe(false);
  });

  it('fires the first landing of a new Match even when the flight id is reused', () => {
    const trigger = createImpactTrigger('m_a:1');
    expect(trigger.next(null)).toBe(false);
    expect(trigger.next('m_b:1')).toBe(true);
  });

  it('keeps local and Match landings apart', () => {
    const trigger = createImpactTrigger(null);
    expect(trigger.next('local:1')).toBe(true);
    expect(trigger.next('m_a:1')).toBe(true);
    expect(trigger.next('local:1')).toBe(false);
  });

  it('remembers a bounded number of keys', () => {
    const trigger = createImpactTrigger(null);
    for (let i = 0; i <= IMPACT_TRIGGER_MEMORY; i += 1) trigger.next(`local:${i}`);
    // The oldest key fell out; the most recent ones are still consumed.
    expect(trigger.next(`local:${IMPACT_TRIGGER_MEMORY}`)).toBe(false);
    expect(trigger.next('local:0')).toBe(true);
  });
});
