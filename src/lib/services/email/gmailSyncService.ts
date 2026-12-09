import { prisma } from '@/lib/prisma';
import { AutomationType, ConnectionStatus, Prisma } from '@prisma/client';
import {
  getCompanyAutomationActivationCutoff,
  getCompanyGmailSyncBaseline,
} from '@/lib/services/automationConnectionService';
import { getGoogleProviderForCompany } from './emailProviderFactory';
import { GoogleProvider } from './GoogleProvider';
import {
  isMessageAlreadyProcessed,
  ProcessInboundEmailResult,
  recordEmailMessageStatusInConnection,
  recordTerminalNoReplyInboundEmail,
} from './emailInboundService';
import { extractEmailAddress } from './emailClassifier';
import { compareEmailChronology, emailProcessingQueue } from './emailProcessingQueue';

const BASE_GMAIL_INBOX_QUERY =
  'in:inbox is:unread -category:promotions -category:social -category:updates -category:forums -from:me -is:spam -is:trash';

export interface SyncProcessedMessageItem {
  messageId: string;
  status: string;
  classification?: string;
  leadId?: string;
  briefCreated?: boolean;
  replySent?: boolean;
  holdingResponseSent?: boolean;
  approvalRequired?: boolean;
  skipped?: boolean;
  error?: string;
}

export interface SyncCandidateBatchResult {
  emailsDiscovered: number;
  emailsEligiblePostCutoff: number;
  historicalEmailsRejected: number;
  emailsEnqueued: number;
  emailsAnalyzed: number;
  approvalItemsGenerated: number;
  processedResults: SyncProcessedMessageItem[];
  failedMessageIds: string[];
  counts: {
    total: number;
    success: number;
    duplicates: number;
    skipped: number;
  };
}

/**
 * Shared pre-fetch metadata filter + strict chronological FIFO sorter + durable EmailProcessingQueue executor.
 * Used identically by Gmail Pub/Sub webhooks, manual Gmail Sync, and scheduled background cron sync.
 */
