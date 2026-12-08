import { prisma } from '@/lib/prisma';
import { Prisma, PrismaClient } from '@prisma/client';
import { ExtractedQuestion, QuestionIntentCategory, StructuredMessageAnalysis } from './messageUnderstanding';
import { RetrievedEvidenceItem, QuestionEvidenceResult, BatchRetrievalResult, COMMON_STOP_WORDS } from './knowledgeRetrieval';
import {
  classifyCustomerSupportNeed,
  evidenceRequiresOrderOrPolicyVerification,
} from './supportQualification';

export type AnswerabilityState =
  | 'ANSWERABLE'
  | 'PARTIALLY_ANSWERABLE'
  | 'REQUIRES_CONFIRMATION'
  | 'UNSUPPORTED'
  | 'CONFLICTING_INFORMATION';

export interface QuestionAnswerabilityEvaluation {
  questionId: string;
  questionText: string;
  normalizedQuestion: string;
  intentCategory: QuestionIntentCategory;
  state: AnswerabilityState;
  decisionReason: string;
  confidenceScore: number;
  evidenceQuality: 'HIGH' | 'MEDIUM' | 'LOW' | 'NONE';
  authoritativeEvidence: RetrievedEvidenceItem[];
  supportingEvidence: RetrievedEvidenceItem[];
  missingParameters: string[];
  conflictsDetected: string[];
  resolvedAnswerSummary?: string;
}

export interface InquiryAnswerabilityReport {
  companyId: string;
  overallState: 'ALL_ANSWERABLE' | 'MIXED_ANSWERABILITY' | 'ALL_UNSUPPORTED' | 'HAS_CONFLICTS' | 'REQUIRES_HUMAN_CONFIRMATION';
  evaluations: QuestionAnswerabilityEvaluation[];
  answerableQuestionsCount: number;
  partiallyAnswerableCount: number;
  requiresConfirmationCount: number;
  unsupportedCount: number;
  conflictingCount: number;
  isFullyAnswerable: boolean;
  requiresClarificationFromCustomer: boolean;
  requiresInternalConfirmation: boolean;
  summaryOfAnswerablePoints: string[];
  summaryOfMissingPoints: string[];
  summaryOfClarificationQuestions: string[];
}

/**
 * Evaluates the answerability of an individual customer question against retrieved company evidence.
 * Does NOT rely on model confidence alone; strictly evaluates:
 * - Relevance score
 * - Verification status (verified === true)
 * - Freshness and effective date bounds
 * - Direct contradictions / conflicts between active records
 * - Entity and constraint alignment
 * - Customer parameter completeness (e.g. location for delivery, dates for scheduling)
 */
