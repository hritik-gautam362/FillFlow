import { ExtractedQuestion } from './messageUnderstanding';
import { BatchRetrievalResult, QuestionEvidenceResult, RetrievedEvidenceItem } from './knowledgeRetrieval';
import { InquiryAnswerabilityReport, QuestionAnswerabilityEvaluation } from './answerabilityEngine';
import { CompanyContext } from './types';
import {
  classifyCustomerSupportNeed,
  extractOrderReference,
  buildCustomerSupportQualificationAnswer,
  evidenceRequiresOrderOrPolicyVerification,
} from './supportQualification';

export interface CalculatedItem {
  item: string;
  quantity: number;
  unit: string;
  unitPrice: number;
  subtotal: number;
  currency: string;
}

export interface StructuredQuestionResolution {
  questionId: string;
  questionText: string;
  status: 'ANSWERABLE' | 'PARTIALLY_ANSWERABLE' | 'REQUIRES_CONFIRMATION' | 'UNSUPPORTED' | 'CONFLICTING_INFORMATION';
  resolvedAnswer: string;
  evidenceIds: string[];
  calculation?: CalculatedItem;
  requiresHumanConfirmation: boolean;
  isUnofferedService?: boolean;
  escalationReason?: string;
  clarificationNeeded?: string;
  verifiedFactsUsed: string[];
}

export interface UnofferedServiceItem {
  questionText: string;
  requestedService: string;
  politeExplanation: string;
}

export interface StructuredAnswerContract {
  companyId: string;
  companyName: string;
  businessType: string;
  resolutions: StructuredQuestionResolution[];
  itemizedCalculations: CalculatedItem[];
  grandTotal?: {
    amount: number;
    currency: string;
    breakdownText: string;
  };
  overallState: 'ALL_ANSWERABLE' | 'PARTIALLY_ANSWERABLE' | 'REQUIRES_CONFIRMATION' | 'UNSUPPORTED' | 'HAS_CONFLICTS';
  confirmationItems: string[];
  unsupportedItems: string[];
  unofferedServiceItems: UnofferedServiceItem[];
  isFullySupported: boolean;
  isAccountMismatch?: boolean;
  accountMismatchDetails?: {
    senderEmail: string;
    statedAccountEmail: string;
    reason: string;
  };
}

export interface DeterministicResolutionInput {
  companyId: string;
  companyContext?: CompanyContext;
  extractedQuestions: ExtractedQuestion[];
  retrievalResult: BatchRetrievalResult;
  answerabilityReport?: InquiryAnswerabilityReport;
  latestMessage: string;
  history?: Array<{ sender: 'client' | 'agent' | 'system'; text: string }>;
  customerSenderEmail?: string;
  subject?: string;
}

/**
 * Extracts a unit rate from knowledge content.
 * e.g. "Chocolate Cake is priced at ₹500 per kg" -> { amount: 500, currency: "₹", unit: "kg" }
 */
export function extractUnitRate(content: string): { amount: number; currency: string; unit: string } | null {
  if (!content) return null;

  const match = content.match(
    /(?:([₹$€£]|(?:rs\.?|inr|usd)\s*))(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:per|\/)\s*(kg|kilo|kilos|kilogram|piece|pieces|unit|units|hour|hr|day|month|user|seat)/i
  );
  if (!match) return null;

  const currency = match[1]?.trim() || '₹';
  const amount = parseFloat(match[2].replace(/,/g, ''));
  const unit = match[3]?.toLowerCase() || 'unit';

  if (isNaN(amount) || amount <= 0) return null;
  return { amount, currency, unit };
}

/**
 * Extracts advance notice requirements from knowledge content.
 * e.g. "Advance order = 48 hours" or "Please order at least 24 hours in advance" -> 48 (hours)
 */
export function extractAdvanceNoticeHours(content: string): number | null {
  if (!content) return null;

  const match = content.match(
    /(?:advance\s+(?:order|booking|notice)|notice\s+of|at\s+least|minimum\s+notice)\s*(?:of|is|:)?\s*(\d+)\s*(hours?|hrs?|days?)/i
  );
  if (!match) return null;

  const value = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();

  if (isNaN(value) || value <= 0) return null;
  return unit.startsWith('day') ? value * 24 : value;
}

/**
 * Extracts requested customer lead-time from customer message text.
 * e.g. "tomorrow morning" -> 18 hours, "tomorrow" -> 24 hours, "today" / "asap" -> 4 hours.
 */
export function extractCustomerRequestedHours(text: string): number | null {
  if (!text) return null;
  const lower = text.toLowerCase();

  if (/\b(?:today|asap|urgently|right\s+now|this\s+evening|in\s+a\s+few\s+hours)\b/i.test(lower)) {
    return 6;
  }
  if (/\b(?:tomorrow\s+morning|tomorrow\s+afternoon|tomorrow\s+evening|tomorrow)\b/i.test(lower)) {
    return 24;
  }
  const dayMatch = lower.match(/\bin\s+(\d+)\s+days?\b/i);
  if (dayMatch) {
    return parseInt(dayMatch[1], 10) * 24;
  }
  return null;
}

export interface UnofferedServiceDetectionResult {
  isUnoffered: boolean;
  requestedService?: string;
  politeExplanation?: string;
}

