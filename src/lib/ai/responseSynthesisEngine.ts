import { prisma } from '@/lib/prisma';
import { understandCustomerMessage, StructuredMessageAnalysis } from './messageUnderstanding';
import { PriorityIntentResolver } from './orchestration/intentResolver';
import { DomainControlRegistry, BusinessDomain } from './orchestration/domainRegistry';
import {
  retrieveKnowledgeForInquiry,
  BatchRetrievalResult,
  RawKnowledgeCandidate,
  recheckEvidenceAuthorization,
} from './knowledgeRetrieval';
import {
  evaluateInquiryAnswerability,
  InquiryAnswerabilityReport,
  persistQuestionAnalyses,
  AnswerabilityState,
} from './answerabilityEngine';
import { buildEvidenceGroundedPrompt } from './prompts';
import { callGeminiDynamicEvidenceSynthesizer } from './gemini';
import {
  generateDraftVariations,
  sanitizeCustomerFacingDraft,
  stripMetaInstructionWrappers,
} from './draftVariationEngine';
import {
  validateCustomerResponse,
  ResponseValidationResult,
  isCourtesyClosing,
} from './responseValidator';
import { sanitizeCommercialClaimsInDraft } from './commercialClaimValidator';
import { CompanyContext } from './types';
import { getCompanyKnowledge } from '@/lib/services/companyPermissionService';
import {
  resolveInquiryDeterministically,
  synthesizeFromAnswerContract,
  StructuredAnswerContract,
} from './deterministicResolutionEngine';
import { validateDraftAgainstContract } from './independentResponseValidator';

export interface CommunicationStyleSettings {
  tone?: string;
  responseDelay?: string;
  replyLengthPreference?: string;
  preferredLanguage?: string;
  customGuidelines?: string | null;
  signature?: string | null;
  signatureEnabled?: boolean;
}

export interface ResponseSynthesisInput {
  companyId: string;
  customerMessage: string;
  history?: Array<{ sender: 'client' | 'agent' | 'system'; text: string }>;
  companyContext?: CompanyContext;
  communicationSettings?: CommunicationStyleSettings;
  companyInstruction?: string;
  approvalItemId?: string | null;
  channel?: 'email' | 'whatsapp' | 'web_chat' | 'playground';
  skipPersistence?: boolean;
  customerSenderEmail?: string;
  subject?: string;
}

export interface SynthesizedEvidenceReference {
  questionId: string;
  questionText: string;
  knowledgeId: string;
  knowledgeVersionId?: string;
  title: string;
  excerptText: string;
  similarityScore: number;
  isAuthoritative: boolean;
}

export interface ResponseSynthesisResult {
  reply: string;
  variations: {
    professional: string;
    relationship: string;
    concise: string;
  };
  structuredAnalysis: StructuredMessageAnalysis;
  retrievalResult: BatchRetrievalResult;
  answerabilityReport: InquiryAnswerabilityReport;
  appliedCommunicationStyle: {
    tone: string;
    replyLengthPreference: string;
    preferredLanguage: string;
    customGuidelines?: string | null;
    signatureApplied: boolean;
  };
  evidenceReferences: SynthesizedEvidenceReference[];
  validationResult: ResponseValidationResult;
  permissionDecision: 'SAFE_AUTO_REPLY' | 'NEEDS_APPROVAL' | 'BLOCKED' | 'INFORMATION_ONLY';
  reasonsForEscalation: string[];
  isFullyGrounded: boolean;
  persistedAnalyses?: Array<{ analysisId: string; questionText: string; state: AnswerabilityState }>;
  usedFallback: boolean;
  fallbackReason?: string;
  answerContract?: StructuredAnswerContract;
}

/**
 * Universal Response Synthesis Engine.
 *
 * Implements the complete Phase 2.3 pipeline:
 * 1. Conversation Context Resolution
 * 2. Structured Message Understanding
 * 3. Company-specific Hybrid Knowledge Retrieval
 * 4. Question-level Answerability Evaluation
 * 5. Evidence-grounded Gemini Response Generation
 * 6. Communication Style Application (tone, length, language, signature, guidelines)
 * 7. Server-side Response Validation & Commercial Claim Sanitization
 * 8. Approval Queue or Safe Auto-Reply Routing
 * 9. Idempotent Persistence (AiQuestionAnalysis & AiEvidenceReference)
 */
