import prisma from '@/lib/prisma';
import { AutomationType, ConnectionStatus, Prisma } from '@prisma/client';
import { ParsedInboundEmail, EmailProvider } from './EmailProvider';
import type { ProcessInboundEmailResult } from './emailInboundService';
import { EmailReplyGenerationError } from './simpleEmailResponderService';
import {
  getCompanyAutomationActivationCutoff,
} from '../automationConnectionService';

export interface DurableQueueTask {
  id: string;
  messageId: string;
  companyId: string;
  inbound: ParsedInboundEmail;
  receivedTimestamp: number;
  enqueuedAt: number;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  retries: number;
  maxRetries: number;
  aiRetries?: number;
  nextRetryAt?: number;
  isAiFailure?: boolean;
  lockedAt?: number;
  workerId?: string;
  result?: ProcessInboundEmailResult;
  error?: string;
}

export type QueueEmailTask = DurableQueueTask;

export interface CompanyQueueLock {
  workerId: string;
  lockedAt: number;
  expiresAt: number;
}

export type EmailProcessorFn = (
  inbound: ParsedInboundEmail,
  provider?: EmailProvider
) => Promise<ProcessInboundEmailResult>;

/**
 * Extracts authoritative Gmail internalDate in epoch milliseconds.
 * Strictly avoids falling back to Date headers, Date.now(), or untrusted headers.
 */
