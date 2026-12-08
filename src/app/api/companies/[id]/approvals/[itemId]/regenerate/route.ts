import { NextRequest } from 'next/server';
import { getCompanyById } from '@/lib/services/companyService';
import { regenerateApprovalDraft } from '@/lib/services/aiApprovalService';
import { requireCompanyAuth } from '@/lib/auth/session';
import { successResponse, errorResponse, handleApiError } from '@/lib/api-response';
import { isNonEmptyString } from '@/lib/validators';
import { DraftVariationStyle } from '@/lib/ai/approvalTypes';

type RouteParams = {
  params: Promise<{ id: string; itemId: string }>;
};

// Regex for valid Idempotency-Key format: 16-128 chars, alphanumeric, underscores, hyphens, periods
const IDEMPOTENCY_KEY_REGEX = /^[a-zA-Z0-9_\-\.]{16,128}$/;

export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    const { id: companyId, itemId } = await params;

    if (!isNonEmptyString(companyId) || !isNonEmptyString(itemId)) {
      return errorResponse('Company ID and Item ID parameters are required.', 400);
    }

    // 1. Authenticate user and verify company authorization
    await requireCompanyAuth(companyId, request);

    const company = await getCompanyById(companyId);
    if (!company) {
      return errorResponse(`Company with id "${companyId}" not found.`, 404);
    }

    // 2. Validate Idempotency-Key header
    const idempotencyKey =
      request.headers.get('idempotency-key') ||
      request.headers.get('x-idempotency-key');

    if (!idempotencyKey) {
      return errorResponse(
        'Missing required "Idempotency-Key" header.',
        400,
        { code: 'MISSING_IDEMPOTENCY_KEY' }
      );
    }

    if (!IDEMPOTENCY_KEY_REGEX.test(idempotencyKey)) {
      return errorResponse(
        'Malformed "Idempotency-Key" header. Key must be 16-128 characters containing only alphanumeric characters, hyphens, underscores, or periods.',
        400,
        { code: 'MALFORMED_IDEMPOTENCY_KEY' }
      );
    }

    // 3. Parse and validate request body
    const body = await request.json();
    const variationStyle: DraftVariationStyle = body.variationStyle || 'professional';
    const instructions: string | undefined = body.instructions;

    // 4. Delegate to durable regeneration engine with strict client key (no random fallback)
    const result = await regenerateApprovalDraft(
      companyId,
      itemId,
      variationStyle,
      instructions,
      {
        regenerationKey: idempotencyKey,
        allowGeneratedFallback: false,
      }
    );

    if (!result.success) {
      if (result.code === 'IDEMPOTENCY_CONFLICT') {
        return errorResponse(
          result.error || 'Idempotency conflict: regeneration key was previously used with a different request payload.',
          409,
          { code: 'IDEMPOTENCY_CONFLICT' }
        );
      }
      return errorResponse(result.error || 'Failed to regenerate draft variation', 400, { code: result.code });
    }

    // Format result for HTTP JSON serialization (convert BigInt fields to strings)
    const formattedResult = {
      ...result,
      operation: result.operation
        ? {
            ...result.operation,
            leaseGeneration: result.operation.leaseGeneration.toString(),
          }
        : undefined,
    };

    return successResponse(formattedResult, 200);
  } catch (error) {
    return handleApiError(error);
  }
}