export async function generateUniversalResponse(
  input: ResponseSynthesisInput
): Promise<ResponseSynthesisResult> {
  const {
    companyId,
    customerMessage,
    history = [],
    companyInstruction,
    approvalItemId,
    skipPersistence = false,
  } = input;

  if (!companyId || companyId.trim() === '') {
    throw new Error('TENANT_ISOLATION_ERROR: companyId is required for response synthesis.');
  }

  const trimmedMessage = customerMessage.trim();

  // 1. Resolve Company Profile & Communication Settings
  let compContext = input.companyContext;
  let commSettings = input.communicationSettings;

  if (!compContext || !commSettings) {
    try {
      const dbCompany = await prisma.company.findUnique({
        where: { id: companyId },
        include: {
          communicationSettings: true,
          businessHours: true,
        },
      });

      if (dbCompany) {
        if (!compContext) {
          compContext = {
            companyId: dbCompany.id,
            name: dbCompany.name,
            industry: dbCompany.industry || undefined,
            tone: dbCompany.communicationSettings?.tone || 'professional',
            address: dbCompany.address || undefined,
            businessHours: dbCompany.businessHours?.schedule ? JSON.stringify(dbCompany.businessHours.schedule) : undefined,
          };
        }
        if (!commSettings && dbCompany.communicationSettings) {
          commSettings = {
            tone: dbCompany.communicationSettings.tone,
            responseDelay: dbCompany.communicationSettings.responseDelay,
            replyLengthPreference: dbCompany.communicationSettings.replyLengthPreference,
            preferredLanguage: dbCompany.communicationSettings.preferredLanguage,
            customGuidelines: dbCompany.communicationSettings.customGuidelines,
            signature: dbCompany.communicationSettings.signature,
            signatureEnabled: dbCompany.communicationSettings.signatureEnabled,
          };
        }
      }
    } catch (err) {
      console.warn('[ResponseSynthesis] Non-critical error fetching company record:', err);
    }
  }

  // Load verified company knowledge for authoritative claim sanitization and grounding
  let verifiedKnowledgeItems = compContext?.companyKnowledge || [];
  if (verifiedKnowledgeItems.length === 0) {
    try {
      const allKnowledge = await getCompanyKnowledge(companyId);
      verifiedKnowledgeItems = allKnowledge.filter(
        (k) => (k.verified || k.status === 'VERIFIED') && k.enabled !== false
      );
    } catch {
      // ignore
    }
  } else {
    // Authoritative Gate: Filter caller-provided knowledge so unverified or disabled knowledge cannot leak into authoritative grounding
    verifiedKnowledgeItems = verifiedKnowledgeItems.filter(
      (k) => (k.verified || (k as any).status === 'VERIFIED') && k.enabled !== false
    );
  }

  if (compContext) {
    compContext.companyKnowledge = verifiedKnowledgeItems;
  }

  const companyName = compContext?.name || 'our company';
  const effectiveTone = (commSettings?.tone || compContext?.tone || 'professional').toLowerCase();
  const effectiveReplyLength = (commSettings?.replyLengthPreference || 'balanced').toLowerCase();
  const effectiveLanguage = (commSettings?.preferredLanguage || 'en').toLowerCase();
  const customGuidelines = commSettings?.customGuidelines || null;
  const signature = commSettings?.signature || null;
  const signatureEnabled = commSettings?.signatureEnabled ?? false;

  // 2. Structured Message Understanding (Phase 2.1)
  const structuredAnalysis = await understandCustomerMessage({
    latestMessage: trimmedMessage,
    conversationHistory: history,
    companyContext: compContext
      ? {
          companyId: compContext.companyId,
          name: compContext.name,
          industry: compContext.industry || undefined,
          servicesOffered: compContext.services,
        }
      : undefined,
  });

  // 2B. Priority-Based Intent & Domain Resolution (Concepts 2 & 3)
  const resolvedIntentInfo = PriorityIntentResolver.resolveIntent({
    messageText: trimmedMessage,
    subject: input.subject,
  });
  const resolvedDomain = DomainControlRegistry.resolveDomainForIntent(resolvedIntentInfo.resolvedIntent);

  // 3. Company-specific Knowledge Retrieval (Phase 2.1 & Concept 5 Domain-Bounded Retrieval)
  const retrievalResult = await retrieveKnowledgeForInquiry(
    companyId,
    structuredAnalysis.extractedQuestions,
    {
      inMemoryCandidates: verifiedKnowledgeItems.length > 0 ? (verifiedKnowledgeItems as unknown as RawKnowledgeCandidate[]) : undefined,
      targetDomain: resolvedDomain,
    }
  );

  // 4. Question-level Answerability Evaluation (Phase 2.2)
  const answerabilityReport = evaluateInquiryAnswerability(
    companyId,
    structuredAnalysis,
    retrievalResult
  );

  // 5. Gather Flat Evidence References for Traceability
  const evidenceReferences: SynthesizedEvidenceReference[] = [];
  for (const ev of answerabilityReport.evaluations) {
    for (const authItem of ev.authoritativeEvidence) {
      evidenceReferences.push({
        questionId: ev.questionId,
        questionText: ev.questionText,
        knowledgeId: authItem.knowledgeId,
        knowledgeVersionId: authItem.knowledgeVersionId,
        title: authItem.title,
        excerptText: authItem.excerptText,
        similarityScore: authItem.similarityScore,
        isAuthoritative: true,
      });
    }
    for (const suppItem of ev.supportingEvidence) {
      if (!evidenceReferences.some((r) => r.knowledgeId === suppItem.knowledgeId && r.questionId === ev.questionId)) {
        evidenceReferences.push({
          questionId: ev.questionId,
          questionText: ev.questionText,
          knowledgeId: suppItem.knowledgeId,
          knowledgeVersionId: suppItem.knowledgeVersionId,
          title: suppItem.title,
          excerptText: suppItem.excerptText,
          similarityScore: suppItem.similarityScore,
          isAuthoritative: false,
        });
      }
    }
  }

  // 6. Handle Courtesy Closings Directly
  if (isCourtesyClosing(trimmedMessage)) {
    const politeClosing = formatCourtesyResponse(companyName, effectiveTone);
    return {
      reply: politeClosing,
      variations: {
        professional: politeClosing,
        relationship: formatCourtesyResponse(companyName, 'warm'),
        concise: formatCourtesyResponse(companyName, 'concise'),
      },
      structuredAnalysis,
      retrievalResult,
      answerabilityReport,
      appliedCommunicationStyle: {
        tone: effectiveTone,
        replyLengthPreference: effectiveReplyLength,
        preferredLanguage: effectiveLanguage,
        customGuidelines,
        signatureApplied: false,
      },
      evidenceReferences,
      validationResult: {
        isValid: true,
        issues: [],
        isGeneric: false,
        hasFabricatedPrice: false,
        hasFabricatedTimeline: false,
        hasRepeatedQuestion: false,
        hasPromptLeak: false,
      },
      permissionDecision: 'INFORMATION_ONLY',
      reasonsForEscalation: [],
      isFullyGrounded: true,
      usedFallback: false,
    };
  }

  // 6B. Re-verify evidence authorization against live database to guard against stale/revoked authorization
  for (const ev of answerabilityReport.evaluations) {
    if (ev.authoritativeEvidence.length > 0) {
      ev.authoritativeEvidence = await recheckEvidenceAuthorization(companyId, ev.authoritativeEvidence);
      if (ev.authoritativeEvidence.length === 0 && ev.state === 'ANSWERABLE') {
        ev.state = 'UNSUPPORTED';
        ev.decisionReason = 'Authoritative knowledge was revoked or disabled prior to response synthesis.';
        ev.confidenceScore = 0.20;
      }
    }
  }

  // 6C. Deterministic Resolution Engine (Architectural Reset)
  // Evaluates arithmetic, checks policy constraints (advance notice, specific customization vs generic)
  // and establishes an immutable StructuredAnswerContract prior to LLM generation.
  const answerContract = resolveInquiryDeterministically({
    companyId,
    companyContext: compContext,
    extractedQuestions: structuredAnalysis.extractedQuestions,
    retrievalResult,
    answerabilityReport,
    latestMessage: trimmedMessage,
    history,
    customerSenderEmail: input.customerSenderEmail,
    subject: input.subject,
  });

  // 7. Dynamic Gemini Response Generation
  let generatedReply = '';
  let usedFallback = false;
  let fallbackReason: string | undefined;

  const prompt = buildEvidenceGroundedPrompt({
    companyName,
    companyContext: compContext,
    communicationSettings: {
      tone: effectiveTone,
      replyLengthPreference: effectiveReplyLength,
      preferredLanguage: effectiveLanguage,
      customGuidelines,
      signature,
      signatureEnabled,
    },
    history,
    latestMessage: trimmedMessage,
    structuredAnalysis,
    answerabilityReport,
    answerContract,
    companyInstruction,
  });

  try {
    const geminiResult = await callGeminiDynamicEvidenceSynthesizer({
      prompt,
      temperature: 0.35,
    });

    if (geminiResult && geminiResult.reply && geminiResult.reply.trim().length > 0) {
      generatedReply = geminiResult.reply.trim();
    } else {
      usedFallback = true;
      fallbackReason = 'Gemini returned empty reply or mock test mode active.';
      if (answerContract && (answerContract.itemizedCalculations.length > 0 || answerContract.confirmationItems.length > 0 || answerContract.unofferedServiceItems.length > 0 || answerContract.unsupportedItems.length > 0)) {
        generatedReply = synthesizeFromAnswerContract(answerContract, { tone: effectiveTone });
      } else {
        generatedReply = synthesizeGroundedFallbackResponse({
          companyName,
          customerMessage: trimmedMessage,
          answerabilityReport,
          tone: effectiveTone,
          replyLength: effectiveReplyLength,
          history,
          companyInstruction,
          answerContract,
        });
      }
    }
  } catch (err: unknown) {
    usedFallback = true;
    fallbackReason = (err as Error)?.message || 'Gemini synthesis error';
    console.warn('[ResponseSynthesisEngine] Gemini call failed, falling back to grounded rule synthesis:', fallbackReason);
    if (answerContract && (answerContract.itemizedCalculations.length > 0 || answerContract.confirmationItems.length > 0 || answerContract.unofferedServiceItems.length > 0 || answerContract.unsupportedItems.length > 0)) {
      generatedReply = synthesizeFromAnswerContract(answerContract, { tone: effectiveTone });
    } else {
      generatedReply = synthesizeGroundedFallbackResponse({
        companyName,
        customerMessage: trimmedMessage,
        answerabilityReport,
        tone: effectiveTone,
        replyLength: effectiveReplyLength,
        history,
        companyInstruction,
        answerContract,
      });
    }
  }

  // 8. Communication Style & Signature Application
  const applyConfiguredSignature = (draftText: string): string => {
    const cleaned = sanitizeCustomerFacingDraft(draftText);
    if (signatureEnabled && signature && signature.trim().length > 0) {
      const cleanSig = signature.trim();
      if (cleaned.toLowerCase().includes(cleanSig.toLowerCase().slice(0, 20))) {
        return cleaned;
      }
      // Strip generic trailing sign-off (e.g., "Best regards,\nCompany") before applying custom signature
      const withoutGenericSignoff = cleaned
        .replace(/\n{1,2}(?:best\s+regards|warm\s+regards|kind\s+regards|regards|sincerely|cheers),?\s*(?:\n+[^\n]{1,60})?\s*$/i, '')
        .trim();
      return `${withoutGenericSignoff}\n\n${cleanSig}`;
    }
    return cleaned;
  };

  generatedReply = applyConfiguredSignature(generatedReply);

  // 9. Server-side Response Validation & Commercial Claim Sanitization
  const answerSummaries = answerabilityReport.evaluations
    .map((e) => e.resolvedAnswerSummary)
    .filter((s): s is string => Boolean(s));

  const allowedCalculatedPriceTokens: string[] = [];
  if (answerContract) {
    for (const c of answerContract.itemizedCalculations) {
      allowedCalculatedPriceTokens.push(c.subtotal.toString());
      allowedCalculatedPriceTokens.push(`${c.currency}${c.subtotal}`);
      allowedCalculatedPriceTokens.push(c.unitPrice.toString());
      allowedCalculatedPriceTokens.push(`${c.currency}${c.unitPrice}`);
      answerSummaries.push(c.subtotal.toString());
      answerSummaries.push(c.unitPrice.toString());
    }
    if (answerContract.grandTotal) {
      allowedCalculatedPriceTokens.push(answerContract.grandTotal.amount.toString());
      allowedCalculatedPriceTokens.push(`${answerContract.grandTotal.currency}${answerContract.grandTotal.amount}`);
      answerSummaries.push(answerContract.grandTotal.amount.toString());
    }
    for (const res of answerContract.resolutions) {
      if (res.resolvedAnswer) {
        answerSummaries.push(res.resolvedAnswer);
      }
    }
  }

  const authContext = {
    companyContext: compContext,
    companyInstruction,
    companyKnowledge: verifiedKnowledgeItems,
    answerSummaries,
    allowedCalculatedPriceTokens,
  };
  generatedReply = sanitizeCommercialClaimsInDraft(generatedReply, trimmedMessage, authContext);

  // 9B. Independent Response Validation against Structured Answer Contract
  // Validates company identity, ensures domain purity (no IT terms in bakery, etc.),
  // verifies calculation fidelity, and prevents unconfirmed commitments.
  const contractValidation = validateDraftAgainstContract({
    draft: generatedReply,
    contract: answerContract,
    companyContext: compContext,
    tone: effectiveTone,
  });

  if (!contractValidation.isValid) {
    console.warn(
      `[ResponseSynthesisEngine] Contract validation failed: ${contractValidation.issues.join('; ')}. Replacing with deterministic contract synthesis.`
    );
    generatedReply = applyConfiguredSignature(contractValidation.sanitizedReply);
    usedFallback = true;
    fallbackReason = fallbackReason
      ? `${fallbackReason} | CONTRACT_VALIDATION: ${contractValidation.issues.join('; ')}`
      : `CONTRACT_VALIDATION: ${contractValidation.issues.join('; ')}`;
  }

  const validationResult: ResponseValidationResult = validateCustomerResponse({
    reply: generatedReply,
    clientMessage: trimmedMessage,
    history,
    companyContext: compContext,
    companyInstruction,
    companyKnowledge: verifiedKnowledgeItems,
  });

  // Concept 3 & 7: Check domain purity of final draft
  const domainViolations = DomainControlRegistry.findDomainPurityViolations(
    resolvedDomain,
    generatedReply,
    trimmedMessage
  );
  if (domainViolations.length > 0) {
    validationResult.isValid = false;
    for (const v of domainViolations) {
      if (!validationResult.issues.includes(v)) {
        validationResult.issues.push(v);
      }
    }
  }

  // 10. Generate Variations for Approval Review
  const variationOutputs = generateDraftVariations({
    messageText: trimmedMessage,
    baseDraft: generatedReply,
    companyContext: compContext,
    companyInstruction,
    companyKnowledge: verifiedKnowledgeItems,
    allowedCalculatedPriceTokens,
  });

  // 11. Determine Permission & Routing Decision
  const reasonsForEscalation: string[] = [];

  if (answerContract?.isAccountMismatch) {
    reasonsForEscalation.push(
      answerContract.accountMismatchDetails?.reason ||
        'Account email mismatch detected: sender differs from stated account email. Identity verification required.'
    );
  }

  if (answerabilityReport.conflictingCount > 0) {
    reasonsForEscalation.push('Contradictory information detected between company knowledge records.');
  }
  if (answerabilityReport.requiresConfirmationCount > 0) {
    reasonsForEscalation.push('Inquiry requires internal leadership or commercial confirmation.');
  }
  if (answerabilityReport.partiallyAnswerableCount > 0) {
    reasonsForEscalation.push('Customer inquiry is partially answerable; requires clarifying customer details.');
  }
  if (answerabilityReport.unsupportedCount > 0) {
    if (answerabilityReport.answerableQuestionsCount === 0) {
      reasonsForEscalation.push('No verified company knowledge covers this inquiry.');
    } else {
      reasonsForEscalation.push('One or more questions are unsupported by verified company knowledge and require scoping.');
    }
  }
  if (!validationResult.isValid) {
    reasonsForEscalation.push(...validationResult.issues);
  }

  let permissionDecision: ResponseSynthesisResult['permissionDecision'] = 'SAFE_AUTO_REPLY';

  if (reasonsForEscalation.length > 0 || answerabilityReport.overallState !== 'ALL_ANSWERABLE') {
    permissionDecision = 'NEEDS_APPROVAL';
  }

  const isFullyGrounded =
    answerabilityReport.overallState === 'ALL_ANSWERABLE' &&
    validationResult.isValid &&
    !validationResult.hasFabricatedPrice &&
    !validationResult.hasFabricatedTimeline;

  // 12. Idempotent Persistence using Phase 1 Models
  let persistedAnalyses: Array<{ analysisId: string; questionText: string; state: AnswerabilityState }> | undefined;

  if (!skipPersistence) {
    try {
      if (approvalItemId) {
        // Prevent duplicate analysis records on retries by clearing old records for this approval item
        await prisma.aiQuestionAnalysis.deleteMany({
          where: {
            approvalItemId,
            companyId,
          },
        });
      }

      persistedAnalyses = await persistQuestionAnalyses({
        companyId,
        approvalItemId: approvalItemId || null,
        evaluations: answerabilityReport.evaluations,
      });
    } catch (persistErr) {
      console.warn('[ResponseSynthesisEngine] Non-critical error persisting question analyses:', persistErr);
    }
  }

  return {
    reply: generatedReply,
    variations: {
      professional: variationOutputs.professional,
      relationship: variationOutputs.relationship || variationOutputs.warm || variationOutputs.professional,
      concise: variationOutputs.concise,
    },
    structuredAnalysis,
    retrievalResult,
    answerabilityReport,
    appliedCommunicationStyle: {
      tone: effectiveTone,
      replyLengthPreference: effectiveReplyLength,
      preferredLanguage: effectiveLanguage,
      customGuidelines,
      signatureApplied: Boolean(signatureEnabled && signature),
    },
    evidenceReferences,
    validationResult,
    permissionDecision,
    reasonsForEscalation,
    isFullyGrounded,
    persistedAnalyses,
    usedFallback,
    fallbackReason,
    answerContract,
  };
}

