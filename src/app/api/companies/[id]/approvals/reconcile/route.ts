import { NextRequest } from 'next/server';
import { getCompanyById } from '@/lib/services/companyService';
import { reconcileUncertainSendAttempts } from '@/lib/services/aiApprovalService';
import { requireCompanyAuth } from '@/lib/auth/session';
import { successResponse, errorResponse, handleApiError } from '@/lib/api-response';
import { isNonEmptyString } from '@/lib/validators';

type RouteParams = {
  params: Promise<{ id: string }>;
};

/**
 * POST /api/companies/[id]/approvals/reconcile
 * Trigger reconciliation of UNCERTAIN or expired INITIATED send attempts.
 * Verifies outbound message presence via Gmail thread evidence.
 * NEVER automatically resends duplicate emails.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    const { id: companyId } = await params;

    if (!isNonEmptyString(companyId)) {
      return errorResponse('Company ID parameter is required.', 400);
    }

    await requireCompanyAuth(companyId, request);

    const company = await getCompanyById(companyId);
    if (!company) {
      return errorResponse(`Company with id "${companyId}" not found.`, 404);
    }

    const summary = await reconcileUncertainSendAttempts(companyId);

    return successResponse({
      message: 'Reconciliation completed',
      ...summary,
    }, 200);
  } catch (error) {
    return handleApiError(error);
  }
}

