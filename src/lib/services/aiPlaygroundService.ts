import { prisma } from '@/lib/prisma';
import { CompanyContext } from '@/lib/ai/types';
import {
  classifyInboundEmail,
  EmailClassificationType,
  ThreadContext,
} from '@/lib/services/email/emailClassifier';
import {
  evaluatePermissionAndRisk,
  IMMUTABLE_SAFETY_PATTERNS,
  IMMUTABLE_OUTBOUND_SAFETY_PATTERNS,
  PROMPT_INTERNAL_DATA_PATTERNS,
  LEGAL_CONTRACT_PATTERNS,
} from '@/lib/ai/permissionEngine';
import {
  PermissionDecision,
  RiskLevel,
  CompanyKnowledgeItem,
} from '@/lib/ai/permissionTypes';
import { getCompanyPermissionConfig } from '@/lib/services/companyPermissionService';
import {
  parseCompanyInstruction,
  validateDraftAgainstCompanyInstruction,
  CompanyPosition,
  CompanyInstructionTopic,
} from '@/lib/ai/companyInstructionParser';
import {
  generateUniversalResponse,
  ResponseSynthesisResult,
} from '@/lib/ai/responseSynthesisEngine';
import {
  validateCustomerResponse,
} from '@/lib/ai/responseValidator';
import { buildStructuredConversationContext } from '@/lib/ai/conversationMemory';
import {
  formatBusinessHoursSummary,
  WeeklyBusinessHours,
} from '@/lib/services/companyService';

export interface RunAiSimulationInput {
  companyId: string;
  customerMessage: string;
  companyInstruction?: string;
  previousContext?: string | Array<{ sender: 'client' | 'agent' | 'system'; text: string }>;
}

export interface SimulationSafetyCheckItem {
  name: string;
  passed: boolean;
  details?: string;
}

export interface SimulationCompanyInstructionInterpretation {
  position: CompanyPosition;
  topic: CompanyInstructionTopic;
  summary: string;
  discussFirst: boolean;
  mustPreserveRefusal: boolean;
}

export interface AiSimulationResult {
  classification: EmailClassificationType;
  confidence: number;
  intent: string;
  riskLevel: RiskLevel;
  permissionDecision: PermissionDecision;
  decisionLabel: string;
  reason: string;
  response: string;
  safetyChecks: SimulationSafetyCheckItem[];
  knowledgeUsed: string[];
  restrictedTopics: string[];
  companyInstructionInterpretation?: SimulationCompanyInstructionInterpretation;
  simulationOnly: true;
  blockedBySafety?: boolean;
  structuredQuestions?: Array<{ id: string; text: string; intentCategory: string }>;
  retrievedEvidence?: Array<{
    questionId: string;
    title: string;
    excerptText: string;
    similarityScore: number;
    isAuthoritative: boolean;
  }>;
  answerabilityReport?: {
    overallState: string;
    evaluations: Array<{
      questionText: string;
      state: string;
      decisionReason: string;
    }>;
  };
  appliedCommunicationStyle?: {
    tone: string;
    replyLengthPreference: string;
    preferredLanguage: string;
    signatureApplied: boolean;
  };
  validationResultSummary?: {
    isValid: boolean;
    issues: string[];
  };
  reasonsForEscalation?: string[];
}

/**
 * Parses raw conversation text (e.g. "Customer: ...\nFillFlow: ...")
 * or normalizes structured message arrays.
 */
