import { NextRequest } from 'next/server';
import { requireCompanyAuth } from '@/lib/auth/session';
import { getCompanyById } from '@/lib/services/companyService';
import { getSkippedEmails } from '@/lib/services/email/emailInboundService';
import { successResponse, errorResponse, handleApiError } from '@/lib/api-response';

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/companies/[id]/automations/email/skipped
 * Retrieves skipped and needs-review emails with pagination and status counts.
 */
export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const { id: companyId } = await context.params;

    if (!companyId) {
      return errorResponse('Company ID is required.', 400);
    }

    await requireCompanyAuth(companyId, request);

    const company = await getCompanyById(companyId);
    if (!company) {
      return errorResponse('Company not found.', 404);
    }

    const { searchParams } = new URL(request.url);
    const page = parseInt(searchParams.get('page') || '1', 10);
    const limit = parseInt(searchParams.get('limit') || '20', 10);
    const filter = (searchParams.get('filter') || 'ALL').toUpperCase() as
      | 'ALL'
      | 'NEWSLETTER'
      | 'SPAM'
      | 'IRRELEVANT'
      | 'NEEDS_REVIEW';
    const search = searchParams.get('search') || undefined;

    const result = await getSkippedEmails(companyId, {
      page: isNaN(page) ? 1 : page,
      limit: isNaN(limit) ? 20 : limit,
      filter,
      search,
    });

    return successResponse(result, 200);
  } catch (error) {
    return handleApiError(error);
  }
}
