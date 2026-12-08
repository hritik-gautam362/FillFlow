import { prisma } from '@/lib/prisma';
import { AutomationType, ConnectionStatus, Prisma } from '@prisma/client';

export type EmailAutomationStatus =
  | 'ACTIVE'
  | 'QUOTA_LOCKED'
  | 'ADMIN_DISABLED'
  | 'DISCONNECTED';

export interface CompanyEmailQuotaInfo {
  companyId: string;
  monthlyLimit: number;
  usedCredits: number;
  reservedCredits: number;
  priorPeriodReservedCredits?: number;
  remainingCredits: number;
  usagePercentage: number;
  automationStatus: EmailAutomationStatus;
  adminDisabled: boolean;
  quotaLocked: boolean;
  quotaPeriodStart: Date;
  nextResetAt: Date;
  lastResetAt: Date | null;
  isGmailConnected: boolean;
  connectedEmail: string | null;
}

export interface QuotaReservationResult {
  success: boolean;
  status: EmailAutomationStatus;
  reason?: string;
  remainingCredits: number;
  usedCredits: number;
  monthlyLimit: number;
  quotaPeriodStart?: Date;
}

/**
 * Deterministic resolution of Email Automation State.
 * Precedence:
 * 1. DISCONNECTED: Gmail is not active/connected
 * 2. ADMIN_DISABLED: Platform admin manually disabled automation
 * 3. QUOTA_LOCKED: Monthly allowance exhausted (remaining <= 0 or quotaLocked)
 * 4. ACTIVE: Connected, not admin-disabled, and remaining credits > 0
 */
export function determineEmailAutomationStatus(params: {
  isGmailConnected: boolean;
  adminDisabled: boolean;
  quotaLocked: boolean;
  remainingCredits: number;
}): EmailAutomationStatus {
  if (!params.isGmailConnected) {
    return 'DISCONNECTED';
  }
  if (params.adminDisabled) {
    return 'ADMIN_DISABLED';
  }
  if (params.remainingCredits <= 0) {
    return 'QUOTA_LOCKED';
  }
  if (params.quotaLocked && params.remainingCredits <= 0) {
    return 'QUOTA_LOCKED';
  }
  return 'ACTIVE';
}

/**
 * Calculates the next monthly reset date starting from a baseline date.
 */
export function computeNextResetDate(from: Date = new Date()): Date {
  const next = new Date(from);
  next.setMonth(next.getMonth() + 1);
  return next;
}

/**
 * Records an audit log entry for quota and auto-lock events.
 */
