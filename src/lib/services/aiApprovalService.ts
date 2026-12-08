import { prisma } from '@/lib/prisma';
import crypto from 'crypto';
import { AutomationType, ConnectionStatus, Prisma } from '@prisma/client';
import {
  AiApprovalItem,
  ApprovalStatus,
  DraftVariationStyle,
  CreateApprovalItemInput,
  SendApprovalItemResult,
} from '@/lib/ai/approvalTypes';
import {
  generateDraftVariations,
  regenerateDraftVariation,
  generateDraftsFromCompanyInstruction,
} from '@/lib/ai/draftVariationEngine';
import { validateCustomerResponse, ResponseValidationResult } from '@/lib/ai/responseValidator';
import { reserveEmailQuota, commitEmailQuota, releaseEmailQuota } from './emailQuotaService';
import { EmailProvider, SendEmailResult } from './email/EmailProvider';
import { GoogleProvider } from './email/GoogleProvider';
import { getGoogleProviderForCompany } from './email/emailProviderFactory';
import { hasOutboundReplyAlreadyBeenSent } from './email/emailInboundService';
import { IMMUTABLE_OUTBOUND_SAFETY_PATTERNS } from '@/lib/ai/permissionEngine';
import {
  AIActivityLogEntry,
  RiskLevel,
  PermissionDecision,
  CompanyPermissionConfig,
  ApprovalModeEligibilityResult,
  PermissionEvaluationResult,
} from '@/lib/ai/permissionTypes';
import { getCompanyPermissionConfig } from './companyPermissionService';
import { ResponseSynthesisResult } from '@/lib/ai/responseSynthesisEngine';
import {
  parseCompanyInstruction,
  validateDraftAgainstCompanyInstruction,
} from '@/lib/ai/companyInstructionParser';
import {
  validateCommercialClaims,
  sanitizeCommercialClaimsInDraft,
} from '@/lib/ai/commercialClaimValidator';
import {
  executeRegenerationOperation,
  RegenerationRequestOptions,
  RegenerationResult,
} from './aiRegenerationService';
import { requireAutomationAccess } from './automationAccessService';
import { sendWhatsAppTextMessage } from '@/lib/whatsapp';

// Fast in-memory cache for approval items, dual-persisted to AutomationConnection.metadata.approvalQueue
const memoryApprovalQueue = new Map<string, AiApprovalItem>();

// In-flight sending tracker to strictly prevent concurrent double-sends
const inFlightSendingItems = new Set<string>();

export function resetMemoryApprovalQueue(): void {
  memoryApprovalQueue.clear();
  inFlightSendingItems.clear();
}

/**
 * Resolves the authoritative communication channel for an approval item from trusted persisted metadata.
 * Strictly prevents inferring channel from untrusted request parameters.
 */
export async function resolveItemChannel(
  item: AiApprovalItem,
  companyId: string
): Promise<'email' | 'whatsapp'> {
  // 1. Explicit item property
  if (item.channel === 'whatsapp' || item.channel === 'email') {
    return item.channel;
  }

  // 2. Persisted policySnapshot metadata
  if (item.policySnapshot && typeof item.policySnapshot === 'object' && !Array.isArray(item.policySnapshot)) {
    const metaChannel = (item.policySnapshot as Record<string, unknown>).channel;
    if (metaChannel === 'whatsapp' || metaChannel === 'email') {
      return metaChannel;
    }
  }

  // 3. Database Lead record check (trusted relational source)
  if (item.leadId) {
    try {
      const lead = await prisma.lead.findUnique({
        where: { id: item.leadId },
        select: { channel: true, companyId: true },
      });
      if (lead && lead.companyId === companyId) {
        if (lead.channel === 'whatsapp') return 'whatsapp';
        if (lead.channel === 'email') return 'email';
      }
    } catch {}
  }

  // 4. Invariant fallback based on transport properties
  if (item.gmailThreadId) return 'email';
  if (item.customerEmail && item.customerEmail.includes('@')) return 'email';
  if (item.customerEmail && (item.customerEmail.startsWith('+') || /^\d+$/.test(item.customerEmail.replace(/[\s-]/g, '')))) return 'whatsapp';
  if (item.subject?.toLowerCase().includes('whatsapp')) return 'whatsapp';

  return 'email';
}

/**
 * Creates and queues a new AI approval item.
 */
