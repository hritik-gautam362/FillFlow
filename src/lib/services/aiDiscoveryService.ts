import { prisma } from '@/lib/prisma';
import { MessageSender, LeadStatus, Complexity, Prisma } from '@prisma/client';
import { createChatMessage, getConversationHistory } from '@/lib/services/chatService';
import { updateLead, UpdateLeadInput } from '@/lib/services/leadService';
import { createProjectBrief, getProjectBriefByLeadId } from '@/lib/services/briefService';
import { ExtractedRequirements, ConversationState, CompanyContext } from '@/lib/ai/types';
import { validateCustomerResponse, isCourtesyClosing, ResponseValidationResult } from '@/lib/ai/responseValidator';
import { validateAndNormalizeModelOutput } from '@/lib/ai/validator';
import { buildStructuredConversationContext, StructuredConversationContext } from '@/lib/ai/conversationMemory';
import { evaluatePermissionAndRisk, buildApprovalQueueMetadata } from '@/lib/ai/permissionEngine';
import { PermissionEvaluationResult, CompanyKnowledgeItem } from '@/lib/ai/permissionTypes';
import { getCompanyPermissionConfig, getCompanyKnowledge } from '@/lib/services/companyPermissionService';
import { generateUniversalResponse, ResponseSynthesisResult } from '@/lib/ai/responseSynthesisEngine';
import { PriorityIntentResolver } from '@/lib/ai/orchestration/intentResolver';
import { DomainControlRegistry } from '@/lib/ai/orchestration/domainRegistry';
import { evaluateDraftQuestionCompleteness } from '@/lib/ai/supportQualification';

export interface ProcessDiscoveryMessageParams {
  leadId: string;
  messageText: string;
  whatsappMessageId?: string;
  emailMessageId?: string;
  providerMetadata?: Record<string, unknown>;
  companyContext?: CompanyContext;
}

export interface ProcessDiscoveryMessageResult {
  reply: string;
  options?: string[];
  extractedRequirements: ExtractedRequirements;
  leadId: string;
  readyForBrief: boolean;
  briefCreated: boolean;
  conversationState?: ConversationState;
  requiresReply?: boolean;
  clientQuestionAnswered?: boolean;
  nextBestQuestion?: string | null;
  validationResult?: ResponseValidationResult;
  usedFallback?: boolean;
  fallbackReason?: string;
  agentMessageRecord: {
    id: string;
    text: string;
    options: string[];
    createdAt: Date;
    extractedDataSnapshot?: Record<string, unknown>;
  };
  permissionEvaluation?: PermissionEvaluationResult;
  structuredContext?: StructuredConversationContext;
  universalSynthesisResult?: ResponseSynthesisResult;
}

/**
 * Shared AI Requirement Discovery Pipeline.
 * Used identically by Web Chat and WhatsApp Cloud API webhook.
 */
