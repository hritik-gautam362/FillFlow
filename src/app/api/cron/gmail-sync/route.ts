import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { AutomationType, ConnectionStatus } from '@prisma/client';
import { verifyCronAuth } from '@/lib/auth/cronAuth';
import { requireAutomationAccess } from '@/lib/services/automationAccessService';
import {
  evaluateCompanyAutomationReadiness,
  isCompanyInboundAutomationAllowed,
} from '@/lib/services/companyProfileCompletionService';
import { syncCompanyGmailMailbox } from '@/lib/services/email/gmailSyncService';
import { renewGmailWatchIfNeeded } from '@/lib/services/email/gmailWatchService';
import { successResponse, errorResponse, handleApiError } from '@/lib/api-response';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

async function executeScheduledGmailSync(companyFilterId?: string) {
  const connections = await prisma.automationConnection.findMany({
    where: {
      automationType: AutomationType.email,
      provider: 'google',
      status: ConnectionStatus.connected,
      ...(companyFilterId ? { companyId: companyFilterId } : {}),
    },
    select: {
      companyId: true,
    },
  });

  const results: Array<{
    companyId: string;
    status: 'synced' | 'skipped_locked' | 'error';
    syncedCount?: number;
    recoveredQueueTasks?: number;
    watchRenewed?: boolean;
    error?: string;
  }> = [];

  for (const conn of connections) {
    try {
      const accessCheck = await requireAutomationAccess(conn.companyId, AutomationType.email);
      if (!accessCheck.allowed) {
        results.push({
          companyId: conn.companyId,
          status: 'skipped_locked',
          error: accessCheck.message || 'Email automation disabled for company',
        });
        continue;
      }

      const readiness = await evaluateCompanyAutomationReadiness(conn.companyId);
      if (!isCompanyInboundAutomationAllowed(readiness)) {
        results.push({
          companyId: conn.companyId,
          status: 'skipped_locked',
          error: readiness.statusReason,
        });
        continue;
      }

      const syncRes = await syncCompanyGmailMailbox({
        companyId: conn.companyId,
        maxResults: 25,
        triggerSource: 'cron',
      });

      const watchRes = await renewGmailWatchIfNeeded(conn.companyId, 48).catch(() => ({
        renewed: false,
      }));

      results.push({
        companyId: conn.companyId,
        status: 'synced',
        syncedCount: syncRes.syncedCount,
        recoveredQueueTasks: syncRes.recoveredQueueTasks,
        watchRenewed: watchRes.renewed,
      });
    } catch (err) {
      const msg = (err as Error).message || 'Gmail sync failed';
      console.error(`[Gmail Cron Sync] Failed syncing company ${conn.companyId}:`, msg);
      results.push({
        companyId: conn.companyId,
        status: 'error',
        error: msg,
      });
    }
  }

  return {
    totalConnectedWorkspaces: connections.length,
    syncedWorkspaces: results.filter((r) => r.status === 'synced').length,
    failedWorkspaces: results.filter((r) => r.status === 'error').length,
    results,
  };
}

/**
 * GET /api/cron/gmail-sync
 * Scheduled Vercel Cron fallback that recovers pending queue tasks, synchronizes unread/history
 * messages in strict FIFO order across all connected Google workspaces, and renews expiring watches.
 */
export async function GET(request: NextRequest) {
  try {
    const auth = verifyCronAuth(request, 'Gmail Cron Sync');
    if (!auth.authorized) {
      return errorResponse(auth.error || 'Unauthorized', auth.status || 401);
    }

    const summary = await executeScheduledGmailSync();
    return successResponse(summary, 200);
  } catch (error) {
    return handleApiError(error);
  }
}

/**
 * POST /api/cron/gmail-sync
 * External scheduler trigger (e.g. Cloud Scheduler / QStash) supporting optional `{ companyId }` scoping.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = verifyCronAuth(request, 'Gmail Cron Sync');
    if (!auth.authorized) {
      return errorResponse(auth.error || 'Unauthorized', auth.status || 401);
    }

    const body = await request.json().catch(() => ({}));
    const companyId = typeof body?.companyId === 'string' && body.companyId.trim() ? body.companyId.trim() : undefined;
    const summary = await executeScheduledGmailSync(companyId);
    return successResponse(summary, 200);
  } catch (error) {
    return handleApiError(error);
  }
}
