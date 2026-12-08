import { prisma } from '@/lib/prisma';
import { AutomationType, AutomationAccess } from '@prisma/client';

export { AutomationType };

export type IntegrationPermissionStatus =
  | 'NOT_AUTHORIZED'
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'DISABLED';

export interface CompanyAutomationStatus {
  automationType: AutomationType;
  enabled: boolean;
  permissionStatus: IntegrationPermissionStatus;
  activatedAt: Date | null;
  expiresAt: Date | null;
  adminDisabled?: boolean;
}

export interface AutomationAccessCheckResult {
  allowed: boolean;
  error?: 'AUTOMATION_LOCKED' | 'COMPANY_NOT_FOUND';
  message?: string;
  statusCode: number;
}

/**
 * All supported automation types in the platform.
 */
export const ALL_AUTOMATION_TYPES: AutomationType[] = [
  AutomationType.web,
  AutomationType.whatsapp,
  AutomationType.email,
];

/**
 * Initializes default automation access records for a company.
 * SECURE BY DEFAULT: All integrations (Web, WhatsApp, Email) are locked (enabled = false)
 * until explicitly authorized by a platform administrator.
 */
export async function ensureDefaultAutomationAccess(companyId: string): Promise<void> {
  const now = new Date();
  const nextReset = new Date(now);
  nextReset.setMonth(nextReset.getMonth() + 1);

  for (const type of ALL_AUTOMATION_TYPES) {
    await prisma.automationAccess.upsert({
      where: {
        companyId_automationType: {
          companyId,
          automationType: type,
        },
      },
      update: {},
      create: {
        companyId,
        automationType: type,
        enabled: false,
        adminDisabled: false,
        quotaLocked: false,
        activatedAt: null,
        nextResetAt: type === AutomationType.email ? nextReset : null,
      },
    });
  }
}

/**
 * Retrieves the automation access record for a specific company and automation type.
 */
export async function getAutomationAccess(
  companyId: string,
  automationType: AutomationType
): Promise<AutomationAccess | null> {
  return prisma.automationAccess.findUnique({
    where: {
      companyId_automationType: {
        companyId,
        automationType,
      },
    },
  });
}

/**
 * Checks whether an automation is currently enabled and authorized by admin for a company.
 * STRICT SECURITY:
 * Returns TRUE only if:
 * 1. Record exists.
 * 2. access.enabled === true.
 * 3. !access.adminDisabled.
 * 4. !access.quotaLocked.
 * 5. access.expiresAt is not passed.
 * Returns FALSE for all other states (including first-time accounts without admin approval).
 */
export async function isAutomationEnabled(
  companyId: string,
  automationType: AutomationType
): Promise<boolean> {
  const access = await getAutomationAccess(companyId, automationType);

  // If no record exists yet, initialize locked record and fail closed
  if (!access) {
    ensureDefaultAutomationAccess(companyId).catch((err) =>
      console.error('[AutomationAccess] Error initializing default access:', err)
    );
    return false;
  }

  if (!access.enabled || access.adminDisabled || access.quotaLocked) {
    return false;
  }

  // Check expiration if set
  if (access.expiresAt && new Date(access.expiresAt) <= new Date()) {
    return false;
  }

  return true;
}

/**
 * Activates an automation for a company (Platform Admin authorized).
 */
export async function activateAutomation(
  companyId: string,
  automationType: AutomationType,
  expiresAt?: Date | null
): Promise<AutomationAccess> {
  return prisma.automationAccess.upsert({
    where: {
      companyId_automationType: {
        companyId,
        automationType,
      },
    },
    update: {
      enabled: true,
      adminDisabled: false,
      activatedAt: new Date(),
      expiresAt: expiresAt ?? null,
    },
    create: {
      companyId,
      automationType,
      enabled: true,
      adminDisabled: false,
      activatedAt: new Date(),
      expiresAt: expiresAt ?? null,
    },
  });
}

/**
 * Deactivates / Revokes an automation for a company (Platform Admin action).
 */
