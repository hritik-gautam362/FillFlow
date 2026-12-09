import { NextRequest } from 'next/server';
import { requireCompanyAuth } from '@/lib/auth/session';
import {
  evaluateCompanyAutomationReadiness,
  setCompanyEmailAutomationActivation,
  setCompanyProfileMetadataOptions,
  CompanySectionKey,
  OPTIONAL_APPLICABLE_SECTIONS,
} from '@/lib/services/companyProfileCompletionService';
import { successResponse, errorResponse, handleApiError } from '@/lib/api-response';
import { isNonEmptyString } from '@/lib/validators';

export const dynamic = 'force-dynamic';

type RouteContext = {
  params: Promise<{ id: string }>;
};

/**
 * GET /api/companies/[id]/automations/email/activation
 * Returns company dataset readiness and email automation activation state.
 */
export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const { id: companyId } = await context.params;
    if (!isNonEmptyString(companyId)) {
      return errorResponse('Company ID is required.', 400);
    }

    await requireCompanyAuth(companyId, request);
    const readiness = await evaluateCompanyAutomationReadiness(companyId);
    return successResponse(readiness, 200);
  } catch (error) {
    return handleApiError(error);
  }
}

/**
 * POST /api/companies/[id]/automations/email/activation
 * Explicitly enables or disables email automation for a company once required
 * company information and Gmail connection are completed.
 */
export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const { id: companyId } = await context.params;
    if (!isNonEmptyString(companyId)) {
      return errorResponse('Company ID is required.', 400);
    }

    await requireCompanyAuth(companyId, request);

    const body = await request.json().catch(() => null);
    if (!body || typeof body.enabled !== 'boolean') {
      return errorResponse('Request body must contain boolean "enabled".', 400);
    }

    try {
      const readiness = await setCompanyEmailAutomationActivation(companyId, body.enabled);
      return successResponse(readiness, 200);
    } catch (ruleErr) {
      return errorResponse((ruleErr as Error).message, 400);
    }
  } catch (error) {
    return handleApiError(error);
  }
}

/**
 * PATCH /api/companies/[id]/automations/email/activation
 * Updates optional applicability sections (pricing, policies, faqs) and/or supportEmail,
 * recomputing central company completion readiness from DB records.
 */
export async function PATCH(request: NextRequest, context: RouteContext) {
  try {
    const { id: companyId } = await context.params;
    if (!isNonEmptyString(companyId)) {
      return errorResponse('Company ID is required.', 400);
    }

    await requireCompanyAuth(companyId, request);

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return errorResponse('Invalid request body.', 400);
    }

    let notApplicableSections: CompanySectionKey[] | undefined;
    if (body.notApplicableSections !== undefined) {
      if (!Array.isArray(body.notApplicableSections)) {
        return errorResponse('notApplicableSections must be an array.', 400);
      }
      notApplicableSections = body.notApplicableSections.filter(
        (s: unknown): s is CompanySectionKey =>
          typeof s === 'string' && OPTIONAL_APPLICABLE_SECTIONS.has(s as CompanySectionKey)
      );
    }

    const supportEmail =
      body.supportEmail !== undefined
        ? body.supportEmail === null
          ? null
          : String(body.supportEmail)
        : undefined;

    try {
      const readiness = await setCompanyProfileMetadataOptions(companyId, {
        notApplicableSections,
        supportEmail,
      });
      return successResponse(readiness, 200);
    } catch (ruleErr) {
      return errorResponse((ruleErr as Error).message, 400);
    }
  } catch (error) {
    return handleApiError(error);
  }
}
