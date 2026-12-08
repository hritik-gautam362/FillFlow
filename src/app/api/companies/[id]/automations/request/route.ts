import { NextRequest } from 'next/server';
import { getCompanyById } from '@/lib/services/companyService';
import {
  AutomationType,
  requestAutomationApproval,
  getCompanyAutomations,
} from '@/lib/services/automationAccessService';
import { requireCompanyAuth } from '@/lib/auth/session';
import { successResponse, errorResponse, handleApiError } from '@/lib/api-response';

interface RouteContext {
  params: Promise<{ id: string }>;
}

const VALID_TYPES = new Set<string>(['web', 'whatsapp', 'email']);

/**
 * POST /api/companies/[id]/automations/request
 * Submits an authorization request for an integration to the platform administrator.
 */
export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const { id: companyId } = await context.params;

    if (!companyId) {
      return errorResponse('Company ID is required.', 400);
    }

    // Verify company authorization
    await requireCompanyAuth(companyId, request);

    const company = await getCompanyById(companyId);
    if (!company) {
      return errorResponse('Company not found.', 404);
    }

    const body = await request.json().catch(() => ({}));
    const rawType = String(body.type || '').toLowerCase();

    if (!VALID_TYPES.has(rawType)) {
      return errorResponse(
        `Invalid integration type '${rawType}'. Supported types: web, whatsapp, email.`,
        400
      );
    }

    const automationType = rawType as AutomationType;

    await requestAutomationApproval(companyId, automationType);

    const automations = await getCompanyAutomations(companyId);

    return successResponse(
      {
        message: `Authorization request for ${automationType} submitted to platform administrator.`,
        automations,
      },
      200
    );
  } catch (error) {
    return handleApiError(error);
  }
}
