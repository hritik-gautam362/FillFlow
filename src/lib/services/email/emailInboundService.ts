import { prisma } from '@/lib/prisma';
import { ChannelSource, LeadStatus, ConnectionStatus, MessageSender, Prisma } from '@prisma/client';
import {
  getOrCreateDefaultCompany,
  formatBusinessHoursSummary,
  WeeklyBusinessHours,
} from '@/lib/services/companyService';
import { ProcessDiscoveryMessageResult } from '@/lib/services/aiDiscoveryService';
import {
  generateSimpleCompanyEmailReply,
  EmailReplyGenerationError,
} from './simpleEmailResponderService';
import { createChatMessage } from '@/lib/services/chatService';
import { requireAutomationAccess, AutomationType } from '@/lib/services/automationAccessService';
import {
  getAutomationConnection,
  getCompanyAutomationActivationCutoff,
  getCompanyGmailCutoffDate,
} from '@/lib/services/automationConnectionService';
import {
  evaluateCompanyAutomationReadiness,
  isCompanyInboundAutomationAllowed,
} from '@/lib/services/companyProfileCompletionService';
import { createLead } from '@/lib/services/leadService';
import { EmailProvider, ParsedInboundEmail, SendEmailResult } from './EmailProvider';
import { getEmailProvider, getEmailProviderForCompany } from './emailProviderFactory';
import {
  classifyInboundEmail,
  EmailClassificationType,
  EmailClassificationCategory,
  EmailIntent,
  ThreadContext,
  shouldSkipAsAdvertisement,
  isAutoReplySuppressedSenderOrHeaders,
} from './emailClassifier';
import { CompanyContext } from '@/lib/ai/types';
import {
  reserveEmailQuota,
  releaseEmailQuota,
  commitEmailQuota,
} from '@/lib/services/emailQuotaService';
import type { AiApprovalItem } from '@/lib/ai/approvalTypes';
import { getCompanyPermissionConfig } from '@/lib/services/companyPermissionService';
import { EmailProcessingFSM } from '@/lib/ai/orchestration/fsm';
import { PriorityIntentResolver } from '@/lib/ai/orchestration/intentResolver';

// Persistent dedupe replaces in-memory Set state cleanly (10-minute stale lease reclaim window).
const STALE_PROCESSING_LEASE_MS = 10 * 60 * 1000;

export function isEmailIdInMemory(msgId: string): boolean {
  void msgId;
  return false;
}

export function recordEmailIdInMemory(msgId: string): void {
  void msgId;
  // No-op: persistent ProcessedInboundEmail table is the single source of truth.
}

export function removeEmailIdFromMemory(msgId: string): void {
  void msgId;
  // No-op: persistent ProcessedInboundEmail table is the single source of truth.
}

export function clearEmailIdCacheForTesting(): void {
  // No-op: no in-memory inbound email cache is maintained.
}

/**
 * Atomically claims (companyId, gmailMessageId) BEFORE processing via ProcessedInboundEmail.
 * Reclaims stale 'processing' rows older than 10 minutes; rejects duplicates & active/completed rows.
 */
export async function claimProcessedInboundEmail(
  companyId: string,
  gmailMessageId: string,
  threadId?: string
): Promise<{ claimed: boolean; rowId?: string }> {
  try {
    const created = await prisma.processedInboundEmail.create({
      data: {
        companyId,
        gmailMessageId,
        threadId: threadId || null,
        status: 'processing',
      },
      select: { id: true },
    });
    return { claimed: true, rowId: created.id };
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code !== 'P2002') {
      throw err;
    }

    // Duplicate key hit: allow atomic reclaim ONLY when an earlier 'processing' row is stale (> 10 minutes)
    const staleBefore = new Date(Date.now() - STALE_PROCESSING_LEASE_MS);
    const reclaimed = await prisma.processedInboundEmail.updateMany({
      where: {
        companyId,
        gmailMessageId,
        status: 'processing',
        updatedAt: { lt: staleBefore },
      },
      data: {
        status: 'processing',
        ...(threadId ? { threadId } : {}),
        updatedAt: new Date(),
      },
    });

    if (reclaimed.count === 1) {
      return { claimed: true };
    }
    return { claimed: false };
  }
}

/**
 * Updates terminal status on ProcessedInboundEmail. Never deletes rows after a successful send.
 */
export async function markProcessedInboundEmailStatus(
  companyId: string,
  gmailMessageId: string,
  status: 'replied' | 'skipped_ad' | 'no_reply_needed' | 'outbound_paused' | 'failed' | 'needs_owner_attention'
): Promise<void> {
  await prisma.processedInboundEmail.update({
    where: {
      companyId_gmailMessageId: {
        companyId,
        gmailMessageId,
      },
    },
    data: { status },
  });
}

async function resolveOrCreateEmailLead(params: {
  companyId: string;
  inbound: ParsedInboundEmail;
  leadByThread?: { id: string; companyId: string; email: string; clientName?: string } | null;
}) {
  const { companyId, inbound, leadByThread } = params;
  const senderAddr = extractEmailAddress(inbound.sender);

  let existingLead = leadByThread || null;
  if (!existingLead) {
    existingLead = await prisma.lead.findFirst({
      where: {
        companyId,
        OR: [{ email: inbound.sender }, { email: senderAddr }],
      },
      orderBy: { lastActive: 'desc' },
    });
  }
  if (!existingLead) {
    existingLead = await createLead({
      companyId,
      clientName: inbound.senderName || senderAddr.split('@')[0] || 'Email Client',
      companyName: 'Client Project Co',
      email: senderAddr,
      phone: '',
      channel: ChannelSource.email,
      status: LeadStatus.new,
      qualificationScore: 0,
    });
  }
  return { lead: existingLead, senderAddr };
}

/**
 * Records a post-connectedAt message that must NOT receive an automated reply
 * (automation disabled, outbound paused, or received prior to activation cutoff)
 * ONCE in Conversations and marks a terminal status in ProcessedInboundEmail so it
 * is never replied to later after activation or on subsequent syncs.
 */
export async function recordTerminalNoReplyInboundEmail(params: {
  companyId: string;
  inbound: ParsedInboundEmail;
  gmailMsgId: string;
  rawMsgId: string;
  gmailThreadId?: string;
  receivedEpochMs?: number | null;
  leadByThread?: { id: string; companyId: string; email: string; clientName?: string } | null;
  chatStatus: 'automation_disabled' | 'outbound_paused' | 'no_reply_pre_activation';
  processedStatus: 'no_reply_needed' | 'outbound_paused';
  reason: string;
}): Promise<{ claimed: boolean; leadId?: string }> {
  const {
    companyId,
    inbound,
    gmailMsgId,
    rawMsgId,
    gmailThreadId,
    receivedEpochMs,
    leadByThread,
    chatStatus,
    processedStatus,
    reason,
  } = params;

  const claim = await claimProcessedInboundEmail(companyId, gmailMsgId, gmailThreadId);
  if (!claim.claimed) {
    return { claimed: false, leadId: leadByThread?.id };
  }

  try {
    const receivedAtIso =
      receivedEpochMs && receivedEpochMs > 1_000_000_000_000
        ? new Date(receivedEpochMs).toISOString()
        : new Date().toISOString();
    const { lead: existingLead, senderAddr } = await resolveOrCreateEmailLead({
      companyId,
      inbound,
      leadByThread,
    });

    const alreadySaved = await prisma.chatMessage.findFirst({
      where: {
        leadId: existingLead.id,
        sender: MessageSender.client,
        OR: [
          { extractedDataSnapshot: { path: ['gmailMessageId'], equals: gmailMsgId } },
          { extractedDataSnapshot: { path: ['emailMessageId'], equals: rawMsgId } },
        ],
      },
      select: { id: true },
    });

    if (!alreadySaved) {
      await createChatMessage(
        {
          leadId: existingLead.id,
          sender: MessageSender.client,
          text: inbound.text.trim() || inbound.subject || '(No Content)',
          extractedDataSnapshot: {
            channel: 'email',
            gmailMessageId: gmailMsgId,
            emailMessageId: rawMsgId,
            gmailThreadId: gmailThreadId || null,
            subject: inbound.subject,
            sender: inbound.sender,
            senderEmail: senderAddr,
            senderName: inbound.senderName || existingLead.clientName || null,
            recipient: inbound.recipient || '',
            receivedAt: receivedAtIso,
            status: chatStatus,
            reason,
          } as unknown as Prisma.InputJsonValue,
        },
        companyId
      );
    }

    await markProcessedInboundEmailStatus(companyId, gmailMsgId, processedStatus);
    return { claimed: true, leadId: existingLead.id };
  } catch (err) {
    await releaseProcessingInboundEmailOnPreSendFailure(companyId, gmailMsgId).catch(() => {});
    throw err;
  }
}

/**
 * Records an inbound email in Conversations with status 'needs_owner_attention'
 * when AI generation/validation fails after retries or AI_API_KEY is missing.
 * Never creates a fake/generic outbound agent reply.
 */
export async function recordNeedsOwnerAttentionInboundEmail(params: {
  companyId: string;
  inbound: ParsedInboundEmail;
  gmailMsgId: string;
  rawMsgId: string;
  gmailThreadId?: string;
  receivedEpochMs?: number | null;
  leadByThread?: { id: string; companyId: string; email: string; clientName?: string } | null;
  reason: string;
}): Promise<{ leadId: string }> {
  const {
    companyId,
    inbound,
    gmailMsgId,
    rawMsgId,
    gmailThreadId,
    receivedEpochMs,
    leadByThread,
    reason,
  } = params;

  const receivedAtIso =
    receivedEpochMs && receivedEpochMs > 1_000_000_000_000
      ? new Date(receivedEpochMs).toISOString()
      : new Date().toISOString();

  const { lead: existingLead, senderAddr } = await resolveOrCreateEmailLead({
    companyId,
    inbound,
    leadByThread,
  });

  const alreadySaved = await prisma.chatMessage.findFirst({
    where: {
      leadId: existingLead.id,
      sender: MessageSender.client,
      OR: [
        { extractedDataSnapshot: { path: ['gmailMessageId'], equals: gmailMsgId } },
        { extractedDataSnapshot: { path: ['emailMessageId'], equals: rawMsgId } },
      ],
    },
    select: { id: true, extractedDataSnapshot: true },
  });

  if (alreadySaved) {
    const prevSnap = (alreadySaved.extractedDataSnapshot as Record<string, unknown>) || {};
    await prisma.chatMessage.update({
      where: { id: alreadySaved.id },
      data: {
        extractedDataSnapshot: {
          ...prevSnap,
          status: 'needs_owner_attention',
          failureReason: reason,
          updatedAt: new Date().toISOString(),
        } as unknown as Prisma.InputJsonValue,
      },
    });
  } else {
    await createChatMessage(
      {
        leadId: existingLead.id,
        sender: MessageSender.client,
        text: inbound.text.trim() || inbound.subject || '(No Content)',
        extractedDataSnapshot: {
          channel: 'email',
          gmailMessageId: gmailMsgId,
          emailMessageId: rawMsgId,
          gmailThreadId: gmailThreadId || null,
          subject: inbound.subject,
          sender: inbound.sender,
          senderEmail: senderAddr,
          senderName: inbound.senderName || existingLead.clientName || null,
          recipient: inbound.recipient || '',
          receivedAt: receivedAtIso,
          status: 'needs_owner_attention',
          failureReason: reason,
        } as unknown as Prisma.InputJsonValue,
      },
      companyId
    );
  }

  await prisma.processedInboundEmail.upsert({
    where: {
      companyId_gmailMessageId: {
        companyId,
        gmailMessageId: gmailMsgId,
      },
    },
    create: {
      companyId,
      gmailMessageId: gmailMsgId,
      threadId: gmailThreadId || null,
      status: 'needs_owner_attention',
    },
    update: {
      status: 'needs_owner_attention',
      ...(gmailThreadId ? { threadId: gmailThreadId } : {}),
    },
  });

  return { leadId: existingLead.id };
}

/**
 * Releases ONLY an active 'processing' row when failure occurs BEFORE outbound send.
 * Never deletes a row whose status has already transitioned to 'replied'.
 */
export async function releaseProcessingInboundEmailOnPreSendFailure(
  companyId: string,
  gmailMessageId: string
): Promise<void> {
  await prisma.processedInboundEmail.deleteMany({
    where: {
      companyId,
      gmailMessageId,
      status: 'processing',
    },
  });
}

// Fast in-memory deduplication for recent Mailgun delivery event IDs
const processedEventIds = new Set<string>();
const MAX_EVENT_CACHE = 2000;

export function isEventProcessed(eventId: string): boolean {
  return processedEventIds.has(eventId);
}

export function recordEventProcessed(eventId: string): void {
  if (!eventId) return;
  if (processedEventIds.size >= MAX_EVENT_CACHE) {
    const oldest = processedEventIds.values().next().value;
    if (oldest) processedEventIds.delete(oldest);
  }
  processedEventIds.add(eventId);
}

export function clearEventCacheForTesting(): void {
  processedEventIds.clear();
}