/**
 * Detects whether a customer inquiry is asking for a capability or service that the company does NOT provide.
 * Distinguishes between:
 * 1. Genuine request for a service not offered (e.g. asking a bakery for commercial photography, or asking a software firm for plumbing)
 * 2. General operational/logistics inquiry about company services (e.g. delivery fee, timeline, payment method) which requires human confirmation
 */
export function detectUnofferedService(
  questionText: string,
  companyContext?: CompanyContext
): UnofferedServiceDetectionResult {
  if (!questionText) return { isUnoffered: false };

  const qLower = questionText.toLowerCase().trim();
  const companyName = companyContext?.name || 'our company';

  // 1. Operational, logistics, account, and support questions are standard business operations, NOT unoffered services
  const isOperationalOrLogistics =
    /\b(?:delivery|deliver|shipping|ship|dispatch|courier|pickup|pick up|takeaway|takeout|opening hours|business hours|timings|open on|payment|pay|card|cash|upi|net banking|invoice|receipt|discount|concession|quote|quotation|price|pricing|cost|rate|fee|charges?|how much|when can|schedule|reschedule|appointment|meeting|call|consultation|location|address|directions|refund|cancellation|order status|status update|account|login|log\s*in|sign\s*in|verification|verify|security\s*code|otp|password|reset|access|locked\s*out|credentials|order\s*#|order\s*number)\b/i.test(
      qLower
    );
  if (isOperationalOrLogistics) {
    return { isUnoffered: false };
  }

  // 2. Known distinct service domains across different industries
  const KNOWN_DISTINCT_SERVICES = [
    { service: 'photography', keywords: ['photography', 'photoshoot', 'photographer', 'photo shoot'] },
    { service: 'videography', keywords: ['videography', 'video shoot', 'videographer'] },
    { service: 'plumbing', keywords: ['plumbing', 'plumber', 'pipe repair', 'drain cleaning'] },
    { service: 'legal services', keywords: ['legal', 'lawyer', 'attorney', 'legal counsel', 'litigation', 'trademark filing'] },
    { service: 'accounting & tax', keywords: ['tax filing', 'auditing', 'cpa', 'bookkeeping', 'tax return'] },
    { service: 'catering', keywords: ['catering', 'caterer', 'buffet service', 'event catering'] },
    { service: 'cleaning & janitorial', keywords: ['cleaning service', 'janitorial', 'carpet cleaning', 'deep cleaning', 'maid service'] },
    { service: 'roofing & masonry', keywords: ['roofing', 'masonry', 'chimney', 'roof repair'] },
    { service: 'pest control', keywords: ['pest control', 'exterminator', 'termite treatment', 'fumigation'] },
    { service: 'automotive repair', keywords: ['car repair', 'auto mechanic', 'oil change', 'brake repair', 'tire replacement'] },
    { service: 'web & software development', keywords: ['software development', 'web development', 'mobile app', 'cloud migration', 'react native'] },
  ];

  // Extract company domain tokens
  const companyServices = (companyContext?.services || []).map((s) => s.toLowerCase());
  const companyIndustry = (companyContext?.industry || '').toLowerCase();
  const companyDesc = (companyContext?.description || '').toLowerCase();
  const allCompanyTerms = [companyIndustry, companyDesc, ...companyServices].join(' ');

  // Determine what the company specializes in for the explanation
  let companySpecialty = companyContext?.industry;
  if (companyServices.length > 0) {
    companySpecialty = companyServices.slice(0, 3).join(', ');
  } else if (!companySpecialty) {
    companySpecialty = 'our core services';
  }

  // Check against known distinct services first
  for (const item of KNOWN_DISTINCT_SERVICES) {
    const isAsked = item.keywords.some((kw) => qLower.includes(kw));
    if (isAsked) {
      // Check if our company actually offers this
      const companyOffersThis = item.keywords.some((kw) => allCompanyTerms.includes(kw));
      if (!companyOffersThis) {
        const cleanRequested = item.service;
        return {
          isUnoffered: true,
          requestedService: cleanRequested,
          politeExplanation: `Thank you for asking about ${cleanRequested}. We do not provide ${cleanRequested}, as ${companyName} specializes in ${companySpecialty}. We would be delighted to assist you with any of our core offerings.`,
        };
      }
    }
  }

  // General service capability inquiry match
  const serviceInquiryMatch = qLower.match(
    /\b(?:do you\s+(?:also\s+)?(?:provide|offer|handle|do|perform|take on|specialize in)|can you\s+(?:also\s+)?(?:provide|offer|do|handle|perform)|looking for\s+(?:someone to (?:do|provide)|a provider for|an agency for|services for)|need\s+(?:someone to (?:do|provide)|services for)|inquir(?:y|ing)\s+(?:about|regarding)\s+(?:your\s+)?(?:services?|offerings?)|whether you (?:offer|provide|handle|do))\s+([a-z0-9\s-]+)/i
  );

  if (serviceInquiryMatch && serviceInquiryMatch[1]) {
    const rawPhrase = serviceInquiryMatch[1]
      .replace(/[?.,!]+$/, '')
      .replace(/\s+(?:for|at|in|with)\s+.*$/, '')
      .trim();

    if (rawPhrase.length >= 3 && rawPhrase.length <= 40) {
      const words = rawPhrase
        .split(/\s+/)
        .filter((w) => w.length > 3 && !['also', 'your', 'some', 'this', 'that', 'with', 'help', 'services', 'service'].includes(w));
      const overlapsWithCompany = words.some((w) => allCompanyTerms.includes(w));

      if (!overlapsWithCompany && words.length > 0) {
        return {
          isUnoffered: true,
          requestedService: rawPhrase,
          politeExplanation: `Thank you for reaching out regarding ${rawPhrase}. We do not provide ${rawPhrase}, as ${companyName} specializes in ${companySpecialty}. Please let us know if we can assist you with our core offerings.`,
        };
      }
    }
  }

  return { isUnoffered: false };
}