export async function recordQuotaAuditLog(
  companyId: string,
  action:
    | 'LIMIT_CHANGED'
    | 'QUOTA_LOCKED'
    | 'QUOTA_UNLOCKED'
    | 'MONTHLY_RESET'
    | 'ADMIN_ENABLED'
    | 'ADMIN_DISABLED'
    | 'CREDIT_CONSUMED'
    | 'CREDIT_RELEASED',
  details?: Record<string, unknown>,
  client?: Prisma.TransactionClient
): Promise<void> {
  try {
    const db = client || prisma;
    await db.automationQuotaAuditLog.create({
      data: {
        companyId,
        automationType: AutomationType.email,
        action,
        details: details ? (details as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
      },
    });
  } catch (err) {
    console.error(`[QuotaAuditLog] Failed to record action ${action} for company ${companyId}:`, err);
  }
}

/**
 * Ensures that an AutomationAccess record exists for the company with proper defaults.
 */
export async function ensureEmailAutomationAccess(companyId: string) {
  const company = await prisma.company.findUnique({
    where: { id: companyId },
    select: { id: true },
  });
  if (!company) {
    return null;
  }

  const now = new Date();
  const nextReset = computeNextResetDate(now);

  return prisma.automationAccess.upsert({
    where: {
      companyId_automationType: {
        companyId,
        automationType: AutomationType.email,
      },
    },
    update: {},
    create: {
      companyId,
      automationType: AutomationType.email,
      enabled: true, // Default enabled unless admin disabled
      monthlyLimit: 100,
      usedCredits: 0,
      reservedCredits: 0,
      priorPeriodReservedCredits: 0,
      quotaLocked: false,
      adminDisabled: false,
      quotaPeriodStart: now,
      nextResetAt: nextReset,
    },
  });
}

/**
 * Checks whether the current quota period has expired and triggers an idempotent monthly reset.
 * Period-aware: Preserves in-flight reservations by moving them to priorPeriodReservedCredits.
 */
export async function checkAndResetMonthlyQuotaIfNeeded(companyId: string): Promise<boolean> {
  const now = new Date();

  // Find access record
  const access = await prisma.automationAccess.findUnique({
    where: {
      companyId_automationType: {
        companyId,
        automationType: AutomationType.email,
      },
    },
  });

  if (!access) return false;

  const nextReset = access.nextResetAt || computeNextResetDate(access.quotaPeriodStart || now);

  if (now < nextReset) {
    if (!access.nextResetAt) {
      await prisma.automationAccess.update({
        where: { id: access.id },
        data: { nextResetAt: nextReset },
      }).catch(() => {});
    }
    return false; // Not yet time to reset
  }

  // Idempotent period-aware reset via atomic condition: nextResetAt <= NOW() or nextResetAt IS NULL
  // Shifts active reservedCredits to priorPeriodReservedCredits to prevent losing in-flight send reservations
  const updated = await prisma.$executeRaw`
    UPDATE "AutomationAccess"
    SET "priorPeriodReservedCredits" = "priorPeriodReservedCredits" + "reservedCredits",
        "usedCredits" = 0,
        "reservedCredits" = 0,
        "quotaLocked" = false,
        "lastResetAt" = ${now},
        "quotaPeriodStart" = COALESCE("nextResetAt", ${now}),
        "nextResetAt" = COALESCE("nextResetAt", ${now}) + INTERVAL '1 month',
        "updatedAt" = ${now}
    WHERE "companyId" = ${companyId}
      AND "automationType" = 'email'::"AutomationType"
      AND ("nextResetAt" IS NULL OR "nextResetAt" <= ${now})
  `;

  if (updated > 0) {
    await recordQuotaAuditLog(companyId, 'MONTHLY_RESET', {
      previousUsedCredits: access.usedCredits,
      transferredPriorReservedCredits: access.reservedCredits,
      resetAt: now.toISOString(),
      wasQuotaLocked: access.quotaLocked,
      adminDisabled: access.adminDisabled,
    });

    if (access.quotaLocked && !access.adminDisabled) {
      await recordQuotaAuditLog(companyId, 'QUOTA_UNLOCKED', {
        reason: 'MONTHLY_RESET',
      });
    }
    return true;
  }

  return false;
}

/**
 * Retrieves the comprehensive Email Quota and Status for a company.
 */
export async function getEmailQuota(companyId: string): Promise<CompanyEmailQuotaInfo> {
  // 1. Check & execute lazy monthly reset if quota period expired
  await checkAndResetMonthlyQuotaIfNeeded(companyId);

  // 2. Fetch or create AutomationAccess
  let access = await prisma.automationAccess.findUnique({
    where: {
      companyId_automationType: {
        companyId,
        automationType: AutomationType.email,
      },
    },
  });

  if (!access) {
    access = await ensureEmailAutomationAccess(companyId);
  }

  // 3. Fetch Google Connection to verify active connection
  const connection = await prisma.automationConnection.findUnique({
    where: {
      companyId_automationType: {
        companyId,
        automationType: AutomationType.email,
      },
    },
  });

  const isGmailConnected =
    connection?.status === ConnectionStatus.connected &&
    (connection?.provider === 'google' || connection?.provider === 'mailgun' || !connection?.provider);

  const connMeta = (connection?.metadata as Record<string, unknown>) || {};
  const connectedEmail =
    connection?.displayName ||
    (connMeta.googleEmail as string) ||
    null;

  const monthlyLimit = Math.max(0, access?.monthlyLimit ?? 100);
  const usedCredits = Math.max(0, access?.usedCredits ?? 0);
  const reservedCredits = Math.max(0, access?.reservedCredits ?? 0);
  const effectiveUsed = usedCredits + reservedCredits;
  const remainingCredits = Math.max(0, monthlyLimit - effectiveUsed);
  const usagePercentage = monthlyLimit > 0 ? Math.min(100, Math.round((usedCredits / monthlyLimit) * 100)) : 100;

  // Self-heal: If quotaLocked is true in database but credits remain and workspace is not admin-disabled, unlock it
  let quotaLocked = access?.quotaLocked ?? false;
  if (access && quotaLocked && remainingCredits > 0 && !access.adminDisabled) {
    quotaLocked = false;
    await prisma.automationAccess
      .update({
        where: { id: access.id },
        data: { quotaLocked: false },
      })
      .catch((err) => console.error('[EmailQuotaService] Error auto-clearing stale quotaLocked:', err));
  }

  const automationStatus = determineEmailAutomationStatus({
    isGmailConnected,
    adminDisabled: access?.adminDisabled ?? false,
    quotaLocked: quotaLocked && remainingCredits <= 0,
    remainingCredits,
  });

  const nextResetAt = access?.nextResetAt || computeNextResetDate(access?.quotaPeriodStart || new Date());

  return {
    companyId,
    monthlyLimit,
    usedCredits,
    reservedCredits,
    priorPeriodReservedCredits: access?.priorPeriodReservedCredits || 0,
    remainingCredits,
    usagePercentage,
    automationStatus,
    adminDisabled: access?.adminDisabled ?? false,
    quotaLocked,
    quotaPeriodStart: access?.quotaPeriodStart || new Date(),
    nextResetAt,
    lastResetAt: access?.lastResetAt ?? null,
    isGmailConnected,
    connectedEmail,
  };
}

/**
 * Atomically checks quota and reserves 1 credit before Gemini AI execution.
 * Concurrency safe: Uses atomic UPDATE with available credit check.
 */
export async function reserveEmailQuota(
  companyId: string,
  messageId: string
): Promise<QuotaReservationResult> {
  // Check lazy monthly reset first
  await checkAndResetMonthlyQuotaIfNeeded(companyId);
  await ensureEmailAutomationAccess(companyId);

  // Fetch connection status
  const connection = await prisma.automationConnection.findUnique({
    where: {
      companyId_automationType: {
        companyId,
        automationType: AutomationType.email,
      },
    },
  });

  const isConnected =
    connection?.status === ConnectionStatus.connected &&
    (connection?.provider === 'google' || connection?.provider === 'mailgun' || !connection?.provider);

  if (!isConnected) {
    return {
      success: false,
      status: 'DISCONNECTED',
      reason: 'Google Gmail connection is not active.',
      remainingCredits: 0,
      usedCredits: 0,
      monthlyLimit: 0,
    };
  }

  return await prisma.$transaction(async (tx) => {
    // 1. Check or insert reservation at database level to prevent concurrent double-reservations
    const currentAccess = await tx.automationAccess.findUnique({
      where: { companyId_automationType: { companyId, automationType: AutomationType.email } },
      select: { quotaPeriodStart: true },
    });
    const periodStartVal = currentAccess?.quotaPeriodStart || new Date();

    // Concept 8: Transactional Processing & Retry Safety.
    // If a prior failed attempt released the reservation, clear the released marker so this retry can safely acquire a fresh reservation.
    await tx.$executeRaw`
      DELETE FROM "AutomationQuotaReservation"
      WHERE "companyId" = ${companyId}
        AND "messageId" = ${messageId}
        AND "status" = 'RELEASED'
    `;

    const resId = `res_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const insertedRes = await tx.$executeRaw`
      INSERT INTO "AutomationQuotaReservation" ("id", "companyId", "messageId", "status", "periodStart", "createdAt", "updatedAt")
      VALUES (${resId}, ${companyId}, ${messageId}, 'RESERVED', ${periodStartVal}, NOW(), NOW())
      ON CONFLICT ("companyId", "messageId") DO NOTHING
    `;

    if (insertedRes === 0) {
      // Reservation already exists for this exact messageId (idempotent / duplicate event)
      const existing = await tx.automationQuotaReservation.findUnique({
        where: { companyId_messageId: { companyId, messageId } },
      });
      const access = await tx.automationAccess.findUnique({
        where: { companyId_automationType: { companyId, automationType: AutomationType.email } },
      });
      const remaining = access ? Math.max(0, access.monthlyLimit - (access.usedCredits + access.reservedCredits)) : 0;
      return {
        success: existing?.status !== 'RELEASED',
        status: (existing?.status === 'RELEASED' ? 'QUOTA_LOCKED' : 'ACTIVE') as EmailAutomationStatus,
        remainingCredits: remaining,
        usedCredits: access?.usedCredits ?? 0,
        monthlyLimit: access?.monthlyLimit ?? 100,
        quotaPeriodStart: existing?.periodStart || access?.quotaPeriodStart,
      };
    }

    // 2. Atomic reservation update on AutomationAccess:
    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        monthlyLimit: number;
        usedCredits: number;
        reservedCredits: number;
        quotaPeriodStart: Date;
        quotaLocked: boolean;
        adminDisabled: boolean;
      }>
    >`
      UPDATE "AutomationAccess"
      SET "reservedCredits" = "reservedCredits" + 1,
          "quotaLocked" = CASE
            WHEN ("monthlyLimit" - "usedCredits" - ("reservedCredits" + 1)) <= 0 THEN true
            ELSE false
          END,
          "updatedAt" = NOW()
      WHERE "companyId" = ${companyId}
        AND "automationType" = 'email'::"AutomationType"
        AND "adminDisabled" = false
        AND ("monthlyLimit" - "usedCredits" - "reservedCredits") > 0
      RETURNING "id", "monthlyLimit", "usedCredits", "reservedCredits", "quotaPeriodStart", "quotaLocked", "adminDisabled"
    `;

    if (!rows || rows.length === 0) {
      // Reservation failed due to quota limit or adminDisabled. Clean up reservation record.
      await tx.$executeRaw`
        DELETE FROM "AutomationQuotaReservation"
        WHERE "companyId" = ${companyId} AND "messageId" = ${messageId}
      `;

      const current = await tx.automationAccess.findUnique({
        where: {
          companyId_automationType: {
            companyId,
            automationType: AutomationType.email,
          },
        },
      });

      if (current?.adminDisabled) {
        return {
          success: false,
          status: 'ADMIN_DISABLED',
          reason: 'Email automation has been disabled by platform administrator.',
          remainingCredits: 0,
          usedCredits: current.usedCredits,
          monthlyLimit: current.monthlyLimit,
          quotaPeriodStart: current.quotaPeriodStart,
        };
      }

      const remaining = current ? Math.max(0, current.monthlyLimit - (current.usedCredits + current.reservedCredits)) : 0;

      if (current && remaining <= 0 && !current.quotaLocked) {
        await tx.automationAccess.update({
          where: { id: current.id },
          data: { quotaLocked: true },
        });
        await recordQuotaAuditLog(companyId, 'QUOTA_LOCKED', {
          reason: 'RESERVATION_EXHAUSTED',
          monthlyLimit: current.monthlyLimit,
          usedCredits: current.usedCredits,
          reservedCredits: current.reservedCredits,
          triggerMessageId: messageId,
        }, tx);
      }

      return {
        success: false,
        status: 'QUOTA_LOCKED',
        reason: remaining <= 0 ? 'Monthly AI email limit reached.' : 'Email reservation could not be acquired.',
        remainingCredits: remaining,
        usedCredits: current?.usedCredits ?? 0,
        monthlyLimit: current?.monthlyLimit ?? 100,
        quotaPeriodStart: current?.quotaPeriodStart,
      };
    }

    const updatedRow = rows[0];
    const remaining = Math.max(
      0,
      updatedRow.monthlyLimit - (updatedRow.usedCredits + updatedRow.reservedCredits)
    );

    if (remaining === 0 && updatedRow.quotaLocked) {
      await recordQuotaAuditLog(companyId, 'QUOTA_LOCKED', {
        reason: 'LIMIT_REACHED_BY_RESERVATION',
        monthlyLimit: updatedRow.monthlyLimit,
        usedCredits: updatedRow.usedCredits,
        reservedCredits: updatedRow.reservedCredits,
        triggerMessageId: messageId,
      }, tx);
    }

    return {
      success: true,
      status: 'ACTIVE',
      remainingCredits: remaining,
      usedCredits: updatedRow.usedCredits,
      monthlyLimit: updatedRow.monthlyLimit,
      quotaPeriodStart: updatedRow.quotaPeriodStart,
    };
  }, { maxWait: 15000, timeout: 60000 });
}

/**
 * Releases a previously reserved credit (on AI failure, send failure, or duplicate detection).
 * Concurrency safe and never allows negative counters. Period-aware.
 * Strictly enforced at database level via AutomationQuotaReservation state machine.
 */
export async function releaseEmailQuota(
  companyId: string,
  messageId: string,
  reason: string,
  reservedPeriodStart?: Date | string
): Promise<void> {
  try {
    await ensureEmailAutomationAccess(companyId);

    await prisma.$transaction(async (tx) => {
      // 1. Database-level state transition: transition RESERVED -> RELEASED atomically
      const resUpdate = await tx.$queryRaw<Array<{ id: string; periodStart: Date; status: string }>>`
        UPDATE "AutomationQuotaReservation"
        SET "status" = 'RELEASED',
            "updatedAt" = NOW()
        WHERE "companyId" = ${companyId}
          AND "messageId" = ${messageId}
          AND "status" = 'RESERVED'
        RETURNING "id", "periodStart", "status"
      `;

      if (!resUpdate || resUpdate.length === 0) {
        const existing = await tx.automationQuotaReservation.findUnique({
          where: { companyId_messageId: { companyId, messageId } },
        });

        if (existing) {
          // Already settled (either RELEASED or COMMITTED); idempotent exit without changing counters
          return;
        }

        // If no prior reservation existed, insert as RELEASED to prevent future late commits
        const resId = `res_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        await tx.$executeRaw`
          INSERT INTO "AutomationQuotaReservation" ("id", "companyId", "messageId", "status", "periodStart", "createdAt", "updatedAt")
          VALUES (${resId}, ${companyId}, ${messageId}, 'RELEASED', NOW(), NOW(), NOW())
          ON CONFLICT ("companyId", "messageId") DO NOTHING
        `;
      }

      const reservedPeriod = reservedPeriodStart || resUpdate?.[0]?.periodStart;
      const access = await tx.automationAccess.findUnique({
        where: {
          companyId_automationType: {
            companyId,
            automationType: AutomationType.email,
          },
        },
      });

      const isPriorPeriod = Boolean(
        reservedPeriod &&
        access?.quotaPeriodStart &&
        new Date(reservedPeriod).getTime() < new Date(access.quotaPeriodStart).getTime()
      );

      if (isPriorPeriod) {
        await tx.$queryRaw`
          UPDATE "AutomationAccess"
          SET "priorPeriodReservedCredits" = GREATEST("priorPeriodReservedCredits" - 1, 0),
              "updatedAt" = NOW()
          WHERE "companyId" = ${companyId}
            AND "automationType" = 'email'::"AutomationType"
        `;

        await recordQuotaAuditLog(companyId, 'CREDIT_RELEASED', {
          messageId,
          reason,
          period: 'PRIOR_PERIOD_RELEASE',
          reservedPeriodStart: reservedPeriod,
        }, tx);
        return;
      }

      const rows = await tx.$queryRaw<
        Array<{
          id: string;
          monthlyLimit: number;
          usedCredits: number;
          reservedCredits: number;
          quotaLocked: boolean;
          adminDisabled: boolean;
        }>
      >`
        UPDATE "AutomationAccess"
        SET "reservedCredits" = GREATEST("reservedCredits" - 1, 0),
            "quotaLocked" = CASE
              WHEN ("usedCredits" + GREATEST("reservedCredits" - 1, 0)) < "monthlyLimit" AND "adminDisabled" = false THEN false
              ELSE "quotaLocked"
            END,
            "updatedAt" = NOW()
        WHERE "companyId" = ${companyId}
          AND "automationType" = 'email'::"AutomationType"
        RETURNING "id", "monthlyLimit", "usedCredits", "reservedCredits", "quotaLocked", "adminDisabled"
      `;

      if (rows && rows.length > 0) {
        const row = rows[0];
        await recordQuotaAuditLog(companyId, 'CREDIT_RELEASED', {
          messageId,
          reason,
          reservedCredits: row.reservedCredits,
          usedCredits: row.usedCredits,
          remainingCredits: Math.max(0, row.monthlyLimit - (row.usedCredits + row.reservedCredits)),
        }, tx);
      }
    }, { maxWait: 15000, timeout: 60000 });
  } catch (err) {
    console.error(`[EmailQuotaService] Failed to release quota for company ${companyId}:`, err);
  }
}

