/**
 * Users module service: Adult_Attestation records and the eligibility check
 * (design "users", R4.3, R4.4, R4.5, R6.5).
 *
 * Pure functions over an injected database and clock, so the HTTP routes and
 * the signaling module's queue entry share one server-side check.
 */
import { randomUUID } from 'node:crypto';
import { ATTESTATION_TERMS_VERSION } from '@josschat/shared';
import { eq } from 'drizzle-orm';
import type { AppDatabase } from '../../infrastructure/database/client';
import { attestation, user } from '../../infrastructure/database/schema';
import { TESTER_ROLE } from '../auth/auth';

/** Returns the current time. Injected so tests control expiry and timestamps. */
export type Clock = () => Date;

export const systemClock: Clock = () => new Date();

export interface AttestationStatus {
  /** True when the stored attestation matches `ATTESTATION_TERMS_VERSION`. */
  readonly current: boolean;
  /** The terms version the Tester must confirm (always the current one). */
  readonly termsVersion: number;
}

/** Reasons map to the signaling error codes `not-eligible` and `attestation-required`. */
export type Eligibility =
  | { readonly eligible: true }
  | { readonly eligible: false; readonly reason: 'not-eligible' | 'attestation-required' };

/** Session fields the eligibility check needs (see `SessionInfo` in the auth module). */
export interface EligibilitySession {
  readonly userId: string;
  readonly expiresAt: Date;
}

/**
 * Stores the Tester's Adult_Attestation with the current terms version and the
 * clock's timestamp (R4.3). One row per user: a repeated confirmation replaces
 * the version and timestamp of the existing row.
 */
export function recordAttestation(db: AppDatabase, userId: string, now: Date): AttestationStatus {
  db.insert(attestation)
    .values({ id: randomUUID(), userId, termsVersion: ATTESTATION_TERMS_VERSION, attestedAt: now })
    .onConflictDoUpdate({
      target: attestation.userId,
      set: { termsVersion: ATTESTATION_TERMS_VERSION, attestedAt: now },
    })
    .run();
  return { current: true, termsVersion: ATTESTATION_TERMS_VERSION };
}

/** Whether the Tester's stored attestation matches the current terms version. */
export function getAttestationStatus(db: AppDatabase, userId: string): AttestationStatus {
  const row = db
    .select({ termsVersion: attestation.termsVersion })
    .from(attestation)
    .where(eq(attestation.userId, userId))
    .get();
  return {
    current: row?.termsVersion === ATTESTATION_TERMS_VERSION,
    termsVersion: ATTESTATION_TERMS_VERSION,
  };
}

/**
 * True when the account exists and is not disabled. A ban with an expiry in
 * the past no longer disables the account (admin plugin semantics).
 */
export function isAccountEnabled(db: AppDatabase, userId: string, now: Date): boolean {
  const row = db
    .select({ banned: user.banned, banExpires: user.banExpires })
    .from(user)
    .where(eq(user.id, userId))
    .get();
  if (row === undefined) return false;
  if (row.banned !== true) return true;
  return row.banExpires !== null && row.banExpires.getTime() <= now.getTime();
}

/**
 * True when the account's stored role is exactly `user` (R3.1, R3.2). Null,
 * unknown and `admin` roles, and missing accounts, are not Testers. The role is
 * read from the database on every call, never from the session.
 */
export function isTesterAccount(db: AppDatabase, userId: string): boolean {
  const row = db.select({ role: user.role }).from(user).where(eq(user.id, userId)).get();
  return row?.role === TESTER_ROLE;
}

/**
 * Eligible_Tester check (R4.4, R4.5, R6.5): a valid, unexpired session, an
 * enabled account and a current Adult_Attestation. The account state is read
 * from the database, never from client state or a cached session.
 */
export function getEligibility(
  db: AppDatabase,
  session: EligibilitySession | null,
  now: Date,
): Eligibility {
  if (session === null || session.expiresAt.getTime() <= now.getTime()) {
    return { eligible: false, reason: 'not-eligible' };
  }
  if (!isAccountEnabled(db, session.userId, now)) return { eligible: false, reason: 'not-eligible' };
  // Defense in depth: only Testers may queue (R3.3).
  if (!isTesterAccount(db, session.userId)) return { eligible: false, reason: 'not-eligible' };
  if (!getAttestationStatus(db, session.userId).current) {
    return { eligible: false, reason: 'attestation-required' };
  }
  return { eligible: true };
}
