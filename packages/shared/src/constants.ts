// Tunable constants shared by apps/web and apps/api.
// Source: design.md "Constants" table of the m2-random-video-chat spec.
// Requirement references are given per constant.

/** Signaling protocol version carried as `v` on every message (R5.4). */
export const PROTOCOL_VERSION = 1;

/** Maximum UTF-8 byte size of one signaling message, checked before JSON.parse (R5.5). */
export const MAX_SIGNALING_MESSAGE_BYTES = 16 * 1024;

/** Per-connection signaling rate limit: sustained messages per second (R5.6). */
export const RATE_LIMIT_PER_SEC = 20;

/** Per-connection signaling rate limit: token-bucket burst size (R5.6). */
export const RATE_LIMIT_BURST = 40;

/** Interval between server heartbeat pings (R5.8). */
export const HEARTBEAT_INTERVAL_MS = 20_000;

/** A fixed-window rate limit: at most `limit` attempts per `windowMs`. */
export type WindowRateLimit = Readonly<{ limit: number; windowMs: number }>;

/** Sign-in attempts per IP + email (R3.8). */
export const SIGN_IN_RATE_LIMIT: WindowRateLimit = Object.freeze({ limit: 5, windowMs: 60_000 });

/** Minimum tester password length (R3.4). */
export const PASSWORD_MIN_LENGTH = 12;

/** Deadline for closing sockets of a revoked or signed-out session (R3.11). */
export const SESSION_CLOSE_DEADLINE_MS = 60_000;

/** Current version of the adult self-attestation terms (R4.4). */
export const ATTESTATION_TERMS_VERSION = 1;

/** Cooldown before the same pair may be matched again after Next (R6.10). */
export const REMATCH_COOLDOWN_MS = 5_000;

/** Time a Match is kept after one Tester's socket closes (R7.4). */
export const RECONNECT_GRACE_MS = 10_000;

/** Time allowed for a Peer_Connection to reach connected after match creation (R7.8). */
export const CONNECT_TIMEOUT_MS = 20_000;

/** Time allowed for an ICE restart to reconnect before the Match ends (R7.9). */
export const ICE_RESTART_GRACE_MS = 10_000;

/** Negotiation_Generation of a freshly created Match (R8.9). */
export const INITIAL_NEGOTIATION_GENERATION = 1;

/**
 * Highest Negotiation_Generation a Match may reach (R7.9, R8.9). Accepted resumes and
 * ICE restarts each increment the generation; one that would exceed this cap ends the
 * Match with `connect-failed`, so recovery attempts cannot repeat indefinitely.
 */
export const MAX_NEGOTIATION_GENERATION = 8;

/** Signaling reconnect exponential backoff bounds (R7.7). */
export const BACKOFF_MIN_MS = 1_000;
export const BACKOFF_MAX_MS = 30_000;

/**
 * Maximum ICE candidates the Web_App buffers before the remote description is set (R8.6),
 * and maximum ICE candidates the API_Server forwards per tester per Match, counted across
 * generations (R8.7).
 */
export const ICE_BUFFER_MAX = 100;

/** Lifetime of issued TURN credentials (R9.2). */
export const TURN_CREDENTIAL_TTL_MS = 3_600_000;

/** How long after a Match ends it may still be reported or blocked (R12.4). */
export const REPORT_WINDOW_MS = 300_000;

/** Reports per Tester (R12.5). */
export const REPORT_RATE_LIMIT: WindowRateLimit = Object.freeze({ limit: 10, windowMs: 3_600_000 });

/** Target latency for mute and camera-off controls to take effect (R11.1, R11.2). */
export const MEDIA_CONTROL_TARGET_MS = 200;

/** Remote video without new frames for this long is shown as frozen (R10.10). */
export const REMOTE_FREEZE_MS = 3_000;

/** Frame rate requested from `canvas.captureStream` (R10.2). */
export const CAPTURE_FPS = 30;
