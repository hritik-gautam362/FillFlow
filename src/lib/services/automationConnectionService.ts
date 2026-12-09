import { prisma } from '@/lib/prisma';
import { AutomationType, ConnectionStatus, AutomationConnection, Prisma } from '@prisma/client';
import { isAutomationEnabled } from './automationAccessService';

export { ConnectionStatus };

export interface ConnectionDetails {
  automationType: AutomationType;
  status: ConnectionStatus;
  provider: string | null;
  externalId: string | null;
  displayName: string | null;
  connectedAt: Date | null;
  disconnectedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Get or initialize the automation connection record for a company.
 */
export async function getAutomationConnection(
  companyId: string,
  automationType: AutomationType
): Promise<AutomationConnection> {
  const existing = await prisma.automationConnection.findUnique({
    where: {
      companyId_automationType: {
        companyId,
        automationType,
      },
    },
  });

  if (existing) {
    if (
      existing.status === ConnectionStatus.connected &&
      !existing.provider &&
      existing.metadata &&
      typeof existing.metadata === 'object' &&
      (('googleEmail' in existing.metadata) || ('encryptedAccessToken' in existing.metadata))
    ) {
      try {
        return await prisma.automationConnection.update({
          where: { id: existing.id },
          data: { provider: 'google' },
        });
      } catch {
        return existing;
      }
    }
    return existing;
  }

  // Create default not_connected record
  return prisma.automationConnection.create({
    data: {
      companyId,
      automationType,
      status: ConnectionStatus.not_connected,
    },
  });
}

/**
 * Update or establish a connection for an active automation.
 * Rejects if the company does NOT have active access to this automation.
 */
export async function updateAutomationConnection(
  companyId: string,
  automationType: AutomationType,
  data: {
    status: ConnectionStatus;
    provider?: string | null;
    externalId?: string | null;
    displayName?: string | null;
    metadata?: Prisma.InputJsonValue;
  }
): Promise<AutomationConnection> {
  // 1. Verify Access is Active first
  const hasAccess = await isAutomationEnabled(companyId, automationType);
  if (!hasAccess) {
    throw new Error(`Cannot connect: ${automationType} automation is locked for this company.`);
  }

  const isConnected = data.status === ConnectionStatus.connected;
  const isDisconnected = data.status === ConnectionStatus.disconnected;

  // Retrieve existing connection to preserve immutable initial connectedAt timestamp
  const existingConn = await prisma.automationConnection.findUnique({
    where: {
      companyId_automationType: {
        companyId,
        automationType,
      },
    },
    select: { connectedAt: true, metadata: true },
  });

  const existingMeta = (existingConn?.metadata as Record<string, unknown>) || {};
  const preservedConnectedAt =
    existingConn?.connectedAt ??
    (existingMeta.gmailConnectedAt ? new Date(existingMeta.gmailConnectedAt as string) : null) ??
    (existingMeta.connectedAt ? new Date(existingMeta.connectedAt as string) : null);

  const finalConnectedAt = isConnected
    ? (preservedConnectedAt ?? new Date())
    : (data.status === ConnectionStatus.not_connected ? null : preservedConnectedAt);

  // If metadata is provided, ensure gmailConnectedAt, connectedAt, and history baseline are preserved
  let mergedMetadata = data.metadata;
  if (mergedMetadata && typeof mergedMetadata === 'object' && !Array.isArray(mergedMetadata)) {
    const metaObj = { ...(mergedMetadata as Record<string, unknown>) };
    if (finalConnectedAt) {
      if (!metaObj.gmailConnectedAt && automationType === AutomationType.email) {
        metaObj.gmailConnectedAt = finalConnectedAt.toISOString();
      }
      if (!metaObj.connectedAt) {
        metaObj.connectedAt = finalConnectedAt.toISOString();
      }
    }
    const preservedInitialHistoryId =
      (existingMeta.initialHistoryId as string) ||
      (existingMeta.historyBaseline as string);
    if (preservedInitialHistoryId && !metaObj.initialHistoryId && automationType === AutomationType.email) {
      metaObj.initialHistoryId = preservedInitialHistoryId;
      metaObj.historyBaseline = preservedInitialHistoryId;
    }
    mergedMetadata = metaObj as Prisma.InputJsonValue;
  }

  return prisma.automationConnection.upsert({
    where: {
      companyId_automationType: {
        companyId,
        automationType,
      },
    },
    update: {
      status: data.status,
      ...(data.provider !== undefined && { provider: data.provider }),
      ...(data.externalId !== undefined && { externalId: data.externalId }),
      ...(data.displayName !== undefined && { displayName: data.displayName }),
      ...(mergedMetadata !== undefined && { metadata: mergedMetadata }),
      ...(isConnected && { connectedAt: finalConnectedAt, disconnectedAt: null }),
      ...(isDisconnected && { disconnectedAt: new Date() }),
    },
    create: {
      companyId,
      automationType,
      status: data.status,
      provider: data.provider ?? null,
      externalId: data.externalId ?? null,
      displayName: data.displayName ?? null,
      metadata: mergedMetadata ?? undefined,
      connectedAt: isConnected ? (finalConnectedAt ?? new Date()) : null,
      disconnectedAt: isDisconnected ? new Date() : null,
    },
  });
}

/**
 * Resolves the immutable Gmail connection cutoff timestamp for a company.
 * 
 * Strict Production Rules:
 * 1. Evaluates authoritative connection.connectedAt.
 * 2. Evaluates connection.metadata.gmailConnectedAt or connection.metadata.connectedAt.
 * 3. Never uses company.createdAt as an automatic substitute.
 * 4. If the original connection date is unrecorded or unknown, returns null (fail closed)
 *    so callers pause processing until safely resolved.
 */
export async function getCompanyGmailCutoffDate(companyId: string): Promise<Date | null> {
  const connection = await prisma.automationConnection.findUnique({
    where: {
      companyId_automationType: {
        companyId,
        automationType: AutomationType.email,
      },
    },
    select: { id: true, connectedAt: true, metadata: true },
  });

  if (!connection) {
    return null;
  }

  if (connection.connectedAt instanceof Date && !isNaN(connection.connectedAt.getTime())) {
    return connection.connectedAt;
  }

  const meta = (connection.metadata as Record<string, unknown>) || {};
  if (meta.gmailConnectedAt && typeof meta.gmailConnectedAt === 'string') {
    const parsed = new Date(meta.gmailConnectedAt);
    if (!isNaN(parsed.getTime())) return parsed;
  }
  if (meta.connectedAt && typeof meta.connectedAt === 'string') {
    const parsed = new Date(meta.connectedAt);
    if (!isNaN(parsed.getTime())) return parsed;
  }

  // Original connection date is unrecorded or unknown: FAIL CLOSED.
  // Never substitute company.createdAt or current date.
  return null;
}

export interface CompanyActivationCutoffInfo {
  connectedAt: Date | null;
  activatedAt: Date | null;
  effectiveReplyCutoff: Date | null;
  isAutomationEnabled: boolean;
  outboundPaused: boolean;
  usedConnectedAtFallback: boolean;
}

/**
 * Resolves the authoritative inbound cutoff timestamps for email automation:
 * - connectedAt: fail-closed minimum timestamp for any inbound mail ingestion.
 * - activatedAt: timestamp when email automation was explicitly activated (or resumed).
 *   For companies enabled prior to automationActivatedAt tracking, falls back to connectedAt.
 * - effectiveReplyCutoff: max(connectedAt, activatedAt) when enabled; null when disabled.
 */
export async function getCompanyAutomationActivationCutoff(
  companyId: string
): Promise<CompanyActivationCutoffInfo> {
  const [connection, permission] = await Promise.all([
    prisma.automationConnection.findUnique({
      where: {
        companyId_automationType: {
          companyId,
          automationType: AutomationType.email,
        },
      },
      select: {
        connectedAt: true,
        automationEnabled: true,
        metadata: true,
      },
    }),
    prisma.companyAiPermission.findUnique({
      where: { companyId },
      select: { outboundPaused: true },
    }),
  ]);

  const connectedAt = await getCompanyGmailCutoffDate(companyId);
  const meta = (connection?.metadata as Record<string, unknown>) || {};
  const isAutomationEnabled = Boolean(
    connection?.automationEnabled === true || meta.automationEnabledByCompany === true
  );
  const outboundPaused = Boolean(permission?.outboundPaused || meta.aiOutboundPaused === true);

  let parsedActivatedAt: Date | null = null;
  if (typeof meta.automationActivatedAt === 'string' && meta.automationActivatedAt.trim()) {
    const d = new Date(meta.automationActivatedAt.trim());
    if (!isNaN(d.getTime())) {
      parsedActivatedAt = d;
    }
  }

  if (!connectedAt) {
    return {
      connectedAt: null,
      activatedAt: parsedActivatedAt,
      effectiveReplyCutoff: null,
      isAutomationEnabled,
      outboundPaused,
      usedConnectedAtFallback: false,
    };
  }

  if (!isAutomationEnabled) {
    return {
      connectedAt,
      activatedAt: parsedActivatedAt,
      effectiveReplyCutoff: null,
      isAutomationEnabled: false,
      outboundPaused,
      usedConnectedAtFallback: false,
    };
  }

  const usedConnectedAtFallback = !parsedActivatedAt;
  const activatedAt = parsedActivatedAt ?? connectedAt;
  const effectiveReplyCutoff =
    activatedAt.getTime() > connectedAt.getTime() ? activatedAt : connectedAt;

  return {
    connectedAt,
    activatedAt,
    effectiveReplyCutoff,
    isAutomationEnabled: true,
    outboundPaused,
    usedConnectedAtFallback,
  };
}

/**
 * Resolves the immutable Gmail synchronization baseline for a company.
 * Returns cutoffDate, the current active historyId cursor, and the original initialHistoryId baseline.
 */
export async function getCompanyGmailSyncBaseline(companyId: string): Promise<{
  cutoffDate: Date | null;
  historyId: string | null;
  initialHistoryId: string | null;
}> {
  const connection = await prisma.automationConnection.findUnique({
    where: {
      companyId_automationType: {
        companyId,
        automationType: AutomationType.email,
      },
    },
    select: { id: true, connectedAt: true, metadata: true },
  });

  if (!connection) {
    return { cutoffDate: null, historyId: null, initialHistoryId: null };
  }

  const cutoffDate = await getCompanyGmailCutoffDate(companyId);
  const meta = (connection.metadata as Record<string, unknown>) || {};
  const historyId = (meta.lastHistoryId as string) || (meta.historyId as string) || null;
  const initialHistoryId =
    (meta.initialHistoryId as string) ||
    (meta.historyBaseline as string) ||
    historyId;

  return { cutoffDate, historyId, initialHistoryId };
}

/**
 * Safely advances the active Gmail history cursor for a company.
 * Only advances if newHistoryId is numerically greater than or equal to current cursor.
 * Never resets or overwrites the immutable initialHistoryId or gmailConnectedAt baseline.
 */
export async function updateCompanyGmailHistoryCursor(
  companyId: string,
  newHistoryId: string
): Promise<void> {
  if (!newHistoryId) return;

  const connection = await prisma.automationConnection.findUnique({
    where: {
      companyId_automationType: {
        companyId,
        automationType: AutomationType.email,
      },
    },
    select: { id: true, metadata: true },
  });

  if (!connection) return;

  const meta = (connection.metadata as Record<string, unknown>) || {};
  const currentHistoryId = (meta.lastHistoryId as string) || (meta.historyId as string);

  let shouldAdvance = true;
  if (currentHistoryId) {
    try {
      shouldAdvance = BigInt(newHistoryId) >= BigInt(currentHistoryId);
    } catch {
      shouldAdvance = newHistoryId >= currentHistoryId;
    }
  }

  if (shouldAdvance) {
    await prisma.automationConnection.update({
      where: { id: connection.id },
      data: {
        metadata: {
          ...meta,
          historyId: newHistoryId,
          lastHistoryId: newHistoryId,
          lastHistorySyncedAt: new Date().toISOString(),
        } as unknown as Prisma.InputJsonValue,
      },
    });
  }
}

/**
 * Disconnect an automation channel.
 */
export async function disconnectAutomation(
  companyId: string,
  automationType: AutomationType
): Promise<AutomationConnection> {
  return prisma.automationConnection.upsert({
    where: {
      companyId_automationType: {
        companyId,
        automationType,
      },
    },
    update: {
      status: ConnectionStatus.disconnected,
      disconnectedAt: new Date(),
    },
    create: {
      companyId,
      automationType,
      status: ConnectionStatus.disconnected,
      disconnectedAt: new Date(),
    },
  });
}

/**
 * Get the connection statuses of all platform automations for a company.
 */
export async function getCompanyConnections(companyId: string): Promise<AutomationConnection[]> {
  const connections = await prisma.automationConnection.findMany({
    where: { companyId },
  });

  const connectionMap = new Map<AutomationType, AutomationConnection>();
  for (const c of connections) {
    connectionMap.set(c.automationType, c);
  }

  const allTypes = [AutomationType.web, AutomationType.whatsapp, AutomationType.email];
  const results: AutomationConnection[] = [];

  for (const type of allTypes) {
    const existing = connectionMap.get(type);
    if (existing) {
      results.push(existing);
    } else {
      // Lazy return default not_connected representation
      results.push({
        id: `virtual-${companyId}-${type}`,
        companyId,
        automationType: type,
        status: ConnectionStatus.not_connected,
        automationEnabled: false,
        provider: null,
        externalId: null,
        displayName: null,
        metadata: null,
        connectedAt: null,
        disconnectedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }
  }

  return results;
}