export async function syncGmailCandidateMessagesFIFO(params: {
  companyId: string;
  candidateMessageIds: string[];
  cutoffDate: Date;
  activationCutoffDate?: Date | null;
  provider: GoogleProvider;
  ownMailboxEmail?: string;
  logPrefix?: string;
}): Promise<SyncCandidateBatchResult> {
  const {
    companyId,
    candidateMessageIds,
    cutoffDate,
    activationCutoffDate,
    provider,
    ownMailboxEmail,
    logPrefix = '[Gmail Sync]',
  } = params;

  const resolvedActivationInfo = await getCompanyAutomationActivationCutoff(companyId);
  const effectiveActivationCutoff =
    activationCutoffDate !== undefined
      ? activationCutoffDate
      : resolvedActivationInfo.isAutomationEnabled
        ? resolvedActivationInfo.effectiveReplyCutoff
        : null;

  const uniqueCandidateIds = Array.from(new Set(candidateMessageIds.filter(Boolean)));
  const normalizedOwnEmail = ownMailboxEmail ? ownMailboxEmail.toLowerCase().trim() : '';

  const counts = { total: 0, success: 0, duplicates: 0, skipped: 0 };
  const processedResults: SyncProcessedMessageItem[] = [];
  const failedMessageIds: string[] = [];

  let emailsEligiblePostCutoff = 0;
  let historicalEmailsRejected = 0;
  let emailsEnqueued = 0;
  let emailsAnalyzed = 0;
  let approvalItemsGenerated = 0;

  // Stage 1: Inspect candidate idempotency and Gmail internalDate (format=minimal ONLY; never fetch full bodies yet)
  const eligibleCandidates: Array<{ msgId: string; internalDate: number; precisionMicros: bigint }> = [];

  for (const msgId of uniqueCandidateIds) {
    counts.total++;
    try {
      const alreadyProcessed = await isMessageAlreadyProcessed(msgId, msgId, companyId, provider);
      if (alreadyProcessed) {
        counts.duplicates++;
        processedResults.push({
          messageId: msgId,
          status: 'duplicate_ignored',
          skipped: true,
        });
        continue;
      }

      const meta = await provider.getMessageMetadata(msgId);

      // Ignore draft placeholders cleanly without fetching full payload
      if (Array.isArray(meta.labelIds) && meta.labelIds.includes('DRAFT')) {
        counts.skipped++;
        processedResults.push({
          messageId: msgId,
          status: 'skipped_draft',
          skipped: true,
        });
        continue;
      }

      const emailTimestamp = meta.internalDate;
      if (!emailTimestamp || emailTimestamp <= 0) {
        console.warn(`${logPrefix} Candidate ${msgId} rejected: lacks valid Gmail internalDate. Body NOT fetched.`);
        historicalEmailsRejected++;
        failedMessageIds.push(msgId);
        processedResults.push({
          messageId: msgId,
          status: 'invalid_internal_date',
          skipped: true,
          error: 'Missing authoritative Gmail internalDate',
        });
        continue;
      }

      if (emailTimestamp < cutoffDate.getTime()) {
        console.log(
          `${logPrefix} Candidate ${msgId} rejected: internalDate (${new Date(emailTimestamp).toISOString()}) is prior to connection cutoff (${cutoffDate.toISOString()}). Full body NOT fetched.`
        );
        historicalEmailsRejected++;
        counts.skipped++;
        processedResults.push({
          messageId: msgId,
          status: 'skipped_before_connection_date',
          classification: 'IRRELEVANT',
          skipped: true,
          replySent: false,
        });
        continue;
      }

      if (effectiveActivationCutoff && emailTimestamp < effectiveActivationCutoff.getTime()) {
        const parsedPreAct = await provider.fetchMessage(msgId).catch(() => null);
        if (parsedPreAct) {
          const gmailId = (parsedPreAct.metadata?.gmailMessageId as string) || msgId;
          await recordTerminalNoReplyInboundEmail({
            companyId,
            inbound: parsedPreAct,
            gmailMsgId: gmailId,
            rawMsgId: parsedPreAct.messageId || gmailId,
            gmailThreadId: (parsedPreAct.metadata?.gmailThreadId as string) || meta.threadId,
            receivedEpochMs: emailTimestamp,
            chatStatus: 'no_reply_pre_activation',
            processedStatus: 'no_reply_needed',
            reason: `Received (${new Date(emailTimestamp).toISOString()}) prior to automation activation cutoff (${effectiveActivationCutoff.toISOString()})`,
          }).catch(() => {});
        }
        historicalEmailsRejected++;
        counts.skipped++;
        processedResults.push({
          messageId: msgId,
          status: 'skipped_before_activation_date',
          skipped: true,
          replySent: false,
        });
        continue;
      }

      const rawHighRes = (meta as { internalDateMicros?: string | number | bigint }).internalDateMicros;
      const precisionMicros =
        typeof rawHighRes === 'bigint'
          ? rawHighRes
          : typeof rawHighRes === 'string' && /^\d+$/.test(rawHighRes)
          ? BigInt(rawHighRes)
          : BigInt(Math.round(emailTimestamp)) * BigInt(1000);

      emailsEligiblePostCutoff++;
      eligibleCandidates.push({ msgId, internalDate: emailTimestamp, precisionMicros });
    } catch (metaErr) {
      console.error(`${logPrefix} Metadata check error for message ${msgId}:`, (metaErr as Error).message);
      failedMessageIds.push(msgId);
      processedResults.push({
        messageId: msgId,
        status: 'error',
        error: (metaErr as Error).message,
      });
    }
  }

  // Stage 2: Enforce strict FIFO chronological ordering using shared comparator:
  // (internalDate ms, optional sub-ms precision, deterministic messageId tie-breaker)
  eligibleCandidates.sort((a, b) =>
    compareEmailChronology(
      { receivedTimestamp: a.internalDate, precisionMicros: a.precisionMicros, messageId: a.msgId },
      { receivedTimestamp: b.internalDate, precisionMicros: b.precisionMicros, messageId: b.msgId }
    )
  );

  // Stage 3: Fetch full payloads in FIFO order and dispatch sequentially through the durable per-company queue
  for (const candidate of eligibleCandidates) {
    const { msgId, internalDate } = candidate;
    try {
      const parsedEmail = await provider.fetchMessage(msgId);

      // Filter self-sent outbound messages captured by history changes
      const cleanSender = extractEmailAddress(parsedEmail.sender);
      const cleanRecipient = extractEmailAddress(parsedEmail.recipient);
      const isSelfSent = Boolean(
        cleanSender &&
          ((normalizedOwnEmail && cleanSender === normalizedOwnEmail) ||
            (cleanRecipient && cleanSender === cleanRecipient && !normalizedOwnEmail))
      );
      if (isSelfSent) {
        counts.skipped++;
        await recordEmailMessageStatusInConnection(companyId, msgId, 'skipped_irrelevant', {
          sender: parsedEmail.sender,
          reason: 'Own mailbox outbound message',
        }).catch(() => {});
        processedResults.push({
          messageId: msgId,
          status: 'skipped_irrelevant',
          skipped: true,
          replySent: false,
        });
        continue;
      }

      parsedEmail.metadata = {
        ...(parsedEmail.metadata || {}),
        companyId,
        gmailInternalDate: parsedEmail.metadata?.gmailInternalDate ?? internalDate,
      };
      if (typeof parsedEmail.timestamp !== 'number' || parsedEmail.timestamp <= 0) {
        parsedEmail.timestamp = internalDate;
      }

      emailsEnqueued++;
      const result: ProcessInboundEmailResult = await emailProcessingQueue.enqueue({
        companyId,
        inbound: parsedEmail,
        provider,
      });

      if (
        result.status === 'processed' ||
        result.status === 'needs_review' ||
        (result as { aiCalled?: boolean }).aiCalled
      ) {
        emailsAnalyzed++;
      }
      if (result.approvalRequired || Boolean(result.approvalItem)) {
        approvalItemsGenerated++;
      }

      if (result.success) {
        counts.success++;
      } else if (result.status === 'error') {
        failedMessageIds.push(msgId);
      }

      const isQueuedForApproval = Boolean(result.approvalRequired || result.approvalItem);
      const isNeedsReview = result.status === 'needs_review' || isQueuedForApproval;

      processedResults.push({
        messageId: msgId,
        status: isNeedsReview ? 'needs_review' : result.status,
        classification: result.classification,
        leadId: result.leadId,
        briefCreated: result.briefCreated,
        replySent: Boolean(result.replySent),
        holdingResponseSent: Boolean(result.holdingResponseSent),
        approvalRequired: isQueuedForApproval,
        error: result.errorMessage,
        skipped:
          !isQueuedForApproval &&
          !isNeedsReview &&
          (result.status === 'skipped_irrelevant' ||
            result.status === 'duplicate_ignored' ||
            result.status === 'skipped_before_connection_date'),
      });
    } catch (msgErr) {
      console.error(`${logPrefix} Error processing message ${msgId}:`, (msgErr as Error).message);
      failedMessageIds.push(msgId);
      processedResults.push({
        messageId: msgId,
        status: 'error',
        error: (msgErr as Error).message,
      });
    }
  }

  return {
    emailsDiscovered: uniqueCandidateIds.length,
    emailsEligiblePostCutoff,
    historicalEmailsRejected,
    emailsEnqueued,
    emailsAnalyzed,
    approvalItemsGenerated,
    processedResults,
    failedMessageIds,
    counts,
  };
}