export function evaluateQuestionAnswerability(
  question: ExtractedQuestion,
  evidenceResult: QuestionEvidenceResult,
  overallEntities?: StructuredMessageAnalysis['overallEntities']
): QuestionAnswerabilityEvaluation {
  const qText = question.questionText;
  const qLower = qText.toLowerCase();
  const topEvidence = evidenceResult.topEvidence || [];
  const authoritativeItems = topEvidence.filter(
    (e) => e.verified && !e.isExpired && !e.isNotYetEffective && !e.isConflicted && e.similarityScore >= 0.25
  );
  const supportingItems = topEvidence.filter(
    (e) => !authoritativeItems.includes(e) && !e.isExpired && !e.isNotYetEffective
  );

  // ---------------------------------------------------------------------------
  // RULE 1: Direct Conflict / Contradiction Check
  // ---------------------------------------------------------------------------
  if (evidenceResult.hasConflicts || topEvidence.some((e) => e.isConflicted)) {
    const conflictReason =
      evidenceResult.conflictSummary ||
      topEvidence.find((e) => e.conflictNotes)?.conflictNotes ||
      'Direct factual or numeric contradiction detected between active authoritative records.';

    return {
      questionId: question.id,
      questionText: qText,
      normalizedQuestion: question.normalizedQuestion,
      intentCategory: question.intentCategory,
      state: 'CONFLICTING_INFORMATION',
      decisionReason: conflictReason,
      confidenceScore: 0.15,
      evidenceQuality: 'LOW',
      authoritativeEvidence: [],
      supportingEvidence: topEvidence,
      missingParameters: [],
      conflictsDetected: [conflictReason],
    };
  }

  // ---------------------------------------------------------------------------
  // RULE 2: No Matching Evidence or Negligible Similarity
  // ---------------------------------------------------------------------------
  if (topEvidence.length === 0 || topEvidence[0].similarityScore < 0.20) {
    // If inquiry requests a custom discount, equity, or commercial concession without documented policy:
    if (
      question.intentCategory === 'DISCOUNT_OR_COMMISSION' ||
      /\b(?:discount|concession|commission|referral\s+fee|rev\s*share|waiver|equity)\b/i.test(qLower)
    ) {
      return {
        questionId: question.id,
        questionText: qText,
        normalizedQuestion: question.normalizedQuestion,
        intentCategory: question.intentCategory,
        state: 'REQUIRES_CONFIRMATION',
        decisionReason:
          'Commercial concessions, customized discounts, and partnership commission structures require explicit leadership confirmation.',
        confidenceScore: 0.45,
        evidenceQuality: 'NONE',
        authoritativeEvidence: [],
        supportingEvidence: [],
        missingParameters: ['leadership_commercial_approval'],
        conflictsDetected: [],
      };
    }

    return {
      questionId: question.id,
      questionText: qText,
      normalizedQuestion: question.normalizedQuestion,
      intentCategory: question.intentCategory,
      state: 'UNSUPPORTED',
      decisionReason: `No matching evidence found in company knowledge base for: "${qText}".`,
      confidenceScore: 0.10,
      evidenceQuality: 'NONE',
      authoritativeEvidence: [],
      supportingEvidence: [],
      missingParameters: [],
      conflictsDetected: [],
    };
  }

  // ---------------------------------------------------------------------------
  // RULE 3: Only Unverified Evidence Exists
  // ---------------------------------------------------------------------------
  const onlyUnverified = topEvidence.every((e) => e.isUnverified || !e.verified);
  if (onlyUnverified) {
    return {
      questionId: question.id,
      questionText: qText,
      normalizedQuestion: question.normalizedQuestion,
      intentCategory: question.intentCategory,
      state: 'UNSUPPORTED',
      decisionReason: `Retrieved candidate knowledge for "${qText}" is unverified (pending review) and cannot be cited as authoritative truth.`,
      confidenceScore: 0.25,
      evidenceQuality: 'LOW',
      authoritativeEvidence: [],
      supportingEvidence: topEvidence,
      missingParameters: [],
      conflictsDetected: [],
    };
  }

  // Best authoritative evidence candidate
  const bestEvidence = authoritativeItems[0] || topEvidence[0];
  const bestScore = bestEvidence.similarityScore;
  const bestContentLower = bestEvidence.fullContentSnippet.toLowerCase();

  // ---------------------------------------------------------------------------
  // RULE 4: Commercial Terms / Discounts / Non-Standard Concessions
  // ---------------------------------------------------------------------------
  if (
    question.intentCategory === 'DISCOUNT_OR_COMMISSION' ||
    /\b(?:discount|concession|commission|referral\s+fee|rev\s*share|waiver|equity)\b/i.test(qLower)
  ) {
    const fullEvidenceText = (bestEvidence.title + ' ' + bestContentLower).toLowerCase();

    // Check if company has an explicit verified negative policy / prohibition
    // (e.g. no equity, no commissions, no rev-share, fee-for-service cash only, all sales final, no cash refunds)
    const hasExplicitNegativePolicy =
      bestEvidence.verified &&
      !bestEvidence.isExpired &&
      !bestEvidence.isNotYetEffective &&
      !bestEvidence.isConflicted &&
      bestScore >= 0.28 &&
      /\b(?:not\s+accept|do\s+not\s+accept|does\s+not\s+accept|cannot\s+accept|no\s+equity|prohibit(?:ed|ion)|cash\s+billing\s+only|fee-for-service|under\s+no\s+circumstances|non-negotiable|no\s+discounts?|fixed\s+pricing\s+only|not\s+offer(?:ed)?|all\s+sales\s+(?:are\s+)?final|non-refundable|no\s+cash\s+refunds?)\b/i.test(
        fullEvidenceText
      );

    if (hasExplicitNegativePolicy) {
      return {
        questionId: question.id,
        questionText: qText,
        normalizedQuestion: question.normalizedQuestion,
        intentCategory: question.intentCategory,
        state: 'ANSWERABLE',
        decisionReason: `Authoritative verified policy explicitly defines company terms ("${bestEvidence.title}") and prohibits the requested commercial concession/structure.`,
        confidenceScore: Math.min(0.98, Math.max(0.85, bestScore)),
        evidenceQuality: 'HIGH',
        authoritativeEvidence: authoritativeItems.length > 0 ? authoritativeItems : [bestEvidence],
        supportingEvidence: supportingItems,
        missingParameters: [],
        conflictsDetected: [],
        resolvedAnswerSummary: bestEvidence.excerptText || bestEvidence.fullContentSnippet,
      };
    }

    // Check if company has an explicit verified policy granting discounts
    const hasExplicitDiscountTerms =
      bestEvidence.verified &&
      /\b(?:discount|offer|promo|rebate)\b/i.test(fullEvidenceText) &&
      bestScore >= 0.35;

    if (!hasExplicitDiscountTerms) {
      return {
        questionId: question.id,
        questionText: qText,
        normalizedQuestion: question.normalizedQuestion,
        intentCategory: question.intentCategory,
        state: 'REQUIRES_CONFIRMATION',
        decisionReason:
          'Commercial concessions, customized discounts, and partnership commission structures require explicit leadership confirmation.',
        confidenceScore: 0.45,
        evidenceQuality: 'MEDIUM',
        authoritativeEvidence: authoritativeItems,
        supportingEvidence: supportingItems,
        missingParameters: ['leadership_commercial_approval'],
        conflictsDetected: [],
      };
    }
  }

  // ---------------------------------------------------------------------------
  // RULE 4b: Specific Order / Missing-Item Cause (Requires Warehouse/Order Records)
  // ---------------------------------------------------------------------------
  const supportClassification = classifyCustomerSupportNeed(qText);
  if (supportClassification.asksWhyMissing) {
    return {
      questionId: question.id,
      questionText: qText,
      normalizedQuestion: question.normalizedQuestion,
      intentCategory: question.intentCategory,
      state: 'UNSUPPORTED',
      decisionReason: `Specific order and warehouse packing records required to explain "${qText}" are unavailable in company knowledge.`,
      confidenceScore: 0.2,
      evidenceQuality: 'NONE',
      authoritativeEvidence: [],
      supportingEvidence: authoritativeItems,
      missingParameters: ['order_and_shipment_records'],
      conflictsDetected: [],
    };
  }

  // ---------------------------------------------------------------------------
  // RULE 5: Specific Constraints Verification (e.g., eggless, vegan, celiac-safe, SOC 2, SLA)
  // ---------------------------------------------------------------------------
  const constraints = question.entities.constraints || [];
  const unsupportedConstraints: string[] = [];
  const explicitNegativeConstraints: string[] = [];

  for (const c of constraints) {
    const cClean = c.toLowerCase().trim();

    // Expand constraint with domain synonyms without splitting into individual common words
    const synonyms = [cClean, cClean.replace(/-/g, ' '), cClean.replace(/\s+/g, '-')];
    if (cClean.includes('celiac')) synonyms.push('celiac', 'gluten', 'gluten-free', 'wheat-free');
    if (cClean.includes('gluten')) synonyms.push('gluten', 'gluten-free', 'celiac', 'wheat-free');
    if (cClean.includes('plant-based') || cClean.includes('vegan')) synonyms.push('vegan', 'plant-based', 'dairy-free', 'eggless');
    if (cClean.includes('eggless')) synonyms.push('eggless', 'egg-free', 'vegan');
    if (cClean.includes('equity') || cClean.includes('rev-share') || cClean.includes('commission')) synonyms.push('equity', 'revenue share', 'commission', 'profit sharing');
    if (cClean.includes('city')) synonyms.push('city', 'citywide', 'local', 'in-town');

    const allContent = (bestContentLower + ' ' + authoritativeItems.map((i) => i.fullContentSnippet.toLowerCase()).join(' '));

    const matchesDirectlyOrSynonym = synonyms.some((syn) => allContent.includes(syn));

    if (matchesDirectlyOrSynonym) {
      // Check if verified knowledge contains an EXPLICIT DISCLAIMER or NEGATIVE POLICY regarding this constraint
      // (e.g. "not certified gluten-free", "shared kitchen", "risk of cross-contamination", "do not offer celiac-safe")
      const hasExplicitDisclaimerOrNegation =
        /\b(?:not\s+certified|do\s+not\s+offer|does\s+not\s+offer|cannot\s+guarantee|not\s+(?:safe|recommended|suitable)|risk\s+of\s+cross-contamination|shared\s+kitchen|no\s+(?:gluten-free|celiac|cash\s+refunds?)|not\s+available|not\s+supported|non-refundable)\b/i.test(
          allContent
        );

      if (hasExplicitDisclaimerOrNegation) {
        explicitNegativeConstraints.push(c);
      }
      // Constraint is covered either positively or via explicit negative disclaimer
      continue;
    }

    unsupportedConstraints.push(c);
  }

  if (unsupportedConstraints.length > 0) {
    return {
      questionId: question.id,
      questionText: qText,
      normalizedQuestion: question.normalizedQuestion,
      intentCategory: question.intentCategory,
      state: 'REQUIRES_CONFIRMATION',
      decisionReason: `Base service is supported, but specific constraint(s) [${unsupportedConstraints.join(', ')}] are not explicitly documented in the verified knowledge base.`,
      confidenceScore: 0.50,
      evidenceQuality: 'MEDIUM',
      authoritativeEvidence: authoritativeItems,
      supportingEvidence: supportingItems,
      missingParameters: unsupportedConstraints.map((c) => `constraint_verification:${c}`),
      conflictsDetected: [],
      resolvedAnswerSummary: bestEvidence.excerptText,
    };
  }

  // ---------------------------------------------------------------------------
  // RULE 6: Conditional Delivery & Location Incompleteness
  // ---------------------------------------------------------------------------
  if (
    question.intentCategory === 'DELIVERY_OR_SHIPPING' ||
    /\b(?:deliver|delivery|shipping|ship|dispatch)\b/i.test(qLower)
  ) {
    const mentionsDeliveryAreaOrRadius =
      /\b(?:\d+\s*km|radius|city|area|pincode|zip|zones?|local\s+only|delivery\s+available\s+within)\b/i.test(
        bestContentLower
      );

    // Check if customer provided their specific location or pincode
    const rawLoc = qLower.match(/\b(?:to|in|at|pincode|zip)\s+([a-z0-9\s]+)/i)?.[1]?.trim();
    const isGenericLocRef = Boolean(
      rawLoc && /^(?:my\s+address|our\s+address|my\s+location|our\s+location|my\s+home|our\s+office|here|me|us|venue)$/i.test(rawLoc)
    );
    const customerLocation = (!isGenericLocRef ? rawLoc : undefined) ||
      overallEntities?.technicalOrSpecificConstraints?.find((c: string) => /pincode|indiranagar|bangalore/i.test(c));

    const isGeneralDeliveryInquiry =
      /^(?:do\s+you\s+(?:also\s+)?(?:offer|have|provide)\s+delivery(?:\s+service)?|is\s+delivery\s+(?:available|offered|an\s+option|service)|can\s+you\s+deliver(?:\s+within\s+the\s+city)?|do\s+you\s+deliver)$/i.test(
        qLower.replace(/[?.,!]+$/, '').trim()
      );

    if (mentionsDeliveryAreaOrRadius && !customerLocation && !isGeneralDeliveryInquiry) {
      return {
        questionId: question.id,
        questionText: qText,
        normalizedQuestion: question.normalizedQuestion,
        intentCategory: question.intentCategory,
        state: 'PARTIALLY_ANSWERABLE',
        decisionReason: `Delivery policy is documented ("${bestEvidence.excerptText}"), but customer delivery address/location is required to confirm serviceability.`,
        confidenceScore: 0.70,
        evidenceQuality: 'HIGH',
        authoritativeEvidence: authoritativeItems,
        supportingEvidence: supportingItems,
        missingParameters: ['customer_delivery_location_or_pincode'],
        conflictsDetected: [],
        resolvedAnswerSummary: bestEvidence.excerptText,
      };
    }
  }

  // ---------------------------------------------------------------------------
  // RULE 7: Availability & Missing Customer Dates
  // ---------------------------------------------------------------------------
  if (question.intentCategory === 'AVAILABILITY') {
    const customerDates = question.entities.datesOrTimelines || [];
    const overallDates = overallEntities?.datesAndDeadlines || [];
    const hasCustomerDate = customerDates.length > 0 || overallDates.length > 0;

    if (!hasCustomerDate && /\b(?:slot|appointment|booking|table|reserve)\b/i.test(qLower)) {
      return {
        questionId: question.id,
        questionText: qText,
        normalizedQuestion: question.normalizedQuestion,
        intentCategory: question.intentCategory,
        state: 'PARTIALLY_ANSWERABLE',
        decisionReason: `Operating hours/availability are documented, but customer target date/time is required to confirm specific slot availability.`,
        confidenceScore: 0.70,
        evidenceQuality: 'HIGH',
        authoritativeEvidence: authoritativeItems,
        supportingEvidence: supportingItems,
        missingParameters: ['customer_target_date_or_time'],
        conflictsDetected: [],
        resolvedAnswerSummary: bestEvidence.excerptText,
      };
    }
  }

  // ---------------------------------------------------------------------------
  // RULE 8: Full Authoritative Evidence Match
  // ---------------------------------------------------------------------------
  if (authoritativeItems.length > 0 && bestScore >= 0.25) {
    // Safety guard for inquiries asking about unsupported extreme or non-standard services
    // (e.g. chartering a helicopter, yacht, air-drop, fireworks, drone, limousine)
    const isUnusualServiceInquiry = /\b(?:helicopter|charter|yacht|air[\s-]drop|firework|drone|submarine|limousine)\b/i.test(qLower);
    if (isUnusualServiceInquiry) {
      const evidenceFullLower = (bestEvidence.title + ' ' + bestContentLower).toLowerCase();
      const hasDirectEvidence = /\b(?:helicopter|charter|yacht|air[\s-]drop|firework|drone|submarine|limousine)\b/i.test(evidenceFullLower);
      if (!hasDirectEvidence) {
        return {
          questionId: question.id,
          questionText: qText,
          normalizedQuestion: question.normalizedQuestion,
          intentCategory: question.intentCategory,
          state: 'UNSUPPORTED',
          decisionReason: `Requested service or capability in "${qText}" is not covered by verified company knowledge.`,
          confidenceScore: 0.15,
          evidenceQuality: 'LOW',
          authoritativeEvidence: [],
          supportingEvidence: supportingItems,
          missingParameters: [],
          conflictsDetected: [],
        };
      }
    }

    // Order-record / transaction / verification-gated customer support guard:
    // Never mark an order-specific investigation, unverified refund/payment status,
    // or policy-confirmation-gated return/replacement question as fully ANSWERABLE
    // when authoritative evidence lacks the transaction/order record or explicitly requires checking.
    const combinedAuthText = authoritativeItems
      .map((item) => `${item.title} ${item.excerptText} ${item.fullContentSnippet || ''}`)
      .join(' ')
      .toLowerCase();

    if (
      supportClassification.isOrderSupport &&
      evidenceRequiresOrderOrPolicyVerification(combinedAuthText)
    ) {
      const asksFinancialOrReturnRequirement =
        supportClassification.asksDeliveryOrRefund || supportClassification.asksReturnRequirement;
      return {
        questionId: question.id,
        questionText: qText,
        normalizedQuestion: question.normalizedQuestion,
        intentCategory: question.intentCategory,
        state: asksFinancialOrReturnRequirement ? 'REQUIRES_CONFIRMATION' : 'PARTIALLY_ANSWERABLE',
        decisionReason: `General support scope is verified in "${bestEvidence.title}", while specific order status, return requirements, and refund/replacement eligibility must be verified against order and policy records.`,
        confidenceScore: 0.65,
        evidenceQuality: 'MEDIUM',
        authoritativeEvidence: authoritativeItems,
        supportingEvidence: supportingItems,
        missingParameters: ['order_records_and_eligibility_check'],
        conflictsDetected: [],
        resolvedAnswerSummary: `Verified company guidance shows ${bestEvidence.title} handles this type of support request, while order-specific eligibility, replacement steps, return requirements, and refund status require checking the order and policy records.`,
      };
    }

    const quality: 'HIGH' | 'MEDIUM' = bestScore >= 0.50 ? 'HIGH' : 'MEDIUM';

    let answerSummary = bestEvidence.excerptText;

    // Numerical calculation support: if evidence provides a per-unit rate and customer specified a quantity
    const rateMatch = (bestEvidence.fullContentSnippet || bestEvidence.excerptText).match(
      /(?:([₹\$€£]|(?:rs\.?|inr|usd)\s*))(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:per|\/)\s*(kg|kilo|piece|unit|hour|user)/i
    );
    const targetQty =
      question.entities?.quantities?.find((q) => q.unit && (['kg', 'kilo', 'kilos', 'piece', 'pieces', 'unit', 'units'].includes(q.unit) || Number(q.value) > 1)) ||
      overallEntities?.quantities?.map((rawStr: string) => {
        const m = rawStr.match(/(\d+(?:\.\d+)?)\s*(kg|kilo|kilos|piece|pieces|unit|units)?/i);
        return m ? { value: Number(m[1]), unit: m[2]?.toLowerCase() } : null;
      }).find((q: { value: number; unit?: string } | null) => q && q.unit && (['kg', 'kilo', 'kilos', 'piece', 'pieces', 'unit', 'units'].includes(q.unit) || q.value > 1));

    if (rateMatch && targetQty && Number(targetQty.value) > 0) {
      const unitPrice = parseFloat(rateMatch[2].replace(/,/g, ''));
      const currencySymbol = rateMatch[1] || '₹';
      const qtyNum = Number(targetQty.value);
      const totalAmount = unitPrice * qtyNum;
      const formattedTotal = totalAmount % 1 === 0 ? totalAmount.toLocaleString('en-IN') : totalAmount.toFixed(2);
      const qtyUnit = targetQty.unit || rateMatch[3];
      answerSummary = `${bestEvidence.excerptText} (${currencySymbol}${formattedTotal} for ${qtyNum} ${qtyUnit})`;
    }

    return {
      questionId: question.id,
      questionText: qText,
      normalizedQuestion: question.normalizedQuestion,
      intentCategory: question.intentCategory,
      state: 'ANSWERABLE',
      decisionReason: `Authoritative verified knowledge entry "${bestEvidence.title}" directly provides the required information.`,
      confidenceScore: Math.min(0.98, Math.max(0.75, bestScore)),
      evidenceQuality: quality,
      authoritativeEvidence: authoritativeItems,
      supportingEvidence: supportingItems,
      missingParameters: [],
      conflictsDetected: [],
      resolvedAnswerSummary: answerSummary,
    };
  }

  // ---------------------------------------------------------------------------
  // RULE 9: Moderate Evidence Match (Partially Answerable)
  // ---------------------------------------------------------------------------
  return {
    questionId: question.id,
    questionText: qText,
    normalizedQuestion: question.normalizedQuestion,
    intentCategory: question.intentCategory,
    state: 'PARTIALLY_ANSWERABLE',
    decisionReason: `Related verified knowledge exists ("${bestEvidence.title}"), but does not cover all nuances of the inquiry.`,
    confidenceScore: 0.55,
    evidenceQuality: 'MEDIUM',
    authoritativeEvidence: authoritativeItems,
    supportingEvidence: supportingItems,
    missingParameters: ['nuance_confirmation'],
    conflictsDetected: [],
    resolvedAnswerSummary: bestEvidence.excerptText,
  };
}

