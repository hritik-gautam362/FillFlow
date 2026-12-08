import { NextRequest } from 'next/server';

export interface CronAuthResult {
  authorized: boolean;
  error?: string;
  status?: number;
}

/**
 * Verifies cron/scheduled requests using CRON_SECRET (`Authorization: Bearer <secret>`
 * or `x-cron-secret` header). Always fails closed in production when CRON_SECRET is unset.
 */
export function verifyCronAuth(request: NextRequest, scope = 'Cron'): CronAuthResult {
  const cronSecret = process.env.CRON_SECRET;
  const isProduction = process.env.NODE_ENV === 'production';

  if (!cronSecret) {
    if (isProduction) {
      console.error(`[${scope}] CRITICAL: CRON_SECRET is not configured in production. Failing closed.`);
      return { authorized: false, error: 'Unauthorized: CRON_SECRET is required in production.', status: 401 };
    }
    return { authorized: true };
  }

  const authHeader = request.headers.get('authorization') || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : '';
  const customSecret = request.headers.get('x-cron-secret');

  if (bearer !== cronSecret && customSecret !== cronSecret) {
    return { authorized: false, error: 'Unauthorized: Invalid cron secret.', status: 401 };
  }

  return { authorized: true };
}