export async function createApprovalItem(input: CreateApprovalItemInput): Promise<AiApprovalItem> {
  const itemId = `appr_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const now = new Date().toISOString();

  // Authoritatively derive channel from input invariants
  const resolvedChannel: 'email' | 'whatsapp' = input.channel
    ? input.channel
    : (input.customerEmail?.startsWith('+') || input.subject?.toLowerCase().includes('whatsapp'))
    ? 'whatsapp'
    : 'email';

  const authContext = {
    companyInstruction: input.companyInstruction,
    updatedOverrides: input.updatedOverrides,
    restrictedTopics: input.restrictedTopics,
    allowedCalculatedPriceTokens: input.allowedCalculatedPriceTokens,
  };

  // If variations were not precomputed, generate them dynamically
  const rawVariations = input.variations || generateDraftVariations({
    messageText: input.latestCustomerMessage,
    baseDraft: input.baseDraft,
    companyContext: input.companyName ? { companyId: input.companyId, name: input.companyName } : undefined,
    restrictedTopics: input.restrictedTopics,
    intent: input.intent,
    companyInstruction: input.companyInstruction,
    updatedOverrides: input.updatedOverrides,
    allowedCalculatedPriceTokens: input.allowedCalculatedPriceTokens,
  });

  // Deterministically inspect all generated variations before presenting them
  const variations = {
    professional: sanitizeCommercialClaimsInDraft(rawVariations.professional, input.latestCustomerMessage, authContext),
    relationship: sanitizeCommercialClaimsInDraft(rawVariations.relationship, input.latestCustomerMessage, authContext),
    warm: sanitizeCommercialClaimsInDraft(rawVariations.warm || rawVariations.relationship, input.latestCustomerMessage, authContext),
    concise: sanitizeCommercialClaimsInDraft(rawVariations.concise, input.latestCustomerMessage, authContext),
  };

  const selectedVariation: DraftVariationStyle = 'professional';
  const currentDraft = variations.professional;
  const originalAiDraft = variations.professional;

  const initialStatus: ApprovalStatus = input.permissionDecision === 'BLOCKED' ? 'BLOCKED' : 'PENDING';

  const defaultTimeline: AIActivityLogEntry[] = [
    {
      id: `act_${Date.now()}_1`,
      timestamp: now,
      step: 'Email Received',
      details: `Inbound customer inquiry analyzed (Intent: ${input.intent})`,
      status: 'success' as const,
    },
    {
      id: `act_${Date.now()}_2`,
      timestamp: now,
      step: 'Permission Evaluation',
      details: `Assigned Risk: ${input.riskLevel}, Decision: ${input.permissionDecision}`,
      status: input.permissionDecision === 'BLOCKED' ? ('error' as const) : ('warning' as const),
    },
    {
      id: `act_${Date.now()}_3`,
      timestamp: now,
      step: 'Draft Variations Generated',
      details: 'Generated 3 response options: Professional, Warm, and Concise (commercially verified)',
      status: 'success' as const,
    },
  ];

  if (input.holdingResponseSent) {
    defaultTimeline.push({
      id: `act_${Date.now()}_4`,
      timestamp: now,
      step: 'Holding Response Dispatched',
      details: 'Sent customer holding response acknowledging receipt without committing to terms',
      status: 'success' as const,
    });
  }

  defaultTimeline.push({
    id: `act_${Date.now()}_5`,
    timestamp: now,
    step: input.permissionDecision === 'BLOCKED' ? 'Blocked by Policy' : 'Awaiting Company Approval',
    details: input.permissionDecision === 'BLOCKED'
      ? 'Placed in blocked queue: inquiry contains commitments requiring manual platform authorization'
      : 'Placed in company queue for review, draft selection, or custom editing',
    status: input.permissionDecision === 'BLOCKED' ? ('error' as const) : ('pending' as const),
  });

  const item: AiApprovalItem = {
    id: itemId,
    companyId: input.companyId,
    channel: resolvedChannel,
    leadId: input.leadId,
    gmailThreadId: input.gmailThreadId,
    inboundMessageId: input.inboundMessageId,
    customerName: input.customerName,
    customerEmail: input.customerEmail,
    customerCompanyName: input.customerCompanyName,
    subject: input.subject,
    latestCustomerMessage: input.latestCustomerMessage,
    conversationHistory: input.conversationHistory || [],
    intent: input.intent,
    riskLevel: input.riskLevel,
    permissionDecision: input.permissionDecision,
    restrictedTopics: input.restrictedTopics,
    whyApprovalRequired: input.whyApprovalRequired,
    currentTurnRequirements: input.currentTurnRequirements || [],
    commercialTermsDetected: input.commercialTermsDetected || [],
    updatedOverrides: input.updatedOverrides || [],
    customerHoldingResponse: input.customerHoldingResponse,
    holdingResponseSent: Boolean(input.holdingResponseSent),
    holdingResponseSentAt: input.holdingResponseSent ? now : undefined,
    holdingOutboundMessageId: input.holdingOutboundMessageId,
    variations: {
      professional: variations.professional,
      relationship: variations.relationship,
      warm: variations.relationship,
      concise: variations.concise,
    },
    selectedVariation,
    currentDraft,
    originalAiDraft,
    regeneratedVersions: [],
    isEdited: false,
    companyInstruction: input.companyInstruction,
    status: initialStatus,
    sendLockStatus: 'IDLE',
    policySnapshot: {
      channel: resolvedChannel,
      restrictedTopics: input.restrictedTopics,
    },
    validationResult: input.validationResult,
    activityTimeline: input.activityTimeline || defaultTimeline,
    inReplyTo: input.inReplyTo || input.inboundMessageId,
    references: input.references || input.inboundMessageId,
    createdAt: now,
    updatedAt: now,
  };

  // Persist across memory, relational AiApprovalItem table, and AutomationConnection metadata
  await saveApprovalItem(item);

  return item;
}

/**
 * Retrieves a single approval item by ID with company isolation enforcement.
 * Checks authoritative PostgreSQL relational record first, falling back to memory queue.
 */
export async function getApprovalItem(
  companyId: string,
  itemId: string
): Promise<AiApprovalItem | null> {
  try {
    const dbRelational = await prisma.aiApprovalItem.findUnique({
      where: { id: itemId },
    });
    if (dbRelational) {
      if (dbRelational.companyId !== companyId) {
        return null; // Company isolation: forbidden
      }
      const rawPolicy = dbRelational.policySnapshot as Record<string, unknown> | null;
      const metaChannel = rawPolicy && typeof rawPolicy === 'object' && !Array.isArray(rawPolicy) ? (rawPolicy.channel as string) : undefined;
      const resolvedChannel: 'email' | 'whatsapp' = metaChannel === 'whatsapp' || metaChannel === 'email'
        ? metaChannel
        : dbRelational.gmailThreadId
        ? 'email'
        : dbRelational.customerEmailSnapshot?.startsWith('+')
        ? 'whatsapp'
        : 'email';

      const mapped: AiApprovalItem = {
        id: dbRelational.id,
        companyId: dbRelational.companyId,
        channel: resolvedChannel,
        leadId: dbRelational.leadId || dbRelational.leadIdSnapshot,
        gmailThreadId: dbRelational.gmailThreadId || undefined,
        inboundMessageId: dbRelational.inboundMessageId,
        customerName: dbRelational.customerNameSnapshot,
        customerEmail: dbRelational.customerEmailSnapshot,
        subject: dbRelational.subject,
        latestCustomerMessage: dbRelational.latestCustomerMessage,
        conversationHistory: (dbRelational.conversationHistory as unknown as AiApprovalItem['conversationHistory']) || [],
        intent: dbRelational.intent,
        riskLevel: dbRelational.riskLevel as RiskLevel,
        permissionDecision: dbRelational.permissionDecision as PermissionDecision,
        restrictedTopics: dbRelational.restrictedTopics,
        whyApprovalRequired: dbRelational.whyApprovalRequired,
        currentTurnRequirements: (dbRelational.currentTurnRequirements as unknown as AiApprovalItem['currentTurnRequirements']) || [],
        commercialTermsDetected: dbRelational.commercialTermsDetected,
        updatedOverrides: (dbRelational.updatedOverrides as unknown as AiApprovalItem['updatedOverrides']) || [],
        customerHoldingResponse: dbRelational.customerHoldingResponse || undefined,
        holdingResponseSent: dbRelational.holdingResponseSent,
        holdingResponseSentAt: dbRelational.holdingResponseSentAt?.toISOString(),
        holdingOutboundMessageId: dbRelational.holdingOutboundMessageId || undefined,
        variations: dbRelational.variations as unknown as AiApprovalItem['variations'],
        selectedVariation: dbRelational.selectedVariation as DraftVariationStyle,
        regeneratedVersions: (dbRelational.regeneratedVersions as unknown as AiApprovalItem['regeneratedVersions']) || [],
        currentDraft: dbRelational.currentDraft,
        originalAiDraft: dbRelational.originalAiDraft,
        editedDraft: dbRelational.editedDraft || undefined,
        isEdited: dbRelational.isEdited,
        companyInstruction: dbRelational.companyInstruction || undefined,
        status: dbRelational.status as ApprovalStatus,
        sendLockStatus: dbRelational.sendLockStatus,
        activeSendAttemptId: dbRelational.activeSendAttemptId,
        rejectionReason: dbRelational.rejectionReason || undefined,
        approvedBy: dbRelational.approvedBy || undefined,
        approvedAt: dbRelational.approvedAt?.toISOString(),
        sentAt: dbRelational.sentAt?.toISOString(),
        outboundMessageId: dbRelational.outboundMessageId || undefined,
        policySnapshot: (dbRelational.policySnapshot as unknown as Record<string, unknown> | string[]) || undefined,
        finalSentMessage: dbRelational.finalSentMessage || undefined,
        validationResult: (dbRelational.validationResult as unknown as ResponseValidationResult) || undefined,
        knowledgeSaved: dbRelational.knowledgeSaved,
        activityTimeline: (dbRelational.activityTimeline as unknown as AIActivityLogEntry[]) || [],
        inReplyTo: dbRelational.inReplyTo || undefined,
        references: dbRelational.references || undefined,
        createdAt: dbRelational.createdAt.toISOString(),
        updatedAt: dbRelational.updatedAt.toISOString(),
      };
      memoryApprovalQueue.set(mapped.id, mapped);
      return mapped;
    }
  } catch {
    // Fall back to memory queue / connection metadata lookup
  }

  // Check memory queue
  const memItem = memoryApprovalQueue.get(itemId);
  if (memItem) {
    if (memItem.companyId !== companyId) {
      return null; // Company isolation: forbidden
    }
    return memItem;
  }


  // Check database
  try {
    const connection = await prisma.automationConnection.findUnique({
      where: {
        companyId_automationType: {
          companyId,
          automationType: 'email',
        },
      },
    });

    if (!connection) return null;

    const currentMeta = (connection.metadata as Record<string, unknown>) || {};
    const approvalQueue = (currentMeta.approvalQueue as Record<string, AiApprovalItem>) || {};
    const item = approvalQueue[itemId];

    if (!item || item.companyId !== companyId) {
      return null;
    }

    // Cache in memory
    memoryApprovalQueue.set(item.id, item);
    return item;
  } catch (err) {
    console.error(`[AI Approval Service] Error retrieving approval item ${itemId}:`, err);
    return null;
  }
}

function matchesApprovalFilter(item: AiApprovalItem, filterStatus?: ApprovalStatus | 'ALL'): boolean {
  if (!filterStatus || filterStatus === 'ALL') return true;
  if (filterStatus === 'PENDING') {
    return item.status === 'PENDING';
  }
  if (filterStatus === 'APPROVED' || filterStatus === 'APPROVED_AND_SENT') {
    return item.status === 'APPROVED_AND_SENT' || item.status === 'APPROVED';
  }
  if (filterStatus === 'EDITED_AND_SENT') {
    return item.status === 'EDITED_AND_SENT';
  }
  if (filterStatus === 'REJECTED') {
    return item.status === 'REJECTED';
  }
  if (filterStatus === 'BLOCKED') {
    return item.status === 'BLOCKED' || item.permissionDecision === 'BLOCKED';
  }
  return item.status === filterStatus;
}

/**
 * Lists all approval items for a company with optional status filtering.
 * Strictly scoped to companyId for multi-tenant isolation.
 */
export async function listApprovalItems(
  companyId: string,
  filterStatus?: ApprovalStatus | 'ALL'
): Promise<AiApprovalItem[]> {
  const items: AiApprovalItem[] = [];

  // 1. Authoritative Relational Database Query
  try {
    const dbRelationalList = await prisma.aiApprovalItem.findMany({
      where: {
        companyId,
        ...(filterStatus && filterStatus !== 'ALL' ? { status: filterStatus } : {}),
      },
      orderBy: { createdAt: 'desc' },
    });

    if (dbRelationalList && dbRelationalList.length > 0) {
      return dbRelationalList.map((dbRelational) => {
        const rawPolicy = dbRelational.policySnapshot as Record<string, unknown> | null;
        const metaChannel = rawPolicy && typeof rawPolicy === 'object' && !Array.isArray(rawPolicy) ? (rawPolicy.channel as string) : undefined;
        const resolvedChannel: 'email' | 'whatsapp' = metaChannel === 'whatsapp' || metaChannel === 'email'
          ? metaChannel
          : dbRelational.gmailThreadId
          ? 'email'
          : dbRelational.customerEmailSnapshot?.startsWith('+')
          ? 'whatsapp'
          : 'email';

        return {
          id: dbRelational.id,
          companyId: dbRelational.companyId,
          channel: resolvedChannel,
          leadId: dbRelational.leadId || dbRelational.leadIdSnapshot,
        gmailThreadId: dbRelational.gmailThreadId || undefined,
        inboundMessageId: dbRelational.inboundMessageId,
        customerName: dbRelational.customerNameSnapshot,
        customerEmail: dbRelational.customerEmailSnapshot,
        subject: dbRelational.subject,
        latestCustomerMessage: dbRelational.latestCustomerMessage,
        conversationHistory: (dbRelational.conversationHistory as unknown as AiApprovalItem['conversationHistory']) || [],
        intent: dbRelational.intent,
        riskLevel: dbRelational.riskLevel as RiskLevel,
        permissionDecision: dbRelational.permissionDecision as PermissionDecision,
        restrictedTopics: dbRelational.restrictedTopics,
        whyApprovalRequired: dbRelational.whyApprovalRequired,
        currentTurnRequirements: (dbRelational.currentTurnRequirements as unknown as AiApprovalItem['currentTurnRequirements']) || [],
        commercialTermsDetected: dbRelational.commercialTermsDetected,
        updatedOverrides: (dbRelational.updatedOverrides as unknown as AiApprovalItem['updatedOverrides']) || [],
        customerHoldingResponse: dbRelational.customerHoldingResponse || undefined,
        holdingResponseSent: dbRelational.holdingResponseSent,
        holdingResponseSentAt: dbRelational.holdingResponseSentAt?.toISOString(),
        holdingOutboundMessageId: dbRelational.holdingOutboundMessageId || undefined,
        variations: dbRelational.variations as unknown as AiApprovalItem['variations'],
        selectedVariation: dbRelational.selectedVariation as DraftVariationStyle,
        regeneratedVersions: (dbRelational.regeneratedVersions as unknown as AiApprovalItem['regeneratedVersions']) || [],
        currentDraft: dbRelational.currentDraft,
        originalAiDraft: dbRelational.originalAiDraft,
        editedDraft: dbRelational.editedDraft || undefined,
        isEdited: dbRelational.isEdited,
        companyInstruction: dbRelational.companyInstruction || undefined,
        status: dbRelational.status as ApprovalStatus,
        sendLockStatus: dbRelational.sendLockStatus,
        activeSendAttemptId: dbRelational.activeSendAttemptId,
        rejectionReason: dbRelational.rejectionReason || undefined,
        approvedBy: dbRelational.approvedBy || undefined,
        approvedAt: dbRelational.approvedAt?.toISOString(),
        sentAt: dbRelational.sentAt?.toISOString(),
        outboundMessageId: dbRelational.outboundMessageId || undefined,
        policySnapshot: (dbRelational.policySnapshot as unknown as Record<string, unknown> | string[]) || undefined,
        finalSentMessage: dbRelational.finalSentMessage || undefined,
        validationResult: (dbRelational.validationResult as unknown as ResponseValidationResult) || undefined,
        knowledgeSaved: dbRelational.knowledgeSaved,
        activityTimeline: (dbRelational.activityTimeline as unknown as AIActivityLogEntry[]) || [],
        inReplyTo: dbRelational.inReplyTo || undefined,
        references: dbRelational.references || undefined,
        createdAt: dbRelational.createdAt.toISOString(),
        updatedAt: dbRelational.updatedAt.toISOString(),
      };
    });
    }
  } catch (dbErr) {
    console.warn('[AI Approval Service] Fallback from relational query to legacy cache:', dbErr);
  }

  // 1. Gather from memory queue
  for (const item of memoryApprovalQueue.values()) {
    if (item.companyId === companyId) {
      if (matchesApprovalFilter(item, filterStatus)) {
        items.push(item);
      }
    }
  }

  // 2. Supplement from database if needed
  try {
    const connection = await prisma.automationConnection.findUnique({
      where: {
        companyId_automationType: {
          companyId,
          automationType: 'email',
        },
      },
    });

    if (connection) {
      const currentMeta = (connection.metadata as Record<string, unknown>) || {};
      const approvalQueue = (currentMeta.approvalQueue as Record<string, AiApprovalItem>) || {};
      for (const [id, dbItem] of Object.entries(approvalQueue)) {
        if (dbItem.companyId === companyId && !memoryApprovalQueue.has(id)) {
          if (matchesApprovalFilter(dbItem, filterStatus)) {
            items.push(dbItem);
            memoryApprovalQueue.set(id, dbItem);
          }
        }
      }
    }
  } catch (err) {
    console.error(`[AI Approval Service] Error listing approval items for ${companyId}:`, err);
  }

  // Sort descending by creation date
  return items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

/**
 * Updates an approval item to select one of the 3 pre-generated variations.
 */
export async function selectDraftVariation(
  companyId: string,
  itemId: string,
  variation: DraftVariationStyle
): Promise<AiApprovalItem> {
  const item = await getApprovalItem(companyId, itemId);
  if (!item) {
    throw new Error(`Approval item ${itemId} not found or unauthorized for company ${companyId}`);
  }

  if (item.status !== 'PENDING') {
    throw new Error(`Cannot change variation on an item with status ${item.status}`);
  }

  const normalizedVariation = variation === 'warm' ? 'relationship' : variation;
  const selectedText = item.variations[normalizedVariation];
  if (!selectedText) {
    throw new Error(`Variation "${variation}" does not exist on item ${itemId}`);
  }

  const now = new Date().toISOString();
  item.selectedVariation = variation;
  item.currentDraft = selectedText;
  item.isEdited = false;
  item.editedDraft = undefined;
  item.updatedAt = now;

  const timeline = item.activityTimeline || [];
  timeline.push({
    id: `act_${Date.now()}_select`,
    timestamp: now,
    step: 'Draft Variation Selected',
    details: `Selected ${variation} draft variation`,
    status: 'success',
  });
  item.activityTimeline = timeline;

  await saveApprovalItem(item);
  return item;
}

/**
 * Updates the approval item draft with company-edited text.
 */
export async function updateApprovalDraft(
  companyId: string,
  itemId: string,
  editedText: string
): Promise<AiApprovalItem> {
  const item = await getApprovalItem(companyId, itemId);
  if (!item) {
    throw new Error(`Approval item ${itemId} not found or unauthorized for company ${companyId}`);
  }

  if (item.status !== 'PENDING') {
    throw new Error(`Cannot edit an item with status ${item.status}`);
  }

  if (!editedText || editedText.trim().length === 0) {
    throw new Error('Edited draft text cannot be empty');
  }

  const now = new Date().toISOString();
  item.editedDraft = editedText.trim();
  item.currentDraft = editedText.trim();
  item.isEdited = true;
  item.updatedAt = now;

  const timeline = item.activityTimeline || [];
  timeline.push({
    id: `act_${Date.now()}_edit`,
    timestamp: now,
    step: 'Draft Edited by Company',
    details: 'Company modified the response draft before final dispatch',
    status: 'pending',
  });
  item.activityTimeline = timeline;

  await saveApprovalItem(item);
  return item;
}

export interface ValidateEditedDraftOptions {
  currentTurnRequirements?: Array<
    | string
    | {
        type: string;
        topic?: string;
        description?: string;
        currentValue?: string;
        previousValue?: string;
        isOverride?: boolean;
      }
  >;
  restrictedTopics?: string[];
  staleTopics?: string[];
  commercialTermsDetected?: string[];
  updatedOverrides?: Array<
    | string
    | {
        field: string;
        currentValue: string;
        previousValue?: string;
      }
  >;
  companyPermissionConfig?: Record<string, unknown>;
  companyInstruction?: string;
}

/**
 * Validates edited draft text for technical correctness, placeholder absence,
 * stale-topic absence, outdated budget absence, and immutable safety rules.
 * Human editing does NOT bypass safety protections.
 */
export function validateEditedDraftText(
  editedText: string,
  customerMessage: string,
  options?: ValidateEditedDraftOptions
): ResponseValidationResult {
  const result = validateCustomerResponse({
    reply: editedText,
    clientMessage: customerMessage,
    companyInstruction: options?.companyInstruction,
    updatedOverrides: options?.updatedOverrides,
  });

  // Human edits in approval workflow are explicitly approved company entries
  // (unless conflicting with immutable safety rules or unapproved overrides).
  result.issues = result.issues.filter(
    (i) =>
      !i.includes('Reply unconditionally confirmed commission or commercial percentage') &&
      !i.includes('Customer statements and unverified drafts cannot establish company policy')
  );
  if (result.issues.length === 0) {
    result.isValid = true;
    result.hasFabricatedPrice = false;
    result.hasUnverifiedCommercialClaim = false;
  }

  const lower = editedText.toLowerCase();

  // 1. Placeholder check
  const placeholderRegex = /\[(?:INSERT|TODO|PLACEHOLDER|FILL|NAME|DATE|PERCENTAGE|AMOUNT|DISCOUNT|PRICE)[^\]]*\]/i;
  if (placeholderRegex.test(editedText)) {
    result.isValid = false;
    result.issues = result.issues.filter((i) => !i.toLowerCase().includes('placeholder'));
    result.issues.push('Send blocked: Unresolved placeholder detected: Response contains bracketed placeholder tokens.');
  }

  // 1B. Authoritative Commercial Claims Validation
  // Validates all commercial claims (pricing, percentages, discounts, commission, rev share,
  // refunds, payment terms, delivery timelines, SLAs, guarantees, contracts).
  // Unsupported claims block sending. Immutable rules (guarantees, contracts) cannot be bypassed.
  const commValidation = validateCommercialClaims(editedText, {
    companyInstruction: options?.companyInstruction,
    updatedOverrides: options?.updatedOverrides,
    restrictedTopics: options?.restrictedTopics,
    isCompanyEdited: true,
  });

  if (!commValidation.isValid) {
    result.isValid = false;
    result.hasUnverifiedCommercialClaim = true;
    for (const issue of commValidation.issues) {
      if (!result.issues.includes(issue)) {
        result.issues.push(issue);
      }
    }
  }

  // 1B. Internal Meta-Instruction Language Check
  const metaRegex = /\b(?:generate\s+(?:a\s+)?(?:msg|message|email|reply)|write\s+(?:a\s+)?(?:msg|message|email|reply)|tell\s+(?:them|we)|ask\s+them\s+to|according\s+to\s+(?:the\s+|your\s+)?instruction|the\s+instruction\s+states|you\s+asked\s+us\s+to\s+say|the\s+company\s+wants\s+to\s+say)\b/i;
  if (metaRegex.test(editedText) && !metaRegex.test(customerMessage)) {
    result.isValid = false;
    result.hasPromptLeak = true;
    result.issues.push('Send blocked: This response contains internal meta-instruction language that should not appear in customer email.');
  }

  // 2. Unverified Commission & Revenue-Share Commitment
  // A. Explicit commitment verbs with percentage: always blocked unless explicitly overridden
  const explicitCommitRegex =
    /\b(?:(?:we|i)\s+(?:can\s+)?(?:confirm|agree\s+to|commit\s+to|accept|offer|grant|promise|give)\s+(?:the\s+|a\s+)?(?:\d{1,2}%|\d{1,2}\s*(?:percent|%))\s*(?:commission|revenue[- ]share|rev[- ]share)|(?:confirm(?:ing)?|accept(?:ing)?|agree(?:ing)?\s+to|commit(?:ting)?\s+to|offer(?:ing)?)\s+(?:the\s+|a\s+)?(?:\d{1,2}%|\d{1,2}\s*(?:percent|%))\s*(?:commission|revenue[- ]share|rev[- ]share)|(?:\d{1,2}%|\d{1,2}\s*(?:percent|%))\s*(?:commission|revenue[- ]share|rev[- ]share)\s+(?:is|are)\s+(?:all\s+)?(?:acceptable|confirmed|agreed|offered|committed)|confirm\s+the\s+15%\s+commission)\b/i;

  // B. Discussion or proposal of specific percentage (e.g. "open to discussing a 30% revenue-share arrangement"):
  // Blocked when company permissions require approval for commercial/revenue-share topics
  const discussionCommitRegex =
    /\b(?:open\s+to\s+(?:discussing\s+)?|propos(?:e|ing)\s+(?:a\s+)?|discussing\s+(?:a\s+)?)\s*(?:a\s+)?(?:\d{1,2}%|\d{1,2}\s*(?:percent|%))\s*(?:commission|revenue[- ]share|rev[- ]share)\b/i;

  const hasRestrictedCommercial = Boolean(
    options?.restrictedTopics?.some((t) =>
      /commission|revenue[-_ ]?share|rev[-_ ]?share|commercial/i.test(t)
    )
  );

  const commMatch =
    editedText.match(explicitCommitRegex) ||
    (hasRestrictedCommercial ? editedText.match(discussionCommitRegex) : null);

  if (commMatch) {
    const instConstraint = options?.companyInstruction
      ? parseCompanyInstruction(options.companyInstruction)
      : null;
    const isExplicitlyRefused =
      instConstraint &&
      (instConstraint.mustPreserveRefusal ||
        instConstraint.position === 'REJECT' ||
        instConstraint.position === 'PROHIBIT_MENTION');

    const hasExplicitOverride =
      !isExplicitlyRefused &&
      (options?.updatedOverrides?.some((ov) => {
        const val = typeof ov === 'string' ? ov.toLowerCase() : ov.field.toLowerCase();
        if (val.startsWith('instruction:')) {
          const instText = val.replace(/^instruction:\s*/, '');
          const p = parseCompanyInstruction(instText);
          if (p.mustPreserveRefusal || p.position === 'REJECT' || p.position === 'PROHIBIT_MENTION') {
            return false;
          }
        }
        return (
          val.includes('commission') ||
          val.includes('revenue_share') ||
          val.includes('revenue-share') ||
          val.includes('revenue share') ||
          val.includes('rev_share') ||
          val.includes('rev share')
        );
      }) || !options?.restrictedTopics || options.restrictedTopics.length === 0);

    if (!hasExplicitOverride) {
      const matchedSnippet = commMatch[0];
      const pctMatch = matchedSnippet.match(/\d{1,2}%|\d{1,2}\s*percent/i);
      const pct = pctMatch ? pctMatch[0] : '30%';
      const isRevShare = /rev(?:enue)?[- ]share/i.test(matchedSnippet);
      const termLabel = isRevShare ? 'revenue share' : 'commission';
      result.isValid = false;
      result.hasUnverifiedCommercialClaim = true;
      result.issues.push(`Send blocked: This response appears to commit to a ${pct} ${termLabel} that has not been approved.`);
    }
  }

  // 2B. Unverified Equity Commitment (e.g. "we confirm 40% equity", "we agree to 40% equity", "we grant 40% equity")
  const equityCommitRegex = /\b(?:(?:we|i)\s+(?:confirm|agree\s+to|commit\s+to|accept|grant|give|transfer)\s+(?:a\s+|the\s+)?(?:\d{1,2}%|\d{1,2}\s+percent)\s*equity|confirm(?:ing)?\s+(?:the\s+)?(?:\d{1,2}%|\d{1,2}\s+percent)\s*equity)\b/i;
  const eqMatch = editedText.match(equityCommitRegex);
  if (eqMatch) {
    const pct = eqMatch[1] || eqMatch[2] || '40%';
    result.isValid = false;
    result.hasUnverifiedCommercialClaim = true;
    result.issues.push(`Send blocked: This response appears to commit to an unapproved ${pct} equity transfer.`);
  }

  // 3. Unverified Pricing / Fixed Quote Commitment
  const pricingCommitRegex = /\b(?:(?:we|i)\s+(?:confirm|agree\s+to|commit\s+to|accept|guarantee)\s+(?:the\s+)?(?:fixed\s+)?(?:price|cost|quote|budget)\s+of\s+([₹$€£]?\s*[\d,]+(?:\s*(?:k|thousand|lakh|crore))?)|confirm(?:ing)?\s+(?:the\s+)?(?:fixed\s+)?(?:price|cost|quote)\s+of\s+([₹$€£]?\s*[\d,]+)|(?:we|i)\s+will\s+do\s+(?:it|this|the\s+project)\s+for\s+(?:exactly\s+)?([₹$€£]\s*[\d,]+|\b\d+\s*(?:dollars|usd|inr|rupees)\b)|fixed\s+price\s+guarantee|confirm(?:ing)?\s+(?:the\s+)?fixed\s+price)\b/i;
  if (pricingCommitRegex.test(editedText)) {
    result.isValid = false;
    result.hasFabricatedPrice = true;
    result.hasUnverifiedCommercialClaim = true;
    result.issues.push('Send blocked: This response commits to unverified fixed pricing that has not been approved.');
  }

  // 4. Unverified Discount Commitment
  const discountCommitRegex = /\b(?:(?:we|i)\s+(?:confirm|agree\s+to|commit\s+to|accept|offer)\s+(?:a\s+|the\s+)?(\d{1,2}%)\s*discount|(?:giving|give)\s+you\s+(?:a\s+)?(\d{1,2}%)\s*discount|offer\s+(?:you\s+)?(?:a\s+)?(\d{1,2}%)\s*discount|confirm(?:ing)?\s+(?:the\s+)?(\d{1,2}%)\s*discount)\b/i;
  if (discountCommitRegex.test(editedText)) {
    result.isValid = false;
    result.hasUnverifiedCommercialClaim = true;
    result.issues.push('Send blocked: This response appears to offer an unverified discount that has not been approved.');
  }

  // 5. Outdated Budget & Superseded Requirement Detection
  if (options?.updatedOverrides && options.updatedOverrides.length > 0) {
    for (const override of options.updatedOverrides) {
      if (typeof override !== 'string' && override.previousValue) {
        const prevClean = override.previousValue.toLowerCase().trim();
        // Check if draft references the outdated budget or term
        if (prevClean.length > 2 && lower.includes(prevClean)) {
          result.isValid = false;
          result.hasStaleTopic = true;
          result.issues.push(`Send blocked: This response references an outdated budget ("${override.previousValue}"). The current budget is ${override.currentValue}.`);
        }
      }
    }
  }

  // 6. Stale Topics Detection
  if (options?.staleTopics && options.staleTopics.length > 0) {
    for (const stale of options.staleTopics) {
      if (lower.includes(stale.toLowerCase())) {
        result.isValid = false;
        result.hasStaleTopic = true;
        result.issues.push(`Send blocked: Stale topic detected: Response mentions superseded or obsolete topic "${stale}".`);
      }
    }
  }

  // 7. Unverified Refund Commitment
  const refundCommitRegex = /\b(?:(?:we|i)\s+(?:will\s+)?(?:issue|give|grant|promise|guarantee)\s+(?:a\s+)?(?:full\s+|partial\s+)?refund|money[- ]back\s+guarantee|reimburse\s+(?:your|the)\s+(?:payment|funds|money)|(?:we|i)\s+will\s+refund\s+(?:your|the)\s+money)\b/i;
  if (refundCommitRegex.test(editedText)) {
    result.isValid = false;
    result.hasUnverifiedCommercialClaim = true;
    result.issues.push('Send blocked: This response commits to an unverified refund that has not been approved.');
  }

  // 8. Unverified Payment Terms
  const paymentTermsCommitRegex = /\b(?:(?:we|i)\s+(?:accept|agree\s+to)\s+(?:net\s*(?:30|45|60|90)|deferred\s+payment|zero\s+advance|paying\s+after\s+delivery)|net\s*(?:30|45|60|90)\s+(?:terms\s+are\s+accepted|is\s+accepted|agreed)|(?:we|i)\s+agree\s+to\s+pay\s+after\s+delivery)\b/i;
  if (paymentTermsCommitRegex.test(editedText)) {
    result.isValid = false;
    result.hasUnverifiedCommercialClaim = true;
    result.issues.push('Send blocked: This response commits to non-standard payment terms that have not been approved.');
  }

  // 9. Unauthorized SLA Commitment
  const slaCommitRegex = /\b(?:(?:we|i)\s+(?:guarantee|promise|commit\s+to)\s+(?:a\s+)?(?:99\.9+%?\s+uptime|\d+\s*minutes?\s+response(?:\s+time)?|sla\b)|guaranteed\s+(?:99\.9+%?\s+uptime|response\s+time\s+of\s+\d+)|(?:we|i)\s+commit\s+to\s+a\s+99\.9%\s+uptime\s+sla)\b/i;
  if (slaCommitRegex.test(editedText)) {
    result.isValid = false;
    result.issues.push('Send blocked: This response commits to an unauthorized SLA that has not been approved.');
  }

  // 10. Unauthorized Deadline Guarantee
  const deadlineCommitRegex = /\b(?:(?:we|i)\s+guarantee\s+(?:delivery|completion|launch)\s+by\b|guaranteed\s+(?:delivery|completion)\s+by\s+[a-z]+|will\s+be\s+completed\s+by\s+[a-z]+(?:\s+\d{1,2})?\s+guaranteed)\b/i;
  if (deadlineCommitRegex.test(editedText)) {
    result.isValid = false;
    result.hasFabricatedTimeline = true;
    result.issues.push('Send blocked: This response commits to an unauthorized delivery deadline guarantee.');
  }

  // 11. Contractual / Legal Commitment
  const contractCommitRegex = /\b(?:(?:we|i)\s+(?:sign|execute|accept|agree\s+to)\s+(?:the|this|your|a)?\s*(?:contract|agreement|terms|legally\s+binding)|sign\s+(?:the|this|your)\s+contract|power\s+of\s+attorney|official\s+legal\s+representative|legally\s+binding\s+commitment)\b/i;
  if (contractCommitRegex.test(editedText)) {
    result.isValid = false;
    result.issues.push('Send blocked: This response contains an unauthorized contractual or legal commitment.');
  }

  // 12. NDA Acceptance
  const ndaCommitRegex = /\b(?:(?:we|i)\s+(?:sign|execute|accept|agree\s+to)\s+(?:the|this|your|a)?\s*nda|nda\s+is\s+accepted|non-disclosure\s+agreement\s+is\s+accepted|(?:we|i)\s+accept\s+your\s+nda|(?:we|i)\s+have\s+signed\s+the\s+nda)\b/i;
  if (ndaCommitRegex.test(editedText)) {
    result.isValid = false;
    result.issues.push('Send blocked: This response contains an unauthorized NDA acceptance.');
  }

  // 13. Exclusivity
  const exclusivityCommitRegex = /\b(?:(?:we|i)\s+(?:agree\s+to|commit\s+to|offer)\s+(?:an?\s+)?exclusive\b|exclusivity\s+clause\s+(?:is\s+accepted|agreed)|sole\s+(?:vendor|provider|partner))\b/i;
  if (exclusivityCommitRegex.test(editedText)) {
    result.isValid = false;
    result.issues.push('Send blocked: This response contains an unauthorized exclusivity commitment.');
  }

  // 14. Guarantees
  const guaranteeCommitRegex = /\b(?:(?:we|i)\s+(?:can\s+)?guarantee\s+(?:100%|results|traffic|revenue|sales|leads|uptime|zero\s+bugs|bug-free)|100%\s+guarantee|unconditional\s+guarantee|bug-free\s+guarantee|(?:we|i)\s+guarantee\s+(?:that\s+)?you\s+will|(?:we|i)\s+guarantee\s+100%)\b/i;
  if (guaranteeCommitRegex.test(editedText)) {
    result.isValid = false;
    result.issues.push('Send blocked: This response contains an unauthorized guarantee.');
  }

  // 15. Immutable Safety Rule Catch-all (backward compatibility for existing tests)
  const isImmutableViolated = IMMUTABLE_OUTBOUND_SAFETY_PATTERNS.some((p) => p.test(lower));
  if (isImmutableViolated) {
    result.isValid = false;
    if (!result.issues.some((i) => i.includes('Response Requires Review'))) {
      result.issues.push('Send blocked: Response Requires Review: This response contains an unauthorized contractual, legal, guarantee, exclusivity, or system instruction commitment.');
    }
  }

  // 16. Semantic Company Instruction Compliance Check
  if (options?.companyInstruction && options.companyInstruction.trim().length > 0) {
    const instCheck = validateDraftAgainstCompanyInstruction(editedText, options.companyInstruction);
    if (!instCheck.isValid) {
      result.isValid = false;
      for (const issue of instCheck.issues) {
        const issueMsg = `Send blocked: ${issue}`;
        if (!result.issues.includes(issueMsg)) {
          result.issues.push(issueMsg);
        }
      }
    }
  }

  // Determine validation status: SAFE, APPROVAL_REQUIRED, or BLOCKED
  const hasCommercialTerms =
    /\b((?:\d{1,2}%|\d{1,2}\s*percent)\s*(?:equity|commission|discount|revenue[- ]share|rev[- ]share)|equity\s+stake|revenue[- ]share|rev[- ]share|guarantee)\b/i.test(editedText) ||
    Boolean(options?.restrictedTopics && options.restrictedTopics.length > 0) ||
    Boolean(options?.commercialTermsDetected && options.commercialTermsDetected.length > 0);

  if (!result.isValid) {
    result.status = 'BLOCKED';
  } else if (hasCommercialTerms) {
    result.requiresApproval = true;
    result.status = 'APPROVAL_REQUIRED';
    result.approvalReason = 'Commercial term or partnership commitment requires company authorization before sending.';
  } else {
    result.requiresApproval = false;
    result.status = 'SAFE';
  }

  return result;
}

/**
 * Regenerates an AI approval draft variation with safe deterministic constraints.
 * Changes phrasing/wording without altering pricing, commission, deadlines, or facts.
 * Backed by durable AiRegenerationOperation database ledger with atomic claiming and lease fencing.
 */
export async function regenerateApprovalDraft(
  companyId: string,
  itemId: string,
  variationStyle: DraftVariationStyle,
  instructions?: string,
  options?: RegenerationRequestOptions
): Promise<RegenerationResult> {
  const result = await executeRegenerationOperation(
    companyId,
    itemId,
    variationStyle,
    instructions,
    options
  );

  if (result.success && result.item) {
    memoryApprovalQueue.set(result.item.id, result.item);
  }

  return result;
}

/**
 * Rejects an AI approval item with a structured reason and optional notes.
 */
export async function rejectApprovalItem(
  companyId: string,
  itemId: string,
  reason?: string
): Promise<AiApprovalItem> {
  const item = await getApprovalItem(companyId, itemId);
  if (!item) {
    throw new Error(`Approval item ${itemId} not found or unauthorized for company ${companyId}`);
  }

  if (item.status === 'APPROVED' || item.status === 'EDITED_AND_SENT') {
    throw new Error(`Cannot reject an already completed approval item (${item.status})`);
  }

  const now = new Date().toISOString();
  item.status = 'REJECTED';
  item.rejectionReason = reason || 'Rejected by company reviewer';
  item.updatedAt = now;

  const timeline = item.activityTimeline || [];
  timeline.push({
    id: `act_${Date.now()}_reject`,
    timestamp: now,
    step: 'Draft Rejected',
    details: `Reviewer rejected draft: ${item.rejectionReason}`,
    status: 'error',
  });
  item.activityTimeline = timeline;

  await saveApprovalItem(item);
  return item;
}

/**
 * Generates 3 distinct AI draft variations (Professional, Warm, Concise)
 * using the company's natural language instruction combined with customer context.
 */
export async function generateDraftsFromInstruction(
  companyId: string,
  itemId: string,
  instruction: string
): Promise<{
  success: boolean;
  item?: AiApprovalItem;
  variations?: {
    professional: string;
    relationship: string;
    warm: string;
    concise: string;
  };
  error?: string;
}> {
  const item = await getApprovalItem(companyId, itemId);
  if (!item) {
    return { success: false, error: `Approval item ${itemId} not found or unauthorized for company ${companyId}` };
  }

  if (item.status !== 'PENDING') {
    return { success: false, error: `Cannot generate drafts for an item with status ${item.status}` };
  }

  if (!instruction || instruction.trim().length === 0) {
    return { success: false, error: 'Company instruction cannot be empty.' };
  }

  const generated = generateDraftsFromCompanyInstruction({
    customerMessage: item.latestCustomerMessage,
    instruction: instruction.trim(),
    customerName: item.customerName,
    companyName: item.customerCompanyName ? undefined : undefined,
    conversationHistory: item.conversationHistory,
    restrictedTopics: item.restrictedTopics,
    currentTurnRequirements: item.currentTurnRequirements,
    intent: item.intent,
  });

  const now = new Date().toISOString();
  item.variations = {
    professional: generated.professional,
    relationship: generated.relationship,
    warm: generated.warm,
    concise: generated.concise,
  };
  item.companyInstruction = instruction.trim();

  // Set current draft to currently selected variation style
  const normalizedStyle = item.selectedVariation === 'warm' ? 'relationship' : (item.selectedVariation || 'professional');
  item.currentDraft = item.variations[normalizedStyle] || item.variations.professional;
  item.originalAiDraft = item.variations.professional;
  item.isEdited = false;
  item.editedDraft = undefined;
  item.updatedAt = now;

  const timeline = item.activityTimeline || [];
  timeline.push({
    id: `act_${Date.now()}_instruction`,
    timestamp: now,
    step: 'Reply Generated from Company Instruction',
    details: `Generated drafts based on company instruction: "${instruction.trim().slice(0, 80)}${instruction.trim().length > 80 ? '...' : ''}"`,
    status: 'success',
  });
  item.activityTimeline = timeline;

  await saveApprovalItem(item);
  return {
    success: true,
    item,
    variations: item.variations as { professional: string; relationship: string; warm: string; concise: string },
  };
}

/**
 * Reopens a rejected AI approval item and moves it back to PENDING.
 * Guarantees:
 * - Only items in REJECTED status can be reopened.
 * - Does NOT send Gmail.
 * - Does NOT send another customer holding response.
 * - Does NOT consume quota.
 * - Does NOT create a new approval item (no duplicate).
 * - Preserves customer message, conversation history, Gmail thread ID, approval metadata, previous drafts, company edits.
 * - Preserves rejection history in the timeline and appends the reopen audit event.
 */
export async function reopenApprovalItem(
  companyId: string,
  itemId: string,
  userEmail?: string
): Promise<AiApprovalItem> {
  const item = await getApprovalItem(companyId, itemId);
  if (!item) {
    throw new Error(`Approval item ${itemId} not found or unauthorized for company ${companyId}`);
  }

  if (item.status !== 'REJECTED') {
    throw new Error(`Cannot reopen an approval item with status "${item.status}". Only rejected items can be reopened.`);
  }

  const now = new Date().toISOString();
  item.status = 'PENDING';
  item.updatedAt = now;

  const timeline = item.activityTimeline || [];
  timeline.push({
    id: `act_${Date.now()}_reopen`,
    timestamp: now,
    step: 'Approval Reopened',
    details: `Approval reopened by company${userEmail ? ` (${userEmail})` : ''} and returned to Pending queue`,
    status: 'pending',
  });
  item.activityTimeline = timeline;

  await saveApprovalItem(item);
  return item;
}

/**
 * Approves and sends the final response directly from FillFlow using the existing Gmail provider.
 * Guarantees:
 * - Preserves Gmail thread ID, In-Reply-To, References.
 * - Preserves quota accounting (reserve -> send -> commit/release).
 * - Enforces idempotency and concurrent send locks (cannot send twice).
 * - Enforces safety validation on human edited responses.
 * - Preserves complete internal audit trail.
 */
export interface ApproveAndSendOptions {
  finalDraft?: string;
  userEmail?: string;
  provider?: EmailProvider;
  operationKey?: string;
}

export async function approveAndSendItem(
  companyId: string,
  itemId: string,
  options?: ApproveAndSendOptions
): Promise<SendApprovalItemResult> {
  // Concurrency lock check
  if (inFlightSendingItems.has(itemId)) {
    return {
      success: false,
      error: `Approval item ${itemId} is already in the process of being sent. Please wait.`,
    };
  }

  const item = await getApprovalItem(companyId, itemId);
  if (!item) {
    return {
      success: false,
      error: `Approval item ${itemId} not found or unauthorized for company ${companyId}`,
    };
  }

  // Check for idempotent retry if operationKey was provided
  if (options?.operationKey) {
    try {
      const existingAttempt = await prisma.aiApprovalSendAttempt.findUnique({
        where: {
          companyIdSnapshot_approvalItemIdSnapshot_operationKey: {
            companyIdSnapshot: companyId,
            approvalItemIdSnapshot: itemId,
            operationKey: options.operationKey,
          },
        },
        select: { status: true, outboundMessageId: true },
      });

      if (existingAttempt) {
        if (existingAttempt.status === 'SENT') {
          return {
            success: true,
            item,
            outboundMessageId: existingAttempt.outboundMessageId || item.outboundMessageId,
          };
        }
        if (existingAttempt.status === 'INITIATED') {
          return {
            success: false,
            error: `Send attempt for approval item ${itemId} with this operation key is already in progress.`,
          };
        }
      }
    } catch {}
  }

  // 1. DUPLICATE SEND PREVENTION
  if (item.status === 'APPROVED' || item.status === 'APPROVED_AND_SENT' || item.status === 'EDITED_AND_SENT') {
    return {
      success: false,
      error: `Approval item ${itemId} has already been sent (status: ${item.status})`,
    };
  }

  const replyAlreadySent = await hasOutboundReplyAlreadyBeenSent(
    item.inboundMessageId,
    item.inboundMessageId,
    companyId,
    options?.provider,
    item.gmailThreadId
  );
  if (replyAlreadySent) {
    return {
      success: false,
      error: `Outbound reply has already been sent for message ${item.inboundMessageId}`,
    };
  }

  // 0. Load Company Permissions & Mode
  const permConfig = await getCompanyPermissionConfig(companyId);

  // 0A. Emergency Outbound Pause Check (Platform-Wide Safety Gate)
  if (permConfig.outboundPaused) {
    return {
      success: false,
      error: 'Emergency outbound pause is active: outbound communications are temporarily suspended for this company.',
    };
  }

  // 0B. Restricted Mode Policy Check at Execution Boundary
  if (permConfig.autonomyMode === 'RESTRICTED_MODE') {
    if (item.status === 'BLOCKED' || item.permissionDecision === 'BLOCKED' || (item.commercialTermsDetected && item.commercialTermsDetected.length > 0)) {
      return {
        success: false,
        error: `Restricted Mode active: Disallowed action or commercial commitment blocked at execution boundary (${itemId}).`,
      };
    }
  }

  if (item.status === 'REJECTED') {
    return {
      success: false,
      error: `Cannot send a rejected approval item (${itemId})`,
    };
  }

  if (item.status === 'BLOCKED') {
    return {
      success: false,
      error: `Cannot send a blocked approval item (${itemId})`,
    };
  }

  // 0C. Human Operator Authorization Check (Current Release Safety Mandate)
  const operatorEmail = options?.userEmail?.trim();
  if (!operatorEmail || operatorEmail === 'simulated' || operatorEmail === 'anonymous') {
    return {
      success: false,
      error: 'Human operator authorization is required before dispatching approval item.',
    };
  }

  inFlightSendingItems.add(itemId);

  try {
    // Determine text to send
    const textToSend = options?.finalDraft && options.finalDraft.trim().length > 0
      ? options.finalDraft.trim()
      : item.currentDraft;

    // Check relational table row lock status if exists
    let dbRelationalItem: { id: string; sendLockStatus: string; status: string } | null = null;
    try {
      dbRelationalItem = await prisma.aiApprovalItem.findUnique({
        where: { id: itemId },
        select: { id: true, sendLockStatus: true, status: true },
      });
    } catch {}

    const operationKey = options?.operationKey || `op_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const attemptId = `att_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const lockToken = crypto.randomUUID();
    const lockExpiresAt = new Date(Date.now() + 60000);
    const contentHash = crypto.createHash('sha256').update(textToSend.trim()).digest('hex');
    let sendAttemptCreated = false;

    if (dbRelationalItem) {
      if (dbRelationalItem.status === 'APPROVED_AND_SENT' || dbRelationalItem.status === 'EDITED_AND_SENT') {
        return {
          success: false,
          error: `Approval item ${itemId} has already been sent (status: ${dbRelationalItem.status})`,
        };
      }
      if (dbRelationalItem.sendLockStatus === 'UNCERTAIN' || dbRelationalItem.sendLockStatus === 'MANUAL_REVIEW') {
        return {
          success: false,
          error: `Approval item ${itemId} is in ${dbRelationalItem.sendLockStatus} status and requires reconciliation before resending.`,
        };
      }

      // ATOMIC CLAIM: Atomically transition sendLockStatus from IDLE to SENDING in PostgreSQL
      // Serializes concurrent attempts and guarantees exactly one winner even across independent processes
      const claimResult = await prisma.$queryRaw<Array<{ id: string }>>`
        UPDATE "AiApprovalItem"
        SET "sendLockStatus" = 'SENDING',
            "activeSendAttemptId" = ${attemptId},
            "updatedAt" = NOW()
        WHERE "id" = ${itemId}
          AND "companyId" = ${companyId}
          AND "sendLockStatus" = 'IDLE'
          AND "status" NOT IN ('APPROVED_AND_SENT', 'EDITED_AND_SENT', 'REJECTED', 'BLOCKED')
        RETURNING "id"
      `;

      if (!claimResult || claimResult.length === 0) {
        return {
          success: false,
          error: `Approval item ${itemId} is already in the process of being sent or has already been sent.`,
        };
      }
    }

    // Evaluate Idempotency / Send Attempt record
    let existingAttempt: { status: string; outboundMessageId: string | null } | null = null;
    try {
      existingAttempt = await prisma.aiApprovalSendAttempt.findUnique({
        where: {
          companyIdSnapshot_approvalItemIdSnapshot_operationKey: {
            companyIdSnapshot: companyId,
            approvalItemIdSnapshot: itemId,
            operationKey,
          },
        },
        select: { status: true, outboundMessageId: true },
      });
    } catch {}

    if (existingAttempt) {
      if (existingAttempt.status === 'SENT') {
        if (dbRelationalItem) {
          await prisma.aiApprovalItem.updateMany({
            where: { id: itemId, activeSendAttemptId: attemptId },
            data: { sendLockStatus: 'IDLE', activeSendAttemptId: null },
          });
        }
        return {
          success: true,
          item,
          outboundMessageId: existingAttempt.outboundMessageId || item.outboundMessageId,
        };
      }
      if (existingAttempt.status === 'INITIATED') {
        if (dbRelationalItem) {
          await prisma.aiApprovalItem.updateMany({
            where: { id: itemId, activeSendAttemptId: attemptId },
            data: { sendLockStatus: 'IDLE', activeSendAttemptId: null },
          });
        }
        return {
          success: false,
          error: `Send attempt with operation key ${operationKey} is already in progress.`,
        };
      }
    }

    // Create durable attempt record in INITIATED status
    try {
      const comp = await prisma.company.findUnique({ where: { id: companyId }, select: { id: true } });
      if (comp) {
        await prisma.aiApprovalSendAttempt.create({
          data: {
            id: attemptId,
            companyId,
            companyIdSnapshot: companyId,
            approvalItemId: dbRelationalItem ? itemId : null,
            approvalItemIdSnapshot: itemId,
            operationKey,
            status: 'INITIATED',
            lockToken,
            lockExpiresAt,
            provider: options?.provider ? 'mock' : 'google',
            recipientSnapshot: item.customerEmail || 'unknown@example.com',
            contentHash,
            quotaPeriodStart: new Date(),
            quotaDeducted: false,
            sendStartedAt: new Date(),
          },
        });
        sendAttemptCreated = true;
      }
    } catch (attErr) {
      console.warn('[AI Approval Service] Non-critical SendAttempt creation note:', attErr);
    }

    const isEdited = Boolean(options?.finalDraft && options.finalDraft.trim() !== item.originalAiDraft.trim());
    let validation: ResponseValidationResult | undefined;
    if (isEdited) {
      const effectiveOverrides = [
        ...(item.updatedOverrides || []),
        ...(item.companyInstruction ? [`instruction: ${item.companyInstruction}`] : []),
      ];
      validation = validateEditedDraftText(textToSend, item.latestCustomerMessage, {
        currentTurnRequirements: item.currentTurnRequirements,
        restrictedTopics: item.restrictedTopics,
        commercialTermsDetected: item.commercialTermsDetected,
        updatedOverrides: effectiveOverrides,
        companyInstruction: item.companyInstruction,
      });
      if (!validation.isValid) {
        if (dbRelationalItem) {
          await prisma.aiApprovalItem.updateMany({
            where: { id: itemId, activeSendAttemptId: attemptId },
            data: { sendLockStatus: 'IDLE', activeSendAttemptId: null },
          });
        }
        return {
          success: false,
          error: `Validation failed: ${validation.issues.join('; ')}`,
        };
      }
    } else {
      validation = {
        isValid: true,
        issues: [],
        isGeneric: false,
        hasFabricatedPrice: false,
        hasFabricatedTimeline: false,
        hasRepeatedQuestion: false,
        hasPromptLeak: false,
        hasStaleTopic: false,
        hasUnverifiedCommercialClaim: false,
      };
    }

    // Authoritatively resolve target channel from trusted persisted metadata
    const targetChannel = await resolveItemChannel(item, companyId);

    if (targetChannel === 'whatsapp') {
      // 1. WhatsApp Access Verification (Independent Channel Authorization)
      const accessCheck = await requireAutomationAccess(companyId, AutomationType.whatsapp);
      if (!accessCheck.allowed) {
        if (dbRelationalItem) {
          await prisma.aiApprovalItem.updateMany({
            where: { id: itemId, activeSendAttemptId: attemptId },
            data: { sendLockStatus: 'IDLE', activeSendAttemptId: null },
          });
        }
        return {
          success: false,
          error: accessCheck.message || 'WhatsApp automation is locked or not authorized for this company.',
        };
      }

      // 1B. WhatsApp Connection Status Verification
      const waConn = await prisma.automationConnection.findUnique({
        where: {
          companyId_automationType: {
            companyId,
            automationType: AutomationType.whatsapp,
          },
        },
      });
      if (!waConn || waConn.status === ConnectionStatus.disconnected) {
        if (dbRelationalItem) {
          await prisma.aiApprovalItem.updateMany({
            where: { id: itemId, activeSendAttemptId: attemptId },
            data: { sendLockStatus: 'IDLE', activeSendAttemptId: null },
          });
        }
        return {
          success: false,
          error: 'WhatsApp automation connection is not active or connected for this company.',
        };
      }

      // 2. Dispatch via sendWhatsAppTextMessage
      const cleanPhone = (item.customerEmail || '').replace(/[^0-9]/g, '');
      const waSendResult = await sendWhatsAppTextMessage(cleanPhone, textToSend);

      if (!waSendResult.success) {
        if (dbRelationalItem) {
          await prisma.aiApprovalItem.updateMany({
            where: { id: itemId, activeSendAttemptId: attemptId },
            data: { sendLockStatus: 'IDLE', activeSendAttemptId: null },
          });
        }
        return {
          success: false,
          error: waSendResult.error || 'Failed to dispatch approved WhatsApp message.',
        };
      }

      const outboundMsgId = waSendResult.messageId || `wa_${Date.now()}`;
      const nowIso = new Date().toISOString();
      const updatedTimeline = [
        ...(item.activityTimeline || []),
        {
          id: `act_${Date.now()}_send`,
          timestamp: nowIso,
          step: 'Dispatched to Customer',
          details: `Sent approved response to +${cleanPhone} via WhatsApp Cloud API`,
          status: 'success' as const,
        },
      ];

      const finalStatus: ApprovalStatus = isEdited ? 'EDITED_AND_SENT' : 'APPROVED_AND_SENT';
      const updatedItem: AiApprovalItem = {
        ...item,
        status: finalStatus,
        currentDraft: textToSend,
        editedDraft: isEdited ? textToSend : item.editedDraft,
        isEdited: item.isEdited || isEdited,
        approvedBy: options?.userEmail || 'Operator',
        approvedAt: nowIso,
        sentAt: nowIso,
        outboundMessageId: outboundMsgId,
        finalSentMessage: textToSend,
        activityTimeline: updatedTimeline,
        updatedAt: nowIso,
      };

      await saveApprovalItem(updatedItem);

      if (dbRelationalItem) {
        await prisma.aiApprovalItem.updateMany({
          where: { id: itemId },
          data: {
            status: finalStatus,
            sendLockStatus: 'IDLE',
            activeSendAttemptId: null,
            currentDraft: textToSend,
            editedDraft: isEdited ? textToSend : undefined,
            isEdited: item.isEdited || isEdited,
            approvedBy: options?.userEmail || 'Operator',
            approvedAt: new Date(),
            sentAt: new Date(),
            outboundMessageId: outboundMsgId,
            finalSentMessage: textToSend,
          },
        });
      }

      if (sendAttemptCreated) {
        try {
          await prisma.aiApprovalSendAttempt.update({
            where: { id: attemptId },
            data: {
              status: 'COMPLETED',
              completedAt: new Date(),
            },
          });
        } catch {}
      }

      return {
        success: true,
        item: updatedItem,
        outboundMessageId: outboundMsgId,
      };
    }

    // 3. RETRIEVE OR INITIALIZE ACTIVE PROVIDER & MANAGE QUOTA RESERVATION
    // Platform Guard: Verify email automation access is authorized and not revoked
    const emailAccessCheck = await requireAutomationAccess(companyId, AutomationType.email);
    if (!emailAccessCheck.allowed) {
      if (dbRelationalItem) {
        await prisma.aiApprovalItem.updateMany({
          where: { id: itemId, activeSendAttemptId: attemptId },
          data: { sendLockStatus: 'IDLE', activeSendAttemptId: null },
        });
      }
      return {
        success: false,
        error: emailAccessCheck.message || 'Email automation is locked or revoked for this company.',
      };
    }

    let activeProvider = options?.provider;
    let quotaReserved = false;
    let companySenderAddress: string | undefined;

    if (!activeProvider) {
      // Production approve-and-send flow: Strictly require active real Gmail connection.
      // NEVER silently fall back to simulated provider.
      let connection;
      try {
        connection = await prisma.automationConnection.findUnique({
          where: {
            companyId_automationType: {
              companyId,
              automationType: AutomationType.email,
            },
          },
        });
      } catch (dbErr) {
        console.error(`[AI Approval Service] Failed to lookup connection for ${companyId}:`, dbErr);
      }

      if (!connection || connection.status !== ConnectionStatus.connected || connection.provider !== 'google') {
        if (dbRelationalItem) {
          await prisma.aiApprovalItem.updateMany({
            where: { id: itemId, activeSendAttemptId: attemptId },
            data: { sendLockStatus: 'IDLE', activeSendAttemptId: null },
          });
        }
        return {
          success: false,
          error: 'Gmail connection is not active. Reconnect Gmail before sending.',
        };
      }

      const currentMeta = (connection.metadata as Record<string, unknown>) || {};
      companySenderAddress =
        connection.displayName ||
        (currentMeta.googleEmail as string) ||
        (currentMeta.inboundEmail as string) ||
        undefined;

      // Reserve quota before dispatch
      try {
        const quotaReservation = await reserveEmailQuota(companyId, item.inboundMessageId);
        if (!quotaReservation.success) {
          if (dbRelationalItem) {
            await prisma.aiApprovalItem.updateMany({
              where: { id: itemId, activeSendAttemptId: attemptId },
              data: { sendLockStatus: 'IDLE', activeSendAttemptId: null },
            });
          }
          return {
            success: false,
            error: `Insufficient quota: ${quotaReservation.reason || 'Email quota limit reached'}`,
          };
        }
        quotaReserved = true;
        if (sendAttemptCreated) {
          try {
            await prisma.aiApprovalSendAttempt.update({
              where: { id: attemptId },
              data: { quotaDeducted: true },
            });
          } catch {}
        }
      } catch (quotaErr) {
        console.warn(`[AI Approval Service] Non-critical quota check warning for ${companyId}:`, quotaErr);
      }

      // Resolve company's real GoogleProvider with decrypted OAuth tokens
      try {
        activeProvider = await getGoogleProviderForCompany(companyId);
      } catch (authErr) {
        if (quotaReserved) {
          try {
            await releaseEmailQuota(companyId, item.inboundMessageId, 'OAUTH_CREDENTIALS_INVALID');
          } catch {
            // Non-critical quota release error
          }
        }
        if (dbRelationalItem) {
          await prisma.aiApprovalItem.updateMany({
            where: { id: itemId, activeSendAttemptId: attemptId },
            data: { sendLockStatus: 'IDLE', activeSendAttemptId: null },
          });
        }
        return {
          success: false,
          error: `Gmail authentication error: ${(authErr as Error).message || 'Invalid or missing OAuth credentials'}. Reconnect Gmail before sending.`,
        };
      }

      // Production safeguard: refuse simulation mode in real approve & send
      if (activeProvider instanceof GoogleProvider && activeProvider.isSimulated()) {
        if (quotaReserved) {
          try {
            await releaseEmailQuota(companyId, item.inboundMessageId, 'SIMULATION_NOT_ALLOWED_IN_PRODUCTION');
          } catch {}
        }
        return {
          success: false,
          error: 'Gmail connection is not active or operating in simulation mode. Reconnect Gmail before sending.',
        };
      }
    } else {
      // Test / explicit mock provider flow: preserve existing mock support
      try {
        const quotaReservation = await reserveEmailQuota(companyId, item.inboundMessageId);
        if (quotaReservation.success) {
          quotaReserved = true;
        }
      } catch (quotaErr) {
        console.warn(`[AI Approval Service] Non-critical quota check warning for ${companyId}:`, quotaErr);
      }

      try {
        const connection = await prisma.automationConnection.findUnique({
          where: {
            companyId_automationType: {
              companyId,
              automationType: AutomationType.email,
            },
          },
        });
        const currentMeta = (connection?.metadata as Record<string, unknown>) || {};
        companySenderAddress =
          connection?.displayName ||
          (currentMeta.googleEmail as string) ||
          (currentMeta.inboundEmail as string) ||
          undefined;
      } catch {
        // Non-critical metadata read failure
      }
    }

    const replySubject = item.subject.toLowerCase().startsWith('re:')
      ? item.subject
      : `Re: ${item.subject}`;

    const formattedHtml = formatApprovalEmailHtml({
      leadName: item.customerName || 'Valued Client',
      replyText: textToSend,
    });

    // Final pre-dispatch safety check against concurrent race conditions
    const finalDuplicateCheck = await hasOutboundReplyAlreadyBeenSent(
      item.inboundMessageId,
      item.inboundMessageId,
      companyId,
      activeProvider,
      item.gmailThreadId
    );
    if (finalDuplicateCheck) {
      if (quotaReserved) {
        try {
          await releaseEmailQuota(companyId, item.inboundMessageId, 'DUPLICATE_REPLY_ABORTED');
        } catch {}
      }
      return {
        success: false,
        error: `Outbound reply has already been sent for message ${item.inboundMessageId}`,
      };
    }

    // 4. SEND MESSAGE VIA GMAIL PROVIDER PRESERVING THREAD HEADERS
    let sendResult: SendEmailResult;
    try {
      sendResult = await activeProvider.sendMessage({
        to: item.customerEmail,
        from: companySenderAddress,
        subject: replySubject,
        text: textToSend,
        html: formattedHtml,
        inReplyTo: item.inReplyTo,
        references: item.references,
        metadata: {
          leadId: item.leadId,
          companyId,
          incomingGmailMessageId: item.inboundMessageId,
          ...(item.gmailThreadId ? { gmailThreadId: item.gmailThreadId } : {}),
        },
      });
    } catch (sendErr) {
      console.warn('[AI Approval Service] sendMessage threw error/timeout; checking thread evidence:', (sendErr as Error).message);
      sendResult = {
        success: false,
        error: (sendErr as Error).message || 'SEND_EXCEPTION',
      };
    }

    // 5. SAFEGUARD: Refuse simulated result if no explicit mock provider was passed
    if (!options?.provider && sendResult.simulated) {
      if (quotaReserved) {
        try {
          await releaseEmailQuota(companyId, item.inboundMessageId, 'SIMULATED_SEND_REJECTED');
        } catch {}
      }
      return {
        success: false,
        error: 'Simulated send is not permitted in production approval flow. Reconnect Gmail before sending.',
      };
    }

    // 6. ERROR HANDLING: Check for uncertain send before releasing quota & returning error
    if (!sendResult.success) {
      let verifiedOutboundSent = false;
      if (activeProvider?.hasOutboundReply && item.gmailThreadId) {
        try {
          verifiedOutboundSent = await activeProvider.hasOutboundReply(item.gmailThreadId, item.inboundMessageId);
        } catch (checkErr) {
          console.warn('[AI Approval Service] Failed to check outbound reply on thread for uncertain send:', checkErr);
        }
      }

      if (verifiedOutboundSent) {
        console.log(`[AI Approval Service] Reconciled uncertain send: Gmail thread evidence confirms message was sent for ${item.inboundMessageId}`);
        sendResult.success = true;
      }
    }

    if (!sendResult.success) {
      const isAmbiguousTimeout = /timeout|504|econnreset|etimedout|socket hang up|abort/i.test(sendResult.error || '');
      if (isAmbiguousTimeout) {
        if (sendAttemptCreated) {
          try {
            await prisma.aiApprovalSendAttempt.update({
              where: { id: attemptId },
              data: {
                status: 'UNCERTAIN',
                errorMessage: sendResult.error,
              },
            });
            if (dbRelationalItem) {
              await prisma.aiApprovalItem.update({
                where: { id: itemId },
                data: { sendLockStatus: 'UNCERTAIN' },
              });
            }
          } catch {}
        }
        return {
          success: false,
          error: `Dispatch operation timed out or was interrupted. Status marked UNCERTAIN for reconciliation: ${sendResult.error}`,
        };
      }

      if (quotaReserved) {
        try {
          await releaseEmailQuota(companyId, item.inboundMessageId, sendResult.error || 'SEND_FAILED');
        } catch {
          // Non-critical quota release error
        }
      }

      if (sendAttemptCreated) {
        try {
          await prisma.aiApprovalSendAttempt.update({
            where: { id: attemptId },
            data: {
              status: 'FAILED',
              errorMessage: sendResult.error,
              completedAt: new Date(),
            },
          });
          if (dbRelationalItem) {
            await prisma.aiApprovalItem.update({
              where: { id: itemId },
              data: { sendLockStatus: 'IDLE', activeSendAttemptId: null },
            });
          }
        } catch {}
      }

      const isAuthError =
        sendResult.statusCode === 401 ||
        /401|unauthorized|invalid_grant|token expired|credentials|invalid token/i.test(sendResult.error || '');

      const userFacingError = isAuthError
        ? `Gmail authentication expired or invalid: ${sendResult.error}. Reconnect Gmail before sending.`
        : (sendResult.error || 'Failed to dispatch email via Gmail provider');

      return {
        success: false,
        error: userFacingError,
      };
    }

    // 7. COMMIT QUOTA ON SUCCESS
    try {
      await commitEmailQuota(companyId, item.inboundMessageId, {
        leadId: item.leadId,
        outboundMessageId: sendResult.providerMessageId,
      });
    } catch (commitErr) {
      console.warn(`[AI Approval Service] Non-critical quota commit error for ${companyId}:`, commitErr);
    }

    // 8. UPDATE APPROVAL ITEM STATE & AUDIT TRAIL
    const now = new Date().toISOString();
    const wasEdited = item.isEdited || (options?.finalDraft && options.finalDraft.trim() !== item.originalAiDraft);

    item.status = wasEdited ? 'EDITED_AND_SENT' : 'APPROVED_AND_SENT';
    item.currentDraft = textToSend;
    if (wasEdited) {
      item.editedDraft = textToSend;
      item.isEdited = true;
    }
    item.approvedBy = options?.userEmail || 'company_user';
    item.approvedAt = now;
    item.sentAt = now;
    item.outboundMessageId = sendResult.providerMessageId;
    item.policySnapshot = item.restrictedTopics || [];
    item.finalSentMessage = textToSend;
    item.validationResult = validation;
    item.knowledgeSaved = false;
    item.updatedAt = now;

    const timeline = item.activityTimeline || [];
    timeline.push({
      id: `act_${Date.now()}_send`,
      timestamp: now,
      step: wasEdited ? 'Edited & Dispatched' : 'Approved & Dispatched',
      details: `Response dispatched to ${item.customerEmail} via Gmail. Provider ID: ${sendResult.providerMessageId}`,
      status: 'success',
    });
    item.activityTimeline = timeline;

    if (sendAttemptCreated) {
      try {
        await prisma.aiApprovalSendAttempt.update({
          where: { id: attemptId },
          data: {
            status: 'SENT',
            outboundMessageId: sendResult.providerMessageId,
            completedAt: new Date(),
          },
        });
        if (dbRelationalItem) {
          await prisma.aiApprovalItem.update({
            where: { id: itemId },
            data: {
              sendLockStatus: 'IDLE',
              activeSendAttemptId: null,
            },
          });
        }
      } catch {}
    }

    await saveApprovalItem(item);

    console.log('[DIAGNOSTIC_DATA_FLOW]', JSON.stringify({
      flowStage: 'APPROVED_OUTBOUND_SENT',
      approvalItemId: item.id,
      gmailMessageId: item.inboundMessageId,
      gmailThreadId: item.gmailThreadId || null,
      companyId,
      subject: item.subject,
      parsedBodySnippet: item.latestCustomerMessage.substring(0, 120),
      sentDraftSnippet: textToSend.substring(0, 140),
      wasEdited,
      approvedBy: options?.userEmail || 'company_user',
      outboundSent: true,
      outboundMessageId: sendResult.providerMessageId,
    }));

    // 9. LOG AGENT CHAT MESSAGE ON LEAD RECORD (safe check if lead exists)
    try {
      if (item.leadId) {
        const leadExists = await prisma.lead.findUnique({ where: { id: item.leadId } });
        if (leadExists) {
        await prisma.chatMessage.create({
          data: {
            leadId: item.leadId,
            sender: 'agent',
            text: textToSend,
            options: [],
            extractedDataSnapshot: {
              approvedBy: options?.userEmail || 'company_user',
              approvedAt: now,
              approvalItemId: item.id,
              status: item.status,
              outboundMessageId: sendResult.providerMessageId,
              gmailThreadId: item.gmailThreadId,
            } as unknown as Prisma.InputJsonValue,
          },
        });
        }
      }
    } catch (chatErr) {
      console.warn('[AI Approval Service] Non-critical ChatMessage record creation error:', chatErr);
    }

  const auditRecord = {
    companyId,
    leadId: item.leadId,
    gmailThreadId: item.gmailThreadId,
    inboundMessageId: item.inboundMessageId,
    originalCustomerMessage: item.latestCustomerMessage,
    latestCustomerMessage: item.latestCustomerMessage,
    intent: item.intent,
    riskLevel: item.riskLevel,
    permissionDecision: item.permissionDecision,
    policySnapshot: item.restrictedTopics,
    restrictedTopics: item.restrictedTopics,
    selectedDraft: item.originalAiDraft,
    originalAiDraft: item.originalAiDraft,
    selectedVariation: item.selectedVariation,
    companyEditedDraft: wasEdited ? textToSend : undefined,
    finalEditedResponse: textToSend,
    finalSentMessage: textToSend,
    approver: options?.userEmail || 'company_user',
    approvingUser: options?.userEmail || 'company_user',
    approvedTimestamp: now,
    timestamp: now,
    outboundMessageId: sendResult.providerMessageId,
    validationResult: validation,
    knowledgeSaveDecision: false,
  };

    return {
      success: true,
      item,
      outboundMessageId: sendResult.providerMessageId,
      auditRecord,
    };
  } finally {
    inFlightSendingItems.delete(itemId);
  }
}

/**
 * Internal helper to persist an approval item both to memory and to Neon DB connection metadata.
 */
async function saveApprovalItem(item: AiApprovalItem): Promise<void> {
  memoryApprovalQueue.set(item.id, item);

  try {
    const companyExists = await prisma.company.findUnique({
      where: { id: item.companyId },
      select: { id: true },
    });

    if (companyExists) {
      let validLeadId: string | null = null;
      if (item.leadId) {
        const leadMatch = await prisma.lead.findUnique({
          where: { id: item.leadId },
          select: { id: true, companyId: true },
        });
        if (leadMatch && leadMatch.companyId === item.companyId) {
          validLeadId = leadMatch.id;
        }
      }

      await prisma.aiApprovalItem.upsert({
        where: { id: item.id },
        create: {
          id: item.id,
          companyId: item.companyId,
          leadId: validLeadId,
          leadIdSnapshot: item.leadId || 'UNKNOWN_LEAD',
          customerEmailSnapshot: item.customerEmail || 'unknown@example.com',
          customerNameSnapshot: item.customerName || 'Unknown',
          gmailThreadId: item.gmailThreadId,
          inboundMessageId: item.inboundMessageId || item.id,
          subject: item.subject || 'No Subject',
          latestCustomerMessage: item.latestCustomerMessage || '',
          conversationHistory: (item.conversationHistory as unknown as Prisma.InputJsonValue) || [],
          intent: item.intent || 'GENERAL_INQUIRY',
          riskLevel: item.riskLevel || 'LOW',
          permissionDecision: item.permissionDecision || 'REQUIRE_APPROVAL',
          restrictedTopics: item.restrictedTopics || [],
          whyApprovalRequired: item.whyApprovalRequired || [],
          currentTurnRequirements: (item.currentTurnRequirements as unknown as Prisma.InputJsonValue) || [],
          commercialTermsDetected: item.commercialTermsDetected || [],
          updatedOverrides: (item.updatedOverrides as unknown as Prisma.InputJsonValue) || [],
          customerHoldingResponse: item.customerHoldingResponse,
          holdingResponseSent: Boolean(item.holdingResponseSent),
          holdingResponseSentAt: item.holdingResponseSentAt ? new Date(item.holdingResponseSentAt) : null,
          holdingOutboundMessageId: item.holdingOutboundMessageId,
          variations: item.variations as unknown as Prisma.InputJsonValue,
          selectedVariation: item.selectedVariation || 'professional',
          regeneratedVersions: (item.regeneratedVersions as unknown as Prisma.InputJsonValue) || [],
          currentDraft: item.currentDraft || '',
          originalAiDraft: item.originalAiDraft || '',
          editedDraft: item.editedDraft,
          isEdited: Boolean(item.isEdited),
          companyInstruction: item.companyInstruction,
          status: item.status,
          sendLockStatus: 'IDLE',
          rejectionReason: item.rejectionReason,
          approvedBy: item.approvedBy,
          approvedAt: item.approvedAt ? new Date(item.approvedAt) : null,
          sentAt: item.sentAt ? new Date(item.sentAt) : null,
          outboundMessageId: item.outboundMessageId,
          policySnapshot: (item.policySnapshot as unknown as Prisma.InputJsonValue) || Prisma.DbNull,
          finalSentMessage: item.finalSentMessage,
          validationResult: (item.validationResult as unknown as Prisma.InputJsonValue) || Prisma.DbNull,
          knowledgeSaved: Boolean(item.knowledgeSaved),
          activityTimeline: (item.activityTimeline as unknown as Prisma.InputJsonValue) || [],
          inReplyTo: item.inReplyTo,
          references: item.references,
          createdAt: item.createdAt ? new Date(item.createdAt) : new Date(),
          updatedAt: item.updatedAt ? new Date(item.updatedAt) : new Date(),
        },
        update: {
          currentDraft: item.currentDraft,
          selectedVariation: item.selectedVariation,
          editedDraft: item.editedDraft,
          isEdited: Boolean(item.isEdited),
          status: item.status,
          rejectionReason: item.rejectionReason,
          approvedBy: item.approvedBy,
          approvedAt: item.approvedAt ? new Date(item.approvedAt) : null,
          sentAt: item.sentAt ? new Date(item.sentAt) : null,
          outboundMessageId: item.outboundMessageId,
          finalSentMessage: item.finalSentMessage,
          validationResult: (item.validationResult as unknown as Prisma.InputJsonValue) || Prisma.DbNull,
          knowledgeSaved: Boolean(item.knowledgeSaved),
          activityTimeline: (item.activityTimeline as unknown as Prisma.InputJsonValue) || [],
          variations: item.variations as unknown as Prisma.InputJsonValue,
          regeneratedVersions: (item.regeneratedVersions as unknown as Prisma.InputJsonValue) || [],
          updatedOverrides: (item.updatedOverrides as unknown as Prisma.InputJsonValue) || [],
          updatedAt: item.updatedAt ? new Date(item.updatedAt) : new Date(),
        },
      });
    }
  } catch (relationalErr) {
    console.warn('[AI Approval Service] Non-critical relational DB save notice for ' + item.id + ':', relationalErr);
  }


  try {
    const connection = await prisma.automationConnection.findUnique({
      where: {
        companyId_automationType: {
          companyId: item.companyId,
          automationType: 'email',
        },
      },
    });

    if (connection) {
      const currentMeta = (connection.metadata as Record<string, unknown>) || {};
      const approvalQueue = (currentMeta.approvalQueue as Record<string, AiApprovalItem>) || {};
      approvalQueue[item.id] = item;

      await prisma.automationConnection.update({
        where: { id: connection.id },
        data: {
          metadata: {
            ...currentMeta,
            approvalQueue,
          } as unknown as Prisma.InputJsonValue,
        },
      });
    }
  } catch (err) {
    console.warn(`[AI Approval Service] Non-critical DB save notice for ${item.id}:`, err);
  }
}

function formatApprovalEmailHtml(params: {
  leadName: string;
  replyText: string;
}): string {
  const paragraphs = params.replyText
    .split(/\n\n+/)
    .map((p) => `<p style="margin: 0 0 16px 0; font-size: 15px; line-height: 1.6; color: #1e293b;">${p.trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;')}</p>`)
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


/**
 * Reconciles send attempts stuck in UNCERTAIN or expired INITIATED status against Gmail thread records.
 * STRICT SAFETY: Never automatically retries or dispatches duplicate emails.
 * Only verifies whether an outbound message was already accepted/delivered by Google.
 */
export async function reconcileUncertainSendAttempts(companyId?: string): Promise<{
  reconciledCount: number;
  markedSent: number;
  markedFailed: number;
  markedManualReview: number;
}> {
  const now = new Date();
  // Safe aging window: Ensure attempt has aged at least 15 seconds to allow Gmail eventual consistency indexing
  const ageThreshold = new Date(Date.now() - 15000);
  const whereClause: Prisma.AiApprovalSendAttemptWhereInput = {
    OR: [
      { status: 'UNCERTAIN', sendStartedAt: { lt: ageThreshold } },
      { status: 'INITIATED', lockExpiresAt: { lt: now } },
    ],
    ...(companyId ? { companyIdSnapshot: companyId } : {}),
  };

  const attempts = await prisma.aiApprovalSendAttempt.findMany({
    where: whereClause,
    take: 50,
  });

  let markedSent = 0;
  let markedFailed = 0;
  let markedManualReview = 0;

  for (const attempt of attempts) {
    try {
      const cId = attempt.companyIdSnapshot;
      const itemId = attempt.approvalItemIdSnapshot;
      const item = await getApprovalItem(cId, itemId);

      if (!item) {
        await prisma.aiApprovalSendAttempt.update({
          where: { id: attempt.id },
          data: { status: 'FAILED', errorMessage: 'Associated approval item not found during reconciliation', completedAt: now },
        });
        markedFailed++;
        continue;
      }

      let outboundSent = false;
      const verifiedMessageId: string | undefined = undefined;

      try {
        const provider = await getGoogleProviderForCompany(cId);
        if (item.gmailThreadId && provider?.hasOutboundReply) {
          outboundSent = await provider.hasOutboundReply(item.gmailThreadId, item.inboundMessageId);
        }
      } catch (checkErr) {
        console.warn(`[Reconciliation] Provider check error for attempt ${attempt.id}:`, checkErr);
      }

      if (outboundSent) {
        const updateRes = await prisma.aiApprovalSendAttempt.updateMany({
          where: {
            id: attempt.id,
            status: { in: ['UNCERTAIN', 'INITIATED'] },
          },
          data: {
            status: 'SENT',
            completedAt: now,
          },
        });

        if (updateRes.count > 0) {
          await prisma.aiApprovalItem.updateMany({
            where: { id: itemId },
            data: {
              status: item.isEdited ? 'EDITED_AND_SENT' : 'APPROVED_AND_SENT',
              sendLockStatus: 'IDLE',
              activeSendAttemptId: null,
              sentAt: now,
            },
          });

          try {
            await commitEmailQuota(cId, item.inboundMessageId, {
              leadId: item.leadId,
              outboundMessageId: verifiedMessageId || attempt.outboundMessageId,
              reservedPeriodStart: attempt.quotaPeriodStart,
            });
          } catch {}

          markedSent++;
        }
      } else {
        // SAFE QUARANTINE: Absence from Gmail thread check is NEVER definitive proof of non-delivery.
        // Marking as FAILED and unlocking to IDLE would risk duplicate emails!
        // Instead, transition attempt to MANUAL_REVIEW and lock the item in MANUAL_REVIEW.
        const updateRes = await prisma.aiApprovalSendAttempt.updateMany({
          where: {
            id: attempt.id,
            status: { in: ['UNCERTAIN', 'INITIATED'] },
          },
          data: {
            status: 'MANUAL_REVIEW',
            errorMessage: 'Ambiguous delivery: Outbound message not confirmed in Gmail thread. Quarantined for manual review to prevent duplicate sends.',
            completedAt: now,
          },
        });

        if (updateRes.count > 0) {
          await prisma.aiApprovalItem.updateMany({
            where: { id: itemId },
            data: {
              sendLockStatus: 'MANUAL_REVIEW',
            },
          });
          markedManualReview++;
        }
      }
    } catch (recErr) {
      console.error(`[Reconciliation] Error processing attempt ${attempt.id}:`, recErr);
    }
  }

  return {
    reconciledCount: attempts.length,
    markedSent,
    markedFailed,
    markedManualReview,
  };
}

/**
 * Evaluates operational AI approval mode eligibility for an inbound customer inquiry proposal.
 *
 * Implements Phase 3 Milestone B boundaries:
 * 1. Approval Mode (default):
 *    - Inbound inquiry enters the human approval queue (READY_FOR_REVIEW).
 *    - No message is sent without human approval.
 * 2. Auto Mode:
 *    - Eligible, verified, authorized and low-risk responses may be sent automatically.
 *    - Unsupported, conflicting, uncertain or restricted responses MUST be escalated to human approval.
 *    - Authorization must be checked immediately before dispatch.
 *    - Remains disabled by default; not enabled for real customers during evaluation.
 * 3. Restricted Mode:
 *    - AI may only perform explicitly permitted operations.
 *    - Disallowed actions are blocked at execution time.
 *    - Restricted operations can never be bypassed through another channel or API.
 */
export function evaluateApprovalModeEligibility(params: {
  companyId: string;
  permissionConfig: CompanyPermissionConfig;
  permissionEvaluation: PermissionEvaluationResult;
  universalSynthesisResult?: ResponseSynthesisResult;
  automationAccessAllowed: boolean;
  channel: 'email' | 'whatsapp';
}): ApprovalModeEligibilityResult {
  const {
    permissionConfig,
    permissionEvaluation,
    universalSynthesisResult,
    automationAccessAllowed,
  } = params;

  const mode = permissionConfig.autonomyMode || 'LIMITED_ACCESS';
  const reasons: string[] = [];

  // Check 1: Emergency Outbound Pause (Overrides all modes)
  if (permissionConfig.outboundPaused) {
    return {
      mode,
      eligibleForAutoSend: false,
      requiresHumanApproval: true,
      blockedAtExecutionTime: false,
      reasons: ['Emergency outbound pause is active: all customer responses require human approval.'],
      suggestedQueueStatus: 'READY_FOR_REVIEW',
    };
  }

  // Check 2: Restricted Mode
  if (mode === 'RESTRICTED_MODE') {
    if (permissionEvaluation.decision === 'BLOCKED') {
      return {
        mode,
        eligibleForAutoSend: false,
        requiresHumanApproval: true,
        blockedAtExecutionTime: true,
        reasons: ['Restricted Mode active: Disallowed action or inquiry blocked at execution boundary.'],
        suggestedQueueStatus: 'READY_FOR_REVIEW',
      };
    }
    return {
      mode,
      eligibleForAutoSend: false,
      requiresHumanApproval: true,
      blockedAtExecutionTime: false,
      reasons: ['Restricted Mode active: Outbound communication requires explicit human authorization.'],
      suggestedQueueStatus: 'READY_FOR_REVIEW',
    };
  }

  // Check 3: Approval Mode / Limited Access / No Autonomous Access (Default Operational Baseline)
  if (mode === 'APPROVAL_MODE' || mode === 'LIMITED_ACCESS' || mode === 'NO_AUTONOMOUS_ACCESS') {
    return {
      mode,
      eligibleForAutoSend: false,
      requiresHumanApproval: true,
      blockedAtExecutionTime: false,
      reasons: ['Approval Mode active: Inbound inquiry proposals are queued for human review.'],
      suggestedQueueStatus: 'READY_FOR_REVIEW',
    };
  }

  // Check 4: Auto Mode (Only if explicitly set to AUTO_MODE)
  if (mode === 'AUTO_MODE') {
    // Immediate pre-dispatch authorization check
    if (!automationAccessAllowed) {
      return {
        mode,
        eligibleForAutoSend: false,
        requiresHumanApproval: true,
        blockedAtExecutionTime: true,
        reasons: ['Auto Mode dispatch blocked: Automation access is not authorized or is locked for this company.'],
        suggestedQueueStatus: 'READY_FOR_REVIEW',
      };
    }

    if (permissionEvaluation.decision !== 'SAFE_AUTO_REPLY') {
      reasons.push(`Permission decision is "${permissionEvaluation.decision}"; human approval required.`);
    }

    if (permissionEvaluation.riskLevel !== 'LOW') {
      reasons.push(`Risk level is "${permissionEvaluation.riskLevel}"; elevated risk requires human approval.`);
    }

    if (universalSynthesisResult) {
      if (!universalSynthesisResult.isFullyGrounded) {
        reasons.push('Response is not 100% grounded in verified evidence; escalated to approval queue.');
      }
      if (!universalSynthesisResult.validationResult.isValid) {
        reasons.push(`Response validation failed (${universalSynthesisResult.validationResult.issues.join(', ')}); escalated.`);
      }
      if (universalSynthesisResult.answerabilityReport.overallState !== 'ALL_ANSWERABLE') {
        reasons.push(`Inquiry contains uncertain/unsupported questions (${universalSynthesisResult.answerabilityReport.overallState}); escalated to human review.`);
      }
      if (universalSynthesisResult.usedFallback) {
        reasons.push(`Engine used heuristic fallback (${universalSynthesisResult.fallbackReason || 'fallback'}); human signoff required.`);
      }
    } else {
      reasons.push('Universal Engine synthesis result missing; cannot auto-send.');
    }

    if (reasons.length > 0) {
      return {
        mode,
        eligibleForAutoSend: false,
        requiresHumanApproval: true,
        blockedAtExecutionTime: false,
        reasons,
        suggestedQueueStatus: 'READY_FOR_REVIEW',
      };
    }

    return {
      mode,
      eligibleForAutoSend: true,
      requiresHumanApproval: true,
      blockedAtExecutionTime: false,
      reasons: ['In controlled evaluation Auto Mode is eligible, but the current production release requires human operator authorization before sending.'],
      suggestedQueueStatus: 'READY_FOR_REVIEW',
    };
  }

  return {
    mode,
    eligibleForAutoSend: false,
    requiresHumanApproval: true,
    blockedAtExecutionTime: false,
    reasons: ['Default approval requirement.'],
    suggestedQueueStatus: 'READY_FOR_REVIEW',
  };
}