export function extractGmailInternalDate(inbound: ParsedInboundEmail): number | null {
  const ts = inbound.timestamp;
  if (typeof ts === 'number' && !isNaN(ts) && ts > 0) return ts;
  const metaDate = inbound.metadata?.internalDate || inbound.metadata?.gmailInternalDate;
  if (typeof metaDate === 'number' && !isNaN(metaDate) && metaDate > 0) return metaDate;
  if (typeof metaDate === 'string') {
    const parsed = Number(metaDate);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export const getEmailReceivedTimestamp = extractGmailInternalDate;

export interface SkippedMessageItem {
  id: string;
  messageId: string;
  threadId?: string;
  sender: string;
  senderName: string;
  recipient?: string;
  subject: string;
  snippet?: string;
  text: string;
  receivedAt: string;
  classification: EmailClassificationType;
  skipReason: string;
  confidence?: number;
  status: 'skipped' | 'needs_review' | 'marked_relevant' | 'reprocessed';
  reprocessedAt?: string;
  reprocessedResult?: string;
  headers?: Record<string, string>;
  allowlisted?: boolean;
}

export function extractEmailAddress(raw?: string | null): string {
  if (!raw) return '';
  const match = raw.match(/<([^>]+)>/);
  const email = match ? match[1] : raw;
  return email.toLowerCase().trim();
}

export interface ProcessInboundEmailResult {
  success: boolean;
  status:
    | 'processed'
    | 'duplicate_ignored'
    | 'skipped_irrelevant'
    | 'skipped_before_connection_date'
    | 'skipped_before_activation_date'
    | 'invalid_internal_date'
    | 'connection_cutoff_unknown'
    | 'needs_review'
    | 'needs_owner_attention'
    | 'automation_disabled'
    | 'quota_locked'
    | 'connection_not_configured'
    | 'error';
  classification?: EmailClassificationType | EmailClassificationCategory;
  category?: EmailClassificationCategory;
  intent?: EmailIntent;
  classificationDetails?: {
    classification: EmailClassificationType;
    confidence: number;
    reason: string;
    deterministic: boolean;
    requiresReply: boolean;
    intent?: EmailIntent;
  };
  errorCategory?:
    | 'EMAIL_PROVIDER_ERROR'
    | 'EMAIL_WEBHOOK_INVALID'
    | 'EMAIL_WEBHOOK_DUPLICATE'
    | 'EMAIL_LEAD_NOT_FOUND'
    | 'EMAIL_AUTOMATION_DISABLED'
    | 'EMAIL_CONNECTION_CUTOFF_UNKNOWN'
    | 'QUOTA_EXCEEDED'
    | 'EMAIL_CONNECTION_NOT_CONFIGURED'
    | 'EMAIL_SEND_FAILED'
    | 'AI_UNAVAILABLE';
  errorMessage?: string;
  leadId?: string;
  companyId?: string;
  briefCreated?: boolean;
  readyForBrief?: boolean;
  sendResult?: SendEmailResult;
  aiResult?: ProcessDiscoveryMessageResult;
  replySent?: boolean;
  approvalRequired?: boolean;
  approvalItem?: AiApprovalItem;
  holdingResponseSent?: boolean;
  holdingOutboundMessageId?: string;
}

/**
 * Safe structured logging for email automation events.
 * Strictly avoids logging secrets, credentials, tokens, or raw email bodies.
 */
export function logEmailAutomationEvent(event: {
  gmailMessageId?: string;
  threadId?: string;
  sender: string;
  subject: string;
  classification?: string;
  intent?: string;
  confidence?: number;
  reason?: string;
  skippedReason?: string;
  processingStatus: string;
  aiCalled?: boolean;
  quotaReserved?: boolean;
  replySent?: boolean;
  holdingResponseSent?: boolean;
  holdingOutboundMessageId?: string;
  outboundMessageId?: string;
  error?: string;
}): void {
  const payload = {
    timestamp: new Date().toISOString(),
    gmailMessageId: event.gmailMessageId || 'none',
    threadId: event.threadId || 'none',
    sender: event.sender,
    subject: event.subject,
    classification: event.classification || 'unknown',
    intent: event.intent || null,
    confidence: event.confidence !== undefined ? event.confidence : null,
    reason: event.reason || null,
    skippedReason: event.skippedReason || null,
    processingStatus: event.processingStatus,
    aiCalled: Boolean(event.aiCalled),
    quotaReserved: Boolean(event.quotaReserved),
    replySent: Boolean(event.replySent),
    holdingResponseSent: Boolean(event.holdingResponseSent),
    holdingOutboundMessageId: event.holdingOutboundMessageId || null,
    outboundMessageId: event.outboundMessageId || null,
    error: event.error || null,
  };
  console.log(`[Email Automation] [${event.processingStatus}]`, JSON.stringify(payload));
}

/**
 * Standardized batch logging for email automation per message.
 */
export function logEmailBatchStatus(params: {
  message: string;
  thread?: string;
  classification: string;
  quota: 'reserved' | 'skipped' | 'released' | 'committed';
  ai: 'success' | 'failed' | 'skipped';
  send: 'success' | 'failed' | 'skipped';
  final: 'PROCESSED_AND_REPLIED' | 'HOLDING_RESPONSE_SENT' | 'NEEDS_APPROVAL' | 'FAILED_TO_SEND' | 'SKIPPED' | 'QUOTA_LOCKED' | 'ERROR' | 'NEEDS_OWNER_ATTENTION';
}): void {
  console.log(
    `[EmailBatch]\nmessage=${params.message}${params.thread ? `\nthread=${params.thread}` : ''}\nclassification=${params.classification}\nquota=${params.quota}\nai=${params.ai}\nsend=${params.send}\nfinal=${params.final}`
  );
}

/**
 * Strips multi-line email reply quote headers and quoted lines from inbound email body.
 */
export function cleanInboundEmailBody(text: string): string {
  if (!text) return '';
  let cleaned = text;
  cleaned = cleaned.replace(/(?:\r?\n|^)-{2,}\s*Original Message\s*-{2,}[\s\S]*$/i, '');
  cleaned = cleaned.replace(/(?:\r?\n|^)On\s+[\s\S]+?wrote:[\s\S]*$/i, '');
  cleaned = cleaned.replace(/(?:\r?\n|^)From:\s+[^\n]+[\s\S]*?(?:Sent|To|Subject):[\s\S]*$/i, '');
  cleaned = cleaned.replace(/(?:\r?\n|^)>+[\s\S]*$/m, '');
  return cleaned.trim() || text.trim();
}

/**
 * Records or updates message processing status in AutomationConnection metadata for distributed lease coordination.
 */
export interface LeaseAcquisitionResult {
  acquired: boolean;
  leaseToken?: string;
  reason?: 'ALREADY_PROCESSED' | 'IN_FLIGHT_LEASE_ACTIVE' | 'CONNECTION_NOT_FOUND' | 'ERROR';
}

/**
 * Prunes processedEmailIds to ensure connection metadata does not grow without bound.
 * Retains the most recent maxEntries (default 500) based on completedAt or lockedAt timestamp.
 */
export function pruneProcessedEmailMap(
  map: Record<string, unknown>,
  maxEntries = 500
): Record<string, unknown> {
  const keys = Object.keys(map);
  if (keys.length <= maxEntries) return map;

  const entries = Object.entries(map).map(([k, v]) => {
    const obj = (v as { completedAt?: number; lockedAt?: number }) || {};
    const ts = obj.completedAt || obj.lockedAt || 0;
    return { k, v, ts };
  });

  entries.sort((a, b) => b.ts - a.ts); // newest first
  const pruned: Record<string, unknown> = {};
  for (let i = 0; i < maxEntries; i++) {
    pruned[entries[i].k] = entries[i].v;
  }
  return pruned;
}

/**
 * Truly atomic distributed lease acquisition for an incoming email message.
 * Executes a PostgreSQL row-locked atomic update with conditional jsonb_set so that concurrent
 * serverless or worker instances cannot simultaneously acquire a lease for the same message.
 * Returns a unique leaseToken used for fencing before send.
 * Window: 90 seconds. If an active lease is held, returns acquired: false.
 */
export async function tryAcquireEmailMessageLease(
  companyId: string,
  messageId: string,
  extra?: { sender?: string; subject?: string }
): Promise<LeaseAcquisitionResult> {
  if (!companyId || !messageId) {
    return { acquired: false, reason: 'ERROR' };
  }

  const now = Date.now();
  const leaseToken = `lease_${now}_${Math.random().toString(36).slice(2, 9)}`;
  const leaseCutoff = now - 90_000; // 90-second lease window

  // 1. Attempt database-level atomic row update via PostgreSQL queryRaw
  try {
    const entryPayload = JSON.stringify({
      status: 'in_flight',
      lockedAt: now,
      leaseToken,
      sender: extra?.sender,
      subject: extra?.subject,
    });

    const rows = await prisma.$queryRaw<Array<{ id: string }>>`
      UPDATE "AutomationConnection"
      SET "metadata" = jsonb_set(
        CASE
          WHEN (COALESCE("metadata"::jsonb, '{}'::jsonb))->'processedEmailIds' IS NULL
          THEN COALESCE("metadata"::jsonb, '{}'::jsonb) || '{"processedEmailIds": {}}'::jsonb
          ELSE COALESCE("metadata"::jsonb, '{}'::jsonb)
        END,
        ARRAY['processedEmailIds', ${messageId}],
        ${entryPayload}::jsonb,
        true
      ),
      "updatedAt" = NOW()
      WHERE "companyId" = ${companyId}
        AND "automationType" = 'email'::"AutomationType"
        AND (
          "metadata" IS NULL
          OR ("metadata"::jsonb)->'processedEmailIds' IS NULL
          OR ("metadata"::jsonb)->'processedEmailIds'->${messageId} IS NULL
          OR (("metadata"::jsonb)->'processedEmailIds'->${messageId}->>'status') IN ('processed_no_reply', 'error')
          OR (
            (("metadata"::jsonb)->'processedEmailIds'->${messageId}->>'status') = 'in_flight'
            AND COALESCE((("metadata"::jsonb)->'processedEmailIds'->${messageId}->>'lockedAt')::bigint, 0) < ${leaseCutoff}
          )
        )
      RETURNING "id"
    `;

    if (Array.isArray(rows) && rows.length > 0 && rows[0]?.id && !('monthlyLimit' in rows[0])) {
      return { acquired: true, leaseToken };
    }

    // Row not updated: determine whether already processed or active lease held
    const conn = await prisma.automationConnection.findFirst({
      where: { companyId, automationType: AutomationType.email },
      select: { metadata: true },
    });
    if (!conn) {
      return { acquired: false, reason: 'CONNECTION_NOT_FOUND' };
    }
    const meta = (conn.metadata as Record<string, unknown>) || {};
    const processedMap = (meta.processedEmailIds as Record<string, unknown>) || {};
    const entry = processedMap[messageId] as { status?: string; lockedAt?: number } | undefined;
    if (entry?.status === 'replied' || entry?.status === 'skipped_irrelevant') {
      return { acquired: false, reason: 'ALREADY_PROCESSED' };
    }
    if (entry?.status === 'processed') {
      const approvalQueue = (meta.approvalQueue as Record<string, { inboundMessageId?: string }>) || {};
      const isQueued = Object.values(approvalQueue).some(
        (item) => item && item.inboundMessageId === messageId
      );
      if (isQueued) {
        return { acquired: false, reason: 'ALREADY_PROCESSED' };
      }
    }
    if (entry?.status === 'in_flight') {
      if (typeof entry.lockedAt === 'number' && now - entry.lockedAt < 90_000) {
        return { acquired: false, reason: 'IN_FLIGHT_LEASE_ACTIVE' };
      }
    }
    return { acquired: false, reason: 'IN_FLIGHT_LEASE_ACTIVE' };
  } catch (sqlErr) {
    console.error('SQL_RAW_ERR:', (sqlErr as Error)?.message || sqlErr);
    // 2. Safe transactional/optimistic fallback for test environments or drivers without raw SQL
    try {
      const conn = await prisma.automationConnection.findFirst({
        where: { companyId, automationType: AutomationType.email },
        select: { id: true, metadata: true },
      });
      if (!conn) return { acquired: false, reason: 'CONNECTION_NOT_FOUND' };

      const currentMeta = (conn.metadata as Record<string, unknown>) || {};
      const processedMap = (currentMeta.processedEmailIds as Record<string, unknown>) || {};
      const existing = processedMap[messageId] as { status?: string; lockedAt?: number } | undefined;

      if (existing?.status === 'replied' || existing?.status === 'skipped_irrelevant') {
        return { acquired: false, reason: 'ALREADY_PROCESSED' };
      }
      if (existing?.status === 'processed') {
        const approvalQueue = (currentMeta.approvalQueue as Record<string, { inboundMessageId?: string }>) || {};
        const isQueued = Object.values(approvalQueue).some(
          (item) => item && item.inboundMessageId === messageId
        );
        if (isQueued) {
          return { acquired: false, reason: 'ALREADY_PROCESSED' };
        }
      }
      if (existing?.status === 'in_flight' && typeof existing.lockedAt === 'number') {
        if (now - existing.lockedAt < 90_000) {
          return { acquired: false, reason: 'IN_FLIGHT_LEASE_ACTIVE' };
        }
      }

      processedMap[messageId] = {
        status: 'in_flight',
        lockedAt: now,
        leaseToken,
        sender: extra?.sender,
        subject: extra?.subject,
      };

      await prisma.automationConnection.update({
        where: { id: conn.id },
        data: {
          metadata: {
            ...currentMeta,
            processedEmailIds: processedMap,
          } as unknown as Prisma.InputJsonValue,
        },
      });

      return { acquired: true, leaseToken };
    } catch {
      return { acquired: false, reason: 'ERROR' };
    }
  }
}

/**
 * Fencing verification: Confirms that this worker still holds the valid, unexpired lease token
 * before dispatching an outbound send or taking irreversible actions.
 */
export async function verifyEmailMessageLease(
  companyId: string,
  messageId: string,
  leaseToken?: string
): Promise<boolean> {
  if (!companyId || !messageId) return false;
  if (!leaseToken) return true; // Backward-compatible if no token provided

  try {
    const rows = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "AutomationConnection"
      WHERE "companyId" = ${companyId}
        AND "automationType" = 'email'::"AutomationType"
        AND (("metadata"::jsonb)->'processedEmailIds'->${messageId}->>'leaseToken') = ${leaseToken}
        AND (("metadata"::jsonb)->'processedEmailIds'->${messageId}->>'status') = 'in_flight'
      LIMIT 1
    `;
    if (Array.isArray(rows) && rows.length > 0 && rows[0]?.id && !('monthlyLimit' in rows[0])) {
      return true;
    }
  } catch {
    // fallback below
  }

  try {
    const conn = await prisma.automationConnection.findFirst({
      where: { companyId, automationType: AutomationType.email },
      select: { metadata: true },
    });
    const meta = (conn?.metadata as Record<string, unknown>) || {};
    const processedMap = (meta.processedEmailIds as Record<string, { leaseToken?: string; status?: string }>) || {};
    const entry = processedMap[messageId];
    return entry?.status === 'in_flight' && entry?.leaseToken === leaseToken;
  } catch {
    return false;
  }
}

/**
 * Releases an in-flight lease if processing aborts prior to outbound dispatch.
 * If leaseToken is provided, safely releases ONLY IF the lease is still owned by this token,
 * preventing an expired worker from wiping a newer worker's active lease.
 */
export async function releaseEmailMessageLease(
  companyId: string,
  messageId: string,
  leaseToken?: string
): Promise<void> {
  if (!companyId || !messageId) return;
  try {
    if (leaseToken) {
      await prisma.$queryRaw`
        UPDATE "AutomationConnection"
        SET "metadata" = jsonb_set(
          COALESCE("metadata"::jsonb, '{}'::jsonb),
          '{processedEmailIds}',
          (COALESCE(("metadata"::jsonb)->'processedEmailIds', '{}'::jsonb) - ${messageId})
        ),
        "updatedAt" = NOW()
        WHERE "companyId" = ${companyId}
          AND "automationType" = 'email'::"AutomationType"
          AND (
            (("metadata"::jsonb)->'processedEmailIds'->${messageId}->>'leaseToken') = ${leaseToken}
            OR (("metadata"::jsonb)->'processedEmailIds'->${messageId}->>'leaseToken') IS NULL
          )
      `;
    } else {
      await prisma.$queryRaw`
        UPDATE "AutomationConnection"
        SET "metadata" = jsonb_set(
          COALESCE("metadata"::jsonb, '{}'::jsonb),
          '{processedEmailIds}',
          (COALESCE(("metadata"::jsonb)->'processedEmailIds', '{}'::jsonb) - ${messageId})
        ),
        "updatedAt" = NOW()
        WHERE "companyId" = ${companyId}
          AND "automationType" = 'email'::"AutomationType"
      `;
    }
  } catch {
    try {
      const conn = await prisma.automationConnection.findFirst({
        where: { companyId, automationType: AutomationType.email },
        select: { id: true, metadata: true },
      });
      if (!conn) return;
      const currentMeta = (conn.metadata as Record<string, unknown>) || {};
      const processedMap = (currentMeta.processedEmailIds as Record<string, { leaseToken?: string }>) || {};
      if (leaseToken && processedMap[messageId]?.leaseToken && processedMap[messageId]?.leaseToken !== leaseToken) {
        // Newer worker owns the lease; do not erase!
        return;
      }
      delete processedMap[messageId];
      await prisma.automationConnection.update({
        where: { id: conn.id },
        data: {
          metadata: {
            ...currentMeta,
            processedEmailIds: processedMap,
          } as unknown as Prisma.InputJsonValue,
        },
      });
    } catch {
      // Non-critical fallback
    }
  }
}

/**
 * Records or updates message processing status in AutomationConnection metadata for distributed lease coordination.
 * Prunes old records to guarantee metadata remains bounded.
 */
export async function recordEmailMessageStatusInConnection(
  companyId: string,
  messageId: string,
  status: 'in_flight' | 'processed' | 'skipped_irrelevant',
  extra?: { sender?: string; subject?: string; reason?: string }
): Promise<void> {
  if (!companyId || !messageId) return;
  if (status === 'in_flight') {
    await tryAcquireEmailMessageLease(companyId, messageId, extra);
    return;
  }

  try {
    const entryPayload = JSON.stringify({
      status,
      completedAt: Date.now(),
      sender: extra?.sender,
      ...(extra?.reason ? { reason: extra.reason } : {}),
    });
    const rows = await prisma.$queryRaw<Array<{ id: string }>>`
      UPDATE "AutomationConnection"
      SET "metadata" = jsonb_set(
        CASE
          WHEN (COALESCE("metadata"::jsonb, '{}'::jsonb))->'processedEmailIds' IS NULL
          THEN COALESCE("metadata"::jsonb, '{}'::jsonb) || '{"processedEmailIds": {}}'::jsonb
          ELSE COALESCE("metadata"::jsonb, '{}'::jsonb)
        END,
        ARRAY['processedEmailIds', ${messageId}],
        ${entryPayload}::jsonb,
        true
      ),
      "updatedAt" = NOW()
      WHERE "companyId" = ${companyId}
        AND "automationType" = 'email'::"AutomationType"
      RETURNING "id"
    `;
    if (Array.isArray(rows) && rows.length > 0) return;
  } catch {
    // fallback below
  }

  try {
    const conn = await prisma.automationConnection.findFirst({
      where: { companyId, automationType: AutomationType.email },
      select: { id: true, metadata: true },
    });
    if (!conn) return;
    const currentMeta = (conn.metadata as Record<string, unknown>) || {};
    let processedMap = (currentMeta.processedEmailIds as Record<string, unknown>) || {};
    processedMap[messageId] = {
      status,
      completedAt: Date.now(),
      sender: extra?.sender,
      ...(extra?.reason ? { reason: extra.reason } : {}),
    };
    processedMap = pruneProcessedEmailMap(processedMap, 500);
    await prisma.automationConnection.update({
      where: { id: conn.id },
      data: {
        metadata: {
          ...currentMeta,
          processedEmailIds: processedMap,
        } as unknown as Prisma.InputJsonValue,
      },
    });
  } catch {
    // Non-critical distributed lease write fallback
  }
}

/**
 * Checks whether an incoming message has already been processed or replied to.
 * Used before picking up or processing an email.
 */
export async function isMessageAlreadyProcessed(
  gmailMsgId: string,
  emailMsgId: string,
  companyId?: string,
  provider?: EmailProvider,
  threadId?: string
): Promise<boolean> {
  // 1. Persistent ProcessedInboundEmail unique table check (single source of truth when companyId known)
  if (companyId) {
    const staleBefore = new Date(Date.now() - STALE_PROCESSING_LEASE_MS);
    const ids = Array.from(new Set([gmailMsgId, emailMsgId].filter(Boolean)));
    const processedRow = await prisma.processedInboundEmail.findFirst({
      where: {
        companyId,
        gmailMessageId: { in: ids },
      },
      select: { status: true, updatedAt: true },
    });
    if (processedRow) {
      if (processedRow.status !== 'processing' || processedRow.updatedAt >= staleBefore) {
        return true;
      }
    }
  }

  // 2. ChatMessage table lookup in PostgreSQL (second guard for existing conversations)
  const existingChatMessage = await prisma.chatMessage.findFirst({
    where: {
      ...(companyId ? { lead: { companyId } } : {}),
      OR: [
        {
          sender: MessageSender.agent,
          extractedDataSnapshot: { path: ['inReplyToGmailMessageId'], equals: gmailMsgId },
        },
        {
          sender: MessageSender.agent,
          extractedDataSnapshot: { path: ['inReplyToGmailMessageId'], equals: emailMsgId },
        },
        {
          extractedDataSnapshot: { path: ['status'], equals: 'processed' },
          OR: [
            { extractedDataSnapshot: { path: ['gmailMessageId'], equals: gmailMsgId } },
            { extractedDataSnapshot: { path: ['emailMessageId'], equals: emailMsgId } },
          ],
        },
        {
          extractedDataSnapshot: { path: ['status'], equals: 'processed_no_reply' },
          OR: [
            { extractedDataSnapshot: { path: ['gmailMessageId'], equals: gmailMsgId } },
            { extractedDataSnapshot: { path: ['emailMessageId'], equals: emailMsgId } },
          ],
        },
        {
          extractedDataSnapshot: { path: ['status'], equals: 'automation_disabled' },
          OR: [
            { extractedDataSnapshot: { path: ['gmailMessageId'], equals: gmailMsgId } },
            { extractedDataSnapshot: { path: ['emailMessageId'], equals: emailMsgId } },
          ],
        },
        {
          extractedDataSnapshot: { path: ['status'], equals: 'outbound_paused' },
          OR: [
            { extractedDataSnapshot: { path: ['gmailMessageId'], equals: gmailMsgId } },
            { extractedDataSnapshot: { path: ['emailMessageId'], equals: emailMsgId } },
          ],
        },
        {
          extractedDataSnapshot: { path: ['status'], equals: 'no_reply_pre_activation' },
          OR: [
            { extractedDataSnapshot: { path: ['gmailMessageId'], equals: gmailMsgId } },
            { extractedDataSnapshot: { path: ['emailMessageId'], equals: emailMsgId } },
          ],
        },
      ],
    },
  });

  if (existingChatMessage) {
    return true;
  }

  // 3. AutomationConnection metadata & SkippedEmailMessage fallback checks (if companyId is resolved)
  if (companyId) {
    const conn = await prisma.automationConnection.findFirst({
      where: { companyId, automationType: AutomationType.email },
      select: { metadata: true },
    });
    const meta = (conn?.metadata as Record<string, unknown>) || {};
    const processedMap = (meta.processedEmailIds as Record<string, unknown>) || {};
    const entry = (processedMap[gmailMsgId] || processedMap[emailMsgId]) as
      | { status?: string; lockedAt?: number }
      | boolean
      | undefined;

    if (entry) {
      if (typeof entry === 'object' && entry !== null) {
        if (entry.status === 'replied' || entry.status === 'skipped_irrelevant') {
          return true;
        }
        if (entry.status === 'processed' && (entry as { replySent?: boolean }).replySent === true) {
          return true;
        }
        if (entry.status === 'in_flight') {
          const isRecent = typeof entry.lockedAt === 'number' && Date.now() - entry.lockedAt < 90_000;
          if (isRecent) {
            return true;
          }
        }
      } else if (entry === true) {
        return true;
      }
    }

    const skippedRow = await prisma.skippedEmailMessage.findFirst({
      where: {
        companyId,
        providerMessageId: { in: [gmailMsgId, emailMsgId].filter(Boolean) },
        status: 'skipped',
      },
      select: { id: true },
    });
    if (skippedRow) {
      return true;
    }
  }

  // 4. Provider outbound thread inspection (guards against outbound send succeeded + DB update failed)
  if (provider?.hasOutboundReply && threadId) {
    try {
      const alreadyReplied = await provider.hasOutboundReply(threadId, gmailMsgId);
      if (alreadyReplied) {
        return true;
      }
    } catch {
      // Non-critical provider thread check fallback
    }
  }

  return false;
}

/**
 * Safety check immediately before sending (second guard alongside ProcessedInboundEmail):
 * Checks whether an outbound reply has already been issued for this thread/message.
 */
export async function hasOutboundReplyAlreadyBeenSent(
  gmailMsgId: string,
  emailMsgId: string,
  companyId?: string,
  provider?: EmailProvider,
  threadId?: string
): Promise<boolean> {
  // 1. ProcessedInboundEmail terminal 'replied' check
  if (companyId) {
    const ids = Array.from(new Set([gmailMsgId, emailMsgId].filter(Boolean)));
    const alreadyRepliedRow = await prisma.processedInboundEmail.findFirst({
      where: {
        companyId,
        gmailMessageId: { in: ids },
        status: 'replied',
      },
      select: { id: true },
    });
    if (alreadyRepliedRow) {
      return true;
    }
  }

  // 2. ChatMessage table: check if an AGENT reply with sent state exists for this message
  const existingReply = await prisma.chatMessage.findFirst({
    where: {
      ...(companyId ? { lead: { companyId } } : {}),
      sender: MessageSender.agent,
      OR: [
        { extractedDataSnapshot: { path: ['inReplyToGmailMessageId'], equals: gmailMsgId } },
        { extractedDataSnapshot: { path: ['inReplyToGmailMessageId'], equals: emailMsgId } },
      ],
    },
  });
  if (existingReply) {
    return true;
  }

  // 3. AutomationConnection metadata fallback
  if (companyId) {
    const conn = await prisma.automationConnection.findFirst({
      where: { companyId, automationType: AutomationType.email },
      select: { metadata: true },
    });
    const meta = (conn?.metadata as Record<string, unknown>) || {};
    const processedMap = (meta.processedEmailIds as Record<string, { status?: string }>) || {};
    if (processedMap[gmailMsgId]?.status === 'replied' || processedMap[emailMsgId]?.status === 'replied') {
      return true;
    }
  }

  // 4. Provider outbound thread check
  if (provider?.hasOutboundReply && threadId) {
    try {
      const alreadyReplied = await provider.hasOutboundReply(threadId, gmailMsgId);
      if (alreadyReplied) {
        return true;
      }
    } catch {
      // Non-critical provider thread check fallback
    }
  }

  return false;
}

/**
 * Resolves the target company from the parsed inbound email in a multi-tenant safe manner.
 * Matching strategy:
 * 1. Gmail Thread Continuity (gmailThreadId matching a previous ChatMessage in database)
 * 2. Email Thread Continuity (In-Reply-To / References matching a previous chat message)
 * 3. Recipient Address matching Company AutomationConnection (displayName, metadata)
 * 4. Dedicated Inbound Address pattern (scope-{companyIdPrefix}@...)
 * 5. Fallback to default company if available
 */
export async function resolveCompanyForInboundEmail(
  inbound: ParsedInboundEmail
): Promise<{ companyId: string | null; leadByThread?: unknown | null }> {
  const inboundMetadata = (inbound.metadata as Record<string, unknown>) || {};
  const gmailThreadId = inboundMetadata.gmailThreadId as string | undefined;

  let explicitCompanyId: string | null = null;
  if (inboundMetadata.companyId && typeof inboundMetadata.companyId === 'string') {
    explicitCompanyId = inboundMetadata.companyId;
  }

  // 1. Gmail Thread Continuity Lookup
  if (gmailThreadId) {
    const priorByThread = await prisma.chatMessage.findFirst({
      where: {
        extractedDataSnapshot: { path: ['gmailThreadId'], equals: gmailThreadId },
      },
      include: { lead: true },
      orderBy: { createdAt: 'desc' },
    });

    if (priorByThread?.lead?.companyId) {
      return {
        companyId: explicitCompanyId || priorByThread.lead.companyId,
        leadByThread: priorByThread.lead,
      };
    }
  }

  // 2. Email Thread Continuity Lookup (In-Reply-To / References)
  const threadHeader = inbound.inReplyTo || inbound.references;
  if (threadHeader) {
    const candidateIds = [inbound.inReplyTo, inbound.references].filter(Boolean) as string[];

    // Extract individual message IDs if space-separated
    const individualIds: string[] = [];
    for (const c of candidateIds) {
      const parts = c.split(/\s+/).map((p) => p.trim()).filter((p) => p.length > 0);
      individualIds.push(...parts);
    }

    for (const testId of individualIds) {
      const priorMessage = await prisma.chatMessage.findFirst({
        where: {
          OR: [
            { extractedDataSnapshot: { path: ['emailMessageId'], equals: testId } },
            { extractedDataSnapshot: { path: ['providerMessageId'], equals: testId } },
            { extractedDataSnapshot: { path: ['outboundMessageId'], equals: testId } },
            { extractedDataSnapshot: { path: ['gmailMessageId'], equals: testId } },
          ],
        },
        include: { lead: true },
      });

      if (priorMessage?.lead?.companyId) {
        return {
          companyId: explicitCompanyId || priorMessage.lead.companyId,
          leadByThread: priorMessage.lead,
        };
      }
    }
  }

  if (explicitCompanyId) {
    return { companyId: explicitCompanyId };
  }

  // 3. Recipient address matching AutomationConnection
  const recipient = inbound.recipient.toLowerCase().trim();

  const matchedConnection =
    (await prisma.automationConnection.findFirst({
      where: {
        automationType: AutomationType.email,
        status: ConnectionStatus.connected,
        OR: [
          { displayName: recipient },
          { metadata: { path: ['inboundEmail'], equals: recipient } },
          { metadata: { path: ['forwardingAddress'], equals: recipient } },
          { metadata: { path: ['googleEmail'], equals: recipient } },
        ],
      },
      orderBy: { connectedAt: 'desc' },
    })) ||
    (await prisma.automationConnection.findFirst({
      where: {
        automationType: AutomationType.email,
        OR: [
          { displayName: recipient },
          { metadata: { path: ['inboundEmail'], equals: recipient } },
          { metadata: { path: ['forwardingAddress'], equals: recipient } },
          { metadata: { path: ['googleEmail'], equals: recipient } },
        ],
      },
      orderBy: { connectedAt: 'desc' },
    }));

  if (matchedConnection?.companyId) {
    return { companyId: matchedConnection.companyId };
  }

  // 4. Dedicated prefix pattern: scope-{companyIdPrefix}@... or scope-{companyId}@...
  const matchScope = recipient.match(/^scope-([a-zA-Z0-9_-]+)@/);
  if (matchScope && matchScope[1]) {
    const scopePrefix = matchScope[1];

    const fullCompany = await prisma.company.findUnique({
      where: { id: scopePrefix },
    });
    if (fullCompany) {
      return { companyId: fullCompany.id };
    }

    const prefixCompany = await prisma.company.findFirst({
      where: {
        id: { startsWith: scopePrefix },
      },
    });
    if (prefixCompany) {
      return { companyId: prefixCompany.id };
    }
  }

  // 5. Default company fallback
  const defaultCompany = await getOrCreateDefaultCompany();
  return { companyId: defaultCompany?.id || null };
}

/**
 * Core Pipeline for processing an inbound email (Google Workspace / Mailgun).
 * Enforces:
 * - Strict Gmail message ID idempotency BEFORE any AI or DB creation
 * - Multi-stage email classification (deterministic first, lightweight AI fallback)
 * - Zero replies to non-inquiries (promotions, newsletters, automated, spam, social)
 * - Outbound idempotency check guarding against duplicate sends
 * - Thread continuity preserving Gmail thread ID and existing Leads
 * - Mark as read ONLY upon successful processing
 */
export async function processInboundEmail(
  inbound: ParsedInboundEmail,
  customProvider?: EmailProvider
): Promise<ProcessInboundEmailResult> {
  const defaultProvider = customProvider || getEmailProvider();
  const rawMsgId = inbound.messageId;
  const inboundMetadata = (inbound.metadata as Record<string, unknown>) || {};
  const gmailMsgId = (inboundMetadata.gmailMessageId as string) || rawMsgId;
  const gmailThreadId = inboundMetadata.gmailThreadId as string | undefined;

  // Concept 1: Finite State Machine (FSM) Lifecycle Initialization
  const fsm = new EmailProcessingFSM(gmailMsgId, 'unresolved');

  // Clean reply quotation headers and previous thread quotes from fresh message body
  inbound.text = cleanInboundEmailBody(inbound.text);

  // -------------------------------------------------------------------------
  // 1. STRICT MULTI-TENANT COMPANY RESOLUTION & PERSISTENT IDEMPOTENCY
  // -------------------------------------------------------------------------
  const { companyId, leadByThread } = await resolveCompanyForInboundEmail(inbound);
  if (companyId) {
    (fsm as unknown as { companyId: string }).companyId = companyId;
  }

  if (!companyId) {
    logEmailAutomationEvent({
      gmailMessageId: gmailMsgId,
      sender: inbound.sender,
      subject: inbound.subject,
      processingStatus: 'error',
      error: `Could not resolve target company for recipient ${inbound.recipient}`,
    });
    logEmailBatchStatus({
      message: gmailMsgId,
      thread: gmailThreadId,
      classification: 'UNKNOWN',
      quota: 'skipped',
      ai: 'skipped',
      send: 'skipped',
      final: 'ERROR',
    });
    return {
      success: false,
      status: 'error',
      errorCategory: 'EMAIL_PROVIDER_ERROR',
      errorMessage: 'Could not resolve target company.',
    };
  }

  // 2.5. STRICT CONNECTION CUTOFF ENFORCEMENT (connectedAt = null fails closed!)
  // DB errors here intentionally propagate for queue retry.
  const cutoffDate = await getCompanyGmailCutoffDate(companyId);
  const receivedEpochMs = getEmailReceivedTimestamp(inbound);
  if (!cutoffDate) {
    console.warn(`[Email Inbound] Fail-closed warning: connectedAt is null for company ${companyId}; ignoring ${gmailMsgId}.`);
    logEmailAutomationEvent({
      gmailMessageId: gmailMsgId,
      threadId: gmailThreadId,
      sender: inbound.sender,
      subject: inbound.subject,
      processingStatus: 'connection_cutoff_unknown',
      skippedReason: 'Gmail connectedAt timestamp is missing (fail closed)',
      replySent: false,
    });
    return {
      success: false,
      status: 'connection_cutoff_unknown',
      errorCategory: 'EMAIL_CONNECTION_CUTOFF_UNKNOWN',
      errorMessage: 'Gmail connection timestamp (connectedAt) is unknown. Processing paused (fail closed).',
      replySent: false,
      companyId,
    };
  }
  if (
    receivedEpochMs !== null &&
    receivedEpochMs > 1_000_000_000_000 &&
    receivedEpochMs < cutoffDate.getTime()
  ) {
    logEmailAutomationEvent({
      gmailMessageId: gmailMsgId,
      threadId: gmailThreadId,
      sender: inbound.sender,
      subject: inbound.subject,
      processingStatus: 'skipped_before_connection_date',
      skippedReason: `Received (${new Date(receivedEpochMs).toISOString()}) prior to connection cutoff (${cutoffDate.toISOString()})`,
      replySent: false,
    });
    logEmailBatchStatus({
      message: gmailMsgId,
      thread: gmailThreadId,
      classification: 'HISTORICAL',
      quota: 'skipped',
      ai: 'skipped',
      send: 'skipped',
      final: 'SKIPPED',
    });
    return {
      success: true,
      status: 'skipped_before_connection_date',
      errorMessage: 'Email received prior to Gmail connection cutoff date.',
      replySent: false,
      companyId,
    };
  }

  // -------------------------------------------------------------------------
  // 3. AUTOMATION ACCESS CONTROL, CONNECTION & GATE CHECKS (BEFORE DEDUPE CLAIM)
  // -------------------------------------------------------------------------
  const accessCheck = await requireAutomationAccess(companyId, AutomationType.email);
  if (!accessCheck.allowed) {
    logEmailAutomationEvent({
      gmailMessageId: gmailMsgId,
      sender: inbound.sender,
      subject: inbound.subject,
      processingStatus: 'automation_disabled',
      skippedReason: 'Email automation is locked for this company',
    });
    logEmailBatchStatus({
      message: gmailMsgId,
      thread: gmailThreadId,
      classification: 'UNKNOWN',
      quota: 'skipped',
      ai: 'skipped',
      send: 'skipped',
      final: 'SKIPPED',
    });
    return {
      success: false,
      status: 'automation_disabled',
      errorCategory: 'EMAIL_AUTOMATION_DISABLED',
      errorMessage: accessCheck.message || 'Email automation is not enabled for this company.',
      companyId,
    };
  }

  const connection = await getAutomationConnection(companyId, AutomationType.email);
  if (connection.status === ConnectionStatus.disconnected) {
    logEmailAutomationEvent({
      gmailMessageId: gmailMsgId,
      sender: inbound.sender,
      subject: inbound.subject,
      processingStatus: 'connection_not_configured',
      skippedReason: 'Email channel is disconnected',
    });
    return {
      success: false,
      status: 'connection_not_configured',
      errorCategory: 'EMAIL_CONNECTION_NOT_CONFIGURED',
      errorMessage: 'Email channel is disconnected. Please reconnect your provider.',
      companyId,
    };
  }

  // Mandatory Company Information, Explicit Activation, Outbound Pause & Activation Cutoff Gate
  const isReprocessingManual = Boolean(inboundMetadata.isReprocessing);
  if (!isReprocessingManual) {
    const alreadyHandledEarly = await isMessageAlreadyProcessed(
      gmailMsgId,
      rawMsgId,
      companyId,
      defaultProvider,
      gmailThreadId
    );
    if (alreadyHandledEarly) {
      logEmailAutomationEvent({
        gmailMessageId: gmailMsgId,
        sender: inbound.sender,
        subject: inbound.subject,
        processingStatus: 'duplicate_ignored',
        skippedReason: 'Persistent ProcessedInboundEmail or provider idempotency hit',
      });
      return {
        success: true,
        status: 'duplicate_ignored',
        errorCategory: 'EMAIL_WEBHOOK_DUPLICATE',
        replySent: false,
        companyId,
      };
    }

    const readiness = await evaluateCompanyAutomationReadiness(companyId);
    const activationInfo = await getCompanyAutomationActivationCutoff(companyId);

    if (!isCompanyInboundAutomationAllowed(readiness)) {
      const blockedStatus = readiness.outboundPaused ? 'outbound_paused' : 'automation_disabled';
      const terminalStatus = readiness.outboundPaused ? 'outbound_paused' : 'no_reply_needed';

      try {
        await recordTerminalNoReplyInboundEmail({
          companyId,
          inbound,
          gmailMsgId,
          rawMsgId,
          gmailThreadId,
          receivedEpochMs,
          leadByThread:
            (leadByThread as { id: string; companyId: string; email: string; clientName?: string } | null) ||
            null,
          chatStatus: blockedStatus,
          processedStatus: terminalStatus,
          reason: readiness.statusReason,
        });
      } catch {
        // Never allow non-critical logging record error to bypass gate block
      }

      logEmailAutomationEvent({
        gmailMessageId: gmailMsgId,
        threadId: gmailThreadId,
        sender: inbound.sender,
        subject: inbound.subject,
        processingStatus: blockedStatus,
        skippedReason: readiness.statusReason,
        replySent: false,
      });
      return {
        success: false,
        status: 'automation_disabled',
        errorCategory: 'EMAIL_AUTOMATION_DISABLED',
        errorMessage: readiness.statusReason,
        replySent: false,
        companyId,
      };
    }

    // Strict Activation Cutoff: Only mail with internalDate >= effectiveReplyCutoff may auto-reply.
    // Pre-activation backlog (connectedAt <= internalDate < activationCutoff) is recorded ONCE in Conversations
    // with terminal ProcessedInboundEmail = 'no_reply_needed' and NEVER replied to.
    if (
      activationInfo.effectiveReplyCutoff &&
      receivedEpochMs !== null &&
      receivedEpochMs > 1_000_000_000_000 &&
      receivedEpochMs < activationInfo.effectiveReplyCutoff.getTime()
    ) {
      const preActReason = `Received (${new Date(receivedEpochMs).toISOString()}) prior to automation activation cutoff (${activationInfo.effectiveReplyCutoff.toISOString()})`;
      try {
        await recordTerminalNoReplyInboundEmail({
          companyId,
          inbound,
          gmailMsgId,
          rawMsgId,
          gmailThreadId,
          receivedEpochMs,
          leadByThread:
            (leadByThread as { id: string; companyId: string; email: string; clientName?: string } | null) ||
            null,
          chatStatus: 'no_reply_pre_activation',
          processedStatus: 'no_reply_needed',
          reason: preActReason,
        });
      } catch {
        // Still refuse auto-reply if DB record fails
      }

      logEmailAutomationEvent({
        gmailMessageId: gmailMsgId,
        threadId: gmailThreadId,
        sender: inbound.sender,
        subject: inbound.subject,
        processingStatus: 'skipped_before_activation_date',
        skippedReason: preActReason,
        replySent: false,
      });
      return {
        success: true,
        status: 'skipped_before_activation_date',
        errorMessage: 'Email received prior to automation activation cutoff date.',
        replySent: false,
        companyId,
      };
    }
  }

  // Persistent check (second guard for ChatMessage/provider/ProcessedInboundEmail)
  const alreadyProcessedForCompany = await isMessageAlreadyProcessed(
    gmailMsgId,
    rawMsgId,
    companyId,
    defaultProvider,
    gmailThreadId
  );
  if (alreadyProcessedForCompany) {
    logEmailAutomationEvent({
      gmailMessageId: gmailMsgId,
      sender: inbound.sender,
      subject: inbound.subject,
      processingStatus: 'duplicate_ignored',
      skippedReason: 'Persistent ProcessedInboundEmail or provider idempotency hit',
    });
    return {
      success: true,
      status: 'duplicate_ignored',
      errorCategory: 'EMAIL_WEBHOOK_DUPLICATE',
      companyId,
    };
  }

  // Insert-before-process unique (companyId, gmailMessageId) lock with 10m stale reclaim
  const persistentClaim = await claimProcessedInboundEmail(companyId, gmailMsgId, gmailThreadId);
  if (!persistentClaim.claimed) {
    logEmailAutomationEvent({
      gmailMessageId: gmailMsgId,
      sender: inbound.sender,
      subject: inbound.subject,
      processingStatus: 'duplicate_ignored',
      skippedReason: 'ProcessedInboundEmail unique claim rejected duplicate or active processing',
    });
    return {
      success: true,
      status: 'duplicate_ignored',
      errorCategory: 'EMAIL_WEBHOOK_DUPLICATE',
      companyId,
    };
  }

  // Legacy connection lease preserved cleanly for fencing compatibility
  const lease = await tryAcquireEmailMessageLease(companyId, gmailMsgId, {
    sender: inbound.sender,
    subject: inbound.subject,
  });
  if (!lease.acquired) {
    await releaseProcessingInboundEmailOnPreSendFailure(companyId, gmailMsgId).catch(() => {});
    logEmailAutomationEvent({
      gmailMessageId: gmailMsgId,
      sender: inbound.sender,
      subject: inbound.subject,
      processingStatus: 'duplicate_ignored',
      skippedReason: `Atomic lease acquisition rejected: ${lease.reason}`,
    });
    return {
      success: true,
      status: 'duplicate_ignored',
      errorCategory: 'EMAIL_WEBHOOK_DUPLICATE',
      companyId,
    };
  }

  let quotaReserved = false;
  let quotaSettled = false;
  let outboundReplyAlreadyDispatched = false;
  let classificationType: EmailClassificationType | undefined;

  try {

  // -------------------------------------------------------------------------
  // 4.1. OWN OUTBOUND / CONNECTED MAILBOX MESSAGE CHECK
  // Distinguish own sent messages delivered via history/sync/webhook from customer inbound
  // -------------------------------------------------------------------------
  const connectionMeta = (connection.metadata as Record<string, unknown>) || {};
  const cleanSender = extractEmailAddress(inbound.sender);
  const knownOwnEmails = [
    extractEmailAddress(connection.displayName),
    extractEmailAddress(connectionMeta.googleEmail as string),
    extractEmailAddress(connectionMeta.userEmail as string),
    extractEmailAddress(connectionMeta.email as string),
    extractEmailAddress(connectionMeta.inboundEmail as string),
    extractEmailAddress(connectionMeta.forwardingAddress as string),
  ].filter(Boolean);

  if (cleanSender && knownOwnEmails.includes(cleanSender)) {
    await markProcessedInboundEmailStatus(companyId, gmailMsgId, 'no_reply_needed').catch(() => {});
    await recordEmailMessageStatusInConnection(companyId, gmailMsgId, 'skipped_irrelevant', {
      sender: inbound.sender,
      reason: 'Own outbound message',
    }).catch(() => {});

    // If an existing lead/thread exists and the message isn't stored yet, record it as an agent message
    if (leadByThread) {
      try {
        const existingLead = leadByThread as { id: string; companyId: string };
        const alreadyRecorded = await prisma.chatMessage.findFirst({
          where: {
            leadId: existingLead.id,
            OR: [
              { extractedDataSnapshot: { path: ['gmailMessageId'], equals: gmailMsgId } },
              { extractedDataSnapshot: { path: ['emailMessageId'], equals: rawMsgId } },
            ],
          },
        });

        if (!alreadyRecorded && inbound.text.trim()) {
          await prisma.chatMessage.create({
            data: {
              leadId: existingLead.id,
              sender: MessageSender.agent,
              text: inbound.text.trim(),
              extractedDataSnapshot: {
                gmailMessageId: gmailMsgId,
                emailMessageId: rawMsgId,
                gmailThreadId: gmailThreadId || null,
                subject: inbound.subject,
                recordedAt: new Date().toISOString(),
                source: 'connected_account_outbound',
              },
            },
          });
        }
      } catch {
        // Non-critical recording failure fallback
      }
    }

    logEmailAutomationEvent({
      gmailMessageId: gmailMsgId,
      threadId: gmailThreadId,
      sender: inbound.sender,
      subject: inbound.subject,
      processingStatus: 'skipped_irrelevant',
      skippedReason: 'Message was sent by connected account (own outbound message)',
    });
    logEmailBatchStatus({
      message: gmailMsgId,
      thread: gmailThreadId,
      classification: 'OWN_OUTBOUND',
      quota: 'skipped',
      ai: 'skipped',
      send: 'skipped',
      final: 'SKIPPED',
    });
    return {
      success: true,
      status: 'skipped_irrelevant',
      errorMessage: 'Inbound message from connected account ignored (own message)',
      companyId,
    };
  }

  // -------------------------------------------------------------------------
  // 4.5. THREAD & COMPANY CONTEXT RESOLUTION
  // -------------------------------------------------------------------------
  const company = await prisma.company.findUnique({
    where: { id: companyId },
    include: {
      businessHours: true,
      communicationSettings: true,
    },
  });

  const addressParts = [company?.address, company?.city, company?.state, company?.country].filter(Boolean);
  const formattedAddress = addressParts.length > 0 ? addressParts.join(', ') : undefined;
  const companyContext: CompanyContext = {
    companyId,
    name: company?.name || 'our company',
    industry: company?.industry || 'business and professional services',
    teamSize: company?.teamSize || undefined,
    website: company?.website || undefined,
    phone: company?.phone || undefined,
    address: formattedAddress,
    city: company?.city || undefined,
    state: company?.state || undefined,
    country: company?.country || undefined,
    timezone: company?.timezone || company?.businessHours?.timezone || undefined,
    businessHours:
      formatBusinessHoursSummary(
        (company?.businessHours?.schedule as unknown as WeeklyBusinessHours) || null,
        company?.businessHours?.timezone || company?.timezone
      ) || undefined,
    tone: company?.communicationSettings?.tone || undefined,
    signature: company?.communicationSettings?.signature || undefined,
    signatureEnabled: company?.communicationSettings?.signatureEnabled ?? false,
    services: Array.isArray(connectionMeta.services) ? (connectionMeta.services as string[]) : undefined,
    description:
      (typeof connectionMeta.description === 'string' && connectionMeta.description.trim()
        ? connectionMeta.description.trim()
        : undefined) ||
      company?.communicationSettings?.customGuidelines?.trim() ||
      undefined,
    pricingPolicy: typeof connectionMeta.pricingPolicy === 'string' ? connectionMeta.pricingPolicy : undefined,
  };

  let isSameThread = Boolean(leadByThread);
  if (!isSameThread && gmailThreadId) {
    const threadCount = await prisma.chatMessage.count({
      where: {
        extractedDataSnapshot: { path: ['gmailThreadId'], equals: gmailThreadId },
      },
    });
    if (threadCount > 0) isSameThread = true;
  }
  if (!isSameThread && (inbound.inReplyTo || inbound.references)) {
    const candidateIds = [inbound.inReplyTo, inbound.references].filter(Boolean) as string[];
    const count = await prisma.chatMessage.count({
      where: {
        OR: candidateIds.map((id) => ({
          extractedDataSnapshot: { path: ['emailMessageId'], equals: id },
        })),
      },
    });
    if (count > 0) isSameThread = true;
  }

  let threadContext: ThreadContext | undefined;
  if (isSameThread) {
    const priorChat = await prisma.chatMessage.findMany({
      where: gmailThreadId
        ? {
            lead: { companyId },
            extractedDataSnapshot: { path: ['gmailThreadId'], equals: gmailThreadId },
          }
        : {
            leadId: (leadByThread as { id: string }).id,
          },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });

    if (priorChat.length > 0) {
      let previousIntent: EmailIntent | undefined;
      let conversationTopic: string | undefined;
      let knownRequirements: Record<string, unknown> | undefined;

      for (const msg of priorChat) {
        const snapshot = (msg.extractedDataSnapshot as Record<string, unknown>) || {};
        if (!previousIntent && typeof snapshot.intent === 'string') {
          previousIntent = snapshot.intent as EmailIntent;
        }
        if (!conversationTopic) {
          if (typeof snapshot.conversationTopic === 'string' && snapshot.conversationTopic.trim().length > 0) {
            conversationTopic = snapshot.conversationTopic.trim();
          } else if (typeof snapshot.projectType === 'string' && snapshot.projectType.trim().length > 0) {
            conversationTopic = snapshot.projectType.trim();
          }
        }
        if (!knownRequirements) {
          if (snapshot.requirements && typeof snapshot.requirements === 'object') {
            knownRequirements = snapshot.requirements as Record<string, unknown>;
          } else if (snapshot.budget || snapshot.timeline || snapshot.projectType || snapshot.businessType || (Array.isArray(snapshot.features) && snapshot.features.length > 0)) {
            knownRequirements = snapshot;
          }
        }
      }

      threadContext = {
        hasActiveConversation: true,
        isSameThread: true,
        priorMessages: priorChat.map((m) => ({
          sender: m.sender,
          text: m.text,
          createdAt: m.createdAt,
        })),
        isExistingCustomer: true,
        companyContext,
        previousIntent,
        conversationTopic,
        knownRequirements,
      };
    }
  } else {
    // New thread: Check if the sender is an existing lead in the database (DB errors propagate)
    const existingCustomerLead = await prisma.lead.findFirst({
      where: {
        companyId,
        OR: [
          { email: inbound.sender },
          { email: cleanSender },
        ],
      },
    });

    threadContext = {
      hasActiveConversation: false,
      isSameThread: false,
      isExistingCustomer: Boolean(existingCustomerLead),
      companyContext,
    };
  }

  // -------------------------------------------------------------------------
  // 5. ADVERTISEMENT-ONLY CLASSIFICATION & AD SKIPPING
  // -------------------------------------------------------------------------
  const classificationResult = await classifyInboundEmail(inbound, { threadContext, companyContext });
  classificationType = classificationResult.classification;
  const classificationCategory = classificationResult.category;
  const adCheck = shouldSkipAsAdvertisement(inbound, classificationResult);
  const suppressedSenderOrHeaders = isAutoReplySuppressedSenderOrHeaders(inbound);
  const needsAutoReply =
    !adCheck.skip &&
    classificationResult.requiresReply !== false &&
    !suppressedSenderOrHeaders;

  logEmailAutomationEvent({
    gmailMessageId: gmailMsgId,
    threadId: gmailThreadId,
    sender: inbound.sender,
    subject: inbound.subject,
    classification: classificationType,
    intent: classificationResult.intent,
    confidence: classificationResult.confidence,
    reason: classificationResult.reason,
    skippedReason: adCheck.skip ? adCheck.reason || classificationResult.reason : undefined,
    processingStatus: adCheck.skip ? 'skipped_ad' : needsAutoReply ? 'inquiry_detected' : 'processed_no_reply',
    aiCalled: !classificationResult.deterministic,
    quotaReserved: false,
    replySent: false,
  });

  // -------------------------------------------------------------------------
  // 6. ADVERTISEMENT-ONLY SKIPPING (ONLY genuine promo/ad blasts go to Skipped)
  // -------------------------------------------------------------------------
  if (adCheck.skip) {
    fsm.transitionTo('SKIPPED', adCheck.reason || classificationResult.reason || 'Confirmed genuine advertisement');
    await markProcessedInboundEmailStatus(companyId, gmailMsgId, 'skipped_ad').catch(() => {});

    const receivedDate =
      receivedEpochMs && receivedEpochMs > 1_000_000_000_000
        ? new Date(receivedEpochMs)
        : new Date();
    const skippedItem: SkippedMessageItem = {
      id: gmailMsgId,
      messageId: gmailMsgId,
      threadId: gmailThreadId,
      sender: inbound.sender,
      senderName: inbound.senderName || cleanSender || inbound.sender,
      recipient: inbound.recipient,
      subject: inbound.subject || '(No Subject)',
      snippet: inbound.text.trim().slice(0, 180),
      text: inbound.text.trim(),
      receivedAt: receivedDate.toISOString(),
      classification: classificationType,
      skipReason: classificationResult.reason || 'Genuine promotional advertisement detected',
      confidence: classificationResult.confidence,
      status: 'skipped',
      headers: inbound.rawHeaders,
    };

    try {
      await prisma.skippedEmailMessage.upsert({
        where: {
          companyId_providerMessageId: {
            companyId,
            providerMessageId: gmailMsgId,
          },
        },
        create: {
          id: `skip_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          companyId,
          providerMessageId: gmailMsgId,
          threadId: gmailThreadId || null,
          fromEmail: inbound.sender,
          fromName: inbound.senderName || null,
          recipient: inbound.recipient || null,
          subject: inbound.subject || '(No Subject)',
          snippet: inbound.text.trim().slice(0, 180),
          text: inbound.text.trim(),
          classification: classificationType,
          skipReason: skippedItem.skipReason,
          confidence: classificationResult.confidence,
          status: 'skipped',
          allowlisted: false,
          metadata: {
            intent: classificationResult.intent,
            classifiedAt: new Date().toISOString(),
          } as unknown as Prisma.InputJsonValue,
          receivedAt: receivedDate,
        },
        update: {
          classification: classificationType,
          skipReason: skippedItem.skipReason,
          status: 'skipped',
        },
      });
    } catch (skipDbErr) {
      console.warn('[Email Automation] SkippedEmailMessage DB upsert warning:', (skipDbErr as Error).message);
    }

    // Persist classification and skipped ad item in connection metadata
    try {
      const latestConn = await prisma.automationConnection.findUnique({ where: { id: connection.id } });
      const currentMeta = ((latestConn?.metadata || connection.metadata) as Record<string, unknown>) || {};
      const processedEmailIds = (currentMeta.processedEmailIds as Record<string, unknown>) || {};
      processedEmailIds[gmailMsgId] = {
        status: 'skipped_irrelevant',
        classification: classificationType,
        intent: classificationResult.intent,
        confidence: classificationResult.confidence,
        reason: classificationResult.reason,
        classifiedAt: new Date().toISOString(),
        replySent: false,
      };
      const existingSkipped = Array.isArray(currentMeta.skippedMessages)
        ? (currentMeta.skippedMessages as SkippedMessageItem[])
        : [];
      const mergedSkipped = [
        skippedItem,
        ...existingSkipped.filter((m) => m.messageId !== gmailMsgId && m.id !== gmailMsgId),
      ].slice(0, 200);

      await prisma.automationConnection.update({
        where: { id: connection.id },
        data: {
          metadata: {
            ...currentMeta,
            processedEmailIds,
            skippedMessages: mergedSkipped,
          } as unknown as Prisma.InputJsonValue,
        },
      });
    } catch {
      // Non-critical metadata update
    }

    // Mark as read in Gmail so Sync does not repeatedly process it, and DO NOT reply
    if (defaultProvider?.markAsRead && gmailMsgId) {
      await defaultProvider.markAsRead(gmailMsgId).catch(() => {});
    }

    logEmailAutomationEvent({
      gmailMessageId: gmailMsgId,
      threadId: gmailThreadId,
      sender: inbound.sender,
      subject: inbound.subject,
      classification: classificationType,
      intent: classificationResult.intent,
      confidence: classificationResult.confidence,
      reason: classificationResult.reason,
      skippedReason: classificationResult.reason,
      processingStatus: 'skipped_irrelevant',
      aiCalled: !classificationResult.deterministic,
      quotaReserved: false,
      replySent: false,
    });

    logEmailBatchStatus({
      message: gmailMsgId,
      thread: gmailThreadId,
      classification: classificationType,
      quota: 'skipped',
      ai: classificationResult.deterministic ? 'skipped' : 'success',
      send: 'skipped',
      final: 'SKIPPED',
    });

    return {
      success: true,
      status: 'skipped_irrelevant',
      classification: classificationType,
      category: classificationCategory,
      intent: classificationResult.intent,
      classificationDetails: classificationResult,
      errorMessage: classificationResult.reason,
      companyId,
      leadId: (leadByThread as { id?: string })?.id,
    };
  }

  // -------------------------------------------------------------------------
  // 7. TENANT-SAFE LEAD MATCHING & THREAD CONTINUITY
  // -------------------------------------------------------------------------
  let lead = (leadByThread as { id: string; companyId: string; email: string; clientName?: string } | null) || null;

  const cleanSenderEmail = (() => {
    const match = inbound.sender.match(/<([^>]+)>/);
    return (match && match[1] ? match[1] : inbound.sender).trim().toLowerCase();
  })();

  if (!lead) {
    lead = await prisma.lead.findFirst({
      where: {
        companyId,
        OR: [
          { email: inbound.sender },
          { email: cleanSenderEmail },
        ],
      },
      orderBy: { lastActive: 'desc' },
    });
  }

  // Only create a new Lead if none exists for this thread/sender
  if (!lead) {
    const clientName = inbound.senderName || cleanSenderEmail.split('@')[0] || 'Email Client';
    lead = await createLead({
      companyId,
      clientName,
      companyName: 'Client Project Co',
      email: cleanSenderEmail,
      phone: '',
      channel: ChannelSource.email,
      status: LeadStatus.new,
      qualificationScore: 0,
    });
  } else {
    // Check if new thread has a specific client name
    const explicitSignoffMatch = inbound.text.match(/(?:thanks|regards|sincerely|cheers|best|warm\s+regards),?\s*\n+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/i);
    const newNameCandidate = (inbound.senderName && !inbound.senderName.includes('@') && inbound.senderName.trim().length > 1)
      ? inbound.senderName.trim()
      : (explicitSignoffMatch && explicitSignoffMatch[1] ? explicitSignoffMatch[1].trim() : undefined);

    const updateData: Record<string, unknown> = { lastActive: new Date() };
    if (!isSameThread && newNameCandidate && newNameCandidate !== lead.clientName) {
      updateData.clientName = newNameCandidate;
      lead.clientName = newNameCandidate;
    }

    // Update lastActive timestamp on existing Lead
    await prisma.lead.update({
      where: { id: lead.id },
      data: updateData,
    });
  }

  // -------------------------------------------------------------------------
  // 7.1 NO-REPLY PROCESSED PATH (Transactional/Automated/Newsletter without questions or suppressed headers)
  // Never put in SkippedEmailMessage; record in Conversations as "No reply needed".
  // -------------------------------------------------------------------------
  if (!needsAutoReply) {
    const receivedAtIso =
      receivedEpochMs && receivedEpochMs > 1_000_000_000_000
        ? new Date(receivedEpochMs).toISOString()
        : new Date().toISOString();

    const existingNoReplyMsg = await prisma.chatMessage.findFirst({
      where: {
        leadId: lead.id,
        sender: MessageSender.client,
        OR: [
          { extractedDataSnapshot: { path: ['gmailMessageId'], equals: gmailMsgId } },
          { extractedDataSnapshot: { path: ['emailMessageId'], equals: rawMsgId } },
        ],
      },
      select: { id: true },
    });

    if (!existingNoReplyMsg) {
      await createChatMessage(
        {
          leadId: lead.id,
          sender: MessageSender.client,
          text: inbound.text.trim() || inbound.subject || '(No Content)',
          extractedDataSnapshot: {
            channel: 'email',
            gmailMessageId: gmailMsgId,
            emailMessageId: rawMsgId,
            gmailThreadId: gmailThreadId || null,
            subject: inbound.subject,
            sender: inbound.sender,
            senderEmail: cleanSenderEmail,
            senderName: inbound.senderName || lead.clientName || null,
            recipient: inbound.recipient || '',
            receivedAt: receivedAtIso,
            classification: classificationType,
            intent: classificationResult.intent,
            status: 'processed_no_reply',
            reason: classificationResult.reason,
          } as unknown as Prisma.InputJsonValue,
        },
        companyId
      );
    }

    await markProcessedInboundEmailStatus(companyId, gmailMsgId, 'no_reply_needed').catch(() => {});

    try {
      const latestConn = await prisma.automationConnection.findUnique({ where: { id: connection.id } });
      const currentMeta = ((latestConn?.metadata || connection.metadata) as Record<string, unknown>) || {};
      const processedEmailIds = (currentMeta.processedEmailIds as Record<string, unknown>) || {};
      processedEmailIds[gmailMsgId] = {
        status: 'processed_no_reply',
        classification: classificationType,
        intent: classificationResult.intent,
        processedAt: new Date().toISOString(),
        replySent: false,
      };
      await prisma.automationConnection.update({
        where: { id: connection.id },
        data: {
          metadata: { ...currentMeta, processedEmailIds } as unknown as Prisma.InputJsonValue,
        },
      });
    } catch {
      // Non-critical metadata update
    }

    if (defaultProvider?.markAsRead && gmailMsgId) {
      await defaultProvider.markAsRead(gmailMsgId).catch(() => {});
    }

    logEmailAutomationEvent({
      gmailMessageId: gmailMsgId,
      threadId: gmailThreadId,
      sender: inbound.sender,
      subject: inbound.subject,
      classification: classificationType,
      intent: classificationResult.intent,
      processingStatus: 'processed_no_reply',
      aiCalled: false,
      quotaReserved: false,
      replySent: false,
    });

    return {
      success: true,
      status: 'processed',
      classification: classificationType,
      category: classificationCategory,
      intent: classificationResult.intent,
      classificationDetails: classificationResult,
      leadId: lead.id,
      companyId,
      replySent: false,
    };
  }

  // -------------------------------------------------------------------------
  // 7.5 SERVER-SIDE QUOTA ENFORCEMENT & ATOMIC RESERVATION
  // -------------------------------------------------------------------------
  // Check quota before starting Gemini generation.
  // Never call Gemini when the company has zero available credits or is quota-locked.
  const quotaReservation = await reserveEmailQuota(companyId, gmailMsgId);
  if (!quotaReservation.success) {
    // Quota exhausted or admin disabled: release lease cleanly and do NOT retry repeatedly.
    await releaseEmailMessageLease(companyId, gmailMsgId, lease.leaseToken).catch(() => {});
    await releaseProcessingInboundEmailOnPreSendFailure(companyId, gmailMsgId).catch(() => {});

    // If provider supports markAsRead, mark as read so Sync Inbox does not repeatedly loop
    if (defaultProvider?.markAsRead && gmailMsgId) {
      await defaultProvider.markAsRead(gmailMsgId).catch(() => {});
    }

    logEmailAutomationEvent({
      gmailMessageId: gmailMsgId,
      threadId: gmailThreadId,
      sender: inbound.sender,
      subject: inbound.subject,
      classification: classificationType,
      confidence: classificationResult.confidence,
      reason: classificationResult.reason,
      processingStatus: quotaReservation.status.toLowerCase(),
      skippedReason: quotaReservation.reason || 'Quota limit reached',
      aiCalled: false,
      quotaReserved: false,
      replySent: false,
    });

    logEmailBatchStatus({
      message: gmailMsgId,
      thread: gmailThreadId,
      classification: classificationType,
      quota: 'skipped',
      ai: 'skipped',
      send: 'skipped',
      final: 'QUOTA_LOCKED',
    });

    return {
      success: false,
      status: quotaReservation.status === 'QUOTA_LOCKED' ? 'quota_locked' : 'automation_disabled',
      errorCategory: quotaReservation.status === 'QUOTA_LOCKED' ? 'QUOTA_EXCEEDED' : 'EMAIL_AUTOMATION_DISABLED',
      errorMessage: quotaReservation.reason || 'Email automation is quota locked.',
      leadId: lead.id,
      companyId,
      classification: classificationType,
      category: classificationCategory,
      intent: classificationResult.intent,
      classificationDetails: classificationResult,
    };
  }

  // -------------------------------------------------------------------------
  // 8. SIMPLE DETERMINISTIC COMPANY DATASET REPLY GENERATION (AI_APPROVAL_ENABLED FLAG CHECK)
  // -------------------------------------------------------------------------
  quotaReserved = true;
  const aiApprovalEnabled = process.env.AI_APPROVAL_ENABLED === 'true';
  if (aiApprovalEnabled) {
    console.log(`[Email Automation] AI_APPROVAL_ENABLED=true noted for company ${companyId}; using company-dataset active pipeline.`);
  }

  const connectionMetadata = (connection.metadata as Record<string, unknown>) || {};
  const companySenderAddress =
    (typeof connectionMetadata.supportEmail === 'string' && connectionMetadata.supportEmail.trim()
      ? connectionMetadata.supportEmail.trim()
      : undefined) ||
    connection.displayName ||
    (connectionMetadata.googleEmail as string) ||
    (connectionMetadata.inboundEmail as string) ||
    undefined;

  let replyText = '';
  let requiresReply = true;
  let templateType = 'COMPANY_DATASET_MATCHED';
  let matchedKnowledgeIds: string[] = [];
  let usedAiPolish = false;
  let escalationRequired = false;

  if (inboundMetadata.simulateAiError) {
    throw new Error('Simulated response generation error (429)');
  }

  if (fsm.currentState === 'RECEIVED') {
    fsm.transitionTo('UNDERSTANDING', 'Customer inquiry verified; analyzing questions');
  }

  const priorityIntentInfo = PriorityIntentResolver.resolveIntent({
    messageText: inbound.text,
    subject: inbound.subject,
    previousThreadIntent: threadContext?.previousIntent,
    classifiedIntent: classificationResult.intent,
    isSameThread: Boolean(isSameThread),
  });

  fsm.transitionTo('INTENT_RESOLVED', `Resolved intent: ${priorityIntentInfo.resolvedIntent}`);
  fsm.transitionTo('KNOWLEDGE_RETRIEVAL', 'Searching company dataset');
  fsm.transitionTo('ANSWERABILITY_CHECK', 'Matching saved company facts');
  fsm.transitionTo('RESPONSE_GENERATION', 'Applying company reply template');
  fsm.transitionTo('RESPONSE_VALIDATION', 'Validating grounded response');

  const simpleResult = await generateSimpleCompanyEmailReply({
    companyId,
    companyContext,
    subject: inbound.subject,
    messageText: inbound.text,
    senderEmail: inbound.sender,
    senderName: inbound.senderName || lead.clientName,
    supportEmail: companySenderAddress,
    intent: priorityIntentInfo.resolvedIntent,
    isSameThread: Boolean(isSameThread),
    priorMessages: threadContext?.priorMessages,
  });

  replyText = simpleResult.reply;
  requiresReply = simpleResult.requiresReply;
  templateType = simpleResult.templateType;
  matchedKnowledgeIds = simpleResult.matchedKnowledgeIds;
  usedAiPolish = simpleResult.usedAiWordingPolish;
  escalationRequired = Boolean(simpleResult.escalationRequired);

  if (escalationRequired) {
    const existingNotes = (lead as { notes?: string | null }).notes || '';
    if (!existingNotes.includes('[Human support requested]')) {
      const updatedNotes = existingNotes
        ? `${existingNotes}\n[Human support requested - ${new Date().toISOString()}]`
        : `[Human support requested - ${new Date().toISOString()}]`;
      await prisma.lead
        .update({
          where: { id: lead.id },
          data: { notes: updatedNotes },
        })
        .catch(() => {});
    }
  }

  console.log('[REAL_GMAIL_INBOUND_TRACE]', {
    MESSAGE_ID: gmailMsgId || inbound.messageId,
    THREAD_ID: gmailThreadId,
    IS_SAME_THREAD: Boolean(isSameThread),
    FROM: inbound.sender,
    TO: inbound.recipient,
    SUBJECT: inbound.subject,
    CLASSIFICATION: classificationType,
    INTENT: priorityIntentInfo.resolvedIntent,
    COMPANY_ID: companyId,
    COMPANY_NAME: companyContext.name,
    TEMPLATE_TYPE: templateType,
    ESCALATION_REQUIRED: escalationRequired,
    MATCHED_KNOWLEDGE_COUNT: matchedKnowledgeIds.length,
    AI_POLISH_USED: usedAiPolish,
    FINAL_RESPONSE_PREVIEW: (replyText || '').substring(0, 140),
  });

    // Store incoming customer email message ONCE in Neon PostgreSQL (deduplicated by gmailMessageId)
    const receivedAtIso =
      receivedEpochMs && receivedEpochMs > 1_000_000_000_000
        ? new Date(receivedEpochMs).toISOString()
        : new Date().toISOString();

    const existingClientMsg = await prisma.chatMessage.findFirst({
      where: {
        leadId: lead.id,
        sender: MessageSender.client,
        OR: [
          { extractedDataSnapshot: { path: ['gmailMessageId'], equals: gmailMsgId } },
          { extractedDataSnapshot: { path: ['emailMessageId'], equals: rawMsgId } },
        ],
      },
      select: { id: true, extractedDataSnapshot: true },
    });

    const incomingSnapshot: Record<string, unknown> = {
      channel: 'email',
      gmailMessageId: gmailMsgId,
      emailMessageId: rawMsgId,
      gmailThreadId: gmailThreadId || null,
      subject: inbound.subject,
      sender: inbound.sender,
      senderEmail: cleanSenderEmail,
      senderName: inbound.senderName || lead.clientName || null,
      recipient: inbound.recipient || companySenderAddress || '',
      receivedAt: receivedAtIso,
      classification: classificationType,
      intent: priorityIntentInfo?.resolvedIntent || classificationResult.intent,
      templateType,
      topics: simpleResult.topics,
      matchedKnowledgeIds,
      usedAiWordingPolish: usedAiPolish,
      polishFallbackReason: simpleResult.polishFallbackReason || null,
      questionBreakdown: simpleResult.questionBreakdown || null,
      diagnosticAlerts: simpleResult.diagnosticAlerts || null,
      humanEscalationRequested: escalationRequired,
      status: 'received',
    };

    let clientChatMsgId = existingClientMsg?.id ?? null;
    let clientChatSnapshot =
      (existingClientMsg?.extractedDataSnapshot as Record<string, unknown> | null) || incomingSnapshot;

    if (!existingClientMsg) {
      const createdClientMsg = await createChatMessage(
        {
          leadId: lead.id,
          sender: MessageSender.client,
          text: inbound.text.trim(),
          extractedDataSnapshot: incomingSnapshot as unknown as Prisma.InputJsonValue,
        },
        companyId
      );
      clientChatMsgId = createdClientMsg.id;
      clientChatSnapshot = incomingSnapshot;
    }

    // -------------------------------------------------------------------------
    // 9. DYNAMIC PROVIDER RESOLUTION
    // -------------------------------------------------------------------------
    let activeProvider = customProvider;
    if (!activeProvider) {
      try {
        activeProvider = await getEmailProviderForCompany(companyId);
      } catch {
        activeProvider = defaultProvider;
      }
    }

    // -------------------------------------------------------------------------
    // 10. COURTESY CLOSING GUARD (No reply needed on closing thanks)
    // -------------------------------------------------------------------------
    if (!requiresReply || !replyText || replyText.trim() === '') {
      await releaseEmailQuota(companyId, gmailMsgId, 'NO_RESPONSE_NEEDED');
      quotaSettled = true;
      await markProcessedInboundEmailStatus(companyId, gmailMsgId, 'no_reply_needed').catch(() => {});
      if (clientChatMsgId) {
        await prisma.chatMessage
          .update({
            where: { id: clientChatMsgId },
            data: {
              extractedDataSnapshot: {
                ...clientChatSnapshot,
                status: 'processed_no_reply',
              } as unknown as Prisma.InputJsonValue,
            },
          })
          .catch(() => {});
      }
      if (activeProvider.markAsRead && gmailMsgId) {
        await activeProvider.markAsRead(gmailMsgId).catch(() => {});
      }
      try {
        const latestConn = await prisma.automationConnection.findUnique({ where: { id: connection.id } });
        const currentMeta = ((latestConn?.metadata || connection.metadata) as Record<string, unknown>) || {};
        const processedEmailIds = (currentMeta.processedEmailIds as Record<string, unknown>) || {};
        processedEmailIds[gmailMsgId] = {
          status: 'processed_no_reply',
          classification: classificationType,
          intent: classificationResult.intent,
          processedAt: new Date().toISOString(),
          replySent: false,
        };
        await prisma.automationConnection.update({
          where: { id: connection.id },
          data: {
            metadata: { ...currentMeta, processedEmailIds } as unknown as Prisma.InputJsonValue,
          },
        });
      } catch {}
      return {
        success: true,
        status: 'processed',
        classification: classificationType,
        category: classificationCategory,
        intent: classificationResult.intent,
        classificationDetails: classificationResult,
        leadId: lead.id,
        companyId,
        replySent: false,
      };
    }

    // -------------------------------------------------------------------------
    // 11. SENDING PERMISSIONS, OUTBOUND PAUSE & SEND-TIME GATE RE-CHECK
    // -------------------------------------------------------------------------
    const companyPermissionConfig = await getCompanyPermissionConfig(companyId);
    const sendTimeReadiness = !isReprocessingManual
      ? await evaluateCompanyAutomationReadiness(companyId)
      : null;
    const isBlockedBySendTimeGate =
      Boolean(companyPermissionConfig?.outboundPaused) ||
      Boolean(sendTimeReadiness && !isCompanyInboundAutomationAllowed(sendTimeReadiness));

    if (isBlockedBySendTimeGate) {
      const pauseReason = companyPermissionConfig?.outboundPaused || sendTimeReadiness?.outboundPaused
        ? 'outbound_paused'
        : 'automation_disabled';
      await releaseEmailQuota(companyId, gmailMsgId, pauseReason.toUpperCase());
      quotaSettled = true;
      if (clientChatMsgId) {
        await prisma.chatMessage
          .update({
            where: { id: clientChatMsgId },
            data: {
              extractedDataSnapshot: {
                ...clientChatSnapshot,
                status: pauseReason,
              } as unknown as Prisma.InputJsonValue,
            },
          })
          .catch(() => {});
      }
      await releaseEmailMessageLease(companyId, gmailMsgId, lease.leaseToken).catch(() => {});
      await markProcessedInboundEmailStatus(
        companyId,
        gmailMsgId,
        pauseReason === 'outbound_paused' ? 'outbound_paused' : 'no_reply_needed'
      ).catch(() => {});

      logEmailAutomationEvent({
        gmailMessageId: gmailMsgId,
        threadId: gmailThreadId,
        sender: inbound.sender,
        subject: inbound.subject,
        classification: classificationType,
        intent: classificationResult.intent,
        processingStatus: pauseReason,
        skippedReason: sendTimeReadiness?.statusReason || 'Company outbound sending is paused or gate disabled',
        aiCalled: usedAiPolish,
        quotaReserved: false,
        replySent: false,
      });

      return {
        success: false,
        status: 'automation_disabled',
        errorCategory: 'EMAIL_AUTOMATION_DISABLED',
        errorMessage: sendTimeReadiness?.statusReason || 'Outbound email sending is paused.',
        classification: classificationType,
        category: classificationCategory,
        intent: classificationResult.intent,
        classificationDetails: classificationResult,
        leadId: lead.id,
        companyId,
        replySent: false,
        holdingResponseSent: false,
      };
    }

    // Guard 1: Safety check — never auto-reply to confirmed ads or suppressed headers
    if (adCheck.skip || suppressedSenderOrHeaders) {
      await releaseEmailQuota(companyId, gmailMsgId, 'NOT_REPLY_ELIGIBLE');
      quotaSettled = true;
      await releaseEmailMessageLease(companyId, gmailMsgId, lease.leaseToken).catch(() => {});
      await markProcessedInboundEmailStatus(companyId, gmailMsgId, adCheck.skip ? 'skipped_ad' : 'no_reply_needed').catch(() => {});
      return {
        success: false,
        status: 'skipped_irrelevant',
        classification: classificationType,
        category: classificationCategory,
        intent: classificationResult.intent,
        classificationDetails: classificationResult,
        errorMessage: 'Blocked by safety guard: Not eligible for auto-reply.',
      };
    }

    // Guard 2: Second guard verifying outbound reply wasn't already sent for this thread/message
    const alreadyRepliedGuard = await hasOutboundReplyAlreadyBeenSent(
      gmailMsgId,
      rawMsgId,
      companyId,
      activeProvider,
      gmailThreadId
    );
    if (alreadyRepliedGuard) {
      await releaseEmailQuota(companyId, gmailMsgId, 'ALREADY_REPLIED');
      quotaSettled = true;
      await markProcessedInboundEmailStatus(companyId, gmailMsgId, 'replied').catch(() => {});
      return {
        success: true,
        status: 'duplicate_ignored',
        errorCategory: 'EMAIL_WEBHOOK_DUPLICATE',
      };
    }

    // Guard 3: Lease fencing check
    if (lease.leaseToken) {
      const isLeaseStillHeld = await verifyEmailMessageLease(companyId, gmailMsgId, lease.leaseToken);
      if (!isLeaseStillHeld) {
        await releaseEmailQuota(companyId, gmailMsgId, 'LEASE_LOST_BEFORE_SEND');
        quotaSettled = true;
        await releaseProcessingInboundEmailOnPreSendFailure(companyId, gmailMsgId).catch(() => {});
        return {
          success: false,
          status: 'duplicate_ignored',
          errorCategory: 'EMAIL_WEBHOOK_DUPLICATE',
          errorMessage: 'Lease expired or claimed by another worker before send',
        };
      }
    }

    // -------------------------------------------------------------------------
    // 12. DIRECT GMAIL SEND WITH RECONCILIATION & FAILURE RECOVERY
    // -------------------------------------------------------------------------
    fsm.transitionTo('READY_TO_SEND', 'Company dataset template verified; ready to send directly');

    const replySubject = inbound.subject.toLowerCase().startsWith('re:')
      ? inbound.subject
      : `Re: ${inbound.subject}`;

    const referencesHeader = inbound.references
      ? `${inbound.references} ${inbound.messageId}`
      : inbound.messageId;

    const formattedHtml = generateEmailReplyHtml({
      leadName: lead && 'clientName' in lead ? (lead.clientName as string) : 'Valued Client',
      replyText,
    });

    let sendResult: { success: boolean; providerMessageId?: string; error?: string };
    try {
      sendResult = await activeProvider.sendMessage({
        to: inbound.sender,
        from: companySenderAddress,
        subject: replySubject,
        text: replyText,
        html: formattedHtml,
        inReplyTo: inbound.messageId,
        references: referencesHeader,
        metadata: {
          leadId: lead.id,
          companyId,
          incomingGmailMessageId: gmailMsgId,
          ...(gmailThreadId ? { gmailThreadId } : {}),
        },
      });
    } catch (sendErr) {
      console.warn('[Email Automation] sendMessage threw error/timeout; checking thread evidence:', (sendErr as Error).message);
      sendResult = {
        success: false,
        error: (sendErr as Error).message || 'SEND_EXCEPTION',
      };
    }

    if (!sendResult.success) {
      let verifiedOutboundSent = false;
      if (activeProvider?.hasOutboundReply && gmailThreadId) {
        try {
          verifiedOutboundSent = await activeProvider.hasOutboundReply(gmailThreadId, gmailMsgId);
        } catch (checkErr) {
          console.warn('[Email Automation] Failed checking outbound reply on thread:', checkErr);
        }
      }

      if (verifiedOutboundSent) {
        console.log(`[Email Automation] Reconciled uncertain send via Gmail thread evidence for ${gmailMsgId}`);
        sendResult = {
          success: true,
          providerMessageId: 'reconciled_from_thread',
        };
      }
    }

    if (!sendResult.success) {
      fsm.fail(sendResult.error || 'Failed to send outbound email reply');
      await releaseEmailQuota(companyId, gmailMsgId, sendResult.error || 'SEND_FAILED');
      quotaSettled = true;
      await releaseEmailMessageLease(companyId, gmailMsgId, lease.leaseToken);
      await releaseProcessingInboundEmailOnPreSendFailure(companyId, gmailMsgId).catch(() => {});
      if (clientChatMsgId) {
        await prisma.chatMessage
          .update({
            where: { id: clientChatMsgId },
            data: {
              extractedDataSnapshot: {
                ...clientChatSnapshot,
                status: 'send_failed',
              } as unknown as Prisma.InputJsonValue,
            },
          })
          .catch(() => {});
      }
      logEmailAutomationEvent({
        gmailMessageId: gmailMsgId,
        threadId: gmailThreadId,
        sender: inbound.sender,
        subject: inbound.subject,
        classification: classificationType,
        confidence: classificationResult.confidence,
        reason: classificationResult.reason,
        processingStatus: 'error',
        aiCalled: usedAiPolish,
        quotaReserved: true,
        replySent: false,
        error: sendResult.error || 'Failed to send outbound email reply',
      });
      logEmailBatchStatus({
        message: gmailMsgId,
        thread: gmailThreadId,
        classification: classificationType,
        quota: 'released',
        ai: usedAiPolish ? 'success' : 'skipped',
        send: 'failed',
        final: 'FAILED_TO_SEND',
      });
      return {
        success: false,
        status: 'error',
        errorCategory: 'EMAIL_SEND_FAILED',
        errorMessage: sendResult.error,
        leadId: lead.id,
        companyId,
        classification: classificationType,
        category: classificationCategory,
        intent: classificationResult.intent,
        classificationDetails: classificationResult,
        sendResult,
        replySent: false,
      };
    }

    // -------------------------------------------------------------------------
    // 13. POST-SEND SUCCESS: IMMEDIATELY MARK 'replied' (NEVER DELETE ROW AFTER SEND)
    // -------------------------------------------------------------------------
    outboundReplyAlreadyDispatched = true;
    await markProcessedInboundEmailStatus(companyId, gmailMsgId, 'replied');

    try {
      await commitEmailQuota(companyId, gmailMsgId, {
        leadId: lead.id,
        outboundMessageId: sendResult.providerMessageId,
      });
      quotaSettled = true;
    } catch (commitErr) {
      console.error('[Email Automation] Failed to commit quota credit:', commitErr);
    }

    await recordEmailMessageStatusInConnection(companyId, gmailMsgId, 'processed', { sender: inbound.sender });
    fsm.transitionTo('SENT', 'Outbound email reply delivered via provider.');

    if (activeProvider.markAsRead && gmailMsgId) {
      await activeProvider.markAsRead(gmailMsgId).catch(() => {});
    }

    // Save outgoing FillFlow reply in Neon PostgreSQL (deduplicated)
    let savedAgentMsg: { id: string; text: string; createdAt: Date; extractedDataSnapshot?: Record<string, unknown> } | undefined;
    try {
      const existingAgentMsg = await prisma.chatMessage.findFirst({
        where: {
          leadId: lead.id,
          sender: MessageSender.agent,
          extractedDataSnapshot: { path: ['inReplyToGmailMessageId'], equals: gmailMsgId },
        },
        select: { id: true, text: true, createdAt: true },
      });

      if (!existingAgentMsg) {
        const snapshotObj = {
          channel: 'email',
          provider: connection.provider || 'google',
          status: 'replied',
          replySent: true,
          sender: companySenderAddress || '',
          recipient: cleanSenderEmail || inbound.sender,
          gmailMessageId: gmailMsgId,
          inReplyToGmailMessageId: gmailMsgId,
          outboundMessageId: sendResult.providerMessageId || null,
          gmailThreadId: gmailThreadId || null,
          subject: replySubject,
          classification: classificationType,
          intent: priorityIntentInfo?.resolvedIntent || classificationResult.intent,
          templateType,
          matchedKnowledgeIds,
          humanEscalationRequested: escalationRequired,
          sentAt: new Date().toISOString(),
        };
        const created = await createChatMessage(
          {
            leadId: lead.id,
            sender: MessageSender.agent,
            text: replyText,
            extractedDataSnapshot: snapshotObj as unknown as Prisma.InputJsonValue,
          },
          companyId
        );
        savedAgentMsg = {
          id: created.id,
          text: created.text,
          createdAt: created.createdAt,
          extractedDataSnapshot: snapshotObj,
        };
      }
    } catch (msgSaveErr) {
      console.error('[Email Automation] Failed to store outgoing reply message:', msgSaveErr);
    }

    // Persist terminal 'replied' idempotency in AutomationConnection metadata
    try {
      const latestConn = await prisma.automationConnection.findUnique({ where: { id: connection.id } });
      const currentMeta = ((latestConn?.metadata || connection.metadata) as Record<string, unknown>) || {};
      const processedEmailIds = (currentMeta.processedEmailIds as Record<string, unknown>) || {};
      processedEmailIds[gmailMsgId] = {
        status: 'replied',
        classification: classificationType,
        intent: classificationResult.intent,
        confidence: classificationResult.confidence,
        reason: classificationResult.reason,
        processedAt: new Date().toISOString(),
        outboundMessageId: sendResult.providerMessageId,
        replySent: true,
      };
      await prisma.automationConnection.update({
        where: { id: connection.id },
        data: {
          metadata: { ...currentMeta, processedEmailIds } as unknown as Prisma.InputJsonValue,
        },
      });
    } catch (metaErr) {
      console.warn('[Email Automation] Non-critical metadata update failed:', metaErr);
    }

    logEmailAutomationEvent({
      gmailMessageId: gmailMsgId,
      threadId: gmailThreadId,
      sender: inbound.sender,
      subject: inbound.subject,
      classification: classificationType,
      intent: classificationResult.intent,
      confidence: classificationResult.confidence,
      reason: classificationResult.reason,
      processingStatus: 'processed',
      aiCalled: usedAiPolish,
      quotaReserved: true,
      replySent: true,
      holdingResponseSent: false,
      outboundMessageId: sendResult.providerMessageId,
    });

    logEmailBatchStatus({
      message: gmailMsgId,
      thread: gmailThreadId,
      classification: classificationType,
      quota: 'committed',
      ai: usedAiPolish ? 'success' : 'skipped',
      send: 'success',
      final: 'PROCESSED_AND_REPLIED',
    });

    const compatAiResult: ProcessDiscoveryMessageResult = {
      reply: replyText,
      extractedRequirements: {
        clientName: lead.clientName || '',
        companyName: companyContext.name,
        email: cleanSenderEmail,
        phone: '',
        projectType: priorityIntentInfo?.resolvedIntent || 'Email Inquiry',
        objective: inbound.subject || '',
        targetAudience: '',
        features: [],
        techStack: [],
        budget: '',
        timeline: '',
        integrations: [],
        securityRequirements: [],
        constraints: [],
        missingFields: [],
        qualificationScore: 0,
        readyForBrief: false,
      },
      leadId: lead.id,
      readyForBrief: false,
      briefCreated: false,
      conversationState: 'ANSWER_ONLY',
      requiresReply: true,
      agentMessageRecord: savedAgentMsg
        ? {
            id: savedAgentMsg.id,
            text: savedAgentMsg.text,
            options: [],
            createdAt: savedAgentMsg.createdAt,
            extractedDataSnapshot: savedAgentMsg.extractedDataSnapshot,
          }
        : {
            id: `reply-${gmailMsgId}`,
            text: replyText,
            options: [],
            createdAt: new Date(),
          },
    };

    return {
      success: true,
      status: 'processed',
      classification: classificationType,
      category: classificationCategory,
      intent: classificationResult.intent,
      classificationDetails: classificationResult,
      leadId: lead.id,
      companyId,
      briefCreated: false,
      readyForBrief: false,
      sendResult,
      aiResult: compatAiResult,
      replySent: Boolean(sendResult?.success),
      holdingResponseSent: false,
    };
} catch (procErr) {
  if (quotaReserved && !quotaSettled) {
    await releaseEmailQuota(companyId, gmailMsgId, `UNHANDLED_EXCEPTION: ${(procErr as Error).message}`).catch(() => {});
    quotaSettled = true;
  }
  await releaseEmailMessageLease(companyId, gmailMsgId, lease?.leaseToken).catch(() => {});
  if (!outboundReplyAlreadyDispatched) {
    await releaseProcessingInboundEmailOnPreSendFailure(companyId, gmailMsgId).catch(() => {});
  }
  if (procErr instanceof EmailReplyGenerationError && !procErr.retryable && !outboundReplyAlreadyDispatched) {
    const recorded = await recordNeedsOwnerAttentionInboundEmail({
      companyId,
      inbound,
      gmailMsgId,
      rawMsgId,
      gmailThreadId,
      receivedEpochMs,
      leadByThread:
        (leadByThread as { id: string; companyId: string; email: string; clientName?: string } | null) || null,
      reason: procErr.message,
    }).catch(() => null);
    logEmailBatchStatus({
      message: gmailMsgId,
      thread: gmailThreadId,
      classification: classificationType || 'UNKNOWN',
      quota: quotaReserved ? 'released' : 'skipped',
      ai: 'failed',
      send: 'skipped',
      final: 'NEEDS_OWNER_ATTENTION',
    });
    return {
      success: false,
      status: 'needs_owner_attention',
      errorCategory: 'AI_UNAVAILABLE',
      errorMessage: procErr.message,
      companyId,
      leadId: recorded?.leadId,
      replySent: false,
    };
  }
  logEmailBatchStatus({
    message: gmailMsgId,
    thread: gmailThreadId,
    classification: classificationType || 'UNKNOWN',
    quota: quotaReserved ? 'released' : 'skipped',
    ai: 'failed',
    send: outboundReplyAlreadyDispatched ? 'success' : 'failed',
    final: 'ERROR',
  });
  throw procErr;
}
}