export interface AccountEmailMismatchResult {
  isMismatch: boolean;
  senderEmail?: string;
  statedAccountEmail?: string;
  reason?: string;
}

/**
 * Detects whether an inbound customer email mentions a registered account email address
 * that differs from the actual sender's email address.
 */
export function detectAccountEmailMismatch(
  customerMessage: string,
  customerSenderEmail?: string,
  subject?: string
): AccountEmailMismatchResult {
  const combined = `${subject || ''} ${customerMessage || ''}`;

  let senderEmail = customerSenderEmail ? customerSenderEmail.trim().toLowerCase() : '';
  const matchEmail = senderEmail.match(/<([^>]+)>/);
  if (matchEmail) senderEmail = matchEmail[1].trim().toLowerCase();

  // If senderEmail is not passed, try to detect "from:" pattern
  if (!senderEmail) {
    const fromHeaderMatch = combined.match(/\b(?:from|sender):\s*<?([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})>?/i);
    if (fromHeaderMatch) senderEmail = fromHeaderMatch[1].toLowerCase();
  }

  // Look for account email patterns in text
  const accountEmailRegex =
    /(?:account\s+(?:email|address|id)|registered\s+(?:email|under|with|address)|login\s+email|email\s+(?:on|for)\s+(?:the|my)\s+account|username(?:\/email)?|account\s+is\s+under|my\s+account\s+is|account\s*:\s*)\s*(?:is|:|\b)?\s*<?([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})>?/i;
  const match = combined.match(accountEmailRegex);

  let statedAccountEmail: string | undefined;
  if (match && match[1]) {
    statedAccountEmail = match[1].trim().toLowerCase();
  } else {
    // If not matching explicit prefix, check all email addresses in message text that differ from sender
    const allEmails = combined.match(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g) || [];
    for (const em of allEmails) {
      const cleanEm = em.toLowerCase();
      if (
        senderEmail &&
        cleanEm !== senderEmail &&
        !cleanEm.includes('no-reply') &&
        !cleanEm.includes('noreply') &&
        !cleanEm.includes('support@')
      ) {
        statedAccountEmail = cleanEm;
        break;
      }
    }
  }

  if (senderEmail && statedAccountEmail && senderEmail !== statedAccountEmail) {
    return {
      isMismatch: true,
      senderEmail,
      statedAccountEmail,
      reason: `Account email mismatch detected: sender address (${senderEmail}) differs from registered account email (${statedAccountEmail}). Identity verification required before account access.`,
    };
  }

  return { isMismatch: false, senderEmail, statedAccountEmail };
}

/**
 * Deterministically resolves inquiry questions against verified company evidence.
 * Enforces arithmetic integrity, policy boundaries, and specific customization checks.
 * Output is an immutable StructuredAnswerContract.
 */
