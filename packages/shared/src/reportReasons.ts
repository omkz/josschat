import { z } from 'zod';

/**
 * Fixed Report_Reason categories, shared by the Web_App picker and API validation.
 * Stored as plain strings in the `report.reason` column; append new values only.
 */
export const REPORT_REASONS = [
  'underage',
  'harassment',
  'hate',
  'violence-or-threats',
  'non-consensual-content',
  'spam-or-scam',
  'other',
] as const;

export type ReportReason = (typeof REPORT_REASONS)[number];

export const reportReasonSchema = z.enum(REPORT_REASONS);
