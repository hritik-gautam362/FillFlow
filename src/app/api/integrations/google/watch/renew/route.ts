import { NextRequest } from 'next/server';
import { renewGmailWatchIfNeeded, renewAllExpiringWatches } from '@/lib/services/email/gmailWatchService';
import { verifyCronAuth } from '@/lib/auth/cronAuth';
import { successResponse, errorResponse, handleApiError } from '@/lib/api-response';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * POST /api/integrations/google/watch/renew
 * Scheduled or on-demand renewal endpoint for Gmail push notification watches.
 * Can be invoked by external cron jobs (e.g. Vercel Cron, Google Cloud Scheduler)
 * or triggered per company.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = verifyCronAuth(request);
    if (!auth.authorized) {
      return errorResponse(auth.error || 'Unauthorized', auth.status || 401);
    }

    const body = await request.json().catch(() => ({}));
    const companyId = body.companyId;

    if (companyId) {
      const result = await renewGmailWatchIfNeeded(companyId, body.thresholdHours || 48);
      return successResponse(result, 200);
    }

    // Otherwise renew all expiring watches across all companies
    const scanResult = await renewAllExpiringWatches(body.thresholdHours || 48);
    return successResponse(scanResult, 200);
  } catch (error) {
    return handleApiError(error);
  }
}

/**
 * GET /api/integrations/google/watch/renew
 * Quick health-check or cron ping for watch renewal.
 */
export async function GET(request: NextRequest) {
  try {
    const auth = verifyCronAuth(request);
    if (!auth.authorized) {
      return errorResponse(auth.error || 'Unauthorized', auth.status || 401);
    }

    const scanResult = await renewAllExpiringWatches(48);
    return successResponse(scanResult, 200);
  } catch (error) {
    return handleApiError(error);
  }
}