/**
 * Commits a successfully sent email reply, converting 1 reserved credit into 1 used credit.
 * Automatically engages QUOTA_LOCKED if limit is reached. Period-aware.
 * Strictly enforced at database level via AutomationQuotaReservation state machine.
 */
export async function commitEmailQuota(
  companyId: string,
  messageId: string,
  details?: Record<string, unknown>
): Promise<{ usedCredits: number; remainingCredits: number; isLocked: boolean }> {
  await ensureEmailAutomationAccess(companyId);

  return await prisma.$transaction(async (tx) => {
    // 1. Database-level state transition: transition RESERVED -> COMMITTED atomically
    const resUpdate = await tx.$queryRaw<Array<{ id: string; periodStart: Date; status: string }>>`
      UPDATE "AutomationQuotaReservation"
      SET "status" = 'COMMITTED',
          "updatedAt" = NOW()
      WHERE "companyId" = ${companyId}
        AND "messageId" = ${messageId}
        AND "status" = 'RESERVED'
      RETURNING "id", "periodStart", "status"
    `;

    // If 0 rows updated, check why
    if (!resUpdate || resUpdate.length === 0) {
      const existing = await tx.automationQuotaReservation.findUnique({
        where: { companyId_messageId: { companyId, messageId } },
      });

      if (existing && existing.status === 'COMMITTED') {
        // Idempotent: already committed by another concurrent worker
        const cur = await tx.automationAccess.findUnique({
          where: { companyId_automationType: { companyId, automationType: AutomationType.email } },
        });
        const curLimit = cur?.monthlyLimit ?? 100;
        const curUsed = cur?.usedCredits ?? 0;
        const curReserved = cur?.reservedCredits ?? 0;
        const remaining = Math.max(0, curLimit - (curUsed + curReserved));
        return {
          usedCredits: curUsed,
          remainingCredits: remaining,
          isLocked: cur?.quotaLocked || remaining <= 0,
        };
      }

      if (existing && existing.status === 'RELEASED') {
        // Cannot commit an already released reservation
        const cur = await tx.automationAccess.findUnique({
          where: { companyId_automationType: { companyId, automationType: AutomationType.email } },
        });
        const curLimit = cur?.monthlyLimit ?? 100;
        const curUsed = cur?.usedCredits ?? 0;
        const curReserved = cur?.reservedCredits ?? 0;
        const remaining = Math.max(0, curLimit - (curUsed + curReserved));
        return {
          usedCredits: curUsed,
          remainingCredits: remaining,
          isLocked: cur?.quotaLocked || remaining <= 0,
        };
      }

      // If no reservation record existed (e.g. unreserved direct send), insert committed reservation atomically
      const resId = `res_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const directInsert = await tx.$executeRaw`
        INSERT INTO "AutomationQuotaReservation" ("id", "companyId", "messageId", "status", "periodStart", "createdAt", "updatedAt")
        VALUES (${resId}, ${companyId}, ${messageId}, 'COMMITTED', NOW(), NOW(), NOW())
        ON CONFLICT ("companyId", "messageId") DO NOTHING
      `;

      if (directInsert === 0) {
        // Lost race to another concurrent worker inserting the reservation
        const cur = await tx.automationAccess.findUnique({
          where: { companyId_automationType: { companyId, automationType: AutomationType.email } },
        });
        const curLimit = cur?.monthlyLimit ?? 100;
        const curUsed = cur?.usedCredits ?? 0;
        const curReserved = cur?.reservedCredits ?? 0;
        const remaining = Math.max(0, curLimit - (curUsed + curReserved));
        return {
          usedCredits: curUsed,
          remainingCredits: remaining,
          isLocked: cur?.quotaLocked || remaining <= 0,
        };
      }
    }

    // 2. Single winning transaction executes quota conversion on AutomationAccess
    const reservedPeriod = (details?.reservedPeriodStart as Date | string) || resUpdate?.[0]?.periodStart;
    const access = await tx.automationAccess.findUnique({
      where: {
        companyId_automationType: {
          companyId,
          automationType: AutomationType.email,
        },
      },
    });

    const isPriorPeriod = Boolean(
      reservedPeriod &&
      access?.quotaPeriodStart &&
      new Date(reservedPeriod).getTime() < new Date(access.quotaPeriodStart).getTime()
    );

    if (isPriorPeriod) {
      const rows = await tx.$queryRaw<
        Array<{
          id: string;
          monthlyLimit: number;
          usedCredits: number;
          reservedCredits: number;
          priorPeriodReservedCredits: number;
          quotaLocked: boolean;
          adminDisabled: boolean;
        }>
      >`
        UPDATE "AutomationAccess"
        SET "priorPeriodReservedCredits" = GREATEST("priorPeriodReservedCredits" - 1, 0),
            "updatedAt" = NOW()
        WHERE "companyId" = ${companyId}
          AND "automationType" = 'email'::"AutomationType"
        RETURNING "id", "monthlyLimit", "usedCredits", "reservedCredits", "priorPeriodReservedCredits", "quotaLocked", "adminDisabled"
      `;

      const row = rows?.[0] || access || { usedCredits: 0, monthlyLimit: 100, reservedCredits: 0, quotaLocked: false };
      const remaining = Math.max(0, row.monthlyLimit - (row.usedCredits + row.reservedCredits));

      await recordQuotaAuditLog(companyId, 'CREDIT_CONSUMED', {
        messageId,
        period: 'PRIOR_PERIOD_SETTLEMENT',
        usedCredits: row.usedCredits,
        monthlyLimit: row.monthlyLimit,
        remainingCredits: remaining,
        ...details,
      }, tx);

      return {
        usedCredits: row.usedCredits,
        remainingCredits: remaining,
        isLocked: row.quotaLocked || remaining <= 0,
      };
    }

    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        monthlyLimit: number;
        usedCredits: number;
        reservedCredits: number;
        quotaLocked: boolean;
        adminDisabled: boolean;
      }>
    >`
      UPDATE "AutomationAccess"
      SET "reservedCredits" = GREATEST("reservedCredits" - 1, 0),
          "usedCredits" = "usedCredits" + 1,
          "quotaLocked" = CASE
            WHEN ("monthlyLimit" - ("usedCredits" + 1) - GREATEST("reservedCredits" - 1, 0)) <= 0 THEN true
            ELSE false
          END,
          "updatedAt" = NOW()
      WHERE "companyId" = ${companyId}
        AND "automationType" = 'email'::"AutomationType"
      RETURNING "id", "monthlyLimit", "usedCredits", "reservedCredits", "quotaLocked", "adminDisabled"
    `;

    if (!rows || rows.length === 0) {
      throw new Error(`Failed to commit quota for company ${companyId}`);
    }

    const row = rows[0];
    const remaining = Math.max(0, row.monthlyLimit - (row.usedCredits + row.reservedCredits));
    const isLocked = row.quotaLocked || remaining <= 0;

    await recordQuotaAuditLog(companyId, 'CREDIT_CONSUMED', {
      messageId,
      usedCredits: row.usedCredits,
      monthlyLimit: row.monthlyLimit,
      remainingCredits: remaining,
      ...details,
    }, tx);

    if (isLocked) {
      await recordQuotaAuditLog(companyId, 'QUOTA_LOCKED', {
        reason: 'LIMIT_REACHED_ON_COMMIT',
        usedCredits: row.usedCredits,
        monthlyLimit: row.monthlyLimit,
        triggerMessageId: messageId,
      }, tx);
    }

    return {
      usedCredits: row.usedCredits,
      remainingCredits: remaining,
      isLocked,
    };
  }, { maxWait: 15000, timeout: 60000 });
}

/**
 * Updates a company's monthly AI email limit.
 * If company is QUOTA_LOCKED and new limit provides available credits,
 * automatically returns email automation to ACTIVE (unless adminDisabled).
 */
export async function updateMonthlyLimit(
  companyId: string,
  newLimit: number
): Promise<CompanyEmailQuotaInfo> {
  if (!Number.isInteger(newLimit) || newLimit < 0) {
    throw new Error('Monthly limit must be a non-negative integer.');
  }

  const access = await ensureEmailAutomationAccess(companyId);
  if (!access) {
    throw new Error(`Company ${companyId} not found or cannot initialize automation access.`);
  }
  const oldLimit = access.monthlyLimit;
  const currentUsed = access.usedCredits + access.reservedCredits;
  const newRemaining = Math.max(0, newLimit - currentUsed);

  let shouldUnlock = false;
  let newQuotaLocked = access.quotaLocked;

  if (newRemaining > 0) {
    newQuotaLocked = false;
    if (access.quotaLocked && !access.adminDisabled) {
      shouldUnlock = true;
    }
  } else if (newRemaining === 0) {
    newQuotaLocked = true;
  }

  await prisma.automationAccess.update({
    where: { id: access.id },
    data: {
      monthlyLimit: newLimit,
      quotaLocked: newQuotaLocked,
    },
  });

  await recordQuotaAuditLog(companyId, 'LIMIT_CHANGED', {
    previousLimit: oldLimit,
    newLimit,
    usedCredits: access.usedCredits,
    remainingCredits: newRemaining,
  });

  if (shouldUnlock) {
    await recordQuotaAuditLog(companyId, 'QUOTA_UNLOCKED', {
      reason: 'LIMIT_INCREASED',
      newLimit,
      availableCredits: newRemaining,
    });
  }

  return getEmailQuota(companyId);
}

/**
 * Enables or disables Email Automation manually by a platform admin.
 * Admin disablement cannot be overridden by quota changes or resets.
 */
export async function setAdminAutomationDisabled(
  companyId: string,
  disabled: boolean
): Promise<CompanyEmailQuotaInfo> {
  const access = await ensureEmailAutomationAccess(companyId);
  if (!access) {
    throw new Error(`Company ${companyId} not found or cannot initialize automation access.`);
  }

  await prisma.automationAccess.update({
    where: { id: access.id },
    data: {
      adminDisabled: disabled,
      enabled: !disabled, // Maintains backward compatibility
    },
  });

  await recordQuotaAuditLog(
    companyId,
    disabled ? 'ADMIN_DISABLED' : 'ADMIN_ENABLED',
    {
      adminDisabled: disabled,
      previousState: access.adminDisabled,
    }
  );

  return getEmailQuota(companyId);
}

/**
 * Resets a company's email usage credits.
 * If forced is true, resets immediately regardless of quota period.
 * Automatically unlocks a QUOTA_LOCKED company if not adminDisabled.
 */
export async function resetCompanyEmailQuota(
  companyId: string,
  force: boolean = false
): Promise<CompanyEmailQuotaInfo> {
  const access = await ensureEmailAutomationAccess(companyId);
  if (!access) {
    throw new Error(`Company ${companyId} not found or cannot initialize automation access.`);
  }
  const now = new Date();
  const nextReset = computeNextResetDate(now);

  if (force) {
    await prisma.automationAccess.update({
      where: { id: access.id },
      data: {
        usedCredits: 0,
        reservedCredits: 0,
        quotaLocked: false,
        lastResetAt: now,
        quotaPeriodStart: now,
        nextResetAt: nextReset,
      },
    });

    await recordQuotaAuditLog(companyId, 'MONTHLY_RESET', {
      forced: true,
      previousUsedCredits: access.usedCredits,
      resetAt: now.toISOString(),
    });

    if (access.quotaLocked && !access.adminDisabled) {
      await recordQuotaAuditLog(companyId, 'QUOTA_UNLOCKED', {
        reason: 'FORCED_RESET',
      });
    }
  } else {
    await checkAndResetMonthlyQuotaIfNeeded(companyId);
  }

  return getEmailQuota(companyId);
}

/**
 * Retrieves audit log entries for a company.
 */
export async function getQuotaAuditLogs(companyId: string, limit: number = 20) {
  return prisma.automationQuotaAuditLog.findMany({
    where: {
      companyId,
      automationType: AutomationType.email,
    },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
}