export interface CompanyMailboxSyncSummary {
  checked: number;
  processed: number;
  replied: number;
  holdingResponsesSent: number;
  approvalRequired: number;
  skipped: number;
  needsReview: number;
  failed: number;
}

export interface CompanyMailboxSyncResult {
  companyId: string;
  recoveredQueueTasks: number;
  syncedCount: number;
  summary: CompanyMailboxSyncSummary;
  diagnostics: {
    emailsDiscovered: number;
    emailsEligiblePostCutoff: number;
    historicalEmailsRejected: number;
    emailsEnqueued: number;
    emailsAnalyzed: number;
    approvalItemsGenerated: number;
  };
  processed: SyncProcessedMessageItem[];
  latestHistoryId?: string;
}

function maxNumericHistoryId(candidates: Array<string | undefined>): string | undefined {
  const valid = candidates.filter((v): v is string => Boolean(v && v.trim()));
  if (valid.length === 0) return undefined;
  return valid.reduce((latest, current) => {
    try {
      return BigInt(current) > BigInt(latest) ? current : latest;
    } catch {
      return current > latest ? current : latest;
    }
  });
}

/**
 * Full incremental + fallback mailbox synchronization for a connected Google company.
 * Used by both POST /api/integrations/google/sync and scheduled Vercel cron fallback.
 */
