/**
 * aiRegenerationService.ts
 * 
 * FillFlow Phase 2.3.1 Gate 2:
 * Durable, concurrency-safe regeneration operations for AI approval drafts.
 * 
 * Invariants:
 * 1. Database-backed atomic claiming and BigInt lease generation fencing.
 * 2. Uses PostgreSQL time (clock_timestamp()) for all lease validity decisions.
 * 3. Idempotency enforced via database unique constraint on (companyId, approvalItemIdSnapshot, regenerationKey).
 * 4. Fenced compare-and-swap on approval draft state before promotion.
 * 5. External model generation performed outside of database transactions.
 * 6. Strict tenant isolation on companyId across all reads, writes, and foreign keys.
 * 7. Regeneration permitted ONLY for approval items with status === 'PENDING'.
 * 8. Audit retention: approvalItemIdSnapshot preserves immutable audit history after approval-item deletion;
 *    live approvalItemId nullifies via ON DELETE SET NULL without deleting operation records.
 */

import crypto from 'crypto';
import { Pool } from '@neondatabase/serverless';
import { getDbPool, prisma } from '@/lib/prisma';
import { regenerateDraftVariation } from '@/lib/ai/draftVariationEngine';
import { AiApprovalItem, DraftVariationStyle } from '@/lib/ai/approvalTypes';

export interface RegenerationRequestOptions {
  regenerationKey?: string;
  allowGeneratedFallback?: boolean;
  ownerToken?: string;
  leaseDurationMs?: number;
  // Test simulation hooks
  forceWorkerCrashBeforeModel?: boolean;
  forceWorkerCrashAfterModel?: boolean;
  mockModelFn?: (input: unknown) => Promise<string> | string;
}

export interface RegenerationOperationRecord {
  id: string;
  companyId: string;
  approvalItemIdSnapshot: string;
  approvalItemId: string | null;
  regenerationKey: string;
  requestHash: string;
  status: string;
  leaseExpiresAt: Date | null;
  leaseGeneration: bigint;
  ownerToken: string | null;
  baseDraftHash: string;
  resultDraftHash: string | null;
  resultDraftText: string | null;
  attemptCount: number;
  errorClass: string | null;
  errorMessage: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RegenerationResult {
  success: boolean;
  item?: AiApprovalItem;
  newVersion?: string;
  operation?: RegenerationOperationRecord;
  isDuplicate?: boolean;
  conflict?: boolean;
  error?: string;
  code?: string;
}

export interface DraftHashInput {
  currentDraft?: string | null;
  selectedVariation?: string | null;
  isEdited?: boolean | null;
  editedDraft?: string | null;
  variations?: Record<string, unknown> | string | null;
  regeneratedVersions?: unknown[] | string | null;
  companyInstruction?: string | null;
  latestCustomerMessage?: string | null;
  intent?: string | null;
  restrictedTopics?: string[] | null;
}

/**
 * Deterministically serializes any JavaScript value into a canonical structured string.
 * Guarantees:
 * 1. Primitive distinction: null, undefined, empty string, false, 0, and "null" produce distinct representations.
 * 2. Key canonicalization: Object keys are sorted lexicographically by Unicode code point at every level.
 * 3. Array order: Array element sequence is strictly preserved.
 * 4. Delimiter safety: All string values are wrapped in standard escaped JSON quotes.
 * 5. Unicode safety: UTF-8 encoding is fully preserved without lossy transformation.
 * 6. Rejects unsupported types (functions, symbols, non-finite numbers) to prevent ambiguous hashing.
 */
export function canonicalSerialize(val: unknown): string {
  if (val === null) return 'null';
  if (val === undefined) return '__undefined__';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) {
      throw new Error(`Cannot canonicalize non-finite number: ${val}`);
    }
    return String(val);
  }
  if (typeof val === 'bigint') {
    return val.toString() + 'n';
  }
  if (typeof val === 'string') {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return '[' + val.map((item) => canonicalSerialize(item)).join(',') + ']';
  }
  if (typeof val === 'object') {
    if (val instanceof Date) {
      return JSON.stringify(val.toISOString());
    }
    const record = val as Record<string, unknown>;
    const sortedKeys = Object.keys(record).sort();
    const entries: string[] = [];
    for (const key of sortedKeys) {
      entries.push(`${JSON.stringify(key)}:${canonicalSerialize(record[key])}`);
    }
    return '{' + entries.join(',') + '}';
  }
  throw new Error(`Unsupported type for canonical serialization: ${typeof val}`);
}