/**
 * Generates clean, professional HTML formatted email content for prospective clients.
 */
export function generateEmailReplyHtml(params: {
  leadName: string;
  replyText: string;
  options?: string[];
  readyForBrief?: boolean;
}): string {
  const paragraphs = params.replyText
    .split(/\n\n+/)
    .map((p) => `<p style="margin: 0 0 16px 0; font-size: 15px; line-height: 1.6; color: #1e293b;">${escapeHtml(p.trim())}</p>`)
    .join('');

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Response</title>
</head>
<body style="margin: 0; padding: 24px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #ffffff; color: #1e293b;">
  <div style="max-width: 620px; margin: 0 auto; background: #ffffff;">
    <div style="padding-top: 4px; padding-bottom: 8px;">
      ${paragraphs}
    </div>
  </div>
</body>
</html>`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}


export async function getSkippedEmails(
  companyId: string,
  options: {
    page?: number;
    limit?: number;
    filter?: 'ALL' | 'NEWSLETTER' | 'SPAM' | 'IRRELEVANT' | 'NEEDS_REVIEW';
    search?: string;
  } = {}
): Promise<{
  items: SkippedMessageItem[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  counts: {
    all: number;
    newsletter: number;
    spam: number;
    irrelevant: number;
    needsReview: number;
  };
}> {
  const connection = await getAutomationConnection(companyId, 'email');
  if (!connection) {
    return {
      items: [],
      total: 0,
      page: 1,
      limit: options.limit || 20,
      totalPages: 0,
      counts: { all: 0, newsletter: 0, spam: 0, irrelevant: 0, needsReview: 0 },
    };
  }

  const meta = (connection.metadata as Record<string, unknown>) || {};
  const metaSkipped = Array.isArray(meta.skippedMessages)
    ? (meta.skippedMessages as SkippedMessageItem[])
    : [];

  let dbSkippedRows: Array<{
    id: string;
    providerMessageId: string;
    threadId: string | null;
    fromEmail: string;
    fromName: string | null;
    recipient: string | null;
    subject: string;
    snippet: string | null;
    text: string | null;
    classification: string;
    skipReason: string;
    confidence: number | null;
    status: string;
    allowlisted: boolean;
    receivedAt: Date;
  }> = [];

  try {
    dbSkippedRows = await prisma.skippedEmailMessage.findMany({
      where: { companyId },
      orderBy: { receivedAt: 'desc' },
      take: 250,
    });
  } catch {
    dbSkippedRows = [];
  }

  const byMsgId = new Map<string, SkippedMessageItem>();
  for (const row of dbSkippedRows) {
    const cls = (row.classification || 'PROMOTIONAL').toUpperCase();
    // Strict rule: Skipped Messages must contain only genuine advertisements (or explicitly marked-relevant history)
    if (cls !== 'PROMOTIONAL' && cls !== 'SPAM' && row.status !== 'marked_relevant' && row.status !== 'reprocessed') {
      continue;
    }
    byMsgId.set(row.providerMessageId, {
      id: row.id,
      messageId: row.providerMessageId,
      threadId: row.threadId || undefined,
      sender: row.fromEmail,
      senderName: row.fromName || row.fromEmail,
      recipient: row.recipient || undefined,
      subject: row.subject,
      snippet: row.snippet || undefined,
      text: row.text || row.snippet || '',
      receivedAt: row.receivedAt.toISOString(),
      classification: cls as EmailClassificationType,
      skipReason: row.skipReason,
      confidence: row.confidence ?? undefined,
      status: (row.status as SkippedMessageItem['status']) || 'skipped',
      allowlisted: row.allowlisted,
    });
  }
  for (const m of metaSkipped) {
    const key = m.messageId || m.id;
    const cls = String(m.classification || '').toUpperCase();
    if (cls !== 'PROMOTIONAL' && cls !== 'SPAM' && m.status !== 'marked_relevant' && m.status !== 'reprocessed') {
      continue;
    }
    if (!byMsgId.has(key)) {
      byMsgId.set(key, m);
    }
  }

  const allSkipped = Array.from(byMsgId.values()).sort(
    (a, b) => new Date(b.receivedAt).getTime() - new Date(a.receivedAt).getTime()
  );

  // Compute breakdown counts
  const counts = {
    all: allSkipped.length,
    newsletter: allSkipped.filter((m) => m.classification === 'NEWSLETTER').length,
    spam: allSkipped.filter((m) => m.classification === 'SPAM').length,
    irrelevant: allSkipped.filter((m) => m.classification === 'PROMOTIONAL').length,
    needsReview: 0,
  };

  // Filter items
  const filter = options.filter || 'ALL';
  let filtered = allSkipped.filter((item) => {
    if (filter === 'NEWSLETTER') return item.classification === 'NEWSLETTER';
    if (filter === 'SPAM') return item.classification === 'SPAM';
    if (filter === 'IRRELEVANT') return item.classification === 'IRRELEVANT' || item.classification === 'PROMOTIONAL' || item.classification === 'AUTOMATED';
    if (filter === 'NEEDS_REVIEW') return item.status === 'needs_review' || item.classification === 'NEEDS_REVIEW';
    return true;
  });

  // Search filter
  const search = options.search?.trim().toLowerCase();
  if (search) {
    filtered = filtered.filter(
      (m) =>
        m.sender.toLowerCase().includes(search) ||
        m.senderName.toLowerCase().includes(search) ||
        m.subject.toLowerCase().includes(search) ||
        m.snippet?.toLowerCase().includes(search) ||
        m.text.toLowerCase().includes(search)
    );
  }

  // Pagination
  const page = Math.max(1, options.page || 1);
  const limit = Math.max(1, Math.min(100, options.limit || 20));
  const total = filtered.length;
  const totalPages = Math.ceil(total / limit);
  const startIndex = (page - 1) * limit;
  const items = filtered.slice(startIndex, startIndex + limit);

  return {
    items,
    total,
    page,
    limit,
    totalPages,
    counts,
  };
}

/**
 * Marks a skipped or needs-review email as relevant, storing a forced classification override.
 */
export async function markSkippedEmailRelevant(
  companyId: string,
  messageId: string
): Promise<SkippedMessageItem | null> {
  const connection = await getAutomationConnection(companyId, 'email');
  if (!connection) {
    throw new Error('Email connection not configured for company');
  }

  const meta = (connection.metadata as Record<string, unknown>) || {};
  const skippedMessages = (Array.isArray(meta.skippedMessages) ? (meta.skippedMessages as SkippedMessageItem[]) : []);
  const targetIndex = skippedMessages.findIndex((m) => m.messageId === messageId || m.id === messageId);

  if (targetIndex === -1) {
    return null;
  }

  const prevItem = skippedMessages[targetIndex];
  const updatedItem: SkippedMessageItem = {
    ...prevItem,
    status: 'marked_relevant',
    classification: 'CUSTOMER_INQUIRY',
  };

  skippedMessages[targetIndex] = updatedItem;

  const forcedClassifications = (meta.forcedClassifications as Record<string, string>) || {};
  forcedClassifications[messageId] = 'CUSTOMER_INQUIRY';
  if (prevItem.messageId) {
    forcedClassifications[prevItem.messageId] = 'CUSTOMER_INQUIRY';
  }

  // Clear persistent dedupe row if manually marked relevant for reprocessing
  const clearIds = [messageId, prevItem.messageId].filter(Boolean) as string[];
  await prisma.processedInboundEmail
    .deleteMany({
      where: {
        companyId,
        gmailMessageId: { in: clearIds },
      },
    })
    .catch(() => {});

  // Clear processedEmailIds entry so isMessageAlreadyProcessed does not reject as skipped_irrelevant
  const processedEmailIds = (meta.processedEmailIds as Record<string, unknown>) || {};
  delete processedEmailIds[messageId];
  if (prevItem.messageId) {
    delete processedEmailIds[prevItem.messageId];
  }

  await prisma.automationConnection.update({
    where: { id: connection.id },
    data: {
      metadata: {
        ...meta,
        processedEmailIds,
        skippedMessages,
        forcedClassifications,
      } as unknown as Prisma.InputJsonValue,
    },
  });

  try {
    const idsToUpdate = [messageId, prevItem.messageId].filter(Boolean) as string[];
    await prisma.skippedEmailMessage.updateMany({
      where: {
        companyId,
        providerMessageId: { in: idsToUpdate },
      },
      data: {
        status: 'marked_relevant',
        classification: 'CUSTOMER_INQUIRY',
      },
    });
  } catch {
    // Non-critical
  }

  await prisma.automationQuotaAuditLog.create({
    data: {
      companyId,
      automationType: 'email',
      action: 'EMAIL_MARKED_RELEVANT',
      details: {
        messageId,
        sender: updatedItem.sender,
        subject: updatedItem.subject,
        previousClassification: prevItem.classification,
        newClassification: 'CUSTOMER_INQUIRY',
      },
    },
  }).catch(() => {});

  return updatedItem;
}

/**
 * Adds an email address to the company's allowlisted senders list.
 */
export async function allowlistSender(
  companyId: string,
  senderEmail: string
): Promise<string[]> {
  const connection = await getAutomationConnection(companyId, 'email');
  if (!connection) {
    throw new Error('Email connection not configured for company');
  }

  const cleanEmail = extractEmailAddress(senderEmail);
  if (!cleanEmail) {
    throw new Error('Invalid sender email address provided');
  }

  const meta = (connection.metadata as Record<string, unknown>) || {};
  const currentList = Array.isArray(meta.allowlistedSenders)
    ? (meta.allowlistedSenders as string[]).map((e) => extractEmailAddress(e))
    : [];

  const updatedList = Array.from(new Set([...currentList, cleanEmail]));

  // Also update existing skipped messages from this sender to reflect allowlisted: true
  const skippedMessages = (Array.isArray(meta.skippedMessages) ? (meta.skippedMessages as SkippedMessageItem[]) : []);
  const updatedSkipped = skippedMessages.map((m) => {
    if (extractEmailAddress(m.sender) === cleanEmail) {
      return { ...m, allowlisted: true };
    }
    return m;
  });

  await prisma.automationConnection.update({
    where: { id: connection.id },
    data: {
      metadata: {
        ...meta,
        allowlistedSenders: updatedList,
        skippedMessages: updatedSkipped,
      } as unknown as Prisma.InputJsonValue,
    },
  });

  await prisma.automationQuotaAuditLog.create({
    data: {
      companyId,
      automationType: 'email',
      action: 'EMAIL_SENDER_ALLOWLISTED',
      details: {
        sender: cleanEmail,
        totalAllowlisted: updatedList.length,
      },
    },
  }).catch(() => {});

  return updatedList;
}

/**
 * Reprocesses a previously skipped or needs-review email through the complete FillFlow inbound pipeline.
 * Guarantees permission checks, quota compliance, and deduplication safety.
 */
export async function reprocessSkippedEmail(
  companyId: string,
  messageId: string,
  customProvider?: EmailProvider
): Promise<ProcessInboundEmailResult> {
  // 1. Verify company has approved active automation permissions
  const access = await requireAutomationAccess(companyId, 'email');
  if (!access.allowed) {
    return {
      success: false,
      status: 'automation_disabled',
      errorMessage: access.message || 'Email automation not enabled',
      companyId,
    };
  }

  // 2. Fetch connection and retrieve skipped message
  const connection = await getAutomationConnection(companyId, 'email');
  if (!connection) {
    return {
      success: false,
      status: 'connection_not_configured',
      errorMessage: 'Email connection not found',
      companyId,
    };
  }

  const meta = (connection.metadata as Record<string, unknown>) || {};
  const skippedMessages = (Array.isArray(meta.skippedMessages) ? (meta.skippedMessages as SkippedMessageItem[]) : []);
  const targetIndex = skippedMessages.findIndex((m) => m.messageId === messageId || m.id === messageId);

  if (targetIndex === -1) {
    return {
      success: false,
      status: 'error',
      errorMessage: `Skipped message with ID '${messageId}' not found`,
      companyId,
    };
  }

  const targetMessage = skippedMessages[targetIndex];

  // 3. Clear persistent ProcessedInboundEmail lock so pipeline can reprocess manually
  const reprocessIds = Array.from(new Set([targetMessage.messageId, messageId].filter(Boolean)));
  await prisma.processedInboundEmail
    .deleteMany({
      where: {
        companyId,
        gmailMessageId: { in: reprocessIds },
      },
    })
    .catch(() => {});

  // 4. Clean processedEmailIds in metadata if present
  const processedEmailIds = (meta.processedEmailIds as Record<string, unknown>) || {};
  delete processedEmailIds[targetMessage.messageId];
  delete processedEmailIds[messageId];

  // 5. Construct ParsedInboundEmail
  const inbound: ParsedInboundEmail = {
    messageId: targetMessage.messageId,
    sender: targetMessage.sender,
    senderName: targetMessage.senderName,
    recipient: targetMessage.recipient || '',
    subject: targetMessage.subject,
    text: targetMessage.text,
    timestamp: targetMessage.receivedAt ? new Date(targetMessage.receivedAt).getTime() : Date.now(),
    rawHeaders: targetMessage.headers || {},
    metadata: {
      gmailThreadId: targetMessage.threadId,
      snippet: targetMessage.snippet,
      forcedClassification: 'CUSTOMER_INQUIRY',
      isReprocessing: true,
      companyId,
    },
  };

  // 6. Execute pipeline with company provider
  let provider = customProvider;
  if (!provider) {
    try {
      provider = await getEmailProviderForCompany(companyId);
    } catch (providerErr) {
      console.warn(`[reprocessSkippedEmail] No active email provider found for company ${companyId}:`, providerErr);
    }
  }
  const result = await processInboundEmail(inbound, provider || undefined);

  // 7. Update status in skipped messages metadata
  const updatedItem: SkippedMessageItem = {
    ...targetMessage,
    status: 'reprocessed',
    reprocessedAt: new Date().toISOString(),
    reprocessedResult: result.status,
  };
  skippedMessages[targetIndex] = updatedItem;

  await prisma.automationConnection.update({
    where: { id: connection.id },
    data: {
      metadata: {
        ...meta,
        processedEmailIds,
        skippedMessages,
      } as unknown as Prisma.InputJsonValue,
    },
  });

  // 8. Audit log the reprocess attempt
  await prisma.automationQuotaAuditLog.create({
    data: {
      companyId,
      automationType: 'email',
      action: 'EMAIL_REPROCESSED',
      details: {
        messageId: targetMessage.messageId,
        sender: targetMessage.sender,
        subject: targetMessage.subject,
        resultStatus: result.status,
        success: result.success,
        replySent: Boolean(result.replySent),
        leadId: result.leadId || null,
      },
    },
  }).catch(() => {});

  return result;
}

