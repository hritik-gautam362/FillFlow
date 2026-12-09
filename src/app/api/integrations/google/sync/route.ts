import { NextRequest } from 'next/server';
import { requireCompanyAuth } from '@/lib/auth/session';
import { requireAutomationAccess, AutomationType } from '@/lib/services/automationAccessService';
import { getCompanyGmailCutoffDate } from '@/lib/services/automationConnectionService';
import { getGoogleProviderForCompany } from '@/lib/services/email/emailProviderFactory';
import {
  processInboundEmail,
  getEmailReceivedTimestamp,
} from '@/lib/services/email/emailInboundService';
import { syncCompanyGmailMailbox } from '@/lib/services/email/gmailSyncService';
import {
  evaluateCompanyAutomationReadiness,
  isCompanyInboundAutomationAllowed,
} from '@/lib/services/companyProfileCompletionService';
import { successResponse, errorResponse, handleApiError } from '@/lib/api-response';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * POST /api/integrations/google/sync
 * Synchronizes Gmail messages for a connected company starting strictly from the connection baseline.
 * Enforces:
 * 1. Connection-date restricted discovery: queries Gmail using `after:<connection_timestamp_in_unix_seconds>`.
 * 2. Pre-fetch internalDate verification: checks candidate internalDate with format=minimal;
 *    NEVER fetches message bodies for historical candidates.
 * 3. History API checkpointing: resumes from stored historyId and safely advances cursor.
 * 4. Separate observability counters for discovered, post-cutoff, rejected, enqueued, and analyzed emails.
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({}));
    const companyId = body.companyId;

    if (!companyId) {
      return errorResponse('Company ID is required.', 400);
    }

    // Tenant isolation verification
    await requireCompanyAuth(companyId, request);

    // Verify email automation access is authorized by platform administrator
    const accessCheck = await requireAutomationAccess(companyId, AutomationType.email);
    if (!accessCheck.allowed) {
      return errorResponse(
        accessCheck.message || 'Email automation is not authorized for this workspace.',
        403
      );
    }

    // Resolve connection cutoff timestamp (fail-closed if unknown)
    const cutoffDate = await getCompanyGmailCutoffDate(companyId);
    if (!cutoffDate) {
      console.warn(`[Google Sync] Rejecting sync for company ${companyId}: Gmail connection timestamp is unrecorded.`);
      return errorResponse(
        'Gmail connection timestamp is unknown. Synchronization paused to prevent unverified historical ingestion.',
        400
      );
    }

    // Handle explicitly provided test inbounds if supplied in body
    if (Array.isArray(body.messages) || Array.isArray(body.simulatedInbounds)) {
      const provider = await getGoogleProviderForCompany(companyId);
      const explicitInbounds = [...(body.messages || body.simulatedInbounds)] as Array<{
        messageId: string;
        sender: string;
        recipient: string;
        subject: string;
        text: string;
        timestamp: number;
        metadata?: Record<string, unknown>;
      }>;

      explicitInbounds.sort((a, b) => {
        const tsA = getEmailReceivedTimestamp(a) ?? Number.MAX_SAFE_INTEGER;
        const tsB = getEmailReceivedTimestamp(b) ?? Number.MAX_SAFE_INTEGER;
        if (tsA !== tsB) return tsA - tsB;
        return (a.messageId || '').localeCompare(b.messageId || '');
      });

      const emailsDiscovered = explicitInbounds.length;
      let emailsEligiblePostCutoff = 0;
      let historicalEmailsRejected = 0;
      let emailsEnqueued = 0;
      let emailsAnalyzed = 0;
      let approvalItemsGenerated = 0;
      const processedResults = [];

      for (const simulatedInbound of explicitInbounds) {
        simulatedInbound.metadata = {
          ...(simulatedInbound.metadata || {}),
          companyId,
        };

        const emailTimestamp = getEmailReceivedTimestamp(simulatedInbound);
        if (!emailTimestamp) {
          historicalEmailsRejected++;
          processedResults.push({
            messageId: simulatedInbound.messageId,
            status: 'invalid_internal_date',
            error: 'Missing authoritative Gmail internalDate',
            skipped: true,
          });
          continue;
        }

        if (emailTimestamp < cutoffDate.getTime()) {
          historicalEmailsRejected++;
          processedResults.push({
            messageId: simulatedInbound.messageId,
            status: 'skipped_before_connection_date',
            classification: 'IRRELEVANT',
            skipped: true,
            replySent: false,
          });
          continue;
        }

        emailsEligiblePostCutoff++;
        emailsEnqueued++;

        const result = await processInboundEmail(simulatedInbound, provider);
        if (result.status === 'processed' || result.status === 'needs_review' || (result as { aiCalled?: boolean }).aiCalled) {
          emailsAnalyzed++;
        }
        if (result.approvalRequired || Boolean(result.approvalItem)) {
          approvalItemsGenerated++;
        }

        const isQueuedForApproval = Boolean(result.approvalRequired || result.approvalItem);
        const isNeedsReview = result.status === 'needs_review' || isQueuedForApproval;
        processedResults.push({
          messageId: simulatedInbound.messageId,
          status: isNeedsReview ? 'needs_review' : result.status,
          classification: result.classification,
          leadId: result.leadId,
          briefCreated: result.briefCreated,
          replySent: result.replySent,
          holdingResponseSent: Boolean(result.holdingResponseSent),
          approvalRequired: isQueuedForApproval,
          skipped:
            !isQueuedForApproval &&
            !isNeedsReview &&
            (result.status === 'skipped_irrelevant' ||
              result.status === 'duplicate_ignored' ||
              result.status === 'skipped_before_connection_date'),
        });
      }

      const holdingResponsesSent = processedResults.filter((r) => r.holdingResponseSent === true).length;

      console.log(
        '[Gmail Discovery Diagnostics]',
        JSON.stringify({
          companyId,
          connectionCutoff: cutoffDate.toISOString(),
          emailsDiscovered,
          emailsEligiblePostCutoff,
          historicalEmailsRejected,
          emailsEnqueued,
          emailsAnalyzed,
          approvalItemsGenerated,
          holdingResponsesSent,
        })
      );

      return successResponse(
        {
          syncedCount: processedResults.length,
          simulated: true,
          summary: {
            checked: emailsDiscovered,
            processed: processedResults.filter((r) => r.replySent === true).length,
            replied: processedResults.filter((r) => r.replySent === true).length,
            holdingResponsesSent,
            approvalRequired: processedResults.filter((r) => r.approvalRequired).length,
            skipped: processedResults.filter((r) => r.skipped).length,
            needsReview: processedResults.filter((r) => r.status === 'needs_review' || r.approvalRequired).length,
            failed: processedResults.filter((r) => r.status === 'error').length,
          },
          processed: processedResults,
        },
        200
      );
    }

    // -------------------------------------------------------------------------
    // STANDARD / LIVE DISCOVERY PIPELINE (Strict FIFO + Queue + History Cursor)
    // Enforce central company readiness + explicit activation gate before syncing live inbox
    // -------------------------------------------------------------------------
    const readiness = await evaluateCompanyAutomationReadiness(companyId);
    if (!isCompanyInboundAutomationAllowed(readiness)) {
      return errorResponse(readiness.statusReason, 400);
    }

    const syncResult = await syncCompanyGmailMailbox({
      companyId,
      maxResults: 20,
      triggerSource: 'manual',
    });

    return successResponse(
      {
        syncedCount: syncResult.syncedCount,
        summary: syncResult.summary,
        diagnostics: syncResult.diagnostics,
        processed: syncResult.processed,
      },
      200
    );
  } catch (error) {
    return handleApiError(error);
  }
}