function parseIfJson(val: unknown): unknown {
  if (typeof val === 'string' && (val.startsWith('{') || val.startsWith('['))) {
    try {
      return JSON.parse(val);
    } catch {
      return val;
    }
  }
  return val;
}

/**
 * Computes deterministic SHA-256 hash of the approval draft's current mutable state
 * using canonical structured serialization.
 */
export function computeDraftHash(item: DraftHashInput): string {
  const variationsParsed = parseIfJson(item.variations);
  const regenVersionsParsed = parseIfJson(item.regeneratedVersions);

  const canonicalPayload = {
    companyInstruction: item.companyInstruction === undefined ? null : item.companyInstruction,
    currentDraft: item.currentDraft === undefined ? null : item.currentDraft,
    editedDraft: item.editedDraft === undefined ? null : item.editedDraft,
    intent: item.intent === undefined ? null : item.intent,
    isEdited: Boolean(item.isEdited),
    latestCustomerMessage: item.latestCustomerMessage === undefined ? null : item.latestCustomerMessage,
    regeneratedVersions: Array.isArray(regenVersionsParsed) ? regenVersionsParsed : [],
    restrictedTopics: Array.isArray(item.restrictedTopics) ? [...item.restrictedTopics].sort() : [],
    selectedVariation: item.selectedVariation === undefined ? null : item.selectedVariation,
    variations: (variationsParsed && typeof variationsParsed === 'object') ? variationsParsed : {},
  };

  const serialized = canonicalSerialize(canonicalPayload);
  return crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');
}

/**
 * Computes deterministic SHA-256 hash of the regeneration request payload
 * using canonical structured serialization.
 */
export function computeRequestHash(
  variationStyle: string,
  instructions?: string
): string {
  const canonicalPayload = {
    instructions: (instructions || '').trim(),
    variationStyle: (variationStyle || 'professional').trim(),
  };

  const serialized = canonicalSerialize(canonicalPayload);
  return crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');
}

function mapRowToOperation(row: Record<string, unknown>): RegenerationOperationRecord {
  return {
    id: String(row.id),
    companyId: String(row.companyId),
    approvalItemIdSnapshot: String(row.approvalItemIdSnapshot || row.approvalItemId),
    approvalItemId: row.approvalItemId ? String(row.approvalItemId) : null,
    regenerationKey: String(row.regenerationKey),
    requestHash: String(row.requestHash),
    status: String(row.status),
    leaseExpiresAt: row.leaseExpiresAt ? new Date(row.leaseExpiresAt as string | number | Date) : null,
    leaseGeneration: typeof row.leaseGeneration === 'bigint' ? row.leaseGeneration : BigInt(String(row.leaseGeneration || 0)),
    ownerToken: row.ownerToken ? String(row.ownerToken) : null,
    baseDraftHash: String(row.baseDraftHash),
    resultDraftHash: row.resultDraftHash ? String(row.resultDraftHash) : null,
    resultDraftText: row.resultDraftText ? String(row.resultDraftText) : null,
    attemptCount: Number(row.attemptCount || 0),
    errorClass: row.errorClass ? String(row.errorClass) : null,
    errorMessage: row.errorMessage ? String(row.errorMessage) : null,
    startedAt: row.startedAt ? new Date(row.startedAt as string | number | Date) : null,
    completedAt: row.completedAt ? new Date(row.completedAt as string | number | Date) : null,
    createdAt: new Date(row.createdAt as string | number | Date),
    updatedAt: new Date(row.updatedAt as string | number | Date),
  };
}

/**
 * Claims or retrieves an existing regeneration operation using database-backed atomic operations.
 */