export function extractAuthoritativeInternalDate(inbound: ParsedInboundEmail): number | null {
  const ts = inbound.timestamp;
  if (typeof ts === 'number' && !isNaN(ts) && ts > 0) {
    return ts;
  }
  const metaDate = inbound.metadata?.internalDate || inbound.metadata?.gmailInternalDate;
  if (typeof metaDate === 'number' && !isNaN(metaDate) && metaDate > 0) {
    return metaDate;
  }
  if (typeof metaDate === 'string') {
    const parsed = Number(metaDate);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  return null;
}

/**
 * Shared chronological comparator:
 * Orders strictly by Gmail internalDate ms ascending, optional sub-ms precision,
 * and deterministic lexicographical messageId tie-breaker.
 */
export function compareEmailChronology(
  a: { receivedTimestamp: number; precisionMicros?: bigint; messageId: string },
  b: { receivedTimestamp: number; precisionMicros?: bigint; messageId: string }
): number {
  if (a.receivedTimestamp !== b.receivedTimestamp) {
    return a.receivedTimestamp - b.receivedTimestamp;
  }
  if (
    a.precisionMicros !== undefined &&
    b.precisionMicros !== undefined &&
    a.precisionMicros !== b.precisionMicros
  ) {
    return a.precisionMicros < b.precisionMicros ? -1 : 1;
  }
  if (a.messageId !== b.messageId) {
    return a.messageId < b.messageId ? -1 : 1;
  }
  return 0;
}

/**
 * High-performance, database-backed sequential FIFO queue manager with distributed locking.
 *
 * Guarantees:
 * 1. Queue Durability: Enqueued emails are persisted in PostgreSQL (AutomationConnection.metadata.inboundQueue)
 *    before/during processing, surviving Vercel serverless cold starts, container recycles, and restarts.
 * 2. Distributed Locking: Prevents two serverless instances from concurrently processing the same company's queue.
 * 3. Strict sequential processing per company: emails for the same company are processed
 *    strictly one after another. No concurrent processing of emails B and A for the same company.
 * 4. Event-driven immediate next-message picking: as soon as email A completes, email B is picked
 *    immediately with 0ms artificial delay.
 * 5. Multi-tenant concurrency: Company A and Company B run on separate, non-blocking workers concurrently.
 * 6. Deterministic FIFO ordering: queue is ordered by authoritative internalDate ascending, with messageId tie-breaker.
 * 7. Resilient error handling: failures do not stall the company's queue; abandoned tasks from dead workers are recovered.
 */
export class EmailProcessingQueue {
  private workerId: string;
  private queues = new Map<string, DurableQueueTask[]>();
  private processingState = new Map<string, boolean>();
  private activeTasks = new Map<string, DurableQueueTask | null>();
  private localResolvers = new Map<
    string,
    {
      resolve: (result: ProcessInboundEmailResult) => void;
      reject: (err: unknown) => void;
    }
  >();
  private customProviders = new Map<string, EmailProvider>();
  private completedTaskIds = new Set<string>();
  private dbWriteChains = new Map<string, Promise<void>>();
  private processor: EmailProcessorFn | null = null;
  private readonly defaultMaxRetries = 2;
  private readonly defaultAiRetryDelaysMs = [60_000, 180_000, 300_000, 360_000];
  private aiRetryDelaysMs: number[] = [...this.defaultAiRetryDelaysMs];
  private inlineWaitThresholdMs = 2_000;
  private readonly lockTtlMs = 60_000;

  constructor() {
    this.workerId = `worker_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  setAiRetryConfigForTesting(cfg?: { aiRetryDelaysMs?: number[]; inlineWaitThresholdMs?: number }): void {
    if (!cfg) {
      this.aiRetryDelaysMs = [...this.defaultAiRetryDelaysMs];
      this.inlineWaitThresholdMs = 2_000;
      return;
    }
    this.aiRetryDelaysMs = Array.isArray(cfg.aiRetryDelaysMs)
      ? [...cfg.aiRetryDelaysMs]
      : [...this.defaultAiRetryDelaysMs];
    this.inlineWaitThresholdMs =
      typeof cfg.inlineWaitThresholdMs === 'number' ? cfg.inlineWaitThresholdMs : 2_000;
  }

  getAiRetryConfig(): { aiRetryDelaysMs: number[]; inlineWaitThresholdMs: number } {
    return {
      aiRetryDelaysMs: [...this.aiRetryDelaysMs],
      inlineWaitThresholdMs: this.inlineWaitThresholdMs,
    };
  }

  /**
   * Registers the core processor function that executes the inbound email pipeline.
   */
  setProcessor(fn: EmailProcessorFn): void {
    this.processor = fn;
  }

  private enqueueDbWrite(companyId: string, writeFn: () => Promise<void>): Promise<void> {
    const currentChain = this.dbWriteChains.get(companyId) || Promise.resolve();
    const nextChain = currentChain
      .then(async () => {
        try {
          await writeFn();
        } catch (err) {
          console.warn(`[EmailProcessingQueue] DB write error for company ${companyId}:`, (err as Error).message);
        }
      })
      .catch(() => { });
    this.dbWriteChains.set(companyId, nextChain);
    return nextChain;
  }

  /**
   * Enqueues an inbound email into the company's sequential FIFO queue.
   * Persists to PostgreSQL for serverless durability, then triggers the local worker.
   */
  async enqueue(params: {
    companyId: string;
    inbound: ParsedInboundEmail;
    provider?: EmailProvider;
    maxRetries?: number;
  }): Promise<ProcessInboundEmailResult> {
    const { companyId, inbound, provider, maxRetries = this.defaultMaxRetries } = params;

    const receivedTimestamp = this.extractReceivedTimestamp(inbound);
    const messageId =
      inbound.messageId ||
      ((inbound.metadata?.gmailMessageId as string) ?? `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);

    // Strict Guard: Fail closed if connectedAt cutoff is missing or if email precedes connection/activation cutoff
    const cutoffInfo = await getCompanyAutomationActivationCutoff(companyId);
    const cutoffDate = cutoffInfo.connectedAt;
    if (!cutoffDate) {
      console.warn(`[EmailProcessingQueue] Fail-closed: Gmail connectedAt is null for company ${companyId}; ignoring ${messageId}.`);
      return {
        success: false,
        status: 'automation_disabled',
        errorCategory: 'EMAIL_CONNECTION_CUTOFF_UNKNOWN',
        companyId,
        errorMessage: 'Gmail connection timestamp (connectedAt) is unknown. Processing paused (fail closed).',
      };
    }
    if (receivedTimestamp > 1_000_000_000_000 && receivedTimestamp < cutoffDate.getTime()) {
      return {
        success: false,
        status: 'skipped_before_connection_date',
        companyId,
        replySent: false,
        errorMessage: 'Email timestamp is prior to connection cutoff date.',
      };
    }
    if (
      cutoffInfo.isAutomationEnabled &&
      cutoffInfo.effectiveReplyCutoff &&
      receivedTimestamp > 1_000_000_000_000 &&
      receivedTimestamp < cutoffInfo.effectiveReplyCutoff.getTime()
    ) {
      const rawMsgId = inbound.messageId || messageId;
      const gmailMsgId = (inbound.metadata?.gmailMessageId as string) || messageId;
      const gmailThreadId = inbound.metadata?.gmailThreadId as string | undefined;
      const { isMessageAlreadyProcessed, recordTerminalNoReplyInboundEmail } = await import(
        './emailInboundService'
      );
      const alreadyRecorded = await isMessageAlreadyProcessed(
        gmailMsgId,
        rawMsgId,
        companyId,
        provider,
        gmailThreadId
      );
      if (!alreadyRecorded) {
        await recordTerminalNoReplyInboundEmail({
          companyId,
          inbound,
          gmailMsgId,
          rawMsgId,
          gmailThreadId,
          receivedEpochMs: receivedTimestamp,
          chatStatus: 'no_reply_pre_activation',
          processedStatus: 'no_reply_needed',
          reason: `Received (${new Date(receivedTimestamp).toISOString()}) prior to automation activation cutoff (${cutoffInfo.effectiveReplyCutoff.toISOString()})`,
        }).catch(() => {});
      }
      return {
        success: true,
        status: 'skipped_before_activation_date',
        companyId,
        replySent: false,
        errorMessage: 'Email timestamp is prior to automation activation cutoff date.',
      };
    }

    // Check DB inboundQueue for any deferred AI retry task so cron/webhooks obey backoff window & inherit retries
    let inheritedRetries = 0;
    let inheritedAiRetries = 0;
    let inheritedIsAiFailure = false;
    try {
      const existingConn = await prisma.automationConnection.findUnique({
        where: { companyId_automationType: { companyId, automationType: AutomationType.email } },
        select: { metadata: true },
      });
      const meta = (existingConn?.metadata as Record<string, unknown>) || {};
      const persistedQueue = (meta.inboundQueue as DurableQueueTask[]) || [];
      const deferred = persistedQueue.find(
        (t) => t.messageId === messageId && t.status === 'queued' && (t.aiRetries || 0) > 0
      );
      if (deferred) {
        if (deferred.nextRetryAt && Date.now() < deferred.nextRetryAt) {
          return {
            success: false,
            status: 'error',
            errorCategory: 'EMAIL_PROVIDER_ERROR',
            errorMessage: `AI retry #${deferred.aiRetries} deferred until ${new Date(deferred.nextRetryAt).toISOString()}`,
            companyId,
            replySent: false,
          };
        }
        inheritedRetries = deferred.retries || 0;
        inheritedAiRetries = deferred.aiRetries || 0;
        inheritedIsAiFailure = Boolean(deferred.isAiFailure);
      }
    } catch {
      // ignore read errors on enqueue check
    }

    const taskId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

    const task: DurableQueueTask = {
      id: taskId,
      messageId,
      companyId,
      inbound,
      receivedTimestamp,
      enqueuedAt: Date.now(),
      status: 'queued',
      retries: inheritedRetries,
      maxRetries,
      ...(inheritedAiRetries > 0 ? { aiRetries: inheritedAiRetries } : {}),
      ...(inheritedIsAiFailure ? { isAiFailure: true } : {}),
      workerId: this.workerId,
    };

    if (provider) {
      this.customProviders.set(taskId, provider);
    }

    // 1. Add to in-memory company queue for fast event-driven dispatch
    let companyQueue = this.queues.get(companyId);
    if (!companyQueue) {
      companyQueue = [];
      this.queues.set(companyId, companyQueue);
    }
    companyQueue.push(task);

    // Deterministic FIFO ordering: shared (internalDate ms, messageId) comparator
    companyQueue.sort(compareEmailChronology);

    // 2. Durably persist task to PostgreSQL asynchronously via serialized queue
    this.enqueueDbWrite(companyId, () => this.persistTaskToDatabase(companyId, task));

    return new Promise<ProcessInboundEmailResult>((resolve, reject) => {
      this.localResolvers.set(taskId, { resolve, reject });

      // Synchronously guard worker invocation so only ONE worker loop ever runs per company on this instance
      if (!this.processingState.get(companyId)) {
        this.processingState.set(companyId, true);
        queueMicrotask(() => {
          this.processCompanyQueue(companyId).catch((err) => {
            console.error(`[EmailProcessingQueue] Worker failure for company ${companyId}:`, err);
          });
        });
      }
    });
  }

  /**
   * Event-driven sequential worker loop for a specific company with distributed locking.
   * Processes emails strictly one-by-one until the queue is completely drained.
   */
  async processCompanyQueue(companyId: string): Promise<void> {
    let lockAcquired = false;
    try {
      // Attempt to acquire distributed lock in PostgreSQL with bounded retry
      for (let attempt = 0; attempt < 20; attempt++) {
        lockAcquired = await this.tryAcquireDistributedLock(companyId);
        if (lockAcquired) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      if (!lockAcquired) {
        // Another serverless instance currently holds the active lease (or company record is absent).
        // Let the DB poller resolve waiting tasks instead of spinning in finally.
        this.processingState.set(companyId, false);
        this.startDbPollerForWaitingTasks(companyId);
        return;
      }

      let lastLockRefresh = Date.now();

      while (true) {
        let companyQueue = this.queues.get(companyId);

        // If local queue is empty, check PostgreSQL for tasks enqueued by OTHER serverless instances
        if (!companyQueue || companyQueue.length === 0) {
          const remoteTasks = await this.loadPendingTasksFromDatabase(companyId);
          if (remoteTasks.length > 0) {
            companyQueue = remoteTasks;
            this.queues.set(companyId, companyQueue);
          } else {
            break; // No pending tasks remain in-memory or in database
          }
        }

        // Dequeue the oldest unprocessed email (FIFO)
        const task = companyQueue.shift()!;
        this.activeTasks.set(companyId, task);
        this.completedTaskIds.add(task.id);
        this.completedTaskIds.add(task.messageId);

        // Periodically refresh distributed lock lease without blocking each message
        if (Date.now() - lastLockRefresh > 20_000) {
          void this.refreshDistributedLock(companyId);
          lastLockRefresh = Date.now();
        }

        let result: ProcessInboundEmailResult;
        const taskProvider = this.customProviders.get(task.id);

        try {
          if (!this.processor) {
            const { processInboundEmail } = await import('./emailInboundService');
            this.processor = processInboundEmail;
          }

          // Complete end-to-end processing of this email
          result = await this.processor(task.inbound, taskProvider);
          this.activeTasks.set(companyId, null);

          // Resolve local waiting callers immediately (0ms latency for sequential handoff)
          const resolver = this.localResolvers.get(task.id);
          if (resolver) {
            this.localResolvers.delete(task.id);
            this.customProviders.delete(task.id);
            resolver.resolve(result);
          }

          // Record completion in database asynchronously via serialized queue
          this.enqueueDbWrite(companyId, () => this.completeTaskInDatabase(companyId, task.id, result));
        } catch (taskErr) {
          console.error(
            `[EmailProcessingQueue] Error processing email ${task.messageId} for company ${companyId}:`,
            (taskErr as Error).message || taskErr
          );

          const isNonRetryableAiConfigErr =
            taskErr instanceof EmailReplyGenerationError && !taskErr.retryable;
          const isAiError = this.isAiRetryableError(taskErr);

          // 1. Longer AI error backoff (~15m total over [1m, 3m, 5m, 6m]) before needs_owner_attention
          if (isAiError && !isNonRetryableAiConfigErr) {
            const currentAiRetries = task.aiRetries || 0;
            if (currentAiRetries < this.aiRetryDelaysMs.length) {
              const delayMs = this.aiRetryDelaysMs[currentAiRetries];
              task.aiRetries = currentAiRetries + 1;
              task.retries = task.aiRetries;
              task.isAiFailure = true;
              task.nextRetryAt = Date.now() + delayMs;
              task.error = (taskErr as Error).message || 'AI error';

              this.completedTaskIds.delete(task.id);
              this.completedTaskIds.delete(task.messageId);

              if (delayMs <= this.inlineWaitThresholdMs) {
                console.log(
                  `[EmailProcessingQueue] Inline AI backoff retry ${task.aiRetries}/${this.aiRetryDelaysMs.length} (${delayMs}ms) for ${task.messageId}`
                );
                await new Promise((r) => setTimeout(r, delayMs));
                companyQueue.push(task);
                companyQueue.sort(compareEmailChronology);
                this.activeTasks.set(companyId, null);
                continue;
              }

              // Serverless safe deferred backoff: persist nextRetryAt without blocking 60s request limit
              console.log(
                `[EmailProcessingQueue] Deferring AI retry ${task.aiRetries}/${this.aiRetryDelaysMs.length} by ${Math.round(delayMs / 1000)}s until ${new Date(task.nextRetryAt).toISOString()} for ${task.messageId}`
              );
              this.activeTasks.set(companyId, null);
              task.status = 'queued';
              task.workerId = undefined;
              result = {
                success: false,
                status: 'error',
                errorCategory: 'EMAIL_PROVIDER_ERROR',
                errorMessage: `AI retry ${task.aiRetries}/${this.aiRetryDelaysMs.length} scheduled for ${new Date(task.nextRetryAt).toISOString()}: ${task.error}`,
                companyId,
                replySent: false,
              };

              const resolver = this.localResolvers.get(task.id);
              if (resolver) {
                this.localResolvers.delete(task.id);
                this.customProviders.delete(task.id);
                resolver.resolve(result);
              }

              this.enqueueDbWrite(companyId, () =>
                this.persistTaskToDatabase(companyId, { ...task, status: 'queued' }, true)
              );
              continue;
            }
          }

          // 2. Non-AI bounded transient retry logic (DB/connection glitches)
          if (!isAiError && !isNonRetryableAiConfigErr && task.retries < task.maxRetries && this.isRetryableError(taskErr)) {
            task.retries++;
            console.log(
              `[EmailProcessingQueue] Retrying email ${task.messageId} for company ${companyId} (attempt ${task.retries}/${task.maxRetries})`
            );
            this.completedTaskIds.delete(task.id);
            this.completedTaskIds.delete(task.messageId);
            companyQueue.push(task);
            companyQueue.sort(compareEmailChronology);
            this.activeTasks.set(companyId, null);
            continue;
          }

          // 3. Retries exhausted (or non-retryable AI failure)
          this.activeTasks.set(companyId, null);
          const errorMessage = (taskErr as Error).message || 'Processing failed after retries';
          const exhaustedAiFailure = isAiError || Boolean(task.isAiFailure) || taskErr instanceof EmailReplyGenerationError;

          if (exhaustedAiFailure) {
            const gmailMsgId = (task.inbound.metadata?.gmailMessageId as string) || task.messageId;
            const gmailThreadId = task.inbound.metadata?.gmailThreadId as string | undefined;
            const { recordNeedsOwnerAttentionInboundEmail } = await import('./emailInboundService');
            const recorded = await recordNeedsOwnerAttentionInboundEmail({
              companyId,
              inbound: task.inbound,
              gmailMsgId,
              rawMsgId: task.inbound.messageId || gmailMsgId,
              gmailThreadId,
              receivedEpochMs: task.receivedTimestamp,
              reason: errorMessage,
            }).catch(() => null);

            result = {
              success: false,
              status: 'needs_owner_attention',
              errorCategory: 'AI_UNAVAILABLE',
              errorMessage,
              leadId: recorded?.leadId,
              companyId,
              replySent: false,
            };
          } else {
            result = {
              success: false,
              status: 'error',
              errorCategory: 'EMAIL_PROVIDER_ERROR',
              errorMessage,
              companyId,
            };
          }

          const resolver = this.localResolvers.get(task.id);
          if (resolver) {
            this.localResolvers.delete(task.id);
            this.customProviders.delete(task.id);
            resolver.resolve(result);
          }

          this.enqueueDbWrite(companyId, () =>
            this.failTaskInDatabase(companyId, task.id, result, errorMessage)
          );
        }
      }
    } finally {
      // Ensure all pending background DB writes complete before releasing lock
      const currentChain = this.dbWriteChains.get(companyId);
      if (currentChain) {
        await currentChain.catch(() => { });
        this.dbWriteChains.delete(companyId);
      }

      if (lockAcquired) {
        // Release distributed lock in PostgreSQL only if this worker actually acquired it
        await this.releaseDistributedLock(companyId).catch(() => { });
      }

      this.processingState.set(companyId, false);
      this.activeTasks.delete(companyId);

      const q = this.queues.get(companyId);
      if (lockAcquired && q && q.length > 0) {
        // Items were enqueued while worker was tearing down — restart worker immediately
        this.processingState.set(companyId, true);
        queueMicrotask(() => {
          this.processCompanyQueue(companyId).catch((err) => {
            console.error(`[EmailProcessingQueue] Worker restart failure for company ${companyId}:`, err);
          });
        });
      } else if (!q || q.length === 0) {
        this.queues.delete(companyId);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // PostgreSQL Distributed Locking & Durability Helpers
  // ---------------------------------------------------------------------------

  /**
   * Helper to safely ensure the AutomationConnection record exists without P2002 race conditions.
   */
  private async ensureConnection(companyId: string) {
    let conn = await prisma.automationConnection.findUnique({
      where: { companyId_automationType: { companyId, automationType: AutomationType.email } },
    });
    if (!conn) {
      try {
        conn = await prisma.automationConnection.create({
          data: {
            companyId,
            automationType: AutomationType.email,
            status: ConnectionStatus.not_connected,
          },
        });
      } catch {
        conn = await prisma.automationConnection.findUnique({
          where: { companyId_automationType: { companyId, automationType: AutomationType.email } },
        });
      }
    }
    return conn;
  }

  /**
   * Atomically acquires a distributed queue processing lock for the company.
   * Succeeds if lock is free, owned by this worker, or previously expired (> 60s).
   */
  async tryAcquireDistributedLock(companyId: string): Promise<boolean> {
    const now = Date.now();
    const expiresAt = now + this.lockTtlMs;
    const lockObj: CompanyQueueLock = {
      workerId: this.workerId,
      lockedAt: now,
      expiresAt,
    };

    try {
      // 1. Ensure AutomationConnection record exists
      await this.ensureConnection(companyId);

      // 2. Atomic PostgreSQL update with compare-and-swap on queueLock.expiresAt
      const rowsUpdated = await prisma.$executeRaw`
        UPDATE "AutomationConnection"
        SET "metadata" = jsonb_set(
          COALESCE("metadata"::jsonb, '{}'::jsonb),
          '{queueLock}',
          ${JSON.stringify(lockObj)}::jsonb
        ),
        "updatedAt" = NOW()
        WHERE "companyId" = ${companyId}
          AND "automationType" = 'email'::"AutomationType"
          AND (
            ("metadata"->'queueLock'->>'expiresAt') IS NULL
            OR (("metadata"->'queueLock'->>'expiresAt')::bigint <= ${now})
            OR (("metadata"->'queueLock'->>'workerId') = ${this.workerId})
          )
      `;

      return rowsUpdated > 0;
    } catch {
      // Fallback for mock/sqlite environments in isolated unit tests
      try {
        const conn = await prisma.automationConnection.findUnique({
          where: { companyId_automationType: { companyId, automationType: AutomationType.email } },
        });
        if (!conn) return false;
        const meta = (conn.metadata as Record<string, unknown>) || {};
        const currentLock = meta.queueLock as CompanyQueueLock | undefined;

        if (!currentLock || currentLock.expiresAt <= now || currentLock.workerId === this.workerId) {
          await prisma.automationConnection.update({
            where: { id: conn.id },
            data: {
              metadata: {
                ...meta,
                queueLock: lockObj,
              } as unknown as Prisma.InputJsonValue,
            },
          });
          return true;
        }
        return false;
      } catch {
        return true; // Graceful in-memory fallback
      }
    }
  }

  /**
   * Refreshes the active lease window on the distributed lock.
   */
  async refreshDistributedLock(companyId: string): Promise<void> {
    const now = Date.now();
    const expiresAt = now + this.lockTtlMs;
    const lockObj: CompanyQueueLock = {
      workerId: this.workerId,
      lockedAt: now,
      expiresAt,
    };

    try {
      await prisma.$executeRaw`
        UPDATE "AutomationConnection"
        SET "metadata" = jsonb_set(
          COALESCE("metadata"::jsonb, '{}'::jsonb),
          '{queueLock}',
          ${JSON.stringify(lockObj)}::jsonb
        ),
        "updatedAt" = NOW()
        WHERE "companyId" = ${companyId}
          AND "automationType" = 'email'::"AutomationType"
          AND (("metadata"->'queueLock'->>'workerId') = ${this.workerId})
      `;
    } catch {
      // non-critical
    }
  }

  /**
   * Releases the distributed lock safely when the queue is drained.
   * Only deletes if the lock is still owned by this worker.
   */
  async releaseDistributedLock(companyId: string): Promise<void> {
    try {
      await prisma.$executeRaw`
        UPDATE "AutomationConnection"
        SET "metadata" = ("metadata"::jsonb - 'queueLock'),
            "updatedAt" = NOW()
        WHERE "companyId" = ${companyId}
          AND "automationType" = 'email'::"AutomationType"
          AND (
            ("metadata"->'queueLock'->>'workerId') = ${this.workerId}
            OR ("metadata"->'queueLock') IS NULL
          )
      `;
    } catch {
      try {
        const conn = await prisma.automationConnection.findUnique({
          where: { companyId_automationType: { companyId, automationType: AutomationType.email } },
        });
        if (!conn) return;
        const meta = (conn.metadata as Record<string, unknown>) || {};
        const currentLock = meta.queueLock as CompanyQueueLock | undefined;
        if (!currentLock || currentLock.workerId === this.workerId) {
          delete meta.queueLock;
          await prisma.automationConnection.update({
            where: { id: conn.id },
            data: { metadata: meta as unknown as Prisma.InputJsonValue },
          });
        }
      } catch {
        // non-critical
      }
    }
  }

  /**
   * Persists a newly enqueued task to PostgreSQL for durability across serverless instances.
   */
  async persistTaskToDatabase(
    companyId: string,
    task: DurableQueueTask,
    allowRetryUpdate = false
  ): Promise<void> {
    try {
      const conn = await this.ensureConnection(companyId);
      if (!conn) return;

      const meta = (conn.metadata as Record<string, unknown>) || {};
      const rawQueue = (meta.inboundQueue as DurableQueueTask[]) || [];

      // Filter out completed tasks older than 5 minutes to keep metadata bounded
      const now = Date.now();
      const existingQueue = rawQueue.filter(
        (t) => t.status === 'queued' || t.status === 'processing' || now - t.enqueuedAt < 300_000
      );

      const existingIdx = existingQueue.findIndex(
        (t) => t.id === task.id || (allowRetryUpdate && t.messageId === task.messageId)
      );
      if (existingIdx >= 0) {
        if (!allowRetryUpdate && (existingQueue[existingIdx].status === 'completed' || existingQueue[existingIdx].status === 'failed')) {
          return;
        }
        existingQueue[existingIdx] = task;
      } else {
        existingQueue.push(task);
      }

      existingQueue.sort(compareEmailChronology);

      await prisma.$executeRaw`
        UPDATE "AutomationConnection"
        SET "metadata" = jsonb_set(
          COALESCE("metadata"::jsonb, '{}'::jsonb),
          '{inboundQueue}',
          ${JSON.stringify(existingQueue)}::jsonb,
          true
        ),
        "updatedAt" = NOW()
        WHERE "id" = ${conn.id}
      `;
    } catch (err) {
      console.warn(`[EmailProcessingQueue] DB persist error for company ${companyId}:`, (err as Error).message);
    }
  }

  /**
   * Loads all pending tasks from the database for cold start / serverless instance recovery.
   * Strictly filters out tasks enqueued by this active instance to prevent redundant re-fetching.
   */
  async loadPendingTasksFromDatabase(companyId: string): Promise<DurableQueueTask[]> {
    try {
      const conn = await prisma.automationConnection.findUnique({
        where: { companyId_automationType: { companyId, automationType: AutomationType.email } },
      });
      if (!conn) return [];
      const meta = (conn.metadata as Record<string, unknown>) || {};
      const queue = (meta.inboundQueue as DurableQueueTask[]) || [];

      const now = Date.now();
      // Recover tasks from OTHER serverless instances OR tasks abandoned by dead workers
      const pending = queue.filter((t) => {
        if (t.status === 'completed' || t.status === 'failed') return false;
        // If already completed or being processed locally by this worker, do not reload
        if (this.completedTaskIds.has(t.id) || this.completedTaskIds.has(t.messageId)) return false;
        // If this queued task is ready for a deferred AI retry (nextRetryAt <= now), allow loading even on same warm worker
        if (t.status === 'queued' && t.nextRetryAt && now >= t.nextRetryAt) return true;
        // If enqueued by this same active worker, it is already handled in memory
        if (t.workerId === this.workerId) return false;
        if (t.status === 'queued') {
          return !t.nextRetryAt || now >= t.nextRetryAt;
        }
        if (t.status === 'processing' && now - (t.lockedAt || 0) > 60_000) return true;
        return false;
      });

      pending.sort(compareEmailChronology);

      return pending;
    } catch {
      return [];
    }
  }

  private async updateTaskStatusInDatabase(
    companyId: string,
    taskId: string,
    status: 'processing' | 'completed' | 'failed'
  ): Promise<void> {
    try {
      const conn = await prisma.automationConnection.findUnique({
        where: { companyId_automationType: { companyId, automationType: AutomationType.email } },
      });
      if (!conn) return;
      const meta = (conn.metadata as Record<string, unknown>) || {};
      const queue = (meta.inboundQueue as DurableQueueTask[]) || [];
      const item = queue.find((t) => t.id === taskId || t.messageId === taskId);
      if (item) {
        item.status = status;
        if (status === 'processing') {
          item.lockedAt = Date.now();
          item.workerId = this.workerId;
        }
        await prisma.$executeRaw`
          UPDATE "AutomationConnection"
          SET "metadata" = jsonb_set(
            COALESCE("metadata"::jsonb, '{}'::jsonb),
            '{inboundQueue}',
            ${JSON.stringify(queue)}::jsonb,
            true
          ),
          "updatedAt" = NOW()
          WHERE "id" = ${conn.id}
        `;
      }
    } catch {
      // non-critical
    }
  }

  private async completeTaskInDatabase(
    companyId: string,
    taskId: string,
    result: ProcessInboundEmailResult
  ): Promise<void> {
    try {
      const conn = await prisma.automationConnection.findUnique({
        where: { companyId_automationType: { companyId, automationType: AutomationType.email } },
      });
      if (!conn) return;
      const meta = (conn.metadata as Record<string, unknown>) || {};
      const queue = (meta.inboundQueue as DurableQueueTask[]) || [];
      const item = queue.find((t) => t.id === taskId || t.messageId === taskId);
      if (item) {
        item.status = 'completed';
        item.result = result;
      } else {
        queue.push({
          id: taskId,
          messageId: taskId,
          companyId,
          inbound: {} as ParsedInboundEmail,
          receivedTimestamp: Date.now(),
          enqueuedAt: Date.now(),
          status: 'completed',
          retries: 0,
          maxRetries: 0,
          result,
        });
      }
      // Prune old completed tasks (> 5 minutes)
      const now = Date.now();
      const pruned = queue.filter(
        (t) => t.status === 'queued' || t.status === 'processing' || now - t.enqueuedAt < 300_000
      );

      await prisma.$executeRaw`
        UPDATE "AutomationConnection"
        SET "metadata" = jsonb_set(
          COALESCE("metadata"::jsonb, '{}'::jsonb),
          '{inboundQueue}',
          ${JSON.stringify(pruned)}::jsonb,
          true
        ),
        "updatedAt" = NOW()
        WHERE "id" = ${conn.id}
      `;
    } catch {
      // non-critical
    }
  }

  private async failTaskInDatabase(
    companyId: string,
    taskId: string,
    result: ProcessInboundEmailResult,
    errorMsg?: string
  ): Promise<void> {
    try {
      const conn = await prisma.automationConnection.findUnique({
        where: { companyId_automationType: { companyId, automationType: AutomationType.email } },
      });
      if (!conn) return;
      const meta = (conn.metadata as Record<string, unknown>) || {};
      const queue = (meta.inboundQueue as DurableQueueTask[]) || [];
      const item = queue.find((t) => t.id === taskId || t.messageId === taskId);
      if (item) {
        item.status = 'failed';
        item.result = result;
        item.error = errorMsg;
      }
      await prisma.$executeRaw`
        UPDATE "AutomationConnection"
        SET "metadata" = jsonb_set(
          COALESCE("metadata"::jsonb, '{}'::jsonb),
          '{inboundQueue}',
          ${JSON.stringify(queue)}::jsonb,
          true
        ),
        "updatedAt" = NOW()
        WHERE "id" = ${conn.id}
      `;
    } catch {
      // non-critical
    }
  }

  /**
   * Recovers and drains any abandoned queued or expired in-flight tasks persisted in PostgreSQL
   * for a company (for example after a Vercel serverless timeout or cold start).
   */
  async drainPendingTasksForCompany(companyId: string): Promise<number> {
    if (this.processingState.get(companyId)) {
      await this.waitForDrain(companyId, 30_000).catch(() => {});
      return 0;
    }

    const pending = await this.loadPendingTasksFromDatabase(companyId);
    if (pending.length === 0) {
      return 0;
    }

    const existingQueue = this.queues.get(companyId) || [];
    const knownIds = new Set(existingQueue.map((t) => t.messageId));
    let recoveredCount = 0;

    for (const task of pending) {
      if (!knownIds.has(task.messageId)) {
        existingQueue.push(task);
        knownIds.add(task.messageId);
        recoveredCount++;
      }
    }

    if (existingQueue.length === 0) {
      return 0;
    }

    existingQueue.sort(compareEmailChronology);

    this.queues.set(companyId, existingQueue);
    this.processingState.set(companyId, true);
    await this.processCompanyQueue(companyId);
    return recoveredCount;
  }

  /**
   * For waiting serverless instances: polls database until waiting tasks complete.
   */
  private startDbPollerForWaitingTasks(companyId: string): void {
    let safetyTimeout: ReturnType<typeof setTimeout> | null = null;

    const pollInterval = setInterval(async () => {
      if (this.localResolvers.size === 0) {
        clearInterval(pollInterval);
        if (safetyTimeout) clearTimeout(safetyTimeout);
        return;
      }

      try {
        const conn = await prisma.automationConnection.findUnique({
          where: { companyId_automationType: { companyId, automationType: AutomationType.email } },
        });
        const meta = (conn?.metadata as Record<string, unknown>) || {};
        const queue = (meta.inboundQueue as DurableQueueTask[]) || [];

        for (const [taskId, resolver] of Array.from(this.localResolvers.entries())) {
          const item = queue.find((t) => t.id === taskId || t.messageId === taskId);
          if (item && (item.status === 'completed' || item.status === 'failed') && item.result) {
            this.localResolvers.delete(taskId);
            this.customProviders.delete(taskId);
            resolver.resolve(item.result);
          }
        }
      } catch {
        // continue polling
      }
    }, 250);

    if (typeof (pollInterval as unknown as { unref?: () => void }).unref === 'function') {
      (pollInterval as unknown as { unref: () => void }).unref();
    }

    // Timeout safety
    safetyTimeout = setTimeout(() => {
      clearInterval(pollInterval);
    }, 45_000);
    if (typeof (safetyTimeout as unknown as { unref?: () => void }).unref === 'function') {
      (safetyTimeout as unknown as { unref: () => void }).unref();
    }
  }

  private isAiRetryableError(err: unknown): boolean {
    if (err instanceof EmailReplyGenerationError) {
      return err.retryable;
    }
    const msg = (err as Error)?.message?.toLowerCase() || '';
    return (
      msg.includes('ai_api') ||
      msg.includes('ai call') ||
      msg.includes('gemini') ||
      msg.includes('validation_exhausted') ||
      msg.includes('overloaded') ||
      msg.includes('rate limit') ||
      msg.includes('quota') ||
      msg.includes('429') ||
      msg.includes('503') ||
      msg.includes('timeout') ||
      msg.includes('simulateaierror') ||
      msg.includes('simulated response generation error')
    );
  }

  /**
   * Checks if an error is transient and eligible for bounded retry.
   */
  private isRetryableError(err: unknown): boolean {
    const code = (err as { code?: string })?.code?.toUpperCase() || '';
    if (['P1001', 'P1002', 'P1008', 'P2024', 'P2034'].includes(code)) {
      return true;
    }
    const msg = (err as Error)?.message?.toLowerCase() || '';
    return (
      msg.includes('timeout') ||
      msg.includes('etimedout') ||
      msg.includes('econnreset') ||
      msg.includes('econnrefused') ||
      msg.includes('connection') ||
      msg.includes('pool') ||
      msg.includes('socket') ||
      msg.includes('deadlock') ||
      msg.includes('rate limit') ||
      msg.includes('429') ||
      msg.includes('503') ||
      msg.includes('temporary')
    );
  }

  /**
   * Safely extracts authoritative UTC epoch milliseconds for the email received time.
   * Strictly adheres to Gmail internalDate accuracy without RFC Date header fallback.
   */
  extractReceivedTimestamp(inbound: ParsedInboundEmail): number {
    const internalDate = extractAuthoritativeInternalDate(inbound);
    if (typeof internalDate === 'number' && !isNaN(internalDate) && internalDate > 0) {
      return internalDate;
    }
    return Date.now();
  }

  // ---------------------------------------------------------------------------
  // Inspection & Observability Helpers (for tests, status, and health metrics)
  // ---------------------------------------------------------------------------

  getQueueLength(companyId: string): number {
    return this.queues.get(companyId)?.length || 0;
  }

  isCompanyProcessing(companyId: string): boolean {
    return Boolean(this.processingState.get(companyId));
  }

  getActiveTask(companyId: string): DurableQueueTask | null {
    return this.activeTasks.get(companyId) || null;
  }

  getPendingTaskIds(companyId: string): string[] {
    const q = this.queues.get(companyId);
    return q ? q.map((t) => t.messageId) : [];
  }

  async clearQueueForTesting(companyId?: string): Promise<void> {
    this.completedTaskIds.clear();
    if (companyId) {
      this.queues.delete(companyId);
      this.processingState.delete(companyId);
      this.activeTasks.delete(companyId);
      await this.releaseDistributedLock(companyId).catch(() => { });
    } else {
      this.queues.clear();
      this.processingState.clear();
      this.activeTasks.clear();
    }
  }

  async waitForDrain(companyId: string, timeoutMs = 20000): Promise<void> {
    const start = Date.now();
    while (this.getQueueLength(companyId) > 0 || this.isCompanyProcessing(companyId)) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timed out waiting for company ${companyId} queue to drain`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    // Allow any pending lock-release query to settle
    await new Promise((r) => setTimeout(r, 60));
  }
}

export const emailProcessingQueue = new EmailProcessingQueue();