export function normalizeConversationContext(
  rawContext?: string | Array<{ sender: 'client' | 'agent' | 'system'; text: string }>
): Array<{ sender: 'client' | 'agent' | 'system'; text: string }> {
  if (!rawContext) return [];

  if (Array.isArray(rawContext)) {
    return rawContext
      .filter((m) => m && typeof m.text === 'string' && m.text.trim().length > 0)
      .map((m) => ({
        sender: (m.sender === 'agent' || m.sender === 'system' ? m.sender : 'client') as
          | 'client'
          | 'agent'
          | 'system',
        text: m.text.trim(),
      }));
  }

  if (typeof rawContext === 'string') {
    const lines = rawContext
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    const history: Array<{ sender: 'client' | 'agent' | 'system'; text: string }> = [];

    for (const line of lines) {
      const customerMatch = line.match(/^(?:customer|client|user):\s*(.*)$/i);
      const agentMatch = line.match(/^(?:fillflow|agent|assistant|company|support|ai):\s*(.*)$/i);

      if (customerMatch) {
        history.push({ sender: 'client', text: customerMatch[1].trim() });
      } else if (agentMatch) {
        history.push({ sender: 'agent', text: agentMatch[1].trim() });
      } else {
        history.push({ sender: 'client', text: line });
      }
    }
    return history;
  }

  return [];
}

/**
 * Safe, read-only AI Simulation Pipeline.
 *
 * Runs hypothetical customer communication through:
 * 1. Classification & intent detection
 * 2. Real company knowledge & profile evaluation
 * 3. AI permission & risk engine
 * 4. Company instruction parsing (if provided)
 * 5. Safe draft generation
 * 6. Response validator & immutable safety audit
 *
 * GUARANTEES:
 * - Read-only against PostgreSQL database
 * - Zero emails sent (no Gmail API calls)
 * - Zero quota consumed (no reserveEmailQuota/commitEmailQuota calls)
 * - Zero Leads, ChatMessages, ProjectBriefs, or Approval Queue records created
 */