export async function syncCompanyGmailMailbox(params: {
  companyId: string;
  maxResults?: number;
  triggerSource?: 'manual' | 'cron';
}): Promise<CompanyMailboxSyncResult> {
  const { companyId, maxResults = 25, triggerSource = 'manual' } = params;
  const logPrefix = triggerSource === 'cron' ? '[Gmail Cron Sync]' : '[Google Sync]';

  // 1. Recover any queued/abandoned DB queue tasks from prior serverless invocations
  const recoveredQueueTasks = await emailProcessingQueue.drainPendingTasksForCompany(companyId).catch((err) => {
    console.warn(`${logPrefix} Failed draining pending DB queue tasks for company ${companyId}:`, (err as Error).message);
    return 0;
  });

  // 2. Fail closed if connection cutoff timestamp (connectedAt) is unknown
  const activationInfo = await getCompanyAutomationActivationCutoff(companyId);
  const cutoffDate = activationInfo.connectedAt;
  if (!cutoffDate) {
    console.warn(`${logPrefix} Fail-closed warning: connectedAt is null for company ${companyId}; sync aborted.`);
    throw new Error(
      'Gmail connection timestamp (connectedAt) is unknown. Synchronization paused (fail closed) to prevent unverified historical ingestion.'
    );
  }
  const effectiveActivationCutoff = activationInfo.isAutomationEnabled
    ? activationInfo.effectiveReplyCutoff
    : null;
  const gmailSearchCutoffDate =
    effectiveActivationCutoff && effectiveActivationCutoff.getTime() > cutoffDate.getTime()
      ? effectiveActivationCutoff
      : cutoffDate;
  const cutoffUnixSeconds = Math.floor(gmailSearchCutoffDate.getTime() / 1000);

  const { historyId: storedHistoryId, initialHistoryId } = await getCompanyGmailSyncBaseline(companyId);
  const connection = await prisma.automationConnection.findUnique({
    where: {
      companyId_automationType: {
        companyId,
        automationType: AutomationType.email,
      },
    },
  });

  if (!connection || connection.status !== ConnectionStatus.connected || connection.provider !== 'google') {
    throw new Error(`Company ${companyId} does not have an active connected Google mailbox.`);
  }

  const initialMeta = (connection.metadata as Record<string, unknown>) || {};
  const ownMailboxEmail = (connection.displayName || (initialMeta.googleEmail as string) || '').trim().toLowerCase();
  const storedPageToken = initialMeta.historyPageToken as string | undefined;
  const storedPendingRetries = Array.isArray(initialMeta.pendingRetryMessageIds)
    ? (initialMeta.pendingRetryMessageIds as string[])
    : [];

  const provider = await getGoogleProviderForCompany(companyId);
  const candidateSet = new Set<string>(storedPendingRetries);

  let resolvedLatestHistoryId: string | undefined = storedHistoryId || undefined;
  let remainingPageToken: string | undefined;
  let historySucceeded = false;

  // 3. Incremental History API scan (with stored pageToken support)
  if (storedHistoryId) {
    try {
      const histResult = await provider.listHistory(storedHistoryId, storedPageToken);
      for (const id of histResult.messageIds) {
        candidateSet.add(id);
      }
      historySucceeded = true;

      if (histResult.hasMorePages && histResult.nextPageToken) {
        remainingPageToken = histResult.nextPageToken;
        resolvedLatestHistoryId = storedHistoryId;
      } else {
        resolvedLatestHistoryId = maxNumericHistoryId([histResult.latestHistoryId, storedHistoryId]);
        remainingPageToken = undefined;
      }
    } catch (histErr) {
      console.warn(
        `${logPrefix} History sync failed for company ${companyId} (${(histErr as Error).message}); falling back to date-restricted list.`
      );
      remainingPageToken = undefined;
    }
  }

  // 4. Date-restricted unread catch-up query:
  // Always run when history is unavailable/expired OR when history returned no new candidates
  // (catches unread post-cutoff emails even if history cursor jumped across watch renewals/reconnects).
  if (!historySucceeded || (!remainingPageToken && candidateSet.size === 0)) {
    const dateRestrictedQuery = `${BASE_GMAIL_INBOX_QUERY} after:${cutoffUnixSeconds}`;
    const listResult = await provider.listMessages({
      query: dateRestrictedQuery,
      maxResults,
    });
    for (const m of listResult.messages) {
      if (m.id) candidateSet.add(m.id);
    }

    if (!historySucceeded && provider.getProfile) {
      const profile = await provider.getProfile().catch(() => null);
      if (profile?.historyId) {
        resolvedLatestHistoryId = maxNumericHistoryId([profile.historyId, resolvedLatestHistoryId]);
      }
    }
  }

  const candidateIds = Array.from(candidateSet);

  // 5. Inspect metadata, strictly filter post-cutoff, sort FIFO, fetch bodies & queue sequentially
  const batchResult = await syncGmailCandidateMessagesFIFO({
    companyId,
    candidateMessageIds: candidateIds,
    cutoffDate,
    activationCutoffDate: effectiveActivationCutoff,
    provider,
    ownMailboxEmail,
    logPrefix,
  });

  const checkedCount = batchResult.emailsDiscovered;
  const repliedCount = batchResult.processedResults.filter((r) => r.replySent === true).length;
  const holdingResponsesSentCount = batchResult.processedResults.filter((r) => r.holdingResponseSent === true).length;
  const approvalRequiredCount = batchResult.processedResults.filter((r) => r.approvalRequired).length;
  const needsReviewCount = batchResult.processedResults.filter(
    (r) => r.status === 'needs_review' || r.approvalRequired
  ).length;
  const skippedCount = batchResult.processedResults.filter((r) => r.skipped).length;
  const failedCount = batchResult.processedResults.filter((r) => r.status === 'error').length;

  const summary: CompanyMailboxSyncSummary = {
    checked: checkedCount,
    processed: repliedCount,
    replied: repliedCount,
    holdingResponsesSent: holdingResponsesSentCount,
    approvalRequired: approvalRequiredCount,
    skipped: skippedCount,
    needsReview: needsReviewCount,
    failed: failedCount,
  };

  console.log(
    '[Gmail Discovery Diagnostics]',
    JSON.stringify({
      companyId,
      triggerSource,
      historyBaseline: initialHistoryId || 'unknown',
      currentHistoryCursor: resolvedLatestHistoryId || storedHistoryId || 'unknown',
      connectionCutoff: cutoffDate.toISOString(),
      recoveredQueueTasks,
      emailsDiscovered: batchResult.emailsDiscovered,
      emailsEligiblePostCutoff: batchResult.emailsEligiblePostCutoff,
      historicalEmailsRejected: batchResult.historicalEmailsRejected,
      emailsEnqueued: batchResult.emailsEnqueued,
      emailsAnalyzed: batchResult.emailsAnalyzed,
      approvalItemsGenerated: batchResult.approvalItemsGenerated,
      holdingResponsesSent: holdingResponsesSentCount,
    })
  );

  // 6. Atomically merge checkpoint cursor, page token, failed retries, and sync summary
  try {
    const latestConn = await prisma.automationConnection.findUnique({
      where: { id: connection.id },
    });
    const freshMeta = (latestConn?.metadata as Record<string, unknown>) || initialMeta;
    const freshPendingRetries = Array.isArray(freshMeta.pendingRetryMessageIds)
      ? (freshMeta.pendingRetryMessageIds as string[])
      : [];

    const mergedPendingRetries = Array.from(
      new Set([
        ...freshPendingRetries.filter((id) => !candidateIds.includes(id)),
        ...batchResult.failedMessageIds,
      ])
    );

    const existingCursor = (freshMeta.lastHistoryId as string) || (freshMeta.historyId as string);
    const finalCursor = remainingPageToken
      ? existingCursor || resolvedLatestHistoryId
      : maxNumericHistoryId([existingCursor, resolvedLatestHistoryId]);

    await prisma.automationConnection.update({
      where: { id: connection.id },
      data: {
        metadata: {
          ...freshMeta,
          ...(finalCursor ? { historyId: finalCursor, lastHistoryId: finalCursor, lastHistorySyncedAt: new Date().toISOString() } : {}),
          historyPageToken: remainingPageToken || null,
          pendingRetryMessageIds: mergedPendingRetries,
          lastSyncStats: summary,
          lastSyncedAt: new Date().toISOString(),
        } as unknown as Prisma.InputJsonValue,
      },
    });
  } catch (metaErr) {
    console.warn(`${logPrefix} Failed updating checkpoint metadata for company ${companyId}:`, (metaErr as Error).message);
  }

  return {
    companyId,
    recoveredQueueTasks,
    syncedCount: batchResult.processedResults.length,
    summary,
    diagnostics: {
      emailsDiscovered: batchResult.emailsDiscovered,
      emailsEligiblePostCutoff: batchResult.emailsEligiblePostCutoff,
      historicalEmailsRejected: batchResult.historicalEmailsRejected,
      emailsEnqueued: batchResult.emailsEnqueued,
      emailsAnalyzed: batchResult.emailsAnalyzed,
      approvalItemsGenerated: batchResult.approvalItemsGenerated,
    },
    processed: batchResult.processedResults,
    latestHistoryId: resolvedLatestHistoryId,
  };
}