export async function claimRegenerationOperation(params: {
  companyId: string;
  approvalItemId: string;
  approvalItemIdSnapshot?: string;
  regenerationKey: string;
  requestHash: string;
  baseDraftHash: string;
  ownerToken: string;
  leaseDurationMs?: number;
  pool?: Pool;
}): Promise<
  | { claimed: true; isNew: boolean; isTakeover?: boolean; operation: RegenerationOperationRecord }
  | { claimed: false; isDuplicate: true; status: 'SUCCEEDED'; operation: RegenerationOperationRecord }
  | { claimed: false; isDuplicate?: false; inProgress: true; error: string; code: 'CONCURRENT_CLAIM'; operation?: RegenerationOperationRecord }
  | { claimed: false; isDuplicate?: false; inProgress?: false; error: string; code: 'IDEMPOTENCY_CONFLICT' | 'TENANT_MISMATCH' | 'CLAIM_ERROR' }
> {
  const pool = params.pool || getDbPool();
  const leaseDurationMs = params.leaseDurationMs || 30000;
  const opId = `op_regen_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const approvalItemIdSnapshot = params.approvalItemIdSnapshot || params.approvalItemId;

  const client = await pool.connect();
  try {
    // 1. First attempt: Atomic insert with ON CONFLICT DO NOTHING
    const insertRes = await client.query(
      `
      INSERT INTO "AiRegenerationOperation" (
        "id",
        "companyId",
        "approvalItemIdSnapshot",
        "approvalItemId",
        "regenerationKey",
        "requestHash",
        "status",
        "leaseExpiresAt",
        "leaseGeneration",
        "ownerToken",
        "baseDraftHash",
        "attemptCount",
        "startedAt",
        "createdAt",
        "updatedAt"
      ) VALUES (
        $1, $2, $3, $4, $5, $6, 'CLAIMED',
        clock_timestamp() + ($7 || ' milliseconds')::interval,
        1, $8, $9, 1, clock_timestamp(), clock_timestamp(), clock_timestamp()
      )
      ON CONFLICT ("companyId", "approvalItemIdSnapshot", "regenerationKey") DO NOTHING
      RETURNING *;
      `,
      [
        opId,
        params.companyId,
        approvalItemIdSnapshot,
        params.approvalItemId,
        params.regenerationKey,
        params.requestHash,
        leaseDurationMs,
        params.ownerToken,
        params.baseDraftHash,
      ]
    );

    if (insertRes.rows.length > 0) {
      return {
        claimed: true,
        isNew: true,
        operation: mapRowToOperation(insertRes.rows[0]),
      };
    }

    // 2. Row already exists: Query existing operation state
    const existingRes = await client.query(
      `
      SELECT *,
        ("leaseExpiresAt" <= clock_timestamp()) AS is_lease_expired
      FROM "AiRegenerationOperation"
      WHERE "companyId" = $1
        AND "approvalItemIdSnapshot" = $2
        AND "regenerationKey" = $3;
      `,
      [params.companyId, approvalItemIdSnapshot, params.regenerationKey]
    );

    if (existingRes.rows.length === 0) {
      return {
        claimed: false,
        error: 'Failed to claim operation: race condition encountered.',
        code: 'CLAIM_ERROR',
      };
    }

    const existingRow = existingRes.rows[0];
    const existingOp = mapRowToOperation(existingRow);
    const isExpired = Boolean(existingRow.is_lease_expired);

    // Rule: Reused key with different request hash must fail clearly
    if (existingOp.requestHash !== params.requestHash) {
      return {
        claimed: false,
        error: 'Idempotency conflict: regenerationKey was previously used with a different request payload.',
        code: 'IDEMPOTENCY_CONFLICT',
      };
    }

    // Rule: Duplicate request after successful completion returns cached result
    if (existingOp.status === 'SUCCEEDED') {
      return {
        claimed: false,
        isDuplicate: true,
        status: 'SUCCEEDED',
        operation: existingOp,
      };
    }

    // Rule: Active unexpired lease cannot be taken over
    if (existingOp.status === 'CLAIMED' && !isExpired) {
      return {
        claimed: false,
        inProgress: true,
        error: `Operation is currently in progress under lease (token: ${existingOp.ownerToken || 'unknown'}).`,
        code: 'CONCURRENT_CLAIM',
        operation: existingOp,
      };
    }

    // Rule: Expired lease or FAILED status can be taken over atomically
    const currentGen = existingOp.leaseGeneration;
    const takeoverRes = await client.query(
      `
      UPDATE "AiRegenerationOperation"
      SET
        "status" = 'CLAIMED',
        "leaseGeneration" = "leaseGeneration" + 1,
        "ownerToken" = $1,
        "leaseExpiresAt" = clock_timestamp() + ($2 || ' milliseconds')::interval,
        "attemptCount" = "attemptCount" + 1,
        "startedAt" = clock_timestamp(),
        "updatedAt" = clock_timestamp()
      WHERE "id" = $3
        AND "companyId" = $4
        AND "approvalItemIdSnapshot" = $5
        AND "leaseGeneration" = $6
        AND (
          "status" = 'FAILED'
          OR ("status" = 'CLAIMED' AND "leaseExpiresAt" <= clock_timestamp())
        )
      RETURNING *;
      `,
      [
        params.ownerToken,
        leaseDurationMs,
        existingOp.id,
        params.companyId,
        approvalItemIdSnapshot,
        currentGen,
      ]
    );

    if (takeoverRes.rows.length === 1) {
      return {
        claimed: true,
        isNew: false,
        isTakeover: true,
        operation: mapRowToOperation(takeoverRes.rows[0]),
      };
    }

    // Takeover lost to concurrent worker
    return {
      claimed: false,
      inProgress: true,
      error: 'Takeover race lost: another worker claimed the expired lease.',
      code: 'CONCURRENT_CLAIM',
    };
  } finally {
    client.release();
  }
}

/**
 * Promotes a generated draft variation to AiApprovalItem with fenced lease validation
 * and compare-and-swap draft verification.
 */
export async function promoteRegenerationResult(params: {
  companyId: string;
  approvalItemId: string;
  operationId: string;
  heldGeneration: bigint;
  heldOwnerToken: string;
  baseDraftHash: string;
  newVersion: string;
  variationStyle: string;
  instructions?: string;
  pool?: Pool;
}): Promise<
  | { success: true; operation: RegenerationOperationRecord; updatedItem: AiApprovalItem }
  | { success: false; conflict: true; error: string; code: 'DRAFT_CONFLICT' }
  | { success: false; conflict?: false; error: string; code: 'STALE_LEASE' | 'STALE_WORKER' | 'LEASE_EXPIRED' | 'INVALID_STATUS' | 'NOT_FOUND' | 'ITEM_DELETED' | 'PROMOTION_FAILED' }
> {
  const pool = params.pool || getDbPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // 1. Verify lease fencing on AiRegenerationOperation
    const opRes = await client.query(
      `
      SELECT *,
        ("leaseExpiresAt" > clock_timestamp()) AS is_lease_valid
      FROM "AiRegenerationOperation"
      WHERE "id" = $1
        AND "companyId" = $2
      FOR UPDATE;
      `,
      [params.operationId, params.companyId]
    );

    if (opRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return {
        success: false,
        error: `Regeneration operation ${params.operationId} not found.`,
        code: 'NOT_FOUND',
      };
    }

    const opRow = opRes.rows[0];
    const opRecord = mapRowToOperation(opRow);
    const isLeaseValid = Boolean(opRow.is_lease_valid);

    // Check if the live approval item has been deleted
    if (opRecord.approvalItemId === null) {
      await client.query('ROLLBACK');
      return {
        success: false,
        error: 'Underlying approval item has been deleted; draft promotion aborted.',
        code: 'ITEM_DELETED',
      };
    }

    // Stale worker lease generation check
    if (opRecord.leaseGeneration !== params.heldGeneration) {
      await client.query('ROLLBACK');
      return {
        success: false,
        error: `Stale worker: lease generation mismatch (current: ${opRecord.leaseGeneration}, held: ${params.heldGeneration}).`,
        code: 'STALE_LEASE',
      };
    }

    // Stale worker owner token check
    if (opRecord.ownerToken !== params.heldOwnerToken) {
      await client.query('ROLLBACK');
      return {
        success: false,
        error: 'Stale worker: owner token mismatch.',
        code: 'STALE_WORKER',
      };
    }

    // Lease expiration check via PostgreSQL clock_timestamp()
    if (!isLeaseValid) {
      await client.query('ROLLBACK');
      return {
        success: false,
        error: 'Operation lease has expired according to database clock.',
        code: 'LEASE_EXPIRED',
      };
    }

    // 2. Lock and inspect AiApprovalItem
    const itemRes = await client.query(
      `
      SELECT *
      FROM "AiApprovalItem"
      WHERE "id" = $1
        AND "companyId" = $2
      FOR UPDATE;
      `,
      [params.approvalItemId, params.companyId]
    );

    if (itemRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return {
        success: false,
        error: `Approval item ${params.approvalItemId} not found or unauthorized for company ${params.companyId}.`,
        code: 'NOT_FOUND',
      };
    }

    const itemRow = itemRes.rows[0];

    // Rule: Regeneration allowed ONLY for PENDING items
    if (itemRow.status !== 'PENDING') {
      await client.query('ROLLBACK');
      return {
        success: false,
        error: `Cannot regenerate draft for an item with status ${itemRow.status}.`,
        code: 'INVALID_STATUS',
      };
    }

    // 3. Compare-and-Swap: Verify approval draft state has not changed concurrently
    const currentDraftHash = computeDraftHash({
      currentDraft: itemRow.currentDraft as string,
      selectedVariation: itemRow.selectedVariation as string,
      isEdited: itemRow.isEdited as boolean,
      editedDraft: itemRow.editedDraft as string | null,
      variations: itemRow.variations as Record<string, unknown>,
      regeneratedVersions: itemRow.regeneratedVersions as unknown[],
      companyInstruction: itemRow.companyInstruction as string | null,
      latestCustomerMessage: itemRow.latestCustomerMessage as string | null,
      intent: itemRow.intent as string | null,
      restrictedTopics: itemRow.restrictedTopics as string[] | null,
    });

    if (currentDraftHash !== params.baseDraftHash) {
      // Draft changed concurrently! Mark operation as CONFLICT and abort draft overwrite.
      await client.query(
        `
        UPDATE "AiRegenerationOperation"
        SET
          "status" = 'CONFLICT',
          "errorClass" = 'DRAFT_CONFLICT',
          "errorMessage" = 'Approval draft state changed concurrently before promotion.',
          "updatedAt" = clock_timestamp()
        WHERE "id" = $1
          AND "leaseGeneration" = $2
          AND "ownerToken" = $3;
        `,
        [params.operationId, params.heldGeneration, params.heldOwnerToken]
      );

      await client.query('COMMIT');
      return {
        success: false,
        conflict: true,
        error: 'Approval draft changed concurrently. A fresh regeneration request is required.',
        code: 'DRAFT_CONFLICT',
      };
    }

    // 4. Draft state matches: Build updated approval item structures
    const normalizedStyle = params.variationStyle === 'warm' ? 'relationship' : params.variationStyle;
    const existingVariations = (typeof itemRow.variations === 'object' && itemRow.variations !== null)
      ? (itemRow.variations as Record<string, string>)
      : {};

    const updatedVariations = {
      ...existingVariations,
      [normalizedStyle]: params.newVersion,
    };
    if (normalizedStyle === 'relationship') {
      updatedVariations.warm = params.newVersion;
    }

    const existingRegenList = Array.isArray(itemRow.regeneratedVersions)
      ? (itemRow.regeneratedVersions as Array<Record<string, unknown>>)
      : [];

    const nowIso = new Date().toISOString();
    const newRegenEntry = {
      id: `reg_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      style: normalizedStyle,
      text: params.newVersion,
      content: params.newVersion,
      timestamp: nowIso,
    };

    const updatedRegenList = [...existingRegenList, newRegenEntry];

    // Determine currentDraft update
    let newCurrentDraft = itemRow.currentDraft as string;
    let newIsEdited = Boolean(itemRow.isEdited);
    let newEditedDraft = itemRow.editedDraft as string | null;

    if (itemRow.selectedVariation === normalizedStyle || itemRow.selectedVariation === params.variationStyle) {
      newCurrentDraft = params.newVersion;
      newIsEdited = false;
      newEditedDraft = null;
    }

    const existingTimeline = Array.isArray(itemRow.activityTimeline)
      ? (itemRow.activityTimeline as Array<Record<string, unknown>>)
      : [];

    const updatedTimeline = [
      ...existingTimeline,
      {
        id: `act_${Date.now()}_regen`,
        timestamp: nowIso,
        step: 'Draft Regenerated',
        details: `Regenerated ${normalizedStyle} wording while strictly preserving factual constraints`,
        status: 'success',
      },
    ];

    const newInstruction = (params.instructions && params.instructions.trim().length > 0)
      ? params.instructions.trim()
      : (itemRow.companyInstruction as string | null);

    // 5. Update AiApprovalItem
    const updateItemRes = await client.query(
      `
      UPDATE "AiApprovalItem"
      SET
        "currentDraft" = $1,
        "variations" = $2::jsonb,
        "selectedVariation" = $3,
        "isEdited" = $4,
        "editedDraft" = $5,
        "regeneratedVersions" = $6::jsonb,
        "activityTimeline" = $7::jsonb,
        "companyInstruction" = $8,
        "updatedAt" = clock_timestamp()
      WHERE "id" = $9
        AND "companyId" = $10
        AND "status" = 'PENDING'
      RETURNING *;
      `,
      [
        newCurrentDraft,
        JSON.stringify(updatedVariations),
        itemRow.selectedVariation,
        newIsEdited,
        newEditedDraft,
        JSON.stringify(updatedRegenList),
        JSON.stringify(updatedTimeline),
        newInstruction,
        params.approvalItemId,
        params.companyId,
      ]
    );

    if (updateItemRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return {
        success: false,
        error: 'Failed to update approval item: item status changed or concurrent conflict.',
        code: 'PROMOTION_FAILED',
      };
    }

    // 6. Update AiRegenerationOperation to SUCCEEDED
    const resultHash = crypto.createHash('sha256').update(params.newVersion).digest('hex');
    const updateOpRes = await client.query(
      `
      UPDATE "AiRegenerationOperation"
      SET
        "status" = 'SUCCEEDED',
        "resultDraftHash" = $1,
        "resultDraftText" = $2,
        "completedAt" = clock_timestamp(),
        "updatedAt" = clock_timestamp()
      WHERE "id" = $3
        AND "companyId" = $4
        AND "leaseGeneration" = $5
        AND "ownerToken" = $6
      RETURNING *;
      `,
      [
        resultHash,
        params.newVersion,
        params.operationId,
        params.companyId,
        params.heldGeneration,
        params.heldOwnerToken,
      ]
    );

    if (updateOpRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return {
        success: false,
        error: 'Ownership lost: lease generation mismatch during final commit.',
        code: 'STALE_LEASE',
      };
    }

    await client.query('COMMIT');

    const updatedItemRow = updateItemRes.rows[0];
    const mappedUpdatedItem = mapDbApprovalItem(updatedItemRow);
    const mappedUpdatedOp = mapRowToOperation(updateOpRes.rows[0]);

    return {
      success: true,
      operation: mappedUpdatedOp,
      updatedItem: mappedUpdatedItem,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Retrieves an operation record by its unique idempotency identity (companyId, approvalItemIdSnapshot, regenerationKey).
 * Used for recovery from ambiguous client-side network commits.
 */
export async function getRegenerationOperation(
  companyId: string,
  approvalItemId: string,
  regenerationKey: string,
  pool?: Pool
): Promise<RegenerationOperationRecord | null> {
  const p = pool || getDbPool();
  const client = await p.connect();
  try {
    const res = await client.query(
      `
      SELECT *
      FROM "AiRegenerationOperation"
      WHERE "companyId" = $1
        AND "approvalItemIdSnapshot" = $2
        AND "regenerationKey" = $3;
      `,
      [companyId, approvalItemId, regenerationKey]
    );

    if (res.rows.length === 0) return null;
    return mapRowToOperation(res.rows[0]);
  } finally {
    client.release();
  }
}

/**
 * Executes a complete durable, concurrency-safe regeneration request for an approval item draft.
 */
export async function executeRegenerationOperation(
  companyId: string,
  itemId: string,
  variationStyle: DraftVariationStyle,
  instructions?: string,
  options?: RegenerationRequestOptions
): Promise<RegenerationResult> {
  // Reject missing key if caller explicitly forbids fallback generation (e.g. public HTTP route)
  if (!options?.regenerationKey && options?.allowGeneratedFallback === false) {
    return {
      success: false,
      error: 'Missing required regeneration idempotency key.',
      code: 'MISSING_KEY',
    };
  }

  // 1. Tenant-scoped read of AiApprovalItem from DB
  const rawItem = await prisma.aiApprovalItem.findUnique({
    where: { id: itemId },
  });

  if (!rawItem || rawItem.companyId !== companyId) {
    return {
      success: false,
      error: `Approval item ${itemId} not found or unauthorized for company ${companyId}`,
      code: 'NOT_FOUND',
    };
  }

  // Rule: Regeneration allowed ONLY for PENDING items
  if (rawItem.status !== 'PENDING') {
    return {
      success: false,
      error: `Cannot regenerate draft for an item with status ${rawItem.status}`,
      code: 'INVALID_STATUS',
    };
  }

  // 2. Capture deterministic base-draft hash using canonical structured serialization
  const baseDraftHash = computeDraftHash({
    currentDraft: rawItem.currentDraft,
    selectedVariation: rawItem.selectedVariation,
    isEdited: rawItem.isEdited,
    editedDraft: rawItem.editedDraft,
    variations: rawItem.variations as Record<string, unknown>,
    regeneratedVersions: rawItem.regeneratedVersions as unknown[],
    companyInstruction: rawItem.companyInstruction,
    latestCustomerMessage: rawItem.latestCustomerMessage,
    intent: rawItem.intent,
    restrictedTopics: rawItem.restrictedTopics as string[],
  });

  // 3. Compute request hash and resolve regenerationKey
  const regenerationKey = options?.regenerationKey ||
    `regen_int_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;

  const requestHash = computeRequestHash(variationStyle, instructions);
  const ownerToken = options?.ownerToken ||
    `worker_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;

  // 4. Database-backed atomic claim and lease fencing
  const claimResult = await claimRegenerationOperation({
    companyId,
    approvalItemId: itemId,
    approvalItemIdSnapshot: itemId,
    regenerationKey,
    requestHash,
    baseDraftHash,
    ownerToken,
    leaseDurationMs: options?.leaseDurationMs,
  });

  if (!claimResult.claimed) {
    // Duplicate completed request -> return cached result
    if (claimResult.isDuplicate && claimResult.status === 'SUCCEEDED') {
      const currentItem = await prisma.aiApprovalItem.findUnique({ where: { id: itemId } });
      return {
        success: true,
        isDuplicate: true,
        item: currentItem ? mapDbApprovalItem(currentItem as unknown as Record<string, unknown>) : undefined,
        newVersion: claimResult.operation.resultDraftText || undefined,
        operation: claimResult.operation,
      };
    }

    return {
      success: false,
      error: 'error' in claimResult ? claimResult.error : 'Claim failed',
      code: 'code' in claimResult ? claimResult.code : 'CLAIM_ERROR',
      operation: 'operation' in claimResult ? claimResult.operation : undefined,
    };
  }

  const operation = claimResult.operation;

  // Test simulation hook: Worker failure before model generation
  if (options?.forceWorkerCrashBeforeModel) {
    return {
      success: false,
      error: 'Simulated worker crash before model generation',
      code: 'WORKER_CRASH_BEFORE_MODEL',
      operation,
    };
  }

  // 5. External model generation (strictly outside database transaction)
  const normalizedStyle = variationStyle === 'warm' ? 'relationship' : variationStyle;
  const variationsObj = (rawItem.variations as Record<string, string>) || {};
  const currentStyleText = variationsObj[normalizedStyle] || rawItem.currentDraft;

  let newVersion: string;
  if (options?.mockModelFn) {
    newVersion = await options.mockModelFn({
      currentVariationText: currentStyleText,
      style: normalizedStyle,
      instructions: instructions || rawItem.companyInstruction || undefined,
      intent: rawItem.intent,
      restrictedTopics: rawItem.restrictedTopics,
      customerMessage: rawItem.latestCustomerMessage,
    });
  } else {
    newVersion = regenerateDraftVariation({
      currentVariationText: currentStyleText,
      style: normalizedStyle,
      instructions: instructions || rawItem.companyInstruction || undefined,
      intent: rawItem.intent,
      restrictedTopics: rawItem.restrictedTopics,
      customerMessage: rawItem.latestCustomerMessage,
    });
  }

  // Test simulation hook: Worker failure after model generation but before persistence
  if (options?.forceWorkerCrashAfterModel) {
    return {
      success: false,
      error: 'Simulated worker crash after model generation but before persistence',
      code: 'WORKER_CRASH_AFTER_MODEL',
      operation,
    };
  }

  // 6. Fenced result persistence and compare-and-swap promotion
  const promotion = await promoteRegenerationResult({
    companyId,
    approvalItemId: itemId,
    operationId: operation.id,
    heldGeneration: operation.leaseGeneration,
    heldOwnerToken: ownerToken,
    baseDraftHash: operation.baseDraftHash,
    newVersion,
    variationStyle,
    instructions,
  });

  if (!promotion.success) {
    return {
      success: false,
      conflict: promotion.conflict,
      error: promotion.error,
      code: promotion.code,
      operation,
    };
  }

  return {
    success: true,
    item: promotion.updatedItem,
    newVersion,
    operation: promotion.operation,
  };
}

function mapDbApprovalItem(row: Record<string, unknown>): AiApprovalItem {
  return {
    id: String(row.id),
    companyId: String(row.companyId),
    leadId: (row.leadId as string) || (row.leadIdSnapshot as string) || 'UNKNOWN_LEAD',
    gmailThreadId: (row.gmailThreadId as string) || undefined,
    inboundMessageId: String(row.inboundMessageId || row.id),
    customerName: String(row.customerNameSnapshot || 'Unknown'),
    customerEmail: String(row.customerEmailSnapshot || 'unknown@example.com'),
    subject: String(row.subject || 'No Subject'),
    latestCustomerMessage: String(row.latestCustomerMessage || ''),
    conversationHistory: (row.conversationHistory as AiApprovalItem['conversationHistory']) || [],
    intent: String(row.intent || 'GENERAL_INQUIRY'),
    riskLevel: row.riskLevel as AiApprovalItem['riskLevel'],
    permissionDecision: row.permissionDecision as AiApprovalItem['permissionDecision'],
    restrictedTopics: (row.restrictedTopics as string[]) || [],
    whyApprovalRequired: (row.whyApprovalRequired as string[]) || [],
    currentTurnRequirements: (row.currentTurnRequirements as AiApprovalItem['currentTurnRequirements']) || [],
    commercialTermsDetected: (row.commercialTermsDetected as string[]) || [],
    updatedOverrides: (row.updatedOverrides as AiApprovalItem['updatedOverrides']) || [],
    customerHoldingResponse: (row.customerHoldingResponse as string) || undefined,
    holdingResponseSent: Boolean(row.holdingResponseSent),
    holdingResponseSentAt: row.holdingResponseSentAt ? new Date(row.holdingResponseSentAt as string | Date).toISOString() : undefined,
    holdingOutboundMessageId: (row.holdingOutboundMessageId as string) || undefined,
    variations: row.variations as AiApprovalItem['variations'],
    selectedVariation: row.selectedVariation as AiApprovalItem['selectedVariation'],
    regeneratedVersions: (row.regeneratedVersions as AiApprovalItem['regeneratedVersions']) || [],
    currentDraft: String(row.currentDraft || ''),
    originalAiDraft: String(row.originalAiDraft || ''),
    editedDraft: (row.editedDraft as string) || undefined,
    isEdited: Boolean(row.isEdited),
    companyInstruction: (row.companyInstruction as string) || undefined,
    status: row.status as AiApprovalItem['status'],
    sendLockStatus: (row.sendLockStatus as string) || 'IDLE',
    activeSendAttemptId: (row.activeSendAttemptId as string) || undefined,
    rejectionReason: (row.rejectionReason as string) || undefined,
    approvedBy: (row.approvedBy as string) || undefined,
    approvedAt: row.approvedAt ? new Date(row.approvedAt as string | Date).toISOString() : undefined,
    sentAt: row.sentAt ? new Date(row.sentAt as string | Date).toISOString() : undefined,
    outboundMessageId: (row.outboundMessageId as string) || undefined,
    policySnapshot: (row.policySnapshot as Record<string, unknown> | string[]) || undefined,
    finalSentMessage: (row.finalSentMessage as string) || undefined,
    validationResult: (row.validationResult as AiApprovalItem['validationResult']) || undefined,
    knowledgeSaved: Boolean(row.knowledgeSaved),
    activityTimeline: (row.activityTimeline as AiApprovalItem['activityTimeline']) || [],
    inReplyTo: (row.inReplyTo as string) || undefined,
    references: (row.references as string) || undefined,
    createdAt: new Date(row.createdAt as string | Date).toISOString(),
    updatedAt: new Date(row.updatedAt as string | Date).toISOString(),
  };
}
