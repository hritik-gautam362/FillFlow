import { NextRequest } from 'next/server';
import { getCompanyById } from '@/lib/services/companyService';
import { approveAndSendItem } from '@/lib/services/aiApprovalService';
import { requireCompanyAuth } from '@/lib/auth/session';
import { successResponse, errorResponse, handleApiError } from '@/lib/api-response';
import { isNonEmptyString } from '@/lib/validators';

type RouteParams = {
  params: Promise<{ id: string; itemId: string }>;
};

export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    const { id: companyId, itemId } = await params;

    if (!isNonEmptyString(companyId) || !isNonEmptyString(itemId)) {
      return errorResponse('Company ID and Item ID parameters are required.', 400);
    }

    const authContext = await requireCompanyAuth(companyId, request);
    const userEmail = authContext.user.email?.trim();
    if (!userEmail) {
      return errorResponse('Authenticated operator email is required for approval dispatch.', 401);
    }

    const company = await getCompanyById(companyId);
    if (!company) {
      return errorResponse(`Company with id "${companyId}" not found.`, 404);
    }

    let finalDraft: string | undefined;
    let operationKey: string | undefined;
    try {
      const body = await request.json();
      finalDraft = body.finalDraft;
      operationKey = body.operationKey || body.idempotencyKey;
    } catch {
      // Empty body is acceptable; will send currentDraft
    }

    const result = await approveAndSendItem(companyId, itemId, {
      finalDraft,
      userEmail,
      operationKey,
    });

    if (!result.success) {
      return errorResponse(result.error || 'Failed to approve and send email', 400);
    }

    return successResponse(result, 200);
  } catch (error) {
    return handleApiError(error);
  }
}