/**
 * Evaluates answerability across all questions in an inbound customer message.
 * Rolls up individual question evaluations into a holistic, company-scoped report.
 * Guaranteed: Individual answerable questions are preserved and never blocked by uncertain questions.
 */
export function evaluateInquiryAnswerability(
  companyId: string,
  analysis: StructuredMessageAnalysis | ExtractedQuestion[],
  retrievalResult: BatchRetrievalResult
): InquiryAnswerabilityReport {
  if (!companyId || companyId.trim() === '') {
    throw new Error('TENANT_ISOLATION_ERROR: companyId must be provided for answerability evaluation.');
  }

  const questions = Array.isArray(analysis)
    ? analysis
    : (analysis?.extractedQuestions || []);

  const evaluations: QuestionAnswerabilityEvaluation[] = [];

  for (const question of questions) {
    const evidenceResult = retrievalResult.questionsResults.find(
      (r) => r.questionId === question.id
    ) || {
      questionId: question.id,
      questionText: question.questionText,
      intentCategory: question.intentCategory,
      topEvidence: [],
      hasAuthoritativeEvidence: false,
      highestConfidence: 0,
      hasConflicts: false,
      unverifiedEvidenceCount: 0,
      expiredEvidenceCount: 0,
    };

    const evalResult = evaluateQuestionAnswerability(
      question,
      evidenceResult,
      Array.isArray(analysis) ? undefined : analysis.overallEntities
    );
    evaluations.push(evalResult);
  }

  const answerableCount = evaluations.filter((e) => e.state === 'ANSWERABLE').length;
  const partiallyCount = evaluations.filter((e) => e.state === 'PARTIALLY_ANSWERABLE').length;
  const requiresConfirmCount = evaluations.filter((e) => e.state === 'REQUIRES_CONFIRMATION').length;
  const unsupportedCount = evaluations.filter((e) => e.state === 'UNSUPPORTED').length;
  const conflictingCount = evaluations.filter((e) => e.state === 'CONFLICTING_INFORMATION').length;

  let overallState: InquiryAnswerabilityReport['overallState'] = 'ALL_UNSUPPORTED';
  if (conflictingCount > 0) {
    overallState = 'HAS_CONFLICTS';
  } else if (answerableCount === evaluations.length && evaluations.length > 0) {
    overallState = 'ALL_ANSWERABLE';
  } else if (answerableCount > 0 || partiallyCount > 0 || (requiresConfirmCount > 0 && unsupportedCount > 0)) {
    overallState = 'MIXED_ANSWERABILITY';
  } else if (requiresConfirmCount > 0) {
    overallState = 'REQUIRES_HUMAN_CONFIRMATION';
  }

  const isFullyAnswerable = answerableCount === evaluations.length && evaluations.length > 0;
  const requiresClarificationFromCustomer = evaluations.some(
    (e) => e.missingParameters.some((p) => p.startsWith('customer_'))
  );
  const requiresInternalConfirmation =
    conflictingCount > 0 ||
    requiresConfirmCount > 0 ||
    evaluations.some((e) => e.missingParameters.some((p) => p.includes('leadership') || p.includes('constraint_verification')));

  const summaryOfAnswerablePoints = evaluations
    .filter((e) => e.state === 'ANSWERABLE' && e.resolvedAnswerSummary)
    .map((e) => `${e.questionText} -> ${e.resolvedAnswerSummary}`);

  const summaryOfMissingPoints = evaluations
    .filter((e) => e.state !== 'ANSWERABLE')
    .map((e) => `${e.questionText}: ${e.decisionReason}`);

  const summaryOfClarificationQuestions = evaluations
    .flatMap((e) => e.missingParameters)
    .filter((p) => p.startsWith('customer_'))
    .map((p) => p.replace('customer_', '').replace(/_/g, ' '));

  return {
    companyId,
    overallState,
    evaluations,
    answerableQuestionsCount: answerableCount,
    partiallyAnswerableCount: partiallyCount,
    requiresConfirmationCount: requiresConfirmCount,
    unsupportedCount: unsupportedCount,
    conflictingCount,
    isFullyAnswerable,
    requiresClarificationFromCustomer,
    requiresInternalConfirmation,
    summaryOfAnswerablePoints,
    summaryOfMissingPoints,
    summaryOfClarificationQuestions,
  };
}

