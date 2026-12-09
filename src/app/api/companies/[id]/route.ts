import { NextRequest } from 'next/server';
import { getCompanyById, updateCompany } from '@/lib/services/companyService';
import {
  evaluateCompanyAutomationReadiness,
  setCompanyProfileMetadataOptions,
  syncEmailAutomationReadinessState,
} from '@/lib/services/companyProfileCompletionService';
import { requireCompanyAuth } from '@/lib/auth/session';
import { successResponse, errorResponse, handleApiError } from '@/lib/api-response';
import { isNonEmptyString } from '@/lib/validators';

type RouteParams = {
  params: Promise<{ id: string }>;
};

export async function GET(request: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;

    if (!isNonEmptyString(id)) {
      return errorResponse('Company ID is required.', 400);
    }

    // Server-side multi-tenant authorization
    await requireCompanyAuth(id, request);

    const [company, readiness] = await Promise.all([
      getCompanyById(id),
      evaluateCompanyAutomationReadiness(id),
    ]);
    if (!company) {
      return errorResponse(`Company with id "${id}" not found.`, 404);
    }

    return successResponse(
      {
        ...company,
        supportEmail: readiness.supportEmail,
        notApplicableSections: readiness.notApplicableSections,
        readiness,
      },
      200
    );
  } catch (error) {
    return handleApiError(error);
  }
}

export async function PATCH(request: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;

    if (!isNonEmptyString(id)) {
      return errorResponse('Company ID is required.', 400);
    }

    // Server-side multi-tenant authorization
    await requireCompanyAuth(id, request);

    const body = await request.json();
    const {
      name,
      logo,
      industry,
      teamSize,
      website,
      phone,
      address,
      city,
      state,
      country,
      timezone,
      businessHours,
      communicationSettings,
      tone,
      responseDelay,
      signature,
      signatureEnabled,
      onboardingCompleted,
      onboardingStep,
      onboardingCompletedAt,
      supportEmail,
      notApplicableSections,
    } = body;

    if (name !== undefined && !isNonEmptyString(name)) {
      return errorResponse('Company name cannot be empty.', 400);
    }

    if (businessHours !== undefined && businessHours !== null && typeof businessHours !== 'object') {
      return errorResponse('Invalid business hours configuration.', 400);
    }

    if (communicationSettings !== undefined && communicationSettings !== null && typeof communicationSettings !== 'object') {
      return errorResponse('Invalid communication settings configuration.', 400);
    }

    if (onboardingStep !== undefined && (typeof onboardingStep !== 'number' || onboardingStep < 1 || onboardingStep > 7)) {
      return errorResponse('Invalid onboarding step (must be an integer between 1 and 7).', 400);
    }

    if (onboardingCompleted !== undefined && typeof onboardingCompleted !== 'boolean') {
      return errorResponse('Invalid onboardingCompleted value (must be boolean).', 400);
    }

    // Persist non-completion company fields first (never overwriting omitted values)
    await updateCompany(id, {
      name,
      logo,
      industry,
      teamSize,
      website,
      phone,
      address,
      city,
      state,
      country,
      timezone,
      businessHours,
      communicationSettings,
      tone,
      responseDelay,
      signature,
      signatureEnabled,
      ...(onboardingCompleted === false ? { onboardingCompleted: false } : {}),
      onboardingStep,
      ...(onboardingCompleted === false ? { onboardingCompletedAt: null } : {}),
    });

    if (supportEmail !== undefined || notApplicableSections !== undefined) {
      try {
        await setCompanyProfileMetadataOptions(id, {
          ...(supportEmail !== undefined && { supportEmail }),
          ...(Array.isArray(notApplicableSections) && { notApplicableSections }),
        });
      } catch (metaErr) {
        return errorResponse((metaErr as Error).message, 400);
      }
    }

    // Recompute readiness from PostgreSQL and enforce mandatory completion before finishing onboarding
    let readiness = await syncEmailAutomationReadinessState(id);
    if (onboardingCompleted === true) {
      if (!readiness.companyInfoComplete) {
        return errorResponse(
          `Cannot complete onboarding while required company information is missing: ${readiness.missingRequirements.join(', ')}.`,
          400
        );
      }

      let resolvedCompletedAt = onboardingCompletedAt;
      if (resolvedCompletedAt === undefined) {
        resolvedCompletedAt = new Date();
      }
      await updateCompany(id, {
        onboardingCompleted: true,
        onboardingCompletedAt: resolvedCompletedAt,
      });
      readiness = await syncEmailAutomationReadinessState(id);
    }

    const updated = await getCompanyById(id);
    return successResponse(
      {
        ...updated,
        supportEmail: readiness.supportEmail,
        notApplicableSections: readiness.notApplicableSections,
        readiness,
      },
      200
    );
  } catch (error) {
    return handleApiError(error);
  }
}