export async function deactivateAutomation(
  companyId: string,
  automationType: AutomationType
): Promise<AutomationAccess> {
  return prisma.automationAccess.upsert({
    where: {
      companyId_automationType: {
        companyId,
        automationType,
      },
    },
    update: {
      enabled: false,
      adminDisabled: true,
    },
    create: {
      companyId,
      automationType,
      enabled: false,
      adminDisabled: true,
      activatedAt: null,
      expiresAt: null,
    },
  });
}

/**
 * Records a formal authorization request from a company user for admin review.
 */
export async function requestAutomationApproval(
  companyId: string,
  automationType: AutomationType
): Promise<void> {
  await prisma.automationQuotaAuditLog.create({
    data: {
      companyId,
      automationType,
      action: 'APPROVAL_REQUESTED',
      details: {
        requestedAt: new Date().toISOString(),
      },
    },
  });
}

/**
 * Retrieves the status and granular permission state of all platform automations for a company:
 * [web, whatsapp, email].
 * Evaluates permissionStatus into: 'APPROVED' | 'DISABLED' | 'PENDING_APPROVAL' | 'NOT_AUTHORIZED'.
 */
export async function getCompanyAutomations(
  companyId: string
): Promise<CompanyAutomationStatus[]> {
  const records = await prisma.automationAccess.findMany({
    where: { companyId },
  });

  // Check recent approval requests to accurately report PENDING_APPROVAL
  const recentRequests = await prisma.automationQuotaAuditLog.findMany({
    where: {
      companyId,
      action: 'APPROVAL_REQUESTED',
    },
    orderBy: { createdAt: 'desc' },
    take: 10,
  });

  const requestMap = new Set<AutomationType>();
  for (const req of recentRequests) {
    requestMap.add(req.automationType);
  }

  const recordMap = new Map<AutomationType, AutomationAccess>();
  for (const r of records) {
    recordMap.set(r.automationType, r);
  }

  const now = new Date();

  return ALL_AUTOMATION_TYPES.map((type) => {
    const r = recordMap.get(type);

    if (!r) {
      return {
        automationType: type,
        enabled: false,
        permissionStatus: 'NOT_AUTHORIZED' as IntegrationPermissionStatus,
        activatedAt: null,
        expiresAt: null,
        adminDisabled: false,
      };
    }

    const isExpired = r.expiresAt ? new Date(r.expiresAt) <= now : false;
    const isApproved = r.enabled && !isExpired && !r.adminDisabled && !r.quotaLocked;

    let permissionStatus: IntegrationPermissionStatus;
    if (isApproved) {
      permissionStatus = 'APPROVED';
    } else if (r.adminDisabled || (!r.enabled && r.activatedAt !== null)) {
      permissionStatus = 'DISABLED';
    } else if (requestMap.has(type)) {
      permissionStatus = 'PENDING_APPROVAL';
    } else {
      permissionStatus = 'NOT_AUTHORIZED';
    }

    return {
      automationType: type,
      enabled: isApproved,
      permissionStatus,
      activatedAt: r.activatedAt,
      expiresAt: r.expiresAt,
      adminDisabled: r.adminDisabled,
    };
  });
}

/**
 * Reusable server-side guard for API routes and operations requiring admin-approved access.
 */
export async function requireAutomationAccess(
  companyId: string,
  automationType: AutomationType
): Promise<AutomationAccessCheckResult> {
  const enabled = await isAutomationEnabled(companyId, automationType);

  if (!enabled) {
    const formattedName =
      automationType === AutomationType.web
        ? 'Web Chat Automation'
        : automationType === AutomationType.whatsapp
        ? 'WhatsApp Automation'
        : 'Gmail Email Automation';

    return {
      allowed: false,
      error: 'AUTOMATION_LOCKED',
      message: `${formattedName} has not been authorized by a platform administrator for this company.`,
      statusCode: 403,
    };
  }

  return {
    allowed: true,
    statusCode: 200,
  };
}