/**
 * Cleans a raw question text to produce a natural topic noun phrase for conversational mentions.
 * E.g. "Do you offer patent and trademark filings?" -> "patent and trademark filings"
 *      "Can you deliver on Sundays?" -> "Sunday delivery"
 */
function cleanQuestionTopic(q: string): string {
  let cleaned = q
    .replace(/^\d+[\.\)]\s*/, '')
    .replace(/^[a-z]\)\s*/i, '')
    .replace(/^[-*•–]\s*/, '')
    .replace(/[?.,!]+$/, '')
    .trim();

  cleaned = cleaned.replace(
    /^(?:could\s+you\s+(?:please\s+)?(?:let\s+us\s+know|tell\s+(?:us|me)|clarify|share|confirm)|can\s+you\s+(?:please\s+)?(?:tell\s+(?:us|me)|let\s+us\s+know|confirm)|please\s+let\s+(?:us|me)\s+know|please\s+confirm|do\s+you\s+(?:also\s+)?(?:offer|provide|support|have|do|accept|work\s+with)|can\s+you\s+(?:also\s+)?(?:do|provide|offer|handle|deliver|build|create|sign)|are\s+you\s+able\s+to|is\s+it\s+possible\s+to|is\s+there\s+(?:a|any)?|what\s+is\s+your|what\s+are\s+your|what\s+about|how\s+about|whether\s+you\s+(?:offer|have|support|do|can|provide)|how\s+much\s+(?:does|is|for)|how\s+do\s+you\s+handle|how\s+fast\s+can\s+you|wondering\s+(?:about|if)|curious\s+(?:about|if)|hoping\s+to\s+find\s+out|wanted\s+to\s+check\s+whether)\s+/i,
    ''
  ).trim();

  // Normalize specific verb phrases to noun phrases
  if (/^deliver\s+on\s+sundays?$/i.test(cleaned)) {
    cleaned = 'Sunday delivery';
  } else if (/^deliver\s+on\s+weekends?$/i.test(cleaned)) {
    cleaned = 'weekend delivery';
  } else if (/^deliver\s+to\s+indiranagar$/i.test(cleaned)) {
    cleaned = 'Indiranagar delivery';
  }

  return cleaned || q.replace(/^\d+[\.\)]\s*/, '').replace(/[?.,!]+$/, '').trim();
}

