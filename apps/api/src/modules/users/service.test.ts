/**
 * Attestation storage and the Eligible_Tester check against a real migrated
 * database and Tester accounts (R4.3, R4.4, R4.5).
 */
import { ATTESTATION_TERMS_VERSION } from '@josschat/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getAttestationStatus, getEligibility, isAccountEnabled, recordAttestation } from './service';
import { createUsersTestContext, TEST_PASSWORD, type UsersTestContext } from './testSupport';

const EMAIL = 'tester@example.com';
const NOW = new Date('2030-01-01T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;

describe('users service', () => {
  let ctx: UsersTestContext;
  let userId: string;

  beforeEach(async () => {
    ctx = createUsersTestContext();
    userId = (await ctx.testers.create(EMAIL, TEST_PASSWORD)).userId;
  });
  afterEach(() => ctx.dispose());

  const validSession = () => ({ userId, expiresAt: new Date(NOW.getTime() + HOUR) });
  const attestationRows = () =>
    ctx.handle.sqlite
      .prepare('select terms_version as termsVersion, attested_at as attestedAt from attestation where user_id = ?')
      .all(userId);
  const setBan = (banned: boolean, banExpires: Date | null) =>
    ctx.handle.sqlite
      .prepare('update user set banned = ?, ban_expires = ? where id = ?')
      .run(banned ? 1 : 0, banExpires?.getTime() ?? null, userId);

  it('stores the attestation with the current terms version and timestamp', () => {
    expect(recordAttestation(ctx.handle.db, userId, NOW)).toEqual({
      current: true,
      termsVersion: ATTESTATION_TERMS_VERSION,
    });
    expect(attestationRows()).toEqual([{ termsVersion: ATTESTATION_TERMS_VERSION, attestedAt: NOW.getTime() }]);
    expect(getAttestationStatus(ctx.handle.db, userId).current).toBe(true);
  });

  it('upserts a repeated confirmation into the single row', () => {
    recordAttestation(ctx.handle.db, userId, NOW);
    const later = new Date(NOW.getTime() + HOUR);
    recordAttestation(ctx.handle.db, userId, later);
    expect(attestationRows()).toEqual([{ termsVersion: ATTESTATION_TERMS_VERSION, attestedAt: later.getTime() }]);
  });

  it('requires attestation when it is missing', () => {
    expect(getAttestationStatus(ctx.handle.db, userId)).toEqual({
      current: false,
      termsVersion: ATTESTATION_TERMS_VERSION,
    });
    expect(getEligibility(ctx.handle.db, validSession(), NOW)).toEqual({
      eligible: false,
      reason: 'attestation-required',
    });
  });

  it('requires attestation when the stored terms version is outdated', () => {
    ctx.handle.sqlite
      .prepare('insert into attestation (id, user_id, terms_version, attested_at) values (?, ?, ?, ?)')
      .run('old', userId, ATTESTATION_TERMS_VERSION - 1, NOW.getTime());
    expect(getAttestationStatus(ctx.handle.db, userId).current).toBe(false);
    expect(getEligibility(ctx.handle.db, validSession(), NOW)).toEqual({
      eligible: false,
      reason: 'attestation-required',
    });
    // Confirming again replaces the outdated version.
    recordAttestation(ctx.handle.db, userId, NOW);
    expect(getEligibility(ctx.handle.db, validSession(), NOW)).toEqual({ eligible: true });
  });

  it('is eligible with a valid session, enabled account and current attestation', () => {
    recordAttestation(ctx.handle.db, userId, NOW);
    expect(getEligibility(ctx.handle.db, validSession(), NOW)).toEqual({ eligible: true });
  });

  it('is not eligible without a session or with an expired one', () => {
    recordAttestation(ctx.handle.db, userId, NOW);
    expect(getEligibility(ctx.handle.db, null, NOW)).toEqual({ eligible: false, reason: 'not-eligible' });
    expect(getEligibility(ctx.handle.db, { userId, expiresAt: NOW }, NOW)).toEqual({
      eligible: false,
      reason: 'not-eligible',
    });
  });

  it('is not eligible for an unknown user', () => {
    expect(isAccountEnabled(ctx.handle.db, 'missing-user', NOW)).toBe(false);
    expect(getEligibility(ctx.handle.db, { userId: 'missing-user', expiresAt: validSession().expiresAt }, NOW)).toEqual({
      eligible: false,
      reason: 'not-eligible',
    });
  });

  it('is not eligible while the account is disabled, even with a current attestation', async () => {
    recordAttestation(ctx.handle.db, userId, NOW);
    await ctx.testers.disable(EMAIL);
    expect(isAccountEnabled(ctx.handle.db, userId, NOW)).toBe(false);
    expect(getEligibility(ctx.handle.db, validSession(), NOW)).toEqual({ eligible: false, reason: 'not-eligible' });

    // A ban with an expiry still in the future also disables the account.
    setBan(true, new Date(NOW.getTime() + HOUR));
    expect(getEligibility(ctx.handle.db, validSession(), NOW)).toEqual({ eligible: false, reason: 'not-eligible' });
  });

  it('becomes eligible again once a ban has expired or the account is enabled', async () => {
    recordAttestation(ctx.handle.db, userId, NOW);
    setBan(true, new Date(NOW.getTime() - 1));
    expect(isAccountEnabled(ctx.handle.db, userId, NOW)).toBe(true);
    expect(getEligibility(ctx.handle.db, validSession(), NOW)).toEqual({ eligible: true });

    await ctx.testers.disable(EMAIL);
    await ctx.testers.enable(EMAIL);
    expect(getEligibility(ctx.handle.db, validSession(), NOW)).toEqual({ eligible: true });
  });
});