export async function processDiscoveryMessage(
  params: ProcessDiscoveryMessageParams
): Promise<ProcessDiscoveryMessageResult> {
  const { leadId, messageText, whatsappMessageId, emailMessageId, providerMetadata, companyContext } = params;
  const trimmedMessage = messageText.trim();

  // 1. Save Client Message in Neon DB
  const snapshotData = whatsappMessageId
    ? { whatsappMessageId }
    : emailMessageId
    ? { emailMessageId, providerMessageId: emailMessageId, ...(providerMetadata || {}) }
    : providerMetadata
    ? { ...providerMetadata }
    : undefined;

  await createChatMessage({
    leadId,
    sender: MessageSender.client,
    text: trimmedMessage,
    extractedDataSnapshot: snapshotData
      ? (snapshotData as unknown as Prisma.InputJsonValue)
      : undefined,
  });

  // 2. Retrieve Conversation History & Cumulative Requirements for Context
  const rawHistory = await getConversationHistory(leadId);

  const isEmail = providerMetadata?.channel === 'email';
  const isEmailSameThread = providerMetadata?.isSameThread === true;
  const currentGmailThreadId = providerMetadata?.gmailThreadId as string | undefined;

  let scopedHistory = rawHistory;
  if (isEmail) {
    if (!isEmailSameThread) {
      // New email thread: start clean for this conversation thread
      scopedHistory = rawHistory.slice(-1);
    } else if (currentGmailThreadId) {
      // Existing thread: filter rawHistory to messages matching this thread
      const threadMatches = rawHistory.filter((m) => {
        const snap = (m.extractedDataSnapshot as Record<string, unknown>) || {};
        return snap.gmailThreadId === currentGmailThreadId;
      });
      if (threadMatches.length > 0) {
        scopedHistory = threadMatches;
      } else {
        // If no prior message in rawHistory matches this threadId, treat as isolated thread
        scopedHistory = rawHistory.slice(-1);
      }
    }
  }

  const history = scopedHistory.map((m) => ({
    sender: m.sender as 'client' | 'agent' | 'system',
    text: m.text,
  }));

  // Find the latest extraction snapshot from prior agent messages in this scoped conversation
  const lastAgentMsgWithData = [...scopedHistory]
    .reverse()
    .find((m) => m.sender === MessageSender.agent && m.extractedDataSnapshot);

  const priorSnapshotRaw = lastAgentMsgWithData?.extractedDataSnapshot as Record<string, unknown> | undefined;
  const priorSnapshot = (priorSnapshotRaw?.requirements
    ? priorSnapshotRaw.requirements
    : priorSnapshotRaw) as Partial<ExtractedRequirements> | undefined;

  // Retrieve lead record to ensure any saved facts in DB survive across turns
  const leadRecord = await prisma.lead.findUnique({
    where: { id: leadId },
  });

  const historyBeforeLatest = history.slice(0, -1);
  const intentStr = providerMetadata?.intent ? String(providerMetadata.intent) : undefined;
  const previousIntentStr = providerMetadata?.previousIntent ? String(providerMetadata.previousIntent) : undefined;
  const subjectStr = providerMetadata?.subject ? String(providerMetadata.subject) : undefined;
  const senderStr = providerMetadata?.sender ? String(providerMetadata.sender) : undefined;
  const threadIdStr = providerMetadata?.gmailThreadId ? String(providerMetadata.gmailThreadId) : (emailMessageId || whatsappMessageId || leadId);
  const messageIdStr = emailMessageId || whatsappMessageId || `msg-${Date.now()}`;

  // Build cumulative structured conversation memory across history and latest message
  // For email threads: only inherit requirements from THIS thread's prior snapshots,
  // never inject stale projectType or budget from past unrelated projects/threads!
  const threadScopedRequirements: Partial<ExtractedRequirements> = isEmail
    ? (isEmailSameThread ? (priorSnapshot || {}) : {})
    : {
        ...(leadRecord?.projectType ? { projectType: leadRecord.projectType } : {}),
        ...(leadRecord?.estimatedBudget ? { budget: leadRecord.estimatedBudget } : {}),
        ...(leadRecord?.requestedTimeline ? { timeline: leadRecord.requestedTimeline } : {}),
        ...(priorSnapshot || {}),
      };

  const structuredContext = buildStructuredConversationContext({
    history: historyBeforeLatest,
    latestMessage: trimmedMessage,
    previousRequirements: threadScopedRequirements,
    companyContext,
    currentIntent: intentStr,
    previousIntent: previousIntentStr,
    subject: subjectStr,
  });

  const explicitSignoffMatch = trimmedMessage.match(/(?:thanks|regards|sincerely|cheers|best|warm\s+regards),?\s*\n+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/i);
  const activeSenderName =
    (providerMetadata?.senderName && typeof providerMetadata.senderName === 'string' && !providerMetadata.senderName.includes('@'))
      ? (providerMetadata.senderName as string).trim()
      : (explicitSignoffMatch && explicitSignoffMatch[1] ? explicitSignoffMatch[1].trim() : leadRecord?.clientName);

  const previousRequirements: Partial<ExtractedRequirements> = (isEmail && !isEmailSameThread)
    ? {
        ...(activeSenderName ? { clientName: activeSenderName } : {}),
        ...(leadRecord?.email ? { email: leadRecord.email } : {}),
        ...(leadRecord?.phone ? { phone: leadRecord.phone } : {}),
      }
    : {
        ...(isEmail ? {} : (leadRecord?.projectType ? { projectType: leadRecord.projectType } : {})),
        ...(isEmail ? {} : (leadRecord?.estimatedBudget ? { budget: leadRecord.estimatedBudget } : {})),
        ...(isEmail ? {} : (leadRecord?.requestedTimeline ? { timeline: leadRecord.requestedTimeline } : {})),
        ...(leadRecord?.clientName ? { clientName: leadRecord.clientName } : {}),
        ...(priorSnapshot || {}),
        ...(structuredContext.facts.businessType ? { businessType: structuredContext.facts.businessType } : {}),
        ...(structuredContext.facts.projectType ? { projectType: structuredContext.facts.projectType } : {}),
        ...(structuredContext.facts.budget ? { budget: structuredContext.facts.budget } : {}),
        ...(structuredContext.facts.timeline ? { timeline: structuredContext.facts.timeline } : {}),
        ...(structuredContext.facts.productCount ? { productCount: structuredContext.facts.productCount } : {}),
        ...(structuredContext.facts.features.length > 0 ? { features: structuredContext.facts.features } : {}),
        ...(structuredContext.facts.paymentRequirements ? { paymentGateway: structuredContext.facts.paymentRequirements } : {}),
        ...(structuredContext.facts.checkoutPreference ? { checkoutPreference: structuredContext.facts.checkoutPreference } : {}),
      };

  // Concept 2: Priority-Based Intent Resolution
  // Enforces 5-level hierarchy: Explicit objective/action strictly overrides incidental words
  const intentResolution = PriorityIntentResolver.resolveIntent({
    messageText: trimmedMessage,
    subject: subjectStr,
    previousThreadIntent: previousIntentStr,
    classifiedIntent: intentStr,
    isSameThread: Boolean(isEmailSameThread),
  });
  let effectiveIntent = intentResolution.resolvedIntent;
  const effectiveDomain = DomainControlRegistry.resolveDomainForIntent(effectiveIntent);

  // Find effective companyId strictly for tenant isolation
  const effectiveCompanyId = companyContext?.companyId || leadRecord?.companyId;

  // Load verified company knowledge from database
  let verifiedKnowledgeItems: CompanyKnowledgeItem[] = [];
  let unverifiedKnowledgeItems: CompanyKnowledgeItem[] = [];
  if (effectiveCompanyId) {
    const allCompanyKnowledge = await getCompanyKnowledge(effectiveCompanyId);
    verifiedKnowledgeItems = allCompanyKnowledge.filter(
      (k) => (k.verified || k.status === 'VERIFIED') && k.enabled !== false
    );
    unverifiedKnowledgeItems = allCompanyKnowledge.filter(
      (k) => !k.verified && k.status !== 'VERIFIED'
    );
  }

  const effectiveCompanyContext: CompanyContext = {
    ...(companyContext || {}),
    companyId: effectiveCompanyId,
    name: companyContext?.name || leadRecord?.companyName || 'our company',
    companyKnowledge: verifiedKnowledgeItems,
    unverifiedKnowledge: unverifiedKnowledgeItems,
  };

  // Evaluate AI Permission & Risk Level using Company's Topic Policies, Knowledge, and Autonomy Settings
  const companyPermissionConfig = await getCompanyPermissionConfig(effectiveCompanyId);
  const permissionEvaluation = evaluatePermissionAndRisk({
    messageText: trimmedMessage,
    history: historyBeforeLatest,
    intent: effectiveIntent,
    companyContext: effectiveCompanyContext,
    config: companyPermissionConfig,
    structuredContext,
    leadId,
    companyId: effectiveCompanyId,
    gmailThreadId: currentGmailThreadId,
  });

  // 3. Check for Courtesy Closing / Acknowledgement
  let aiOutput: {
    reply: string;
    conversationState: ConversationState;
    requiresReply: boolean;
    clientQuestionAnswered?: boolean;
    nextBestQuestion?: string | null;
    extractedRequirements: ExtractedRequirements;
    options: string[];
    usedFallback?: boolean;
    fallbackReason?: string;
  };
  let usedFallback = false;
  const isCourtesy = isCourtesyClosing(trimmedMessage);
  let universalSynthesisResult: ResponseSynthesisResult | undefined;

  if (isCourtesy) {
    console.log(`[AI Discovery] Courtesy closing detected for message: "${trimmedMessage}" -> NO_RESPONSE_NEEDED`);
    aiOutput = {
      reply: '',
      conversationState: 'NO_RESPONSE_NEEDED' as ConversationState,
      requiresReply: false,
      clientQuestionAnswered: true,
      nextBestQuestion: null,
      extractedRequirements: (previousRequirements || {
        qualificationScore: 20,
        projectType: 'General Inquiry',
        techStack: [],
        features: [],
        missingFields: [],
        readyForBrief: false,
      }) as ExtractedRequirements,
      options: [],
      usedFallback: false,
    };
  } else {
    // Phase 2.3 Universal Evidence-Grounded Engine (Controlled Evaluation & Inquiry Draft Synthesis)
    let synthesisFailed = false;
    let failureReason: string | undefined;

    if (effectiveCompanyId) {
      console.log(`[AI Discovery] Invoking Universal AI Engine (Controlled Evaluation): leadId=${leadId}, companyId=${effectiveCompanyId}, intent="${effectiveIntent || 'none'}", historyLen=${historyBeforeLatest.length}, verifiedKnowledgeCount=${verifiedKnowledgeItems.length}`);
      try {
        universalSynthesisResult = await generateUniversalResponse({
          companyId: effectiveCompanyId,
          customerMessage: trimmedMessage,
          history: historyBeforeLatest,
          companyContext: effectiveCompanyContext,
          channel: isEmail ? 'email' : whatsappMessageId ? 'whatsapp' : 'web_chat',
          skipPersistence: false,
          customerSenderEmail: senderStr,
          subject: subjectStr,
        });

        console.log(`[UNIVERSAL_ENGINE_EVALUATION] leadId=${leadId}, state=${universalSynthesisResult.answerabilityReport.overallState}, decision=${universalSynthesisResult.permissionDecision}, grounded=${universalSynthesisResult.isFullyGrounded}, reply="${universalSynthesisResult.reply.substring(0, 80)}..."`);
      } catch (universalErr) {
        synthesisFailed = true;
        failureReason = `UNIVERSAL_ENGINE_ERROR: ${(universalErr as Error).message || 'Synthesis exception'}`;
        console.error('[AI Discovery Engine Error]: Universal Engine execution failed:', failureReason);
      }
    } else {
      synthesisFailed = true;
      failureReason = 'TENANT_ISOLATION_ERROR: Missing companyId for Universal Engine execution.';
      console.error('[AI Discovery Engine Error]:', failureReason);
    }

    // Merge extracted requirement entities from Universal Engine analysis and prior turns
    const analysisEntities = universalSynthesisResult?.structuredAnalysis?.overallEntities;
    const mergedFeatures = Array.from(new Set([
      ...(previousRequirements.features || []),
      ...(analysisEntities?.technicalOrSpecificConstraints || []),
    ]));
    const mergedBudget = analysisEntities?.monetaryValues?.[0] || previousRequirements.budget || '';
    const mergedTimeline = analysisEntities?.datesAndDeadlines?.[0] || previousRequirements.timeline || '';
    const mergedProjectType = analysisEntities?.productsOrServices?.[0] || previousRequirements.projectType || 'General Inquiry';

    let qualificationScore = 20;
    if (mergedProjectType && mergedProjectType !== 'General Inquiry') qualificationScore += 20;
    if (mergedBudget) qualificationScore += 20;
    if (mergedTimeline) qualificationScore += 20;
    if (mergedFeatures.length > 0) qualificationScore += 20;

    const isReadyForBrief = Boolean(
      mergedProjectType &&
      mergedProjectType !== 'General Inquiry' &&
      (mergedBudget || mergedTimeline) &&
      mergedFeatures.length > 0
    );

    const req: ExtractedRequirements = {
      clientName: activeSenderName || leadRecord?.clientName || 'Valued Client',
      companyName: leadRecord?.companyName || effectiveCompanyContext?.name || 'Client Project Co',
      email: leadRecord?.email || '',
      phone: leadRecord?.phone || '',
      projectType: mergedProjectType,
      objective: previousRequirements.objective || `Customer inquiry regarding ${mergedProjectType}`,
      targetAudience: previousRequirements.targetAudience || 'Target audience',
      features: mergedFeatures,
      techStack: previousRequirements.techStack || [],
      budget: mergedBudget,
      timeline: mergedTimeline,
      integrations: previousRequirements.integrations || [],
      securityRequirements: previousRequirements.securityRequirements || [],
      constraints: analysisEntities?.technicalOrSpecificConstraints || previousRequirements.constraints || [],
      missingFields: [
        ...(!mergedProjectType || mergedProjectType === 'General Inquiry' ? ['projectType'] : []),
        ...(!mergedBudget ? ['budget'] : []),
        ...(!mergedTimeline ? ['timeline'] : []),
      ],
      qualificationScore: Math.min(100, qualificationScore),
      readyForBrief: isReadyForBrief,
    };

    if (synthesisFailed || !universalSynthesisResult) {
      // PRODUCTION SAFETY FAILURE BEHAVIOR:
      // If the Universal Engine fails, times out, or produces malformed output:
      // - Do NOT silently fall back to the legacy AI response.
      // - Do NOT send an unsupported response.
      // - Preserve the inbound inquiry (saved in Neon DB ChatMessage).
      // - Route it for human review.
      // - Record the failure reason.
      usedFallback = true;
      aiOutput = {
        reply: '',
        conversationState: 'READY_FOR_REVIEW' as ConversationState,
        requiresReply: false,
        clientQuestionAnswered: false,
        nextBestQuestion: null,
        options: [],
        extractedRequirements: req,
        usedFallback: true,
        fallbackReason: failureReason || 'Universal Engine execution failure',
      };
    } else if (!universalSynthesisResult.validationResult.isValid) {
      // FACTUAL VALIDATION FAILURE BEHAVIOR:
      // If factual validation fails:
      // - Do NOT silently fall back to legacy AI template.
      // - Do NOT send an unsupported response.
      // - Route it for human review.
      // - Record the failure reason.
      const validationFailReason = universalSynthesisResult.fallbackReason
        ? `${universalSynthesisResult.fallbackReason} | FACTUAL_VALIDATION_FAILED: ${universalSynthesisResult.validationResult.issues.join('; ')}`
        : `FACTUAL_VALIDATION_FAILED: ${universalSynthesisResult.validationResult.issues.join('; ')}`;
      console.warn('[AI Discovery Validation Failure]:', validationFailReason);
      usedFallback = true;
      aiOutput = {
        reply: universalSynthesisResult.reply,
        conversationState: 'READY_FOR_REVIEW' as ConversationState,
        requiresReply: false, // Suppress automated dispatch
        clientQuestionAnswered: false,
        nextBestQuestion: null,
        options: [],
        extractedRequirements: req,
        usedFallback: true,
        fallbackReason: validationFailReason,
      };
    } else if (universalSynthesisResult.usedFallback) {
      // UPSTREAM TIMEOUT / SYNTHESIS FAILURE RECOVERY:
      // When the engine timed out or experienced upstream failures (or contract validation produced a grounded confirmation draft),
      // route to human review (`READY_FOR_REVIEW`) without silently dropping genuine customer inquiries.
      console.warn('[AI Discovery Engine Fallback]:', universalSynthesisResult.fallbackReason);
      usedFallback = true;
      const isContractSanitizedConfirmation =
        Boolean(universalSynthesisResult.reply?.trim()) &&
        Boolean(universalSynthesisResult.fallbackReason?.includes('CONTRACT_VALIDATION'));
      aiOutput = {
        reply: universalSynthesisResult.reply,
        conversationState: 'READY_FOR_REVIEW' as ConversationState,
        requiresReply: isContractSanitizedConfirmation,
        clientQuestionAnswered: false,
        nextBestQuestion: null,
        options: [],
        extractedRequirements: req,
        usedFallback: true,
        fallbackReason: universalSynthesisResult.fallbackReason || 'Engine timeout or upstream failure',
      };
    } else {
      // Universal Engine succeeded and passed factual validation

      // Align permissionEvaluation with universal synthesis outcomes (e.g. account mismatch, escalation reasons)
      if (
        universalSynthesisResult.permissionDecision === 'NEEDS_APPROVAL' ||
        universalSynthesisResult.permissionDecision === 'BLOCKED' ||
        universalSynthesisResult.answerContract?.isAccountMismatch
      ) {
        permissionEvaluation.decision = universalSynthesisResult.permissionDecision === 'BLOCKED' ? 'BLOCKED' : 'NEEDS_APPROVAL';
        permissionEvaluation.requiresCompanyApproval = true;
        if (universalSynthesisResult.answerContract?.isAccountMismatch) {
          permissionEvaluation.riskLevel = 'HIGH';
          const mismatchReason = 'Customer sender email differs from registered account email (account mismatch)';
          if (!permissionEvaluation.reasons.includes(mismatchReason)) {
            permissionEvaluation.reasons.push(mismatchReason);
          }
        }
      }
      if (universalSynthesisResult.reasonsForEscalation && universalSynthesisResult.reasonsForEscalation.length > 0) {
        for (const reason of universalSynthesisResult.reasonsForEscalation) {
          if (!permissionEvaluation.reasons.includes(reason)) {
            permissionEvaluation.reasons.push(reason);
          }
        }
        permissionEvaluation.requiresCompanyApproval = true;
        if (permissionEvaluation.decision === 'SAFE_AUTO_REPLY') {
          permissionEvaluation.decision = 'NEEDS_APPROVAL';
        }
      }

      const overallState = universalSynthesisResult.answerabilityReport.overallState;
      const hasEscalations = Boolean(
        universalSynthesisResult.reasonsForEscalation &&
        universalSynthesisResult.reasonsForEscalation.length > 0
      );
      const isAccountMismatch = Boolean(universalSynthesisResult.answerContract?.isAccountMismatch);

      // Selective automation criteria:
      // When ALL of the following conditions are satisfied:
      // 1. Permission Engine decision is SAFE_AUTO_REPLY with no company approval required.
      // 2. AI Access explicitly allows autonomous replies (autonomyMode === 'AUTONOMOUS' and !requiresCompanyApproval).
      // 3. Emergency outbound pause is false (!outboundPaused).
      // 4. All customer questions are answerable using verified company knowledge (overallState === 'ALL_ANSWERABLE').
      // 5. Response synthesis permissionDecision is SAFE_AUTO_REPLY.
      // 6. No fallback was used (!universalSynthesisResult.usedFallback).
      // 7. No human confirmation or escalation is required (!hasEscalations && !isAccountMismatch).
      const isAutoMode =
        companyPermissionConfig?.autonomyMode === 'AUTO_MODE' ||
        (companyPermissionConfig?.autonomyMode as string) === 'AUTONOMOUS';

      const isAutoAllowed =
        permissionEvaluation.decision === 'SAFE_AUTO_REPLY' &&
        !permissionEvaluation.requiresCompanyApproval &&
        isAutoMode &&
        !companyPermissionConfig?.outboundPaused &&
        universalSynthesisResult.permissionDecision === 'SAFE_AUTO_REPLY' &&
        overallState === 'ALL_ANSWERABLE' &&
        !hasEscalations &&
        !isAccountMismatch &&
        !universalSynthesisResult.usedFallback;

      const needsApproval = !isAutoAllowed;

      // Preserve existing WhatsApp behavior: incoming WhatsApp messages continue routing to human approval queue
      const isWhatsApp = Boolean(whatsappMessageId);

      const hasClarification = universalSynthesisResult.answerabilityReport.summaryOfClarificationQuestions.length > 0;

      const convState: ConversationState = isWhatsApp || needsApproval
        ? 'READY_FOR_REVIEW'
        : hasClarification
        ? 'ANSWER_AND_ASK_ONE_QUESTION'
        : 'ANSWER_ONLY';

      aiOutput = {
        reply: universalSynthesisResult.reply,
        conversationState: convState,
        requiresReply: true,
        clientQuestionAnswered: universalSynthesisResult.answerabilityReport.answerableQuestionsCount > 0,
        nextBestQuestion: universalSynthesisResult.answerabilityReport.summaryOfClarificationQuestions[0] || null,
        options: universalSynthesisResult.answerabilityReport.summaryOfClarificationQuestions.length > 0
          ? universalSynthesisResult.answerabilityReport.summaryOfClarificationQuestions
          : [],
        extractedRequirements: req,
        usedFallback: universalSynthesisResult.usedFallback || false,
        fallbackReason: universalSynthesisResult.fallbackReason,
      };

      // Sync evaluated question completeness back onto structuredContext.facts accurately
      if (universalSynthesisResult.answerabilityReport?.evaluations?.length > 0) {
        const compCheck = evaluateDraftQuestionCompleteness(
          universalSynthesisResult.answerabilityReport.evaluations.map((e) => ({ questionText: e.questionText })),
          universalSynthesisResult.reply
        );
        structuredContext.facts.answeredQuestions = compCheck.addressedQuestions;
        structuredContext.facts.unansweredQuestions = compCheck.unaddressedQuestions;
      }
    }
  }

  const req = aiOutput.extractedRequirements;

  // 4. Server-side Response Validation & Quality Guard
  const validation: ResponseValidationResult = universalSynthesisResult?.validationResult || {
    isValid: !aiOutput.usedFallback || !aiOutput.fallbackReason?.startsWith('FACTUAL_VALIDATION_FAILED'),
    issues: aiOutput.fallbackReason?.startsWith('FACTUAL_VALIDATION_FAILED') ? [aiOutput.fallbackReason] : [],
    isGeneric: false,
    hasFabricatedPrice: false,
    hasFabricatedTimeline: false,
    hasRepeatedQuestion: false,
    hasPromptLeak: false,
  };

  // Concept 3 & 7: Check domain purity before final decision
  const domainViolations = DomainControlRegistry.findDomainPurityViolations(
    effectiveDomain,
    aiOutput.reply,
    trimmedMessage
  );
  if (domainViolations.length > 0) {
    validation.isValid = false;
    for (const v of domainViolations) {
      if (!validation.issues.includes(v)) {
        validation.issues.push(v);
      }
    }
  }

  console.log(`[AI Discovery] Validation check: isValid=${validation.isValid}, issues=${JSON.stringify(validation.issues)}, usedFallback=${aiOutput.usedFallback ?? usedFallback}`);

  if (!validation.isValid) {
    console.warn('[AI Response Validation Issues Detected]:', validation.issues);
    aiOutput.conversationState = 'READY_FOR_REVIEW';
    aiOutput.requiresReply = false;
  }

  // Mandatory structured diagnostic logging for multi-turn context
  console.log('[CONTEXT_TRACE]', {
    MESSAGE_ID: messageIdStr,
    THREAD_ID: threadIdStr,
    CURRENT_INTENT: intentStr || 'unknown',
    PREVIOUS_INTENT: previousIntentStr || null,
    COMPANY_CONTEXT_PRESENT: Boolean(companyContext?.name),
    THREAD_HISTORY_COUNT: historyBeforeLatest.length,
    KNOWN_FACTS: {
      projectType: req.projectType || null,
      budget: req.budget || null,
      timeline: req.timeline || null,
      featuresCount: (req.features || []).length,
      features: req.features || [],
    },
    PREVIOUS_REQUIREMENTS: {
      projectType: previousRequirements.projectType || null,
      budget: previousRequirements.budget || null,
      timeline: previousRequirements.timeline || null,
      features: previousRequirements.features || [],
    },
    CURRENT_REQUIREMENTS: {
      projectType: req.projectType || null,
      budget: req.budget || null,
      timeline: req.timeline || null,
      features: req.features || [],
    },
    MERGED_REQUIREMENTS: {
      projectType: req.projectType || null,
      budget: req.budget || null,
      timeline: req.timeline || null,
      features: req.features || [],
    },
    CURRENT_CUSTOMER_QUESTION: trimmedMessage.length > 120 ? `${trimmedMessage.substring(0, 120)}...` : trimmedMessage,
    AI_CONTEXT_LENGTH: historyBeforeLatest.length + 1,
    AI_RESPONSE: (aiOutput.reply || '').substring(0, 140),
    VALIDATOR_RESULT: validation.isValid ? 'VALID' : `INVALID: ${validation.issues.join('; ')}`,
    FINAL_RESPONSE: (aiOutput.reply || '').substring(0, 140),
  });

  // Align permissionEvaluation with universal synthesis outcomes (e.g. account mismatch, escalation reasons)
  if (universalSynthesisResult) {
    if (
      universalSynthesisResult.permissionDecision === 'NEEDS_APPROVAL' ||
      universalSynthesisResult.permissionDecision === 'BLOCKED' ||
      universalSynthesisResult.answerContract?.isAccountMismatch
    ) {
      permissionEvaluation.decision = universalSynthesisResult.permissionDecision === 'BLOCKED' ? 'BLOCKED' : 'NEEDS_APPROVAL';
      permissionEvaluation.requiresCompanyApproval = true;
      if (universalSynthesisResult.answerContract?.isAccountMismatch) {
        permissionEvaluation.riskLevel = 'HIGH';
        const mismatchReason = 'Customer sender email differs from registered account email (account mismatch)';
        if (!permissionEvaluation.reasons.includes(mismatchReason)) {
          permissionEvaluation.reasons.push(mismatchReason);
        }
      }
    }
    if (universalSynthesisResult.reasonsForEscalation && universalSynthesisResult.reasonsForEscalation.length > 0) {
      for (const reason of universalSynthesisResult.reasonsForEscalation) {
        if (!permissionEvaluation.reasons.includes(reason)) {
          permissionEvaluation.reasons.push(reason);
        }
      }
    }
  }

  // 5. Update Lead in Neon DB with extracted requirements and actual qualification score
  const leadUpdateData: UpdateLeadInput = {
    qualificationScore: req.qualificationScore,
    status: req.readyForBrief ? LeadStatus.brief_ready : LeadStatus.qualifying,
  };

  if (req.projectType) leadUpdateData.projectType = req.projectType;
  if (req.budget) leadUpdateData.estimatedBudget = req.budget;
  if (req.timeline) leadUpdateData.requestedTimeline = req.timeline;
  if (req.clientName) leadUpdateData.clientName = req.clientName;
  if (req.companyName) leadUpdateData.companyName = req.companyName;
  if (req.email && req.email.includes('@')) leadUpdateData.email = req.email;
  if (req.phone) leadUpdateData.phone = req.phone;

  await updateLead(leadId, leadUpdateData);

  let agentMsgRecord: {
    id: string;
    text: string;
    options: string[];
    createdAt: Date;
    extractedDataSnapshot?: Record<string, unknown>;
  };
  if (aiOutput.requiresReply !== false && aiOutput.reply.trim().length > 0) {
    const snapshotPayload = {
      ...req,
      requirements: req,
      gmailThreadId: providerMetadata?.gmailThreadId || null,
      emailMessageId: emailMessageId || null,
      conversationState: aiOutput.conversationState,
      clientQuestionAnswered: aiOutput.clientQuestionAnswered,
      nextBestQuestion: aiOutput.nextBestQuestion,
      validationIssues: validation.issues,
      permissionEvaluation,
      approvalMetadata: buildApprovalQueueMetadata(
        {
          messageText: trimmedMessage,
          intent: effectiveIntent,
          companyContext,
          leadId,
          companyId: companyContext?.companyId,
          gmailThreadId: currentGmailThreadId,
        },
        permissionEvaluation,
        aiOutput.reply
      ),
    };
    const record = await createChatMessage({
      leadId,
      sender: MessageSender.agent,
      text: aiOutput.reply,
      options: aiOutput.options,
      extractedDataSnapshot: snapshotPayload as unknown as Prisma.InputJsonValue,
    });
    agentMsgRecord = {
      id: record.id,
      text: record.text,
      options: record.options,
      createdAt: record.createdAt,
      extractedDataSnapshot: snapshotPayload,
    };
  } else {
    agentMsgRecord = {
      id: `no-reply-${Date.now()}`,
      text: aiOutput.reply || '',
      options: aiOutput.options || [],
      createdAt: new Date(),
    };
  }

  // 7. Conditionally generate ProjectBrief ONLY when readyForBrief = true
  let briefCreated = false;
  if (req.readyForBrief) {
    const existingBrief = await getProjectBriefByLeadId(leadId);
    if (!existingBrief) {
      try {
        await createProjectBrief({
          leadId,
          title: `${req.projectType || 'Client'} Project Specification`,
          summary: req.objective || 'Automated project specification generated from requirement discovery.',
          projectType: req.projectType || 'General Project',
          targetAudience: req.targetAudience || 'Target stakeholders and users',
          requiredTechStack: req.techStack.length > 0 ? req.techStack : ['To be determined'],
          budgetRange: req.budget || 'TBD',
          estimatedDuration: req.timeline || 'TBD',
          keyRisks: req.constraints || [],
          rawConversationLength: rawHistory.length,
          structuredJson: req as unknown as Prisma.InputJsonValue,
          features: req.features.map((feat) => ({
            name: feat,
            description: `Core requirement: ${feat}`,
            complexity: Complexity.Medium,
          })),
        });
        briefCreated = true;
      } catch (briefErr) {
        if (
          (briefErr as Error).message?.includes('already exists') ||
          (briefErr as Error).message?.includes('Unique constraint')
        ) {
          briefCreated = true;
        } else {
          throw briefErr;
        }
      }
    }
  }

  return {
    reply: aiOutput.reply,
    options: aiOutput.options,
    extractedRequirements: req,
    leadId,
    readyForBrief: req.readyForBrief,
    briefCreated,
    conversationState: aiOutput.conversationState,
    requiresReply: aiOutput.requiresReply,
    clientQuestionAnswered: aiOutput.clientQuestionAnswered != null ? Boolean(aiOutput.clientQuestionAnswered) : undefined,
    nextBestQuestion: aiOutput.nextBestQuestion,
    validationResult: validation,
    usedFallback: aiOutput.usedFallback ?? usedFallback,
    fallbackReason: aiOutput.fallbackReason,
    agentMessageRecord: agentMsgRecord,
    permissionEvaluation,
    structuredContext,
    universalSynthesisResult,
  };
}