export function resolveInquiryDeterministically(
  input: DeterministicResolutionInput
): StructuredAnswerContract {
  const {
    companyId,
    companyContext,
    extractedQuestions,
    retrievalResult,
    latestMessage,
  } = input;

  const companyName = companyContext?.name || 'our company';
  const businessType = companyContext?.industry || 'business';

  const resolutions: StructuredQuestionResolution[] = [];
  const itemizedCalculations: CalculatedItem[] = [];
  const confirmationItems: string[] = [];
  const unsupportedItems: string[] = [];
  const unofferedServiceItems: UnofferedServiceItem[] = [];

  // 0. Account email mismatch check & account security verification
  const mismatchCheck = detectAccountEmailMismatch(latestMessage, input.customerSenderEmail, input.subject);
  let isAccountMismatch = false;
  let accountMismatchDetails: StructuredAnswerContract['accountMismatchDetails'];

  if (mismatchCheck.isMismatch && mismatchCheck.senderEmail && mismatchCheck.statedAccountEmail) {
    isAccountMismatch = true;
    accountMismatchDetails = {
      senderEmail: mismatchCheck.senderEmail,
      statedAccountEmail: mismatchCheck.statedAccountEmail,
      reason: mismatchCheck.reason || 'Account email mismatch detected.',
    };

    confirmationItems.push(`Account verification (sender ${mismatchCheck.senderEmail} differs from registered email ${mismatchCheck.statedAccountEmail})`);

    resolutions.push({
      questionId: 'account_email_mismatch_verification',
      questionText: 'Account identity verification',
      status: 'REQUIRES_CONFIRMATION',
      resolvedAnswer: `We have received your support request. Because this email was sent from an address (${mismatchCheck.senderEmail}) that differs from the registered account email (${mismatchCheck.statedAccountEmail}), our support team must verify your identity before making any changes or granting access. Our team is reviewing this request and will follow up with you directly to verify your account details. For your security, please do not share passwords or sensitive credentials.`,
      evidenceIds: [],
      requiresHumanConfirmation: true,
      escalationReason: `Account email mismatch detected: sender (${mismatchCheck.senderEmail}) differs from registered account email (${mismatchCheck.statedAccountEmail}). Held for identity verification / human review.`,
      verifiedFactsUsed: [],
    });
  }

  // Check for verification code attempts exceeded or account lockout
  const isAccountLockoutOrCodeIssue = /\b(exceeded\s+(?:the\s+)?(?:allowed\s+)?attempts|too\s+many\s+attempts|attempt(?:s)?\s+to\s+enter|verification\s+code|locked\s+out|unable\s+to\s+log\s*in|can'?t\s+log\s*in|cannot\s+log\s*in)\b/i.test(
    `${input.subject || ''} ${latestMessage}`
  );

  if (isAccountLockoutOrCodeIssue && !isAccountMismatch) {
    confirmationItems.push('Account verification code resolution');
    resolutions.push({
      questionId: 'account_lockout_issue',
      questionText: 'Account login and verification code resolution',
      status: 'REQUIRES_CONFIRMATION',
      resolvedAnswer: `We have received your support request regarding the exceeded verification code attempts for your account. Our support team is reviewing your account details and will assist you with verifying and restoring access to your account shortly. We apologize for any inconvenience caused.`,
      evidenceIds: [],
      requiresHumanConfirmation: true,
      escalationReason: 'Customer exceeded verification code attempts / locked out. Requires support team verification and human review.',
      verifiedFactsUsed: [],
    });
  }

  // 1. Process each question independently
  const questions = extractedQuestions || [];
  for (const question of questions) {
    const qEvidenceResult: QuestionEvidenceResult = retrievalResult?.questionsResults?.find(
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

    const authoritativeEvidence = qEvidenceResult.topEvidence.filter(
      (e) => (e.verified || e.status === 'VERIFIED') && !e.isUnverified && !e.isExpired && e.similarityScore >= 0.20
    );

    const qText = question.questionText;
    const qLower = qText.toLowerCase();

    // Check for direct policy conflicts
    if (qEvidenceResult.hasConflicts) {
      resolutions.push({
        questionId: question.id,
        questionText: qText,
        status: 'CONFLICTING_INFORMATION',
        resolvedAnswer: `Our team is reviewing the specific terms regarding "${qText}" to ensure complete clarity before confirming.`,
        evidenceIds: authoritativeEvidence.map((e) => e.knowledgeId),
        requiresHumanConfirmation: true,
        escalationReason: `Direct policy contradiction detected across verified records for question: "${qText}"`,
        verifiedFactsUsed: [],
      });
      confirmationItems.push(qText);
      continue;
    }

    // Zero evidence case
    if (authoritativeEvidence.length === 0) {
      const unofferedCheck = detectUnofferedService(qText, companyContext);
      if (unofferedCheck.isUnoffered && unofferedCheck.requestedService && unofferedCheck.politeExplanation) {
        resolutions.push({
          questionId: question.id,
          questionText: qText,
          status: 'UNSUPPORTED',
          resolvedAnswer: unofferedCheck.politeExplanation,
          evidenceIds: [],
          requiresHumanConfirmation: true,
          isUnofferedService: true,
          escalationReason: `Requested service ("${unofferedCheck.requestedService}") is not offered by ${companyName}. Politely explained.`,
          verifiedFactsUsed: [],
        });
        unofferedServiceItems.push({
          questionText: qText,
          requestedService: unofferedCheck.requestedService,
          politeExplanation: unofferedCheck.politeExplanation,
        });
        unsupportedItems.push(`Unoffered service: ${unofferedCheck.requestedService}`);
        continue;
      }

      // Customer-support post-order questions without KB/order records must never fall back to catalog pricing copy
      const supportNeedNoEv = classifyCustomerSupportNeed(qText, latestMessage);
      if (supportNeedNoEv.isOrderSupport && supportNeedNoEv.kind) {
        const orderRef = extractOrderReference(latestMessage);
        const qualificationText = buildCustomerSupportQualificationAnswer({
          questionText: qText,
          kind: supportNeedNoEv.kind,
          hasVerifiedSupportScope: false,
          orderRef,
        });
        resolutions.push({
          questionId: question.id,
          questionText: qText,
          status: supportNeedNoEv.asksWhyMissing ? 'UNSUPPORTED' : 'REQUIRES_CONFIRMATION',
          resolvedAnswer: qualificationText,
          evidenceIds: [],
          requiresHumanConfirmation: true,
          escalationReason: `Order records or verified support policy required for: "${qText}"`,
          verifiedFactsUsed: [],
        });
        confirmationItems.push(qText);
        continue;
      }

      // Check if this is a product inquiry (specs, details, pricing, availability)
      const isProductQuestion =
        question.intentCategory === 'PRODUCT_SPECIFICATION' ||
        /\b(?:product|products|item|items|catalog|catalogue)\b/i.test(qText) ||
        /\b(?:purchas(?:e|ing)|buy(?:ing)?)\s+(?:one\s+of\s+your\s+)?products?\b/i.test(latestMessage);

      if (isProductQuestion) {
        const hasSpecificNamedProduct = (question.entities?.productsOrServices || []).some(
          (p) => !['product', 'products', 'item', 'items', 'website'].includes(p.toLowerCase())
        );

        const answerText = hasSpecificNamedProduct
          ? `Regarding your inquiry on "${qText}", verified product details and pricing are not currently on file in our system. Our team is checking this and will follow up with you directly.`
          : `Thank you for your interest in our products. Could you please specify which product you are interested in so our team can provide the accurate details and current pricing?`;

        resolutions.push({
          questionId: question.id,
          questionText: qText,
          status: 'REQUIRES_CONFIRMATION',
          resolvedAnswer: answerText,
          evidenceIds: [],
          requiresHumanConfirmation: true,
          escalationReason: hasSpecificNamedProduct
            ? `No authoritative verified product knowledge covers: "${qText}". Held for team confirmation.`
            : `Customer inquired about products without specifying product name. Clarification requested.`,
          verifiedFactsUsed: [],
        });
        confirmationItems.push(hasSpecificNamedProduct ? qText : 'Product name clarification');
        continue;
      }

      // Insufficient company information case (domain-relevant inquiry without verified knowledge)
      resolutions.push({
        questionId: question.id,
        questionText: qText,
        status: 'REQUIRES_CONFIRMATION',
        resolvedAnswer: `Regarding your inquiry on "${qText}", our team is checking our latest availability and details and will confirm shortly.`,
        evidenceIds: [],
        requiresHumanConfirmation: true,
        escalationReason: `No authoritative verified evidence covers inquiry: "${qText}". Held for team confirmation.`,
        verifiedFactsUsed: [],
      });
      confirmationItems.push(qText);
      continue;
    }

    const primaryEvidence = authoritativeEvidence[0];
    const fullContent = (primaryEvidence.fullContentSnippet || primaryEvidence.excerptText || '').trim();
    const contentLower = fullContent.toLowerCase();

    // -------------------------------------------------------------------------
    // ORDER-RECORD / VERIFICATION-GATED CUSTOMER SUPPORT GUARD
    // -------------------------------------------------------------------------
    const supportNeedWithEv = classifyCustomerSupportNeed(qText, latestMessage);
    const combinedAuthText = authoritativeEvidence
      .map((e) => `${e.title} ${e.excerptText} ${e.fullContentSnippet || ''}`)
      .join(' ')
      .toLowerCase();

    if (supportNeedWithEv.asksWhyMissing) {
      const orderRef = extractOrderReference(latestMessage);
      resolutions.push({
        questionId: question.id,
        questionText: qText,
        status: 'UNSUPPORTED',
        resolvedAnswer: buildCustomerSupportQualificationAnswer({
          questionText: qText,
          kind: 'MISSING_ITEM_CAUSE',
          hasVerifiedSupportScope: false,
          orderRef,
        }),
        evidenceIds: [],
        requiresHumanConfirmation: true,
        escalationReason: `Warehouse/order packing records unavailable to explain "${qText}".`,
        verifiedFactsUsed: [],
      });
      unsupportedItems.push(qText);
      continue;
    }

    if (
      supportNeedWithEv.isOrderSupport &&
      supportNeedWithEv.kind &&
      evidenceRequiresOrderOrPolicyVerification(combinedAuthText)
    ) {
      const orderRef = extractOrderReference(latestMessage);
      const needsConfirmStatus =
        supportNeedWithEv.asksDeliveryOrRefund || supportNeedWithEv.asksReturnRequirement;
      resolutions.push({
        questionId: question.id,
        questionText: qText,
        status: needsConfirmStatus ? 'REQUIRES_CONFIRMATION' : 'PARTIALLY_ANSWERABLE',
        resolvedAnswer: buildCustomerSupportQualificationAnswer({
          questionText: qText,
          kind: supportNeedWithEv.kind,
          hasVerifiedSupportScope: true,
          orderRef,
        }),
        evidenceIds: [primaryEvidence.knowledgeId],
        requiresHumanConfirmation: true,
        escalationReason: `General support scope documented in "${primaryEvidence.title}", while order status and policy eligibility require human/order verification.`,
        verifiedFactsUsed: [fullContent],
      });
      confirmationItems.push(qText);
      continue;
    }

    // -------------------------------------------------------------------------
    // DETERMINISTIC PRICING & QUANTITY CALCULATION
    // -------------------------------------------------------------------------
    // Find all evidence items that contain unit rates
    const pricingEvidenceList = authoritativeEvidence.filter((e) => {
      const content = e.fullContentSnippet || e.excerptText || '';
      return extractUnitRate(content) !== null;
    });

    let questionCalculated = false;

    if (pricingEvidenceList.length > 0) {
      for (const priceEv of pricingEvidenceList) {
        const pContent = (priceEv.fullContentSnippet || priceEv.excerptText || '').trim();
        const unitRate = extractUnitRate(pContent);
        if (!unitRate) continue;

        const productName = priceEv.title.replace(/\s*(?:pricing|price|rate|rates|cost)\s*$/i, '').trim();
        const prodTokens = productName.toLowerCase().split(/\s+/).filter((w) => !['and', 'the', 'for', 'cake', 'service'].includes(w));

        // Check if this specific product is mentioned in this question or latest message
        const mentionsThisProduct =
          prodTokens.length === 0 ||
          prodTokens.some((t) => qLower.includes(t) || latestMessage.toLowerCase().includes(t));

        if (!mentionsThisProduct && pricingEvidenceList.length > 1) {
          continue;
        }

        // Avoid duplicate calculation if already calculated
        if (itemizedCalculations.some((c) => c.item.toLowerCase() === productName.toLowerCase())) {
          continue;
        }

        // Look for quantity specified for this product
        let quantityNum: number | null = null;
        let quantityUnit = unitRate.unit || 'kg';

        // Check regex near product name in message or question text
        // e.g. "2 kg Chocolate Cake" or "2 kg Red Velvet Cake"
        if (prodTokens.length > 0) {
          const prodPattern = prodTokens[0];
          const nearbyQtyRegex = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(kg|kilo|kilos|piece|pieces|unit|units)?\\s*(?:of\\s+)?(?:our\\s+)?(?:[a-z]+\\s+)*${prodPattern}`, 'i');
          const matchNear = qLower.match(nearbyQtyRegex) || latestMessage.toLowerCase().match(nearbyQtyRegex);
          if (matchNear) {
            quantityNum = parseFloat(matchNear[1]);
            if (matchNear[2]) quantityUnit = matchNear[2];
          }
        }

        // If no nearby match found, try question entities
        if (quantityNum === null && question.entities?.quantities && question.entities.quantities.length > 0) {
          const matchQty = question.entities.quantities.find((q) => !q.item || (prodTokens.length > 0 && q.item.toLowerCase().includes(prodTokens[0]))) || question.entities.quantities[0];
          if (typeof matchQty.value === 'number' && matchQty.value > 0) {
            quantityNum = matchQty.value;
            if (matchQty.unit) quantityUnit = matchQty.unit;
          }
        }

        // General fallback match
        if (quantityNum === null) {
          const qNumMatch = qLower.match(/\b(\d+(?:\.\d+)?)\s*(kg|kilo|kilos|piece|pieces|unit|units)?\b/);
          if (qNumMatch) {
            quantityNum = parseFloat(qNumMatch[1]);
            if (qNumMatch[2]) quantityUnit = qNumMatch[2];
          }
        }

        if (quantityNum && quantityNum > 0) {
          const subtotal = Math.round(unitRate.amount * quantityNum);
          const calcItem: CalculatedItem = {
            item: productName,
            quantity: quantityNum,
            unit: quantityUnit,
            unitPrice: unitRate.amount,
            subtotal,
            currency: unitRate.currency,
          };
          itemizedCalculations.push(calcItem);

          const formattedSubtotal = `${unitRate.currency}${subtotal.toLocaleString('en-IN')}`;
          const formattedUnitPrice = `${unitRate.currency}${unitRate.amount.toLocaleString('en-IN')}`;
          const calcSummary = `${quantityNum} ${quantityUnit} of ${productName} is priced at ${formattedSubtotal} (at ${formattedUnitPrice} per ${unitRate.unit}).`;

          resolutions.push({
            questionId: `${question.id}_${itemizedCalculations.length}`,
            questionText: `Order ${quantityNum} ${quantityUnit} of ${productName}`,
            status: 'ANSWERABLE',
            resolvedAnswer: calcSummary,
            evidenceIds: [priceEv.knowledgeId],
            calculation: calcItem,
            requiresHumanConfirmation: false,
            verifiedFactsUsed: [pContent],
          });
          questionCalculated = true;
        }
      }

      if (questionCalculated) {
        // Also check if this question also asked for specific customization (e.g. photo printing)
        const asksSpecificCustomization = /\b(photo|photograph|picture|image|gold\s+foil|24k|24-karat|gluten-free\s+certified|sugar-free)\b/i.test(qLower);
        if (asksSpecificCustomization) {
          const specificKeywords = qLower.match(/\b(photo|photograph|picture|image|gold\s+foil|24k|24-karat|gluten-free\s+certified|sugar-free)\b/gi) || [];
          resolutions.push({
            questionId: `${question.id}_customization`,
            questionText: `Customization: ${specificKeywords.join(', ')}`,
            status: 'REQUIRES_CONFIRMATION',
            resolvedAnswer: `We offer custom designs tailored to your event, but your specific request ("${specificKeywords.join(', ')}") requires direct confirmation with our team. We will check availability and let you know.`,
            evidenceIds: [],
            requiresHumanConfirmation: true,
            escalationReason: `Specific customization request ("${specificKeywords.join(', ')}") is not verified in company knowledge base.`,
            verifiedFactsUsed: [],
          });
          confirmationItems.push(`Special customization (${specificKeywords.join(', ')})`);
        }
        continue;
      }
    }

    // -------------------------------------------------------------------------
    // DETERMINISTIC TIMELINE & ADVANCE NOTICE POLICY CHECK
    // -------------------------------------------------------------------------
    const isTimelineInquiry =
      question.intentCategory === 'TIMELINE_OR_DEADLINE' ||
      /\b(?:tomorrow|today|asap|morning|afternoon|delivery|deliver|by|ready)\b/i.test(qLower);

    let advanceNoticeRequiredHours = extractAdvanceNoticeHours(fullContent);
    if (advanceNoticeRequiredHours === null && isTimelineInquiry) {
      // Check company-wide knowledge or any retrieved evidence
      const allKnowledgeSources = [
        ...(companyContext?.companyKnowledge || []),
        ...retrievalResult.questionsResults.flatMap((r) => r.topEvidence),
      ];
      for (const k of allKnowledgeSources) {
        const itemAny = k as any;
        const text = (itemAny.content || itemAny.fullContentSnippet || itemAny.excerptText || '') as string;
        const hrs = extractAdvanceNoticeHours(text);
        if (hrs !== null) {
          advanceNoticeRequiredHours = hrs;
          break;
        }
      }
    }

    const customerRequestedHours = extractCustomerRequestedHours(qText) ?? extractCustomerRequestedHours(latestMessage);

    if (advanceNoticeRequiredHours !== null && isTimelineInquiry) {
      // If customer requests a timeframe shorter than advance notice policy
      if (customerRequestedHours !== null && customerRequestedHours < advanceNoticeRequiredHours) {
        const policyDaysOrHours = `${advanceNoticeRequiredHours} hours`;

        resolutions.push({
          questionId: question.id,
          questionText: qText,
          status: 'REQUIRES_CONFIRMATION',
          resolvedAnswer: `Our standard policy requires ${policyDaysOrHours} advance notice for preparation. As your request is for a shorter timeframe, our team will need to check with the kitchen/operations to confirm if this can be accommodated.`,
          evidenceIds: [primaryEvidence.knowledgeId],
          requiresHumanConfirmation: true,
          escalationReason: `Requested timeframe violates verified advance notice requirement (${advanceNoticeRequiredHours} hours).`,
          verifiedFactsUsed: [fullContent],
        });
        confirmationItems.push(`Delivery/fulfillment timing (${qText})`);
        continue;
      }
    }

    // -------------------------------------------------------------------------
    // SPECIFIC CUSTOMIZATION vs GENERIC CAPABILITY CHECK
    // -------------------------------------------------------------------------
    const asksSpecificCustomization = /\b(photo|photograph|picture|image|gold\s+foil|24k|24-karat|gluten-free\s+certified|vegan\s+certified|sugar-free|custom\s+shape|tier|monogram)\b/i.test(qLower);

    if (asksSpecificCustomization) {
      // Check if the specific customization token actually exists in verified evidence
      const specificKeywords = qLower.match(/\b(photo|photograph|picture|image|gold\s+foil|24k|24-karat|gluten-free\s+certified|sugar-free)\b/gi) || [];
      const isCapabilityInKnowledge = specificKeywords.some((kw) => contentLower.includes(kw.toLowerCase()));

      if (!isCapabilityInKnowledge) {
        // Generic custom design does NOT automatically verify photo printing or gold foil!
        resolutions.push({
          questionId: question.id,
          questionText: qText,
          status: 'REQUIRES_CONFIRMATION',
          resolvedAnswer: `We offer custom designs tailored to your event, but your specific request ("${specificKeywords.join(', ')}") requires direct confirmation with our team. We will check availability and let you know.`,
          evidenceIds: [primaryEvidence.knowledgeId],
          requiresHumanConfirmation: true,
          escalationReason: `Specific customization request ("${specificKeywords.join(', ')}") is not verified in company knowledge base.`,
          verifiedFactsUsed: [fullContent],
        });
        confirmationItems.push(`Special customization (${specificKeywords.join(', ')})`);
        continue;
      }
    }

    // -------------------------------------------------------------------------
    // STANDARD ANSWERABLE WITH VERIFIED FACT
    // -------------------------------------------------------------------------
    resolutions.push({
      questionId: question.id,
      questionText: qText,
      status: 'ANSWERABLE',
      resolvedAnswer: primaryEvidence.excerptText || fullContent,
      evidenceIds: [primaryEvidence.knowledgeId],
      requiresHumanConfirmation: false,
      verifiedFactsUsed: [fullContent],
    });
  }

  // ---------------------------------------------------------------------------
  // MULTI-PRODUCT COMBINED GRAND TOTAL RESOLUTION
  // ---------------------------------------------------------------------------
  let grandTotal: StructuredAnswerContract['grandTotal'] | undefined;
  if (itemizedCalculations.length > 1) {
    const totalAmount = itemizedCalculations.reduce((acc, curr) => acc + curr.subtotal, 0);
    const currency = itemizedCalculations[0].currency || '₹';
    const breakdown = itemizedCalculations
      .map((item) => `${item.item}: ${currency}${item.subtotal.toLocaleString('en-IN')}`)
      .join(' + ');

    grandTotal = {
      amount: totalAmount,
      currency,
      breakdownText: `${breakdown} = ${currency}${totalAmount.toLocaleString('en-IN')}`,
    };
  }

  // Compute overall state
  const hasConflicts = resolutions.some((r) => r.status === 'CONFLICTING_INFORMATION');
  const allAnswerable = resolutions.every((r) => r.status === 'ANSWERABLE');
  const allUnsupported = resolutions.every((r) => r.status === 'UNSUPPORTED');
  const hasConfirmation = resolutions.some((r) => r.status === 'REQUIRES_CONFIRMATION');

  let overallState: StructuredAnswerContract['overallState'] = 'PARTIALLY_ANSWERABLE';
  if (hasConflicts) {
    overallState = 'HAS_CONFLICTS';
  } else if (allAnswerable) {
    overallState = 'ALL_ANSWERABLE';
  } else if (allUnsupported) {
    overallState = 'UNSUPPORTED';
  } else if (hasConfirmation && !allAnswerable) {
    overallState = 'REQUIRES_CONFIRMATION';
  }

  return {
    companyId,
    companyName,
    businessType,
    resolutions,
    itemizedCalculations,
    grandTotal,
    overallState,
    confirmationItems,
    unsupportedItems,
    unofferedServiceItems,
    isFullySupported: allAnswerable && itemizedCalculations.length > 0 && !isAccountMismatch,
    isAccountMismatch,
    accountMismatchDetails,
  };
}

/**
 * Deterministically synthesizes an evidence-grounded customer response
 * directly from the StructuredAnswerContract.
 * Completely immune to model hallucinations, domain leaks, or invented pricing.
 */
export function synthesizeFromAnswerContract(
  contract: StructuredAnswerContract,
  options?: { tone?: string; customerName?: string }
): string {
  const { companyName, resolutions, itemizedCalculations, grandTotal, confirmationItems } = contract;
  const tone = (options?.tone || 'professional').toLowerCase();
  const isWarm = tone === 'warm' || tone === 'friendly';

  const parts: string[] = [];

  // 1. Opening Greeting
  const greeting = options?.customerName ? `Hi ${options.customerName},` : 'Hello,';
  const intro = isWarm
    ? `Thank you for reaching out to ${companyName}! We are delighted to assist you with your inquiry.`
    : `Thank you for contacting ${companyName}. Below are the details regarding your inquiry:`;
  parts.push(`${greeting}\n\n${intro}`);

  // Check if multi-question post-order customer support inquiry warrants explicit per-question format
  const isMultiQuestionOrderSupport =
    resolutions.length > 1 &&
    resolutions.some((r) => classifyCustomerSupportNeed(r.questionText).isOrderSupport);

  if (isMultiQuestionOrderSupport) {
    const numberedSections = resolutions.map(
      (r, idx) => `${idx + 1}. ${r.questionText}\n${r.resolvedAnswer}`
    );
    parts.push(`Here is the breakdown for each of your questions:\n\n${numberedSections.join('\n\n')}`);
  } else {
    // 2. Verified Answers & Calculations
    const answerableResolutions = resolutions.filter((r) => r.status === 'ANSWERABLE');
    const answerParagraphs: string[] = [];

    for (const r of answerableResolutions) {
      if (!answerParagraphs.includes(r.resolvedAnswer)) {
        answerParagraphs.push(r.resolvedAnswer);
      }
    }

    // If itemized calculations and grand total were computed, state them clearly
    if (itemizedCalculations.length > 0) {
      if (grandTotal && itemizedCalculations.length > 1) {
        const itemsText = itemizedCalculations
          .map((i) => `• ${i.item} (${i.quantity} ${i.unit}): ${i.currency}${i.subtotal.toLocaleString('en-IN')}`)
          .join('\n');
        const totalText = `The total for your order comes to ${grandTotal.currency}${grandTotal.amount.toLocaleString('en-IN')}.\n\nOrder breakdown:\n${itemsText}`;
        if (!answerParagraphs.includes(totalText)) {
          answerParagraphs.push(totalText);
        }
      } else if (itemizedCalculations.length === 1 && answerParagraphs.length === 0) {
        const item = itemizedCalculations[0];
        answerParagraphs.push(`${item.quantity} ${item.unit} of ${item.item} is priced at ${item.currency}${item.subtotal.toLocaleString('en-IN')} (at ${item.currency}${item.unitPrice.toLocaleString('en-IN')} per ${item.unit}).`);
      }
    }

    if (answerParagraphs.length > 0) {
      parts.push(answerParagraphs.join('\n\n'));
    }

    // 2b. Partially Answerable Resolutions (must not be silently omitted)
    const partialResolutions = resolutions.filter((r) => r.status === 'PARTIALLY_ANSWERABLE');
    if (partialResolutions.length > 0) {
      const partialTexts = partialResolutions.map((r) => r.resolvedAnswer);
      parts.push(partialTexts.join('\n\n'));
    }

    // 3. Items Requiring Confirmation
    const confirmResolutions = resolutions.filter((r) => r.status === 'REQUIRES_CONFIRMATION');
    if (confirmResolutions.length > 0) {
      const confirmTexts = confirmResolutions.map((r) => r.resolvedAnswer);
      parts.push(confirmTexts.join('\n\n'));
    }

    // 4. Unsupported Inquiries
    const unsupportedResolutions = resolutions.filter((r) => r.status === 'UNSUPPORTED');
    if (unsupportedResolutions.length > 0) {
      const unsuppTexts = unsupportedResolutions.map((r) => r.resolvedAnswer);
      parts.push(unsuppTexts.join('\n\n'));
    }
  }

  // 5. Signoff
  const signoff = isWarm ? `Warm regards,\n${companyName}` : `Best regards,\n${companyName}`;
  parts.push(signoff);

  return parts.join('\n\n');
}