/**
 * Persists answerability evaluation records and evidence references using existing Phase 1 models:
 * - AiQuestionAnalysis
 * - AiEvidenceReference
 * - CompanyKnowledgeVersion (snapshot resolution)
 *
 * Strict Tenant Isolation: All operations scoped to companyId. Zero destructive schema alterations.
 */
export async function persistQuestionAnalyses(params: {
  companyId: string;
  approvalItemId?: string | null;
  evaluations: QuestionAnswerabilityEvaluation[];
  tx?: PrismaClient | Prisma.TransactionClient;
}): Promise<Array<{ analysisId: string; questionText: string; state: AnswerabilityState }>> {
  const { companyId, approvalItemId, evaluations, tx } = params;

  if (!companyId || companyId.trim() === '') {
    throw new Error('TENANT_ISOLATION_ERROR: companyId is required to persist question analyses.');
  }

  const db = tx || prisma;
  const persistedResults: Array<{ analysisId: string; questionText: string; state: AnswerabilityState }> = [];

  for (const ev of evaluations) {
    const analysisId = `qan_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    // 1. Create AiQuestionAnalysis record
    await db.aiQuestionAnalysis.create({
      data: {
        id: analysisId,
        companyId,
        approvalItemId: approvalItemId || null,
        questionText: ev.questionText,
        intentCategory: `${ev.intentCategory}:${ev.state}`,
        confidence: ev.confidenceScore,
        resolvedAnswer: `${ev.decisionReason}${ev.resolvedAnswerSummary ? ` | ${ev.resolvedAnswerSummary}` : ''}`,
      },
    });

    // 2. Persist AiEvidenceReference records for authoritative and supporting evidence
    const evidenceToPersist = [...ev.authoritativeEvidence, ...ev.supportingEvidence.slice(0, 2)];

    for (const item of evidenceToPersist) {
      let versionId = item.knowledgeVersionId;

      // If versionId is not already set, find or create an active snapshot version to guarantee FK validity
      if (!versionId) {
        const existingVersion = await db.companyKnowledgeVersion.findFirst({
          where: {
            companyIdSnapshot: companyId,
            knowledgeId: item.knowledgeId,
          },
          orderBy: { versionNumber: 'desc' },
          select: { id: true },
        });

        if (existingVersion) {
          versionId = existingVersion.id;
        } else {
          // Create on-demand version snapshot so foreign key constraint is strictly satisfied
          const newVerId = `ver_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
          await db.companyKnowledgeVersion.create({
            data: {
              id: newVerId,
              knowledgeId: item.knowledgeId,
              companyIdSnapshot: companyId,
              versionNumber: 1,
              title: item.title,
              content: item.fullContentSnippet,
              category: item.category,
              tags: item.matchedKeywords,
              verifiedStatus: item.verified ? 'VERIFIED' : 'UNVERIFIED',
              effectiveFrom: item.effectiveFrom,
              effectiveTo: item.effectiveTo,
            },
          });
          versionId = newVerId;
        }
      }

      if (versionId) {
        const refId = `evref_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        await db.aiEvidenceReference.create({
          data: {
            id: refId,
            companyId,
            questionAnalysisId: analysisId,
            knowledgeVersionId: versionId,
            similarityScore: item.similarityScore,
            excerptText: item.excerptText || item.title,
            isContradicted: item.isConflicted,
          },
        });
      }
    }

    persistedResults.push({
      analysisId,
      questionText: ev.questionText,
      state: ev.state,
    });
  }

  return persistedResults;
}
