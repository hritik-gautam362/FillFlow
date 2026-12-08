import { NextRequest } from 'next/server';
import { requireCompanyAuth } from '@/lib/auth/session';
import { getCompanyById } from '@/lib/services/companyService';
import {
  markSkippedEmailRelevant,
  allowlistSender,
  reprocessSkippedEmail,
} from '@/lib/services/email/emailInboundService';
import { successResponse, errorResponse, handleApiError } from '@/lib/api-response';

interface RouteContext {
  params: Promise<{ id: string; messageId: string }>;
}

/**
 * POST /api/companies/[id]/automations/email/skipped/[messageId]/action
 * Executes actions on a skipped email: mark_relevant, reprocess, or allowlist.
 */
export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const { id: companyId, messageId } = await context.params;

    if (!companyId || !messageId) {
      return errorResponse('Company ID and Message ID are required.', 400);
    }

    await requireCompanyAuth(companyId, request);

    const company = await getCompanyById(companyId);
    if (!company) {
      return errorResponse('Company not found.', 404);
    }

    const body = await request.json().catch(() => ({}));
    const action = body.action as string;

    if (!action) {
      return errorResponse("Action is required ('mark_relevant', 'reprocess', or 'allowlist').", 400);
    }

    if (action === 'mark_relevant') {
      const updated = await markSkippedEmailRelevant(companyId, decodeURIComponent(messageId));
      if (!updated) {
        return errorResponse('Skipped message not found.', 404);
      }
      // Trigger pipeline reprocessing so the email is immediately drafted in the AI Approval workflow
      const reprocessResult = await reprocessSkippedEmail(companyId, decodeURIComponent(messageId)).catch((err) => {
        console.warn('[Mark Relevant Reprocess Error]:', err);
        return null;
      });
      return successResponse({ item: updated, result: reprocessResult, message: 'Message marked as relevant and processed' }, 200);
    }

    if (action === 'reprocess') {
      const result = await reprocessSkippedEmail(companyId, decodeURIComponent(messageId));
      return successResponse({ result, message: 'Reprocess pipeline completed' }, 200);
    }

    if (action === 'allowlist') {
      const senderEmail = (body.senderEmail as string) || '';
      if (!senderEmail) {
        return errorResponse('Sender email address is required for allowlisting.', 400);
      }
      const updatedList = await allowlistSender(companyId, senderEmail);
      return successResponse({ allowlistedSenders: updatedList, message: `Sender ${senderEmail} allowlisted` }, 200);
    }

    return errorResponse(`Unsupported action: ${action}`, 400);
  } catch (error) {
    return handleApiError(error);
  }
}