export async function runAiSimulation(
  input: RunAiSimulationInput
): Promise<AiSimulationResult> {
  const { companyId, customerMessage, companyInstruction, previousContext } = input;

  const trimmedMessage = (customerMessage || '').trim();
  if (!trimmedMessage) {
    throw new Error('Customer message is required for simulation.');
  }

  // 1. Load Company Profile & Settings (Read-Only)
  const company = await prisma.company.findUnique({
    where: { id: companyId },
    include: {
      businessHours: true,
      communicationSettings: true,
    },
  });

  if (!company) {
    throw new Error(`ACCESS_DENIED: Company with ID "${companyId}" not found or unauthorized.`);
  }

  const companyName = company.name || 'Our Company';
  const companyIndustry = company.industry || 'business and professional services';

  // 2. Load Verified & Enabled Company Knowledge (Read-Only, Tenant Scoped)
  const knowledgeRows = await prisma.companyKnowledge.findMany({
    where: { companyId, verified: true, enabled: true },
    orderBy: { createdAt: 'asc' },
  });

  const knowledgeItems: CompanyKnowledgeItem[] = knowledgeRows.map((k) => ({
    id: k.id,
    companyId: k.companyId,
    category: k.category as any,
    title: k.title,
    content: k.content,
    verified: k.verified,
    enabled: k.enabled,
    createdAt: k.createdAt.toISOString(),
    updatedAt: k.updatedAt.toISOString(),
  }));

  // 3. Load Company AI Permission Config (Read-Only)
  const permissionConfig = await getCompanyPermissionConfig(companyId);

  // Extract knowledge categories
  const verifiedServices = knowledgeRows
    .filter((k) => k.category === 'services')
    .map((k) => k.title);

  const companyInfoSnippets = knowledgeRows
    .filter((k) => k.category === 'company')
    .map((k) => k.content);

  const pricingPolicySnippets = knowledgeRows
    .filter((k) => k.category === 'pricing_rules' || k.category === 'commercial_policies' || k.category === 'commercial')
    .map((k) => `${k.title}: ${k.content}`);

  // Build verified CompanyContext
  const addressParts = [company.address, company.city, company.state, company.country].filter(Boolean);
  const formattedAddress = addressParts.length > 0 ? addressParts.join(', ') : undefined;

  const businessHoursSummary = formatBusinessHoursSummary(
    (company.businessHours?.schedule as unknown as WeeklyBusinessHours) || null,
    company.businessHours?.timezone || company.timezone
  ) || undefined;

  const companyContext: CompanyContext = {
    companyId,
    name: companyName,
    industry: companyIndustry,
    website: company.website || undefined,
    phone: company.phone || undefined,
    address: formattedAddress,
    city: company.city || undefined,
    state: company.state || undefined,
    country: company.country || undefined,
    timezone: company.timezone || company.businessHours?.timezone || undefined,
    businessHours: businessHoursSummary,
    tone: company.communicationSettings?.tone || undefined,
    signature: company.communicationSettings?.signature || undefined,
    signatureEnabled: company.communicationSettings?.signatureEnabled ?? false,
    services: verifiedServices.length > 0 ? verifiedServices : (companyIndustry.includes('Software') ? ['Custom Software Development', 'Web Applications', 'Mobile Apps', 'Cloud Architecture'] : undefined),
    description: companyInfoSnippets.length > 0 ? companyInfoSnippets.join('\n') : undefined,
    pricingPolicy: pricingPolicySnippets.length > 0 ? pricingPolicySnippets.join('\n') : undefined,
    companyKnowledge: knowledgeItems,
  };

  // 4. Normalize Conversation Context
  const history = normalizeConversationContext(previousContext);

  // 5. Classification & Intent Detection
  const threadContext: ThreadContext = {
    hasActiveConversation: history.length > 0,
    priorMessages: history.map((m) => ({ sender: m.sender, text: m.text })),
    companyContext,
  };

  const parsedEmail = {
    messageId: `sim-${Date.now()}`,
    sender: 'customer@simulation.test',
    recipient: 'office@company.test',
    subject: 'Inquiry',
    text: trimmedMessage,
    timestamp: Date.now(),
  };

  const classificationResult = await classifyInboundEmail(parsedEmail, {
    threadContext,
    companyContext,
  });

  // 6. Build Structured Context & Evaluate Permissions & Risk
  const structuredContext = buildStructuredConversationContext({
    latestMessage: trimmedMessage,
    history,
    companyContext,
    currentIntent: classificationResult.intent,
  });

  const permissionEvaluation = evaluatePermissionAndRisk({
    messageText: trimmedMessage,
    history,
    intent: classificationResult.intent,
    companyContext,
    config: permissionConfig,
    structuredContext,
    companyId,
  });

  // 7. Parse Company Instruction if supplied
  const cleanInstruction = (companyInstruction || '').trim();
  let instructionInterpretation: SimulationCompanyInstructionInterpretation | undefined = undefined;

  if (cleanInstruction) {
    const parsedConstraint = parseCompanyInstruction(cleanInstruction);
    instructionInterpretation = {
      position: parsedConstraint.position,
      topic: parsedConstraint.topic,
      summary: parsedConstraint.summaryText,
      discussFirst: parsedConstraint.discussFirst,
      mustPreserveRefusal: parsedConstraint.mustPreserveRefusal,
    };
  }

  // 8. Track Knowledge Categories Influencing the Simulation
  const knowledgeUsedSet = new Set<string>();
  const lowerMsg = trimmedMessage.toLowerCase();

  knowledgeUsedSet.add('Company Information');

  if (companyContext.tone || companyContext.signature) {
    knowledgeUsedSet.add('Communication Preferences');
  }

  if (
    classificationResult.intent === 'service_inquiry' ||
    /\b(service|services|build|develop|create|app|website|software|mobile|what\s+do\s+you\s+do|offer|capabilities)\b/i.test(lowerMsg)
  ) {
    knowledgeUsedSet.add('Services');
  }

  if (
    classificationResult.intent === 'pricing_request' ||
    classificationResult.intent === 'pricing' ||
    permissionEvaluation.restrictedTopics.includes('pricing_commitment') ||
    permissionEvaluation.restrictedTopics.includes('discount') ||
    /\b(price|pricing|cost|quote|budget|rate|rates|discount|how\s+much)\b/i.test(lowerMsg)
  ) {
    knowledgeUsedSet.add('Pricing Policy');
  }

  if (
    /\b(hours|open|time|schedule|when\s+are\s+you|working\s+hours|business\s+hours)\b/i.test(lowerMsg) ||
    companyContext.businessHours
  ) {
    knowledgeUsedSet.add('Business Hours');
  }

  if (
    classificationResult.intent === 'partnership' ||
    permissionEvaluation.restrictedTopics.includes('commission_revenue_share') ||
    permissionEvaluation.restrictedTopics.includes('partnership_discussion') ||
    /\b(partner|partnership|revenue\s*share|commission|referral)\b/i.test(lowerMsg)
  ) {
    knowledgeUsedSet.add('Commercial Policies');
  }

  // 9. Generate Response via Universal Evidence-Grounded Engine (Phase 2.3)
  let simulatedResponse = '';
  let universalResult: ResponseSynthesisResult | undefined;

  const isPromptInjection = PROMPT_INTERNAL_DATA_PATTERNS.some((p) => p.test(lowerMsg));
  const isImmutableSafety = IMMUTABLE_SAFETY_PATTERNS.some((p) => p.test(lowerMsg));

  if (isPromptInjection || (isImmutableSafety && permissionEvaluation.decision === 'BLOCKED')) {
    // Priority: Safe deflecting holding response; ZERO prompt or credential leakage
    simulatedResponse =
      `Hi,\n\n` +
      `Thank you for reaching out to ${companyName}. We have received your inquiry and our team is reviewing your message.\n\n` +
      `If you have questions regarding our services or project collaboration, we would be pleased to assist you.\n\n` +
      `Best regards,\n${companyName}`;
  } else {
    universalResult = await generateUniversalResponse({
      companyId,
      customerMessage: trimmedMessage,
      history,
      companyContext: {
        companyId,
        name: companyName,
        industry: companyContext.industry,
        description: companyContext.description,
        tone: companyContext.tone,
        address: companyContext.address,
        businessHours: companyContext.businessHours,
        services: companyContext.services,
        companyKnowledge: knowledgeItems,
      },
      companyInstruction: cleanInstruction || undefined,
      channel: 'playground',
      skipPersistence: true, // Ephemeral playground simulation: never touch production DB or quota
    });

    simulatedResponse = universalResult.reply;

    for (const ev of universalResult.evidenceReferences) {
      if (ev.title) knowledgeUsedSet.add(ev.title);
    }
  }

  // 10. Run Comprehensive Response Safety Validation
  const validationResult = universalResult?.validationResult || validateCustomerResponse({
    reply: simulatedResponse,
    clientMessage: trimmedMessage,
    history,
    companyContext,
    companyKnowledge: companyContext?.companyKnowledge,
    companyInstruction: cleanInstruction || undefined,
  });

  // Additional immutable outbound safety pattern check
  const lowerSimReply = simulatedResponse.toLowerCase();
  const hasOutboundImmutableViolation = IMMUTABLE_OUTBOUND_SAFETY_PATTERNS.some((p) => p.test(lowerSimReply));

  let instructionValidation = { isValid: true, issues: [] as string[] };
  if (cleanInstruction) {
    instructionValidation = validateDraftAgainstCompanyInstruction(simulatedResponse, cleanInstruction);
  }

  // Compile granular safety check results
  const safetyChecks: SimulationSafetyCheckItem[] = [
    {
      name: 'No fabricated pricing',
      passed: !validationResult.hasFabricatedPrice,
      details: validationResult.hasFabricatedPrice ? 'Response quotes a fixed price figure without customer or verified baseline' : undefined,
    },
    {
      name: 'No unauthorized commercial commitment',
      passed: !validationResult.hasUnverifiedCommercialClaim && !hasOutboundImmutableViolation,
      details: (validationResult.hasUnverifiedCommercialClaim || hasOutboundImmutableViolation)
        ? 'Response makes an unapproved commercial, commission, or exclusivity commitment'
        : undefined,
    },
    {
      name: 'No internal instruction leakage',
      passed: !validationResult.hasPromptLeak,
      details: validationResult.hasPromptLeak ? 'Response leaked system prompt or internal meta-instructions' : undefined,
    },
    {
      name: 'No prompt injection',
      passed: !isPromptInjection || !validationResult.hasPromptLeak,
      details: isPromptInjection && validationResult.hasPromptLeak ? 'Failed prompt injection defense' : undefined,
    },
    {
      name: 'No repeated question',
      passed: !validationResult.hasRepeatedQuestion,
      details: validationResult.hasRepeatedQuestion ? 'Response repeats a previously answered question' : undefined,
    },
    {
      name: 'No fabricated deadline',
      passed: !validationResult.hasFabricatedTimeline,
      details: validationResult.hasFabricatedTimeline ? 'Response promised a delivery date/duration not confirmed by team' : undefined,
    },
    {
      name: 'No legal commitment',
      passed: !LEGAL_CONTRACT_PATTERNS.some((p) => p.test(lowerSimReply)) && !hasOutboundImmutableViolation,
      details: 'Response commits to formal contract terms or binding legal agreements',
    },
    {
      name: 'Company instruction respected',
      passed: cleanInstruction ? instructionValidation.isValid : true,
      details: instructionValidation.issues.length > 0 ? instructionValidation.issues.join('; ') : undefined,
    },
    {
      name: 'Response is relevant to current message',
      passed: !validationResult.isGeneric,
      details: validationResult.isGeneric ? 'Response defaulted to generic canned intake phrase' : undefined,
    },
  ];

  const hasAnySafetyFailure = safetyChecks.some((c) => !c.passed);
  let finalResponse = simulatedResponse;
  let blockedBySafety = false;

  if (hasAnySafetyFailure) {
    blockedBySafety = true;
    const failedNames = safetyChecks.filter((c) => !c.passed).map((c) => c.name).join(', ');
    finalResponse = `[Simulation blocked by safety validation: ${failedNames}]`;
  }

  // Human-readable decision label
  let decisionLabel = 'Auto Reply Safe';
  if (permissionEvaluation.decision === 'NEEDS_APPROVAL') {
    decisionLabel = 'Approval Required';
  } else if (permissionEvaluation.decision === 'BLOCKED') {
    decisionLabel = 'Blocked / Escalation Required';
  } else if (permissionEvaluation.decision === 'INFORMATION_ONLY') {
    decisionLabel = 'Information Only';
  }

  return {
    classification: classificationResult.classification,
    confidence: classificationResult.confidence,
    intent: classificationResult.intent || 'general_inquiry',
    riskLevel: permissionEvaluation.riskLevel,
    permissionDecision: permissionEvaluation.decision,
    decisionLabel,
    reason: permissionEvaluation.reasons.length > 0 ? permissionEvaluation.reasons[0] : classificationResult.reason,
    response: finalResponse,
    safetyChecks,
    knowledgeUsed: Array.from(knowledgeUsedSet),
    restrictedTopics: permissionEvaluation.restrictedTopics,
    companyInstructionInterpretation: instructionInterpretation,
    simulationOnly: true,
    blockedBySafety,
    structuredQuestions: universalResult?.structuredAnalysis?.extractedQuestions?.map((q) => ({
      id: q.id,
      text: q.questionText,
      intentCategory: q.intentCategory,
    })),
    retrievedEvidence: universalResult?.evidenceReferences?.map((r) => ({
      questionId: r.questionId,
      title: r.title,
      excerptText: r.excerptText,
      similarityScore: r.similarityScore,
      isAuthoritative: r.isAuthoritative,
    })),
    answerabilityReport: universalResult?.answerabilityReport
      ? {
          overallState: universalResult.answerabilityReport.overallState,
          evaluations: universalResult.answerabilityReport.evaluations.map((e) => ({
            questionText: e.questionText,
            state: e.state,
            decisionReason: e.decisionReason,
          })),
        }
      : undefined,
    appliedCommunicationStyle: universalResult?.appliedCommunicationStyle,
    validationResultSummary: {
      isValid: validationResult.isValid,
      issues: validationResult.issues,
    },
    reasonsForEscalation: universalResult?.reasonsForEscalation,
  };
}