function formatTopicList(topics: string[]): string {
  if (topics.length === 0) return '';
  if (topics.length === 1) return topics[0];
  if (topics.length === 2) return `${topics[0]} and ${topics[1]}`;
  return `${topics.slice(0, -1).join(', ')}, and ${topics[topics.length - 1]}`;
}

/**
 * Deterministic Grounded Synthesis Fallback.
 * Used when Gemini API is offline, experiencing 503 high demand, or in offline test environments.
 * Strictly grounds every statement in retrieved evidence without fabricating prices, timelines, or policies.
 */
export function synthesizeGroundedFallbackResponse(params: {
  companyName: string;
  customerMessage: string;
  answerabilityReport: InquiryAnswerabilityReport;
  tone: string;
  replyLength: string;
  history?: Array<{ sender: 'client' | 'agent' | 'system'; text: string }>;
  companyInstruction?: string;
  answerContract?: StructuredAnswerContract;
}): string {
  const {
    companyName,
    answerabilityReport,
    tone,
    replyLength,
    history = [],
    companyInstruction,
    answerContract,
  } = params;

  const isWarm = tone.includes('warm') || tone.includes('friendly') || tone.includes('casual');
  const isConcise = replyLength.includes('concise') || replyLength.includes('short');
  const hasPriorConversation = history.length > 0;

  // Contextual Greeting: Avoid robotic "Thanks for reaching out" resets in ongoing threads
  let greeting = '';
  if (hasPriorConversation) {
    greeting = isWarm ? 'Hi,' : 'Hello,';
  } else {
    if (isWarm) {
      greeting = `Hi,\n\nThanks so much for reaching out to ${companyName}!`;
    } else if (isConcise) {
      greeting = `Hi,\n\nThanks for reaching out to ${companyName}.`;
    } else {
      greeting = `Hello,\n\nThank you for reaching out to ${companyName}.`;
    }
  }

  // Address company instruction first if present
  let instructionClause = '';
  if (companyInstruction && companyInstruction.trim().length > 0) {
    const stripped = stripMetaInstructionWrappers(companyInstruction);
    instructionClause = `${stripped.charAt(0).toUpperCase() + stripped.slice(1)}.`;
  }

  // Build answer segments per question
  const answerSegments: string[] = [];
  const followUpRequests: string[] = [];
  const pendingConfirmTopics: string[] = [];
  const unsupportedTopics: string[] = [];
  let conflictingNotice = false;

  const historyText = history.map((m) => m.text).join(' ').toLowerCase();
  const currentMsgText = params.customerMessage.toLowerCase();
  const combinedContextText = `${historyText} ${currentMsgText}`;

  for (const ev of answerabilityReport.evaluations) {
    const contractRes = answerContract?.resolutions.find((r) => r.questionId === ev.questionId);
    if (contractRes && contractRes.calculation) {
      if (!answerSegments.includes(contractRes.resolvedAnswer)) {
        answerSegments.push(contractRes.resolvedAnswer);
      }
      continue;
    }

    if (ev.state === 'ANSWERABLE') {
      const top = ev.authoritativeEvidence[0];
      let fact = ev.resolvedAnswerSummary || top?.excerptText || top?.fullContentSnippet;
      if (fact) {
        // Multi-turn continuity: check if this fact was already stated in prior agent message
        const alreadyStatedInHistory = history.some(
          (m) => m.sender === 'agent' && m.text.toLowerCase().includes(fact!.toLowerCase().slice(0, 30))
        );
        if (alreadyStatedInHistory && !fact.toLowerCase().startsWith('as noted')) {
          fact = `As noted previously, ${fact.charAt(0).toLowerCase() + fact.slice(1)}`;
        }
        if (!answerSegments.includes(fact)) {
          answerSegments.push(fact);
        }
      }
    } else if (ev.state === 'PARTIALLY_ANSWERABLE') {
      if (ev.resolvedAnswerSummary && !answerSegments.includes(ev.resolvedAnswerSummary)) {
        answerSegments.push(ev.resolvedAnswerSummary);
      }
      for (const missing of ev.missingParameters) {
        const cleanParam = missing.replace(/^customer_/, '').replace(/_/g, ' ');
        const alreadyProvided =
          combinedContextText.includes(cleanParam) ||
          (cleanParam === 'event date' && /\b(january|february|march|april|may|june|july|august|september|october|november|december|tomorrow|friday|saturday|sunday|\d{1,2}(?:st|nd|rd|th)?)\b/i.test(combinedContextText)) ||
          (cleanParam === 'guest count' && /\b\d+\s*(?:guests?|people|attendees?|persons?|pax)\b/i.test(combinedContextText)) ||
          (cleanParam === 'quantity' && /\b\d+\s*(?:pieces?|boxes?|units?|items?|kg)\b/i.test(combinedContextText));

        if (!alreadyProvided) {
          const reqStr = `Could you share your ${cleanParam} so we can confirm the exact details for you?`;
          if (!followUpRequests.includes(reqStr)) {
            followUpRequests.push(reqStr);
          }
        }
      }
    } else if (ev.state === 'REQUIRES_CONFIRMATION') {
      const topic = cleanQuestionTopic(ev.questionText);
      if (!pendingConfirmTopics.includes(topic)) {
        pendingConfirmTopics.push(topic);
      }
    } else if (ev.state === 'UNSUPPORTED') {
      const topic = cleanQuestionTopic(ev.questionText);
      if (!unsupportedTopics.includes(topic)) {
        unsupportedTopics.push(topic);
      }
    } else if (ev.state === 'CONFLICTING_INFORMATION') {
      conflictingNotice = true;
    }
  }

  // Append multi-item grand total if present and not already listed
  if (answerContract?.grandTotal && answerContract.itemizedCalculations.length > 1) {
    const totalLine = `The total for your order comes to ${answerContract.grandTotal.currency}${answerContract.grandTotal.amount.toLocaleString('en-IN')}.\n\nOrder breakdown:\n${answerContract.itemizedCalculations.map((i) => `• ${i.item} (${i.quantity} ${i.unit}): ${i.currency}${i.subtotal.toLocaleString('en-IN')}`).join('\n')}`;
    const totalNumStr = answerContract.grandTotal.amount.toLocaleString('en-IN');
    if (!answerSegments.some((s) => s.includes(totalNumStr))) {
      answerSegments.push(totalLine);
    }
  }

  // Format pending review & unsupported mentions naturally
  const pendingReviewMentions: string[] = [];

  // 1. Unoffered service polite explanations
  if (answerContract?.unofferedServiceItems && answerContract.unofferedServiceItems.length > 0) {
    for (const item of answerContract.unofferedServiceItems) {
      if (!pendingReviewMentions.includes(item.politeExplanation)) {
        pendingReviewMentions.push(item.politeExplanation);
      }
    }
  }

  // Filter out any topics already handled by unofferedServiceItems
  const unofferedKeywords = (answerContract?.unofferedServiceItems || []).map((u) => u.requestedService.toLowerCase());
  const remainingUnsupportedTopics = unsupportedTopics.filter(
    (t) => !unofferedKeywords.some((k) => t.toLowerCase().includes(k))
  );

  if (pendingConfirmTopics.length === 1) {
    pendingReviewMentions.push(
      `Regarding your inquiry about ${pendingConfirmTopics[0]}, our team is reviewing the specific requirements and will follow up with confirmed details.`
    );
  } else if (pendingConfirmTopics.length > 1) {
    pendingReviewMentions.push(
      `Regarding your inquiries on ${formatTopicList(pendingConfirmTopics)}, our team is reviewing the specific requirements and will follow up with confirmed details.`
    );
  }

  if (remainingUnsupportedTopics.length === 1) {
    pendingReviewMentions.push(
      `Regarding ${remainingUnsupportedTopics[0]}, our team is checking our latest scope and availability and will get back to you shortly.`
    );
  } else if (remainingUnsupportedTopics.length > 1) {
    pendingReviewMentions.push(
      `Regarding ${formatTopicList(remainingUnsupportedTopics)}, our team is checking our latest scope and availability and will get back to you shortly.`
    );
  }

  if (conflictingNotice) {
    pendingReviewMentions.push(
      `Our team is verifying the exact terms regarding your inquiry and will coordinate next steps with you.`
    );
  }

  // Assemble body parts
  const bodyParts: string[] = [];
  if (instructionClause) {
    bodyParts.push(instructionClause);
  }
  if (answerSegments.length >= 3) {
    bodyParts.push(answerSegments.map((s, idx) => `${idx + 1}. ${s}`).join('\n\n'));
  } else if (answerSegments.length > 0) {
    bodyParts.push(answerSegments.join('\n\n'));
  }
  if (followUpRequests.length > 0) {
    bodyParts.push(followUpRequests.join(' '));
  }
  if (pendingReviewMentions.length > 0) {
    bodyParts.push(pendingReviewMentions.join('\n\n'));
  }

  let body = bodyParts.join('\n\n');
  if (!body.trim()) {
    body = `We have received your message and our team is currently reviewing your inquiry. We will follow up with you shortly.`;
  }

  // Signoff
  const signoff = isWarm
    ? `Warm regards,\n${companyName}`
    : `Best regards,\n${companyName}`;

  return `${greeting}\n\n${body}\n\n${signoff}`;
}

function formatCourtesyResponse(companyName: string, tone: string): string {
  if (tone.includes('warm') || tone.includes('friendly') || tone.includes('casual')) {
    return `Hi,\n\nYou're very welcome! Please feel free to reach out anytime if there's anything else we can help with.\n\nWarm regards,\n${companyName}`;
  }
  if (tone.includes('concise')) {
    return `Hi,\n\nYou're welcome! Let us know if you need any further assistance.\n\nBest regards,\n${companyName}`;
  }
  return `Hi,\n\nYou are very welcome! Please feel free to contact us anytime if you need any further information.\n\nBest regards,\n${companyName}`;
}
