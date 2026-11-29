/**
 * Drizzle schema for the API database (design "Database", R2.1, R15.3).
 *
 * Better Auth tables (`user`, `session`, `account`, `verification`) follow the
 * core schema of better-auth 1.7 plus the admin plugin fields. The Drizzle
 * adapter maps models by the JavaScript property names below, so the SQL column
 * names may stay snake_case like the rest of the schema.
 *
 * `session.ip_address` exists only because Better Auth's session model declares
 * it. Better Auth IP tracking stays on (its rate limiter keys on the client
 * IP), and the Auth_Service session create/update hooks set `ipAddress` to
 * null, so the column always stays NULL (R15.5). No other table has an IP
 * column.
 */
import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

/** Millisecond Unix time as computed by SQLite, matching `timestamp_ms` columns. */
const nowMs = sql`(cast(unixepoch('subsecond') * 1000 as integer))`;

// --- Better Auth (core + admin plugin) ---

export const user = sqliteTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: integer('email_verified', { mode: 'boolean' }).default(false).notNull(),
  image: text('image'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).default(nowMs).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
    .default(nowMs)
    .$onUpdate(() => new Date())
    .notNull(),
  // Admin plugin
  role: text('role'),
  banned: integer('banned', { mode: 'boolean' }).default(false),
  banReason: text('ban_reason'),
  banExpires: integer('ban_expires', { mode: 'timestamp_ms' }),
});

export const session = sqliteTable(
  'session',
  {
    id: text('id').primaryKey(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    token: text('token').notNull().unique(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).default(nowMs).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .$onUpdate(() => new Date())
      .notNull(),
    // Declared by Better Auth's session model; always NULL because session hooks null it (R15.5).
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    // Admin plugin
    impersonatedBy: text('impersonated_by'),
  },
  (table) => [index('session_user_id_idx').on(table.userId)],
);

export const account = sqliteTable(
  'account',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: integer('access_token_expires_at', { mode: 'timestamp_ms' }),
    refreshTokenExpiresAt: integer('refresh_token_expires_at', { mode: 'timestamp_ms' }),
    scope: text('scope'),
    password: text('password'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).default(nowMs).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index('account_user_id_idx').on(table.userId)],
);

export const verification = sqliteTable(
  'verification',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).default(nowMs).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index('verification_identifier_idx').on(table.identifier)],
);

// --- JossChat (M2) ---

/** Adult self-attestation: one current row per user (terms version + timestamp). */
export const attestation = sqliteTable(
  'attestation',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    termsVersion: integer('terms_version').notNull(),
    attestedAt: integer('attested_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (table) => [uniqueIndex('attestation_user_id_unique').on(table.userId)],
);

/**
 * Block between two users. `pairKey` is the sorted "minId:maxId" key, so
 * "neither blocks the other" is one indexed lookup and a pair is stored once
 * whichever side blocked first.
 */
export const block = sqliteTable(
  'block',
  {
    id: text('id').primaryKey(),
    blockerId: text('blocker_id')
      .notNull()
      .references(() => user.id),
    blockedId: text('blocked_id')
      .notNull()
      .references(() => user.id),
    pairKey: text('pair_key').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (table) => [uniqueIndex('block_pair_key_unique').on(table.pairKey)],
);

/** Report metadata only (R12.3, R15.3): no media, no IP address. */
export const report = sqliteTable(
  'report',
  {
    id: text('id').primaryKey(),
    reporterId: text('reporter_id')
      .notNull()
      .references(() => user.id),
    reportedId: text('reported_id')
      .notNull()
      .references(() => user.id),
    matchId: text('match_id').notNull(),
    reason: text('reason').notNull(), // one of REPORT_REASONS, validated at the boundary
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (table) => [index('report_reported_id_idx').on(table.reportedId)],
);

/** Tables passed to Better Auth's Drizzle adapter. */
export const authSchema = { user, session, account, verification } as const;
